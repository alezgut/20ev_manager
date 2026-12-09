//! GTO preflop templates and how a player's preflop deviates from them.
//!
//! A template is a FreeBetRange pack (`.fbrange2`: a text banner, then gzip of a tar of
//! `entities/*.json`). Every range entity is one decision node: the line before the hero acts
//! (`lineKey`, e.g. `0:F/1:R2.5/2:F`), the hero's seat in the 6-max order LJ HJ CO BU SB BB and,
//! per hand class, the solver's frequency and EV of Fold and of each other action.
//!
//! Hands are matched to nodes by action type only (fold / call / raise), whatever the size:
//! Winamax sizings differ from the pack's. Hands with limps, cold calls before the hero, straddles,
//! antes, dead blinds or fewer than 5 players are outside the template. A 5-handed hand is played
//! as if the LJ had folded.

use crate::dto::{build_query_filter, resolve_subject_global, FilterSpec, SubjectSpec};
use crate::error::{ApiError, ApiResult};
use crate::state::{AppState, CancelOnDrop};
use axum::extract::{Path as AxPath, State};
use axum::Json;
use pd_model::{ev_flags, hand_flags, ActionKind, EventV2Rec, HandRec, PlayerHandRec};
use pd_stats::Subject;
use pd_storage::Database;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

pub const SETTING_INDEX: &str = "gto_templates_v1";
pub use crate::chart_preflop::{KIND_CHART, KIND_GTO};
const POS: [&str; 6] = ["LJ", "HJ", "CO", "BU", "SB", "BB"];
const RANKS: &[u8; 13] = b"23456789TJQKA";
/// Fewer decisions than this in a spot: no colour, the sample is too small.
pub const MIN_SAMPLE: u64 = 15;
/// Cached reports live this long (seconds).
const REPORT_TTL_SECS: u64 = 600;

// ---------------------------------------------------------------------------------------------
// Template model
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GtoHand {
    /// Share of this hand class that reaches the node in the solver's range (0..1).
    pub w: f32,
    /// Frequency of each action (same order as the node's `actions`), 0..1.
    pub f: Vec<f32>,
    /// EV of each action as stored by the solver (fold = 0).
    pub ev: Vec<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GtoNode {
    /// `BB|0:F/1:F/2:F/3:R/4:F` — hero position and the line by action type.
    pub key: String,
    /// Folder path inside the pack (`BB / vs BU`).
    pub path: String,
    pub name: String,
    pub hero: String,
    /// The pack's own line with sizes.
    pub line: String,
    /// `Fold`, then the pack's labels (`Call`, `Raise 13.5`).
    pub actions: Vec<String>,
    /// `F`, `C` or `R` for each action.
    pub kinds: Vec<String>,
    /// Raise-to size in bb of each raise action.
    pub sizes: Vec<Option<f64>>,
    /// Range-wide frequency of each action in %, weighted by combos reaching the node.
    pub mix: Vec<f64>,
    /// Combos reaching the node (out of 1326).
    pub reach: f64,
    pub hands: BTreeMap<String, GtoHand>,
    /// Chart templates only: the spot the chart is for (from the pack's folders and the chart name).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chart: Option<crate::chart_preflop::ChartSpot>,
}

fn kind_gto() -> String {
    KIND_GTO.to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GtoTemplate {
    pub id: String,
    pub name: String,
    pub source_file: String,
    pub imported_at: i64,
    /// `gto` (solver pack, 6-max cash) or `chart` (hand-drawn charts); templates saved before
    /// kinds existed are GTO.
    #[serde(default = "kind_gto")]
    pub kind: String,
    pub nodes: Vec<GtoNode>,
    /// Chart templates: stages (`early`, `late`, `prebubble`) and villain types (`reg`, `fish`)
    /// the pack has charts for.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub stages: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub villains: Vec<String>,
    /// Chart templates: charts that could not be read, `path — reason`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unrecognized: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TemplateMeta {
    pub id: String,
    pub name: String,
    pub source_file: String,
    pub imported_at: i64,
    pub nodes: usize,
    #[serde(default = "kind_gto")]
    pub kind: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TemplateIndex {
    /// The template of the report window (either kind).
    #[serde(default)]
    pub active: Option<String>,
    /// The GTO template of the HUD: the last GTO template chosen. A chart template is never used
    /// by the HUD, so choosing one in the report leaves this as it was.
    #[serde(default)]
    pub hud_active: Option<String>,
    #[serde(default)]
    pub templates: Vec<TemplateMeta>,
}

impl TemplateIndex {
    fn is_gto(&self, id: &str) -> bool {
        self.templates.iter().any(|m| m.id == id && m.kind != KIND_CHART)
    }

    /// Template of the report window: the active one, else the first.
    pub fn report_id(&self) -> Option<String> {
        self.active.clone().or_else(|| self.templates.first().map(|t| t.id.clone()))
    }

    /// GTO template of the HUD: the last GTO template chosen, else the active one if it is GTO,
    /// else the first GTO template. Never a chart template.
    pub fn hud_id(&self) -> Option<String> {
        self.hud_active
            .clone()
            .filter(|id| self.is_gto(id))
            .or_else(|| self.active.clone().filter(|id| self.is_gto(id)))
            .or_else(|| self.templates.iter().find(|m| m.kind != KIND_CHART).map(|m| m.id.clone()))
    }

    /// Makes `id` the report template; a GTO template becomes the HUD one as well.
    pub fn activate(&mut self, id: &str) {
        if self.is_gto(id) {
            self.hud_active = Some(id.to_string());
        } else if self.hud_active.is_none() {
            // An index saved before `hud_active` existed: keep the HUD on the GTO template it used.
            self.hud_active = self.hud_id();
        }
        self.active = Some(id.to_string());
    }

    pub fn remove(&mut self, id: &str) {
        self.templates.retain(|t| t.id != id);
        if self.active.as_deref() == Some(id) {
            self.active = self.templates.first().map(|t| t.id.clone());
        }
        if self.hud_active.as_deref() == Some(id) {
            self.hud_active = None;
        }
    }
}

fn template_setting(id: &str) -> String {
    format!("gto_template_{id}")
}

pub fn hand_label(r1: u8, r2: u8, suited: bool) -> String {
    let (hi, lo) = if r1 >= r2 { (r1, r2) } else { (r2, r1) };
    let mut s = String::with_capacity(3);
    s.push(RANKS[hi as usize] as char);
    s.push(RANKS[lo as usize] as char);
    if hi != lo {
        s.push(if suited { 's' } else { 'o' });
    }
    s
}

pub(crate) fn combos(label: &str) -> f64 {
    match label.len() {
        2 => 6.0,
        _ if label.ends_with('s') => 4.0,
        _ => 12.0,
    }
}

/// `0:R2.5/1:F` -> `0:R/1:F`.
fn abstract_line(line: &str) -> String {
    line.split('/')
        .filter(|t| !t.is_empty())
        .map(|t| {
            let (p, a) = t.split_once(':').unwrap_or((t, ""));
            format!("{p}:{}", a.chars().next().unwrap_or('?'))
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn kind_of_label(label: &str) -> (&'static str, Option<f64>) {
    let l = label.trim().to_ascii_lowercase();
    if l.starts_with("fold") {
        ("F", None)
    } else if l.starts_with("call") {
        ("C", None)
    } else if l.starts_with("check") {
        ("X", None)
    } else {
        let size = l.split_whitespace().find_map(|w| w.parse::<f64>().ok());
        ("R", size)
    }
}

// ---------------------------------------------------------------------------------------------
// .fbrange2 parsing
// ---------------------------------------------------------------------------------------------

/// Files of a plain (ustar / v7) tar archive.
fn untar(data: &[u8]) -> Vec<(String, &[u8])> {
    let mut out = Vec::new();
    let mut off = 0usize;
    while off + 512 <= data.len() {
        let h = &data[off..off + 512];
        if h.iter().all(|&b| b == 0) {
            break;
        }
        let cstr = |b: &[u8]| {
            let end = b.iter().position(|&c| c == 0).unwrap_or(b.len());
            String::from_utf8_lossy(&b[..end]).to_string()
        };
        let mut name = cstr(&h[0..100]);
        if &h[257..262] == b"ustar" {
            let prefix = cstr(&h[345..500]);
            if !prefix.is_empty() {
                name = format!("{prefix}/{name}");
            }
        }
        let size_s = cstr(&h[124..136]);
        let size = usize::from_str_radix(size_s.trim(), 8).unwrap_or(0);
        let typ = h[156];
        let start = off + 512;
        let end = (start + size).min(data.len());
        if typ == b'0' || typ == 0 {
            out.push((name, &data[start..end]));
        }
        off = start + size.div_ceil(512) * 512;
    }
    out
}

pub fn parse_fbrange(bytes: &[u8], source_file: &str) -> Result<GtoTemplate, String> {
    let gz = bytes
        .windows(3)
        .position(|w| w == [0x1f, 0x8b, 0x08])
        .ok_or("в файле нет gzip-данных — это не .fbrange2")?;
    let mut tar = Vec::new();
    flate2::read::GzDecoder::new(&bytes[gz..])
        .read_to_end(&mut tar)
        .map_err(|e| format!("не удалось распаковать: {e}"))?;
    let mut ents: HashMap<String, serde_json::Value> = HashMap::new();
    for (name, body) in untar(&tar) {
        if !name.contains("entities/") || !name.ends_with(".json") {
            continue;
        }
        if let Ok(v) = serde_json::from_slice::<serde_json::Value>(body) {
            if let Some(u) = v.get("uuid").and_then(|u| u.as_str()) {
                ents.insert(u.to_string(), v);
            }
        }
    }
    if ents.is_empty() {
        return Err("в архиве нет диапазонов".into());
    }
    // Hand-drawn charts: ranges with painted cells and no solver data.
    let ranges = || ents.iter().filter(|(u, _)| u.starts_with("r_")).map(|(_, e)| e);
    if !ranges().any(|e| e.get("equity").is_some()) && ranges().any(|e| e.get("cells").is_some()) {
        return crate::chart_preflop::parse_chart_pack(&ents, bytes, source_file);
    }
    let name_of = |u: &str| {
        ents.get(u)
            .and_then(|e| e.get("name"))
            .and_then(|n| n.as_str())
            .unwrap_or("?")
            .to_string()
    };
    let mut pack_name = String::new();
    let mut nodes = Vec::new();
    for (uuid, e) in &ents {
        if !uuid.starts_with("r_") {
            continue;
        }
        let parents: Vec<String> = e
            .get("parents")
            .and_then(|p| p.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default();
        let mut names: Vec<String> = parents.iter().rev().map(|p| name_of(p)).collect();
        if !names.is_empty() {
            let root = names.remove(0);
            if pack_name.is_empty() {
                pack_name = root;
            }
        }
        let td = e.get("tableData").cloned().unwrap_or_default();
        let nplayers = td.get("numberOfPlayers").and_then(|v| v.as_u64()).unwrap_or(0);
        if nplayers != 6 {
            return Err(format!("поддерживаются только 6-max паки (в паке {nplayers} игроков)"));
        }
        let hero_idx = td.get("position").and_then(|v| v.as_u64()).unwrap_or(99) as usize;
        if hero_idx >= 6 {
            continue;
        }
        let line = e.get("lineKey").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let hints: HashMap<i64, String> = e
            .get("colorsEntity")
            .and_then(|c| c.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|c| {
                        Some((c.get("id")?.as_i64()?, c.get("hint")?.as_str()?.to_string()))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let Some(eq) = e.get("equity") else { continue };
        let act_ids: Vec<i64> = eq
            .get("actions")
            .and_then(|a| a.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_i64()).collect())
            .unwrap_or_default();
        let mut actions = vec!["Fold".to_string()];
        for id in &act_ids {
            let h = hints.get(id).cloned().unwrap_or_default();
            actions.push(if h.is_empty() { format!("Action {id}") } else { h });
        }
        let mut kinds = Vec::new();
        let mut sizes = Vec::new();
        for a in &actions {
            let (k, s) = kind_of_label(a);
            kinds.push(k.to_string());
            sizes.push(if k == "R" { s } else { None });
        }
        let mut hands = BTreeMap::new();
        let mut tot = vec![0.0f64; actions.len()];
        let mut wsum = 0.0f64;
        if let Some(hs) = eq.get("hands").and_then(|h| h.as_object()) {
            for (label, h) in hs {
                let w = h.get("weight").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let arr = |k: &str| -> Vec<f32> {
                    h.get(k)
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().map(|x| x.as_f64().unwrap_or(0.0) as f32).collect())
                        .unwrap_or_default()
                };
                let mut f = arr("played");
                let mut ev = arr("evs");
                f.resize(actions.len(), 0.0);
                ev.resize(actions.len(), 0.0);
                let cw = w * combos(label);
                wsum += cw;
                for (i, x) in f.iter().enumerate() {
                    tot[i] += cw * *x as f64;
                }
                hands.insert(label.clone(), GtoHand { w: w as f32, f, ev });
            }
        }
        let mix = tot
            .iter()
            .map(|t| if wsum > 0.0 { 100.0 * t / wsum } else { 0.0 })
            .collect();
        nodes.push(GtoNode {
            key: format!("{}|{}", POS[hero_idx], abstract_line(&line)),
            path: names.join(" / "),
            name: e.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            hero: POS[hero_idx].to_string(),
            line,
            actions,
            kinds,
            sizes,
            mix,
            reach: wsum,
            hands,
            chart: None,
        });
    }
    if nodes.is_empty() {
        return Err("в паке нет спотов с данными солвера".into());
    }
    nodes.sort_by(|a, b| a.key.cmp(&b.key));
    // The same line by action type can appear twice only with different sizes; keep the first.
    nodes.dedup_by(|a, b| a.key == b.key);
    let imported_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let id = format!("{:x}", seahash(bytes));
    Ok(GtoTemplate {
        id,
        name: if pack_name.is_empty() { source_file.to_string() } else { pack_name },
        source_file: source_file.to_string(),
        imported_at,
        kind: kind_gto(),
        nodes,
        stages: Vec::new(),
        villains: Vec::new(),
        unrecognized: Vec::new(),
    })
}

/// Small stable hash for template ids (FNV-1a 64).
pub(crate) fn seahash(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

// ---------------------------------------------------------------------------------------------
// Hand -> decisions
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct Decision {
    pub key: String,
    /// `F`, `C`, `R` or `X`.
    pub kind: char,
    /// Raise-to in bb for raises.
    pub size_bb: Option<f64>,
}

/// Preflop decisions of the player in seat index `seat_idx`, keyed like template nodes.
/// `Err` names why the hand is outside the template.
pub fn preflop_decisions(
    hand: &HandRec,
    seat_idx: u8,
    events: &[EventV2Rec],
) -> Result<Vec<Decision>, &'static str> {
    if hand.flags & (hand_flags::HAS_STRADDLE | hand_flags::HAS_BOMB_POT | hand_flags::HAS_DEAD_SB) != 0
        || hand.ante_units > 0
    {
        return Err("special");
    }
    let pre: Vec<&EventV2Rec> = events.iter().filter(|e| e.street == 0).collect();
    // Positions come from the blinds: seated players who sit out never act, so the seat count
    // and the stored positions can be off. SB and BB are the posters; the players who act
    // before the SB are, in order, the seats up to the button.
    let mut sb = None;
    let mut bb = None;
    for e in &pre {
        if e.flags & ev_flags::ALLIN_ON_POST != 0 {
            return Err("special");
        }
        match ActionKind::from_u8(e.action) {
            ActionKind::PostSb if sb.is_none() => sb = Some(e.actor_seat),
            ActionKind::PostBb if bb.is_none() => bb = Some(e.actor_seat),
            ActionKind::PostSb
            | ActionKind::PostBb
            | ActionKind::PostDead
            | ActionKind::PostStraddle
            | ActionKind::PostAutoAllin => return Err("special"),
            _ => {}
        }
    }
    let (Some(sb), Some(bb)) = (sb, bb) else { return Err("special") };
    let mut early: Vec<u8> = Vec::new();
    for e in &pre {
        let k = ActionKind::from_u8(e.action);
        if (10..=15).contains(&e.action) && e.actor_seat != sb && e.actor_seat != bb {
            if !early.contains(&e.actor_seat) {
                early.push(e.actor_seat);
            }
        }
        if e.actor_seat == sb && k as u8 >= 10 {
            break; // the SB's first action closes the list of early seats
        }
    }
    let m = early.len();
    if m + 2 < 5 || m > 4 {
        return Err("players");
    }
    let first = 4 - m;
    let pos_of = |a: u8| -> Option<usize> {
        if a == sb {
            Some(4)
        } else if a == bb {
            Some(5)
        } else {
            early.iter().position(|&x| x == a).map(|i| first + i)
        }
    };
    let bbu = hand.bb_units.max(1) as f64;
    let mut tokens: Vec<String> = (0..first).map(|p| format!("{p}:F")).collect();
    let mut out = Vec::new();
    for e in pre {
        let letter = match ActionKind::from_u8(e.action) {
            ActionKind::Fold => 'F',
            ActionKind::Check => 'X',
            ActionKind::Call => 'C',
            ActionKind::Bet | ActionKind::Raise => 'R',
            ActionKind::AllIn => {
                if e.flags & ev_flags::IS_AGGRESSIVE != 0 {
                    'R'
                } else {
                    'C'
                }
            }
            _ => continue,
        };
        let Some(p) = pos_of(e.actor_seat) else { return Err("positions") };
        if e.actor_seat == seat_idx {
            out.push(Decision {
                key: format!("{}|{}", POS[p], tokens.join("/")),
                kind: letter,
                size_bb: (letter == 'R').then(|| e.total_street_bet as f64 / bbu),
            });
        }
        tokens.push(format!("{p}:{letter}"));
    }
    Ok(out)
}

pub(crate) fn hole_label(rec: &PlayerHandRec) -> Option<String> {
    if rec.hole_len < 2 {
        return None;
    }
    let (a, b) = (rec.hole_cards[0], rec.hole_cards[1]);
    if a > 51 || b > 51 {
        return None;
    }
    Some(hand_label(a >> 2, b >> 2, (a & 3) == (b & 3)))
}

// ---------------------------------------------------------------------------------------------
// Deviation style
// ---------------------------------------------------------------------------------------------

/// `nit` (blue), `passive` (blue: calls instead of raising), `gto` (yellow), `aggro` (red),
/// `super_aggro` (green) or `low` (too few hands).
/// Aggression is the raise frequency when the spot has a raise, otherwise the continue frequency;
/// folding clearly more than the solver also counts as nit.
pub fn style(n: u64, p_aggr: f64, g_aggr: f64, p_fold: f64, g_fold: f64) -> &'static str {
    if n < MIN_SAMPLE {
        return "low";
    }
    let tol = (0.2 * g_aggr).max(3.0);
    let big = (0.6 * g_aggr).max(10.0);
    let fold_tol = (0.15 * g_fold).max(5.0);
    let d = p_aggr - g_aggr;
    if d > big {
        "super_aggro"
    } else if d > tol {
        "aggro"
    } else if d < -tol && g_fold - p_fold > 2.0 {
        // Raises less but folds less too: calls instead of raising.
        "passive"
    } else if d < -tol || p_fold - g_fold > fold_tol {
        "nit"
    } else {
        "gto"
    }
}

// ---------------------------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------------------------

#[derive(Default, Clone)]
struct HandAgg {
    /// Count per template action, then `other` (an action the template does not have).
    cnt: Vec<u32>,
    ev_loss: f64,
    /// Sum of the hands' all-in adjusted results, bb.
    ev_bb: f64,
}

#[derive(Default, Clone)]
struct NodeAgg {
    cnt: Vec<u64>,
    size_sum: f64,
    size_n: u64,
    known: u64,
    ev_loss: f64,
    hands: HashMap<String, HandAgg>,
}

#[derive(Default)]
struct ScanAgg {
    hands_scanned: u64,
    hands_matched: u64,
    decisions: u64,
    off_template: u64,
    skipped: BTreeMap<String, u64>,
    nodes: HashMap<usize, NodeAgg>,
}

struct TemplateLookup<'a> {
    t: &'a GtoTemplate,
    by_key: HashMap<&'a str, usize>,
}

impl<'a> TemplateLookup<'a> {
    fn new(t: &'a GtoTemplate) -> Self {
        Self { t, by_key: t.nodes.iter().enumerate().map(|(i, n)| (n.key.as_str(), i)).collect() }
    }
}

fn add_hand(
    agg: &mut ScanAgg,
    lk: &TemplateLookup<'_>,
    hand: &HandRec,
    rec: &PlayerHandRec,
    events: &[EventV2Rec],
) {
    agg.hands_scanned += 1;
    let decisions = match preflop_decisions(hand, rec.seat_idx, events) {
        Ok(d) => d,
        Err(why) => {
            *agg.skipped.entry(why.to_string()).or_default() += 1;
            return;
        }
    };
    let label = hole_label(rec);
    let mut matched = false;
    for d in decisions {
        agg.decisions += 1;
        let Some(&ni) = lk.by_key.get(d.key.as_str()) else {
            agg.off_template += 1;
            break; // later decisions of this hand cannot be in the template either
        };
        matched = true;
        let node = &lk.t.nodes[ni];
        let na = node.actions.len();
        let idx = node.kinds.iter().position(|k| k.starts_with(d.kind)).unwrap_or(na);
        let a = agg.nodes.entry(ni).or_insert_with(|| NodeAgg { cnt: vec![0; na + 1], ..Default::default() });
        a.cnt[idx] += 1;
        if let Some(s) = d.size_bb {
            a.size_sum += s;
            a.size_n += 1;
        }
        if let Some(l) = &label {
            a.known += 1;
            let h = a
                .hands
                .entry(l.clone())
                .or_insert_with(|| HandAgg { cnt: vec![0; na + 1], ev_loss: 0.0, ev_bb: 0.0 });
            h.cnt[idx] += 1;
            h.ev_bb += rec.ev_net_units as f64 / hand.bb_units.max(1) as f64;
            if idx < na {
                if let Some(g) = node.hands.get(l) {
                    let best = g.ev.iter().cloned().fold(f32::MIN, f32::max) as f64;
                    let loss = (best - g.ev[idx] as f64).max(0.0);
                    h.ev_loss += loss;
                    a.ev_loss += loss;
                }
            }
        }
    }
    if matched {
        agg.hands_matched += 1;
    }
}

// ---------------------------------------------------------------------------------------------
// Report DTOs
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct HandRow {
    /// Per template action, then `other`.
    pub cnt: Vec<u32>,
    pub ev_loss: f64,
    /// Sum of the hands' all-in adjusted results (bb); divide by the count for the mean.
    pub ev_bb: f64,
    /// Chart templates: decisions not by the chart.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub off_chart: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct NodeReport {
    pub key: String,
    pub path: String,
    pub name: String,
    pub hero: String,
    pub group: &'static str,
    pub actions: Vec<String>,
    pub kinds: Vec<String>,
    pub gto_mix: Vec<f64>,
    pub gto_sizes: Vec<Option<f64>>,
    pub n: u64,
    /// % per template action, then `other`.
    pub player_mix: Vec<f64>,
    pub style: &'static str,
    pub avg_size_bb: Option<f64>,
    pub known: u64,
    pub ev_loss: f64,
    pub hands: BTreeMap<String, HandRow>,
    /// Chart templates: the chart's spot (scenario, positions, stack range, stage, villain type).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spot: Option<crate::chart_preflop::ChartSpot>,
    /// Chart templates: decisions with known cards (judged) and those of them not by the chart.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub judged: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub off_chart: Option<u64>,
    /// `off_chart / judged`, %.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub off_chart_pct: Option<f64>,
    /// Chart templates: key of the template node (the row `key` can be `node key@seat`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chart_key: Option<String>,
    /// Chart templates: the seat the chart is drawn for, when the row is another seat that has
    /// no chart of its own (`hero` LJ judged by the MP chart).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chart_hero: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct LeakRow {
    pub key: String,
    pub spot: String,
    pub hand: String,
    pub n: u32,
    /// Most played action and its solver frequency (%).
    pub played: String,
    pub gto_freq: f64,
    pub ev_loss: f64,
    /// Chart templates: how many of the `n` decisions were not by the chart.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub off_chart: Option<u32>,
    /// Chart templates: key of the template node (`key` is the report row).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chart_key: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct GroupSummary {
    pub group: &'static str,
    pub n: u64,
    pub raise_pct: f64,
    pub gto_raise_pct: f64,
    pub fold_pct: f64,
    pub gto_fold_pct: f64,
    pub style: &'static str,
    /// Chart templates: decisions with known cards and those of them not by the chart.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub judged: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub off_chart: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct GtoReport {
    pub template_id: String,
    pub template_name: String,
    pub subject_label: String,
    pub hands_scanned: u64,
    pub hands_matched: u64,
    pub decisions: u64,
    pub off_template: u64,
    pub skipped: BTreeMap<String, u64>,
    pub ev_loss_total: f64,
    pub nodes: Vec<NodeReport>,
    pub groups: Vec<GroupSummary>,
    pub leaks: Vec<LeakRow>,
    pub eval_ms: f64,
    /// `gto` or `chart`.
    pub template_kind: String,
    /// Chart templates: decisions judged against the chart (known cards) and not by the chart.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub judged_total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub off_chart_total: Option<u64>,
    /// Chart templates: why decisions were outside the template (`skipped` has the hand-level reasons).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub off_reasons: Option<BTreeMap<String, u64>>,
    /// Chart templates: the stage and villain type the charts were chosen for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub villain: Option<String>,
    /// Chart templates: the format switch (`all`, `mtt`, `bounty`) and hands by format class.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub formats: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub formats_n: Option<BTreeMap<String, u64>>,
}

/// `open` (first in), `vs_open` (one raise before the hero, hero not in yet), `vs_3bet` (hero
/// raised and was re-raised), `other`.
fn node_group(node: &GtoNode) -> &'static str {
    let line = node.key.split_once('|').map(|x| x.1).unwrap_or("");
    let hero_idx = POS.iter().position(|p| *p == node.hero).unwrap_or(9);
    let toks: Vec<(usize, char)> = line
        .split('/')
        .filter(|t| !t.is_empty())
        .filter_map(|t| {
            let (p, a) = t.split_once(':')?;
            Some((p.parse().ok()?, a.chars().next()?))
        })
        .collect();
    let raises = toks.iter().filter(|t| t.1 == 'R').count();
    let hero_raised = toks.iter().any(|t| t.0 == hero_idx && t.1 == 'R');
    match (raises, hero_raised) {
        (0, _) => "open",
        (1, false) => "vs_open",
        (2, true) => "vs_3bet",
        _ => "other",
    }
}

fn aggr_index(node: &GtoNode) -> Option<usize> {
    node.kinds.iter().position(|k| k == "R")
}

fn build_report(t: &GtoTemplate, agg: ScanAgg, subject_label: String, t0: Instant) -> GtoReport {
    let mut nodes = Vec::new();
    let mut leaks = Vec::new();
    let mut ev_total = 0.0;
    // (n, Σ n·player_raise, Σ n·gto_raise, Σ n·player_fold, Σ n·gto_fold)
    let mut groups: BTreeMap<&'static str, (u64, f64, f64, f64, f64)> = BTreeMap::new();
    for (ni, a) in agg.nodes {
        let node = &t.nodes[ni];
        let n: u64 = a.cnt.iter().sum();
        if n == 0 {
            continue;
        }
        let pm: Vec<f64> = a.cnt.iter().map(|c| 100.0 * *c as f64 / n as f64).collect();
        let (p_aggr, g_aggr) = match aggr_index(node) {
            Some(r) => (pm[r], node.mix[r]),
            None => (100.0 - pm[0], 100.0 - node.mix[0]),
        };
        let st = style(n, p_aggr, g_aggr, pm[0], node.mix[0]);
        let group = node_group(node);
        if group != "other" {
            let g = groups.entry(group).or_default();
            let nf = n as f64;
            g.0 += n;
            g.1 += nf * p_aggr;
            g.2 += nf * g_aggr;
            g.3 += nf * pm[0];
            g.4 += nf * node.mix[0];
        }
        ev_total += a.ev_loss;
        let spot = format!("{} · {}", node.path, node.name);
        let mut hands = BTreeMap::new();
        for (h, ha) in a.hands {
            if ha.ev_loss > 0.0 {
                let (best_i, best_c) = ha
                    .cnt
                    .iter()
                    .enumerate()
                    .max_by_key(|(_, c)| **c)
                    .map(|(i, c)| (i, *c))
                    .unwrap_or((0, 0));
                let _ = best_c;
                let gto_freq = node
                    .hands
                    .get(&h)
                    .and_then(|g| g.f.get(best_i))
                    .map(|f| *f as f64 * 100.0)
                    .unwrap_or(0.0);
                leaks.push(LeakRow {
                    key: node.key.clone(),
                    spot: spot.clone(),
                    hand: h.clone(),
                    n: ha.cnt.iter().sum(),
                    played: node.actions.get(best_i).cloned().unwrap_or_else(|| "Другое".into()),
                    gto_freq,
                    ev_loss: ha.ev_loss,
                    off_chart: None,
                    chart_key: None,
                });
            }
            hands.insert(h, HandRow { cnt: ha.cnt, ev_loss: ha.ev_loss, ev_bb: ha.ev_bb, off_chart: None });
        }
        nodes.push(NodeReport {
            key: node.key.clone(),
            path: node.path.clone(),
            name: node.name.clone(),
            hero: node.hero.clone(),
            group,
            actions: node.actions.clone(),
            kinds: node.kinds.clone(),
            gto_mix: node.mix.clone(),
            gto_sizes: node.sizes.clone(),
            n,
            player_mix: pm,
            style: st,
            avg_size_bb: (a.size_n > 0).then(|| a.size_sum / a.size_n as f64),
            known: a.known,
            ev_loss: a.ev_loss,
            hands,
            spot: None,
            judged: None,
            off_chart: None,
            off_chart_pct: None,
            chart_key: None,
            chart_hero: None,
        });
    }
    nodes.sort_by(|a, b| b.n.cmp(&a.n).then_with(|| a.key.cmp(&b.key)));
    leaks.sort_by(|a, b| b.ev_loss.partial_cmp(&a.ev_loss).unwrap_or(std::cmp::Ordering::Equal));
    leaks.truncate(40);
    let groups = ["open", "vs_open", "vs_3bet"]
        .iter()
        .filter_map(|g| {
            let v = groups.get(g)?;
            let nf = v.0 as f64;
            let (pr, gr, pf, gf) = (v.1 / nf, v.2 / nf, v.3 / nf, v.4 / nf);
            Some(GroupSummary {
                group: g,
                n: v.0,
                raise_pct: pr,
                gto_raise_pct: gr,
                fold_pct: pf,
                gto_fold_pct: gf,
                style: style(v.0, pr, gr, pf, gf),
                judged: None,
                off_chart: None,
            })
        })
        .collect();
    GtoReport {
        template_id: t.id.clone(),
        template_name: t.name.clone(),
        subject_label,
        hands_scanned: agg.hands_scanned,
        hands_matched: agg.hands_matched,
        decisions: agg.decisions,
        off_template: agg.off_template,
        skipped: agg.skipped,
        ev_loss_total: ev_total,
        nodes,
        groups,
        leaks,
        eval_ms: t0.elapsed().as_secs_f64() * 1000.0,
        template_kind: kind_gto(),
        judged_total: None,
        off_chart_total: None,
        off_reasons: None,
        stage: None,
        villain: None,
        formats: None,
        formats_n: None,
    }
}

// ---------------------------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------------------------

fn load_index(state: &AppState) -> TemplateIndex {
    state
        .global_config
        .lock()
        .ok()
        .and_then(|cfg| cfg.get_setting(SETTING_INDEX).ok().flatten())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn template_cache() -> &'static Mutex<HashMap<String, Arc<GtoTemplate>>> {
    static C: OnceLock<Mutex<HashMap<String, Arc<GtoTemplate>>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn load_template(state: &AppState, id: &str) -> ApiResult<Arc<GtoTemplate>> {
    if let Some(t) = template_cache().lock().ok().and_then(|c| c.get(id).cloned()) {
        return Ok(t);
    }
    let raw = state
        .global_config
        .lock()
        .map_err(|_| ApiError::internal("config lock poisoned"))?
        .get_setting(&template_setting(id))?
        .ok_or_else(|| ApiError::not_found(format!("GTO template {id} not found")))?;
    let t: GtoTemplate =
        serde_json::from_str(&raw).map_err(|e| ApiError::internal(format!("template json: {e}")))?;
    let t = Arc::new(t);
    if let Ok(mut c) = template_cache().lock() {
        c.insert(id.to_string(), t.clone());
    }
    Ok(t)
}

/// The GTO template of the HUD, if any: never a chart template (see [`TemplateIndex::hud_id`]).
pub fn active_template(state: &AppState) -> Option<Arc<GtoTemplate>> {
    let id = load_index(state).hud_id()?;
    load_template(state, &id).ok().filter(|t| t.kind != KIND_CHART)
}

/// The template of the report window (either kind).
fn report_template(state: &AppState) -> Option<Arc<GtoTemplate>> {
    let id = load_index(state).report_id()?;
    load_template(state, &id).ok()
}

fn save_index(state: &AppState, idx: &TemplateIndex) -> ApiResult<()> {
    let raw = serde_json::to_string(idx).map_err(|e| ApiError::internal(e.to_string()))?;
    state
        .global_config
        .lock()
        .map_err(|_| ApiError::internal("config lock poisoned"))?
        .set_setting(SETTING_INDEX, &raw)?;
    Ok(())
}

fn report_cache() -> &'static Mutex<HashMap<String, (Instant, Arc<GtoReport>)>> {
    static C: OnceLock<Mutex<HashMap<String, (Instant, Arc<GtoReport>)>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

fn clear_report_cache() {
    if let Ok(mut c) = report_cache().lock() {
        c.clear();
    }
}

// ---------------------------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------------------------

/// Scans the subject's hands (one player or an alias) through the filter and the template.
pub fn scan_subject(
    state: &AppState,
    db: &Database,
    t: &GtoTemplate,
    spec: &SubjectSpec,
    filter: Option<&FilterSpec>,
    cancel: &AtomicBool,
) -> ApiResult<GtoReport> {
    let t0 = Instant::now();
    let lk = TemplateLookup::new(t);
    let mut agg = ScanAgg::default();
    let label = for_each_subject_hand(state, db, spec, filter, cancel, |hand, rec, events| {
        add_hand(&mut agg, &lk, hand, rec, events)
    })?;
    Ok(build_report(t, agg, label, t0))
}

/// Calls `f` for each hand of the subject (one player or an alias) that passes the filter, once
/// per hand; returns the subject's label.
pub(crate) fn for_each_subject_hand(
    state: &AppState,
    db: &Database,
    spec: &SubjectSpec,
    filter: Option<&FilterSpec>,
    cancel: &AtomicBool,
    mut f: impl FnMut(&HandRec, &PlayerHandRec, &[EventV2Rec]),
) -> ApiResult<String> {
    let (subject, label) = resolve_subject_global(state, db, spec)?;
    let members: Vec<(u64, Option<i64>, Option<i64>)> = match &subject {
        Subject::SinglePlayer(pid) => vec![(*pid, None, None)],
        Subject::Alias { members, .. } => members
            .iter()
            .map(|m| (m.player_id, m.min_timestamp_utc, m.max_timestamp_utc))
            .collect(),
        _ => return Err(ApiError::bad_request("выберите игрока или алиас, а не пул")),
    };
    let mut ranges: HashMap<u64, Vec<(Option<i64>, Option<i64>)>> = HashMap::new();
    for &(pid, lo, hi) in &members {
        ranges.entry(pid).or_default().push((lo, hi));
    }
    let read_members: Vec<(u64, Option<i64>, Option<i64>)> =
        ranges.keys().map(|&pid| (pid, None, None)).collect();
    let qf = build_query_filter(filter)?;
    let compiled = qf.compile(&subject);
    let overlays = db.card_overlay_view();
    let apply_overlays = db.has_overlays();
    let mut seen = std::collections::HashSet::new();
    for seg in db.segments() {
        if cancel.load(Ordering::Relaxed) {
            return Err(ApiError::cancelled("GTO report cancelled"));
        }
        let hdr = seg.header();
        if hdr.upload_id != 0 && db.is_upload_tombstoned(hdr.upload_id) {
            continue;
        }
        if !compiled.segment_may_match(hdr) {
            continue;
        }
        let hands = seg.hands();
        for raw in seg.read_multi_player_hands_ephemeral_cancellable(
            &read_members,
            0,
            false,
            Some(cancel),
            |_, _, _| true,
        )? {
            if db.is_upload_tombstoned(raw.upload_id) {
                continue;
            }
            let Some(hand) = hands.get(raw.hand_local_idx as usize) else { continue };
            let in_range = ranges.get(&raw.player_id).is_some_and(|rs| {
                rs.iter().any(|&(lo, hi)| {
                    lo.is_none_or(|l| hand.timestamp_utc >= l) && hi.is_none_or(|h| hand.timestamp_utc <= h)
                })
            });
            if !in_range || !seen.insert(hand.hand_uid) {
                continue;
            }
            let mut rec = raw;
            if apply_overlays {
                overlays.apply(&mut rec);
            }
            if !compiled.matches_hand(hand, &rec) {
                continue;
            }
            let Ok(events) = seg.read_hand_events(hand) else { continue };
            f(hand, &rec, &events);
        }
    }
    Ok(label)
}

const GROUPS_TTL_SECS: u64 = 600;

/// Groups cache key: (database path, template id, player id); player ids are per database.
type GroupsKey = (PathBuf, String, u64);
type GroupsCache = HashMap<GroupsKey, (Instant, Vec<GroupSummary>)>;

fn groups_cache() -> &'static Mutex<GroupsCache> {
    static C: OnceLock<Mutex<GroupsCache>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

fn groups_cache_get(key: &GroupsKey) -> Option<Vec<GroupSummary>> {
    let c = groups_cache().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    c.get(key).filter(|(at, _)| at.elapsed().as_secs() < GROUPS_TTL_SECS).map(|(_, v)| v.clone())
}

fn groups_cache_put(key: GroupsKey, v: Vec<GroupSummary>) {
    let mut c = groups_cache().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if c.len() > 2048 {
        c.clear();
    }
    c.insert(key, (Instant::now(), v));
}

/// Drops the cached groups of one template (it was imported again under the same id, or deleted).
fn forget_template_groups(template_id: &str) {
    groups_cache()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .retain(|(_, t, _), _| t != template_id);
}

/// [`player_groups`] with a 10-minute cache per (database, template, player); `db_key` is the
/// path of `db`.
pub fn player_groups_cached(db_key: &Path, db: &Database, t: &GtoTemplate, player_id: u64) -> Vec<GroupSummary> {
    let key = (db_key.to_path_buf(), t.id.clone(), player_id);
    if let Some(v) = groups_cache_get(&key) {
        return v;
    }
    let v = player_groups(db, t, player_id);
    groups_cache_put(key, v.clone());
    v
}

/// Opener / 3-bet / vs-3-bet summary of one player against a template (HUD): NLH cash and
/// fast-fold hands of 6-max tables.
pub fn player_groups(db: &Database, t: &GtoTemplate, player_id: u64) -> Vec<GroupSummary> {
    let lk = TemplateLookup::new(t);
    let mut agg = ScanAgg::default();
    let cancel = AtomicBool::new(false);
    let _ = db.fold_player_hands_lazy_events_parallel(
        player_id,
        &|| cancel.load(Ordering::Relaxed),
        ScanAgg::default,
        |acc: &mut ScanAgg, hand, rec, with_events| {
            // GameType::Nlh = 0; GameFormat::Cash = 0, SnapZoom = 6.
            if hand.game_type != 0 || !(hand.format == 0 || hand.format == 6) || hand.table_max != 6 {
                return;
            }
            with_events(&mut |ev| add_hand(acc, &lk, hand, rec, ev));
        },
    )
    .map(|parts| {
        for p in parts.into_iter().flatten() {
            merge(&mut agg, p);
        }
    });
    build_report(t, agg, String::new(), Instant::now()).groups
}

fn merge(into: &mut ScanAgg, from: ScanAgg) {
    into.hands_scanned += from.hands_scanned;
    into.hands_matched += from.hands_matched;
    into.decisions += from.decisions;
    into.off_template += from.off_template;
    for (k, v) in from.skipped {
        *into.skipped.entry(k).or_default() += v;
    }
    for (ni, a) in from.nodes {
        match into.nodes.get_mut(&ni) {
            None => {
                into.nodes.insert(ni, a);
            }
            Some(b) => {
                for (i, c) in a.cnt.iter().enumerate() {
                    b.cnt[i] += c;
                }
                b.size_sum += a.size_sum;
                b.size_n += a.size_n;
                b.known += a.known;
                b.ev_loss += a.ev_loss;
                for (h, ha) in a.hands {
                    match b.hands.get_mut(&h) {
                        None => {
                            b.hands.insert(h, ha);
                        }
                        Some(hb) => {
                            for (i, c) in ha.cnt.iter().enumerate() {
                                hb.cnt[i] += c;
                            }
                            hb.ev_loss += ha.ev_loss;
                            hb.ev_bb += ha.ev_bb;
                        }
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// HTTP handlers
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Serialize)]
pub struct TemplatesResponse {
    pub active: Option<String>,
    /// The GTO template the HUD uses.
    pub hud_active: Option<String>,
    pub templates: Vec<TemplateMeta>,
    /// Only in the answer to an import: what was imported, with the charts that could not be read.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub imported: Option<ImportInfo>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportInfo {
    pub id: String,
    pub kind: String,
    pub nodes: usize,
    pub unrecognized: Vec<String>,
}

fn templates_response(idx: TemplateIndex) -> TemplatesResponse {
    TemplatesResponse { active: idx.report_id(), hud_active: idx.hud_id(), templates: idx.templates, imported: None }
}

pub async fn list_templates(State(state): State<Arc<AppState>>) -> ApiResult<Json<TemplatesResponse>> {
    Ok(Json(templates_response(load_index(&state))))
}

#[derive(Debug, Deserialize)]
pub struct ImportRequest {
    pub file_name: String,
    /// File bytes, base64.
    pub data_b64: String,
}

pub async fn import_template(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ImportRequest>,
) -> ApiResult<Json<TemplatesResponse>> {
    use base64::Engine as _;
    // Decoding and parsing a range pack is CPU work: keep it off the async runtime.
    let (t, raw) = tokio::task::spawn_blocking(move || -> ApiResult<(GtoTemplate, String)> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(req.data_b64.trim())
            .map_err(|e| ApiError::bad_request(format!("base64: {e}")))?;
        let t = parse_fbrange(&bytes, &req.file_name).map_err(ApiError::bad_request)?;
        let raw = serde_json::to_string(&t).map_err(|e| ApiError::internal(e.to_string()))?;
        Ok((t, raw))
    })
    .await
    .map_err(|e| ApiError::internal(format!("template import task: {e}")))??;
    {
        let mut cfg = state
            .global_config
            .lock()
            .map_err(|_| ApiError::internal("config lock poisoned"))?;
        cfg.set_setting(&template_setting(&t.id), &raw)?;
    }
    let mut idx = load_index(&state);
    idx.templates.retain(|m| m.id != t.id);
    idx.templates.push(TemplateMeta {
        id: t.id.clone(),
        name: t.name.clone(),
        source_file: t.source_file.clone(),
        imported_at: t.imported_at,
        nodes: t.nodes.len(),
        kind: t.kind.clone(),
    });
    idx.activate(&t.id);
    save_index(&state, &idx)?;
    let imported = ImportInfo {
        id: t.id.clone(),
        kind: t.kind.clone(),
        nodes: t.nodes.len(),
        unrecognized: t.unrecognized.clone(),
    };
    // A pack imported again keeps its id: nothing computed from the old ranges may survive.
    forget_template_groups(&t.id);
    if let Ok(mut c) = template_cache().lock() {
        c.insert(t.id.clone(), Arc::new(t));
    }
    clear_report_cache();
    crate::handlers_hud::clear_hud_detail_cache();
    let mut resp = templates_response(idx);
    resp.imported = Some(imported);
    Ok(Json(resp))
}

pub async fn get_template(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
) -> ApiResult<Json<GtoTemplate>> {
    Ok(Json((*load_template(&state, &id)?).clone()))
}

#[derive(Debug, Deserialize)]
pub struct ActivateRequest {
    pub id: String,
}

pub async fn activate_template(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ActivateRequest>,
) -> ApiResult<Json<TemplatesResponse>> {
    let mut idx = load_index(&state);
    if !idx.templates.iter().any(|t| t.id == req.id) {
        return Err(ApiError::not_found("template not found"));
    }
    idx.activate(&req.id);
    save_index(&state, &idx)?;
    clear_report_cache();
    crate::handlers_hud::clear_hud_detail_cache();
    Ok(Json(templates_response(idx)))
}

pub async fn delete_template(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
) -> ApiResult<Json<TemplatesResponse>> {
    let mut idx = load_index(&state);
    idx.remove(&id);
    {
        let mut cfg = state
            .global_config
            .lock()
            .map_err(|_| ApiError::internal("config lock poisoned"))?;
        cfg.delete_setting(&template_setting(&id))?;
    }
    save_index(&state, &idx)?;
    if let Ok(mut c) = template_cache().lock() {
        c.remove(&id);
    }
    forget_template_groups(&id);
    clear_report_cache();
    crate::handlers_hud::clear_hud_detail_cache();
    Ok(Json(templates_response(idx)))
}

#[derive(Debug, Deserialize)]
pub struct ReportRequest {
    pub subject: SubjectSpec,
    #[serde(default)]
    pub filter: Option<FilterSpec>,
    #[serde(default)]
    pub template_id: Option<String>,
    /// Chart templates: tournament stage (`early` default, `late`, `prebubble`); ignored for GTO.
    #[serde(default)]
    pub stage: Option<String>,
    /// Chart templates: villain type (`reg` default, `fish`); ignored for GTO.
    #[serde(default)]
    pub villain: Option<String>,
    /// Chart templates: tournament formats (`all` default, `mtt`, `bounty`); ignored for GTO.
    #[serde(default)]
    pub formats: Option<String>,
}

pub async fn gto_report(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ReportRequest>,
) -> ApiResult<Json<GtoReport>> {
    let t = match &req.template_id {
        Some(id) => load_template(&state, id)?,
        None => report_template(&state)
            .ok_or_else(|| ApiError::bad_request("сначала загрузите шаблон (.fbrange2)"))?,
    };
    let chart_params = (t.kind == KIND_CHART)
        .then(|| {
            crate::chart_preflop::ChartParams::new(req.stage.as_deref(), req.villain.as_deref())
                .with_formats(req.formats.as_deref())
        });
    let (_p, db_arc) = state.active_db()?;
    let sig = db_arc.read().map(|db| db.db_snapshot_sig()).unwrap_or_default();
    let mut cache_key = format!(
        "{}|{}|{}|{}",
        t.id,
        sig,
        serde_json::to_string(&req.subject).unwrap_or_default(),
        serde_json::to_string(&req.filter).unwrap_or_default()
    );
    if let Some(p) = &chart_params {
        cache_key.push_str(&format!("|{}|{}|{}", p.stage, p.villain, p.formats));
    }
    if let Some(r) = report_cache().lock().ok().and_then(|c| {
        c.get(&cache_key)
            .filter(|(at, _)| at.elapsed().as_secs() < REPORT_TTL_SECS)
            .map(|(_, r)| r.clone())
    }) {
        return Ok(Json((*r).clone()));
    }
    let cancel = Arc::new(AtomicBool::new(false));
    let _guard = CancelOnDrop(cancel.clone());
    let permit = state
        .heavy_query_sem
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| ApiError::internal("query semaphore closed"))?;
    let st = state.clone();
    let report = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let db = db_arc.read().map_err(|_| ApiError::internal("db lock poisoned"))?;
        match &chart_params {
            Some(p) => crate::chart_preflop::scan_subject_chart(&st, &db, &t, &req.subject, req.filter.as_ref(), p, &cancel),
            None => scan_subject(&st, &db, &t, &req.subject, req.filter.as_ref(), &cancel),
        }
    })
    .await
    .map_err(|e| ApiError::internal(format!("join error: {e}")))??;
    let report = Arc::new(report);
    if let Ok(mut c) = report_cache().lock() {
        if c.len() > 32 {
            c.clear();
        }
        c.insert(cache_key, (Instant::now(), report.clone()));
    }
    Ok(Json((*report).clone()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_and_lines() {
        assert_eq!(hand_label(12, 12, false), "AA");
        assert_eq!(hand_label(3, 12, true), "A5s");
        assert_eq!(hand_label(8, 9, false), "JTo");
        assert_eq!(abstract_line("0:F/1:R2.5/2:F"), "0:F/1:R/2:F");
        assert_eq!(abstract_line(""), "");
        assert_eq!(kind_of_label("Raise 13.5"), ("R", Some(13.5)));
        assert_eq!(kind_of_label("Call").0, "C");
    }

    #[test]
    fn style_bands() {
        assert_eq!(style(5, 50.0, 20.0, 0.0, 0.0), "low");
        assert_eq!(style(100, 20.0, 20.0, 60.0, 60.0), "gto");
        assert_eq!(style(100, 25.0, 20.0, 60.0, 60.0), "aggro");
        assert_eq!(style(100, 40.0, 20.0, 50.0, 60.0), "super_aggro");
        assert_eq!(style(100, 12.0, 20.0, 70.0, 60.0), "nit");
        // Same raise rate but much more folding is still nit.
        assert_eq!(style(100, 20.0, 20.0, 75.0, 60.0), "nit");
        assert_eq!(style(100, 9.0, 13.0, 50.0, 62.0), "passive");
        // BB vs BU: 3-bets 10% (GTO 13%) but defends more by calling.
        assert_eq!(style(100, 9.5, 12.9, 57.1, 62.0), "passive");
    }

    #[test]
    fn groups_cache_is_per_database() {
        let g = |n: u64| GroupSummary {
            group: "open",
            n,
            raise_pct: 0.0,
            gto_raise_pct: 0.0,
            fold_pct: 0.0,
            gto_fold_pct: 0.0,
            style: "gto",
            judged: None,
            off_chart: None,
        };
        let tpl = "test-groups-cache-tpl".to_string();
        let a = (PathBuf::from("D:/test/groups_a.pddb"), tpl.clone(), 424_242);
        let b = (PathBuf::from("D:/test/groups_b.pddb"), tpl, 424_242);
        groups_cache_put(a.clone(), vec![g(7)]);
        assert_eq!(groups_cache_get(&a).map(|v| v[0].n), Some(7));
        // Same template and player id, other database: never the first database's groups.
        assert!(groups_cache_get(&b).is_none());
        groups_cache_put(b.clone(), vec![g(9)]);
        assert_eq!(groups_cache_get(&a).map(|v| v[0].n), Some(7));
        assert_eq!(groups_cache_get(&b).map(|v| v[0].n), Some(9));

        // Importing the template again drops its groups in every database, and only its own.
        let other = (PathBuf::from("D:/test/groups_a.pddb"), "test-groups-cache-other".to_string(), 424_242);
        groups_cache_put(other.clone(), vec![g(3)]);
        forget_template_groups("test-groups-cache-tpl");
        assert!(groups_cache_get(&a).is_none());
        assert!(groups_cache_get(&b).is_none());
        assert_eq!(groups_cache_get(&other).map(|v| v[0].n), Some(3));
    }

    #[test]
    fn parses_the_sample_pack_if_present() {
        let p = std::path::Path::new("D:/HH/90cbip.fbrange2");
        let Ok(bytes) = std::fs::read(p) else { return };
        let t = parse_fbrange(&bytes, "90cbip.fbrange2").expect("parse");
        assert_eq!(t.nodes.len(), 138);
        let bu = t.nodes.iter().find(|n| n.key == "BU|0:F/1:F/2:F").expect("BU open");
        assert_eq!(bu.kinds, vec!["F", "R"]);
        assert!((bu.mix[1] - 40.54).abs() < 0.1, "{:?}", bu.mix);
        let bb = t.nodes.iter().find(|n| n.key == "BB|0:F/1:F/2:F/3:R/4:F").expect("BB vs BU");
        assert_eq!(bb.actions, vec!["Fold", "Call", "Raise 13.5"]);
        assert_eq!(node_group(bb), "vs_open");
        let aa = &bb.hands["AA"];
        assert!(aa.f[2] > 0.99);
    }
}

#[cfg(test)]
mod db_probe {
    use super::*;

    /// `cargo test -p pd-server --lib gto_preflop::db_probe -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn probe_real_db() {
        let bytes = std::fs::read("D:/HH/90cbip.fbrange2").unwrap();
        let t = parse_fbrange(&bytes, "90cbip").unwrap();
        let db = Database::open_read_only("D:/projects/data/main.pddb").unwrap();
        let name = std::env::var("GTO_PROBE_PLAYER").unwrap_or_else(|_| "Poker.EXP".into());
        let pid = db.resolve_player_id(pd_model::Room::Winamax, &name).unwrap().expect("player");
        let lk = TemplateLookup::new(&t);
        let mut agg = ScanAgg::default();
        let t0 = Instant::now();
        db.for_each_player_hand(pid, |item| {
            if item.hand.game_type != 0 || !(item.hand.format == 0 || item.hand.format == 6) || item.hand.table_max != 6 {
                return;
            }
            add_hand(&mut agg, &lk, item.hand, &item.player, item.events);
        });
        let r = build_report(&t, agg, name, t0);
        println!("scanned {} matched {} decisions {} off {} skipped {:?} ev_loss {:.1} in {:.0} ms",
            r.hands_scanned, r.hands_matched, r.decisions, r.off_template, r.skipped, r.ev_loss_total, r.eval_ms);
        for g in &r.groups { println!("{g:?}"); }
        for n in r.nodes.iter().take(14) {
            println!("{:5} {:<38} gto {:?} me {:?} size {:?} {} loss {:.1}", n.n, format!("{}/{}", n.path, n.name),
                n.gto_mix.iter().map(|x| x.round()).collect::<Vec<_>>(), n.player_mix.iter().map(|x| x.round()).collect::<Vec<_>>(), n.avg_size_bb.map(|x| (x*10.0).round()/10.0), n.style, n.ev_loss);
        }
        for l in r.leaks.iter().take(10) { println!("{l:?}"); }
    }
}
