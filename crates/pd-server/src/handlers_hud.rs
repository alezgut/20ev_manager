//! Live table HUD: reads the newest hand of a running Winamax table straight from the room's
//! hand-history file (seating is available ~1–3 s after each hand ends, before any import), then
//! resolves every seated nickname against the active database and returns O(1) per-player summary
//! stats (`meta.sqlite::player_summary`) for the desktop overlay.
//!
//! No statistic is ever imputed: a player without a sample returns `None` (rendered as `--`).

use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use axum::extract::State;
use axum::Json;
use pd_model::{canonicalize_and_verify, Room};
use pd_parsers::group_b::winamax::WinamaxParser;
use pd_parsers::RoomParser;
use pd_storage::{hand_summary_by_seat, PlayerSummaryDelta, PlayerSummaryRecord};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

/// Settings key for the persisted HUD configuration JSON (`HudConfig`).
pub const SETTING_HUD_CONFIG: &str = "hud_config_json";

/// Tail window read from the end of a live hand-history file. A single Winamax cash hand is
/// ~1–3 KB, so 64 KB always contains the last complete hand.
const TAIL_BYTES: u64 = 64 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct HudConfig {
    /// Master switch for table overlays in the desktop app.
    pub enabled: bool,
    /// Extra hand-history folders to search (in addition to auto-detected Winamax folders).
    pub hh_dirs: Vec<String>,
    /// Popup opened when a HUD panel is clicked (`None` = first popup in the list).
    pub popup_id: Option<i64>,
    /// Panel opacity `0.3..=1.0`.
    pub opacity: f64,
    /// Font scale `0.6..=2.0`.
    pub scale: f64,
    /// Show the dynamic HUD (imported H2N3 HUD with per-situation display options) next to
    /// the panels, driven by the hand in progress from the Winamax client log.
    pub dynamic_enabled: bool,
    /// Popup id of that HUD (`None` = off).
    pub dynamic_popup_id: Option<i64>,
    /// Dynamic HUD only for opponents with at least this many hands in the database.
    pub dynamic_min_hands: u64,
    /// Hide the dynamic HUD of players who have folded in the current hand (whatever the
    /// imported HUD's own `hide_when_player_folded` says).
    pub dynamic_hide_folded: bool,
    /// Database the table HUD reads (`None` = whichever database is active in the main window).
    /// Pinning keeps the HUD on the playing database while another one (e.g. a candidate's
    /// hands) is open in the main window.
    pub db_path: Option<String>,
}

impl Default for HudConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            hh_dirs: Vec::new(),
            popup_id: None,
            opacity: 0.92,
            scale: 1.0,
            dynamic_enabled: false,
            dynamic_popup_id: None,
            dynamic_min_hands: 10_000,
            dynamic_hide_folded: true,
            db_path: None,
        }
    }
}

impl HudConfig {
    fn sanitized(mut self) -> Self {
        self.opacity = if self.opacity.is_finite() { self.opacity.clamp(0.3, 1.0) } else { 0.92 };
        self.scale = if self.scale.is_finite() { self.scale.clamp(0.6, 2.0) } else { 1.0 };
        self.hh_dirs = self
            .hh_dirs
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && s.len() < 1024)
            .take(16)
            .collect();
        self.popup_id = self.popup_id.filter(|&p| p > 0);
        self.dynamic_popup_id = self.dynamic_popup_id.filter(|&p| p > 0);
        self.dynamic_min_hands = self.dynamic_min_hands.min(10_000_000);
        self.db_path = self
            .db_path
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && s.len() < 1024);
        self
    }
}

/// Last known pinned HUD database, mirrored from the HUD config so callers that must not take
/// the global config lock (database eviction) can read it.
fn pinned_hud_db_cell() -> &'static Mutex<Option<PathBuf>> {
    static CELL: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
    CELL.get_or_init(|| Mutex::new(None))
}

fn remember_pinned_hud_db(cfg: &HudConfig) {
    // A poisoned cell must not silently drop the pinning (the HUD would read the active base).
    *pinned_hud_db_cell().lock().unwrap_or_else(std::sync::PoisonError::into_inner) =
        cfg.db_path.as_deref().map(PathBuf::from);
}

/// The database the HUD is pinned to, as last loaded or saved (no config lock taken).
pub fn pinned_hud_db_path(_state: &AppState) -> Option<PathBuf> {
    pinned_hud_db_cell().lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone()
}

/// Database for every table-HUD read: the pinned one when set and openable, else the active one.
pub fn hud_db(state: &AppState) -> ApiResult<(PathBuf, Arc<std::sync::RwLock<pd_storage::Database>>)> {
    if let Some(p) = pinned_hud_db_path(state) {
        match state.db_by_path(&p) {
            Ok(v) => return Ok(v),
            Err(e) => tracing::warn!("pinned HUD database {} unavailable: {e:?}", p.display()),
        }
    }
    state.active_db()
}

/// Database for a HUD read: the one the caller names, or the active one for the replayer
/// (it shows hands from the active database, and player ids are per database), else the
/// pinned table-HUD database.
pub fn hud_db_for(
    state: &AppState,
    db_path: Option<&str>,
    active_db: bool,
) -> ApiResult<(PathBuf, Arc<std::sync::RwLock<pd_storage::Database>>)> {
    match db_path.map(str::trim).filter(|p| !p.is_empty()) {
        Some(p) => state.db_by_path(std::path::Path::new(p)),
        None if active_db => state.active_db(),
        None => hud_db(state),
    }
}

pub fn load_hud_config(state: &AppState) -> HudConfig {
    let raw = state
        .global_config
        .lock()
        .ok()
        .and_then(|cfg| cfg.get_setting(SETTING_HUD_CONFIG).ok().flatten());
    let cfg = raw
        .and_then(|r| serde_json::from_str::<HudConfig>(&r).ok())
        .unwrap_or_default()
        .sanitized();
    remember_pinned_hud_db(&cfg);
    cfg
}

pub async fn get_hud_config(State(state): State<Arc<AppState>>) -> ApiResult<Json<HudConfig>> {
    Ok(Json(load_hud_config(&state)))
}

pub async fn put_hud_config(
    State(state): State<Arc<AppState>>,
    Json(req): Json<HudConfig>,
) -> ApiResult<Json<HudConfig>> {
    let cfg_val = req.sanitized();
    let raw = serde_json::to_string(&cfg_val)
        .map_err(|e| ApiError::internal(format!("serialize hud config: {e}")))?;
    {
        let mut cfg = state
            .global_config
            .lock()
            .map_err(|_| ApiError::internal("config lock poisoned"))?;
        cfg.set_setting(SETTING_HUD_CONFIG, &raw)?;
    }
    remember_pinned_hud_db(&cfg_val);
    Ok(Json(cfg_val))
}

// ============================================================================
// Hand-history location
// ============================================================================

/// How long the list of auto-detected history folders (and the hero found in them) is reused:
/// the overlay polls several times a second per table.
const HISTORY_DIRS_TTL: std::time::Duration = std::time::Duration::from_secs(30);
/// How long a table's history file path is reused (while the file still exists).
const TABLE_FILE_TTL: std::time::Duration = std::time::Duration::from_secs(5);

/// [`scan_winamax_history_dirs`], cached for [`HISTORY_DIRS_TTL`].
pub fn winamax_history_dirs() -> Vec<PathBuf> {
    type DirsCache = Option<(std::time::Instant, Vec<PathBuf>)>;
    static C: OnceLock<Mutex<DirsCache>> = OnceLock::new();
    let cell = C.get_or_init(|| Mutex::new(None));
    if let Some((at, v)) = cell.lock().unwrap_or_else(std::sync::PoisonError::into_inner).as_ref()
        && at.elapsed() < HISTORY_DIRS_TTL
    {
        return v.clone();
    }
    let v = scan_winamax_history_dirs();
    *cell.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some((std::time::Instant::now(), v.clone()));
    v
}

type TableFileCache = HashMap<(Vec<PathBuf>, String), (std::time::Instant, PathBuf)>;

fn table_file_cache() -> &'static Mutex<TableFileCache> {
    static C: OnceLock<Mutex<TableFileCache>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

/// [`find_table_file`] with a [`TABLE_FILE_TTL`] cache of found paths; a cached path is used only
/// while it still exists (a miss is never cached: a table's first file may appear any moment).
pub fn find_table_file_cached(dirs: &[PathBuf], table_name: &str) -> Option<PathBuf> {
    let key = (dirs.to_vec(), table_name.to_string());
    {
        let c = table_file_cache().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((at, p)) = c.get(&key)
            && at.elapsed() < TABLE_FILE_TTL
            && p.is_file()
        {
            return Some(p.clone());
        }
    }
    let found = find_table_file(dirs, table_name)?;
    let mut c = table_file_cache().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if c.len() > 256 {
        c.retain(|_, (at, _)| at.elapsed() < TABLE_FILE_TTL);
    }
    c.insert(key, (std::time::Instant::now(), found.clone()));
    Some(found)
}

/// Auto-detected Winamax hand-history folders: `%APPDATA%\winamax\documents\accounts\*\history`
/// (current Electron client) and `Documents\Winamax Poker\accounts\*\history` (legacy client).
pub fn scan_winamax_history_dirs() -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(ad) = std::env::var_os("APPDATA") {
        roots.push(PathBuf::from(ad).join("winamax").join("documents").join("accounts"));
    }
    if let Some(up) = std::env::var_os("USERPROFILE") {
        roots.push(PathBuf::from(up).join("Documents").join("Winamax Poker").join("accounts"));
    }
    let mut out = Vec::new();
    for root in roots {
        if let Ok(rd) = std::fs::read_dir(&root) {
            for ent in rd.flatten() {
                let hist = ent.path().join("history");
                if hist.is_dir() {
                    out.push(hist);
                }
            }
        }
    }
    out
}

/// Finds the newest hand-history file of `table_name` across `dirs`.
///
/// Winamax names live files `YYYYMMDD_<table name>_real_holdem_no-limit.txt` (one per table per
/// day), so the table name sits between the first `_` and the trailing `_real_` / `_play_` part.
pub fn find_table_file(dirs: &[PathBuf], table_name: &str) -> Option<PathBuf> {
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    for dir in dirs {
        let Ok(rd) = std::fs::read_dir(dir) else {
            continue;
        };
        for ent in rd.flatten() {
            let name = ent.file_name().to_string_lossy().to_string();
            if !file_name_matches_table(&name, table_name) {
                continue;
            }
            let Ok(meta) = ent.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
            if best.as_ref().is_none_or(|(t, _)| mtime > *t) {
                best = Some((mtime, ent.path()));
            }
        }
    }
    best.map(|(_, p)| p)
}

fn file_name_matches_table(file_name: &str, table_name: &str) -> bool {
    let Some(stem) = file_name.strip_suffix(".txt") else {
        return false;
    };
    if stem.ends_with("_summary") {
        return false;
    }
    let Some((date, rest)) = stem.split_once('_') else {
        return false;
    };
    if date.len() != 8 || !date.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    for marker in ["_real_", "_play_"] {
        if let Some(pos) = rest.rfind(marker) {
            return &rest[..pos] == table_name;
        }
    }
    false
}

/// Reads the last complete hand from the tail of a hand-history file.
pub fn read_last_hand(path: &Path) -> std::io::Result<Option<String>> {
    let mut f = std::fs::File::open(path)?;
    let len = f.metadata()?.len();
    let start = len.saturating_sub(TAIL_BYTES);
    f.seek(SeekFrom::Start(start))?;
    let mut buf = Vec::with_capacity((len - start) as usize);
    f.read_to_end(&mut buf)?;
    let text = String::from_utf8_lossy(&buf);
    Ok(last_hand_from_text(&text).map(str::to_string))
}

fn last_hand_from_text(text: &str) -> Option<&str> {
    let pos = text.rfind("Winamax Poker - ")?;
    let hand = text[pos..].trim();
    if hand.is_empty() { None } else { Some(hand) }
}

// ============================================================================
// Minimal Winamax header parser (seating only — no accounting, never quarantines)
// ============================================================================

#[derive(Clone, Debug, PartialEq)]
pub struct LiveSeat {
    pub seat_no: u8,
    pub name: String,
    pub stack_units: i64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct LiveTableState {
    pub hand_id: String,
    pub table_name: String,
    pub table_max: u8,
    pub button_seat: u8,
    pub bb_units: i64,
    pub hero_name: Option<String>,
    pub seats: Vec<LiveSeat>,
    pub header: String,
}

pub fn parse_live_winamax_hand(hand: &str) -> Option<LiveTableState> {
    let mut lines = hand.lines().map(|l| l.trim_end_matches('\r'));
    let header = lines.next()?.trim().to_string();
    if !header.starts_with("Winamax Poker - ") {
        return None;
    }
    let hand_id = header
        .split("HandId: #")
        .nth(1)
        .and_then(|s| s.split_whitespace().next())
        .unwrap_or("")
        .to_string();
    let bb_units = header
        .rfind('(')
        .and_then(|open| {
            let inner = &header[open + 1..];
            let close = inner.find(')')?;
            let (_, bb) = inner[..close].split_once('/')?;
            pd_model::parse_units(bb.trim())
        })
        .unwrap_or(0);

    let mut table_name = String::new();
    let mut table_max = 0u8;
    let mut button_seat = 0u8;
    let mut seats = Vec::new();
    let mut hero_name = None;
    for line in lines {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("Table: ").or_else(|| line.strip_prefix("Table ")) {
            // Table: 'Holdem NL20 SH Real 02' 6-max (real money) Seat #3 is the button
            if let Some(q1) = rest.find('\'') {
                if let Some(q2) = rest.rfind('\'') {
                    if q2 > q1 {
                        table_name = rest[q1 + 1..q2].to_string();
                        let after = &rest[q2 + 1..];
                        table_max = after
                            .split_whitespace()
                            .find_map(|t| t.strip_suffix("-max").and_then(|n| n.parse().ok()))
                            .unwrap_or(0);
                        button_seat = after
                            .split("Seat #")
                            .nth(1)
                            .and_then(|s| s.split_whitespace().next())
                            .and_then(|n| n.parse().ok())
                            .unwrap_or(0);
                    }
                }
            }
        } else if let Some(rest) = line.strip_prefix("Seat ") {
            let Some((no, tail)) = rest.split_once(": ") else {
                continue;
            };
            let Ok(seat_no) = no.trim().parse::<u8>() else {
                continue;
            };
            let Some(open) = tail.rfind(" (") else {
                continue;
            };
            let name = tail[..open].to_string();
            let stack_tok = tail[open + 2..].trim_end_matches(')');
            let stack_tok = stack_tok.split(',').next().unwrap_or("").trim();
            let stack_units = pd_model::parse_units(stack_tok).unwrap_or(0);
            seats.push(LiveSeat { seat_no, name, stack_units });
        } else if let Some(rest) = line.strip_prefix("Dealt to ") {
            if let Some(open) = rest.rfind(" [") {
                hero_name = Some(rest[..open].to_string());
            }
        } else if line.starts_with("*** ") {
            // Seating section is over once the first street marker appears (keep scanning for
            // `Dealt to`, which follows `*** ANTE/BLINDS ***`).
            if line.starts_with("*** PRE-FLOP") {
                break;
            }
        }
    }
    if seats.is_empty() {
        return None;
    }
    if table_max == 0 {
        table_max = seats.iter().map(|s| s.seat_no).max().unwrap_or(6).max(2);
    }
    Some(LiveTableState {
        hand_id,
        table_name,
        table_max,
        button_seat,
        bb_units,
        hero_name,
        seats,
        header,
    })
}

// ============================================================================
// Incognito tables: stats of the current sitting only
// ============================================================================

/// Longest break between two hands of one incognito sitting (the table was left otherwise).
const INCOGNITO_MAX_GAP_SECS: i64 = 15 * 60;
/// Most bytes read from the end of a table's file for incognito sittings (hundreds of hands).
const INCOGNITO_READ_BYTES: u64 = 4 * 1024 * 1024;

/// One hand of an incognito table: who sat where and their summary deltas for that hand.
#[derive(Clone, Debug)]
struct IncognitoHand {
    timestamp_utc: i64,
    /// `(seat_no, incognito name, summary delta)`: the name is `Some` for an incognito opponent
    /// (`Incognito 3` or `Incognito 3-riHp`); the delta is empty if the hand did not parse.
    seats: Vec<(u8, Option<String>, PlayerSummaryDelta)>,
}

struct IncognitoFileCache {
    len: u64,
    modified: Option<SystemTime>,
    hands: Arc<Vec<IncognitoHand>>,
}

fn incognito_cache() -> &'static Mutex<HashMap<PathBuf, IncognitoFileCache>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, IncognitoFileCache>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Splits Winamax hand-history text into hands (each starts with a `Winamax Poker - ` header).
fn split_winamax_hands(text: &str) -> Vec<&str> {
    let starts: Vec<usize> = text.match_indices("Winamax Poker - ").map(|(i, _)| i).collect();
    let mut out = Vec::with_capacity(starts.len());
    for (k, &st) in starts.iter().enumerate() {
        let end = starts.get(k + 1).copied().unwrap_or(text.len());
        let hand = text[st..end].trim();
        if !hand.is_empty() {
            out.push(hand);
        }
    }
    out
}

fn parse_incognito_hand(hand: &str) -> Option<IncognitoHand> {
    let live = parse_live_winamax_hand(hand)?;
    let ts = hand_timestamp_utc(&live.header).unwrap_or(0);
    let deltas: HashMap<u8, PlayerSummaryDelta> = WinamaxParser
        .parse_hand(hand)
        .ok()
        .and_then(|raw| canonicalize_and_verify(raw, 0, 0).ok())
        .map(|ch| {
            let recs: Vec<_> = ch.players.iter().map(|p| p.rec).collect();
            hand_summary_by_seat(&ch.hand_rec, &ch.events, &recs).into_iter().collect()
        })
        .unwrap_or_default();
    Some(IncognitoHand {
        timestamp_utc: ts,
        seats: live
            .seats
            .iter()
            .map(|s| {
                let anon = (live.hero_name.as_deref() != Some(s.name.as_str()) && is_incognito_name(&s.name))
                    .then(|| s.name.clone());
                (s.seat_no, anon, deltas.get(&s.seat_no).copied().unwrap_or_default())
            })
            .collect(),
    })
}

/// `2026/12/05 20:07:02 UTC` from a Winamax header line.
fn hand_timestamp_utc(header: &str) -> Option<i64> {
    let i = header.rfind(" - ")?;
    let t = header[i + 3..].trim().trim_end_matches(" UTC");
    let (date, time) = t.split_once(' ')?;
    let mut d = date.split('/').map(|x| x.parse::<i64>());
    let (y, m, day) = (d.next()?.ok()?, d.next()?.ok()?, d.next()?.ok()?);
    let mut hms = time.split(':').map(|x| x.parse::<i64>());
    let (hh, mm, ss) = (hms.next()?.ok()?, hms.next()?.ok()?, hms.next()?.ok()?);
    // Days from civil (Howard Hinnant).
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hh * 3600 + mm * 60 + ss)
}

/// Parsed hands of an incognito table's file, re-read only when the file changes.
fn incognito_hands(path: &Path) -> std::io::Result<Arc<Vec<IncognitoHand>>> {
    let meta = std::fs::metadata(path)?;
    let (len, modified) = (meta.len(), meta.modified().ok());
    if let Ok(cache) = incognito_cache().lock() {
        if let Some(c) = cache.get(path) {
            if c.len == len && c.modified == modified {
                return Ok(c.hands.clone());
            }
        }
    }
    let mut f = std::fs::File::open(path)?;
    let start = len.saturating_sub(INCOGNITO_READ_BYTES);
    f.seek(SeekFrom::Start(start))?;
    let mut buf = Vec::with_capacity((len - start) as usize);
    f.read_to_end(&mut buf)?;
    let text = String::from_utf8_lossy(&buf);
    let mut chunks = split_winamax_hands(&text);
    if start > 0 && !chunks.is_empty() {
        chunks.remove(0); // the first hand may be cut at the window start
    }
    let hands: Arc<Vec<IncognitoHand>> = Arc::new(chunks.into_iter().filter_map(parse_incognito_hand).collect());
    if let Ok(mut cache) = incognito_cache().lock() {
        if cache.len() > 64 {
            cache.clear();
        }
        cache.insert(path.to_path_buf(), IncognitoFileCache { len, modified, hands: hands.clone() });
    }
    Ok(hands)
}

/// Stats of whoever sits at `seat_no` now: hands going back from the newest one while that seat
/// stayed taken by the same incognito name (`Incognito N`, or `Incognito N-XXXX` whose code
/// changes with the player) without a break longer than `INCOGNITO_MAX_GAP_SECS`.
/// An empty seat in any hand ends the sitting (someone else may sit down after it).
fn incognito_sitting_stats(hands: &[IncognitoHand], seat_no: u8) -> Option<HudSeatStats> {
    let mut sum = PlayerSummaryDelta::default();
    let mut newer_ts: Option<i64> = None;
    let mut who: Option<&str> = None;
    for h in hands.iter().rev() {
        let Some((_, anon, d)) = h.seats.iter().find(|(s, _, _)| *s == seat_no) else {
            break;
        };
        let Some(name) = anon.as_deref() else {
            break;
        };
        if who.is_some_and(|w| w != name) {
            break;
        }
        who = Some(name);
        if newer_ts.is_some_and(|t| t - h.timestamp_utc > INCOGNITO_MAX_GAP_SECS) {
            break;
        }
        newer_ts = Some(h.timestamp_utc);
        sum.hands += d.hands;
        sum.vpip_opps += d.vpip_opps;
        sum.vpip_count += d.vpip_count;
        sum.pfr_count += d.pfr_count;
        sum.three_bet_opps += d.three_bet_opps;
        sum.three_bet_count += d.three_bet_count;
        sum.saw_flop_count += d.saw_flop_count;
        sum.wtsd_count += d.wtsd_count;
        sum.wwsf_count += d.wwsf_count;
        sum.won_sd_count += d.won_sd_count;
        sum.net_bb_sum += d.net_bb_sum;
        sum.ev_bb_sum += d.ev_bb_sum;
    }
    if sum.hands <= 0 {
        return None;
    }
    let u = |v: i64| v.max(0) as u64;
    let rec = PlayerSummaryRecord {
        hands: u(sum.hands),
        vpip_opps: u(sum.vpip_opps),
        vpip_count: u(sum.vpip_count),
        pfr_count: u(sum.pfr_count),
        three_bet_opps: u(sum.three_bet_opps),
        three_bet_count: u(sum.three_bet_count),
        saw_flop_count: u(sum.saw_flop_count),
        wtsd_count: u(sum.wtsd_count),
        wwsf_count: u(sum.wwsf_count),
        won_sd_count: u(sum.won_sd_count),
        net_bb_sum: sum.net_bb_sum,
        ev_bb_sum: sum.ev_bb_sum,
        ..Default::default()
    };
    Some(HudSeatStats::from_summary(&rec, None))
}

/// Winamax incognito tables name every opponent `Incognito N` after their seat number, so the
/// name never identifies a player across sittings: only the current sitting can have stats.
pub fn is_anonymous_name(name: &str) -> bool {
    name.strip_prefix("Incognito ")
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// `Incognito N-XXXX` (Winamax since late 2026): seat number plus a code given for one sitting
/// and never seen again. The name does identify the player, but only until he leaves the table:
/// his stats in the database are this sitting's, and a note on the name would never show again.
pub fn is_sitting_code_name(name: &str) -> bool {
    name.strip_prefix("Incognito ")
        .and_then(|rest| rest.split_once('-'))
        .is_some_and(|(n, code)| {
            !n.is_empty()
                && n.bytes().all(|b| b.is_ascii_digit())
                && !code.is_empty()
                && !code.contains(char::is_whitespace)
        })
}

/// Either incognito name: `Incognito N` or `Incognito N-XXXX`.
pub fn is_incognito_name(name: &str) -> bool {
    is_anonymous_name(name) || is_sitting_code_name(name)
}

// ============================================================================
// API
// ============================================================================

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HudTableRequest {
    /// Table name as in the `Table: '...'` line (window title without the `Winamax ` prefix).
    pub table_name: String,
    #[serde(default)]
    pub room: Option<String>,
}

#[derive(Clone, Debug, Serialize, Default)]
pub struct HudSeatStats {
    pub hands: u64,
    pub vpip: Option<f64>,
    pub pfr: Option<f64>,
    pub three_bet: Option<f64>,
    pub wtsd: Option<f64>,
    pub wwsf: Option<f64>,
    pub wsd: Option<f64>,
    pub bb_per_100: Option<f64>,
    /// Postflop aggression frequency (AFQ), when already computed for this player (fish only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub afq: Option<f64>,
    /// Opponent type: fish types `maniac`, `passive_phone`, `aggro_phone`, `passive_folder`,
    /// `aggro_folder`; regulars `lag`, `tag`, `nit`, `tight_passive`. `None` below
    /// `ARCHETYPE_MIN_HANDS` or when no rule fits.
    pub archetype: Option<&'static str>,
}

/// Fewest hands before an archetype is shown.
pub const ARCHETYPE_MIN_HANDS: u64 = 100;

/// Inputs of the archetype rules.
#[derive(Clone, Copy, Debug, Default)]
pub struct ArchetypeInput {
    pub hands: u64,
    pub vpip: Option<f64>,
    pub pfr: Option<f64>,
    pub three_bet: Option<f64>,
    /// WTSD % of flops seen, with the number of flops seen.
    pub wtsd: Option<f64>,
    pub saw_flop: u64,
    /// Postflop aggression frequency % with its opportunities, once computed.
    pub afq: Option<(f64, u64)>,
}

/// Flops seen before WTSD decides phone/folder (fewer: VPIP decides, as the coach does).
pub const FISH_WTSD_MIN_FLOPS: u64 = 30;
/// AFQ opportunities before it decides aggressive/passive (fewer: PFR decides).
pub const FISH_AFQ_MIN_OPPS: u64 = 50;

/// `true` for the fish archetypes (shown with the coach's fish hints and line cheat sheet).
pub fn is_fish_archetype(a: &str) -> bool {
    matches!(a, "maniac" | "passive_phone" | "aggro_phone" | "passive_folder" | "aggro_folder")
}

/// Opponent archetype, rules checked in order. Fish follow the coach's model (Inferno /
/// GreenLine, agreed with the user 2026-12-06): type = phone (WTSD >= 30) or folder, subtype =
/// aggressive or passive; on a small sample VPIP gives the type (>= 45: phone) and PFR the
/// subtype (>= 15: aggressive); with enough data WTSD and postflop AFQ (>= 40: aggressive).
/// maniac VPIP>=45 & PFR>=30; fish VPIP>=30 & VPIP-PFR>=12; lag VPIP 28..45 & PFR>=22 &
/// 3Bet>=8; tag VPIP 18..28 & PFR>=14 & VPIP-PFR<=8; nit VPIP<16; tight_passive VPIP<24 &
/// PFR/VPIP<0.5.
pub fn classify_archetype(i: ArchetypeInput) -> Option<&'static str> {
    if i.hands < ARCHETYPE_MIN_HANDS {
        return None;
    }
    let (v, p) = (i.vpip?, i.pfr?);
    let gap = v - p;
    if v >= 45.0 && p >= 30.0 {
        Some("maniac")
    } else if v >= 30.0 && gap >= 12.0 {
        let phone = match i.wtsd {
            Some(w) if i.saw_flop >= FISH_WTSD_MIN_FLOPS => w >= 30.0,
            _ => v >= 45.0,
        };
        let aggro = match i.afq {
            Some((a, opps)) if opps >= FISH_AFQ_MIN_OPPS => a >= 40.0,
            _ => p >= 15.0,
        };
        Some(match (phone, aggro) {
            (true, true) => "aggro_phone",
            (true, false) => "passive_phone",
            (false, true) => "aggro_folder",
            (false, false) => "passive_folder",
        })
    } else if (28.0..45.0).contains(&v) && p >= 22.0 && i.three_bet.is_some_and(|t| t >= 8.0) {
        Some("lag")
    } else if (18.0..=28.0).contains(&v) && p >= 14.0 && gap <= 8.0 {
        Some("tag")
    } else if v < 16.0 {
        Some("nit")
    } else if v < 24.0 && v > 0.0 && p / v < 0.5 {
        Some("tight_passive")
    } else {
        None
    }
}

// ---------------------------------------------------------------------------------------------
// Postflop AFQ of fish: not in the O(1) summary, so it is computed in the background with the
// stat engine and cached; until then the PFR proxy decides the fish subtype.
// ---------------------------------------------------------------------------------------------

const AFQ_TTL_SECS: u64 = 600;

/// AFQ cache key: player ids are per database, so the database path is part of the key.
type AfqKey = (PathBuf, u64);

#[allow(clippy::type_complexity)]
fn afq_cache() -> &'static Mutex<(HashMap<AfqKey, (std::time::Instant, Option<(f64, u64)>)>, std::collections::HashSet<AfqKey>)> {
    static C: OnceLock<Mutex<(HashMap<AfqKey, (std::time::Instant, Option<(f64, u64)>)>, std::collections::HashSet<AfqKey>)>> =
        OnceLock::new();
    C.get_or_init(|| Mutex::new((HashMap::new(), std::collections::HashSet::new())))
}

/// Cached AFQ (% and opportunities) of a player of the database `db`, if computed recently.
pub fn afq_cached(db: &Path, pid: u64) -> Option<(f64, u64)> {
    let c = afq_cache().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    c.0.get(&(db.to_path_buf(), pid))
        .and_then(|(at, v)| (at.elapsed().as_secs() < AFQ_TTL_SECS).then_some(*v))
        .flatten()
}

fn afq_store(db: &Path, pid: u64, v: Option<(f64, u64)>) {
    let mut c = afq_cache().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let key = (db.to_path_buf(), pid);
    c.1.remove(&key);
    if c.0.len() > 4096 {
        c.0.retain(|_, (at, _)| at.elapsed().as_secs() < AFQ_TTL_SECS);
    }
    c.0.insert(key, (std::time::Instant::now(), v));
}

/// Starts background AFQ computations for the given fish players of the database `db` (the one
/// their ids were resolved in) that have no fresh value.
pub fn request_afq(
    state: &Arc<AppState>,
    db: (PathBuf, Arc<std::sync::RwLock<pd_storage::Database>>),
    pids: &[u64],
) {
    let (db_key, db) = db;
    let mut todo = Vec::new();
    {
        let mut c = afq_cache().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        for &pid in pids {
            let key = (db_key.clone(), pid);
            let fresh = c.0.get(&key).is_some_and(|(at, _)| at.elapsed().as_secs() < AFQ_TTL_SECS);
            if !fresh && c.1.insert(key) {
                todo.push(pid);
            }
        }
    }
    if todo.is_empty() {
        return;
    }
    let registry = state.default_registry.clone();
    tokio::task::spawn_blocking(move || {
        for pid in todo {
            let v = db.read().ok().and_then(|db| {
                pd_stats::StatEngine::compute(
                    &db,
                    &registry,
                    &pd_stats::Subject::player(pid),
                    &pd_stats::QueryFilter::default(),
                    &["AFQ"],
                )
                .ok()
                .and_then(|res| res.get("AFQ").and_then(|r| r.pct.map(|p| (p, r.opps))))
            });
            afq_store(&db_key, pid, v);
        }
    });
}

impl HudSeatStats {
    /// Headline stats from a summary row; `db` is the database the row was read from (keys the
    /// cached AFQ, `None`: no AFQ).
    pub fn from_summary(sum: &PlayerSummaryRecord, db: Option<&Path>) -> Self {
        let (vpip, pfr, three_bet) = (sum.vpip_pct(), sum.pfr_pct(), sum.three_bet_pct());
        let afq = match db {
            Some(db) if sum.player_id != 0 => afq_cached(db, sum.player_id),
            _ => None,
        };
        let archetype = classify_archetype(ArchetypeInput {
            hands: sum.hands,
            vpip,
            pfr,
            three_bet,
            wtsd: sum.wtsd_pct(),
            saw_flop: sum.saw_flop_count,
            afq,
        });
        HudSeatStats {
            hands: sum.hands,
            vpip,
            pfr,
            three_bet,
            wtsd: sum.wtsd_pct(),
            wwsf: sum.wwsf_pct(),
            wsd: sum.won_sd_pct(),
            bb_per_100: sum.bb_per_100(),
            afq: afq.map(|a| a.0),
            archetype,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct HudSeatDto {
    pub seat_no: u8,
    pub name: String,
    pub stack_bb: Option<f64>,
    pub is_hero: bool,
    pub is_button: bool,
    pub anonymous: bool,
    pub player_id: Option<u64>,
    /// `None` = no sample in the active database (rendered `--`, never `0`).
    pub stats: Option<HudSeatStats>,
    /// `stats` cover only the current sitting at this seat (incognito tables).
    pub sitting_stats: bool,
}

#[derive(Debug, Serialize)]
pub struct HudTableResponse {
    pub found: bool,
    pub reason: Option<String>,
    pub room: String,
    pub table_name: String,
    pub hand_id: Option<String>,
    pub table_max: u8,
    pub button_seat: u8,
    pub hero_seat: Option<u8>,
    pub anonymous_table: bool,
    pub file_name: Option<String>,
    pub file_age_secs: Option<u64>,
    pub seats: Vec<HudSeatDto>,
}

impl HudTableResponse {
    fn not_found(table_name: &str, reason: impl Into<String>) -> Self {
        Self {
            found: false,
            reason: Some(reason.into()),
            room: "winamax".into(),
            table_name: table_name.to_string(),
            hand_id: None,
            table_max: 0,
            button_seat: 0,
            hero_seat: None,
            anonymous_table: false,
            file_name: None,
            file_age_secs: None,
            seats: Vec::new(),
        }
    }
}

pub async fn hud_table(
    State(state): State<Arc<AppState>>,
    Json(req): Json<HudTableRequest>,
) -> ApiResult<Json<HudTableResponse>> {
    let table_name = req.table_name.trim().to_string();
    if table_name.is_empty() || table_name.len() > 200 {
        return Err(ApiError::bad_request("table_name must be 1..200 chars"));
    }
    if let Some(r) = req.room.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if !r.eq_ignore_ascii_case("winamax") {
            return Err(ApiError::bad_request("only room 'winamax' is supported by the live HUD"));
        }
    }
    let cfg = load_hud_config(&state);
    let state_cl = state.clone();
    let (resp, hud) = tokio::task::spawn_blocking(move || -> ApiResult<(HudTableResponse, Option<HudDb>)> {
        // One database for the whole response: player ids, summaries and the AFQ requested below.
        let hud = hud_db(&state_cl).ok();
        let resp = hud_table_blocking(hud.as_ref(), cfg, table_name)?;
        Ok((resp, hud))
    })
    .await
    .map_err(|e| ApiError::internal(format!("join error: {e}")))??;
    if let Some(hud) = hud {
        let fish: Vec<u64> = resp
            .seats
            .iter()
            .filter(|s| s.stats.as_ref().is_some_and(needs_afq))
            .filter_map(|s| s.player_id)
            .collect();
        request_afq(&state, hud, &fish);
    }
    Ok(Json(resp))
}

/// A database handle with its path (the key of the per-database caches).
type HudDb = (PathBuf, Arc<std::sync::RwLock<pd_storage::Database>>);

fn hud_table_blocking(hud: Option<&HudDb>, cfg: HudConfig, table_name: String) -> ApiResult<HudTableResponse> {
    {
        let mut dirs: Vec<PathBuf> = cfg.hh_dirs.iter().map(PathBuf::from).collect();
        dirs.extend(winamax_history_dirs());
        if let Some(resp) = fast_fold_response(hud, &table_name, &dirs) {
            return Ok(resp);
        }
        let Some(path) = find_table_file_cached(&dirs, &table_name) else {
            return Ok(HudTableResponse::not_found(&table_name, "hand history file not found"));
        };
        let file_age_secs = std::fs::metadata(&path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .map(|d| d.as_secs());
        let hand = read_last_hand(&path)
            .map_err(|e| ApiError::internal(format!("read hand history: {e}")))?;
        let Some(live) = hand.as_deref().and_then(parse_live_winamax_hand) else {
            return Ok(HudTableResponse::not_found(&table_name, "no complete hand in file yet"));
        };

        let incognito = live.seats.iter().any(|s| {
            live.hero_name.as_deref() != Some(s.name.as_str()) && is_incognito_name(&s.name)
        });
        let incognito_hands = if incognito { incognito_hands(&path).ok() } else { None };
        let db_guard = hud.and_then(|(_, d)| d.read().ok());
        let db_key = hud.map(|(p, _)| p.as_path());
        let mut seats = Vec::with_capacity(live.seats.len());
        let mut hero_seat = None;
        let mut anonymous_seen = false;
        for s in &live.seats {
            let is_hero = live.hero_name.as_deref() == Some(s.name.as_str());
            if is_hero {
                hero_seat = Some(s.seat_no);
            }
            // `Incognito 4-riHp`: one sitting under this name, so the database row (when the
            // hands are imported) is exactly this sitting, with the full hover card.
            let coded = !is_hero && is_sitting_code_name(&s.name);
            let anonymous = !is_hero && is_incognito_name(&s.name);
            anonymous_seen |= anonymous;
            let from_db = || {
                let db = db_guard.as_ref()?;
                let pid = db.resolve_player_id(Room::Winamax, &s.name).ok().flatten()?;
                let stats = db
                    .get_player_summary(pid)
                    .ok()
                    .flatten()
                    .filter(|sum| sum.hands > 0)
                    .map(|sum| HudSeatStats::from_summary(&sum, db_key));
                Some((pid, stats))
            };
            let from_file = || incognito_hands.as_deref().and_then(|h| incognito_sitting_stats(h, s.seat_no));
            let (player_id, stats) = if !anonymous {
                from_db().map_or((None, None), |(pid, stats)| (Some(pid), stats))
            } else if coded {
                match from_db() {
                    Some((pid, Some(stats))) => (Some(pid), Some(stats)),
                    // Not imported (yet): the sitting's hands from the table file.
                    _ => (None, from_file()),
                }
            } else {
                (None, from_file())
            };
            seats.push(HudSeatDto {
                seat_no: s.seat_no,
                name: s.name.clone(),
                stack_bb: (live.bb_units > 0)
                    .then(|| s.stack_units as f64 / live.bb_units as f64),
                is_hero,
                is_button: s.seat_no == live.button_seat,
                anonymous,
                player_id,
                stats,
                sitting_stats: anonymous,
            });
        }
        Ok(HudTableResponse {
            found: true,
            reason: None,
            room: "winamax".into(),
            table_name: if live.table_name.is_empty() { table_name } else { live.table_name },
            hand_id: Some(live.hand_id),
            table_max: live.table_max,
            button_seat: live.button_seat,
            hero_seat,
            anonymous_table: anonymous_seen,
            file_name: path.file_name().map(|n| n.to_string_lossy().to_string()),
            file_age_secs,
            seats,
        })
    }
}

/// [`scan_hero_from_history`], a found login reused for [`HISTORY_DIRS_TTL`] (it reads the
/// metadata of every history file).
fn hero_from_history(dirs: &[PathBuf]) -> Option<String> {
    type HeroCache = Option<(std::time::Instant, Vec<PathBuf>, String)>;
    static C: OnceLock<Mutex<HeroCache>> = OnceLock::new();
    let cell = C.get_or_init(|| Mutex::new(None));
    if let Some((at, d, hero)) = cell.lock().unwrap_or_else(std::sync::PoisonError::into_inner).as_ref()
        && at.elapsed() < HISTORY_DIRS_TTL
        && d.as_slice() == dirs
    {
        return Some(hero.clone());
    }
    let hero = scan_hero_from_history(dirs)?;
    *cell.lock().unwrap_or_else(std::sync::PoisonError::into_inner) =
        Some((std::time::Instant::now(), dirs.to_vec(), hero.clone()));
    Some(hero)
}

/// Hero login from the newest hand-history file (`Dealt to <hero> [..]`).
fn scan_hero_from_history(dirs: &[PathBuf]) -> Option<String> {
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    for dir in dirs {
        let Ok(rd) = std::fs::read_dir(dir) else { continue };
        for ent in rd.flatten() {
            let Ok(meta) = ent.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            let t = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
            if best.as_ref().is_none_or(|(bt, _)| t > *bt) {
                best = Some((t, ent.path()));
            }
        }
    }
    let text = read_last_hand(&best?.1).ok().flatten()?;
    text.lines()
        .find_map(|l| l.trim().strip_prefix("Dealt to "))
        .and_then(|r| r.rsplit_once(" [").map(|(n, _)| n.trim().to_string()))
}

/// Escape (fast-fold) window `Nevada 13`: the players change every hand and the history file is
/// written only after it, so the seating comes from the client's protocol log (`TABLE:STATUS`).
fn fast_fold_response(hud: Option<&HudDb>, table_name: &str, dirs: &[PathBuf]) -> Option<HudTableResponse> {
    let (rk, log_hero) = crate::hud_live::fast_fold_table(table_name)?;
    let Some(st) = crate::winamax_ipc::table_status(&rk) else {
        return Some(HudTableResponse::not_found(table_name, "fast-fold table: no seating yet"));
    };
    let hero = log_hero.or_else(|| hero_from_history(dirs));
    let db_guard = hud.and_then(|(_, d)| d.read().ok());
    let db_key = hud.map(|(p, _)| p.as_path());
    let mut seats = Vec::with_capacity(st.seats.len());
    let mut hero_seat = None;
    for s in &st.seats {
        let is_hero = hero.as_deref() == Some(s.login.as_str());
        if is_hero {
            hero_seat = Some(s.seat_no);
        }
        let (player_id, stats) = match &db_guard {
            Some(db) => {
                let pid = db.resolve_player_id(Room::Winamax, &s.login).ok().flatten();
                let stats = pid
                    .and_then(|p| db.get_player_summary(p).ok().flatten())
                    .filter(|sum| sum.hands > 0)
                    .map(|sum| HudSeatStats::from_summary(&sum, db_key));
                (pid, stats)
            }
            None => (None, None),
        };
        seats.push(HudSeatDto {
            seat_no: s.seat_no,
            name: s.login.clone(),
            stack_bb: Some(s.stack / st.bb),
            is_hero,
            is_button: Some(s.seat_no) == st.button_seat,
            anonymous: false,
            player_id,
            stats,
            sitting_stats: false,
        });
    }
    let age = st.age_secs();
    Some(HudTableResponse {
        found: true,
        reason: None,
        room: "winamax".into(),
        table_name: table_name.to_string(),
        hand_id: Some(st.hand_id),
        table_max: 6,
        button_seat: st.button_seat.unwrap_or(0),
        hero_seat,
        anonymous_table: false,
        file_name: None,
        // Real age of the last `TABLE:STATUS` (sent at every hand start), so the overlay's
        // stale-data guard works for Escape tables as well.
        file_age_secs: Some(age),
        seats,
    })
}

/// Fish whose subtype still comes from the PFR proxy.
fn needs_afq(st: &HudSeatStats) -> bool {
    st.afq.is_none() && st.archetype.is_some_and(is_fish_archetype)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ih(ts: i64, seats: &[(u8, bool)]) -> IncognitoHand {
        let named: Vec<(u8, Option<String>)> =
            seats.iter().map(|&(s, a)| (s, a.then(|| format!("Incognito {s}")))).collect();
        ih_named(ts, &named)
    }

    fn ih_named(ts: i64, seats: &[(u8, Option<String>)]) -> IncognitoHand {
        let d = PlayerSummaryDelta { hands: 1, vpip_opps: 1, vpip_count: 1, ..Default::default() };
        IncognitoHand { timestamp_utc: ts, seats: seats.iter().map(|(s, a)| (*s, a.clone(), d)).collect() }
    }

    #[test]
    fn coded_incognito_names_are_one_sitting() {
        assert!(is_sitting_code_name("Incognito 4-riHp"));
        assert!(is_sitting_code_name("Incognito 12-ab3D"));
        assert!(!is_sitting_code_name("Incognito 4"));
        assert!(!is_sitting_code_name("Incognito 4-"));
        assert!(!is_sitting_code_name("Incognito -riHp"));
        assert!(!is_sitting_code_name("Incognito Fan-club"));
        assert!(!is_sitting_code_name("Incognito 4-ri Hp"));
        assert!(!is_anonymous_name("Incognito 4-riHp"));
        assert!(is_incognito_name("Incognito 4-riHp") && is_incognito_name("Incognito 4"));
        assert!(!is_incognito_name("Poker.EXP"));

        // Seat 2 changed hands without ever being empty: the code tells the players apart.
        let s = |n: &str| Some(n.to_string());
        let hands = vec![
            ih_named(0, &[(2, s("Incognito 2-AAAA")), (3, s("Incognito 3-CCCC"))]),
            ih_named(10, &[(2, s("Incognito 2-AAAA")), (3, s("Incognito 3-CCCC"))]),
            ih_named(20, &[(2, s("Incognito 2-BBBB")), (3, s("Incognito 3-CCCC"))]),
        ];
        assert_eq!(incognito_sitting_stats(&hands, 2).unwrap().hands, 1);
        assert_eq!(incognito_sitting_stats(&hands, 3).unwrap().hands, 3);
    }

    #[test]
    fn afq_cache_is_per_database() {
        let (a, b) = (Path::new("D:/test/afq_a.pddb"), Path::new("D:/test/afq_b.pddb"));
        let pid = 777_001;
        afq_store(a, pid, Some((55.0, 80)));
        assert_eq!(afq_cached(a, pid), Some((55.0, 80)));
        // Same player id in another database: another player, no value.
        assert_eq!(afq_cached(b, pid), None);
        afq_store(b, pid, Some((20.0, 60)));
        assert_eq!(afq_cached(a, pid), Some((55.0, 80)));
        assert_eq!(afq_cached(b, pid), Some((20.0, 60)));

        // The fish subtype follows the AFQ of the database the summary was read from.
        let sum = PlayerSummaryRecord {
            player_id: pid,
            hands: 300,
            vpip_opps: 300,
            vpip_count: 150,
            pfr_count: 15,
            ..Default::default()
        };
        assert_eq!(HudSeatStats::from_summary(&sum, Some(a)).archetype, Some("aggro_phone"));
        assert_eq!(HudSeatStats::from_summary(&sum, Some(b)).archetype, Some("passive_phone"));
        assert_eq!(HudSeatStats::from_summary(&sum, None).afq, None);
    }

    #[test]
    fn archetypes_follow_the_agreed_rules() {
        let c = |v: f64, p: f64, t: f64| {
            classify_archetype(ArchetypeInput {
                hands: 200,
                vpip: Some(v),
                pfr: Some(p),
                three_bet: Some(t),
                ..Default::default()
            })
        };
        assert_eq!(c(50.0, 35.0, 15.0), Some("maniac"));
        // Small sample: VPIP gives the type, PFR the subtype.
        assert_eq!(c(48.0, 10.0, 3.0), Some("passive_phone"));
        assert_eq!(c(48.0, 18.0, 3.0), Some("aggro_phone"));
        assert_eq!(c(34.0, 10.0, 5.0), Some("passive_folder"));
        assert_eq!(c(34.0, 18.0, 5.0), Some("aggro_folder"));
        // Enough flops / AFQ opportunities: WTSD and AFQ decide.
        let big = |wtsd: f64, afq: f64| {
            classify_archetype(ArchetypeInput {
                hands: 2000,
                vpip: Some(40.0),
                pfr: Some(10.0),
                three_bet: Some(3.0),
                wtsd: Some(wtsd),
                saw_flop: 600,
                afq: Some((afq, 900)),
            })
        };
        assert_eq!(big(34.0, 45.0), Some("aggro_phone"));
        assert_eq!(big(25.0, 30.0), Some("passive_folder"));
        assert_eq!(c(32.0, 26.0, 10.0), Some("lag"));
        assert_eq!(c(32.0, 26.0, 5.0), None);
        assert_eq!(c(23.0, 19.0, 7.0), Some("tag"));
        assert_eq!(c(13.0, 10.0, 3.0), Some("nit"));
        assert_eq!(c(20.0, 8.0, 2.0), Some("tight_passive"));
        assert_eq!(
            classify_archetype(ArchetypeInput {
                hands: 99,
                vpip: Some(50.0),
                pfr: Some(35.0),
                three_bet: Some(15.0),
                ..Default::default()
            }),
            None
        );
    }

    #[test]
    fn winamax_header_timestamp() {
        let h = "Winamax Poker - CashGame - HandId: #1-2-3 - Holdem no limit (0.10€/0.25€) - 2026/12/05 20:07:02 UTC";
        assert_eq!(hand_timestamp_utc(h), Some(1_796_501_222));
    }

    #[test]
    fn incognito_sitting_stops_at_empty_seat_long_break_or_named_player() {
        let hands = vec![
            ih(0, &[(1, true), (2, true)]),
            ih(10, &[(2, true)]),                // seat 1 empty: whoever sits there later is new
            ih(20, &[(1, true), (2, true)]),
            ih(30, &[(1, true), (2, true)]),
            ih(30 + INCOGNITO_MAX_GAP_SECS + 1, &[(1, true), (2, true), (3, false)]),
            ih(40 + INCOGNITO_MAX_GAP_SECS, &[(1, true), (2, true), (3, false)]),
        ];
        // Seat 1: the last two hands only (long break before them).
        assert_eq!(incognito_sitting_stats(&hands, 1).unwrap().hands, 2);
        assert_eq!(incognito_sitting_stats(&hands, 2).unwrap().hands, 2);
        // A named (non-incognito) seat never gets sitting stats; an absent seat has none.
        assert!(incognito_sitting_stats(&hands, 3).is_none());
        assert!(incognito_sitting_stats(&hands, 4).is_none());
        assert_eq!(incognito_sitting_stats(&hands, 1).unwrap().vpip, Some(100.0));
    }

    const TWO_HANDS: &str = "Winamax Poker - CashGame - HandId: #1-1-1 - Holdem no limit (0.10€/0.25€) - 2026/12/04 17:17:47 UTC\r\n\
Table: 'Holdem NL20 SH Real 02' 6-max (real money) Seat #3 is the button\r\n\
Seat 1: PlayerA (32.58€)\r\n\
Seat 2: PlayerB (27.27€)\r\n\
*** ANTE/BLINDS ***\r\n\
PlayerA posts small blind 0.10€\r\n\
PlayerB posts big blind 0.25€\r\n\
*** PRE-FLOP ***\r\n\
PlayerA folds\r\n\
*** SUMMARY ***\r\n\
Total pot 0.35€ | No rake\r\n\
\n\
Winamax Poker - CashGame - HandId: #1-2-2 - Holdem no limit (0.10€/0.25€) - 2026/12/04 17:18:35 UTC\r\n\
Table: 'Holdem NL20 SH Real 02' 6-max (real money) Seat #4 is the button\r\n\
Seat 1: PlayerA (32.58€)\r\n\
Seat 3: Incognito 3 (26.21€)\r\n\
Seat 4: Hero.Nick (25€)\r\n\
Seat 6: Some Name (25.25€)\r\n\
*** ANTE/BLINDS ***\r\n\
Some Name posts small blind 0.10€\r\n\
PlayerA posts big blind 0.25€\r\n\
Dealt to Hero.Nick [6s 3s]\r\n\
*** PRE-FLOP ***\r\n\
Hero.Nick folds\r\n";

    #[test]
    fn last_hand_and_seating_parse() {
        let hand = last_hand_from_text(TWO_HANDS).expect("last hand");
        assert!(hand.contains("#1-2-2"));
        let live = parse_live_winamax_hand(hand).expect("parse");
        assert_eq!(live.hand_id, "1-2-2");
        assert_eq!(live.table_name, "Holdem NL20 SH Real 02");
        assert_eq!(live.table_max, 6);
        assert_eq!(live.button_seat, 4);
        assert_eq!(live.bb_units, pd_model::parse_units("0.25").unwrap());
        assert_eq!(live.hero_name.as_deref(), Some("Hero.Nick"));
        let names: Vec<&str> = live.seats.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, vec!["PlayerA", "Incognito 3", "Hero.Nick", "Some Name"]);
        assert_eq!(live.seats[3].seat_no, 6);
        assert!(is_anonymous_name("Incognito 3"));
        assert!(!is_anonymous_name("Incognito"));
        assert!(!is_anonymous_name("IncognitoFan 3"));
    }

    #[test]
    fn table_file_name_matching() {
        let t = "Holdem NL20 SH Real 04";
        assert!(file_name_matches_table("20261205_Holdem NL20 SH Real 04_real_holdem_no-limit.txt", t));
        assert!(!file_name_matches_table("20261205_Holdem NL20 SH Real 041_real_holdem_no-limit.txt", t));
        assert!(!file_name_matches_table("20261205_Holdem NL20 SH Real Incognito 04_real_holdem_no-limit.txt", t));
        assert!(!file_name_matches_table("Holdem NL20 SH Real 04_real_holdem_no-limit.txt", t));
        assert!(file_name_matches_table("20261205_Alcorcón 06_real_holdem_no-limit.txt", "Alcorcón 06"));
        assert!(!file_name_matches_table(
            "20261002_MAJOR MYSTERY(1177646833)_real_holdem_no-limit_summary.txt",
            "MAJOR MYSTERY(1177646833)"
        ));
    }

    #[test]
    fn newest_matching_file_wins() {
        let dir = std::env::temp_dir().join(format!("pd_hud_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let old = dir.join("20261204_Nevada_real_holdem_no-limit.txt");
        let new = dir.join("20261205_Nevada_real_holdem_no-limit.txt");
        std::fs::write(&old, TWO_HANDS).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(&new, TWO_HANDS).unwrap();
        let found = find_table_file(std::slice::from_ref(&dir), "Nevada").unwrap();
        assert_eq!(found, new);
        let hand = read_last_hand(&found).unwrap().unwrap();
        assert!(hand.starts_with("Winamax Poker - CashGame - HandId: #1-2-2"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cached_table_file_is_dropped_once_deleted() {
        let base = Path::new("D:/TEMP");
        let base = if base.is_dir() { base.to_path_buf() } else { std::env::temp_dir() };
        let dir = base.join(format!("pd_hud_cache_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let dirs = vec![dir.clone()];
        assert_eq!(find_table_file_cached(&dirs, "Lyon"), None);
        let old = dir.join("20261204_Lyon_real_holdem_no-limit.txt");
        let new = dir.join("20261205_Lyon_real_holdem_no-limit.txt");
        std::fs::write(&old, TWO_HANDS).unwrap();
        // A miss is not cached: the new file is found at once.
        assert_eq!(find_table_file_cached(&dirs, "Lyon"), Some(old.clone()));
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(&new, TWO_HANDS).unwrap();
        // Within the TTL the cached path is reused...
        assert_eq!(find_table_file_cached(&dirs, "Lyon"), Some(old.clone()));
        // ...but never once it is gone.
        std::fs::remove_file(&old).unwrap();
        assert_eq!(find_table_file_cached(&dirs, "Lyon"), Some(new));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

// ============================================================================
// Stats for known players (`POST /api/hud/players`): used by the hand replayer to draw the same
// HUD panels as the live table overlay, so the HUD can be tuned on stored hands.
// ============================================================================

#[derive(Debug, Deserialize)]
pub struct HudPlayersRequest {
    pub player_ids: Vec<u64>,
    /// Replayer: read the active database, where its hands come from.
    #[serde(default)]
    pub active_db: bool,
    /// Database the ids belong to (replayer); `None`: the pinned HUD database.
    #[serde(default)]
    pub db_path: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct HudPlayerStatsEntry {
    pub player_id: u64,
    pub stats: Option<HudSeatStats>,
}

#[derive(Debug, Serialize)]
pub struct HudPlayersResponse {
    pub players: Vec<HudPlayerStatsEntry>,
}

pub async fn hud_players(
    State(state): State<Arc<AppState>>,
    Json(req): Json<HudPlayersRequest>,
) -> ApiResult<Json<HudPlayersResponse>> {
    if req.player_ids.len() > 32 {
        return Err(ApiError::bad_request("at most 32 player_ids"));
    }
    let hud = hud_db_for(&state, req.db_path.as_deref(), req.active_db)?;
    let (db_key, db) = hud.clone();
    let ids = req.player_ids;
    let resp = tokio::task::spawn_blocking(move || -> ApiResult<HudPlayersResponse> {
        let db = db
            .read()
            .map_err(|_| ApiError::internal("database lock poisoned"))?;
        let players = ids
            .into_iter()
            .map(|pid| HudPlayerStatsEntry {
                player_id: pid,
                stats: db
                    .get_player_summary(pid)
                    .ok()
                    .flatten()
                    .filter(|sum| sum.hands > 0)
                    .map(|sum| HudSeatStats::from_summary(&sum, Some(&db_key))),
            })
            .collect();
        Ok(HudPlayersResponse { players })
    })
    .await
    .map_err(|e| ApiError::internal(format!("hud players task: {e}")))??;
    let fish: Vec<u64> = resp
        .players
        .iter()
        .filter(|p| p.stats.as_ref().is_some_and(needs_afq))
        .map(|p| p.player_id)
        .collect();
    request_afq(&state, hud, &fish);
    Ok(Json(resp))
}

// ---------------------------------------------------------------------------------------------
// Hover card: a few more stats per player, computed on demand from the stat engine (the
// O(1) summary table only holds VPIP/PFR/3Bet/WTSD/WWSF/W$SD). Results are cached briefly so a
// player hovered on several tables (or again a few seconds later) costs one scan.
// ---------------------------------------------------------------------------------------------

/// Stat ids from the built-in canonical pack shown on the hover card, in response field order.
const HUD_DETAIL_STATS: [&str; 11] = [
    "FOLD_TO_3BET",
    "CBET_FLOP",
    "FOLD_TO_CBET_FLOP",
    "STEAL",
    "CHECK_RAISE_FLOP",
    "DONK_FLOP",
    "FOURBET",
    "RFI_BTN",
    "BB_FOLD_VS_BTN_STEAL",
    "BB_3BET_VS_BTN_STEAL",
    "FOLD_TO_4BET",
];

const HUD_DETAIL_TTL_SECS: u64 = 30;

#[derive(Debug, Deserialize)]
pub struct HudDetailRequest {
    pub player_id: u64,
    /// Replayer: read the active database, where its hands come from.
    #[serde(default)]
    pub active_db: bool,
    /// Database the id belongs to (replayer); `None`: the pinned HUD database.
    #[serde(default)]
    pub db_path: Option<String>,
}

/// One frequency stat: `pct` is `None` without opportunities (rendered as `--`).
#[derive(Clone, Debug, Default, Serialize)]
pub struct HudDetailStat {
    pub pct: Option<f64>,
    pub opps: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct HudDetailResponse {
    pub player_id: u64,
    pub fold_to_3bet: HudDetailStat,
    pub cbet: HudDetailStat,
    pub fold_to_cbet: HudDetailStat,
    pub steal: HudDetailStat,
    pub check_raise: HudDetailStat,
    pub donk: HudDetailStat,
    pub four_bet: HudDetailStat,
    pub btn_steal: HudDetailStat,
    pub bb_fold_vs_btn: HudDetailStat,
    pub bb_3bet_vs_btn: HudDetailStat,
    /// Made a 3-bet as first action, faced a 4-bet, folded.
    pub fold_to_4bet: HudDetailStat,
    /// Preflop against the active GTO template: open / vs open / vs 3-bet (empty without one).
    pub gto: Vec<crate::gto_preflop::GroupSummary>,
}

/// Hover-card stats for any stat-engine subject; `pid` (0 for an alias) labels the response and
/// keys the GTO comparison, which runs only for a single player.
fn detail_for(
    db_key: &Path,
    db: &pd_storage::Database,
    registry: &pd_stats::StatRegistry,
    subject: &pd_stats::Subject,
    pid: u64,
    gto_template: Option<&crate::gto_preflop::GtoTemplate>,
) -> ApiResult<HudDetailResponse> {
    let res = pd_stats::StatEngine::compute(
        db,
        registry,
        subject,
        &pd_stats::QueryFilter::default(),
        &HUD_DETAIL_STATS,
    )?;
    let get = |id: &str| {
        res.get(id)
            .map(|r| HudDetailStat { pct: r.pct, opps: r.opps })
            .unwrap_or_default()
    };
    Ok(HudDetailResponse {
        player_id: pid,
        fold_to_3bet: get(HUD_DETAIL_STATS[0]),
        cbet: get(HUD_DETAIL_STATS[1]),
        fold_to_cbet: get(HUD_DETAIL_STATS[2]),
        steal: get(HUD_DETAIL_STATS[3]),
        check_raise: get(HUD_DETAIL_STATS[4]),
        donk: get(HUD_DETAIL_STATS[5]),
        four_bet: get(HUD_DETAIL_STATS[6]),
        btn_steal: get(HUD_DETAIL_STATS[7]),
        bb_fold_vs_btn: get(HUD_DETAIL_STATS[8]),
        bb_3bet_vs_btn: get(HUD_DETAIL_STATS[9]),
        fold_to_4bet: get(HUD_DETAIL_STATS[10]),
        gto: match (gto_template, pid) {
            (Some(t), p) if p != 0 => crate::gto_preflop::player_groups_cached(db_key, db, t, p),
            _ => Vec::new(),
        },
    })
}

// ---------------------------------------------------------------------------------------------
// The same card inside a popup (block «HUD» of the coach popup): for the popup's subject, a
// player or an alias, on the database the popup is evaluated on.
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct HudSubjectCardRequest {
    pub subject: crate::dto::SubjectSpec,
    /// Popup's database; `None`: the active one.
    #[serde(default)]
    pub db_path: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct HudSubjectCardResponse {
    pub stats: Option<HudSeatStats>,
    pub detail: Option<HudDetailResponse>,
}

fn subject_card_cache() -> &'static Mutex<HashMap<String, (std::time::Instant, HudSubjectCardResponse)>> {
    static C: OnceLock<Mutex<HashMap<String, (std::time::Instant, HudSubjectCardResponse)>>> =
        OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

pub async fn hud_subject_card(
    State(state): State<Arc<AppState>>,
    Json(req): Json<HudSubjectCardRequest>,
) -> ApiResult<Json<HudSubjectCardResponse>> {
    let (db_key, db) = hud_db_for(&state, req.db_path.as_deref(), true)?;
    let key = format!(
        "{}|{}",
        db_key.display(),
        serde_json::to_string(&req.subject).unwrap_or_default()
    );
    if let Ok(cache) = subject_card_cache().lock() {
        if let Some((at, resp)) = cache.get(&key) {
            if at.elapsed().as_secs() < HUD_DETAIL_TTL_SECS {
                return Ok(Json(resp.clone()));
            }
        }
    }
    let registry = state.default_registry.clone();
    let gto_template = crate::gto_preflop::active_template(&state);
    let st = state.clone();
    let spec = req.subject;
    let db_path = db_key.clone();
    let resp = tokio::task::spawn_blocking(move || -> ApiResult<HudSubjectCardResponse> {
        let db = db
            .read()
            .map_err(|_| ApiError::internal("database lock poisoned"))?;
        let (subject, _) = crate::dto::resolve_subject_global(&st, &db, &spec)?;
        let pids: Vec<u64> = match &subject {
            pd_stats::Subject::SinglePlayer(p) => vec![*p],
            pd_stats::Subject::Alias { members, .. } => members.iter().map(|m| m.player_id).collect(),
            _ => return Ok(HudSubjectCardResponse { stats: None, detail: None }),
        };
        // Headline numbers: the players' summary rows added up (as on the table HUD).
        let mut sum = PlayerSummaryRecord {
            player_id: if pids.len() == 1 { pids[0] } else { 0 },
            ..Default::default()
        };
        for &p in &pids {
            if let Some(r) = db.get_player_summary(p).ok().flatten() {
                sum.hands += r.hands;
                sum.vpip_opps += r.vpip_opps;
                sum.vpip_count += r.vpip_count;
                sum.pfr_count += r.pfr_count;
                sum.three_bet_opps += r.three_bet_opps;
                sum.three_bet_count += r.three_bet_count;
                sum.saw_flop_count += r.saw_flop_count;
                sum.wtsd_count += r.wtsd_count;
                sum.wwsf_count += r.wwsf_count;
                sum.won_sd_count += r.won_sd_count;
                sum.net_bb_sum += r.net_bb_sum;
                sum.ev_bb_sum += r.ev_bb_sum;
            }
        }
        if sum.hands == 0 {
            return Ok(HudSubjectCardResponse { stats: None, detail: None });
        }
        // AFQ through the stat engine, so the player type uses it for an alias as well.
        let afq = pd_stats::StatEngine::compute(
            &db,
            &registry,
            &subject,
            &pd_stats::QueryFilter::default(),
            &["AFQ"],
        )
        .ok()
        .and_then(|res| res.get("AFQ").and_then(|r| r.pct.map(|p| (p, r.opps))));
        // AFQ and archetype are set just below from the engine's AFQ, not from the cache.
        let mut stats = HudSeatStats::from_summary(&sum, None);
        stats.afq = afq.map(|a| a.0);
        stats.archetype = classify_archetype(ArchetypeInput {
            hands: sum.hands,
            vpip: stats.vpip,
            pfr: stats.pfr,
            three_bet: stats.three_bet,
            wtsd: stats.wtsd,
            saw_flop: sum.saw_flop_count,
            afq,
        });
        let pid = if pids.len() == 1 { pids[0] } else { 0 };
        let detail = detail_for(&db_path, &db, &registry, &subject, pid, gto_template.as_deref())?;
        Ok(HudSubjectCardResponse { stats: Some(stats), detail: Some(detail) })
    })
    .await
    .map_err(|e| ApiError::internal(format!("hud subject card task: {e}")))??;
    if let Ok(mut cache) = subject_card_cache().lock() {
        if cache.len() > 128 {
            cache.retain(|_, (at, _)| at.elapsed().as_secs() < HUD_DETAIL_TTL_SECS);
        }
        cache.insert(key, (std::time::Instant::now(), resp.clone()));
    }
    Ok(Json(resp))
}

/// Drops cached hover cards (the GTO template changed).
pub fn clear_hud_detail_cache() {
    if let Ok(mut c) = hud_detail_cache().lock() {
        c.clear();
    }
    if let Ok(mut c) = subject_card_cache().lock() {
        c.clear();
    }
}

type HudDetailCache = HashMap<(String, u64), (std::time::Instant, HudDetailResponse)>;

fn hud_detail_cache() -> &'static Mutex<HudDetailCache> {
    static C: OnceLock<Mutex<HudDetailCache>> =
        OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

pub async fn hud_player_detail(
    State(state): State<Arc<AppState>>,
    Json(req): Json<HudDetailRequest>,
) -> ApiResult<Json<HudDetailResponse>> {
    let pid = req.player_id;
    let (db_key, db) = hud_db_for(&state, req.db_path.as_deref(), req.active_db)?;
    let key = (db_key.display().to_string(), pid);
    if let Ok(cache) = hud_detail_cache().lock() {
        if let Some((at, resp)) = cache.get(&key) {
            if at.elapsed().as_secs() < HUD_DETAIL_TTL_SECS {
                return Ok(Json(resp.clone()));
            }
        }
    }
    let registry = state.default_registry.clone();
    let gto_template = crate::gto_preflop::active_template(&state);
    let db_path = db_key.clone();
    let resp = tokio::task::spawn_blocking(move || -> ApiResult<HudDetailResponse> {
        let db = db
            .read()
            .map_err(|_| ApiError::internal("database lock poisoned"))?;
        detail_for(&db_path, &db, &registry, &pd_stats::Subject::player(pid), pid, gto_template.as_deref())
    })
    .await
    .map_err(|e| ApiError::internal(format!("hud detail task: {e}")))??;
    if let Ok(mut cache) = hud_detail_cache().lock() {
        if cache.len() > 512 {
            cache.retain(|_, (at, _)| at.elapsed().as_secs() < HUD_DETAIL_TTL_SECS);
        }
        cache.insert(key, (std::time::Instant::now(), resp.clone()));
    }
    Ok(Json(resp))
}
