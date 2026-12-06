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
use std::time::{Instant, SystemTime};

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
    pub received: Instant,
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
    let button_seat = game
        .get("DEALER")
        .and_then(money)
        .filter(|d| *d >= 0.0)
        .map(|d| d as u8 + 1);
    let mut seats = Vec::new();
    for s in st.get("SEATS")?.as_array()? {
        let Some(p) = s.get("PLAYER") else { continue };
        let Some(login) = p.get("LOGIN").and_then(Value::as_str).filter(|l| !l.is_empty()) else {
            continue;
        };
        let Some(id) = s.get("SEAT_ID").and_then(money) else { continue };
        let stack = p.get("PREV_MONEY").and_then(money).or_else(|| p.get("MONEY").and_then(money));
        seats.push(IpcSeat { seat_no: id as u8 + 1, login: login.to_string(), stack: stack.unwrap_or(0.0) });
    }
    if seats.is_empty() || bb <= 0.0 {
        return None;
    }
    let running = game.get("STATUS").and_then(Value::as_str) == Some("RUNNING");
    Some((rk, IpcTable { hand_id, running, button_seat, sb, bb, seats, received: Instant::now() }))
}

impl IpcTail {
    fn refresh(&mut self) {
        let Some(path) = newest_ipc_log() else { return };
        let Ok(meta) = std::fs::metadata(&path) else { return };
        let len = meta.len();
        let attach = self.path.as_ref() != Some(&path) || len < self.offset;
        if attach {
            self.path = Some(path.clone());
            self.offset = len.saturating_sub(INITIAL_TAIL_BYTES);
            self.carry.clear();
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
                if let Some((rk, t)) = parse_status_message(&msg) {
                    self.tables.insert(rk, t);
                }
            }
            start += nl + 1;
        }
        self.carry = data[start..].to_vec();
    }
}

/// Last seating of the table with this routing key (`gf.cgmatchmaker.gf_1.t23262326.0`).
pub fn table_status(rk: &str) -> Option<IpcTable> {
    let mut t = tail().lock().ok()?;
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
}
