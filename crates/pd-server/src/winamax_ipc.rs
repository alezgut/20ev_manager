//! Winamax client protocol log (`%APPDATA%\winamax\logs\ipc_log_<n>_<pid>.data`): one JSON line
//! per message, `{"type":"Buffer","data":[<bytes>]}`, the bytes being the server message as the
//! client received it. `TABLE:STATUS` messages carry the full seating of a table (login, stack,
//! seat, dealer) at the start of every hand; that is the only place where a fast-fold (Escape)
//! table's players are known before the hand is written to the history file.
//!
//! The log also holds authentication messages: only `TABLE:STATUS` bodies are kept, nothing else
//! is stored or logged.

use serde_json::Value;
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

/// How much of an already-written log is read when the tailer (re)attaches to it.
const INITIAL_TAIL_BYTES: u64 = 3 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq)]
pub struct IpcSeat {
    /// 1-based, as in the hand history (`SEAT_ID` + 1).
    pub seat_no: u8,
    pub login: String,
    /// Stack at the start of the hand, in money.
    pub stack: f64,
}

#[derive(Clone, Debug)]
pub struct IpcTable {
    /// `23262326-127255-1796580595` (the client's `-N` revision suffix removed).
    pub hand_id: String,
    pub running: bool,
    pub button_seat: Option<u8>,
    pub sb: f64,
    pub bb: f64,
    pub seats: Vec<IpcSeat>,
    /// When the tailer read the message.
    pub received: Instant,
    /// Start of the hand (unix seconds): the third part of `HAND_ID`.
    pub hand_unix: Option<i64>,
    /// How old the message already was when it was read (a seating found in the part of the log
    /// written before the tailer attached); zero for messages read as the client writes them.
    pub backlog_age: Duration,
}

impl IpcTable {
    /// Seconds since the client received this seating.
    pub fn age_secs(&self) -> u64 {
        (self.received.elapsed() + self.backlog_age).as_secs()
    }
}

/// Age of a seating found in the already-written part of a log: the time since its hand started,
/// and never less than the time since the file was last written (the client's clock is used for
/// this old part only, so a wrong clock cannot hide a table that is being played).
fn backlog_age(now_unix: i64, hand_unix: Option<i64>, file_age: Duration) -> Duration {
    let by_hand = hand_unix.map(|h| Duration::from_secs(now_unix.saturating_sub(h).max(0) as u64));
    by_hand.unwrap_or_default().max(file_age)
}

#[derive(Default)]
struct IpcTail {
    path: Option<PathBuf>,
    offset: u64,
    carry: Vec<u8>,
    /// Routing key (`gf.cgmatchmaker.gf_1.t23262326.0`) -> last status.
    tables: HashMap<String, IpcTable>,
}

fn tail() -> &'static Mutex<IpcTail> {
    static T: OnceLock<Mutex<IpcTail>> = OnceLock::new();
    T.get_or_init(|| Mutex::new(IpcTail::default()))
}

fn newest_ipc_log() -> Option<PathBuf> {
    let dir = std::env::var_os("APPDATA").map(|a| PathBuf::from(a).join("winamax").join("logs"))?;
    let mut best: Option<(SystemTime, PathBuf)> = None;
    for ent in std::fs::read_dir(dir).ok()?.flatten() {
        let name = ent.file_name().to_string_lossy().to_string();
        if !(name.starts_with("ipc_log_") && name.ends_with(".data")) {
            continue;
        }
        let Ok(meta) = ent.metadata() else { continue };
        let t = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
        if best.as_ref().is_none_or(|(bt, _)| t > *bt) {
            best = Some((t, ent.path()));
        }
    }
    best.map(|(_, p)| p)
}

/// Bytes of one `{"type":"Buffer","data":[...]}` line.
fn decode_buffer_line(line: &[u8]) -> Option<Vec<u8>> {
    let open = line.iter().position(|&b| b == b'[')?;
    let close = line.iter().rposition(|&b| b == b']')?;
    if close <= open {
        return None;
    }
    let mut out = Vec::with_capacity((close - open) / 3);
    let mut cur: u32 = 0;
    let mut has = false;
    for &b in &line[open + 1..close] {
        match b {
            b'0'..=b'9' => {
                cur = cur * 10 + u32::from(b - b'0');
                has = true;
            }
            b',' => {
                if has {
                    out.push(u8::try_from(cur).ok()?);
                }
                cur = 0;
                has = false;
            }
            b' ' => {}
            _ => return None,
        }
    }
    if has {
        out.push(u8::try_from(cur).ok()?);
    }
    Some(out)
}

const STATUS_TAG: &[u8] = b"TABLE:STATUS {";

fn money(v: &Value) -> Option<f64> {
    match v {
        Value::String(s) => s.trim().parse().ok(),
        Value::Number(n) => n.as_f64(),
        _ => None,
    }
}

/// Most seats a Winamax table has.
const MAX_SEATS: u8 = 10;

/// 1-based seat number from a 0-based `SEAT_ID` / `DEALER`; `None` outside the table (negative,
/// fractional or too large: never an overflowing `as u8 + 1`).
fn seat_no_of(id: f64) -> Option<u8> {
    (id >= 0.0 && id < f64::from(MAX_SEATS) && id.fract() == 0.0).then(|| id as u8 + 1)
}

/// `(routing key, table)` from one decoded message, if it is a `TABLE:STATUS`.
fn parse_status_message(msg: &[u8]) -> Option<(String, IpcTable)> {
    // Cheap filter before any JSON work (most messages are something else).
    msg.windows(STATUS_TAG.len()).position(|w| w == STATUS_TAG)?;
    let v: Value = serde_json::from_slice(msg).ok()?;
    let data = v.get("DATA")?;
    let rk = data.get("RK")?.as_str()?.to_string();
    let body = data.get("RESULT")?.as_str()?.strip_prefix("TABLE:STATUS ")?;
    let st: Value = serde_json::from_str(body).ok()?;
    let game = st.get("GAME")?;
    let (sb, bb) = {
        let betting = game.get("BETTING")?.as_str()?;
        let mut it = betting.split('-');
        let sb: f64 = it.next()?.parse().ok()?;
        let bb: f64 = it.next()?.parse().ok()?;
        (sb, bb)
    };
    let hand_id = game
        .get("HAND_ID")
        .and_then(Value::as_str)
        .map(|h| {
            // `23262326-127255-1796580595-1`: keep the three parts of the history's HandId.
            let parts: Vec<&str> = h.split('-').collect();
            if parts.len() > 3 { parts[..3].join("-") } else { h.to_string() }
        })
        .unwrap_or_default();
    // The third part is the hand's start time in unix seconds.
    let hand_unix = hand_id.split('-').nth(2).and_then(|t| t.parse::<i64>().ok());
    let button_seat = game.get("DEALER").and_then(money).and_then(seat_no_of);
    let mut seats = Vec::new();
    for s in st.get("SEATS")?.as_array()? {
        let Some(p) = s.get("PLAYER") else { continue };
        let Some(login) = p.get("LOGIN").and_then(Value::as_str).filter(|l| !l.is_empty()) else {
            continue;
        };
        let Some(seat_no) = s.get("SEAT_ID").and_then(money).and_then(seat_no_of) else { continue };
        let stack = p.get("PREV_MONEY").and_then(money).or_else(|| p.get("MONEY").and_then(money));
        seats.push(IpcSeat { seat_no, login: login.to_string(), stack: stack.unwrap_or(0.0) });
    }
    if seats.is_empty() || bb <= 0.0 {
        return None;
    }
    let running = game.get("STATUS").and_then(Value::as_str) == Some("RUNNING");
    Some((
        rk,
        IpcTable {
            hand_id,
            running,
            button_seat,
            sb,
            bb,
            seats,
            received: Instant::now(),
            hand_unix,
            backlog_age: Duration::ZERO,
        },
    ))
}

impl IpcTail {
    fn refresh(&mut self) {
        let Some(path) = newest_ipc_log() else { return };
        let Ok(meta) = std::fs::metadata(&path) else { return };
        let len = meta.len();
        let attach = self.path.as_ref() != Some(&path) || len < self.offset;
        if attach {
            self.attach(path.clone(), len);
        }
        if len == self.offset {
            return;
        }
        let Ok(mut f) = std::fs::File::open(&path) else { return };
        if f.seek(SeekFrom::Start(self.offset)).is_err() {
            return;
        }
        let mut buf = Vec::with_capacity((len - self.offset) as usize);
        if f.take(len - self.offset).read_to_end(&mut buf).is_err() {
            return;
        }
        let skip_partial = attach && self.offset > 0;
        // What is read right after attaching was written before: those seatings are not fresh.
        let backlog = attach.then(|| {
            let now_unix = SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            let file_age = meta.modified().ok().and_then(|m| m.elapsed().ok()).unwrap_or_default();
            (now_unix, file_age)
        });
        self.offset += buf.len() as u64;
        let mut data = std::mem::take(&mut self.carry);
        data.extend_from_slice(&buf);
        let mut start = 0usize;
        if skip_partial {
            // Attached mid-file: drop the cut first line.
            match data.iter().position(|&b| b == b'\n') {
                Some(nl) => start = nl + 1,
                None => return,
            }
        }
        while let Some(nl) = data[start..].iter().position(|&b| b == b'\n') {
            let line = &data[start..start + nl];
            if let Some(msg) = decode_buffer_line(line) {
                if let Some((rk, mut t)) = parse_status_message(&msg) {
                    if let Some((now_unix, file_age)) = backlog {
                        t.backlog_age = backlog_age(now_unix, t.hand_unix, file_age);
                    }
                    self.tables.insert(rk, t);
                }
            }
            start += nl + 1;
        }
        self.carry = data[start..].to_vec();
    }

    /// (Re)attaches to a log file (new client launch, or the file was truncated).
    fn attach(&mut self, path: PathBuf, len: u64) {
        self.path = Some(path);
        self.offset = len.saturating_sub(INITIAL_TAIL_BYTES);
        self.carry.clear();
        // Seatings of the previous log (client restart) are not current any more.
        self.tables.clear();
    }
}

/// Last seating of the table with this routing key (`gf.cgmatchmaker.gf_1.t23262326.0`).
pub fn table_status(rk: &str) -> Option<IpcTable> {
    // A poisoned lock must not switch Escape seating off until restart.
    let mut t = tail().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    t.refresh();
    t.tables.get(rk).cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn buffer_line(msg: &str) -> Vec<u8> {
        let nums: Vec<String> = msg.bytes().map(|b| b.to_string()).collect();
        format!("{{\"type\":\"Buffer\",\"data\":[{}]}}", nums.join(",")).into_bytes()
    }

    #[test]
    fn status_message_gives_seating() {
        let body = r#"{"TABLE_ID":"gf.cgmatchmaker.gf_1.t1","GAME":{"BETTING":"0.25-0.5-no-limit","DEALER":"5","STATUS":"RUNNING","HAND_ID":"23262326-127255-1796580595-1"},"SEATS":[{"SEAT_ID":"0","PLAYER":{"LOGIN":"yonkamen","MONEY":"11.75","PREV_MONEY":"12"}},{"SEAT_ID":"1","PLAYER":{"LOGIN":"Poker.EXP","MONEY":"49.50","PREV_MONEY":"50"}},{"SEAT_ID":"2"}]}"#;
        let msg = serde_json::json!({"CMD":"RECV","DATA":{"RK":"gf.cgmatchmaker.gf_1.t1.0","RESULT":format!("TABLE:STATUS {body}")}}).to_string();
        let bytes = decode_buffer_line(&buffer_line(&msg)).unwrap();
        let (rk, t) = parse_status_message(&bytes).unwrap();
        assert_eq!(rk, "gf.cgmatchmaker.gf_1.t1.0");
        assert_eq!(t.hand_id, "23262326-127255-1796580595");
        assert_eq!(t.button_seat, Some(6));
        assert_eq!((t.sb, t.bb), (0.25, 0.5));
        assert!(t.running);
        assert_eq!(
            t.seats,
            vec![
                IpcSeat { seat_no: 1, login: "yonkamen".into(), stack: 12.0 },
                IpcSeat { seat_no: 2, login: "Poker.EXP".into(), stack: 50.0 },
            ]
        );
        // Other messages are ignored.
        let other = r#"{"CMD":"RECV","DATA":{"RK":"prefs","RESULT":"CLIENT:PING"}}"#;
        assert!(parse_status_message(other.as_bytes()).is_none());
    }

    fn status_msg(dealer: &str, seat_ids: &[&str]) -> Vec<u8> {
        let seats: Vec<String> = seat_ids
            .iter()
            .enumerate()
            .map(|(i, id)| format!(r#"{{"SEAT_ID":"{id}","PLAYER":{{"LOGIN":"p{i}","MONEY":"10"}}}}"#))
            .collect();
        let body = format!(
            r#"{{"GAME":{{"BETTING":"0.25-0.5-no-limit","DEALER":"{dealer}","STATUS":"RUNNING","HAND_ID":"1-2-3"}},"SEATS":[{}]}}"#,
            seats.join(",")
        );
        serde_json::json!({"CMD":"RECV","DATA":{"RK":"gf.t","RESULT":format!("TABLE:STATUS {body}")}})
            .to_string()
            .into_bytes()
    }

    #[test]
    fn out_of_range_seats_do_not_panic() {
        // 255 used to overflow `as u8 + 1` (panic under the tail lock).
        let (_, t) = parse_status_message(&status_msg("255", &["0", "255", "1e9", "-1", "2.5", "5"])).unwrap();
        assert_eq!(t.button_seat, None);
        let seats: Vec<u8> = t.seats.iter().map(|s| s.seat_no).collect();
        assert_eq!(seats, vec![1, 6]);
        let (_, t) = parse_status_message(&status_msg("9", &["9"])).unwrap();
        assert_eq!(t.button_seat, Some(10));
        assert_eq!(t.seats[0].seat_no, 10);
        assert_eq!(seat_no_of(10.0), None);
    }

    #[test]
    fn reattaching_drops_old_seatings() {
        let mut t = IpcTail::default();
        let (rk, table) = parse_status_message(&status_msg("0", &["0", "1"])).unwrap();
        t.tables.insert(rk, table);
        t.attach(PathBuf::from("ipc_log_2_1.data"), 10);
        assert!(t.tables.is_empty());
        assert_eq!(t.offset, 0);
    }

    #[test]
    fn backlog_seating_is_as_old_as_its_hand() {
        let (_, t) = parse_status_message(&status_msg("0", &["0", "1"])).unwrap();
        // Read live: fresh, whatever the hand id says.
        assert_eq!(t.hand_unix, Some(3));
        assert_eq!(t.age_secs(), 0);
        let body = r#"{"GAME":{"BETTING":"0.25-0.5-no-limit","DEALER":"0","HAND_ID":"23262326-127255-1796580595-1"},"SEATS":[{"SEAT_ID":"0","PLAYER":{"LOGIN":"a","MONEY":"10"}}]}"#;
        let msg = serde_json::json!({"CMD":"RECV","DATA":{"RK":"gf.t","RESULT":format!("TABLE:STATUS {body}")}}).to_string();
        let (_, mut t) = parse_status_message(msg.as_bytes()).unwrap();
        assert_eq!(t.hand_unix, Some(1_796_580_595));
        // Found in the old part of the log 20 minutes after the hand started.
        t.backlog_age = backlog_age(1_796_580_595 + 1200, t.hand_unix, Duration::from_secs(5));
        assert!(t.age_secs() >= 1200);
        // The file's own age is the floor (no hand time, or a clock behind the hand time).
        assert_eq!(backlog_age(100, None, Duration::from_secs(90)), Duration::from_secs(90));
        assert_eq!(backlog_age(100, Some(500), Duration::from_secs(7)), Duration::from_secs(7));
        assert_eq!(backlog_age(100, Some(40), Duration::ZERO), Duration::from_secs(60));
    }
}
