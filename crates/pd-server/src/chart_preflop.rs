//! Chart templates: hand-drawn preflop charts (FreeBetRange packs without solver data, such as a
//! fund's MTT charts) and how a player's preflop decisions deviate from them.
//!
//! A chart pack has the same container as a GTO pack, but its ranges carry no `equity` and no
//! `lineKey`: each range is a painted 13x13 matrix (`cells`) and a list of colours with labels
//! (`colorsEntity`). The spot of a chart is known only from its folder path and its name
//! (`RFI NEW / RFI 10-25 bb NEW / Late stady / 20 bb :: CO vs Reg`), so every chart becomes a
//! template node with a structured [`ChartSpot`].
//!
//! A hand is turned into the hero's first preflop decision (and the answer to a 3-bet after an
//! open) with its scenario, positions in the 8-max chart naming and effective stack; the decision
//! is matched to one chart by [`ChartIndex::pick`]. A decision is "by the chart" when the chart
//! plays the hero's action type with the hero's hand at a frequency above zero.
//!
//! The choice rules are defaults agreed with the fund; they live in the constants below.

use crate::dto::{FilterSpec, SubjectSpec};
use crate::error::{ApiError, ApiResult};
use crate::gto_preflop::{
    combos, for_each_subject_hand, hand_label, hole_label, seahash, style, GroupSummary, GtoHand, GtoNode,
    GtoReport, GtoTemplate, HandRow, LeakRow, NodeReport,
};
use crate::state::AppState;
use pd_model::{ev_flags, hand_flags, ActionKind, EventV2Rec, HandRec, PlayerHandRec};
use pd_storage::Database;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::atomic::AtomicBool;
use std::time::Instant;

pub const KIND_GTO: &str = "gto";
pub const KIND_CHART: &str = "chart";

/// Seats of the charts (8-max), early to late. Fewer players: seats are cut from the left, as in
/// the upstream naming (`EP, EP1, EP2, MP, LJ, HJ, CO, BTN, SB, BB` cut from the left, see
/// `regress_v5080`); the upstream EP / EP1 / EP2 are all the charts' EP.
pub const POS8: [&str; 8] = ["EP", "MP", "LJ", "HJ", "CO", "BU", "SB", "BB"];

// ---------------------------------------------------------------------------------------------
// Chart choice defaults (agreed with the fund; change here, not in the code below)
// ---------------------------------------------------------------------------------------------

/// No chart below this effective stack (bb): the lowest point chart covers from here.
pub const MIN_STACK_BB: f64 = 7.0;
/// Charts against a 3-bet have no stack in the pack: they apply from this effective stack (bb).
pub const VS_3BET_MIN_STACK_BB: f64 = 25.0;
/// A raise that puts in at least this share of the player's starting stack is an all-in (`A`).
pub const ALLIN_SHARE: f64 = 0.5;
/// The requested stage has no chart in a section: take these, in order.
const STAGE_FALLBACK: [&str; 3] = ["late", "early", "prebubble"];
pub const DEFAULT_STAGE: &str = "early";
pub const DEFAULT_VILLAIN: &str = "reg";
/// Squeeze charts (`vs E+L`): early seats, late seats.
const SQZ_EARLY: [&str; 3] = ["EP", "MP", "LJ"];
const SQZ_LATE: [&str; 4] = ["HJ", "CO", "BU", "SB"];
/// Report groups (pack scenarios), in display order.
pub const CHART_GROUPS: [&str; 7] = ["rfi", "iso", "bb_def", "bvb", "vs_open", "squeeze", "vs_3bet"];
const EPS: f32 = 1e-6;

fn pos_idx(p: &str) -> usize {
    POS8.iter().position(|x| *x == p).unwrap_or(99)
}

fn is_blind(p: &str) -> bool {
    p == "SB" || p == "BB"
}

// ---------------------------------------------------------------------------------------------
// Spot model
// ---------------------------------------------------------------------------------------------

/// The spot a chart is for, read from its folder path and its name.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ChartSpot {
    /// `rfi` (first in, also SB unopened), `iso` (after limps), `bb_def` (BB vs one open),
    /// `vs_open` (not BB, vs one open), `squeeze` (open + call), `vs_3bet` (hero opened, 3-bet),
    /// `bvb_limp` (BB vs SB limp), `bvb_raise` (BB vs SB raise).
    pub scenario: String,
    /// Report group: `rfi`, `iso`, `bb_def`, `bvb`, `vs_open`, `squeeze`, `vs_3bet`.
    pub group: String,
    /// Hero seats (8-max names) the chart is for.
    pub heroes: Vec<String>,
    /// Opener (`bb_def`, `vs_open`, `squeeze`), 3-bettor (`vs_3bet`) or SB (`bvb_*`); empty: any.
    #[serde(default)]
    pub villains: Vec<String>,
    /// Squeeze: seats of the cold caller.
    #[serde(default)]
    pub callers: Vec<String>,
    /// Stack as the pack writes it: a point (`20 bb`: from = to) or a range (`15-25`; `40+`: no `to`).
    pub stack_from: f64,
    #[serde(default)]
    pub stack_to: Option<f64>,
    #[serde(default)]
    pub stack_point: bool,
    /// Effective stacks the chart covers, bb (`stack_hi` exclusive, none: no limit). Point charts
    /// cover halfway to the neighbour charts.
    pub stack_lo: f64,
    #[serde(default)]
    pub stack_hi: Option<f64>,
    /// `early`, `late`, `prebubble`; none: any stage.
    #[serde(default)]
    pub stage: Option<String>,
    /// Villain type `reg` / `fish`; none: any.
    #[serde(default)]
    pub opp: Option<String>,
    /// Open size (raise-to, bb) the chart is for: `open_min <= open < open_max`.
    #[serde(default)]
    pub open_min: Option<f64>,
    #[serde(default)]
    pub open_max: Option<f64>,
    /// Folder path inside the pack: charts of one folder are alternatives by position.
    pub section: String,
    /// The pack's colour of each action (empty for the first, the unpainted rest).
    #[serde(default)]
    pub colors: Vec<String>,
}

/// Stage, villain type and tournament formats of a report.
#[derive(Debug, Clone, PartialEq)]
pub struct ChartParams {
    pub stage: String,
    pub villain: String,
    /// `all`, `mtt` (regular tournaments) or `bounty` (PKO and mystery bounty).
    pub formats: String,
}

pub const DEFAULT_FORMATS: &str = "all";

/// Formats of a hand for the report's switch: `mtt`, `bounty`, `other` (cash, SNG, satellites...)
/// or `None` for formats the charts never fit (spins, all-in-or-fold, flipouts): those are
/// outside the template whatever the switch says.
pub fn format_class(format: u8) -> Option<&'static str> {
    use pd_model::GameFormat as F;
    match format {
        x if x == F::Mtt as u8 => Some("mtt"),
        x if x == F::Pko as u8 || x == F::MysteryBounty as u8 => Some("bounty"),
        x if x == F::BlastSpin as u8 || x == F::AllInOrFold as u8 || x == F::Flipout as u8 || x == F::BattleRoyale as u8 => None,
        _ => Some("other"),
    }
}

impl ChartParams {
    pub fn with_formats(mut self, formats: Option<&str>) -> Self {
        self.formats = match formats.map(|s| s.trim().to_ascii_lowercase()) {
            Some(s) if s == "mtt" || s == "bounty" => s,
            _ => DEFAULT_FORMATS.to_string(),
        };
        self
    }

    pub fn new(stage: Option<&str>, villain: Option<&str>) -> Self {
        let stage = match stage.map(|s| s.trim().to_ascii_lowercase()) {
            Some(s) if ["early", "late", "prebubble"].contains(&s.as_str()) => s,
            _ => DEFAULT_STAGE.to_string(),
        };
        let villain = match villain.map(|s| s.trim().to_ascii_lowercase()) {
            Some(s) if s == "reg" || s == "fish" => s,
            _ => DEFAULT_VILLAIN.to_string(),
        };
        Self { stage, villain, formats: DEFAULT_FORMATS.to_string() }
    }
}

// ---------------------------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------------------------

fn norm(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// `action 3`, `description 7`, `описание1`: a colour the pack did not name.
fn is_unnamed(label: &str) -> bool {
    let l = norm(label);
    for p in ["action", "description", "описание"] {
        if let Some(rest) = l.strip_prefix(p) {
            let rest = rest.trim();
            return !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit());
        }
    }
    false
}

/// Action type of a chart label: `C` call / limp, `X` check, `R` raise, `A` all-in, `?` unnamed.
/// Only the first action counts: `R-4BET` is a raise, `Limp-Push` a limp.
pub fn chart_kind_of_label(label: &str) -> &'static str {
    if is_unnamed(label) {
        return "?";
    }
    let l = norm(label);
    if l.starts_with("limp") || l.starts_with("lp") || l.starts_with("l-") {
        return "C";
    }
    let compact: String = l.chars().filter(|c| !c.is_whitespace() && *c != '-' && *c != '_').collect();
    if l.contains("push") || compact.contains("allin") {
        return "A";
    }
    if l.starts_with("call")
        || l.starts_with("c ")
        || l.starts_with("c/")
        || l.starts_with("overlimp")
        || l.contains("колл")
    {
        return "C";
    }
    if l == "x" {
        return "X";
    }
    "R"
}

/// `BTN` / `BU` -> `BU` and so on.
fn pos_token(tok: &str) -> Option<&'static str> {
    let t: String = tok.trim().trim_matches(|c: char| !c.is_alphanumeric()).to_ascii_uppercase();
    Some(match t.as_str() {
        "EP" | "UTG" => "EP",
        "MP" => "MP",
        "LJ" => "LJ",
        "HJ" => "HJ",
        "CO" => "CO",
        "BU" | "BTN" | "BT" | "BUT" | "BUTTON" | "BN" => "BU",
        "SB" => "SB",
        "BB" => "BB",
        _ => return None,
    })
}

/// `CO-SB` -> CO, BU, SB; `CO-HJ` -> HJ, CO; `MP` -> MP.
fn pos_list(s: &str) -> Option<Vec<String>> {
    let s = s.trim();
    if let Some((a, b)) = s.split_once('-') {
        let (a, b) = (pos_idx(pos_token(a)?), pos_idx(pos_token(b)?));
        let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
        return Some(POS8[lo..=hi].iter().map(|p| p.to_string()).collect());
    }
    Some(vec![pos_token(s)?.to_string()])
}

fn parse_num(s: &str) -> Option<f64> {
    let s = s.replace(',', ".");
    if s.is_empty() || !s.chars().all(|c| c.is_ascii_digit() || c == '.') {
        return None;
    }
    s.parse().ok()
}

/// Stack written in one folder or chart name: `20 bb` (point), `15-25bb`, `25-40`, `40+`, `30bb+`.
/// A number right after `vs` is an open size (`Deff BB vs 2.4bb+`), not a stack.
fn stack_of(component: &str) -> Option<(f64, Option<f64>, bool)> {
    let c: String = norm(component).replace("bb", "").chars().filter(|c| !c.is_whitespace()).collect();
    if let Some(p) = parse_num(&c) {
        return Some((p, Some(p), true));
    }
    let b = c.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i].is_ascii_digit() && (i == 0 || !b[i - 1].is_ascii_digit() && b[i - 1] != b'.') {
            let preceded_by_vs = i >= 2 && &c[i - 2..i] == "vs";
            let mut j = i;
            while j < b.len() && (b[j].is_ascii_digit() || b[j] == b'.' || b[j] == b',') {
                j += 1;
            }
            let a = parse_num(&c[i..j]);
            if !preceded_by_vs {
                if let Some(a) = a {
                    if j < b.len() && b[j] == b'+' {
                        return Some((a, None, false));
                    }
                    if j + 1 < b.len() && b[j] == b'-' && b[j + 1].is_ascii_digit() {
                        let mut k = j + 1;
                        while k < b.len() && (b[k].is_ascii_digit() || b[k] == b'.' || b[k] == b',') {
                            k += 1;
                        }
                        if let Some(z) = parse_num(&c[j + 1..k]) {
                            return Some((a, Some(z), false));
                        }
                    }
                }
            }
            i = j;
        } else {
            i += 1;
        }
    }
    None
}

/// `vs 2.4bb+` in a folder name: the chart is for opens of at least 2.4 bb.
fn open_min_of(component: &str) -> Option<f64> {
    let c: String = norm(component).replace("bb", "").chars().filter(|c| !c.is_whitespace()).collect();
    let at = c.find("vs")?;
    let rest = &c[at + 2..];
    let end = rest.find('+')?;
    parse_num(&rest[..end])
}

// ---------------------------------------------------------------------------------------------
// Spot recognition
// ---------------------------------------------------------------------------------------------

fn words(s: &str) -> Vec<String> {
    norm(s)
        .split(|c: char| !c.is_alphanumeric() && c != '+' && c != '-' && c != '.')
        .filter(|w| !w.is_empty())
        .map(String::from)
        .collect()
}

/// Spot of a chart from its folders (below the pack's root folder) and its name.
pub fn recognize(folders: &[String], name: &str) -> Result<ChartSpot, String> {
    let top = norm(folders.first().ok_or("чарт вне папок")?);
    let fw: Vec<Vec<String>> = folders.iter().map(|f| words(f)).collect();
    let has_word = |w: &str| fw.iter().any(|ws| ws.iter().any(|x| x == w));
    let stage = if fw.iter().any(|ws| ws.iter().any(|x| x.starts_with("prebubble")))
        || folders.iter().any(|f| norm(f).contains("pre bubble") || norm(f).contains("pre-bubble"))
    {
        Some("prebubble")
    } else if has_word("early") {
        Some("early")
    } else if has_word("late") {
        Some("late")
    } else {
        None
    };
    let mut opp = if has_word("fish") {
        Some("fish")
    } else if has_word("reg") {
        Some("reg")
    } else {
        None
    };
    let nm = norm(name);
    let mut heroes: Vec<String>;
    let mut villains: Vec<String> = Vec::new();
    let mut callers: Vec<String> = Vec::new();
    let mut open_min = None;
    let (scenario, group): (&str, &str);
    let bad_name = || format!("не разобрано имя чарта «{}»", name.trim());
    if top.starts_with("rfi") {
        (scenario, group) = ("rfi", "rfi");
        let mut n = nm.clone();
        if let Some(i) = n.find(" vs reg") {
            n.truncate(i);
            opp = Some("reg");
        }
        heroes = pos_list(&n).filter(|v| v.len() == 1).ok_or_else(bad_name)?;
    } else if top.starts_with("iso") {
        (scenario, group) = ("iso", "iso");
        heroes = pos_list(&nm).filter(|v| v.len() == 1).ok_or_else(bad_name)?;
    } else if (top.starts_with("def") || top.starts_with("deff")) && top.contains("bb") {
        (scenario, group) = ("bb_def", "bb_def");
        heroes = vec!["BB".into()];
        let n = nm.strip_prefix("vs").unwrap_or(&nm);
        villains = pos_list(n).filter(|v| v.len() == 1).ok_or_else(bad_name)?;
        open_min = folders.iter().find_map(|f| open_min_of(f));
    } else if top.starts_with("bvb") {
        let sub = norm(folders.get(1).map(String::as_str).unwrap_or(""));
        let sw = words(&sub);
        if sub.contains("unopen") {
            (scenario, group) = ("rfi", "bvb");
            heroes = vec!["SB".into()];
        } else if sw.iter().any(|w| w == "l" || w.starts_with("limp")) {
            (scenario, group) = ("bvb_limp", "bvb");
            heroes = vec!["BB".into()];
            villains = vec!["SB".into()];
        } else if sw.iter().any(|w| w == "r" || w.starts_with("raise") || w == "or") {
            (scenario, group) = ("bvb_raise", "bvb");
            heroes = vec!["BB".into()];
            villains = vec!["SB".into()];
        } else {
            return Err(format!("не разобрана папка BvB «{}»", folders.get(1).map(String::as_str).unwrap_or("")));
        }
    } else if top.contains("3bet") || top.contains("3-bet") || top.contains("3 bet") {
        (scenario, group) = ("vs_3bet", "vs_3bet");
        let ws = words(&nm);
        let (pos_part, tail) = match nm.split_once(" vs ") {
            Some((a, b)) => (a.to_string(), Some(b.to_string())),
            None => (ws.first().cloned().unwrap_or_default(), None),
        };
        heroes = pos_list(&pos_part).ok_or_else(bad_name)?;
        let last = heroes.iter().map(|h| pos_idx(h)).max().unwrap_or(0);
        if let Some(v) = tail {
            villains = pos_list(&v).ok_or_else(bad_name)?;
        } else if ws.iter().any(|w| w == "oop") {
            // Out of position: the 3-bettor sits behind the hero and is not a blind.
            villains = POS8[last + 1..6].iter().map(|p| p.to_string()).collect();
        } else if ws.iter().any(|w| w == "ip") {
            villains = vec!["SB".into(), "BB".into()];
        } else if ws.len() == 1 {
            // `BTN`: every seat behind the hero (for BU: the blinds).
            villains = POS8[last + 1..].iter().map(|p| p.to_string()).collect();
        } else {
            return Err(bad_name());
        }
        if villains.is_empty() {
            return Err(bad_name());
        }
    } else if top.contains("cc") && (top.contains(" or") || top.contains("open")) {
        (scenario, group) = ("squeeze", "squeeze");
        let hero_folder = folders.last().map(String::as_str).unwrap_or("");
        heroes = pos_list(hero_folder).ok_or_else(|| format!("не разобрана папка героя «{}»", hero_folder.trim()))?;
        let n = nm.strip_prefix("vs").unwrap_or(&nm).trim().to_string();
        let (a, b) = n.split_once('+').ok_or_else(bad_name)?;
        let grp = |g: &str| -> Option<Vec<String>> {
            match g.trim() {
                "e" => Some(SQZ_EARLY.iter().map(|p| p.to_string()).collect()),
                "l" => Some(SQZ_LATE.iter().map(|p| p.to_string()).collect()),
                _ => None,
            }
        };
        villains = grp(a).ok_or_else(bad_name)?;
        callers = grp(b).ok_or_else(bad_name)?;
    } else if top.contains("openraise") || top.contains("open raise") || top.starts_with("vs or") || top.contains("vs open") {
        (scenario, group) = ("vs_open", "vs_open");
        match nm.split_once(" vs ") {
            Some((h, v)) => {
                heroes = pos_list(h).filter(|x| x.len() == 1).ok_or_else(bad_name)?;
                villains = pos_list(v).ok_or_else(bad_name)?;
            }
            None => heroes = pos_list(&nm).filter(|x| x.len() == 1).ok_or_else(bad_name)?,
        }
    } else {
        return Err(format!("неизвестный раздел «{}»", folders[0].trim()));
    }
    if heroes.is_empty() {
        return Err(bad_name());
    }
    // Stack: the deepest name that has one (`20 bb` inside `RFI 10-25 bb NEW`).
    let stack = std::iter::once(name)
        .chain(folders.iter().rev().map(String::as_str))
        .find_map(stack_of)
        .or_else(|| (scenario == "vs_3bet").then_some((VS_3BET_MIN_STACK_BB, None, false)));
    let Some((from, to, point)) = stack else {
        return Err("не указан стек".into());
    };
    heroes.dedup();
    Ok(ChartSpot {
        scenario: scenario.into(),
        group: group.into(),
        heroes,
        villains,
        callers,
        stack_from: from,
        stack_to: to,
        stack_point: point,
        stack_lo: from,
        stack_hi: to,
        stage: stage.map(String::from),
        opp: opp.map(String::from),
        open_min,
        open_max: None,
        section: folders.iter().map(|f| f.trim()).collect::<Vec<_>>().join(" / "),
        colors: Vec::new(),
    })
}

/// Charts that compete for the same decisions apart from the stack: same scenario, compatible
/// stage and villain type, and heroes of the same kind (SB only, BB only, other seats).
fn same_lane(a: &ChartSpot, b: &ChartSpot) -> bool {
    let class = |s: &ChartSpot| match s.heroes.as_slice() {
        [h] if h == "SB" => 1,
        [h] if h == "BB" => 2,
        _ => 0,
    };
    let compat = |x: &Option<String>, y: &Option<String>| x.is_none() || y.is_none() || x == y;
    a.scenario == b.scenario && compat(&a.stage, &b.stage) && compat(&a.opp, &b.opp) && class(a) == class(b)
}

/// Stack ranges the charts cover. Point charts: halfway to the neighbouring points; the lowest
/// from [`MIN_STACK_BB`], the highest halfway to the next range chart (`40+`) of the lane.
/// Range charts: as written, extended down to halfway from the chart below when there is a gap.
pub fn extend_stacks(spots: &mut [ChartSpot]) {
    let snapshot: Vec<ChartSpot> = spots.to_vec();
    for s in spots.iter_mut() {
        let lane: Vec<&ChartSpot> = snapshot.iter().filter(|o| same_lane(s, o)).collect();
        let mut points: Vec<f64> = lane.iter().filter(|o| o.stack_point).map(|o| o.stack_from).collect();
        points.sort_by(|a, b| a.partial_cmp(b).unwrap());
        points.dedup();
        if s.stack_point {
            let p = s.stack_from;
            let prev = points.iter().rev().find(|x| **x < p).copied();
            let next = points.iter().find(|x| **x > p).copied();
            s.stack_lo = prev.map(|q| (q + p) / 2.0).unwrap_or(MIN_STACK_BB.min(p));
            s.stack_hi = match next {
                Some(q) => Some((p + q) / 2.0),
                None => {
                    let range_above = lane
                        .iter()
                        .filter(|o| !o.stack_point && o.stack_from >= p)
                        .map(|o| o.stack_from)
                        .fold(None, |m: Option<f64>, x| Some(m.map_or(x, |m| m.min(x))));
                    match (range_above, prev) {
                        (Some(a), _) => Some((p + a) / 2.0),
                        (None, Some(q)) => Some(p + (p - q) / 2.0),
                        (None, None) => None,
                    }
                }
            };
        } else {
            let a = s.stack_from;
            let below = lane
                .iter()
                .filter_map(|o| if o.stack_point { Some(o.stack_from) } else { o.stack_to })
                .filter(|x| *x <= a)
                .fold(None, |m: Option<f64>, x| Some(m.map_or(x, |m| m.max(x))));
            s.stack_lo = below.map(|b| (a + b) / 2.0).unwrap_or(a);
            s.stack_hi = s.stack_to.map(|b| {
                let above = lane
                    .iter()
                    .map(|o| o.stack_from)
                    .filter(|x| *x >= b)
                    .fold(None, |m: Option<f64>, x| Some(m.map_or(x, |m| m.min(x))));
                above.map(|x| (b + x) / 2.0).unwrap_or(b)
            });
        }
    }
    // BB defence: where the pack has a chart for big opens (`vs 2.4bb+`), the plain charts of the
    // same stacks are for smaller opens.
    for i in 0..spots.len() {
        if spots[i].open_min.is_some() {
            continue;
        }
        let limit = snapshot
            .iter()
            .filter(|o| {
                o.scenario == spots[i].scenario
                    && o.stack_from == spots[i].stack_from
                    && o.stack_to == spots[i].stack_to
            })
            .filter_map(|o| o.open_min)
            .fold(None, |m: Option<f64>, x| Some(m.map_or(x, |m| m.min(x))));
        spots[i].open_max = limit;
    }
}

// ---------------------------------------------------------------------------------------------
// Pack parsing
// ---------------------------------------------------------------------------------------------

struct ColorEntry {
    hint: String,
    colors: Vec<(String, f32)>,
}

/// Parses a chart pack (ranges with `cells`, no solver data).
pub fn parse_chart_pack(
    ents: &HashMap<String, serde_json::Value>,
    bytes: &[u8],
    source_file: &str,
) -> Result<GtoTemplate, String> {
    let name_of = |u: &str| {
        ents.get(u)
            .and_then(|e| e.get("name"))
            .and_then(|n| n.as_str())
            .unwrap_or("?")
            .to_string()
    };
    let mut pack_name = String::new();
    let mut unrecognized = Vec::new();
    let mut parsed: Vec<(ChartSpot, String, String, Vec<String>, Vec<String>, BTreeMap<String, Vec<f32>>)> = Vec::new();
    let mut keys: Vec<(&String, &serde_json::Value)> = ents.iter().filter(|(u, _)| u.starts_with("r_")).collect();
    keys.sort_by_key(|(u, _)| u.as_str());
    for (_uuid, e) in keys {
        let parents: Vec<String> = e
            .get("parents")
            .and_then(|p| p.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default();
        let mut folders: Vec<String> = parents.iter().rev().map(|p| name_of(p)).collect();
        if !folders.is_empty() {
            let root = folders.remove(0);
            if pack_name.is_empty() {
                pack_name = root.trim().to_string();
            }
        }
        let name = e.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let path_txt = {
            let mut v: Vec<&str> = folders.iter().map(|f| f.trim()).collect();
            v.push(name.trim());
            v.join(" / ")
        };
        let mut spot = match recognize(&folders, &name) {
            Ok(s) => s,
            Err(why) => {
                unrecognized.push(format!("{path_txt} — {why}"));
                continue;
            }
        };
        let entries: Vec<(i64, ColorEntry)> = e
            .get("colorsEntity")
            .and_then(|c| c.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|c| {
                        let colors = c
                            .get("colors")?
                            .as_array()?
                            .iter()
                            .filter_map(|x| {
                                Some((
                                    x.get("color")?.as_str()?.trim().to_ascii_lowercase(),
                                    x.get("frequency")?.as_f64()? as f32,
                                ))
                            })
                            .collect();
                        Some((
                            c.get("id")?.as_i64()?,
                            ColorEntry { hint: c.get("hint").and_then(|h| h.as_str()).unwrap_or("").to_string(), colors },
                        ))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let by_id: HashMap<i64, &ColorEntry> = entries.iter().map(|(id, c)| (*id, c)).collect();
        // Base actions: named single colours at 100%; a colour of a mixture refers to the base
        // action of the same colour. Colours nobody named stay unnamed actions (`?`).
        let mut named: HashMap<String, String> = HashMap::new();
        let mut unnamed_single: HashMap<String, String> = HashMap::new();
        let mut order: Vec<String> = Vec::new();
        for (_, c) in &entries {
            if c.colors.len() == 1 && (c.colors[0].1 - 100.0).abs() < 0.01 {
                let hex = c.colors[0].0.clone();
                if is_unnamed(&c.hint) || c.hint.trim().is_empty() {
                    unnamed_single.entry(hex.clone()).or_insert_with(|| c.hint.trim().to_string());
                } else if !named.contains_key(&hex) {
                    named.insert(hex.clone(), c.hint.trim().to_string());
                }
                if !order.contains(&hex) {
                    order.push(hex);
                }
            }
        }
        // Painted cells: per hand, frequency per colour.
        let mut cell_freq: BTreeMap<String, Vec<(String, f32)>> = BTreeMap::new();
        let mut used: Vec<String> = Vec::new();
        let mut broken = None;
        for c in e.get("cells").and_then(|c| c.as_array()).map(|a| a.as_slice()).unwrap_or(&[]) {
            let Some(pid) = c.get("positionId").and_then(|v| v.as_u64()) else { continue };
            if pid > 168 {
                continue;
            }
            let (row, col) = ((pid / 13) as u8, (pid % 13) as u8);
            // Ranks 2..A; above the diagonal (col > row) offsuit, below suited.
            let label = hand_label(row, col, col < row);
            let Some(cid) = c.get("colorId").and_then(|v| v.as_i64()) else { continue };
            let Some(entry) = by_id.get(&cid) else {
                broken = Some(format!("ячейка ссылается на несуществующий цвет {cid}"));
                continue;
            };
            let v = cell_freq.entry(label).or_default();
            for (hex, f) in &entry.colors {
                if *f <= 0.0 {
                    continue;
                }
                v.push((hex.clone(), *f / 100.0));
                if !used.contains(hex) {
                    used.push(hex.clone());
                }
            }
        }
        if let Some(b) = broken {
            unrecognized.push(format!("{path_txt} — {b}"));
            continue;
        }
        // Actions in the pack's order of colours, then colours seen only in mixtures.
        let mut hexes: Vec<String> = order.iter().filter(|h| used.contains(h)).cloned().collect();
        for h in &used {
            if !hexes.contains(h) {
                hexes.push(h.clone());
            }
        }
        // Facing limps in the BB the unpainted rest is a check, elsewhere a fold.
        let rest_check = spot.scenario == "bvb_limp" || (spot.scenario == "iso" && spot.heroes == ["BB"]);
        let mut actions = vec![if rest_check { "Check".to_string() } else { "Fold".to_string() }];
        let mut kinds = vec![if rest_check { "X".to_string() } else { "F".to_string() }];
        let mut colors = vec![String::new()];
        let mut unnamed_n = 0;
        for h in &hexes {
            let (label, kind) = match named.get(h) {
                Some(l) => {
                    let mut k = chart_kind_of_label(l);
                    // In the BB facing limps, "overlimp" / "call" is the check.
                    if rest_check && k == "C" {
                        k = "X";
                    }
                    (l.clone(), k)
                }
                None => {
                    unnamed_n += 1;
                    let l = unnamed_single
                        .get(h)
                        .filter(|l| !l.is_empty())
                        .cloned()
                        .unwrap_or_else(|| format!("action {unnamed_n}"));
                    (l, "?")
                }
            };
            actions.push(label);
            kinds.push(kind.to_string());
            colors.push(h.clone());
        }
        let na = actions.len();
        let mut hands = BTreeMap::new();
        for r1 in 0..13u8 {
            for r2 in 0..13u8 {
                let label = hand_label(r1, r2, r2 < r1);
                if hands.contains_key(&label) {
                    continue;
                }
                let mut f = vec![0.0f32; na];
                if let Some(parts) = cell_freq.get(&label) {
                    for (hex, x) in parts {
                        if let Some(i) = hexes.iter().position(|h| h == hex) {
                            f[i + 1] += *x;
                        }
                    }
                }
                let s: f32 = f[1..].iter().sum();
                if s > 1.0 {
                    for x in f[1..].iter_mut() {
                        *x /= s;
                    }
                }
                f[0] = (1.0 - f[1..].iter().sum::<f32>()).max(0.0);
                hands.insert(label, f);
            }
        }
        spot.colors = colors;
        parsed.push((spot, path_txt, name.trim().to_string(), actions, kinds, hands));
    }
    if parsed.is_empty() {
        let first: Vec<&str> = unrecognized.iter().take(5).map(String::as_str).collect();
        return Err(format!("в паке нет распознанных чартов: {}", first.join("; ")));
    }
    let mut spots: Vec<ChartSpot> = parsed.iter().map(|p| p.0.clone()).collect();
    extend_stacks(&mut spots);
    let mut nodes = Vec::with_capacity(parsed.len());
    let mut seen_keys: HashMap<String, usize> = HashMap::new();
    for ((_, path_txt, name, actions, kinds, hands), spot) in parsed.into_iter().zip(spots) {
        let na = actions.len();
        let mut tot = vec![0.0f64; na];
        let hands: BTreeMap<String, GtoHand> = hands
            .into_iter()
            .map(|(l, f)| {
                let cw = combos(&l);
                for (i, x) in f.iter().enumerate() {
                    tot[i] += cw * *x as f64;
                }
                (l, GtoHand { w: 1.0, f, ev: Vec::new() })
            })
            .collect();
        let mut key = format!("chart|{path_txt}");
        let dup = seen_keys.entry(key.clone()).or_insert(0);
        *dup += 1;
        if *dup > 1 {
            key = format!("{key}#{dup}");
        }
        let hero = match spot.heroes.as_slice() {
            [h] => h.clone(),
            [a, .., b] => format!("{a}-{b}"),
            [] => String::new(),
        };
        let path = path_txt.rsplit_once(" / ").map(|x| x.0.to_string()).unwrap_or_default();
        nodes.push(GtoNode {
            key,
            path,
            name,
            hero,
            line: String::new(),
            sizes: vec![None; na],
            mix: tot.iter().map(|t| 100.0 * t / 1326.0).collect(),
            reach: 1326.0,
            actions,
            kinds,
            hands,
            chart: Some(spot),
        });
    }
    nodes.sort_by(|a, b| a.key.cmp(&b.key));
    let stages: BTreeSet<String> = nodes.iter().filter_map(|n| n.chart.as_ref()?.stage.clone()).collect();
    let villains: BTreeSet<String> = nodes.iter().filter_map(|n| n.chart.as_ref()?.opp.clone()).collect();
    let order = |v: BTreeSet<String>, o: &[&str]| -> Vec<String> {
        o.iter().filter(|x| v.contains(**x)).map(|x| x.to_string()).collect()
    };
    let imported_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    Ok(GtoTemplate {
        id: format!("{:x}", seahash(bytes)),
        name: if pack_name.is_empty() { source_file.to_string() } else { pack_name },
        source_file: source_file.to_string(),
        imported_at,
        kind: KIND_CHART.to_string(),
        nodes,
        stages: order(stages, &["early", "late", "prebubble"]),
        villains: order(villains, &["reg", "fish"]),
        unrecognized,
    })
}

// ---------------------------------------------------------------------------------------------
// Hand -> decisions
// ---------------------------------------------------------------------------------------------

/// One preflop decision of the hero in a chart scenario.
#[derive(Debug, Clone, PartialEq)]
pub struct ChartDecision {
    pub scenario: &'static str,
    pub hero: &'static str,
    /// Opener / 3-bettor / first limper.
    pub villain: Option<&'static str>,
    /// Squeeze: the first cold caller.
    pub caller: Option<&'static str>,
    /// Effective stack, bb: the hero's starting stack or the largest of the opponents still in the
    /// hand, whichever is smaller.
    pub stack_bb: f64,
    /// Raise-to of the open, bb.
    pub open_bb: Option<f64>,
    /// `F`, `C` (call / limp), `X`, `R`, `A` (all-in or at least [`ALLIN_SHARE`] of the stack).
    pub kind: char,
    /// Raise-to of the hero's raise, bb.
    pub size_bb: Option<f64>,
}

/// The hero's chart decisions in a hand: the first preflop decision and, after an open, the
/// answer to a 3-bet. `Err` at the top names why the whole hand is outside the template; an
/// `Err` item names why that decision has no chart scenario.
pub fn mtt_decisions(
    hand: &HandRec,
    seat_idx: u8,
    events: &[EventV2Rec],
) -> Result<Vec<Result<ChartDecision, &'static str>>, &'static str> {
    if hand.flags & (hand_flags::HAS_STRADDLE | hand_flags::HAS_BOMB_POT | hand_flags::HAS_DEAD_SB) != 0 {
        return Err("special");
    }
    let pre: Vec<&EventV2Rec> = events.iter().filter(|e| e.street == 0).collect();
    let mut sb = None;
    let mut bb = None;
    let mut start: HashMap<u8, i64> = HashMap::new();
    for e in &pre {
        start.entry(e.actor_seat).or_insert(e.own_stack_before);
        if e.flags & ev_flags::ALLIN_ON_POST != 0 {
            return Err("allin_post");
        }
        match ActionKind::from_u8(e.action) {
            ActionKind::PostSb if sb.is_none() => sb = Some(e.actor_seat),
            ActionKind::PostBb if bb.is_none() => bb = Some(e.actor_seat),
            ActionKind::PostAutoAllin => return Err("allin_post"),
            ActionKind::PostSb | ActionKind::PostBb | ActionKind::PostDead | ActionKind::PostStraddle => {
                return Err("special")
            }
            _ => {}
        }
    }
    let (Some(sb), Some(bb)) = (sb, bb) else { return Err("special") };
    if sb == bb {
        return Err("special");
    }
    // Seats before the SB, in order of action (the stored positions can be off when players sit out).
    let mut early: Vec<u8> = Vec::new();
    for e in &pre {
        if (10..=15).contains(&e.action) && e.actor_seat != sb && e.actor_seat != bb && !early.contains(&e.actor_seat) {
            early.push(e.actor_seat);
        }
        if e.actor_seat == sb && e.action >= 10 {
            break;
        }
    }
    let m = early.len();
    if m + 2 > 9 {
        return Err("players_9");
    }
    let pos_of = |a: u8| -> Option<&'static str> {
        if a == sb {
            Some("SB")
        } else if a == bb {
            Some("BB")
        } else {
            let i = early.iter().position(|&x| x == a)?;
            let from_bu = m - 1 - i;
            Some(POS8[5usize.saturating_sub(from_bu)])
        }
    };
    let Some(&hero_start) = start.get(&seat_idx) else { return Ok(Vec::new()) };
    let bbu = hand.bb_units.max(1) as f64;
    let mut folded: Vec<u8> = Vec::new();
    let mut limpers: Vec<u8> = Vec::new();
    // Seat, raise-to in bb, and whether the raise was an all-in.
    let mut raises: Vec<(u8, f64, bool)> = Vec::new();
    // Calls after the first raise (cold calls of the open) and after the last raise.
    let mut callers_of_open: Vec<u8> = Vec::new();
    let mut calls_since_raise = 0usize;
    let mut out = Vec::new();
    let mut hero_n = 0;
    let mut hero_opened = false;
    for e in pre {
        let k = ActionKind::from_u8(e.action);
        let aggressive = match k {
            ActionKind::Bet | ActionKind::Raise => true,
            ActionKind::AllIn => e.flags & ev_flags::IS_AGGRESSIVE != 0,
            ActionKind::Fold | ActionKind::Check | ActionKind::Call => false,
            _ => continue,
        };
        let letter = if aggressive {
            let st = start.get(&e.actor_seat).copied().unwrap_or(0) as f64;
            if k == ActionKind::AllIn
                || e.flags & ev_flags::STRICT_ALLIN != 0
                || (st > 0.0 && e.total_street_bet as f64 >= ALLIN_SHARE * st)
            {
                'A'
            } else {
                'R'
            }
        } else {
            match k {
                ActionKind::Fold => 'F',
                ActionKind::Check => 'X',
                _ => 'C',
            }
        };
        let Some(p) = pos_of(e.actor_seat) else { return Err("positions") };
        if e.actor_seat == seat_idx {
            hero_n += 1;
            let opp_max = start
                .iter()
                .filter(|(s, _)| **s != seat_idx && !folded.contains(s))
                .map(|(_, v)| *v)
                .max()
                .unwrap_or(0);
            let stack_bb = hero_start.min(opp_max) as f64 / bbu;
            let size_bb = aggressive.then(|| e.total_street_bet as f64 / bbu);
            let mk = |scenario: &'static str, villain: Option<u8>, caller: Option<u8>, open_bb: Option<f64>| ChartDecision {
                scenario,
                hero: p,
                villain: villain.and_then(pos_of),
                caller: caller.and_then(pos_of),
                stack_bb,
                open_bb,
                kind: letter,
                size_bb,
            };
            if hero_n == 1 {
                let d = if raises.is_empty() {
                    if limpers.is_empty() {
                        Ok(mk("rfi", None, None, None))
                    } else if p == "BB" && limpers == [sb] {
                        Ok(mk("bvb_limp", Some(sb), None, None))
                    } else {
                        Ok(mk("iso", Some(limpers[0]), None, None))
                    }
                } else if raises.len() == 1 {
                    let (opener, open_bb, shove) = raises[0];
                    if !limpers.is_empty() {
                        Err("limp_raise")
                    } else if shove {
                        // The charts answer a raise: against an open shove the only options are
                        // call and fold, and a "3-bet" or "push" hand that calls would count as off.
                        Err("open_shove")
                    } else if !callers_of_open.is_empty() {
                        Ok(mk("squeeze", Some(opener), Some(callers_of_open[0]), Some(open_bb)))
                    } else if p == "BB" && opener == sb {
                        Ok(mk("bvb_raise", Some(opener), None, Some(open_bb)))
                    } else if p == "BB" {
                        Ok(mk("bb_def", Some(opener), None, Some(open_bb)))
                    } else {
                        Ok(mk("vs_open", Some(opener), None, Some(open_bb)))
                    }
                } else {
                    Err("cold_3bet")
                };
                hero_opened = matches!(&d, Ok(x) if x.scenario == "rfi") && letter == 'R';
                out.push(d);
            } else if hero_n == 2
                && hero_opened
                && raises.len() == 2
                && raises[0].0 == seat_idx
                && callers_of_open.is_empty()
                && calls_since_raise == 0
            {
                // Likewise a 3-bet shove leaves only call and fold.
                out.push(if raises[1].2 {
                    Err("3bet_shove")
                } else {
                    Ok(mk("vs_3bet", Some(raises[1].0), None, Some(raises[0].1)))
                });
            }
        }
        match letter {
            'F' => folded.push(e.actor_seat),
            'C' => {
                if raises.is_empty() {
                    limpers.push(e.actor_seat);
                } else if raises.len() == 1 {
                    callers_of_open.push(e.actor_seat);
                }
                calls_since_raise += 1;
            }
            'R' | 'A' => {
                raises.push((e.actor_seat, e.total_street_bet as f64 / bbu, letter == 'A'));
                calls_since_raise = 0;
            }
            _ => {}
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------------------------
// Decision -> chart
// ---------------------------------------------------------------------------------------------

/// Charts of a template by scenario and folder.
pub struct ChartIndex<'a> {
    pub nodes: &'a [GtoNode],
    by_scenario: HashMap<&'a str, BTreeMap<&'a str, Vec<usize>>>,
}

impl<'a> ChartIndex<'a> {
    pub fn new(t: &'a GtoTemplate) -> Self {
        let mut by_scenario: HashMap<&str, BTreeMap<&str, Vec<usize>>> = HashMap::new();
        for (i, n) in t.nodes.iter().enumerate() {
            if let Some(s) = &n.chart {
                by_scenario
                    .entry(s.scenario.as_str())
                    .or_default()
                    .entry(s.section.as_str())
                    .or_default()
                    .push(i);
            }
        }
        Self { nodes: &t.nodes, by_scenario }
    }

    fn spot(&self, i: usize) -> &'a ChartSpot {
        self.nodes[i].chart.as_ref().expect("chart node")
    }

    /// The chart of one folder for the decision: the hero's seat, else the nearest earlier seat
    /// the folder has (not for the blinds); the opener's seat likewise (`vs_open`, `bb_def`: the
    /// nearest earlier, else the nearest later); the open size; the villain type preferred.
    fn pick_in_section(&self, idxs: &[usize], d: &ChartDecision, villain_type: &str) -> Vec<usize> {
        let hi = pos_idx(d.hero);
        let mut hero_seq: Vec<&str> = vec![d.hero];
        if !is_blind(d.hero) && hi < 8 {
            hero_seq.extend(POS8[..hi].iter().rev());
        }
        for h in hero_seq {
            let cs: Vec<usize> = idxs.iter().copied().filter(|&i| self.spot(i).heroes.iter().any(|x| x == h)).collect();
            if cs.is_empty() {
                continue;
            }
            let cs = self.fit_villain(cs, d);
            let cs: Vec<usize> = cs
                .into_iter()
                .filter(|&i| {
                    let s = self.spot(i);
                    match d.open_bb {
                        Some(o) => s.open_min.is_none_or(|m| o >= m - 1e-9) && s.open_max.is_none_or(|m| o < m - 1e-9),
                        None => s.open_min.is_none(),
                    }
                })
                .collect();
            if cs.is_empty() {
                continue;
            }
            // A folder can hold several stacks (`BvB / SB Unopened`): all of them, of the preferred
            // villain type (requested, else any type, else the other one).
            let tier = |want: Option<&str>| -> Vec<usize> {
                cs.iter().copied().filter(|&i| self.spot(i).opp.as_deref() == want).collect()
            };
            let t = tier(Some(villain_type));
            if !t.is_empty() {
                return t;
            }
            let t = tier(None);
            return if t.is_empty() { cs } else { t };
        }
        Vec::new()
    }

    fn fit_villain(&self, cs: Vec<usize>, d: &ChartDecision) -> Vec<usize> {
        let fits = |i: usize, v: Option<&str>| {
            let s = self.spot(i);
            s.villains.is_empty() || v.is_some_and(|v| s.villains.iter().any(|x| x == v))
        };
        let caller_fits = |i: usize| {
            let s = self.spot(i);
            s.callers.is_empty() || d.caller.is_some_and(|c| s.callers.iter().any(|x| x == c))
        };
        let exact: Vec<usize> = cs.iter().copied().filter(|&i| fits(i, d.villain) && caller_fits(i)).collect();
        if !exact.is_empty() || !matches!(d.scenario, "vs_open" | "bb_def") {
            return exact;
        }
        // The nearest earlier opener the folder has, else the nearest later one.
        let Some(v) = d.villain else { return exact };
        let vi = pos_idx(v);
        let have: BTreeSet<usize> = cs.iter().flat_map(|&i| self.spot(i).villains.iter().map(|x| pos_idx(x))).collect();
        let alt = have.iter().rev().find(|&&x| x < vi).or_else(|| have.iter().find(|&&x| x > vi && x < 8));
        match alt {
            Some(&a) => cs.into_iter().filter(|&i| fits(i, Some(POS8[a]))).collect(),
            None => exact,
        }
    }

    /// The chart for a decision, or why there is none.
    pub fn pick(&self, d: &ChartDecision, params: &ChartParams) -> Result<usize, &'static str> {
        if d.stack_bb < MIN_STACK_BB {
            return Err("stack_lt_7");
        }
        let Some(sections) = self.by_scenario.get(d.scenario) else { return Err("no_chart") };
        let picks: Vec<usize> = sections
            .values()
            .flat_map(|idxs| self.pick_in_section(idxs, d, &params.villain))
            .collect();
        if picks.is_empty() {
            return Err("no_chart");
        }
        let s = d.stack_bb;
        let mut c: Vec<usize> = picks
            .into_iter()
            .filter(|&i| {
                let sp = self.spot(i);
                sp.stack_lo <= s + 1e-9 && sp.stack_hi.is_none_or(|h| s < h - 1e-9)
            })
            .collect();
        if c.is_empty() {
            return Err("no_chart_stack");
        }
        let resolve = |c: &mut Vec<usize>, get: &dyn Fn(&ChartSpot) -> Option<&str>, want: &str, fallback: &[&str]| {
            let have: BTreeSet<&str> = c.iter().filter_map(|&i| get(self.spot(i))).collect();
            if have.is_empty() {
                return;
            }
            let chosen = if have.contains(want) {
                want.to_string()
            } else {
                fallback
                    .iter()
                    .find(|f| have.contains(**f))
                    .map(|f| f.to_string())
                    .unwrap_or_else(|| have.iter().next().unwrap().to_string())
            };
            c.retain(|&i| get(self.spot(i)).is_none_or(|x| x == chosen));
        };
        resolve(&mut c, &|sp| sp.stage.as_deref(), &params.stage, &STAGE_FALLBACK);
        resolve(&mut c, &|sp| sp.opp.as_deref(), &params.villain, &["reg", "fish"]);
        // A narrower chart wins over a wider one (RFI 10-25 SB over BvB SB unopened 15-25).
        c.into_iter()
            .min_by(|&a, &b| {
                let w = |i: usize| {
                    let sp = self.spot(i);
                    sp.stack_hi.map_or(f64::INFINITY, |h| h - sp.stack_lo)
                };
                w(a).partial_cmp(&w(b))
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| self.spot(b).stack_point.cmp(&self.spot(a).stack_point))
                    .then_with(|| a.cmp(&b))
            })
            .ok_or("no_chart")
    }
}

/// Action of a node the hero's action type goes to: the node action of that type the chart plays
/// most with this hand (unnamed `?` actions when the type is not in the chart); `actions.len()`
/// (other) when the chart has no such action.
pub fn action_index(node: &GtoNode, kind: char, f: Option<&[f32]>) -> usize {
    let na = node.actions.len();
    let ks = kind.to_string();
    let best = |want: &dyn Fn(&str) -> bool| -> Option<usize> {
        let cands: Vec<usize> = (0..na).filter(|&i| want(&node.kinds[i])).collect();
        let first = *cands.first()?;
        Some(match f {
            Some(f) => cands
                .iter()
                .copied()
                .max_by(|&a, &b| f[a].partial_cmp(&f[b]).unwrap_or(std::cmp::Ordering::Equal).then(b.cmp(&a)))
                .unwrap_or(first),
            None => first,
        })
    };
    if let Some(i) = best(&|k| k == ks) {
        return i;
    }
    if kind != 'F' && kind != 'X' {
        if let Some(i) = best(&|k| k == "?") {
            return i;
        }
    }
    na
}

/// The hero's action type is by the chart for this hand: the chart plays it (or, for unnamed
/// actions, the hero entered the pot and the chart enters) at a frequency above zero.
pub fn on_chart(node: &GtoNode, kind: char, f: &[f32]) -> bool {
    let ks = kind.to_string();
    let sum = |want: &dyn Fn(&str) -> bool| -> f32 {
        node.kinds.iter().zip(f).filter(|(k, _)| want(k)).map(|(_, x)| *x).sum()
    };
    if sum(&|k| k == ks) > EPS {
        return true;
    }
    kind != 'F' && kind != 'X' && sum(&|k| k == "?") > EPS
}

// ---------------------------------------------------------------------------------------------
// Aggregation and report
// ---------------------------------------------------------------------------------------------

#[derive(Default, Clone)]
struct CHandAgg {
    cnt: Vec<u32>,
    off: u32,
    ev_bb: f64,
}

#[derive(Default, Clone)]
struct CNodeAgg {
    cnt: Vec<u64>,
    size_sum: f64,
    size_n: u64,
    known: u64,
    off: u64,
    hands: HashMap<String, CHandAgg>,
}

#[derive(Default)]
pub struct ChartAgg {
    hands_scanned: u64,
    hands_matched: u64,
    decisions: u64,
    off_template: u64,
    skipped: BTreeMap<String, u64>,
    off_reasons: BTreeMap<String, u64>,
    /// Hands by format class (`mtt`, `bounty`, `other`), before the format switch.
    formats_n: BTreeMap<String, u64>,
    /// By chart and, when the hero's seat has no chart of its own and an earlier seat's chart
    /// was taken (LJ by the MP chart), by that seat: such decisions get a row of their own.
    nodes: HashMap<(usize, Option<&'static str>), CNodeAgg>,
}

pub fn add_chart_hand(
    agg: &mut ChartAgg,
    idx: &ChartIndex<'_>,
    params: &ChartParams,
    hand: &HandRec,
    rec: &PlayerHandRec,
    events: &[EventV2Rec],
) {
    agg.hands_scanned += 1;
    // GameType::Nlh = 0: the charts are NL hold'em.
    if hand.game_type != 0 {
        *agg.skipped.entry("not_nlh".into()).or_default() += 1;
        return;
    }
    let Some(class) = format_class(hand.format) else {
        *agg.skipped.entry("format".into()).or_default() += 1;
        return;
    };
    *agg.formats_n.entry(class.to_string()).or_default() += 1;
    if params.formats != DEFAULT_FORMATS && params.formats != class {
        *agg.skipped.entry("format_switch".into()).or_default() += 1;
        return;
    }
    let ds = match mtt_decisions(hand, rec.seat_idx, events) {
        Ok(d) => d,
        Err(why) => {
            *agg.skipped.entry(why.to_string()).or_default() += 1;
            return;
        }
    };
    let label = hole_label(rec);
    let mut matched = false;
    for d in ds {
        agg.decisions += 1;
        let pick = d.and_then(|d| idx.pick(&d, params).map(|ni| (d, ni)));
        let (d, ni) = match pick {
            Ok(x) => x,
            Err(why) => {
                agg.off_template += 1;
                *agg.off_reasons.entry(why.to_string()).or_default() += 1;
                continue;
            }
        };
        matched = true;
        let node = &idx.nodes[ni];
        let na = node.actions.len();
        let f = label.as_ref().and_then(|l| node.hands.get(l)).map(|g| g.f.as_slice());
        let ai = action_index(node, d.kind, f);
        let own_seat = node.chart.as_ref().is_some_and(|s| s.heroes.iter().any(|h| h == d.hero));
        let a = agg
            .nodes
            .entry((ni, (!own_seat).then_some(d.hero)))
            .or_insert_with(|| CNodeAgg { cnt: vec![0; na + 1], ..Default::default() });
        a.cnt[ai] += 1;
        if let Some(s) = d.size_bb {
            a.size_sum += s;
            a.size_n += 1;
        }
        if let (Some(l), Some(f)) = (&label, f) {
            a.known += 1;
            let off = !on_chart(node, d.kind, f);
            if off {
                a.off += 1;
            }
            let h = a
                .hands
                .entry(l.clone())
                .or_insert_with(|| CHandAgg { cnt: vec![0; na + 1], ..Default::default() });
            h.cnt[ai] += 1;
            h.off += off as u32;
            h.ev_bb += rec.ev_net_units as f64 / hand.bb_units.max(1) as f64;
        }
    }
    if matched {
        agg.hands_matched += 1;
    }
}

fn group_of(spot: &ChartSpot) -> &'static str {
    CHART_GROUPS.iter().copied().find(|g| *g == spot.group).unwrap_or("rfi")
}

/// Shares of the "aggressive" (raise / all-in, else entering) and the passive rest actions.
fn aggr_fold(kinds: &[String], mix: &[f64]) -> (f64, f64) {
    let rest = kinds.first().map(String::as_str).unwrap_or("F");
    let has_aggr = kinds.iter().any(|k| k == "R" || k == "A");
    let mut aggr = 0.0;
    let mut fold = 0.0;
    for (k, m) in kinds.iter().zip(mix) {
        if k == rest {
            fold += m;
        } else if !has_aggr || k == "R" || k == "A" {
            aggr += m;
        }
    }
    (aggr, fold)
}

pub fn build_chart_report(
    t: &GtoTemplate,
    agg: ChartAgg,
    subject_label: String,
    t0: Instant,
    params: &ChartParams,
) -> GtoReport {
    let mut nodes = Vec::new();
    let mut leaks: Vec<(u32, f64, LeakRow)> = Vec::new();
    // (n, Σ n·player_aggr, Σ n·chart_aggr, Σ n·player_fold, Σ n·chart_fold, judged, off)
    let mut groups: BTreeMap<&'static str, (u64, f64, f64, f64, f64, u64, u64)> = BTreeMap::new();
    let (mut judged_total, mut off_total) = (0u64, 0u64);
    for ((ni, seat), a) in agg.nodes {
        let node = &t.nodes[ni];
        let Some(spot) = &node.chart else { continue };
        // A seat played by another seat's chart: its own row, `chart key@seat`.
        let row_key = match seat {
            Some(s) => format!("{}@{s}", node.key),
            None => node.key.clone(),
        };
        let hero = seat.map(str::to_string).unwrap_or_else(|| node.hero.clone());
        let n: u64 = a.cnt.iter().sum();
        if n == 0 {
            continue;
        }
        let na = node.actions.len();
        let pm: Vec<f64> = a.cnt.iter().map(|c| 100.0 * *c as f64 / n as f64).collect();
        let (p_aggr, p_fold) = aggr_fold(&node.kinds, &pm[..na]);
        let (g_aggr, g_fold) = aggr_fold(&node.kinds, &node.mix);
        let st = style(n, p_aggr, g_aggr, p_fold, g_fold);
        let group = group_of(spot);
        let g = groups.entry(group).or_default();
        let nf = n as f64;
        g.0 += n;
        g.1 += nf * p_aggr;
        g.2 += nf * g_aggr;
        g.3 += nf * p_fold;
        g.4 += nf * g_fold;
        g.5 += a.known;
        g.6 += a.off;
        judged_total += a.known;
        off_total += a.off;
        let spot_txt = format!("{hero} / {}", node.name);
        let mut hands = BTreeMap::new();
        for (h, ha) in a.hands {
            if ha.off > 0 {
                let f = node.hands.get(&h).map(|g| g.f.as_slice());
                // The action played most among those not by the chart.
                let off_idx = (0..=na)
                    .filter(|&i| {
                        ha.cnt[i] > 0
                            && match (i < na, f) {
                                (true, Some(f)) => {
                                    let k = node.kinds[i].chars().next().unwrap_or('F');
                                    let k = if k == '?' { 'R' } else { k };
                                    !on_chart(node, k, f)
                                }
                                _ => true,
                            }
                    })
                    .max_by_key(|&i| ha.cnt[i]);
                let played_i = off_idx.unwrap_or(na);
                let total: u32 = ha.cnt.iter().sum();
                leaks.push((
                    ha.off,
                    ha.off as f64 / total.max(1) as f64,
                    LeakRow {
                        key: row_key.clone(),
                        spot: spot_txt.clone(),
                        hand: h.clone(),
                        n: total,
                        played: node.actions.get(played_i).cloned().unwrap_or_else(|| "Другое".into()),
                        gto_freq: f.and_then(|f| f.get(played_i)).map(|x| *x as f64 * 100.0).unwrap_or(0.0),
                        ev_loss: 0.0,
                        off_chart: Some(ha.off),
                        chart_key: Some(node.key.clone()),
                    },
                ));
            }
            hands.insert(h, HandRow { cnt: ha.cnt, ev_loss: 0.0, ev_bb: ha.ev_bb, off_chart: Some(ha.off) });
        }
        nodes.push(NodeReport {
            key: row_key,
            path: node.path.clone(),
            name: node.name.clone(),
            hero,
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
            ev_loss: 0.0,
            hands,
            spot: Some(spot.clone()),
            judged: Some(a.known),
            off_chart: Some(a.off),
            off_chart_pct: Some(if a.known > 0 { 100.0 * a.off as f64 / a.known as f64 } else { 0.0 }),
            chart_key: Some(node.key.clone()),
            chart_hero: seat.map(|_| node.hero.clone()),
        });
    }
    nodes.sort_by(|a, b| {
        b.off_chart
            .cmp(&a.off_chart)
            .then_with(|| b.n.cmp(&a.n))
            .then_with(|| a.key.cmp(&b.key))
    });
    leaks.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal))
            .then_with(|| b.2.n.cmp(&a.2.n))
    });
    let leaks: Vec<LeakRow> = leaks.into_iter().take(40).map(|x| x.2).collect();
    let groups = CHART_GROUPS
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
                judged: Some(v.5),
                off_chart: Some(v.6),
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
        ev_loss_total: 0.0,
        nodes,
        groups,
        leaks,
        eval_ms: t0.elapsed().as_secs_f64() * 1000.0,
        template_kind: KIND_CHART.to_string(),
        judged_total: Some(judged_total),
        off_chart_total: Some(off_total),
        off_reasons: Some(agg.off_reasons),
        stage: Some(params.stage.clone()),
        villain: Some(params.villain.clone()),
        formats: Some(params.formats.clone()),
        formats_n: Some(agg.formats_n),
    }
}

/// Scans the subject's hands (one player or an alias) through the filter and a chart template.
pub fn scan_subject_chart(
    state: &AppState,
    db: &Database,
    t: &GtoTemplate,
    spec: &SubjectSpec,
    filter: Option<&FilterSpec>,
    params: &ChartParams,
    cancel: &AtomicBool,
) -> ApiResult<GtoReport> {
    if t.kind != KIND_CHART {
        return Err(ApiError::bad_request("шаблон не чарт-шаблон"));
    }
    let t0 = Instant::now();
    let idx = ChartIndex::new(t);
    let mut agg = ChartAgg::default();
    let label = for_each_subject_hand(state, db, spec, filter, cancel, |hand, rec, events| {
        add_chart_hand(&mut agg, &idx, params, hand, rec, events)
    })?;
    Ok(build_chart_report(t, agg, label, t0, params))
}


#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // ---- synthetic packs ----------------------------------------------------------------------

    /// Colours `(id, hint, [(hex, freq)])`.
    type Colors<'a> = Vec<(i64, &'a str, Vec<(&'a str, f64)>)>;
    /// A chart: folder path below the root, name, colours, painted cells `(positionId, colorId)`.
    type Chart<'a> = (&'a [&'a str], &'a str, Colors<'a>, Vec<(u64, i64)>);

    fn ents(charts: &[Chart<'_>]) -> HashMap<String, serde_json::Value> {
        let mut out = HashMap::new();
        out.insert("f_root".to_string(), json!({"uuid": "f_root", "name": "Test Pack", "parents": []}));
        let mut folder_ids: HashMap<Vec<String>, String> = HashMap::new();
        for (ci, (folders, name, colors, cells)) in charts.iter().enumerate() {
            let mut chain = vec!["f_root".to_string()];
            for depth in 0..folders.len() {
                let key: Vec<String> = folders[..=depth].iter().map(|s| s.to_string()).collect();
                let id = folder_ids.entry(key).or_insert_with(|| format!("f_{ci}_{depth}")).clone();
                let mut p = chain.clone();
                p.reverse();
                out.insert(id.clone(), json!({"uuid": id, "name": folders[depth], "parents": p}));
                chain.push(id);
            }
            chain.reverse();
            let ce: Vec<serde_json::Value> = colors
                .iter()
                .map(|(id, hint, cs)| {
                    json!({"id": id, "hint": hint, "limit": 100,
                        "colors": cs.iter().map(|(c, f)| json!({"color": c, "frequency": f})).collect::<Vec<_>>()})
                })
                .collect();
            let cl: Vec<serde_json::Value> = (0..169u64)
                .map(|pid| match cells.iter().find(|c| c.0 == pid) {
                    Some((_, cid)) => json!({"positionId": pid, "checked": true, "colorId": cid, "limit": 100}),
                    None => json!({"positionId": pid, "checked": false, "limit": 100}),
                })
                .collect();
            let uuid = format!("r_{ci:03}");
            out.insert(uuid.clone(), json!({"uuid": uuid, "name": name, "parents": chain, "cells": cl, "colorsEntity": ce}));
        }
        out
    }

    fn rk(c: char) -> u64 {
        "23456789TJQKA".find(c).unwrap() as u64
    }

    /// positionId of a hand class: `row * 13 + col`, ranks 2..A; suited below the diagonal
    /// (col < row), offsuit above.
    fn cell(h: &str) -> u64 {
        let c: Vec<char> = h.chars().collect();
        let (a, b) = (rk(c[0]), rk(c[1]));
        match c.get(2) {
            None => a * 13 + a,
            Some('s') => a.max(b) * 13 + a.min(b),
            _ => a.min(b) * 13 + a.max(b),
        }
    }

    fn std_colors() -> Colors<'static> {
        vec![
            (1, "Raise", vec![("#AA0000", 100.0)]),
            (2, "call", vec![("#00aa00", 100.0)]),
            (3, "action 3", vec![("#aa0000", 50.0), ("#00AA00", 50.0)]),
            (4, "description 4", vec![("#aa0000", 50.0)]),
            (5, "Push", vec![("#ff0000", 100.0)]),
        ]
    }

    fn node<'a>(t: &'a GtoTemplate, path_end: &str) -> &'a GtoNode {
        t.nodes
            .iter()
            .find(|n| n.key.ends_with(path_end))
            .unwrap_or_else(|| panic!("no node {path_end}: {:?}", t.nodes.iter().map(|n| &n.key).collect::<Vec<_>>()))
    }

    #[test]
    fn cells_colours_and_unnamed_actions() {
        let e = ents(&[
            (
                &["RFI NEW", "40+"],
                "EP",
                std_colors(),
                vec![(cell("AA"), 1), (cell("AKs"), 3), (cell("AKo"), 4), (cell("A2s"), 2), (cell("KK"), 5)],
            ),
            (
                &["def BB NEW", "40bb+", "Deff BB vs 2.4bb+"],
                "vs CO",
                vec![(1, "action 1", vec![("#79a65a", 100.0)]), (2, "action 2", vec![("#e55656", 100.0)])],
                vec![(cell("AA"), 2), (cell("72o"), 1)],
            ),
            (&["Something else"], "EP", std_colors(), vec![(cell("AA"), 1)]),
        ]);
        // The layout check of the pack: in "A2s..AKs" row A is painted, column A offsuit.
        assert_eq!(cell("AKs"), 12 * 13 + 11);
        assert_eq!(cell("AKo"), 11 * 13 + 12);
        let t = parse_chart_pack(&e, b"pack-bytes", "x.fbrange2").expect("parse");
        assert_eq!(t.kind, KIND_CHART);
        assert_eq!(t.name, "Test Pack");
        assert_eq!(t.nodes.len(), 2);
        assert_eq!(t.unrecognized.len(), 1, "{:?}", t.unrecognized);
        assert!(t.unrecognized[0].starts_with("Something else / EP — "), "{:?}", t.unrecognized);

        let ep = node(&t, "RFI NEW / 40+ / EP");
        // Only colours used by cells, in the pack's order; hex case does not matter.
        assert_eq!(ep.actions, vec!["Fold", "Raise", "call", "Push"]);
        assert_eq!(ep.kinds, vec!["F", "R", "C", "A"]);
        let f = |h: &str| ep.hands[h].f.clone();
        assert_eq!(f("AA"), vec![0.0, 1.0, 0.0, 0.0]);
        // Mixture: each colour refers to the base action of the same colour.
        assert_eq!(f("AKs"), vec![0.0, 0.5, 0.5, 0.0]);
        // Frequencies below 100: the rest is a fold.
        assert_eq!(f("AKo"), vec![0.5, 0.5, 0.0, 0.0]);
        assert_eq!(f("A2s"), vec![0.0, 0.0, 1.0, 0.0]);
        assert_eq!(f("A2o"), vec![1.0, 0.0, 0.0, 0.0]);
        assert_eq!(f("KK"), vec![0.0, 0.0, 0.0, 1.0]);
        assert_eq!(f("72o"), vec![1.0, 0.0, 0.0, 0.0]);
        assert_eq!(ep.hands.len(), 169);
        // Range-wide mix over 1326 combos: raise = AA 6 + AKs 4·0.5 + AKo 12·0.5.
        assert!((ep.mix[1] - 100.0 * (6.0 + 2.0 + 6.0) / 1326.0).abs() < 1e-6, "{:?}", ep.mix);
        let sp = ep.chart.as_ref().unwrap();
        assert_eq!((sp.scenario.as_str(), sp.heroes.clone()), ("rfi", vec!["EP".to_string()]));
        assert_eq!((sp.stack_from, sp.stack_to, sp.stack_point), (40.0, None, false));

        // Unnamed colours: kind `?`, the pack's label kept.
        let d = node(&t, "Deff BB vs 2.4bb+ / vs CO");
        assert_eq!(d.kinds, vec!["F", "?", "?"]);
        assert_eq!(d.actions, vec!["Fold", "action 1", "action 2"]);
        assert_eq!(d.hands["AA"].f, vec![0.0, 0.0, 1.0]);
        assert_eq!(d.hands["72o"].f, vec![0.0, 1.0, 0.0]);
        let ds = d.chart.as_ref().unwrap();
        assert_eq!(ds.open_min, Some(2.4));
        assert_eq!(ds.villains, vec!["CO"]);
        assert_eq!(ds.colors, vec!["", "#79a65a", "#e55656"]);
    }

    /// A `.fbrange2` byte stream: banner, gzip of a tar of `entities/*.json`.
    fn pack_bytes(ents: &HashMap<String, serde_json::Value>) -> Vec<u8> {
        use std::io::Write;
        let mut tar = Vec::new();
        for (u, v) in ents {
            let body = serde_json::to_vec(v).unwrap();
            let mut h = [0u8; 512];
            let name = format!("entities/{u}.json");
            h[..name.len()].copy_from_slice(name.as_bytes());
            h[124..135].copy_from_slice(format!("{:011o}", body.len()).as_bytes());
            h[156] = b'0';
            tar.extend_from_slice(&h);
            tar.extend_from_slice(&body);
            tar.resize(tar.len().div_ceil(512) * 512, 0);
        }
        tar.extend_from_slice(&[0u8; 1024]);
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        gz.write_all(&tar).unwrap();
        let mut out = b"FBRANGE2 banner\n".to_vec();
        out.extend(gz.finish().unwrap());
        out
    }

    #[test]
    fn fbrange_without_solver_data_is_a_chart_pack() {
        let e = ents(&[(&["Isolate NEW", "30bb+"], "BTN", std_colors(), vec![(cell("AA"), 1)])]);
        let t = crate::gto_preflop::parse_fbrange(&pack_bytes(&e), "c.fbrange2").expect("parse");
        assert_eq!(t.kind, KIND_CHART);
        assert_eq!(t.nodes.len(), 1);
        assert_eq!(t.nodes[0].hero, "BU");
        // Save / load round trip keeps the chart spot.
        let back: GtoTemplate = serde_json::from_str(&serde_json::to_string(&t).unwrap()).unwrap();
        assert_eq!(back.kind, KIND_CHART);
        assert_eq!(back.nodes[0].chart, t.nodes[0].chart);
    }

    #[test]
    fn old_gto_template_and_index_without_kind() {
        let raw = r#"{"id":"abc","name":"GTO","source_file":"a.fbrange2","imported_at":1,
            "nodes":[{"key":"BU|0:F/1:F/2:F","path":"BU","name":"open","hero":"BU","line":"0:F/1:F/2:F",
            "actions":["Fold","Raise 2.5"],"kinds":["F","R"],"sizes":[null,2.5],"mix":[60,40],"reach":1326,
            "hands":{"AA":{"w":1,"f":[0,1],"ev":[0,3]}}}]}"#;
        let t: GtoTemplate = serde_json::from_str(raw).unwrap();
        assert_eq!(t.kind, KIND_GTO);
        assert!(t.nodes[0].chart.is_none());
        // GTO nodes are serialised without chart fields.
        let js = serde_json::to_string(&t).unwrap();
        assert!(!js.contains("chart") && !js.contains("unrecognized") && !js.contains("stages"), "{js}");

        let idx_raw = r#"{"active":"g1","templates":[
            {"id":"g1","name":"a","source_file":"a","imported_at":1,"nodes":3},
            {"id":"g2","name":"b","source_file":"b","imported_at":2,"nodes":4}]}"#;
        let mut idx: crate::gto_preflop::TemplateIndex = serde_json::from_str(idx_raw).unwrap();
        assert!(idx.templates.iter().all(|m| m.kind == KIND_GTO));
        assert_eq!(idx.hud_id().as_deref(), Some("g1"));
        idx.templates.push(crate::gto_preflop::TemplateMeta {
            id: "c1".into(),
            name: "charts".into(),
            source_file: "c".into(),
            imported_at: 3,
            nodes: 285,
            kind: KIND_CHART.into(),
        });
        // A chart template in the report leaves the HUD on its GTO template.
        idx.activate("c1");
        assert_eq!(idx.report_id().as_deref(), Some("c1"));
        assert_eq!(idx.hud_id().as_deref(), Some("g1"));
        idx.activate("g2");
        assert_eq!(idx.hud_id().as_deref(), Some("g2"));
        idx.activate("c1");
        assert_eq!(idx.hud_id().as_deref(), Some("g2"));
        idx.remove("g2");
        assert_eq!(idx.hud_id().as_deref(), Some("g1"));
        idx.remove("g1");
        assert_eq!(idx.hud_id(), None);
        assert_eq!(idx.report_id().as_deref(), Some("c1"));
    }

    #[test]
    fn label_kinds() {
        let cases = [
            ("call", "C"),
            ("Call <=3x", "C"),
            ("call<= 3x", "C"),
            ("call-fold", "C"),
            ("call весом", "C"),
            ("низкая плюсовость (колл 3х)", "C"),
            ("C only small size, passive opp", "C"),
            ("C/3b", "C"),
            ("call/ 4bet NAI", "C"),
            ("overlimp", "C"),
            ("LP-C", "C"),
            ("LP-3bet", "C"),
            ("LP/R", "C"),
            ("Limp-Fold", "C"),
            ("Limp-Push", "C"),
            ("L-3bet or R", "C"),
            ("Raise", "R"),
            ("OR", "R"),
            ("Or/ F vs over active", "R"),
            ("R-4BET", "R"),
            ("exploit R-F", "R"),
            ("ISO", "R"),
            ("ISO 5-6x", "R"),
            ("3x", "R"),
            ("3-3,5x", "R"),
            ("3 bet-fold", "R"),
            ("3bet 4.5-5x + FOLD", "R"),
            ("SQZ", "R"),
            ("4bet bluff (vs BB only)", "R"),
            ("Push", "A"),
            ("push", "A"),
            ("ALL IN", "A"),
            ("all-in", "A"),
            ("all - in", "A"),
            ("X", "X"),
            ("action 12", "?"),
            ("description 4", "?"),
            ("описание1", "?"),
        ];
        for (l, k) in cases {
            assert_eq!(chart_kind_of_label(l), k, "{l}");
        }
    }

    fn rec(folders: &[&str], name: &str) -> Result<ChartSpot, String> {
        let f: Vec<String> = folders.iter().map(|s| s.to_string()).collect();
        recognize(&f, name)
    }

    #[test]
    fn spots_from_paths() {
        let s = rec(&["RFI NEW", "RFI 10-25 bb NEW", "Late stady", "20 bb "], "CO vs Reg").unwrap();
        assert_eq!(s.scenario, "rfi");
        assert_eq!(s.heroes, vec!["CO"]);
        assert_eq!((s.stage.as_deref(), s.opp.as_deref()), (Some("late"), Some("reg")));
        assert_eq!((s.stack_from, s.stack_to, s.stack_point), (20.0, Some(20.0), true));
        let s = rec(&["RFI NEW", "RFI 10-25 bb NEW", "Early stady", "10 bb"], "BU").unwrap();
        assert_eq!((s.heroes[0].as_str(), s.opp.as_deref(), s.stage.as_deref()), ("BU", None, Some("early")));

        let s = rec(&["def BB NEW", "40bb+", "Deff BB vs 2.4bb+"], "vs BTN").unwrap();
        assert_eq!((s.scenario.as_str(), s.villains.clone(), s.open_min), ("bb_def", vec!["BU".to_string()], Some(2.4)));
        assert_eq!((s.stack_from, s.stack_to), (40.0, None));
        let s = rec(&["def BB NEW", "40bb+"], "vsEP").unwrap();
        assert_eq!((s.villains[0].as_str(), s.open_min), ("EP", None));
        let s = rec(&["def BB NEW", "10-25 bb", "Prebubble", "12 bb "], "HJ").unwrap();
        assert_eq!((s.villains[0].as_str(), s.stage.as_deref(), s.stack_from), ("HJ", Some("prebubble"), 12.0));

        let s = rec(&["BVB NEW", "SB Unopened"], "25-40").unwrap();
        assert_eq!((s.scenario.as_str(), s.group.as_str(), s.heroes[0].as_str()), ("rfi", "bvb", "SB"));
        assert_eq!((s.stack_from, s.stack_to), (25.0, Some(40.0)));
        let s = rec(&["BVB NEW", "BB vs L"], "15-25bb").unwrap();
        assert_eq!((s.scenario.as_str(), s.heroes[0].as_str()), ("bvb_limp", "BB"));
        let s = rec(&["BVB NEW", "BB vs R"], "40bb+").unwrap();
        assert_eq!((s.scenario.as_str(), s.stack_to), ("bvb_raise", None));

        let s = rec(&["Isolate NEW", "30bb+"], "BTN").unwrap();
        assert_eq!((s.scenario.as_str(), s.heroes[0].as_str(), s.stack_from), ("iso", "BU", 30.0));

        let s = rec(&["vs OR + CC NEW", "30-50bb", "CO-SB"], "vs E+L").unwrap();
        assert_eq!(s.scenario, "squeeze");
        assert_eq!(s.heroes, vec!["CO", "BU", "SB"]);
        assert_eq!(s.villains, vec!["EP", "MP", "LJ"]);
        assert_eq!(s.callers, vec!["HJ", "CO", "BU", "SB"]);
        assert_eq!((s.stack_from, s.stack_to), (30.0, Some(50.0)));

        let s = rec(&["vs 3bet BAZA", "vs 3bet baza 2026"], "EP-HJ IP").unwrap();
        assert_eq!(s.scenario, "vs_3bet");
        assert_eq!(s.heroes, vec!["EP", "MP", "LJ", "HJ"]);
        assert_eq!(s.villains, vec!["SB", "BB"]);
        assert_eq!((s.stack_from, s.stack_to), (VS_3BET_MIN_STACK_BB, None));
        assert_eq!(rec(&["vs 3bet BAZA", "x"], "HJ OOP").unwrap().villains, vec!["CO", "BU"]);
        assert_eq!(rec(&["vs 3bet BAZA", "x"], "CO vs BTN").unwrap().villains, vec!["BU"]);
        assert_eq!(rec(&["vs 3bet BAZA", "x"], "BTN").unwrap().villains, vec!["SB", "BB"]);

        let s = rec(&["vs OpenRaise 2025", "vs RFI 10-25 bb", "vs RFI 10-25 bb Fish", "Late stady", "25 bb"], "SB").unwrap();
        assert_eq!((s.scenario.as_str(), s.opp.as_deref(), s.stack_from, s.villains.len()), ("vs_open", Some("fish"), 25.0, 0));
        let s = rec(&["vs OpenRaise 2025", "vs RFI 10-25 bb", "vs RFI 10-25 bb Reg", "Early stady", "10 bb"], "MP vs EP").unwrap();
        assert_eq!((s.heroes[0].as_str(), s.villains[0].as_str(), s.opp.as_deref()), ("MP", "EP", Some("reg")));
        let s = rec(&["vs OpenRaise 2025", "40bb+"], "BTN vs CO-HJ").unwrap();
        assert_eq!((s.heroes[0].as_str(), s.villains.clone()), ("BU", vec!["HJ".to_string(), "CO".to_string()]));

        assert!(rec(&["Postflop"], "EP").is_err());
        assert!(rec(&["RFI NEW", "40+"], "Somebody").is_err());
        assert!(rec(&["RFI NEW", "misc"], "EP").unwrap_err().contains("стек"));
    }

    // ---- chart choice ---------------------------------------------------------------------------

    /// A template of charts at these paths (AA raised, the rest folded).
    fn tpl(paths: &[(&[&str], &str)]) -> GtoTemplate {
        let charts: Vec<Chart<'_>> = paths.iter().map(|(f, n)| (*f, *n, std_colors(), vec![(cell("AA"), 1)])).collect();
        let t = parse_chart_pack(&ents(&charts), b"t", "t").unwrap();
        assert!(t.unrecognized.is_empty(), "{:?}", t.unrecognized);
        t
    }

    fn rfi_pack() -> GtoTemplate {
        let mut v: Vec<(&[&str], &str)> = Vec::new();
        const ST: [&[&str]; 8] = [
            &["RFI NEW", "RFI 10-25 bb NEW", "Early stady", "10 bb"],
            &["RFI NEW", "RFI 10-25 bb NEW", "Early stady", "15 bb"],
            &["RFI NEW", "RFI 10-25 bb NEW", "Early stady", "20 bb"],
            &["RFI NEW", "RFI 10-25 bb NEW", "Early stady", "25 bb"],
            &["RFI NEW", "RFI 10-25 bb NEW", "Late stady", "10 bb"],
            &["RFI NEW", "RFI 10-25 bb NEW", "Late stady", "15 bb"],
            &["RFI NEW", "RFI 10-25 bb NEW", "Late stady", "20 bb"],
            &["RFI NEW", "RFI 10-25 bb NEW", "Late stady", "25 bb"],
        ];
        for f in ST {
            for n in ["EP", "MP", "LJ", "HJ", "CO", "CO vs Reg", "BU", "SB", "SB vs Reg"] {
                v.push((f, n));
            }
        }
        for n in ["EP", "MP", "HJ", "CO", "BTN"] {
            v.push((&["RFI NEW", "40+"], n));
        }
        for n in ["15-25bb", "25-40", "40bb+"] {
            v.push((&["BVB NEW", "SB Unopened"], n));
        }
        for n in ["MP", "BB"] {
            v.push((&["Isolate NEW", "30bb+"], n));
        }
        tpl(&v)
    }

    fn dec(scenario: &'static str, hero: &'static str, villain: Option<&'static str>, stack: f64) -> ChartDecision {
        ChartDecision { scenario, hero, villain, caller: None, stack_bb: stack, open_bb: None, kind: 'R', size_bb: None }
    }

    fn picked(t: &GtoTemplate, d: &ChartDecision, stage: &str, villain: &str) -> Result<String, &'static str> {
        let idx = ChartIndex::new(t);
        idx.pick(d, &ChartParams::new(Some(stage), Some(villain)))
            .map(|i| t.nodes[i].key.trim_start_matches("chart|").to_string())
    }

    #[test]
    fn stack_ranges() {
        let t = rfi_pack();
        let r = |k: &str| {
            let s = node(&t, k).chart.clone().unwrap();
            (s.stack_lo, s.stack_hi)
        };
        assert_eq!(r("Late stady / 10 bb / CO"), (MIN_STACK_BB, Some(12.5)));
        assert_eq!(r("Late stady / 20 bb / CO"), (17.5, Some(22.5)));
        // The highest point: halfway to `40+`.
        assert_eq!(r("Late stady / 25 bb / CO"), (22.5, Some(32.5)));
        assert_eq!(r("RFI NEW / 40+ / CO"), (32.5, None));
        // SB: the next chart above 25 is BvB `25-40`, adjacent.
        assert_eq!(r("Late stady / 25 bb / SB"), (22.5, Some(25.0)));
        assert_eq!(r("SB Unopened / 25-40"), (25.0, Some(40.0)));
        assert_eq!(r("SB Unopened / 40bb+"), (40.0, None));
        assert_eq!(r("Isolate NEW / 30bb+ / MP"), (30.0, None));
    }

    #[test]
    fn chart_choice_by_stack_stage_villain_and_position() {
        let t = rfi_pack();
        let p = |d: &ChartDecision, st: &str, v: &str| picked(&t, d, st, v);
        let r1025 = "RFI NEW / RFI 10-25 bb NEW";
        // Stack, stage, villain type.
        assert_eq!(p(&dec("rfi", "CO", None, 19.0), "late", "reg").unwrap(), format!("{r1025} / Late stady / 20 bb / CO vs Reg"));
        assert_eq!(p(&dec("rfi", "CO", None, 19.0), "late", "fish").unwrap(), format!("{r1025} / Late stady / 20 bb / CO"));
        assert_eq!(p(&dec("rfi", "CO", None, 19.0), "early", "reg").unwrap(), format!("{r1025} / Early stady / 20 bb / CO vs Reg"));
        // No prebubble RFI charts: Late.
        assert_eq!(p(&dec("rfi", "HJ", None, 30.0), "prebubble", "reg").unwrap(), format!("{r1025} / Late stady / 25 bb / HJ"));
        assert_eq!(p(&dec("rfi", "HJ", None, 33.0), "early", "reg").unwrap(), "RFI NEW / 40+ / HJ");
        // No LJ in `40+`: the nearest earlier seat.
        assert_eq!(p(&dec("rfi", "LJ", None, 60.0), "early", "reg").unwrap(), "RFI NEW / 40+ / MP");
        assert_eq!(p(&dec("rfi", "LJ", None, 12.0), "early", "reg").unwrap(), format!("{r1025} / Early stady / 10 bb / LJ"));
        assert_eq!(p(&dec("rfi", "BU", None, 50.0), "early", "reg").unwrap(), "RFI NEW / 40+ / BTN");
        // SB: the narrower RFI 10-25 chart over BvB 15-25; BvB above 25.
        assert_eq!(p(&dec("rfi", "SB", None, 21.0), "early", "fish").unwrap(), format!("{r1025} / Early stady / 20 bb / SB"));
        assert_eq!(p(&dec("rfi", "SB", None, 24.0), "early", "reg").unwrap(), format!("{r1025} / Early stady / 25 bb / SB vs Reg"));
        assert_eq!(p(&dec("rfi", "SB", None, 30.0), "early", "reg").unwrap(), "BVB NEW / SB Unopened / 25-40");
        assert_eq!(p(&dec("rfi", "SB", None, 80.0), "early", "reg").unwrap(), "BVB NEW / SB Unopened / 40bb+");
        // Limits.
        assert_eq!(p(&dec("rfi", "CO", None, 6.5), "early", "reg"), Err("stack_lt_7"));
        assert_eq!(p(&dec("rfi", "CO", None, 7.0), "early", "reg").unwrap(), format!("{r1025} / Early stady / 10 bb / CO vs Reg"));
        assert_eq!(p(&dec("iso", "MP", Some("EP"), 25.0), "early", "reg"), Err("no_chart_stack"));
        assert_eq!(p(&dec("iso", "LJ", Some("EP"), 35.0), "early", "reg").unwrap(), "Isolate NEW / 30bb+ / MP");
        assert_eq!(p(&dec("iso", "EP", None, 35.0), "early", "reg"), Err("no_chart"));
        assert_eq!(p(&dec("vs_open", "CO", Some("MP"), 35.0), "early", "reg"), Err("no_chart"));
    }

    #[test]
    fn chart_choice_vs_open_defence_squeeze_3bet() {
        let mut v: Vec<(&[&str], &str)> = Vec::new();
        const REG: &[&str] = &["vs OpenRaise 2025", "vs RFI 10-25 bb", "vs RFI 10-25 bb Reg", "Late stady", "15 bb"];
        const FISH: &[&str] = &["vs OpenRaise 2025", "vs RFI 10-25 bb", "vs RFI 10-25 bb Fish", "Late stady", "15 bb"];
        for n in ["MP vs EP", "HJ vs MP", "CO vs MP", "BU vs MP", "BU vs CO", "SB vs MP", "SB vs CO", "SB vs BU"] {
            v.push((REG, n));
        }
        for n in ["MP", "HJ", "CO", "BU", "SB"] {
            v.push((FISH, n));
        }
        for n in ["MP", "HJ", "CO", "BTN vs EP-MP", "BTN vs CO-HJ", "SB vs EP-MP", "SB vs HJ-CO", "SB vs BTN"] {
            v.push((&["vs OpenRaise 2025", "40bb+"], n));
        }
        for n in ["vsEP", "vsMP", "vsHJ", "vsCO", "vsBTN"] {
            v.push((&["def BB NEW", "40bb+"], n));
        }
        for n in ["vs EP", "vs MP", "vs HJ", "vs CO", "vs BTN"] {
            v.push((&["def BB NEW", "40bb+", "Deff BB vs 2.4bb+"], n));
        }
        const DL: &[&str] = &["def BB NEW", "10-25 bb", "Late stady", "10 bb"];
        const DP: &[&str] = &["def BB NEW", "10-25 bb", "Prebubble", "10 bb"];
        for st in [DL, DP] {
            for n in ["EP", "MP", "HJ", "CO", "BU"] {
                v.push((st, n));
            }
        }
        for n in ["vs E+E", "vs E+L"] {
            v.push((&["vs OR + CC NEW", "30-50bb", "CO-SB"], n));
        }
        for n in ["vs E+E", "vs E+L", "vs L+L"] {
            v.push((&["vs OR + CC NEW", "30-50bb", "BB"], n));
        }
        for n in ["EP OOP", "MP OOP", "HJ OOP", "CO vs BTN", "EP-HJ IP", "CO IP", "BTN"] {
            v.push((&["vs 3bet BAZA", "vs 3bet baza 2026"], n));
        }
        let t = tpl(&v);
        let p = |d: &ChartDecision, st: &str, vt: &str| picked(&t, d, st, vt);
        let (reg, fish) = (REG.join(" / "), FISH.join(" / "));
        let vs = |hero, villain, stack| dec("vs_open", hero, Some(villain), stack);
        // Reg: the opener mapped to the nearest seat the folder has.
        assert_eq!(p(&vs("MP", "EP", 15.0), "late", "reg").unwrap(), format!("{reg} / MP vs EP"));
        assert_eq!(p(&vs("CO", "EP", 15.0), "late", "reg").unwrap(), format!("{reg} / CO vs MP"));
        assert_eq!(p(&vs("BU", "HJ", 15.0), "late", "reg").unwrap(), format!("{reg} / BU vs MP"));
        assert_eq!(p(&vs("BU", "CO", 15.0), "late", "reg").unwrap(), format!("{reg} / BU vs CO"));
        assert_eq!(p(&vs("LJ", "EP", 15.0), "late", "reg").unwrap(), format!("{reg} / MP vs EP"));
        assert_eq!(p(&vs("CO", "HJ", 15.0), "early", "fish").unwrap(), format!("{fish} / CO"));
        assert_eq!(p(&vs("BU", "LJ", 50.0), "late", "reg").unwrap(), "vs OpenRaise 2025 / 40bb+ / BTN vs EP-MP");
        assert_eq!(p(&vs("BU", "HJ", 50.0), "late", "reg").unwrap(), "vs OpenRaise 2025 / 40bb+ / BTN vs CO-HJ");
        assert_eq!(p(&vs("SB", "BU", 50.0), "late", "reg").unwrap(), "vs OpenRaise 2025 / 40bb+ / SB vs BTN");
        // BB defence: open size, stage, opener seat.
        let bd = |villain, stack, open| ChartDecision { open_bb: Some(open), ..dec("bb_def", "BB", Some(villain), stack) };
        assert_eq!(p(&bd("CO", 50.0, 2.2), "late", "reg").unwrap(), "def BB NEW / 40bb+ / vsCO");
        assert_eq!(p(&bd("CO", 50.0, 2.5), "late", "reg").unwrap(), "def BB NEW / 40bb+ / Deff BB vs 2.4bb+ / vs CO");
        assert_eq!(p(&bd("LJ", 50.0, 2.0), "late", "reg").unwrap(), "def BB NEW / 40bb+ / vsMP");
        assert_eq!(p(&bd("LJ", 10.0, 2.0), "prebubble", "reg").unwrap(), "def BB NEW / 10-25 bb / Prebubble / 10 bb / MP");
        assert_eq!(p(&bd("CO", 10.0, 2.0), "early", "reg").unwrap(), "def BB NEW / 10-25 bb / Late stady / 10 bb / CO");
        // 10 bb is the only point here: it covers up to halfway to 40.
        assert_eq!(p(&bd("CO", 24.0, 2.0), "late", "reg").unwrap(), "def BB NEW / 10-25 bb / Late stady / 10 bb / CO");
        // Squeeze: opener and caller groups; no chart for the combination: none.
        let sq = |hero, opener, caller, stack| ChartDecision {
            caller: Some(caller),
            open_bb: Some(2.2),
            ..dec("squeeze", hero, Some(opener), stack)
        };
        assert_eq!(p(&sq("BU", "MP", "CO", 40.0), "early", "reg").unwrap(), "vs OR + CC NEW / 30-50bb / CO-SB / vs E+L");
        assert_eq!(p(&sq("BB", "HJ", "BU", 40.0), "early", "reg").unwrap(), "vs OR + CC NEW / 30-50bb / BB / vs L+L");
        assert_eq!(p(&sq("BU", "HJ", "CO", 40.0), "early", "reg"), Err("no_chart"));
        assert_eq!(p(&sq("HJ", "EP", "MP", 40.0), "early", "reg"), Err("no_chart"));
        assert_eq!(p(&sq("BU", "MP", "CO", 60.0), "early", "reg"), Err("no_chart_stack"));
        // Against a 3-bet.
        let v3 = |hero, villain, stack| dec("vs_3bet", hero, Some(villain), stack);
        let base = "vs 3bet BAZA / vs 3bet baza 2026";
        assert_eq!(p(&v3("LJ", "CO", 40.0), "early", "reg").unwrap(), format!("{base} / MP OOP"));
        assert_eq!(p(&v3("LJ", "BB", 40.0), "early", "reg").unwrap(), format!("{base} / EP-HJ IP"));
        assert_eq!(p(&v3("CO", "BU", 40.0), "early", "reg").unwrap(), format!("{base} / CO vs BTN"));
        assert_eq!(p(&v3("CO", "SB", 40.0), "early", "reg").unwrap(), format!("{base} / CO IP"));
        assert_eq!(p(&v3("BU", "BB", 40.0), "early", "reg").unwrap(), format!("{base} / BTN"));
        assert_eq!(p(&v3("SB", "BB", 40.0), "early", "reg"), Err("no_chart"));
        assert_eq!(p(&v3("CO", "BU", 20.0), "early", "reg"), Err("no_chart_stack"));
    }

    // ---- hands ----------------------------------------------------------------------------------

    const BB: i64 = 100;

    /// A hand of `n` players: seats 0..n-3 act first (the last of them is BU), then SB (seat n-2)
    /// and BB (seat n-1). Antes of 12 when `ante`. `acts`: (seat, action, street total).
    fn hand_of(n: u8, ante: bool, stacks: &[i64], acts: &[(u8, ActionKind, i64)]) -> (HandRec, Vec<EventV2Rec>) {
        let mut h: HandRec = unsafe { std::mem::zeroed() };
        h.bb_units = BB;
        h.sb_units = BB / 2;
        h.ante_units = if ante { 12 } else { 0 };
        h.n_players = n;
        let stack = |s: u8| stacks.get(s as usize).copied().unwrap_or(2000);
        let ev = |seat: u8, a: ActionKind, to: i64, before: i64| {
            let mut e: EventV2Rec = unsafe { std::mem::zeroed() };
            e.actor_seat = seat;
            e.action = a as u8;
            e.total_street_bet = to;
            e.own_stack_before = before;
            if matches!(a, ActionKind::Raise | ActionKind::Bet) || (a == ActionKind::AllIn && to > 0) {
                e.flags |= ev_flags::IS_AGGRESSIVE;
            }
            e
        };
        let mut out = Vec::new();
        if ante {
            for s in 0..n {
                out.push(ev(s, ActionKind::PostAnte, 0, stack(s)));
            }
        }
        let a = if ante { 12 } else { 0 };
        out.push(ev(n - 2, ActionKind::PostSb, BB / 2, stack(n - 2) - a));
        out.push(ev(n - 1, ActionKind::PostBb, BB, stack(n - 1) - a));
        for &(s, k, to) in acts {
            out.push(ev(s, k, to, stack(s)));
        }
        (h, out)
    }

    use ActionKind::{AllIn, Call, Check, Fold, Raise};
    type Acts = Vec<(u8, ActionKind, i64)>;

    fn decide(n: u8, hero: u8, stacks: &[i64], acts: &[(u8, ActionKind, i64)]) -> Vec<Result<ChartDecision, &'static str>> {
        let (h, e) = hand_of(n, true, stacks, acts);
        mtt_decisions(&h, hero, &e).expect("hand")
    }

    fn one(n: u8, hero: u8, stacks: &[i64], acts: &[(u8, ActionKind, i64)]) -> ChartDecision {
        let v = decide(n, hero, stacks, acts);
        assert_eq!(v.len(), 1, "{v:?}");
        v[0].clone().unwrap()
    }

    /// Folds of `seats`, then `rest`.
    fn folds_then(seats: std::ops::Range<u8>, rest: &[(u8, ActionKind, i64)]) -> Acts {
        let mut v: Acts = seats.map(|s| (s, Fold, 0)).collect();
        v.extend_from_slice(rest);
        v
    }

    #[test]
    fn hand_scenarios() {
        // 8 players: 0 EP, 1 MP, 2 LJ, 3 HJ, 4 CO, 5 BU, 6 SB, 7 BB.
        // 1. RFI.
        let d = one(8, 4, &[], &folds_then(0..4, &[(4, Raise, 220), (5, Fold, 0), (6, Fold, 0), (7, Fold, 0)]));
        assert_eq!((d.scenario, d.hero, d.kind, d.stack_bb, d.size_bb), ("rfi", "CO", 'R', 20.0, Some(2.2)));
        // 2. Isolation over a limp.
        let acts = folds_then(0..2, &[(2, Call, 100), (3, Fold, 0), (4, Raise, 500), (5, Fold, 0), (6, Fold, 0), (7, Fold, 0), (2, Fold, 0)]);
        let d = one(8, 4, &[], &acts);
        assert_eq!((d.scenario, d.hero, d.villain), ("iso", "CO", Some("LJ")));
        // 3. BB defence.
        let d = one(8, 7, &[], &folds_then(0..3, &[(3, Raise, 220), (4, Fold, 0), (5, Fold, 0), (6, Fold, 0), (7, Call, 220)]));
        assert_eq!((d.scenario, d.hero, d.villain, d.open_bb, d.kind), ("bb_def", "BB", Some("HJ"), Some(2.2), 'C'));
        // 4. Against an open, not BB; a 3-bet below half the stack is a raise.
        let stacks = [2000, 3000, 2000, 2000, 2000, 3000, 2000, 2000];
        let acts = folds_then(0..1, &[(1, Raise, 220), (2, Fold, 0), (3, Fold, 0), (4, Fold, 0), (5, Raise, 700), (6, Fold, 0), (7, Fold, 0), (1, Fold, 0)]);
        let d = one(8, 5, &stacks, &acts);
        assert_eq!((d.scenario, d.hero, d.villain, d.kind, d.stack_bb), ("vs_open", "BU", Some("MP"), 'R', 30.0));
        // 5. Open and a cold call: squeeze spot; half the stack or more is an all-in.
        let acts = folds_then(0..1, &[(1, Raise, 220), (2, Fold, 0), (3, Fold, 0), (4, Call, 220), (5, Raise, 1100), (6, Fold, 0), (7, Fold, 0)]);
        let d = one(8, 5, &[], &acts);
        assert_eq!((d.scenario, d.villain, d.caller, d.kind), ("squeeze", Some("MP"), Some("CO"), 'A'));
        // 6. Open, 3-bet, the hero answers: two decisions.
        let acts = folds_then(0..1, &[(1, Raise, 220), (2, Fold, 0), (3, Fold, 0), (4, Fold, 0), (5, Raise, 700), (6, Fold, 0), (7, Fold, 0), (1, Call, 700)]);
        let v = decide(8, 1, &[4000; 8], &acts);
        assert_eq!(v.len(), 2);
        let (a, b) = (v[0].clone().unwrap(), v[1].clone().unwrap());
        assert_eq!((a.scenario, a.kind), ("rfi", 'R'));
        assert_eq!((b.scenario, b.hero, b.villain, b.kind, b.stack_bb), ("vs_3bet", "MP", Some("BU"), 'C', 40.0));
        // A 3-bet that was cold-called before the hero: only the first decision.
        let acts = folds_then(0..1, &[(1, Raise, 220), (2, Fold, 0), (3, Fold, 0), (4, Fold, 0), (5, Raise, 700), (6, Call, 700), (7, Fold, 0), (1, Fold, 0)]);
        assert_eq!(decide(8, 1, &[4000; 8], &acts).len(), 1);
        // 7. BvB: SB unopened (completes), BB vs limp (checks), BB vs raise (shoves).
        let acts = folds_then(0..6, &[(6, Call, 100), (7, Check, 100)]);
        let d = one(8, 6, &[], &acts);
        assert_eq!((d.scenario, d.hero, d.kind), ("rfi", "SB", 'C'));
        let d = one(8, 7, &[], &acts);
        assert_eq!((d.scenario, d.hero, d.villain, d.kind), ("bvb_limp", "BB", Some("SB"), 'X'));
        let d = one(8, 7, &[], &folds_then(0..6, &[(6, Raise, 250), (7, AllIn, 2000)]));
        assert_eq!((d.scenario, d.villain, d.kind), ("bvb_raise", Some("SB"), 'A'));
        // Effective stack: the largest opponent still in the hand; folded big stacks do not count.
        let stacks = [9000, 2000, 2000, 2000, 5000, 1500, 1500, 1500];
        let d = one(8, 4, &stacks, &folds_then(0..4, &[(4, Raise, 220), (5, Fold, 0), (6, Fold, 0), (7, Fold, 0)]));
        assert_eq!(d.stack_bb, 15.0);
        // Fewer players: cut from the left (5 players: HJ, CO, BU, SB, BB).
        let d = one(5, 0, &[], &[(0, Raise, 220), (1, Fold, 0), (2, Fold, 0), (3, Fold, 0), (4, Fold, 0)]);
        assert_eq!(d.hero, "HJ");
        // 9 players: the extra early seat is EP too.
        let d = one(9, 1, &[], &folds_then(0..1, &[(1, Raise, 220), (2, Fold, 0), (3, Fold, 0), (4, Fold, 0), (5, Fold, 0), (6, Fold, 0), (7, Fold, 0), (8, Fold, 0)]));
        assert_eq!(d.hero, "EP");
        let d = one(9, 2, &[], &folds_then(0..2, &[(2, Raise, 220), (3, Fold, 0), (4, Fold, 0), (5, Fold, 0), (6, Fold, 0), (7, Fold, 0), (8, Fold, 0)]));
        assert_eq!(d.hero, "MP");
        // Heads-up, no ante: the SB (button) is first in.
        let (h, e) = hand_of(2, false, &[], &[(0, Raise, 200), (1, Fold, 0)]);
        let d = mtt_decisions(&h, 0, &e).unwrap()[0].clone().unwrap();
        assert_eq!((d.scenario, d.hero), ("rfi", "SB"));
        // A 3-bet before the hero, a limp then a raise: no chart scenario.
        assert_eq!(decide(8, 4, &[], &folds_then(0..1, &[(1, Raise, 220), (2, Raise, 700), (3, Fold, 0), (4, Fold, 0)])), vec![Err("cold_3bet")]);
        assert_eq!(decide(8, 4, &[], &folds_then(0..1, &[(1, Call, 100), (2, Raise, 500), (3, Fold, 0), (4, Fold, 0)])), vec![Err("limp_raise")]);
        // An open shove (half the stack or more) and a 3-bet shove leave only call and fold.
        let acts = folds_then(0..3, &[(3, Raise, 1500), (4, Fold, 0), (5, Fold, 0), (6, Fold, 0), (7, Call, 1500)]);
        assert_eq!(decide(8, 7, &[], &acts), vec![Err("open_shove")]);
        assert_eq!(decide(8, 5, &[], &folds_then(0..3, &[(3, Raise, 1500), (4, Fold, 0), (5, Call, 1500), (6, Fold, 0), (7, Fold, 0)])), vec![Err("open_shove")]);
        let acts = folds_then(0..1, &[(1, Raise, 220), (2, Fold, 0), (3, Fold, 0), (4, Fold, 0), (5, Raise, 2500), (6, Fold, 0), (7, Fold, 0), (1, Call, 2500)]);
        let v = decide(8, 1, &[4000; 8], &acts);
        assert_eq!((v.len(), v[1].clone()), (2, Err("3bet_shove")));
        // Hands outside the template.
        let (mut h, e) = hand_of(8, true, &[], &[]);
        h.flags |= hand_flags::HAS_STRADDLE;
        assert_eq!(mtt_decisions(&h, 0, &e), Err("special"));
        let (h, e) = hand_of(10, true, &[], &folds_then(0..10, &[]));
        assert_eq!(mtt_decisions(&h, 0, &e), Err("players_9"));
        let (h, mut e) = hand_of(8, true, &[], &folds_then(0..8, &[]));
        e[0].flags |= ev_flags::ALLIN_ON_POST;
        assert_eq!(mtt_decisions(&h, 0, &e), Err("allin_post"));
    }

    // ---- by the chart ---------------------------------------------------------------------------

    #[test]
    fn by_the_chart() {
        let e = ents(&[
            (&["RFI NEW", "40+"], "EP", std_colors(), vec![(cell("AA"), 1), (cell("AKs"), 3), (cell("AKo"), 4), (cell("KK"), 5)]),
            (
                &["def BB NEW", "40bb+", "Deff BB vs 2.4bb+"],
                "vs CO",
                vec![(1, "action 1", vec![("#79a65a", 100.0)]), (2, "action 2", vec![("#e55656", 100.0)])],
                vec![(cell("AA"), 2)],
            ),
            (
                &["BVB NEW", "BB vs L"],
                "40bb+",
                vec![
                    (2, "ISO", vec![("#045a14", 100.0)]),
                    (3, "description 3", vec![("#045a14", 50.0), ("#fed501", 50.0)]),
                    (4, "X", vec![("#fed501", 100.0)]),
                ],
                vec![(cell("AA"), 2), (cell("72o"), 3)],
            ),
        ]);
        let t = parse_chart_pack(&e, b"x", "x").unwrap();
        let f = |n: &GtoNode, h: &str| n.hands[h].f.clone();
        let ep = node(&t, "40+ / EP");
        assert!(on_chart(ep, 'R', &f(ep, "AA")));
        assert!(!on_chart(ep, 'F', &f(ep, "AA")));
        assert!(!on_chart(ep, 'C', &f(ep, "AA")));
        // Mixed cell: either action; frequencies below 100: the fold too.
        assert!(on_chart(ep, 'R', &f(ep, "AKs")) && on_chart(ep, 'C', &f(ep, "AKs")) && !on_chart(ep, 'F', &f(ep, "AKs")));
        assert!(on_chart(ep, 'F', &f(ep, "AKo")) && on_chart(ep, 'R', &f(ep, "AKo")));
        // All-in is its own type.
        assert!(on_chart(ep, 'A', &f(ep, "KK")) && !on_chart(ep, 'R', &f(ep, "KK")));
        assert!(on_chart(ep, 'F', &f(ep, "72o")) && !on_chart(ep, 'R', &f(ep, "72o")));
        assert_eq!(action_index(ep, 'R', Some(&f(ep, "AKs"))), 1);
        assert_eq!(action_index(ep, 'C', Some(&f(ep, "AKs"))), 2);
        assert_eq!(action_index(ep, 'X', Some(&f(ep, "AKs"))), ep.actions.len());
        // Unnamed actions: only "entered / folded" is compared.
        let d = node(&t, "vs CO");
        assert!(on_chart(d, 'R', &f(d, "AA")) && on_chart(d, 'C', &f(d, "AA")) && !on_chart(d, 'F', &f(d, "AA")));
        assert!(on_chart(d, 'F', &f(d, "72o")) && !on_chart(d, 'C', &f(d, "72o")));
        assert_eq!(d.actions, vec!["Fold", "action 2"]);
        assert_eq!(action_index(d, 'C', Some(&f(d, "AA"))), 1);
        // BB vs limp: the unpainted rest and `X` are checks; a fold is not by the chart.
        let l = node(&t, "BB vs L / 40bb+");
        assert_eq!(l.kinds, vec!["X", "R", "X"]);
        assert_eq!(l.actions[0], "Check");
        assert!(on_chart(l, 'X', &f(l, "72o")) && on_chart(l, 'R', &f(l, "72o")));
        assert!(on_chart(l, 'X', &f(l, "32o")) && !on_chart(l, 'R', &f(l, "32o")));
        assert!(!on_chart(l, 'X', &f(l, "AA")) && !on_chart(l, 'F', &f(l, "AA")));
        assert_eq!(action_index(l, 'X', Some(&f(l, "72o"))), 2);
        assert_eq!(action_index(l, 'X', Some(&f(l, "32o"))), 0);
    }

    #[test]
    fn report_counts_off_chart_decisions() {
        let t = rfi_pack();
        let idx = ChartIndex::new(&t);
        let params = ChartParams::new(None, None);
        let mut agg = ChartAgg::default();
        // CO opens at 20 bb: AA by the chart (Raise), 72o not (the chart folds it).
        let acts = folds_then(0..4, &[(4, Raise, 220), (5, Fold, 0), (6, Fold, 0), (7, Fold, 0)]);
        let (h, e) = hand_of(8, true, &[], &acts);
        let mut r: PlayerHandRec = unsafe { std::mem::zeroed() };
        r.seat_idx = 4;
        r.hole_len = 2;
        // Card index = rank * 4 + suit.
        r.hole_cards[..2].copy_from_slice(&[12 * 4, 12 * 4 + 1]);
        r.ev_net_units = 150;
        for _ in 0..3 {
            add_chart_hand(&mut agg, &idx, &params, &h, &r, &e);
        }
        r.hole_cards[..2].copy_from_slice(&[5 * 4, 1]);
        add_chart_hand(&mut agg, &idx, &params, &h, &r, &e);
        // Stack below 7 bb: outside the template.
        let (h2, e2) = hand_of(8, true, &[600; 8], &acts);
        add_chart_hand(&mut agg, &idx, &params, &h2, &r, &e2);
        let rep = build_chart_report(&t, agg, "p".into(), Instant::now(), &params);
        assert_eq!(rep.template_kind, KIND_CHART);
        assert_eq!((rep.hands_scanned, rep.hands_matched, rep.decisions, rep.off_template), (5, 4, 5, 1));
        assert_eq!(rep.off_reasons.as_ref().unwrap()["stack_lt_7"], 1);
        assert_eq!((rep.judged_total, rep.off_chart_total), (Some(4), Some(1)));
        assert_eq!(rep.nodes.len(), 1);
        let n = &rep.nodes[0];
        assert_eq!(n.key, "chart|RFI NEW / RFI 10-25 bb NEW / Early stady / 20 bb / CO vs Reg");
        assert_eq!((n.n, n.off_chart, n.group), (4, Some(1), "rfi"));
        assert_eq!(n.hands["AA"].off_chart, Some(0));
        assert_eq!(n.hands["72o"].off_chart, Some(1));
        assert!((n.hands["AA"].ev_bb - 4.5).abs() < 1e-9);
        assert_eq!(rep.leaks.len(), 1);
        let l = &rep.leaks[0];
        assert_eq!((l.hand.as_str(), l.played.as_str(), l.off_chart), ("72o", "Raise", Some(1)));
        assert_eq!(rep.groups.len(), 1);
        assert_eq!((rep.groups[0].group, rep.groups[0].off_chart), ("rfi", Some(1)));
        assert_eq!(rep.ev_loss_total, 0.0);
    }

    #[test]
    fn a_seat_without_its_own_chart_gets_its_own_row() {
        // RFI 40+ has EP, MP, HJ, CO, BTN: the LJ is judged by the MP chart, in a row of its own.
        let t = rfi_pack();
        let idx = ChartIndex::new(&t);
        let params = ChartParams::new(None, None);
        let mut agg = ChartAgg::default();
        let mut r: PlayerHandRec = unsafe { std::mem::zeroed() };
        r.hole_len = 2;
        r.hole_cards[..2].copy_from_slice(&[5 * 4, 1]);
        let stacks = [5000; 8];
        // Seat 1 = MP opens twice, seat 2 = LJ once.
        let acts = folds_then(0..1, &[(1, Raise, 220), (2, Fold, 0), (3, Fold, 0), (4, Fold, 0), (5, Fold, 0), (6, Fold, 0), (7, Fold, 0)]);
        let (h, e) = hand_of(8, true, &stacks, &acts);
        r.seat_idx = 1;
        add_chart_hand(&mut agg, &idx, &params, &h, &r, &e);
        add_chart_hand(&mut agg, &idx, &params, &h, &r, &e);
        let acts = folds_then(0..2, &[(2, Raise, 220), (3, Fold, 0), (4, Fold, 0), (5, Fold, 0), (6, Fold, 0), (7, Fold, 0)]);
        let (h, e) = hand_of(8, true, &stacks, &acts);
        r.seat_idx = 2;
        add_chart_hand(&mut agg, &idx, &params, &h, &r, &e);
        let rep = build_chart_report(&t, agg, "p".into(), Instant::now(), &params);
        let mut rows: Vec<_> = rep.nodes.iter().map(|n| (n.key.as_str(), n.hero.as_str(), n.chart_hero.as_deref(), n.n)).collect();
        rows.sort();
        assert_eq!(
            rows,
            vec![
                ("chart|RFI NEW / 40+ / MP", "MP", None, 2),
                ("chart|RFI NEW / 40+ / MP@LJ", "LJ", Some("MP"), 1),
            ]
        );
        assert!(rep.nodes.iter().all(|n| n.chart_key.as_deref() == Some("chart|RFI NEW / 40+ / MP")));
        // The deviations name the row and the chart.
        let l = rep.leaks.iter().find(|l| l.key.ends_with("@LJ")).expect("LJ leak");
        assert_eq!(l.chart_key.as_deref(), Some("chart|RFI NEW / 40+ / MP"));
    }

    #[test]
    fn format_switch() {
        use pd_model::GameFormat as F;
        assert_eq!(format_class(F::Mtt as u8), Some("mtt"));
        assert_eq!(format_class(F::Pko as u8), Some("bounty"));
        assert_eq!(format_class(F::MysteryBounty as u8), Some("bounty"));
        assert_eq!(format_class(F::Cash as u8), Some("other"));
        assert_eq!(format_class(F::BlastSpin as u8), None);
        assert_eq!(ChartParams::new(None, None).with_formats(Some("nonsense")).formats, "all");

        let t = rfi_pack();
        let idx = ChartIndex::new(&t);
        let mut r: PlayerHandRec = unsafe { std::mem::zeroed() };
        r.seat_idx = 4;
        r.hole_len = 2;
        r.hole_cards[..2].copy_from_slice(&[12 * 4, 12 * 4 + 1]);
        let acts = folds_then(0..4, &[(4, Raise, 220), (5, Fold, 0), (6, Fold, 0), (7, Fold, 0)]);
        let run = |formats: &str| {
            let params = ChartParams::new(None, None).with_formats(Some(formats));
            let mut agg = ChartAgg::default();
            for f in [F::Mtt, F::Mtt, F::Pko, F::MysteryBounty, F::Cash, F::BlastSpin] {
                let (mut h, e) = hand_of(8, true, &[], &acts);
                h.format = f as u8;
                add_chart_hand(&mut agg, &idx, &params, &h, &r, &e);
            }
            build_chart_report(&t, agg, "p".into(), Instant::now(), &params)
        };
        let all = run("all");
        // Spins are outside whatever the switch says; the rest is judged.
        assert_eq!((all.hands_scanned, all.decisions, all.skipped.get("format")), (6, 5, Some(&1)));
        let n = all.formats_n.clone().unwrap();
        assert_eq!((n["mtt"], n["bounty"], n["other"]), (2, 2, 1));
        let mtt = run("mtt");
        assert_eq!((mtt.decisions, mtt.skipped.get("format_switch"), mtt.formats.as_deref()), (2, Some(&3), Some("mtt")));
        // The counts by format do not depend on the switch.
        assert_eq!(mtt.formats_n, all.formats_n);
        assert_eq!(run("bounty").decisions, 2);
    }
}

/// The real pack and real hands; nothing is written anywhere.
///
/// `cargo test -p pd-server --lib chart_preflop::probe -- --ignored --nocapture --test-threads 1`
/// with `CHART_PACK` (default `D:/TEMP/fbrange-mtt/90cbip.fbrange2`), `CHART_DB` (a database,
/// opened read-only) and optionally `CHART_PLAYER` (else the player with most hands whose name
/// contains `CHART_PLAYER_PREFIX`, default `20EVBB`).
#[cfg(test)]
mod probe {
    use super::*;

    fn pack() -> GtoTemplate {
        let p = std::env::var("CHART_PACK").unwrap_or_else(|_| "D:/TEMP/fbrange-mtt/90cbip.fbrange2".into());
        let bytes = std::fs::read(&p).expect("pack");
        crate::gto_preflop::parse_fbrange(&bytes, "pack").expect("parse")
    }

    #[test]
    #[ignore]
    fn chart_pack_table() {
        let t = pack();
        println!("charts: {} recognised, {} not; stages {:?} villains {:?}", t.nodes.len(), t.unrecognized.len(), t.stages, t.villains);
        for n in &t.nodes {
            let s = n.chart.as_ref().unwrap();
            let written = match (s.stack_point, s.stack_to) {
                (true, _) => format!("{}", s.stack_from),
                (false, Some(b)) => format!("{}-{b}", s.stack_from),
                (false, None) => format!("{}+", s.stack_from),
            };
            let hi = s.stack_hi.map(|h| format!("{h}")).unwrap_or_else(|| "inf".into());
            println!(
                "{} / {}\t{}\t{}\t{}\t{}\t{}\t{} [{}, {hi})\t{}\t{}\t{}\t{}",
                n.path,
                n.name,
                s.scenario,
                s.group,
                s.heroes.join(","),
                s.villains.join(","),
                s.callers.join(","),
                written,
                s.stack_lo,
                s.stage.as_deref().unwrap_or("-"),
                s.opp.as_deref().unwrap_or("-"),
                match (s.open_min, s.open_max) {
                    (Some(a), _) => format!("open>={a}"),
                    (_, Some(b)) => format!("open<{b}"),
                    _ => "-".into(),
                },
                n.actions.iter().zip(&n.kinds).map(|(a, k)| format!("{a}={k}")).collect::<Vec<_>>().join(", "),
            );
        }
        for u in &t.unrecognized {
            println!("NOT RECOGNISED: {u}");
        }
    }

    #[test]
    #[ignore]
    fn real_hands() {
        let t = pack();
        let path = std::env::var("CHART_DB").expect("CHART_DB");
        let db = Database::open_read_only(&path).expect("open read-only");
        let pid = match std::env::var("CHART_PLAYER") {
            Ok(name) => db.resolve_player_id(pd_model::Room::Winamax, &name).unwrap().expect("player"),
            Err(_) => {
                let prefix = std::env::var("CHART_PLAYER_PREFIX").unwrap_or_else(|_| "20EVBB".into());
                let players = db.list_players(None, Some(&prefix), 2000, 0).unwrap();
                let mut best = (0u64, 0u64);
                for p in &players {
                    let h = db.get_player_summary(p.player_id).ok().flatten().map(|s| s.hands).unwrap_or(0);
                    if h > best.1 {
                        best = (p.player_id, h);
                    }
                }
                println!("{} players matching {prefix}; the largest sample: {} hands", players.len(), best.1);
                best.0
            }
        };
        let name = db.player_name_owned(pid).map(|x| x.1).unwrap_or_default();
        let idx = ChartIndex::new(&t);
        for (stage, villain, fmt) in [("early", "reg", "all"), ("early", "reg", "mtt"), ("early", "reg", "bounty"), ("late", "reg", "all"), ("early", "fish", "all")] {
            let params = ChartParams::new(Some(stage), Some(villain)).with_formats(Some(fmt));
            let mut agg = ChartAgg::default();
            let t0 = Instant::now();
            let mut formats: BTreeMap<u8, u64> = BTreeMap::new();
            db.for_each_player_hand(pid, |item| {
                *formats.entry(item.hand.format).or_default() += 1;
                add_chart_hand(&mut agg, &idx, &params, item.hand, &item.player, item.events);
            });
            let r = build_chart_report(&t, agg, name.clone(), t0, &params);
            // CHART_DUMP_DIR: the template and this report as the API would return them (for a UI stand).
            if let (Ok(dir), "early", "reg", "all") = (std::env::var("CHART_DUMP_DIR"), stage, villain, fmt) {
                std::fs::write(format!("{dir}/template.json"), serde_json::to_vec(&t).unwrap()).unwrap();
                std::fs::write(format!("{dir}/report.json"), serde_json::to_vec(&r).unwrap()).unwrap();
            }
            let pct = |a: u64, b: u64| 100.0 * a as f64 / b.max(1) as f64;
            println!("\n=== {name} stage={stage} villain={villain} formats={fmt}; hands by format {formats:?}");
            println!(
                "hands {} with a decision in the template {}; decisions {} in template {} outside {}; judged {} not by chart {} ({:.1}%); {:.0} ms",
                r.hands_scanned,
                r.hands_matched,
                r.decisions,
                r.decisions - r.off_template,
                r.off_template,
                r.judged_total.unwrap_or(0),
                r.off_chart_total.unwrap_or(0),
                pct(r.off_chart_total.unwrap_or(0), r.judged_total.unwrap_or(0)),
                r.eval_ms
            );
            println!("hands outside: {:?}", r.skipped);
            println!("decisions outside: {:?}", r.off_reasons.as_ref().unwrap());
            for g in &r.groups {
                println!(
                    "  {:<8} decisions {:>6} judged {:>6} not by chart {:>5} ({:>4.1}%) aggr {:.1}/{:.1} rest {:.1}/{:.1}",
                    g.group,
                    g.n,
                    g.judged.unwrap_or(0),
                    g.off_chart.unwrap_or(0),
                    pct(g.off_chart.unwrap_or(0), g.judged.unwrap_or(0)),
                    g.raise_pct,
                    g.gto_raise_pct,
                    g.fold_pct,
                    g.gto_fold_pct,
                );
            }
            if stage == "early" && villain == "reg" && fmt != "bounty" {
                println!("spots (most off-chart first):");
                for n in r.nodes.iter().take(20) {
                    println!(
                        "  {:>5} off {:>4} ({:>5.1}%) [{}] {} / {} | chart {:?} player {:?}",
                        n.n,
                        n.off_chart.unwrap_or(0),
                        n.off_chart_pct.unwrap_or(0.0),
                        n.hero,
                        n.path,
                        n.name,
                        n.actions.iter().zip(&n.gto_mix).map(|(a, x)| format!("{a} {x:.0}")).collect::<Vec<_>>(),
                        n.player_mix.iter().map(|x| x.round()).collect::<Vec<_>>()
                    );
                }
                println!("most frequent deviations:");
                for l in r.leaks.iter().take(10) {
                    let node = t.nodes.iter().find(|n| Some(&n.key) == l.chart_key.as_ref()).unwrap();
                    let chart: Vec<String> = node.hands[&l.hand]
                        .f
                        .iter()
                        .zip(&node.actions)
                        .filter(|(f, _)| **f > 0.0)
                        .map(|(f, a)| format!("{a} {:.0}%", f * 100.0))
                        .collect();
                    println!(
                        "  {} / {} | {} | {} times, {} not by chart, played {} | chart: {}",
                        node.path,
                        node.name,
                        l.hand,
                        l.n,
                        l.off_chart.unwrap_or(0),
                        l.played,
                        chart.join(" · ")
                    );
                }
            }
        }
    }
}
