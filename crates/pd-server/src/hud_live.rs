//! Live "dynamic HUD" for Winamax tables.
//!
//! Winamax writes every table event to its client log in real time
//! (`%APPDATA%\winamax\logs\<launch>.log`):
//!
//! ```text
//! 1792678004910 inf [table] 4 cg.tamgr.cg_4.t49579 hand 23080946-101-1792678012
//! 1792678004910 inf [table] 4 cg.tamgr.cg_4.t49579 action SB login="Incognito 8" amount="0.1"
//! 1792678006770 inf [table] 4 cg.tamgr.cg_4.t49579 action raise login="Incognito 2" amount="1"
//! 1792677995183 inf [table] 2 cg.tamgr.cg_5.t33262 round flop board="3s,5d,Qs" pot="0.25" totalPot="0"
//! 1792677936727 inf [router] Navigate: wam://table?tblrk=cg.tamgr.cg_4.t49603&label=Alcorc%C3%B3n%2005
//! ```
//!
//! `amount` is the player's total commitment on the current street (checked against the hand
//! history of the same hands). The hand in progress is rebuilt as Winamax hand-history text
//! (seats and stacks from the previous hand in the table's history file), parsed and canonicalized
//! leniently, and the dynamic HUD's situation filters (H2N3 filters referenced by the HUD's
//! per-table and per-cell display options) are evaluated on it for every player. A table / cell
//! is shown for a player when all its display options match the current hand, like Hand2Note's
//! dynamic HUD.

use crate::error::{ApiError, ApiResult};
use crate::fish_lines::{line_hint, LineHintDto};
use crate::handlers_hud::{
    find_table_file_cached, is_anonymous_name, is_fish_archetype, load_hud_config, read_last_hand,
    winamax_history_dirs, HudSeatStats,
};
use crate::state::{AppState, CachedPopup};
use axum::extract::State;
use axum::Json;
use pd_h2n::{DisplayOptions, ImportedCellKind, RangeF64};
use pd_model::{CanonicalHand, Position, Room};
use pd_parsers::group_b::winamax::WinamaxParser;
use pd_parsers::RoomParser;
use pd_stats::vm::SingleHandEvaluator;
use pd_stats::{pos_bit, QueryFilter, StatEngine, Subject};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Instant, SystemTime};

// ============================================================================================
// 1. Winamax client log tailer
// ============================================================================================

/// How much of an already-written log is read when the tailer (re)attaches to it.
const INITIAL_TAIL_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq)]
pub enum LiveEvent {
    /// `kind` as logged: `SB`, `BB`, `fold`, `check`, `call`, `bet`, `raise`, ...
    Action { kind: String, login: String, amount: Option<f64> },
    /// `street`: `pre-flop`, `flop`, `turn`, `river`.
    Round { street: String, board: Vec<String> },
    Cards { login: String, cards: Vec<String> },
}

#[derive(Clone, Debug, Default)]
pub struct LiveHand {
    pub hand_id: String,
    pub events: Vec<LiveEvent>,
    /// A `gain` line was seen: the hand is over (the history file gets it shortly).
    pub finished: bool,
}

#[derive(Default)]
struct LogTail {
    path: Option<PathBuf>,
    offset: u64,
    carry: Vec<u8>,
    /// Table key (`cg.tamgr.cg_4.t49603`) -> display label (`Alcorcón 05`).
    labels: HashMap<String, String>,
    /// Table key -> hand in progress (or the last one).
    hands: HashMap<String, LiveHand>,
    /// Client view number (`13` in `[table] 13 ...` and in the window title `Winamax Nevada 13`)
    /// -> table key. Fast-fold (Escape) windows are titled `<pool> <view>`.
    views: HashMap<String, String>,
    /// Table key -> login whose hole cards the log shows (the hero).
    heroes: HashMap<String, String>,
}

fn log_tail() -> &'static Mutex<LogTail> {
    static T: OnceLock<Mutex<LogTail>> = OnceLock::new();
    T.get_or_init(|| Mutex::new(LogTail::default()))
}

/// The tailer, also after a panic while it was held: a poisoned lock must not switch the dynamic
/// HUD off until restart (the tail state stays consistent enough to go on reading).
fn lock_tail() -> std::sync::MutexGuard<'static, LogTail> {
    log_tail().lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn winamax_logs_dir() -> Option<PathBuf> {
    std::env::var_os("APPDATA").map(|a| PathBuf::from(a).join("winamax").join("logs"))
}

/// Newest `<digits>.log` in the Winamax logs folder (one file per client launch).
fn newest_log() -> Option<PathBuf> {
    let dir = winamax_logs_dir()?;
    let mut best: Option<(SystemTime, PathBuf)> = None;
    for ent in std::fs::read_dir(dir).ok()?.flatten() {
        let name = ent.file_name().to_string_lossy().to_string();
        let Some(stem) = name.strip_suffix(".log") else { continue };
        if stem.is_empty() || !stem.bytes().all(|b| b.is_ascii_digit()) {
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

impl LogTail {
    fn refresh(&mut self) {
        let Some(path) = newest_log() else { return };
        let Ok(meta) = std::fs::metadata(&path) else { return };
        let len = meta.len();
        if self.path.as_ref() != Some(&path) || len < self.offset {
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
        self.offset += buf.len() as u64;
        let mut data = std::mem::take(&mut self.carry);
        data.extend_from_slice(&buf);
        let mut start = 0usize;
        while let Some(nl) = data[start..].iter().position(|&b| b == b'\n') {
            let line = String::from_utf8_lossy(&data[start..start + nl]).to_string();
            self.ingest_line(line.trim_end_matches('\r'));
            start += nl + 1;
        }
        self.carry = data[start..].to_vec();
    }

    /// (Re)attaches to a log file (new client launch, or the file was truncated).
    fn attach(&mut self, path: PathBuf, len: u64) {
        self.path = Some(path);
        self.offset = len.saturating_sub(INITIAL_TAIL_BYTES);
        self.carry.clear();
        self.hands.clear();
        // View numbers are reused by a restarted client for other tables, and the hero is
        // learned again from the new log: never map a window to a table of the old log.
        self.views.clear();
        self.heroes.clear();
        // Labels survive a client restart only if the tables are reopened; keep old ones.
    }

    fn ingest_line(&mut self, line: &str) {
        if line.contains("[router]") {
            if let Some((rk, label)) = parse_router_label(line) {
                self.labels.insert(rk, label);
            }
            return;
        }
        if let Some((view, rk, ev)) = parse_table_line(line) {
            self.views.insert(view, rk.clone());
            if let TableLine::Event(LiveEvent::Cards { login, .. }) = &ev {
                self.heroes.insert(rk.clone(), login.clone());
            }
            match ev {
                TableLine::Hand(id) => {
                    self.hands.insert(
                        rk,
                        LiveHand { hand_id: id, events: Vec::new(), finished: false },
                    );
                }
                TableLine::Event(e) => {
                    if let Some(h) = self.hands.get_mut(&rk) {
                        h.events.push(e);
                    }
                }
                TableLine::Gain => {
                    if let Some(h) = self.hands.get_mut(&rk) {
                        h.finished = true;
                    }
                }
            }
        }
    }
}

enum TableLine {
    Hand(String),
    Event(LiveEvent),
    Gain,
}

/// `key="value"` from a log line (values never contain quotes).
fn attr(line: &str, key: &str) -> Option<String> {
    let pat = format!(" {key}=\"");
    let pos = line.find(&pat)? + pat.len();
    let end = line[pos..].find('"')? + pos;
    Some(line[pos..end].to_string())
}

fn parse_table_line(line: &str) -> Option<(String, String, TableLine)> {
    let idx = line.find(" [table] ")?;
    let rest = &line[idx + " [table] ".len()..];
    let mut it = rest.splitn(4, ' ');
    let view = it.next()?.to_string();
    let rk = it.next()?.to_string();
    let verb = it.next()?;
    let tail = it.next().unwrap_or("");
    let ev = match verb {
        "hand" => TableLine::Hand(tail.split_whitespace().next()?.to_string()),
        "action" => {
            let kind = tail.split_whitespace().next()?.to_string();
            let login = attr(line, "login")?;
            let amount = attr(line, "amount").and_then(|a| a.parse::<f64>().ok());
            TableLine::Event(LiveEvent::Action { kind, login, amount })
        }
        "round" => {
            let street = tail.split_whitespace().next()?.to_string();
            let board = attr(line, "board")
                .map(|b| b.split(',').map(|c| c.trim().to_string()).filter(|c| !c.is_empty()).collect())
                .unwrap_or_default();
            TableLine::Event(LiveEvent::Round { street, board })
        }
        "cards" => {
            let login = attr(line, "login")?;
            let after = line.rfind('"').map(|p| &line[p + 1..]).unwrap_or("");
            let cards = after
                .trim()
                .split(',')
                .map(|c| c.trim().to_string())
                .filter(|c| c.len() == 2)
                .collect();
            TableLine::Event(LiveEvent::Cards { login, cards })
        }
        "gain" => TableLine::Gain,
        _ => return None,
    };
    Some((view, rk, ev))
}

fn parse_router_label(line: &str) -> Option<(String, String)> {
    let q = line.find("wam://table")?;
    let url = &line[q..];
    let query = url.split_once('?')?.1;
    let mut rk = None;
    let mut label = None;
    for kv in query.split('&') {
        let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
        match k {
            "tblrk" if !v.is_empty() => rk = Some(v.to_string()),
            "label" if !v.is_empty() => label = Some(percent_decode(v.split_whitespace().next().unwrap_or(v))),
            _ => {}
        }
    }
    Some((rk?, label?))
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    // Byte-wise: slicing the `&str` after a `%` panics when a multi-byte character follows.
    let hex = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    while i < b.len() {
        if b[i] == b'%'
            && i + 3 <= b.len()
            && let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2]))
        {
            out.push(h << 4 | l);
            i += 3;
            continue;
        }
        out.push(if b[i] == b'+' { b' ' } else { b[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

/// Current (or last) hand of the table whose label is `table_name` (or, for an Escape window
/// `Nevada 13`, of the fast-fold table behind view 13).
pub fn live_hand_for_table(table_name: &str) -> Option<LiveHand> {
    let mut t = lock_tail();
    t.refresh();
    let rk = t
        .labels
        .iter()
        .filter(|(_, l)| l.as_str() == table_name)
        .map(|(rk, _)| rk.clone())
        .find(|rk| t.hands.contains_key(rk))
        .or_else(|| fast_fold_rk(&t, table_name))?;
    t.hands.get(&rk).cloned()
}

fn fast_fold_rk(t: &LogTail, table_name: &str) -> Option<String> {
    let (_, view) = table_name.trim().rsplit_once(' ')?;
    if view.is_empty() || !view.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    t.views.get(view).filter(|rk| rk.starts_with("gf.")).cloned()
}

/// Fast-fold (Escape) table behind a window title like `Nevada 13`: its routing key and the
/// hero's login (when the log has shown his cards there).
pub fn fast_fold_table(table_name: &str) -> Option<(String, Option<String>)> {
    let mut t = lock_tail();
    t.refresh();
    let rk = fast_fold_rk(&t, table_name)?;
    let hero = t.heroes.get(&rk).cloned();
    Some((rk, hero))
}

/// Hand-history text of an Escape table's current seating (from the client protocol log), in the
/// shape of a previous hand: the dynamic HUD then rebuilds the hand in progress from it.
pub fn fast_fold_seating_text(table_name: &str, hero: Option<&str>) -> Option<String> {
    let (rk, log_hero) = fast_fold_table(table_name)?;
    let st = crate::winamax_ipc::table_status(&rk)?;
    let pool = table_name.trim().rsplit_once(' ').map(|(p, _)| p).unwrap_or(table_name);
    let mut out = format!(
        "Winamax Poker - CashGame - HandId: #{} - Holdem no limit ({}€/{}€) - 2026/01/01 00:00:00 UTC
",
        st.hand_id, st.sb, st.bb
    );
    out.push_str(&format!(
        "Table: '{}' 6-max (real money) Seat #{} is the button
",
        pool,
        st.button_seat.unwrap_or(1)
    ));
    for s in &st.seats {
        out.push_str(&format!("Seat {}: {} ({}€)
", s.seat_no, s.login, s.stack));
    }
    out.push_str("*** ANTE/BLINDS ***
");
    if let Some(h) = log_hero.as_deref().or(hero) {
        out.push_str(&format!("Dealt to {h} [Xx Xx]
"));
    }
    Some(out)
}

// ============================================================================================
// 2. Hand in progress -> Winamax hand-history text
// ============================================================================================

#[derive(Clone, Debug)]
struct PrevSeat {
    seat_no: u8,
    name: String,
    stack: f64,
}

struct PrevHand {
    header: String,
    table_name: String,
    table_max: u8,
    seats: Vec<PrevSeat>,
    bb: f64,
    currency: &'static str,
}

fn parse_money(tok: &str) -> Option<f64> {
    let t: String = tok.chars().filter(|c| c.is_ascii_digit() || *c == '.').collect();
    t.parse().ok()
}

fn parse_prev_hand(text: &str) -> Option<PrevHand> {
    let mut lines = text.lines().map(|l| l.trim_end_matches('\r'));
    let header = lines.next()?.trim().to_string();
    let currency = if header.contains('€') { "€" } else { "" };
    let bb = header
        .find('(')
        .and_then(|p| header[p + 1..].split(')').next())
        .and_then(|s| s.split('/').next_back())
        .and_then(parse_money)
        .unwrap_or(0.0);
    let table_line = lines.next()?.trim().to_string();
    let table_name = table_line
        .strip_prefix("Table: '")
        .and_then(|r| r.split_once('\''))
        .map(|(n, _)| n.to_string())
        .unwrap_or_default();
    let table_max = table_line
        .split_whitespace()
        .find_map(|w| w.strip_suffix("-max").and_then(|n| n.parse::<u8>().ok()))
        .unwrap_or(6);
    let mut seats = Vec::new();
    for l in lines {
        let l = l.trim();
        let Some(rest) = l.strip_prefix("Seat ") else {
            if l.starts_with("***") {
                break;
            }
            continue;
        };
        let Some((no, rest)) = rest.split_once(": ") else { continue };
        let Ok(seat_no) = no.trim().parse::<u8>() else { continue };
        let Some(open) = rest.rfind(" (") else { continue };
        let name = rest[..open].to_string();
        let stack = rest[open + 2..].split([',', ')']).next().and_then(parse_money).unwrap_or(0.0);
        seats.push(PrevSeat { seat_no, name, stack });
    }
    if bb <= 0.0 || seats.is_empty() {
        return None;
    }
    Some(PrevHand { header, table_name, table_max, seats, bb, currency })
}

/// Log logins of incognito players are `Incognito 4`, the history has `Incognito 4-riHp`.
fn same_player(hh_name: &str, login: &str) -> bool {
    hh_name == login
        || (hh_name.len() > login.len()
            && hh_name.starts_with(login)
            && hh_name.as_bytes()[login.len()] == b'-')
}

fn fmt_money(v: f64, cur: &str) -> String {
    let mut s = format!("{:.2}", v.max(0.0));
    if s.contains('.') {
        while s.ends_with('0') {
            s.pop();
        }
        if s.ends_with('.') {
            s.pop();
        }
    }
    format!("{s}{cur}")
}

fn street_index(name: &str) -> usize {
    match name {
        "flop" => 1,
        "turn" => 2,
        "river" => 3,
        _ => 0,
    }
}

/// Seats of the current hand, clockwise by seat number: previous hand's players minus those the
/// action has already skipped, plus newcomers seen in the log. Returns `(seat_no, name, stack)`.
fn current_seating(prev: &PrevHand, hand: &LiveHand) -> Vec<(u8, String, f64)> {
    // First preflop action order (blinds included), as logged.
    let mut order: Vec<String> = Vec::new();
    for e in &hand.events {
        match e {
            LiveEvent::Action { login, .. } => {
                if !order.iter().any(|o| o == login) {
                    order.push(login.clone());
                }
            }
            LiveEvent::Round { street, .. } if street_index(street) > 0 => break,
            _ => {}
        }
    }
    let mut seats: Vec<(u8, String, f64)> =
        prev.seats.iter().map(|s| (s.seat_no, s.name.clone(), s.stack)).collect();
    seats.sort_by_key(|s| s.0);

    // Newcomers: put them in a free seat right after the player who acted before them.
    let max = prev.table_max.max(seats.iter().map(|s| s.0).max().unwrap_or(0)).max(2);
    for (i, login) in order.iter().enumerate() {
        if seats.iter().any(|s| same_player(&s.1, login)) {
            continue;
        }
        let used: HashSet<u8> = seats.iter().map(|s| s.0).collect();
        let after = (0..i)
            .rev()
            .find_map(|j| seats.iter().find(|s| same_player(&s.1, &order[j])).map(|s| s.0));
        let mut chosen = None;
        if let Some(a) = after {
            for k in 1..=max {
                // `+ max` keeps the sum non-negative for a seat 0 (never `a - 1` below zero).
                let cand = ((a as u16 + max as u16 - 1 + k as u16) % max as u16 + 1) as u8;
                if used.contains(&cand) {
                    // Do not jump over an existing player.
                    if seats.iter().any(|s| s.0 == cand) {
                        break;
                    }
                    continue;
                }
                chosen = Some(cand);
                break;
            }
        }
        let seat = chosen.or_else(|| (1..=max).find(|n| !used.contains(n))).unwrap_or(max.saturating_add(1));
        seats.push((seat, login.clone(), prev.bb * 100.0));
        seats.sort_by_key(|s| s.0);
    }

    // Drop previous players the action has passed without them (left / sitting out).
    let bb_login = hand.events.iter().find_map(|e| match e {
        LiveEvent::Action { kind, login, .. } if kind == "BB" => Some(login.clone()),
        _ => None,
    });
    if let Some(bbl) = bb_login {
        if let Some(bb_idx) = seats.iter().position(|s| same_player(&s.1, &bbl)) {
            let n = seats.len();
            let acted: HashSet<usize> = (0..n)
                .filter(|&i| order.iter().any(|o| same_player(&seats[i].1, o)))
                .collect();
            // Walk clockwise from the seat after BB; the last seat that has acted bounds the
            // stretch where every dealt player must have acted already.
            let walk: Vec<usize> = (1..n).map(|k| (bb_idx + k) % n).collect();
            if let Some(last_pos) = walk.iter().rposition(|i| acted.contains(i)) {
                let skipped: HashSet<usize> =
                    walk[..last_pos].iter().copied().filter(|i| !acted.contains(i)).collect();
                let mut k = 0usize;
                seats.retain(|_| {
                    let keep = !skipped.contains(&k);
                    k += 1;
                    keep
                });
            }
        }
    }
    seats
}

/// Rebuilds the hand in progress as Winamax hand-history text.
fn build_hand_text(prev: &PrevHand, hand: &LiveHand) -> Option<(String, Vec<(u8, String, f64)>)> {
    let seats = current_seating(prev, hand);
    if seats.len() < 2 {
        return None;
    }
    let name_of = |login: &str| -> String {
        seats
            .iter()
            .find(|s| same_player(&s.1, login))
            .map(|s| s.1.clone())
            .unwrap_or_else(|| login.to_string())
    };
    let sb_login = hand.events.iter().find_map(|e| match e {
        LiveEvent::Action { kind, login, .. } if kind == "SB" => Some(login.clone()),
        _ => None,
    });
    let bb_login = hand.events.iter().find_map(|e| match e {
        LiveEvent::Action { kind, login, .. } if kind == "BB" => Some(login.clone()),
        _ => None,
    })?;
    let idx_of = |login: &str| seats.iter().position(|s| same_player(&s.1, login));
    let n = seats.len();
    let button_idx = if n == 2 {
        idx_of(sb_login.as_deref().unwrap_or(&bb_login)).unwrap_or(0)
    } else if let Some(sb) = sb_login.as_deref().and_then(idx_of) {
        (sb + n - 1) % n
    } else {
        (idx_of(&bb_login)? + n - 2) % n
    };

    let cur = prev.currency;
    let header = {
        let h = &prev.header;
        match (h.find("HandId: #"), h.find(" - Holdem")) {
            (Some(a), Some(b)) if b > a => {
                format!("{}HandId: #{}{}", &h[..a], hand.hand_id, &h[b..])
            }
            _ => h.clone(),
        }
    };
    let mut out = String::with_capacity(2048);
    out.push_str(&header);
    out.push('\n');
    out.push_str(&format!(
        "Table: '{}' {}-max (real money) Seat #{} is the button\n",
        prev.table_name, prev.table_max, seats[button_idx].0
    ));
    for (no, name, stack) in &seats {
        out.push_str(&format!("Seat {no}: {name} ({})\n", fmt_money(*stack, cur)));
    }
    out.push_str("*** ANTE/BLINDS ***\n");

    let mut remaining: HashMap<String, f64> = seats.iter().map(|s| (s.1.clone(), s.2)).collect();
    let mut street_commit: HashMap<String, f64> = HashMap::new();
    let mut street_max = 0.0f64;
    let mut board: Vec<String> = Vec::new();
    let mut in_preflop_body = false;
    let mut hero_cards: Option<String> = None;
    let mut body = String::new();
    let mut blinds = String::new();

    for e in &hand.events {
        match e {
            LiveEvent::Cards { login, cards } => {
                hero_cards = Some(format!("Dealt to {} [{}]\n", name_of(login), cards.join(" ")));
            }
            LiveEvent::Round { street, board: b } => {
                let si = street_index(street);
                if si == 0 {
                    in_preflop_body = true;
                    continue;
                }
                street_commit.clear();
                street_max = 0.0;
                let prev_board = board.clone();
                board = b.clone();
                let line = match si {
                    1 => format!("*** FLOP *** [{}]\n", board.join(" ")),
                    2 => format!(
                        "*** TURN *** [{}][{}]\n",
                        prev_board.join(" "),
                        board.last().cloned().unwrap_or_default()
                    ),
                    _ => format!(
                        "*** RIVER *** [{}][{}]\n",
                        prev_board.join(" "),
                        board.last().cloned().unwrap_or_default()
                    ),
                };
                body.push_str(&line);
                in_preflop_body = true;
            }
            LiveEvent::Action { kind, login, amount } => {
                let name = name_of(login);
                let before = street_commit.get(&name).copied().unwrap_or(0.0);
                let rem = remaining.get(&name).copied().unwrap_or(0.0);
                let total = amount.unwrap_or(before);
                let delta = (total - before).max(0.0);
                let allin = delta > 0.0 && rem - delta <= 0.005;
                let suffix = if allin { " and is all-in" } else { "" };
                let line = match kind.as_str() {
                    "SB" => format!("{name} posts small blind {}{suffix}\n", fmt_money(delta, cur)),
                    "BB" => format!("{name} posts big blind {}{suffix}\n", fmt_money(delta, cur)),
                    "ante" | "ANTE" => format!("{name} posts ante {}\n", fmt_money(delta, cur)),
                    "fold" => format!("{name} folds\n"),
                    "check" => format!("{name} checks\n"),
                    "call" => format!("{name} calls {}{suffix}\n", fmt_money(delta, cur)),
                    "bet" => format!("{name} bets {}{suffix}\n", fmt_money(delta, cur)),
                    "raise" => format!(
                        "{name} raises {} to {}{suffix}\n",
                        fmt_money(total - street_max, cur),
                        fmt_money(total, cur)
                    ),
                    _ => continue,
                };
                if delta > 0.0 {
                    street_commit.insert(name.clone(), total);
                    remaining.insert(name.clone(), rem - delta);
                    street_max = street_max.max(total);
                }
                if matches!(kind.as_str(), "SB" | "BB" | "ante" | "ANTE") && !in_preflop_body {
                    blinds.push_str(&line);
                } else {
                    body.push_str(&line);
                }
            }
        }
    }
    out.push_str(&blinds);
    if let Some(h) = hero_cards {
        out.push_str(&h);
    }
    out.push_str("*** PRE-FLOP ***\n");
    out.push_str(&body);
    Some((out, seats))
}

// ============================================================================================
// 3. Dynamic HUD model (compiled situation filters of one imported HUD popup)
// ============================================================================================

struct DynModel {
    popup_id: i64,
    updated_at: i64,
    popup: Arc<CachedPopup>,
    /// Situation filter id -> index into `defs` / `batch`.
    filter_idx: HashMap<i32, usize>,
    evaluator: SingleHandEvaluator,
    /// Stat ids of `opportunities_filter_id`s (their opportunities gate tables / cells).
    opp_stat_ids: Vec<String>,
}

fn all_display_options(popup: &CachedPopup) -> impl Iterator<Item = &DisplayOptions> {
    popup.popup.pages.iter().flat_map(|p| {
        p.panel_display_options
            .iter()
            .flatten()
            .chain(p.cells.iter().filter_map(|c| c.display_options.as_ref()))
    })
}

fn build_model(popup: Arc<CachedPopup>) -> DynModel {
    let mut ids: BTreeSet<i32> = BTreeSet::new();
    let mut opp_ids: BTreeSet<i32> = BTreeSet::new();
    for o in all_display_options(&popup) {
        ids.extend(o.filters_to_hit.iter().copied());
        ids.extend(o.excluding_filters.iter().copied());
        if let Some(f) = o.opportunities_filter_id {
            opp_ids.insert(f);
        }
    }
    let mut defs = Vec::new();
    let mut filter_idx = HashMap::new();
    for fid in ids {
        if let Some(f) = popup.popup.filters.get(&fid) {
            filter_idx.insert(fid, defs.len());
            defs.push(pd_h2n::compile_h2n_filter(f).def);
        }
    }
    let evaluator = SingleHandEvaluator::new(&defs);
    let opp_stat_ids = opp_ids
        .into_iter()
        .map(pd_h2n::h2n_filter_stat_id)
        .filter(|id| popup.registry.get(id).is_some())
        .collect();
    DynModel {
        popup_id: popup.popup_id,
        updated_at: popup.updated_at,
        popup,
        filter_idx,
        evaluator,
        opp_stat_ids,
    }
}

fn dyn_model_cache() -> &'static Mutex<Option<Arc<DynModel>>> {
    static C: OnceLock<Mutex<Option<Arc<DynModel>>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(None))
}

fn load_model(state: &AppState, popup_id: i64) -> ApiResult<Arc<DynModel>> {
    let popup = state.load_cached_popup(popup_id)?;
    {
        let c = dyn_model_cache().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(m) = c.as_ref()
            && m.popup_id == popup_id
            && m.updated_at == popup.updated_at
        {
            return Ok(m.clone());
        }
    }
    let m = Arc::new(build_model(popup));
    *dyn_model_cache().lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(m.clone());
    Ok(m)
}

/// Situation filters hit by each player (by canonical player index) on the hand so far.
fn situation_hits(model: &DynModel, ch: &CanonicalHand) -> Vec<HashSet<i32>> {
    let hero_seat = ch
        .players
        .iter()
        .find(|p| (p.rec.preflop_flags & pd_model::hand::pf_flags::IS_HERO) != 0)
        .map(|p| p.rec.seat_idx);
    ch.players
        .iter()
        .map(|p| {
            let fired =
                model.evaluator.actions_fired(&ch.hand_rec, &p.rec, &ch.events, hero_seat);
            model
                .filter_idx
                .iter()
                .filter(|(_, i)| fired.get(**i).copied().unwrap_or(false))
                .map(|(&fid, _)| fid)
                .collect()
        })
        .collect()
}

// ============================================================================================
// 4. Per-player values (popup evaluation), cached
// ============================================================================================

struct PlayerValues {
    at: Instant,
    total_hands: u64,
    cells: Arc<BTreeMap<String, crate::handlers_popups::EvaluatedCellDto>>,
    /// Opportunities per `opportunities_filter_id` stat id.
    opps: HashMap<String, u64>,
}

const VALUES_TTL_SECS: u64 = 300;

type ValuesCache = HashMap<(Option<PathBuf>, i64, u64), Arc<PlayerValues>>;

fn values_cache() -> &'static Mutex<ValuesCache> {
    static C: OnceLock<Mutex<ValuesCache>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

async fn player_values(
    state: &Arc<AppState>,
    model: &Arc<DynModel>,
    player_id: u64,
    db_path: Option<&PathBuf>,
) -> Option<Arc<PlayerValues>> {
    let key = (db_path.cloned(), model.popup_id, player_id);
    {
        let c = values_cache().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(v) = c.get(&key)
            && v.at.elapsed().as_secs() < VALUES_TTL_SECS
        {
            return Some(v.clone());
        }
    }
    let req = crate::handlers_popups::EvaluatePopupRequest {
        subject: crate::dto::SubjectSpec::Player { player_id },
        filter: None,
        page_ids: None,
        db_path: db_path
            .cloned()
            .or_else(|| crate::handlers_hud::pinned_hud_db_path(&state))
            .map(|p| p.display().to_string()),
    };
    let Json(ev) = crate::handlers_popups::evaluate_popup(
        State(state.clone()),
        axum::extract::Path(model.popup_id),
        Some(Json(req)),
    )
    .await
    .ok()?;
    let opps = {
        let model = model.clone();
        let state = state.clone();
        let db_path = db_path.map(|p| p.display().to_string());
        tokio::task::spawn_blocking(move || -> Option<HashMap<String, u64>> {
            if model.opp_stat_ids.is_empty() {
                return Some(HashMap::new());
            }
            let (_, db) = crate::handlers_hud::hud_db_for(&state, db_path.as_deref(), false).ok()?;
            let db = db.read().ok()?;
            let refs: Vec<&str> = model.opp_stat_ids.iter().map(String::as_str).collect();
            let res = StatEngine::compute(
                &db,
                &model.popup.registry,
                &Subject::player(player_id),
                &QueryFilter::default(),
                &refs,
            )
            .ok()?;
            Some(res.into_iter().map(|(k, r)| (k, r.opps)).collect())
        })
        .await
        .ok()
        .flatten()
        .unwrap_or_default()
    };
    let v = Arc::new(PlayerValues {
        at: Instant::now(),
        total_hands: ev.total_hands,
        cells: Arc::new(ev.cells),
        opps,
    });
    {
        let mut c = values_cache().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if c.len() > 256 {
            c.retain(|_, v| v.at.elapsed().as_secs() < VALUES_TTL_SECS);
        }
        c.insert(key, v.clone());
    }
    Some(v)
}

// ============================================================================================
// 5. Visibility (H2N display options) and response
// ============================================================================================

/// Situation of one player in the hand so far.
struct SeatCtx<'a> {
    position: Position,
    hero_position: Option<Position>,
    /// Acts after the hero postflop / preflop (`None` without a hero in the hand).
    ip_postflop: Option<bool>,
    ip_preflop: Option<bool>,
    folded: bool,
    street: usize,
    players_dealt: usize,
    players_left: usize,
    hits: &'a HashSet<i32>,
    values: &'a PlayerValues,
}

fn in_range(r: Option<&RangeF64>, v: f64) -> bool {
    match r {
        None => true,
        Some(r) => r.left.is_none_or(|l| v >= l) && r.right.is_none_or(|h| v <= h),
    }
}

fn mask_ok(mask: Option<u32>, pos: Option<Position>) -> bool {
    let Some(m) = mask else { return true };
    if m & 1023 == 1023 {
        return true;
    }
    let Some(p) = pos else { return false };
    let pd = pd_h2n::h2n_pos_mask_to_pd_mask(m);
    pd & pos_bit(p) != 0
}

/// `own_opps`: opportunities of the cell's own stat (cell-level options without an explicit
/// opportunities filter).
fn options_match(o: &DisplayOptions, c: &SeatCtx<'_>, own_opps: Option<u64>) -> bool {
    if o.is_ignored {
        return false;
    }
    let street_ok = match c.street {
        0 => o.show_on_preflop.unwrap_or(true),
        1 => o.show_on_flop.unwrap_or(true),
        2 => o.show_on_turn.unwrap_or(true),
        _ => o.show_on_river.unwrap_or(true),
    };
    if !street_ok {
        return false;
    }
    if !in_range(o.initial_players_range.as_ref(), c.players_dealt as f64)
        || !in_range(o.players_left_range.as_ref(), c.players_left as f64)
        || !in_range(o.hands_range.as_ref(), c.values.total_hands as f64)
    {
        return false;
    }
    if !mask_ok(o.position_mask, Some(c.position)) || !mask_ok(o.hero_position_mask, c.hero_position) {
        return false;
    }
    if o.is_ip_to_hero && c.ip_postflop != Some(true) {
        return false;
    }
    if o.is_oop_to_hero && c.ip_postflop != Some(false) {
        return false;
    }
    let flag = |k: &str| o.flags.get(k).copied().unwrap_or(false);
    if flag("is_ip_to_hero_preflop") && c.ip_preflop != Some(true) {
        return false;
    }
    if flag("is_oop_to_hero_preflop") && c.ip_preflop != Some(false) {
        return false;
    }
    if flag("hide_when_player_folded") && c.folded {
        return false;
    }
    if !o.filters_to_hit.is_empty() {
        let hit = |f: &i32| c.hits.contains(f);
        let ok = if o.is_including_filters_or {
            o.filters_to_hit.iter().any(hit)
        } else {
            o.filters_to_hit.iter().all(hit)
        };
        if !ok {
            return false;
        }
    }
    if !o.excluding_filters.is_empty() {
        let hit = |f: &i32| c.hits.contains(f);
        let excluded = if o.is_excluding_filters_or {
            o.excluding_filters.iter().any(hit)
        } else {
            o.excluding_filters.iter().all(hit)
        };
        if excluded {
            return false;
        }
    }
    if let Some(r) = o.opportunities_range.as_ref() {
        let opps = match o.opportunities_filter_id {
            Some(fid) => c.values.opps.get(&pd_h2n::h2n_filter_stat_id(fid)).copied(),
            None => own_opps,
        };
        if let Some(n) = opps {
            if !in_range(Some(r), n as f64) {
                return false;
            }
        }
    }
    true
}

#[derive(Debug, Serialize)]
pub struct DynCellDto {
    pub row: u32,
    pub col: u32,
    pub col_span: u32,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fg: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bg: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font_size: Option<f64>,
    pub bold: bool,
    /// Sample behind a stat value (`None` for text cells).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opps: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct DynPanelDto {
    pub page: String,
    /// Stable id of this table within the popup (page title + table index), so the overlay can
    /// remember where the user dragged it.
    pub key: String,
    pub rows: u32,
    pub cols: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub background: Option<String>,
    pub cells: Vec<DynCellDto>,
}

#[derive(Debug, Serialize)]
pub struct DynSeatDto {
    /// Name as in the hand history (`Incognito 4-riHp`), to match the overlay's seats.
    pub name: String,
    /// Physical seat number (replayer matches seats by it).
    pub seat_no: u8,
    pub position: String,
    pub folded: bool,
    pub panels: Vec<DynPanelDto>,
}

#[derive(Debug, Serialize)]
pub struct DynTableResponse {
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hand_id: Option<String>,
    pub street: usize,
    pub finished: bool,
    pub seats: Vec<DynSeatDto>,
    /// Pasha's exploit line reached against a fish (heads-up postflop), if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<LineHintDto>,
}

impl DynTableResponse {
    fn inactive(reason: impl Into<String>) -> Self {
        Self {
            active: false,
            reason: Some(reason.into()),
            hand_id: None,
            street: 0,
            finished: false,
            seats: Vec::new(),
            line: None,
        }
    }
}

/// Position label as in the rest of the app (`EP1` / `EP2` / `MP` ...); empty when unknown.
fn position_name(p: Position) -> &'static str {
    match p {
        Position::Unknown => "",
        p => p.as_str(),
    }
}

fn cell_text(cell: &pd_h2n::ImportedCell, value: Option<&crate::handlers_popups::EvaluatedCellDto>) -> Option<(String, Option<String>, Option<u64>)> {
    match &cell.content {
        ImportedCellKind::Empty => cell.label.clone().map(|l| (l, None, None)),
        ImportedCellKind::Text { text, .. } => Some((text.clone(), None, None)),
        ImportedCellKind::PostflopDiagram { .. } | ImportedCellKind::NotesIcon => None,
        _ => {
            let v = value?;
            Some((v.display.clone(), v.color.clone(), Some(v.opps)))
        }
    }
}

/// Visible tables of the dynamic HUD for one player, with hidden rows / columns removed.
fn visible_panels(model: &DynModel, ctx: &SeatCtx<'_>) -> Vec<DynPanelDto> {
    let mut out = Vec::new();
    for page in &model.popup.popup.pages {
        let ids = crate::handlers_popups::page_cell_ids(page);
        let n_panels = page.cells.iter().map(|c| c.panel_idx as usize + 1).max().unwrap_or(0);
        for panel in 0..n_panels {
            if let Some(Some(o)) = page.panel_display_options.get(panel) {
                if !options_match(o, ctx, None) {
                    continue;
                }
            }
            let mut cells: Vec<DynCellDto> = Vec::new();
            for (cell, cid) in page.cells.iter().zip(ids.iter()) {
                if cell.panel_idx as usize != panel {
                    continue;
                }
                let value = ctx.values.cells.get(cid);
                if let Some(o) = cell.display_options.as_ref() {
                    if !options_match(o, ctx, value.map(|v| v.opps)) {
                        continue;
                    }
                }
                let Some((text, color, opps)) = cell_text(cell, value) else { continue };
                if text.trim().is_empty() && cell.style.bg.is_none() {
                    continue;
                }
                cells.push(DynCellDto {
                    row: cell.row,
                    col: cell.col,
                    col_span: cell.col_span.max(1),
                    text,
                    fg: color.or_else(|| cell.style.fg.clone()),
                    bg: cell.style.bg.clone(),
                    font_size: cell.style.font_size,
                    bold: cell.style.bold,
                    opps,
                });
            }
            // A table with only labels left (every value hidden) is not shown.
            if !cells.iter().any(|c| c.opps.is_some()) {
                continue;
            }
            // Collapse hidden rows / columns.
            let rows: BTreeSet<u32> = cells.iter().map(|c| c.row).collect();
            let cols: BTreeSet<u32> = cells.iter().map(|c| c.col).collect();
            let row_map: HashMap<u32, u32> = rows.iter().enumerate().map(|(i, &r)| (r, i as u32)).collect();
            let col_list: Vec<u32> = cols.iter().copied().collect();
            let col_map: HashMap<u32, u32> = col_list.iter().enumerate().map(|(i, &c)| (c, i as u32)).collect();
            for c in &mut cells {
                let end = c.col + c.col_span;
                let span = col_list.iter().filter(|&&x| x >= c.col && x < end).count().max(1) as u32;
                c.row = row_map[&c.row];
                c.col = col_map[&c.col];
                c.col_span = span;
            }
            out.push(DynPanelDto {
                page: page.title.clone(),
                key: format!("{}#{}", page.title, panel),
                rows: rows.len() as u32,
                cols: col_list.len() as u32,
                background: page.background.clone(),
                cells,
            });
        }
    }
    out
}

#[derive(Debug, Deserialize)]
pub struct DynTableRequest {
    pub table_name: String,
}

pub async fn hud_dynamic(
    State(state): State<Arc<AppState>>,
    Json(req): Json<DynTableRequest>,
) -> ApiResult<Json<DynTableResponse>> {
    let table_name = req.table_name.trim().to_string();
    if table_name.is_empty() || table_name.len() > 200 {
        return Err(ApiError::bad_request("table_name must be 1..200 chars"));
    }
    let cfg = load_hud_config(&state);
    if !cfg.dynamic_enabled {
        return Ok(Json(DynTableResponse::inactive("dynamic HUD is off")));
    }
    let Some(popup_id) = cfg.dynamic_popup_id else {
        return Ok(Json(DynTableResponse::inactive("no dynamic HUD selected")));
    };
    let (min_hands, hide_folded) = (cfg.dynamic_min_hands, cfg.dynamic_hide_folded);

    // Hand in progress, previous hand, canonical hand: blocking work.
    let st = state.clone();
    let tn = table_name.clone();
    let prepared = tokio::task::spawn_blocking(move || -> ApiResult<Result<Prepared, String>> {
        prepare(&st, &tn, popup_id, &cfg.hh_dirs)
    })
    .await
    .map_err(|e| ApiError::internal(format!("dynamic HUD task: {e}")))??;
    let p = match prepared {
        Ok(p) => p,
        Err(reason) => return Ok(Json(DynTableResponse::inactive(reason))),
    };

    let seats = evaluate_seats(&state, &p, min_hands, hide_folded, p.db_path.as_ref()).await;
    Ok(Json(DynTableResponse {
        active: true,
        reason: None,
        hand_id: Some(p.hand_id),
        street: p.street,
        finished: p.finished,
        line: if hide_folded && p.hero_folded { None } else { p.line },
        seats,
    }))
}

/// Values + visible tables for every prepared seat (seats without stats are left out).
async fn evaluate_seats(
    state: &Arc<AppState>,
    p: &Prepared,
    min_hands: u64,
    hide_folded: bool,
    db_path: Option<&PathBuf>,
) -> Vec<DynSeatDto> {
    let mut seats = Vec::new();
    if hide_folded && p.hero_folded {
        return seats;
    }
    // Every seat's values at once (each is a popup evaluation on a cache miss), not one by one.
    let mut tasks = tokio::task::JoinSet::new();
    for (i, s) in p.seats.iter().enumerate() {
        if hide_folded && s.folded {
            continue;
        }
        let Some(pid) = s.player_id else { continue };
        let (st, model, dbp) = (state.clone(), p.model.clone(), db_path.cloned());
        tasks.spawn(async move { (i, player_values(&st, &model, pid, dbp.as_ref()).await) });
    }
    let mut by_seat: HashMap<usize, Arc<PlayerValues>> = HashMap::new();
    while let Some(done) = tasks.join_next().await {
        if let Ok((i, Some(v))) = done {
            by_seat.insert(i, v);
        }
    }
    for (i, s) in p.seats.iter().enumerate() {
        let Some(values) = by_seat.remove(&i) else { continue };
        if values.total_hands < min_hands {
            continue;
        }
        let ctx = SeatCtx {
            position: s.position,
            hero_position: p.hero_position,
            ip_postflop: s.ip_postflop,
            ip_preflop: s.ip_preflop,
            folded: s.folded,
            street: p.street,
            players_dealt: p.players_dealt,
            players_left: p.players_left,
            hits: &s.hits,
            values: &values,
        };
        let panels = visible_panels(&p.model, &ctx);
        seats.push(DynSeatDto {
            name: s.name.clone(),
            seat_no: s.seat_no,
            position: position_name(s.position).to_string(),
            folded: s.folded,
            panels,
        });
    }
    seats
}

struct PreparedSeat {
    name: String,
    seat_no: u8,
    player_id: Option<u64>,
    position: Position,
    ip_postflop: Option<bool>,
    ip_preflop: Option<bool>,
    folded: bool,
    hits: HashSet<i32>,
}

struct Prepared {
    model: Arc<DynModel>,
    hand_id: String,
    street: usize,
    finished: bool,
    players_dealt: usize,
    players_left: usize,
    hero_position: Option<Position>,
    /// The hero (viewpoint seat) has folded: the hand no longer concerns the user.
    hero_folded: bool,
    seats: Vec<PreparedSeat>,
    line: Option<LineHintDto>,
    /// Database the seats' player ids were resolved in (live table: the HUD database at the time
    /// of the request); `None`: unknown, the caller names it.
    db_path: Option<PathBuf>,
}

fn prepare(
    state: &AppState,
    table_name: &str,
    popup_id: i64,
    hh_dirs: &[String],
) -> ApiResult<Result<Prepared, String>> {
    let Some(hand) = live_hand_for_table(table_name) else {
        return Ok(Err("no live hand for this table in the Winamax log".into()));
    };
    let mut dirs: Vec<PathBuf> = hh_dirs.iter().map(PathBuf::from).collect();
    dirs.extend(winamax_history_dirs());
    let prev_text = if let Some(text) = fast_fold_seating_text(table_name, None) {
        // Escape: players change every hand; the seating comes from the protocol log.
        text
    } else {
        let Some(path) = find_table_file_cached(&dirs, table_name) else {
            return Ok(Err("hand history file not found".into()));
        };
        let Some(prev_text) = read_last_hand(&path).ok().flatten() else {
            return Ok(Err("no previous hand in the history file".into()));
        };
        prev_text
    };
    let Some(prev) = parse_prev_hand(&prev_text) else {
        return Ok(Err("previous hand not readable".into()));
    };
    let hero_name = prev_text
        .lines()
        .find_map(|l| l.strip_prefix("Dealt to "))
        .and_then(|r| r.rsplit_once(" [").map(|(n, _)| n.trim().to_string()));
    let Some((text, _seats)) = build_hand_text(&prev, &hand) else {
        return Ok(Err("hand in progress has no blinds yet".into()));
    };
    let raw = match WinamaxParser.parse_hand(&text) {
        Ok(r) => r,
        Err(e) => return Ok(Err(format!("rebuilt hand does not parse: {e:?}"))),
    };
    let ch = match pd_model::canonicalize_hand_in_progress(raw) {
        Ok(c) => c,
        Err(e) => return Ok(Err(format!("rebuilt hand rejected: {e:?}"))),
    };
    let model = load_model(state, popup_id)?;
    let hits = situation_hits(&model, &ch);

    let street = hand
        .events
        .iter()
        .filter_map(|e| match e {
            LiveEvent::Round { street, .. } => Some(street_index(street)),
            _ => None,
        })
        .max()
        .unwrap_or(0);

    let hero_idx = hero_name
        .as_deref()
        .and_then(|h| ch.players.iter().position(|p| p.player_name == h));
    // The database the live table HUD actually reads (pinned, else active): player ids are
    // resolved in it, and the per-player values must be computed and cached under its path.
    let hud = crate::handlers_hud::hud_db(state).ok();
    let db_path = hud.as_ref().map(|(p, _)| p.clone());
    let db_guard = hud.as_ref().and_then(|(_, d)| d.read().ok());
    let resolve = |_seat_no: u8, name: &str| -> Option<u64> {
        if is_anonymous_name(name) {
            return None;
        }
        db_guard
            .as_ref()
            .and_then(|db| db.resolve_player_id(Room::Winamax, name).ok().flatten())
    };
    let is_fish = |pid: u64| -> bool {
        db_guard
            .as_ref()
            .and_then(|db| db.get_player_summary(pid).ok().flatten())
            .is_some_and(|s| {
                HudSeatStats::from_summary(&s, db_path.as_deref())
                    .archetype
                    .is_some_and(is_fish_archetype)
            })
    };
    let mut prepared = prepared_from_canonical(
        &ch,
        model,
        &hits,
        hero_idx,
        &resolve,
        &is_fish,
        hand.hand_id.clone(),
        street,
        hand.finished,
    );
    drop(db_guard);
    prepared.db_path = db_path;
    Ok(Ok(prepared))
}

/// Seat context (positions, in-position flags, folds, situation hits) of a canonical hand.
#[allow(clippy::too_many_arguments)]
fn prepared_from_canonical(
    ch: &CanonicalHand,
    model: Arc<DynModel>,
    hits: &[HashSet<i32>],
    hero_idx: Option<usize>,
    resolve: &dyn Fn(u8, &str) -> Option<u64>,
    is_fish: &dyn Fn(u64) -> bool,
    hand_id: String,
    street: usize,
    finished: bool,
) -> Prepared {
    // Acting order by seat: postflop clockwise from the button, preflop clockwise from BB.
    let n = ch.players.len();
    let mut by_seat: Vec<usize> = (0..n).collect();
    by_seat.sort_by_key(|&i| ch.players[i].rec.seat_no);
    let pos_of = |i: usize| Position::from_u8(ch.players[i].rec.position);
    let btn_rank = by_seat.iter().position(|&i| pos_of(i) == Position::Btn);
    let bb_rank = by_seat.iter().position(|&i| pos_of(i) == Position::Bb);
    let rank_after = |anchor: Option<usize>, i: usize| -> Option<usize> {
        let a = anchor?;
        let r = by_seat.iter().position(|&x| x == i)?;
        Some((r + n - a - 1) % n)
    };
    let hero_position = hero_idx.map(pos_of);
    let mut seats = Vec::new();
    let mut line = None;
    for (i, p) in ch.players.iter().enumerate() {
        if Some(i) == hero_idx {
            continue;
        }
        let rel = |anchor: Option<usize>| -> Option<bool> {
            let h = hero_idx?;
            Some(rank_after(anchor, i)? > rank_after(anchor, h)?)
        };
        let player_id = resolve(p.rec.seat_no, &p.player_name);
        if let (Some(h), Some(pid), Some(ip), None) = (hero_idx, player_id, rel(btn_rank), &p.folded_street) {
            if line.is_none() && street >= 1 && !finished && is_fish(pid) {
                line = line_hint(ch, h, i, ip, street);
            }
        }
        seats.push(PreparedSeat {
            name: p.player_name.clone(),
            seat_no: p.rec.seat_no,
            player_id,
            position: pos_of(i),
            ip_postflop: rel(btn_rank),
            ip_preflop: rel(bb_rank),
            folded: p.folded_street.is_some(),
            hits: hits.get(i).cloned().unwrap_or_default(),
        });
    }
    Prepared {
        model,
        hand_id,
        street,
        finished,
        players_dealt: n,
        players_left: ch.players.iter().filter(|p| p.folded_street.is_none()).count(),
        hero_position,
        hero_folded: hero_idx.is_some_and(|h| ch.players.get(h).is_some_and(|p| p.folded_street.is_some())),
        seats,
        line,
        db_path: None,
    }
}


// ============================================================================================
// 6. Hand replayer: the same tables for a stored hand cut at a replay step
// ============================================================================================

#[derive(Debug, Deserialize)]
pub struct DynReplayRequest {
    pub hand_uid: u64,
    /// Decisions (fold/check/call/bet/raise/all-in) already made at the replay step.
    pub decisions: usize,
    /// Street shown at the replay step: 0 preflop .. 3 river (4 = showdown, treated as river).
    pub street: usize,
    /// Seat whose point of view the replayer shows (hero, or the target player in mined hands);
    /// plays the hero's role in the HUD conditions. `None`: the hand's own hero.
    #[serde(default)]
    pub viewpoint_seat_no: Option<u8>,
    /// Database the hand was opened from; `None`: the pinned HUD database.
    #[serde(default)]
    pub db_path: Option<String>,
    /// Read the active database (the replayer's hands come from it).
    #[serde(default)]
    pub active_db: bool,
}

/// Hand text cut after `decisions` decisions: blinds kept, later actions, results and
/// other players' cards dropped, board limited to `street`.
fn cut_raw_hand(mut raw: pd_model::RawParsedHand, decisions: usize, street: usize) -> pd_model::RawParsedHand {
    let mut made = 0usize;
    let mut events = Vec::with_capacity(raw.events.len());
    for e in raw.events.drain(..) {
        if e.action.is_post() {
            events.push(e);
        } else if e.action.is_decision() {
            if made >= decisions {
                break;
            }
            made += 1;
            events.push(e);
        }
    }
    let max_street = events.iter().map(|e| e.street as usize).max().unwrap_or(0).min(3);
    let street = street.min(3).max(max_street);
    raw.events = events;
    let keep = match street {
        0 => 0u8,
        1 => 3,
        2 => 4,
        _ => 5,
    };
    for i in 0..3 {
        raw.boards.lens[i] = raw.boards.lens[i].min(keep);
    }
    if keep == 0 {
        raw.boards.num_boards = 0;
    }
    raw.is_rit = false;
    raw.total_pot_reported = None;
    for seat in raw.seats.iter_mut() {
        if !seat.is_hero {
            seat.hole_cards = pd_model::HoleCards::EMPTY;
        }
        seat.showed_hand = false;
        seat.mucked_hand = false;
    }
    raw
}

pub async fn hud_dynamic_replay(
    State(state): State<Arc<AppState>>,
    Json(req): Json<DynReplayRequest>,
) -> ApiResult<Json<DynTableResponse>> {
    let cfg = load_hud_config(&state);
    if !cfg.dynamic_enabled {
        return Ok(Json(DynTableResponse::inactive("dynamic HUD is off")));
    }
    let Some(popup_id) = cfg.dynamic_popup_id else {
        return Ok(Json(DynTableResponse::inactive("no dynamic HUD selected")));
    };
    let (min_hands, hide_folded) = (cfg.dynamic_min_hands, cfg.dynamic_hide_folded);
    let (replay_db, _) = crate::handlers_hud::hud_db_for(&state, req.db_path.as_deref(), req.active_db)?;
    let replay_db = Some(replay_db);
    let st = state.clone();
    let prepared = tokio::task::spawn_blocking(move || -> ApiResult<Result<Prepared, String>> {
        let (db_key, db_arc) = crate::handlers_hud::hud_db_for(&st, req.db_path.as_deref(), req.active_db)?;
        let db = db_arc.read().map_err(|_| ApiError::internal("db lock poisoned"))?;
        let Some(stored) = db.get_hand_by_uid(req.hand_uid)? else {
            return Ok(Err("hand not found".into()));
        };
        if stored.raw_text.trim().is_empty() {
            return Ok(Err("hand has no stored text".into()));
        }
        let raw = match pd_parsers::parse_hand_auto(&stored.raw_text) {
            Ok(r) => r,
            Err(e) => return Ok(Err(format!("hand text does not parse: {e:?}"))),
        };
        let hand_id = raw.room_hand_id.clone();
        let mut raw = cut_raw_hand(raw, req.decisions, req.street);
        if let Some(vp) = req.viewpoint_seat_no {
            if raw.seats.iter().any(|x| x.seat_no == vp) {
                for x in raw.seats.iter_mut() {
                    x.is_hero = x.seat_no == vp;
                }
            }
        }
        let street = raw.events.iter().map(|e| e.street as usize).max().unwrap_or(0).min(3).max(req.street.min(3));
        let ch = match pd_model::canonicalize_hand_in_progress(raw) {
            Ok(c) => c,
            Err(e) => return Ok(Err(format!("cut hand rejected: {e:?}"))),
        };
        let model = load_model(&st, popup_id)?;
        let hits = situation_hits(&model, &ch);
        let hero_idx = ch
            .players
            .iter()
            .position(|p| (p.rec.preflop_flags & pd_model::hand::pf_flags::IS_HERO) != 0);
        let ids: HashMap<u8, u64> = stored.players.iter().map(|p| (p.seat_no, p.player_id)).collect();
        let resolve = |seat_no: u8, name: &str| -> Option<u64> {
            if is_anonymous_name(name) {
                return None;
            }
            ids.get(&seat_no).copied()
        };
        let is_fish = |pid: u64| -> bool {
            db.get_player_summary(pid)
                .ok()
                .flatten()
                .is_some_and(|s| {
                    HudSeatStats::from_summary(&s, Some(&db_key))
                        .archetype
                        .is_some_and(is_fish_archetype)
                })
        };
        let finished = req.decisions > 0
            && ch.players.iter().filter(|p| p.folded_street.is_none()).count() <= 1;
        Ok(Ok(prepared_from_canonical(
            &ch,
            model,
            &hits,
            hero_idx,
            &resolve,
            &is_fish,
            hand_id,
            street,
            finished,
        )))
    })
    .await
    .map_err(|e| ApiError::internal(format!("dynamic HUD task: {e}")))??;
    let p = match prepared {
        Ok(p) => p,
        Err(reason) => return Ok(Json(DynTableResponse::inactive(reason))),
    };
    let seats = evaluate_seats(&state, &p, min_hands, hide_folded, replay_db.as_ref()).await;
    Ok(Json(DynTableResponse {
        active: true,
        reason: None,
        hand_id: Some(p.hand_id),
        street: p.street,
        finished: p.finished,
        line: if hide_folded && p.hero_folded { None } else { p.line },
        seats,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const PREV: &str = "Winamax Poker - CashGame - HandId: #23080989-119-1792678100 - Holdem no limit (0.10€/0.20€) - 2026/10/22 14:08:20 UTC
Table: 'Alcorcón 05' 9-max (real money) Seat #2 is the button
Seat 1: Incognito 1-6UGG (21.78€)
Seat 2: Incognito 2-ZZaI (20.61€)
Seat 3: Poker.EXP (20€)
Seat 4: Incognito 4-riHp (23.83€)
Seat 5: Incognito 5-Rot1 (23.75€)
Seat 6: Incognito 6-LuqJ (20.46€)
Seat 7: Incognito 7-q41n (19€)
Seat 8: Incognito 8-bLfz (22.37€)
Seat 9: Incognito 9-N7Nf (7.29€)
*** ANTE/BLINDS ***
";

    const LOG: &str = r#"1792677936727 inf [router] Navigate: wam://table?tblrk=cg.tamgr.cg_4.t49603&label=Alcorc%C3%B3n%2005
1 inf [table] 9 cg.tamgr.cg_4.t49603 hand 23080989-120-1792678137
1 inf [table] 9 cg.tamgr.cg_4.t49603 action SB login="Incognito 4" amount="0.1"
1 inf [table] 9 cg.tamgr.cg_4.t49603 action BB login="Incognito 5" amount="0.2"
1 inf [table] 9 cg.tamgr.cg_4.t49603 cards login="Poker.EXP" Qc,7c
1 inf [table] 9 cg.tamgr.cg_4.t49603 round pre-flop pot="0" totalPot="0.3"
1 inf [table] 9 cg.tamgr.cg_4.t49603 action call login="Incognito 6" amount="0.2"
1 inf [table] 9 cg.tamgr.cg_4.t49603 action call login="Incognito 7" amount="0.2"
1 inf [table] 9 cg.tamgr.cg_4.t49603 action fold login="Incognito 8"
1 inf [table] 9 cg.tamgr.cg_4.t49603 action fold login="Incognito 9"
1 inf [table] 9 cg.tamgr.cg_4.t49603 action fold login="Incognito 1"
1 inf [table] 9 cg.tamgr.cg_4.t49603 action raise login="Incognito 2" amount="1"
1 inf [table] 9 cg.tamgr.cg_4.t49603 action fold login="Poker.EXP"
1 inf [table] 9 cg.tamgr.cg_4.t49603 action call login="Incognito 4" amount="1"
1 inf [table] 9 cg.tamgr.cg_4.t49603 action fold login="Incognito 5" amount="0.2"
1 inf [table] 9 cg.tamgr.cg_4.t49603 action call login="Incognito 6" amount="1"
1 inf [table] 9 cg.tamgr.cg_4.t49603 action call login="Incognito 7" amount="1"
1 inf [table] 9 cg.tamgr.cg_4.t49603 round flop board="7h,4s,3h" pot="4.2" totalPot="0"
1 inf [table] 9 cg.tamgr.cg_4.t49603 action check login="Incognito 4"
1 inf [table] 9 cg.tamgr.cg_4.t49603 action check login="Incognito 6"
"#;

    fn tail_from(text: &str) -> LogTail {
        let mut t = LogTail::default();
        for l in text.lines() {
            t.ingest_line(l);
        }
        t
    }

    #[test]
    fn log_lines_build_a_parseable_hand_in_progress() {
        let t = tail_from(LOG);
        assert_eq!(t.labels.get("cg.tamgr.cg_4.t49603").map(String::as_str), Some("Alcorcón 05"));
        let hand = t.hands.get("cg.tamgr.cg_4.t49603").unwrap();
        assert_eq!(hand.hand_id, "23080989-120-1792678137");
        let prev = parse_prev_hand(PREV).unwrap();
        let (text, seats) = build_hand_text(&prev, hand).unwrap();
        assert_eq!(seats.len(), 9);
        assert!(text.contains("Seat #3 is the button"), "{text}");
        assert!(text.contains("Incognito 2-ZZaI raises 0.8€ to 1€"), "{text}");
        assert!(text.contains("Incognito 4-riHp calls 0.9€"), "{text}");
        assert!(text.contains("*** FLOP *** [7h 4s 3h]"), "{text}");
        let raw = WinamaxParser.parse_hand(&text).expect("parse");
        let ch = pd_model::canonicalize_hand_in_progress(raw).expect("canonical");
        assert_eq!(ch.players.len(), 9);
        let p2 = ch.players.iter().find(|p| p.player_name == "Incognito 2-ZZaI").unwrap();
        assert_eq!(Position::from_u8(p2.rec.position), Position::Co);
        let folded = ch.players.iter().filter(|p| p.folded_street.is_some()).count();
        assert_eq!(folded, 5);
    }

    #[test]
    fn percent_decode_never_panics_on_multibyte_text() {
        assert_eq!(percent_decode("Alcorc%C3%B3n%2005"), "Alcorcón 05");
        // A non-ASCII character right after `%` used to panic (str sliced inside a char).
        assert_eq!(percent_decode("a%ób"), "a%ób");
        assert_eq!(percent_decode("%é"), "%é");
        assert_eq!(percent_decode("x%4"), "x%4");
        assert_eq!(percent_decode("%zz+1"), "%zz 1");
        let line = "1 inf [router] Navigate: wam://table?tblrk=cg.t1&label=%éé";
        assert_eq!(parse_router_label(line), Some(("cg.t1".into(), "%éé".into())));
    }

    #[test]
    fn newcomer_next_to_a_seat_zero_does_not_underflow() {
        let prev = PrevHand {
            header: String::new(),
            table_name: "T".into(),
            table_max: 6,
            seats: vec![
                PrevSeat { seat_no: 0, name: "zero".into(), stack: 10.0 },
                PrevSeat { seat_no: 3, name: "three".into(), stack: 10.0 },
            ],
            bb: 0.2,
            currency: "€",
        };
        let ev = |login: &str| LiveEvent::Action { kind: "call".into(), login: login.into(), amount: Some(0.2) };
        let hand = LiveHand {
            hand_id: "1".into(),
            events: vec![ev("zero"), ev("newbie"), ev("three")],
            finished: false,
        };
        let seats = current_seating(&prev, &hand);
        let newbie = seats.iter().find(|s| s.1 == "newbie").expect("newcomer seated");
        assert_eq!(newbie.0, 1);
    }

    #[test]
    fn reattaching_to_a_new_log_drops_old_views_and_heroes() {
        let mut t = tail_from(LOG);
        assert_eq!(t.views.get("9").map(String::as_str), Some("cg.tamgr.cg_4.t49603"));
        assert!(!t.heroes.is_empty());
        t.attach(PathBuf::from("2.log"), 100);
        assert!(t.views.is_empty() && t.heroes.is_empty() && t.hands.is_empty());
        // Table labels are kept (reopened tables are labelled again anyway).
        assert!(!t.labels.is_empty());
    }

    #[test]
    fn dynamic_hud_positions_use_the_app_labels() {
        assert_eq!(position_name(Position::Utg), "EP1");
        assert_eq!(position_name(Position::Utg2), "MP");
        assert_eq!(position_name(Position::Ep), "EP");
        assert_eq!(position_name(Position::Unknown), "");
    }

    #[test]
    fn players_skipped_by_the_action_are_not_dealt() {
        // Incognito 8 left: Incognito 9 acted right after Incognito 7.
        let log = LOG.replace(
            "1 inf [table] 9 cg.tamgr.cg_4.t49603 action fold login=\"Incognito 8\"\n",
            "",
        );
        let t = tail_from(&log);
        let hand = t.hands.get("cg.tamgr.cg_4.t49603").unwrap();
        let prev = parse_prev_hand(PREV).unwrap();
        let (_, seats) = build_hand_text(&prev, hand).unwrap();
        assert_eq!(seats.len(), 8);
        assert!(!seats.iter().any(|s| s.1.starts_with("Incognito 8")));
    }

    #[test]
    fn display_ranges_and_masks() {
        assert!(in_range(Some(&RangeF64 { left: Some(0.0), right: Some(14.0) }), 14.0));
        assert!(!in_range(Some(&RangeF64 { left: Some(15.0), right: None }), 14.0));
        // H2N bit 4 = BTN
        assert!(mask_ok(Some(4), Some(Position::Btn)));
        assert!(!mask_ok(Some(4), Some(Position::Co)));
        assert!(mask_ok(Some(2047), None));
        assert!(!mask_ok(Some(2), None));
    }
}
