//! MDA ranges of FreeBetRange: how the field actually plays, per player type.
//!
//! An MDA export (made by the user's own crawler on freebetrange.com) is a JSON file
//! `{source, saved_at, filters, tree, ranges}`: `filters` names the pool (limit, table size, ante,
//! player type), `tree` the site's folders and ranges, `ranges[].data` the site's own answer for
//! each spot. One file becomes one *MDA set* (one player type) stored in the global config next to
//! the GTO templates, under its own keys.
//!
//! A spot keeps what the site shows and exports: per hand class the share of it that reaches the
//! spot (`limit`) and the frequency of each action (the chart: `cells` + `colorsEntity`), plus the
//! raw sample (`handsInfo`: how many times each hand was seen and how it was played).
//!
//! Matrix cells are `positionId = row * 13 + col` with ranks 2..A; below the diagonal (col < row)
//! suited, above it offsuit (as in the `.fbrange2` charts, see `chart_preflop`).
//!
//! The line before the hero acts is rebuilt from the path (`LJ / Open / vs HJ 8 / vs HJ 38`): every
//! segment after the position folder is one decision of the hero and names, in table order from
//! the hero, the players who did not fold since the hero's previous decision (`vs CO 2.5 + BU 11`,
//! `AI` = all-in). Sizes in names and in `tableData` are the site's buckets and may disagree, so a
//! size counts as a raise only when it is clearly above the bet to call ([`RAISE_RATIO`]). The
//! hero's own earlier actions come from the hero's bet in the next spot's `tableData`.
//!
//! [`MdaSpot::key`] is the hero and the line by action type, as `GtoNode::key`
//! (`LJ|0:R/1:R/2:F/3:F/4:F/5:F`); [`MdaSpot::mkey`] is the same with all-ins kept apart (`A`),
//! which is what spots of two sets are matched by. [`MdaSpot::to_gto_node`] turns a spot into a
//! template node for the GTO report.

use crate::error::{ApiError, ApiResult};
use crate::gto_preflop::{combos, hand_label, load_template, seahash, GtoHand, GtoNode, GtoTemplate, KIND_CHART};
use crate::state::AppState;
use axum::extract::{Path as AxPath, Query, State};
use axum::routing::get;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};

pub const SETTING_INDEX: &str = "mda_sets_v1";
/// Version of a stored set record (`mda_set_{id}`, see [`encode_set`]). The first build wrote the
/// meta flattened next to the spots, and its `spots` count clashed with the spot list: those
/// records cannot be read back and have no `format`.
pub const SET_FORMAT: u32 = 2;
/// Error code of a set the index lists but whose record cannot be read: the tab offers to import
/// its file again or to delete it.
pub const UNREADABLE_CODE: &str = "MDA_SET_UNREADABLE";
const POS: [&str; 6] = ["LJ", "HJ", "CO", "BU", "SB", "BB"];
/// A size above the bet to call by more than this factor is a raise, otherwise a call: the site's
/// sizes are buckets (`vs BB 13 + HJ 9`: HJ calls the 13 bb squeeze).
pub const RAISE_RATIO: f64 = 1.2;
/// Total combos of hold'em hands.
pub const ALL_COMBOS: f64 = 1326.0;
/// Upload limit of an export (the three NL25-50 files are 10-14 MB, base64 adds a third).
const IMPORT_BODY_LIMIT: usize = 96 * 1024 * 1024;

fn set_setting(id: &str) -> String {
    format!("mda_set_{id}")
}

fn is_false(b: &bool) -> bool {
    !*b
}

// ---------------------------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------------------------

/// One action of the line before the hero acts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MdaStep {
    pub pos: String,
    /// `F` fold, `C` call (a limp too), `R` raise, `A` all-in, `X` check.
    pub act: String,
    /// Bet (raise-to / call-to) in bb after the action, as the site has it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bb: Option<f64>,
    /// The hero's own earlier action.
    #[serde(default, skip_serializing_if = "is_false")]
    pub hero: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MdaAction {
    /// The site's label: `Check`, `Call`, `Raise 10`, `All-in`, `Fold`.
    pub label: String,
    /// `X`, `C`, `R`, `A` or `F`.
    pub kind: String,
    /// Raise size from the label (the site's mean raise of this player type, bb).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<f64>,
    /// Combos (of 1326) that take this action: hand combos x share reaching x frequency.
    pub combos: f64,
    /// `combos` in % of 1326, as on the site.
    pub pct: f64,
    /// `combos` in % of the combos reaching the spot.
    pub share: f64,
}

/// Counters of the raw sample (`handsInfo`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MdaCounts {
    pub check: u64,
    pub call: u64,
    pub raise: u64,
    pub allin: u64,
    pub fold: u64,
    pub overall: u64,
}

impl MdaCounts {
    fn from_value(v: Option<&Value>) -> Option<Self> {
        let v = v?.as_object()?;
        let g = |k: &str| v.get(k).and_then(|x| x.as_f64()).unwrap_or(0.0).max(0.0) as u64;
        Some(MdaCounts {
            check: g("check"),
            call: g("call"),
            raise: g("raise"),
            allin: g("all-in"),
            fold: g("fold"),
            overall: g("overall"),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MdaHand {
    /// Share of the hand class that reaches the spot (0..1, the site's `limit`).
    pub w: f32,
    /// Frequency of each action of the spot (same order as `actions`, fold last), 0..1.
    /// Frequencies of a mixed colour can add up to 101% on the site: they are kept as they are.
    pub f: Vec<f32>,
    /// Raw sample of the hand: check, call, raise, all-in, fold, overall.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub n: Option<[u64; 6]>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MdaSpot {
    /// The site's range id (`r_...`).
    #[serde(default)]
    pub id: String,
    /// Path in the site's tree, `LJ / Open / vs HJ 8`. The site can give two spots one name
    /// (`HJ / Open / vs BB AI` after an open and after a limp): those get the hero's previous
    /// action in brackets, `vs BB AI (HJ 2.5)`, so a path names one spot.
    pub path: String,
    pub name: String,
    pub level: u8,
    pub hero: String,
    /// `LJ|0:R/1:R/2:F/3:F/4:F/5:F`: hero and line by action type, as `GtoNode::key`.
    pub key: String,
    /// `key` with all-ins as `A`: what spots of two sets are matched by.
    pub mkey: String,
    /// The line with sizes, as a `.fbrange2` `lineKey` (`0:R2.5/1:R7.9/2:F`).
    pub line_key: String,
    pub line: Vec<MdaStep>,
    /// Check / Call / Raise N / All-in present in the site's palette, then Fold.
    pub actions: Vec<MdaAction>,
    /// Combos reaching the spot (of 1326).
    pub reach: f64,
    /// Raise-to sizes of the hero seen in the spots that follow (the tree's own sizes).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tree_sizes: Vec<f64>,
    /// Hands seen in the spot (`handsInfo.totalHands`).
    pub sample: MdaCounts,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub showdowns: Option<MdaCounts>,
    pub hands: BTreeMap<String, MdaHand>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MdaIssue {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MdaSetMeta {
    pub id: String,
    /// `Reg`, `Fish 35-50`, `Fish 50+`.
    pub name: String,
    pub player_type: String,
    pub limit: String,
    pub table_size: String,
    pub ante: String,
    pub rooms: String,
    /// The site's list name, `6max reg NL25-50 NoAnte`.
    pub list_name: String,
    /// When the export was made (ISO time from the file).
    pub saved_at: String,
    pub imported_at: i64,
    pub source_file: String,
    pub spots: usize,
    pub unrecognized: usize,
}

/// A parsed set. It is stored with [`encode_set`] / [`decode_set`], never serialized directly.
#[derive(Debug, Clone, PartialEq)]
pub struct MdaSet {
    pub meta: MdaSetMeta,
    pub spots: Vec<MdaSpot>,
    pub issues: Vec<MdaIssue>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MdaIndex {
    #[serde(default)]
    pub sets: Vec<MdaSetMeta>,
}

impl MdaSpot {
    /// The spot as a template node of the GTO report: `Fold` first, all-ins as raises
    /// (size 100 bb, so the GTO colours draw them as all-ins), no EV.
    pub fn to_gto_node(&self) -> GtoNode {
        let n = self.actions.len();
        // Fold is last here and first in a GTO node.
        let order: Vec<usize> = std::iter::once(n - 1).chain(0..n - 1).collect();
        let actions: Vec<String> = order.iter().map(|&i| self.actions[i].label.clone()).collect();
        let kinds: Vec<String> = order
            .iter()
            .map(|&i| if self.actions[i].kind == "A" { "R".into() } else { self.actions[i].kind.clone() })
            .collect();
        let sizes: Vec<Option<f64>> = order
            .iter()
            .map(|&i| match self.actions[i].kind.as_str() {
                "A" => Some(100.0),
                "R" => self.actions[i].size,
                _ => None,
            })
            .collect();
        let mix = order.iter().map(|&i| self.actions[i].share).collect();
        let hands = self
            .hands
            .iter()
            .filter(|(_, h)| h.w > 0.0)
            .map(|(l, h)| {
                let f: Vec<f32> = order.iter().map(|&i| h.f.get(i).copied().unwrap_or(0.0)).collect();
                (l.clone(), GtoHand { w: h.w, ev: vec![0.0; f.len()], f })
            })
            .collect();
        GtoNode {
            key: self.key.clone(),
            path: self.path.clone(),
            name: self.name.clone(),
            hero: self.hero.clone(),
            line: self.line_key.clone(),
            actions,
            kinds,
            sizes,
            mix,
            reach: self.reach,
            hands,
            chart: None,
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------

/// `reg` -> `Reg`, `fish35-50` -> `Fish 35-50`, `fish50` -> `Fish 50+`.
pub fn player_type_name(t: &str) -> String {
    let l = t.trim().to_ascii_lowercase();
    if let Some(rest) = l.strip_prefix("fish") {
        let rest = rest.trim_start_matches(['-', '_', ' ']);
        if rest.is_empty() {
            return "Fish".into();
        }
        if rest.chars().all(|c| c.is_ascii_digit()) {
            return format!("Fish {rest}+");
        }
        return format!("Fish {rest}");
    }
    let mut c = l.chars();
    match c.next() {
        Some(f) => f.to_ascii_uppercase().to_string() + c.as_str(),
        None => "?".into(),
    }
}

/// Sort rank of a player type: regs first, then fish from the tightest.
fn type_rank(t: &str) -> (u8, u32) {
    let l = t.to_ascii_lowercase();
    if l.starts_with("reg") {
        return (0, 0);
    }
    if let Some(rest) = l.strip_prefix("fish") {
        let n: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        return (1, n.parse().unwrap_or(999));
    }
    (2, 0)
}

/// Kind of an action word of the palette: `Check`, `call`, `Raise 10`, `all-in`.
fn kind_of_hint(h: &str) -> Option<char> {
    let l = h.trim().to_ascii_lowercase();
    if l.starts_with("check") {
        Some('X')
    } else if l.starts_with("call") {
        Some('C')
    } else if l.starts_with("raise") || l.starts_with("bet") {
        Some('R')
    } else if l.starts_with("all-in") || l.starts_with("allin") || l.starts_with("all in") {
        Some('A')
    } else if l.starts_with("fold") {
        Some('F')
    } else {
        None
    }
}

const KIND_ORDER: [char; 4] = ['X', 'C', 'R', 'A'];

fn default_label(k: char) -> &'static str {
    match k {
        'X' => "Check",
        'C' => "Call",
        'R' => "Raise",
        'A' => "All-in",
        _ => "Fold",
    }
}

/// One player named in a segment: `HJ 8`, `CO AI`.
#[derive(Debug, Clone, PartialEq)]
struct Actor {
    seat: usize,
    size: Option<f64>,
    allin: bool,
}

/// `Open` -> no players; `vs CO 2.5 + BU AI` -> CO 2.5, BU all-in. `None` for a folder name
/// (`vs HJ`) or anything else.
fn parse_segment(seg: &str) -> Result<Vec<Actor>, String> {
    let s = seg.trim();
    if s.eq_ignore_ascii_case("open") {
        return Ok(Vec::new());
    }
    let rest = s
        .strip_prefix("vs ")
        .ok_or_else(|| format!("непонятное название спота «{s}»"))?;
    let mut out = Vec::new();
    for part in rest.split('+') {
        let mut it = part.split_whitespace();
        let (Some(p), Some(v), None) = (it.next(), it.next(), it.next()) else {
            return Err(format!("непонятное название спота «{s}»"));
        };
        let seat = POS
            .iter()
            .position(|x| x.eq_ignore_ascii_case(p))
            .ok_or_else(|| format!("неизвестная позиция «{p}» в «{s}»"))?;
        if v.eq_ignore_ascii_case("ai") {
            out.push(Actor { seat, size: None, allin: true });
        } else {
            let size: f64 = v.parse().map_err(|_| format!("непонятный размер «{v}» в «{s}»"))?;
            out.push(Actor { seat, size: Some(size), allin: false });
        }
    }
    Ok(out)
}

/// A seat of `tableData`: only the bet is used, folds come from the names (the site marks players
/// who folded before the hero as waiting).
struct Seat {
    bet: f64,
}

/// Seats of `tableData` in the order LJ..BB and the hero's seat.
fn parse_table(d: &Value) -> Result<(Vec<Seat>, usize), String> {
    let td = d.get("tableData").ok_or("нет tableData")?;
    let n = td.get("numberOfPlayers").and_then(|v| v.as_u64()).unwrap_or(0);
    if n != 6 {
        return Err(format!("за столом {n} игроков — поддерживается только 6-max"));
    }
    let ps = td.get("positions").and_then(|v| v.as_array()).ok_or("нет tableData.positions")?;
    let mut seats: Vec<Option<Seat>> = (0..6).map(|_| None).collect();
    let mut hero = None;
    for p in ps {
        let name = p.get("position").and_then(|v| v.as_str()).unwrap_or("");
        let i = POS
            .iter()
            .position(|x| x.eq_ignore_ascii_case(name))
            .ok_or_else(|| format!("неизвестная позиция «{name}» в tableData"))?;
        if p.get("activePlayer").and_then(|v| v.as_bool()).unwrap_or(false) {
            if hero.is_some() {
                return Err("в tableData два героя".into());
            }
            hero = Some(i);
        }
        seats[i] = Some(Seat { bet: p.get("bet").and_then(|v| v.as_f64()).unwrap_or(0.0) });
    }
    let seats: Option<Vec<Seat>> = seats.into_iter().collect();
    let seats = seats.ok_or("в tableData не все 6 мест")?;
    Ok((seats, hero.ok_or("в tableData нет героя (activePlayer)")?))
}

fn fmt_bb(v: f64) -> String {
    let r = (v * 100.0).round() / 100.0;
    if (r - r.round()).abs() < 1e-9 {
        format!("{}", r.round() as i64)
    } else {
        format!("{r}")
    }
}

/// The line before the hero acts at `path`. `table_of(prefix)` gives the `tableData` of an
/// earlier spot of the path.
fn rebuild_line(
    path: &str,
    hero: usize,
    own: &[Seat],
    table_of: &dyn Fn(&str) -> Option<Vec<Seat>>,
) -> Result<Vec<MdaStep>, String> {
    let segs: Vec<&str> = path.split(" / ").map(|s| s.trim()).collect();
    if segs.len() < 2 {
        return Err("спот без названия".into());
    }
    if !segs[0].eq_ignore_ascii_case(POS[hero]) {
        return Err(format!("папка «{}», а герой в tableData — {}", segs[0], POS[hero]));
    }
    // Decisions of the hero: segments after the position folder, without the opponent folder
    // (`HJ / vs LJ / vs LJ 2.5`: `vs LJ` only groups the spots).
    let mut decisions: Vec<(usize, Vec<Actor>)> = Vec::new();
    for (i, seg) in segs.iter().enumerate().skip(1) {
        let is_folder = i == 1 && !seg.eq_ignore_ascii_case("open") && {
            let rest = seg.strip_prefix("vs ").unwrap_or("");
            !rest.is_empty() && !rest.contains(' ')
        };
        if is_folder {
            if i == segs.len() - 1 {
                return Err("это папка, а не спот".into());
            }
            continue;
        }
        decisions.push((i, parse_segment(seg)?));
    }
    let mut steps: Vec<MdaStep> = Vec::new();
    let mut folded = [false; 6];
    let mut allin = [false; 6];
    let mut max = 1.0f64;
    let push_actor = |a: &Actor, table: &[Seat], max: &mut f64, allin: &mut [bool; 6], steps: &mut Vec<MdaStep>| {
        // The size shown is the table's (exact); the decision uses the name's bucket, which is
        // what the site sorted the spot by.
        let tb = table[a.seat].bet;
        let size = if tb > 0.0 { Some(tb) } else { a.size };
        let s = a.size.unwrap_or(tb);
        let act = if a.allin {
            allin[a.seat] = true;
            *max = max.max(tb);
            'A'
        } else if s > *max * RAISE_RATIO {
            *max = s;
            'R'
        } else {
            'C'
        };
        steps.push(MdaStep { pos: POS[a.seat].into(), act: act.to_string(), bb: size.map(|v| (v * 100.0).round() / 100.0), hero: false });
    };
    for (k, (seg_i, actors)) in decisions.iter().enumerate() {
        let prefix = segs[..=*seg_i].join(" / ");
        let owned;
        let table: &[Seat] = if *seg_i == segs.len() - 1 {
            own
        } else {
            owned = table_of(&prefix).ok_or_else(|| format!("нет родительского спота «{prefix}»"))?;
            &owned
        };
        if actors.iter().any(|a| a.seat == hero) {
            return Err(format!("в «{}» среди соперников сам герой", segs[*seg_i]));
        }
        let mut used = vec![false; actors.len()];
        let mut take = |seat: usize| -> Option<Actor> {
            let i = actors.iter().enumerate().position(|(i, a)| a.seat == seat && !used[i])?;
            used[i] = true;
            Some(actors[i].clone())
        };
        if k == 0 {
            // Players before the hero, in table order; the rest have not acted yet.
            for s in 0..hero {
                match take(s) {
                    Some(a) => push_actor(&a, table, &mut max, &mut allin, &mut steps),
                    None => {
                        folded[s] = true;
                        steps.push(MdaStep { pos: POS[s].into(), act: "F".into(), bb: None, hero: false });
                    }
                }
            }
        } else {
            // The hero's previous decision: the hero's bet in this spot.
            let hb = table[hero].bet;
            let act = if hb > max * RAISE_RATIO {
                'R'
            } else if hb + 1e-6 >= max * 0.8 {
                'C'
            } else {
                return Err(format!(
                    "не понять, что сделал герой перед «{}»: ставка {} при ставке к коллу {}",
                    segs[*seg_i],
                    fmt_bb(hb),
                    fmt_bb(max)
                ));
            };
            if act == 'R' {
                max = max.max(hb);
            }
            steps.push(MdaStep { pos: POS[hero].into(), act: act.to_string(), bb: Some((hb * 100.0).round() / 100.0), hero: true });
            for j in 1..6 {
                let s = (hero + j) % 6;
                if folded[s] || allin[s] {
                    continue;
                }
                match take(s) {
                    Some(a) => push_actor(&a, table, &mut max, &mut allin, &mut steps),
                    None => {
                        folded[s] = true;
                        steps.push(MdaStep { pos: POS[s].into(), act: "F".into(), bb: None, hero: false });
                    }
                }
            }
        }
        if let Some(i) = used.iter().position(|u| !u) {
            return Err(format!(
                "в «{}» {} не может действовать (уже сфолдил, олл-ин или ходит после героя)",
                segs[*seg_i],
                POS[actors[i].seat]
            ));
        }
    }
    Ok(steps)
}

fn line_keys(hero: usize, steps: &[MdaStep]) -> (String, String, String) {
    let seat = |p: &str| POS.iter().position(|x| *x == p).unwrap_or(9);
    let tok = |s: &MdaStep, allin_apart: bool| {
        let a = if s.act == "A" && !allin_apart { "R" } else { s.act.as_str() };
        format!("{}:{a}", seat(&s.pos))
    };
    let key = steps.iter().map(|s| tok(s, false)).collect::<Vec<_>>().join("/");
    let mkey = steps.iter().map(|s| tok(s, true)).collect::<Vec<_>>().join("/");
    let line_key = steps
        .iter()
        .map(|s| match (s.act.as_str(), s.bb) {
            ("R" | "A", Some(b)) => format!("{}:R{}", seat(&s.pos), fmt_bb(b)),
            _ => tok(s, false),
        })
        .collect::<Vec<_>>()
        .join("/");
    (format!("{}|{key}", POS[hero]), format!("{}|{mkey}", POS[hero]), line_key)
}

struct Palette {
    /// Actions of the spot without Fold: kind and label.
    actions: Vec<(char, String)>,
    /// Colour id -> (action index, frequency 0..1).
    entries: HashMap<i64, Vec<(usize, f32)>>,
}

fn parse_palette(d: &Value) -> Result<Palette, String> {
    let pal = d.get("colorsEntity").and_then(|v| v.as_array()).ok_or("нет палитры (colorsEntity)")?;
    let hex = |c: &Value| c.get("color").and_then(|v| v.as_str()).unwrap_or("").trim().to_ascii_lowercase();
    let colors = |e: &Value| e.get("colors").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    // Base colours: one colour, a capitalised label (`Call`, `Raise 10`); mixes are lower case.
    let mut base: Vec<(char, String)> = Vec::new();
    let mut by_hex: HashMap<String, char> = HashMap::new();
    for e in pal {
        let hint = e.get("hint").and_then(|v| v.as_str()).unwrap_or("").trim();
        let cs = colors(e);
        if cs.len() == 1 && hint.chars().next().is_some_and(|c| c.is_uppercase()) {
            if let Some(k) = kind_of_hint(hint).filter(|k| *k != 'F') {
                by_hex.entry(hex(&cs[0])).or_insert(k);
                if !base.iter().any(|b| b.0 == k) {
                    base.push((k, hint.to_string()));
                }
            }
        }
    }
    let mut raw: HashMap<i64, Vec<(char, f32)>> = HashMap::new();
    for e in pal {
        let Some(id) = e.get("id").and_then(|v| v.as_i64()) else { continue };
        let hint = e.get("hint").and_then(|v| v.as_str()).unwrap_or("");
        let words: Vec<&str> = hint.split('+').map(|w| w.trim()).collect();
        let mut v = Vec::new();
        for (i, c) in colors(e).iter().enumerate() {
            let freq = c.get("frequency").and_then(|x| x.as_f64()).unwrap_or(0.0);
            let k = by_hex
                .get(&hex(c))
                .copied()
                .or_else(|| words.get(i).and_then(|w| kind_of_hint(w)))
                .filter(|k| *k != 'F');
            match k {
                Some(k) => v.push((k, (freq / 100.0) as f32)),
                None => return Err(format!("цвет {} («{hint}») не соответствует ни одному действию", hex(c))),
            }
        }
        raw.insert(id, v);
    }
    // Actions: the base ones, plus any kind a mix uses without a base colour.
    let mut kinds: Vec<char> = base.iter().map(|b| b.0).collect();
    for v in raw.values() {
        for (k, _) in v {
            if !kinds.contains(k) {
                kinds.push(*k);
            }
        }
    }
    kinds.sort_by_key(|k| KIND_ORDER.iter().position(|x| x == k));
    let actions: Vec<(char, String)> = kinds
        .iter()
        .map(|k| {
            let label = base.iter().find(|b| b.0 == *k).map(|b| b.1.clone()).unwrap_or_else(|| default_label(*k).into());
            (*k, label)
        })
        .collect();
    let entries: HashMap<i64, Vec<(usize, f32)>> = raw
        .into_iter()
        .map(|(id, v)| (id, v.into_iter().map(|(k, f)| (kinds.iter().position(|x| *x == k).unwrap_or(0), f)).collect()))
        .collect();
    Ok(Palette { actions, entries })
}

fn label_size(label: &str) -> Option<f64> {
    label.split_whitespace().find_map(|w| w.parse::<f64>().ok())
}

fn parse_spot(
    path: &str,
    level: u8,
    d: &Value,
    table_of: &dyn Fn(&str) -> Option<Vec<Seat>>,
) -> Result<MdaSpot, String> {
    let (own, hero) = parse_table(d)?;
    let line = rebuild_line(path, hero, &own, table_of)?;
    let (key, mkey, line_key) = line_keys(hero, &line);
    let pal = parse_palette(d)?;
    if pal.actions.is_empty() {
        return Err("в палитре нет действий".into());
    }
    let na = pal.actions.len() + 1;
    let cells = d.get("cells").and_then(|v| v.as_array()).ok_or("нет ячеек чарта (cells)")?;
    if cells.len() != 169 {
        return Err(format!("в чарте {} ячеек вместо 169", cells.len()));
    }
    let info = d.get("handsInfo");
    let per_hand = info.and_then(|i| i.get("positions")).and_then(|v| v.as_object());
    let mut hands = BTreeMap::new();
    let mut tot = vec![0.0f64; na];
    let mut reach = 0.0f64;
    let mut seen = HashSet::new();
    for c in cells {
        let pid = c.get("positionId").and_then(|v| v.as_u64()).ok_or("ячейка без positionId")?;
        if pid > 168 || !seen.insert(pid) {
            return Err(format!("ячейка {pid} вне матрицы или повторяется"));
        }
        let (row, col) = ((pid / 13) as u8, (pid % 13) as u8);
        let label = hand_label(row, col, col < row);
        let w = (c.get("limit").and_then(|v| v.as_f64()).unwrap_or(0.0) / 100.0).clamp(0.0, 1.0);
        let mut f = vec![0.0f32; na];
        let checked = c.get("checked").and_then(|v| v.as_bool()).unwrap_or(false);
        let color = c.get("colorId").and_then(|v| v.as_i64());
        match (checked, color) {
            (true, Some(id)) => {
                let e = pal
                    .entries
                    .get(&id)
                    .ok_or_else(|| format!("ячейка {label} ссылается на несуществующий цвет {id}"))?;
                for (i, fr) in e {
                    f[*i] += *fr;
                }
                let played: f32 = f.iter().sum();
                f[na - 1] = (1.0 - played).max(0.0);
            }
            (true, None) => return Err(format!("отмеченная ячейка {label} без цвета")),
            // Not painted: the part of the hand that reaches the spot folds.
            _ => f[na - 1] = 1.0,
        }
        let n = per_hand.and_then(|m| m.get(&pid.to_string())).and_then(|v| MdaCounts::from_value(Some(v)));
        let cw = combos(&label) * w;
        reach += cw;
        for (i, x) in f.iter().enumerate() {
            tot[i] += cw * *x as f64;
        }
        if w > 0.0 || n.as_ref().is_some_and(|n| n.overall > 0) {
            hands.insert(
                label,
                MdaHand {
                    w: w as f32,
                    f: if w > 0.0 { f } else { vec![0.0; na] },
                    n: n.map(|n| [n.check, n.call, n.raise, n.allin, n.fold, n.overall]),
                },
            );
        }
    }
    let round2 = |v: f64| (v * 100.0).round() / 100.0;
    let actions: Vec<MdaAction> = pal
        .actions
        .iter()
        .map(|(k, l)| (k.to_string(), l.clone()))
        .chain(std::iter::once(("F".to_string(), "Fold".to_string())))
        .enumerate()
        .map(|(i, (kind, label))| MdaAction {
            size: if kind == "R" { label_size(&label) } else { None },
            label,
            kind,
            combos: round2(tot[i]),
            pct: round2(100.0 * tot[i] / ALL_COMBOS),
            share: if reach > 0.0 { round2(100.0 * tot[i] / reach) } else { 0.0 },
        })
        .collect();
    let sample = MdaCounts::from_value(info.and_then(|i| i.get("totalHands"))).unwrap_or_default();
    let showdowns = MdaCounts::from_value(info.and_then(|i| i.get("totalShowdowns")));
    let name = d
        .get("name")
        .and_then(|v| v.as_str())
        .map(String::from)
        .unwrap_or_else(|| path.rsplit(" / ").next().unwrap_or(path).to_string());
    Ok(MdaSpot {
        id: d.get("uuid").and_then(|v| v.as_str()).unwrap_or(path).to_string(),
        path: path.to_string(),
        name,
        level,
        hero: POS[hero].into(),
        key,
        mkey,
        line_key,
        line,
        actions,
        reach: round2(reach),
        tree_sizes: Vec::new(),
        sample,
        showdowns,
        hands,
    })
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Parses an MDA export. Spots that cannot be read are listed in `issues`, never dropped silently.
pub fn parse_mda(bytes: &[u8], source_file: &str) -> Result<MdaSet, String> {
    let v: Value = serde_json::from_slice(bytes).map_err(|e| format!("это не JSON: {e}"))?;
    let ranges = v
        .get("ranges")
        .and_then(|r| r.as_array())
        .ok_or("в файле нет ranges — это не выгрузка MDA FreeBetRange")?;
    let filters = v.get("filters").cloned().unwrap_or(Value::Null);
    let fs = |k: &str| filters.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
    let player_type = fs("player-type");
    // Spots by the site's range id: two spots can share a path (see `MdaSpot::path`).
    struct Raw<'a> {
        path: String,
        level: u8,
        d: &'a Value,
        /// Ids of the folders and ranges above, nearest first.
        parents: Vec<String>,
    }
    let mut raws: HashMap<String, Raw> = HashMap::new();
    let mut by_path: HashMap<String, Vec<String>> = HashMap::new();
    let mut issues = Vec::new();
    let mut loaded: Vec<String> = Vec::new();
    for r in ranges {
        let Some(p) = r.get("path").and_then(|x| x.as_str()) else {
            issues.push(MdaIssue { path: "?".into(), reason: "спот без пути (path)".into() });
            continue;
        };
        let level = r.get("level").and_then(|x| x.as_u64()).unwrap_or(p.split(" / ").count() as u64) as u8;
        let Some(d) = r.get("data").filter(|d| d.is_object()) else {
            issues.push(MdaIssue { path: p.into(), reason: "нет данных спота".into() });
            continue;
        };
        let id = d.get("uuid").and_then(|x| x.as_str()).map(String::from).unwrap_or_else(|| format!("path:{p}"));
        let parents = d
            .get("parents")
            .and_then(|x| x.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default();
        if raws.insert(id.clone(), Raw { path: p.to_string(), level, d, parents }).is_some() {
            issues.push(MdaIssue { path: p.into(), reason: "спот повторяется в файле — взят последний".into() });
        } else {
            loaded.push(id.clone());
            by_path.entry(p.to_string()).or_default().push(id);
        }
    }
    // The order of the site's tree, then ranges the tree does not list.
    let mut order: Vec<String> = Vec::new();
    if let Some(t) = v.get("tree").and_then(|t| t.as_array()) {
        for n in t.iter().filter(|n| n.get("type").and_then(|x| x.as_str()) == Some("range")) {
            let id = n.get("uuid").and_then(|x| x.as_str()).unwrap_or("");
            let p = n.get("path").and_then(|x| x.as_str()).unwrap_or("?");
            if raws.contains_key(id) {
                if !order.iter().any(|o| o == id) {
                    order.push(id.to_string());
                }
            } else {
                issues.push(MdaIssue { path: p.into(), reason: "спот есть в дереве, но не выгружен".into() });
            }
        }
    }
    let mut rest: Vec<&String> = loaded.iter().filter(|id| !order.contains(*id)).collect();
    rest.sort_by(|a, b| raws[*a].path.cmp(&raws[*b].path));
    let rest: Vec<String> = rest.into_iter().cloned().collect();
    order.extend(rest);
    let mut spots: Vec<MdaSpot> = Vec::new();
    // Range id of each spot read, with its parent range id.
    let mut parent_of: HashMap<String, Option<String>> = HashMap::new();
    let mut list_name = String::new();
    for id in &order {
        let raw = &raws[id];
        if list_name.is_empty() {
            list_name = raw.d.get("listName").and_then(|x| x.as_str()).unwrap_or("").to_string();
        }
        let depth = raw.path.split(" / ").count();
        // An earlier spot of the path: `parents` holds the ids nearest first; by path only when
        // the path names one spot.
        let table_of = |prefix: &str| -> Option<Vec<Seat>> {
            let up = depth.checked_sub(prefix.split(" / ").count())?;
            let pid = raw.parents.get(up.checked_sub(1)?).filter(|pid| raws.get(*pid).is_some_and(|r| r.path == prefix));
            let pid = pid.cloned().or_else(|| match by_path.get(prefix).map(|v| v.as_slice()) {
                Some([one]) => Some(one.clone()),
                _ => None,
            })?;
            parse_table(raws.get(&pid)?.d).ok().map(|t| t.0)
        };
        match parse_spot(&raw.path, raw.level, raw.d, &table_of) {
            Ok(mut sp) => {
                sp.id = id.clone();
                parent_of.insert(id.clone(), raw.parents.first().filter(|p| raws.contains_key(*p)).cloned());
                spots.push(sp);
            }
            Err(reason) => issues.push(MdaIssue { path: raw.path.clone(), reason }),
        }
    }
    disambiguate_paths(&mut spots, &parent_of);
    if spots.is_empty() {
        return Err(match issues.first() {
            Some(i) => format!("ни один спот не прочитан: {} — {}", i.path, i.reason),
            None => "в файле нет спотов".into(),
        });
    }
    fill_tree_sizes(&mut spots);
    let identity = format!(
        "{}|{}|{}|{}|{}|{}",
        fs("list-id"),
        player_type,
        fs("limit"),
        fs("table-size"),
        fs("ante"),
        fs("rooms")
    );
    let meta = MdaSetMeta {
        id: format!("{:x}", seahash(identity.as_bytes())),
        name: if player_type.is_empty() { source_file.to_string() } else { player_type_name(&player_type) },
        player_type,
        limit: fs("limit"),
        table_size: fs("table-size"),
        ante: fs("ante"),
        rooms: fs("rooms"),
        list_name,
        saved_at: v.get("saved_at").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        imported_at: now_secs(),
        source_file: source_file.to_string(),
        spots: spots.len(),
        unrecognized: issues.len(),
    };
    Ok(MdaSet { meta, spots, issues })
}

/// Spots the site gives one path get the hero's previous action in their name (`vs BB AI (HJ 1)`),
/// and spots below a renamed one follow its path.
fn disambiguate_paths(spots: &mut [MdaSpot], parent_of: &HashMap<String, Option<String>>) {
    let mut groups: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, s) in spots.iter().enumerate() {
        groups.entry(s.path.clone()).or_default().push(i);
    }
    let mut renamed: HashMap<String, String> = HashMap::new();
    for idx in groups.values().filter(|v| v.len() > 1) {
        let mut used: HashSet<String> = HashSet::new();
        for (n, &i) in idx.iter().enumerate() {
            let s = &spots[i];
            let tag = s
                .line
                .iter()
                .rev()
                .find(|st| st.hero)
                .map(|st| format!("{} {}", st.pos, st.bb.map(fmt_bb).unwrap_or_else(|| st.act.clone())))
                .unwrap_or_else(|| s.line_key.clone());
            let mut name = format!("{} ({tag})", s.name);
            if !used.insert(name.clone()) {
                name = format!("{} ({tag}, {})", s.name, n + 1);
                used.insert(name.clone());
            }
            renamed.insert(s.id.clone(), name);
        }
    }
    if renamed.is_empty() {
        return;
    }
    // New path of a spot: its parent range's path (renamed or not) and its own name.
    let by_id: HashMap<String, usize> = spots.iter().enumerate().map(|(i, s)| (s.id.clone(), i)).collect();
    fn new_path(
        i: usize,
        spots: &[MdaSpot],
        by_id: &HashMap<String, usize>,
        parent_of: &HashMap<String, Option<String>>,
        renamed: &HashMap<String, String>,
        depth: usize,
    ) -> String {
        let s = &spots[i];
        let (prefix, own) = s.path.rsplit_once(" / ").unwrap_or(("", s.path.as_str()));
        let own = renamed.get(&s.id).map(|x| x.as_str()).unwrap_or(own);
        let prefix = match parent_of.get(&s.id).cloned().flatten().and_then(|p| by_id.get(&p).copied()) {
            Some(pi) if depth < 8 => new_path(pi, spots, by_id, parent_of, renamed, depth + 1),
            _ => prefix.to_string(),
        };
        if prefix.is_empty() {
            own.to_string()
        } else {
            format!("{prefix} / {own}")
        }
    }
    let paths: Vec<String> = (0..spots.len()).map(|i| new_path(i, spots, &by_id, parent_of, &renamed, 0)).collect();
    for (s, p) in spots.iter_mut().zip(paths) {
        if let Some(n) = renamed.get(&s.id) {
            s.name = n.clone();
        }
        s.path = p;
    }
}

/// Raise sizes of the hero in the spots right below each spot.
fn fill_tree_sizes(spots: &mut [MdaSpot]) {
    let mut by_parent: HashMap<String, Vec<f64>> = HashMap::new();
    for s in spots.iter() {
        let Some((parent, _)) = s.path.rsplit_once(" / ") else { continue };
        // The hero's last own step is the decision taken in the parent spot.
        if let Some(st) = s.line.iter().rev().find(|st| st.hero) {
            if st.act == "R" {
                if let Some(b) = st.bb {
                    let v = by_parent.entry(parent.to_string()).or_default();
                    if !v.iter().any(|x| (x - b).abs() < 0.05) {
                        v.push(b);
                    }
                }
            }
        }
    }
    for s in spots.iter_mut() {
        if let Some(mut v) = by_parent.remove(&s.path) {
            v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            s.tree_sizes = v;
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Matching spots of two sets
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MdaMatch {
    /// Path of the spot in the other set.
    pub path: String,
    /// The same spot (same line by action type); otherwise the nearest parent that exists there.
    pub exact: bool,
}

fn raise_sizes(s: &MdaSpot) -> Vec<f64> {
    s.line.iter().filter(|st| st.act == "R").map(|st| st.bb.unwrap_or(1.0).max(0.1)).collect()
}

fn size_distance(a: &MdaSpot, b: &MdaSpot) -> f64 {
    let (x, y) = (raise_sizes(a), raise_sizes(b));
    if x.len() != y.len() {
        return 1e6;
    }
    x.iter().zip(&y).map(|(p, q)| (p / q).ln().abs()).sum::<f64>() + if a.name == b.name { 0.0 } else { 1e-3 }
}

/// The spot of `dst` that is `path` of `src`: the same hero and line by action type (all-ins
/// apart) with the nearest sizes; if `dst` has no such spot, the same for the nearest parent;
/// at the top, the first spot of the hero in the same opponent folder, then of the hero.
pub fn match_spot(src: &MdaSet, path: &str, dst: &MdaSet) -> Option<MdaMatch> {
    let mut cur = path.to_string();
    loop {
        if let Some(s) = src.spots.iter().find(|s| s.path == cur) {
            let best = dst
                .spots
                .iter()
                .filter(|d| d.mkey == s.mkey)
                .min_by(|a, b| size_distance(s, a).partial_cmp(&size_distance(s, b)).unwrap_or(std::cmp::Ordering::Equal));
            if let Some(b) = best {
                return Some(MdaMatch { path: b.path.clone(), exact: cur == path });
            }
        }
        match cur.rsplit_once(" / ") {
            Some((p, _)) => cur = p.to_string(),
            None => break,
        }
    }
    let segs: Vec<&str> = path.split(" / ").collect();
    for depth in (1..=segs.len().min(2)).rev() {
        let prefix = format!("{} / ", segs[..depth].join(" / "));
        if let Some(d) = dst.spots.iter().find(|d| d.path.starts_with(&prefix)) {
            return Some(MdaMatch { path: d.path.clone(), exact: false });
        }
    }
    None
}

// ---------------------------------------------------------------------------------------------
// Comparing with a GTO template
// ---------------------------------------------------------------------------------------------

/// A raise to at least this share of the template's stack is an all-in (the 100 bb packs write a
/// shove as `R100`, and their largest non-all-in raise is under 30 bb).
pub const GTO_ALLIN_SHARE: f64 = 0.9;
/// The stack of a template is its largest raise; below this a template has no all-ins at all.
const GTO_MIN_STACK_BB: f64 = 40.0;

/// Effective stack of a solver template, bb: its largest raise-to (in a line or an action).
pub fn template_stack(t: &GtoTemplate) -> Option<f64> {
    let mut max = 0.0f64;
    for n in &t.nodes {
        for (_, act, size) in gto_line_steps(&n.line) {
            if act == 'R' {
                max = max.max(size.unwrap_or(0.0));
            }
        }
        for s in n.sizes.iter().flatten() {
            max = max.max(*s);
        }
    }
    (max >= GTO_MIN_STACK_BB).then_some(max)
}

fn is_allin_size(size: Option<f64>, stack: Option<f64>) -> bool {
    matches!((size, stack), (Some(s), Some(st)) if s >= st * GTO_ALLIN_SHARE)
}

/// `0:R2.5/1:F` -> (seat, action, size).
fn gto_line_steps(line: &str) -> Vec<(usize, char, Option<f64>)> {
    line.split('/')
        .filter(|t| !t.is_empty())
        .map(|t| {
            let (p, a) = t.split_once(':').unwrap_or((t, ""));
            let act = a.chars().next().unwrap_or('?');
            let size = a.get(act.len_utf8()..).and_then(|x| x.parse::<f64>().ok());
            (p.parse().unwrap_or(9), act, size)
        })
        .collect()
}

/// Why a spot has no node of the template.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GtoMiss {
    /// `no_node`: the template has no node with the spot's line; `allin`: it has the line, but a
    /// step that is an all-in on one side is a raise on the other; `taken`: the node is the one of
    /// another spot of the set with the same line and nearer sizes (`other_path`).
    pub code: &'static str,
    /// `allin`: the step that differs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pos: Option<String>,
    /// `allin`: the step's size in the field's line and in the template's line, bb.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field_bb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gto_bb: Option<f64>,
    /// `allin`: the field's step is the all-in (else the template's is).
    #[serde(skip_serializing_if = "is_false")]
    pub field_allin: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub other_path: Option<String>,
}

impl GtoMiss {
    fn code(code: &'static str) -> Self {
        GtoMiss { code, pos: None, field_bb: None, gto_bb: None, field_allin: false, other_path: None }
    }
}

/// The first step where the spot and the node disagree on an all-in (lines of one key).
fn allin_conflict(spot: &MdaSpot, node: &GtoNode, stack: Option<f64>) -> Option<GtoMiss> {
    let steps = gto_line_steps(&node.line);
    for (s, (seat, act, size)) in spot.line.iter().zip(steps) {
        let g = act == 'R' && is_allin_size(size, stack);
        let f = s.act == "A";
        if f != g {
            return Some(GtoMiss {
                pos: Some(POS.get(seat).copied().unwrap_or(s.pos.as_str()).to_string()),
                field_bb: s.bb,
                gto_bb: size,
                field_allin: f,
                ..GtoMiss::code("allin")
            });
        }
    }
    None
}

/// Log distance between the raise sizes of a spot's line and a node's line (all-ins left out).
fn gto_size_distance(spot: &MdaSpot, node: &GtoNode, stack: Option<f64>) -> f64 {
    let steps = gto_line_steps(&node.line);
    spot.line
        .iter()
        .zip(steps)
        .filter(|(s, (_, act, size))| s.act == "R" && *act == 'R' && !is_allin_size(*size, stack))
        .map(|(s, (_, _, size))| (s.bb.unwrap_or(1.0).max(0.1) / size.unwrap_or(1.0).max(0.1)).ln().abs())
        .sum()
}

/// The node of `t` for every spot of `set`, or why there is none.
///
/// A node is a spot's when the key (hero and line by action type) is the same and every step is an
/// all-in on both sides or on neither: the template writes a shove as a raise to the stack
/// (`R100`), so of the field's spots "vs HJ 8" and "vs HJ AI" (one key) at most one gets it. Spots
/// of the set with the same line all-ins included (other sizes) share one node: it goes to the
/// one with the nearest raise sizes, the others are `taken`. No node is ever replaced by a near one.
pub fn gto_matches<'a>(set: &MdaSet, t: &'a GtoTemplate) -> Vec<Result<&'a GtoNode, GtoMiss>> {
    let stack = template_stack(t);
    let mut by_key: HashMap<&str, Vec<&GtoNode>> = HashMap::new();
    for n in &t.nodes {
        by_key.entry(n.key.as_str()).or_default().push(n);
    }
    // Candidate node of each spot (the nearest of the nodes agreeing on all-ins).
    let first: Vec<Result<&GtoNode, GtoMiss>> = set
        .spots
        .iter()
        .map(|s| {
            let nodes = by_key.get(s.key.as_str()).ok_or_else(|| GtoMiss::code("no_node"))?;
            let ok: Vec<&GtoNode> = nodes.iter().copied().filter(|n| allin_conflict(s, n, stack).is_none()).collect();
            ok.into_iter()
                .min_by(|a, b| {
                    gto_size_distance(s, a, stack)
                        .partial_cmp(&gto_size_distance(s, b, stack))
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .ok_or_else(|| allin_conflict(s, nodes[0], stack).unwrap_or_else(|| GtoMiss::code("no_node")))
        })
        .collect();
    // One node, one spot: the nearest sizes win, the first in the tree on a tie.
    let mut owner: HashMap<*const GtoNode, usize> = HashMap::new();
    for (i, r) in first.iter().enumerate() {
        let Ok(n) = r else { continue };
        let d = gto_size_distance(&set.spots[i], n, stack);
        owner
            .entry(*n as *const GtoNode)
            .and_modify(|o| {
                if d < gto_size_distance(&set.spots[*o], n, stack) - 1e-9 {
                    *o = i;
                }
            })
            .or_insert(i);
    }
    first
        .into_iter()
        .enumerate()
        .map(|(i, r)| {
            let n = r?;
            match owner.get(&(n as *const GtoNode)) {
                Some(&o) if o != i => Err(GtoMiss { other_path: Some(set.spots[o].path.clone()), ..GtoMiss::code("taken") }),
                _ => Ok(n),
            }
        })
        .collect()
}

/// A hand of a GTO node in the order of [`GtoSide::actions`] (fold last).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GtoSideHand {
    pub w: f32,
    pub f: Vec<f32>,
    /// EV of each action, bb (fold 0); empty for a node entered by hand (no EV there).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub ev: Vec<f32>,
}

/// A GTO node in the shape of an MDA spot, to be drawn by the same chart and legend: actions in
/// the MDA order (check, call, raise, all-in, fold last), a raise to the stack as `All-in`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GtoSide {
    /// The pack's folder and node name, `LJ / Open / vs HJ 8`.
    pub path: String,
    pub hero: String,
    pub key: String,
    /// The pack's line with sizes.
    pub line_key: String,
    pub line: Vec<MdaStep>,
    pub actions: Vec<MdaAction>,
    pub reach: f64,
    pub hands: BTreeMap<String, GtoSideHand>,
    /// A node entered by hand (see [`ManualNode`]), shown instead of the template's.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manual: Option<ManualMeta>,
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

pub fn gto_side(node: &GtoNode, stack: Option<f64>) -> GtoSide {
    // Kind of each node action; then the MDA order.
    let kinds: Vec<char> = node
        .kinds
        .iter()
        .zip(&node.sizes)
        .map(|(k, s)| match k.as_str() {
            "R" if is_allin_size(*s, stack) => 'A',
            "R" => 'R',
            "C" => 'C',
            "X" => 'X',
            _ => 'F',
        })
        .collect();
    let rank = |k: char| KIND_ORDER.iter().position(|x| *x == k).unwrap_or(KIND_ORDER.len());
    let mut order: Vec<usize> = (0..kinds.len()).collect();
    order.sort_by_key(|&i| (rank(kinds[i]), i));
    let mut tot = vec![0.0f64; order.len()];
    let mut reach = 0.0f64;
    let mut hands = BTreeMap::new();
    for (label, h) in &node.hands {
        if !(h.w > 0.0) {
            continue;
        }
        let f: Vec<f32> = order.iter().map(|&i| h.f.get(i).copied().unwrap_or(0.0)).collect();
        let ev: Vec<f32> = order.iter().map(|&i| h.ev.get(i).copied().unwrap_or(0.0)).collect();
        let cw = combos(label) * h.w as f64;
        reach += cw;
        for (j, x) in f.iter().enumerate() {
            tot[j] += cw * *x as f64;
        }
        hands.insert(label.clone(), GtoSideHand { w: h.w, f, ev });
    }
    let actions = order
        .iter()
        .enumerate()
        .map(|(j, &i)| {
            let kind = kinds[i];
            MdaAction {
                label: if kind == 'A' { "All-in".into() } else { node.actions[i].clone() },
                kind: kind.to_string(),
                size: if kind == 'R' || kind == 'A' { node.sizes.get(i).copied().flatten() } else { None },
                combos: round2(tot[j]),
                pct: round2(100.0 * tot[j] / ALL_COMBOS),
                share: if reach > 0.0 { round2(100.0 * tot[j] / reach) } else { 0.0 },
            }
        })
        .collect();
    let hero_seat = POS.iter().position(|p| *p == node.hero);
    let mut max = 1.0f64;
    let line = gto_line_steps(&node.line)
        .into_iter()
        .map(|(seat, act, size)| {
            let act = match act {
                'R' if is_allin_size(size, stack) => 'A',
                'R' => 'R',
                'C' | 'X' => act,
                _ => 'F',
            };
            let bb = match act {
                'R' | 'A' => {
                    max = max.max(size.unwrap_or(max));
                    size
                }
                'C' => Some(max),
                _ => None,
            };
            MdaStep {
                pos: POS.get(seat).copied().unwrap_or("?").to_string(),
                act: act.to_string(),
                bb,
                hero: Some(seat) == hero_seat,
            }
        })
        .collect();
    GtoSide {
        path: if node.path.is_empty() { node.name.clone() } else { format!("{} / {}", node.path, node.name) },
        hero: node.hero.clone(),
        key: node.key.clone(),
        line_key: node.line.clone(),
        line,
        actions,
        reach: round2(reach),
        hands,
        manual: None,
    }
}

/// One action type of the spot on both sides, % of the combos reaching the spot.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GtoDiffRow {
    /// `F` fold, `C` call (and check), `R` raise (and all-in).
    pub kind: &'static str,
    pub field: f64,
    pub gto: f64,
    /// `field - gto`, percentage points.
    pub diff: f64,
}

/// Where the field leaves GTO in a spot: shares of the spot (the two ranges reaching it differ).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GtoDiff {
    pub field_reach: f64,
    pub gto_reach: f64,
    pub rows: Vec<GtoDiffRow>,
}

fn diff_group(kind: &str) -> &'static str {
    match kind {
        "F" => "F",
        "C" | "X" => "C",
        _ => "R",
    }
}

/// Fold / call / raise (all-in in) as a share of the spot on each side; a type neither side has
/// is left out.
pub fn gto_diff(spot: &MdaSpot, gto: &GtoSide) -> GtoDiff {
    let shares = |acts: &[MdaAction], reach: f64, g: &str| -> Option<f64> {
        let v: Vec<&MdaAction> = acts.iter().filter(|a| diff_group(&a.kind) == g).collect();
        if v.is_empty() {
            return None;
        }
        Some(if reach > 0.0 { 100.0 * v.iter().map(|a| a.combos).sum::<f64>() / reach } else { 0.0 })
    };
    let rows = ["F", "C", "R"]
        .into_iter()
        .filter_map(|g| {
            let f = shares(&spot.actions, spot.reach, g);
            let o = shares(&gto.actions, gto.reach, g);
            if f.is_none() && o.is_none() {
                return None;
            }
            let (f, o) = (f.unwrap_or(0.0), o.unwrap_or(0.0));
            Some(GtoDiffRow { kind: g, field: round2(f), gto: round2(o), diff: round2(f - o) })
        })
        .collect();
    GtoDiff { field_reach: spot.reach, gto_reach: gto.reach, rows }
}

// ---------------------------------------------------------------------------------------------
// GTO nodes entered by hand
// ---------------------------------------------------------------------------------------------
//
// Where the solver template has no node (5-bet all-ins, cold calls...), the user pastes the ranges
// of a spot's actions from another solver as text (the tab's parser, `ui/src/utils/mdaRangeText.ts`,
// turns them into weights). A manual node is stored apart from the sets in the global config
// (index `mda_manuals_v1`, records `mda_manual_{id}` via [`encode_manual`] / [`decode_manual`]) and
// is bound to spots by `mkey` (hero and line, all-ins apart), so one node serves every player type.
// Spots of a set that share an `mkey` (other raise sizes) are told apart by the sizes of the line:
// a node goes to the spot of the set nearest to the line it was entered for, and a spot takes the
// nearest of the nodes that chose it; the others have none there. A manual node is shown instead
// of the template's.

pub const MANUAL_INDEX: &str = "mda_manuals_v1";
/// Version of a manual node record (`mda_manual_{id}`, see [`encode_manual`]).
pub const MANUAL_FORMAT: u32 = 1;
/// Sum of the weights of a hand allowed over 1 (float noise; the form scales rounding to 1 itself).
const MANUAL_SUM_TOL: f64 = 1e-3;
/// Texts kept for editing (each field), bytes.
const MANUAL_TEXT_LIMIT: usize = 200_000;

fn manual_setting(id: &str) -> String {
    format!("mda_manual_{id}")
}

/// The texts the node was made from, kept for editing (`pass` is Call or Check).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ManualTexts {
    #[serde(default)]
    pub fold: String,
    #[serde(default)]
    pub pass: String,
    #[serde(default)]
    pub raise: String,
    #[serde(default)]
    pub allin: String,
    #[serde(default)]
    pub range: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ManualAction {
    /// `C`, `X`, `R`, `A` or `F` (fold last).
    pub kind: String,
    /// Raise size, bb (a raise only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<f64>,
}

/// A GTO node entered by hand for a spot of the MDA tree.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ManualNode {
    pub id: String,
    /// What spots it is bound to (see the section comment).
    pub mkey: String,
    pub key: String,
    pub hero: String,
    /// The line of the spot it was entered for (sizes tell apart spots of one `mkey`).
    pub line: Vec<MdaStep>,
    pub line_key: String,
    /// Where it was entered: the set's name and id, the spot's path.
    pub origin_set: String,
    pub origin_set_id: String,
    pub origin_path: String,
    /// Where the ranges come from (`GTO Wizard, NL50 100bb`).
    #[serde(default)]
    pub note: String,
    /// Actions in the MDA order (check/call, raise, all-in), fold last.
    pub actions: Vec<ManualAction>,
    /// Hand -> absolute weight of each action (the share of the hand that reaches the spot and
    /// takes it); their sum is the share reaching the spot.
    pub hands: BTreeMap<String, Vec<f32>>,
    #[serde(default)]
    pub texts: ManualTexts,
    /// Fold was taken as "every hand reaches the spot" minus the actions.
    #[serde(default)]
    pub all_reach: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

/// A manual node without its hands: what the tab lists and marks.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ManualMeta {
    pub id: String,
    pub mkey: String,
    pub line_key: String,
    pub hero: String,
    pub origin_set: String,
    pub origin_set_id: String,
    pub origin_path: String,
    pub note: String,
    pub created_at: i64,
    pub updated_at: i64,
}

impl ManualNode {
    pub fn meta(&self) -> ManualMeta {
        ManualMeta {
            id: self.id.clone(),
            mkey: self.mkey.clone(),
            line_key: self.line_key.clone(),
            hero: self.hero.clone(),
            origin_set: self.origin_set.clone(),
            origin_set_id: self.origin_set_id.clone(),
            origin_path: self.origin_path.clone(),
            note: self.note.clone(),
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

/// A manual node record that cannot be read: what the tab shows, with a way to delete it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ManualBroken {
    pub id: String,
    pub message: String,
    /// The spot it was entered for, when that much can still be read.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_set: Option<String>,
}

fn manual_label(a: &ManualAction) -> String {
    match a.kind.as_str() {
        "C" => "Call".into(),
        "X" => "Check".into(),
        "R" => a.size.map(|s| format!("Raise {}", fmt_bb(s))).unwrap_or_else(|| "Raise".into()),
        "A" => "All-in".into(),
        _ => "Fold".into(),
    }
}

/// Checks a node before it is stored: actions, hands, weights (the error names the hand).
pub fn check_manual(n: &ManualNode) -> Result<(), String> {
    if n.actions.last().map(|a| a.kind.as_str()) != Some("F") {
        return Err("последним действием должен быть Fold".into());
    }
    let mut kinds = HashSet::new();
    for a in &n.actions {
        if !["C", "X", "R", "A", "F"].contains(&a.kind.as_str()) {
            return Err(format!("неизвестное действие «{}»", a.kind));
        }
        if !kinds.insert(a.kind.as_str()) {
            return Err(format!("действие «{}» задано дважды", a.kind));
        }
        if let Some(s) = a.size {
            if a.kind != "R" || !(s.is_finite() && s > 0.0 && s <= 1000.0) {
                return Err(format!("размер {s} bb у действия «{}» не годится", a.kind));
            }
        }
    }
    if n.actions.len() < 2 {
        return Err("нужно хотя бы одно действие, кроме фолда".into());
    }
    if !POS.contains(&n.hero.as_str()) || n.mkey.is_empty() {
        return Err("у узла нет спота (героя и линии)".into());
    }
    let classes: HashSet<String> = (0..13u8).flat_map(|r| (0..13u8).map(move |c| hand_label(r, c, c < r))).collect();
    let mut reach = 0.0;
    for (h, ws) in &n.hands {
        if !classes.contains(h) {
            return Err(format!("«{h}» — не рука"));
        }
        if ws.len() != n.actions.len() {
            return Err(format!("{h}: {} весов на {} действий", ws.len(), n.actions.len()));
        }
        let mut sum = 0.0f64;
        for w in ws {
            if !(w.is_finite() && (0.0..=1.0).contains(w)) {
                return Err(format!("{h}: вес {w} вне 0–1"));
            }
            sum += *w as f64;
        }
        if sum > 1.0 + MANUAL_SUM_TOL {
            return Err(format!("{h}: сумма весов {:.3} больше 1", sum));
        }
        reach += combos(h) * sum;
    }
    if reach <= 0.0 {
        return Err("до спота не доходит ни одной руки".into());
    }
    let t = &n.texts;
    if [&t.fold, &t.pass, &t.raise, &t.allin, &t.range, &n.note].iter().any(|x| x.len() > MANUAL_TEXT_LIMIT) {
        return Err("текст слишком длинный".into());
    }
    Ok(())
}

/// Log distance between the raise sizes of two lines of one `mkey` (all-ins left out).
fn line_distance(a: &[MdaStep], b: &[MdaStep]) -> f64 {
    let sizes = |l: &[MdaStep]| l.iter().filter(|s| s.act == "R").map(|s| s.bb.unwrap_or(1.0).max(0.1)).collect::<Vec<_>>();
    let (x, y) = (sizes(a), sizes(b));
    if x.len() != y.len() {
        return 1e6;
    }
    x.iter().zip(&y).map(|(p, q)| (p / q).ln().abs()).sum()
}

/// The manual node of every spot of `set` (index into `nodes`), see the section comment.
pub fn manual_matches(set: &MdaSet, nodes: &[ManualNode]) -> Vec<Option<usize>> {
    // Distance of a node to a spot; the spot it was entered for comes first on a tie.
    let dist = |n: &ManualNode, s: &MdaSpot| {
        line_distance(&n.line, &s.line) + if n.origin_set_id == set.meta.id && n.origin_path == s.path { 0.0 } else { 1e-6 }
    };
    let mut by_mkey: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, s) in set.spots.iter().enumerate() {
        by_mkey.entry(s.mkey.as_str()).or_default().push(i);
    }
    let mut out: Vec<Option<(usize, f64)>> = vec![None; set.spots.len()];
    for (j, n) in nodes.iter().enumerate() {
        let Some(cands) = by_mkey.get(n.mkey.as_str()) else { continue };
        let Some((i, d)) = cands
            .iter()
            .map(|&i| (i, dist(n, &set.spots[i])))
            .min_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
        else {
            continue;
        };
        // The spot takes the nearest node; on a tie the one changed last.
        let better = match out[i] {
            None => true,
            Some((k, dk)) => d < dk - 1e-9 || ((d - dk).abs() <= 1e-9 && n.updated_at > nodes[k].updated_at),
        };
        if better {
            out[i] = Some((j, d));
        }
    }
    out.into_iter().map(|x| x.map(|(j, _)| j)).collect()
}

/// A manual node in the shape of a GTO side (no EV).
pub fn manual_side(n: &ManualNode) -> GtoSide {
    let na = n.actions.len();
    let mut tot = vec![0.0f64; na];
    let mut reach = 0.0f64;
    let mut hands = BTreeMap::new();
    for (label, ws) in &n.hands {
        let w: f64 = ws.iter().map(|x| *x as f64).sum();
        if w <= 0.0 {
            continue;
        }
        let c = combos(label);
        reach += c * w;
        for (i, x) in ws.iter().enumerate().take(na) {
            tot[i] += c * *x as f64;
        }
        let f = (0..na).map(|i| (ws.get(i).copied().unwrap_or(0.0) as f64 / w) as f32).collect();
        hands.insert(label.clone(), GtoSideHand { w: w.min(1.0) as f32, f, ev: Vec::new() });
    }
    let actions = n
        .actions
        .iter()
        .enumerate()
        .map(|(i, a)| MdaAction {
            label: manual_label(a),
            kind: a.kind.clone(),
            size: if a.kind == "R" { a.size } else { None },
            combos: round2(tot[i]),
            pct: round2(100.0 * tot[i] / ALL_COMBOS),
            share: if reach > 0.0 { round2(100.0 * tot[i] / reach) } else { 0.0 },
        })
        .collect();
    GtoSide {
        path: n.origin_path.clone(),
        hero: n.hero.clone(),
        key: n.key.clone(),
        line_key: n.line_key.clone(),
        line: n.line.clone(),
        actions,
        reach: round2(reach),
        hands,
        manual: Some(n.meta()),
    }
}

#[derive(Serialize)]
struct StoredManualOut<'a> {
    format: u32,
    node: &'a ManualNode,
}

#[derive(Deserialize)]
struct StoredManualIn {
    format: u32,
    node: ManualNode,
}

/// The config record of a manual node: `{"format": 1, "node": {..}}`.
pub fn encode_manual(n: &ManualNode) -> Result<String, String> {
    serde_json::to_string(&StoredManualOut { format: MANUAL_FORMAT, node: n }).map_err(|e| e.to_string())
}

/// Reads a record written by [`encode_manual`]; the error says why it cannot be read.
pub fn decode_manual(raw: &str) -> Result<ManualNode, String> {
    #[derive(Deserialize)]
    struct Head {
        #[serde(default)]
        format: Option<u32>,
    }
    match serde_json::from_str::<StoredManualIn>(raw) {
        Ok(s) if s.format == MANUAL_FORMAT => match check_manual(&s.node) {
            Ok(()) => Ok(s.node),
            Err(e) => Err(format!("в записи ошибка: {e}")),
        },
        Ok(s) => Err(format!("запись в формате {}, а эта версия читает формат {MANUAL_FORMAT}", s.format)),
        Err(e) => Err(match serde_json::from_str::<Head>(raw) {
            Ok(Head { format: Some(f) }) if f != MANUAL_FORMAT => {
                format!("запись в формате {f}, а эта версия читает формат {MANUAL_FORMAT}")
            }
            _ => format!("запись повреждена ({e})"),
        }),
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ManualIndex {
    #[serde(default)]
    ids: Vec<String>,
}

fn manual_ids(state: &AppState) -> Vec<String> {
    let raw = state.global_config.lock().ok().and_then(|cfg| cfg.get_setting(MANUAL_INDEX).ok().flatten());
    let Some(raw) = raw else { return Vec::new() };
    match serde_json::from_str::<ManualIndex>(&raw) {
        Ok(idx) => idx.ids,
        Err(e) => {
            // Never lose the nodes to a broken index: they are listed again from their records.
            tracing::warn!("MDA manual index {MANUAL_INDEX} unreadable ({e}), rebuilt from the records");
            let all = state.global_config.lock().ok().and_then(|cfg| cfg.list_settings().ok()).unwrap_or_default();
            all.into_iter().filter_map(|(k, _)| k.strip_prefix("mda_manual_").map(String::from)).collect()
        }
    }
}

fn save_manual_ids(state: &AppState, ids: Vec<String>) -> ApiResult<()> {
    let raw = serde_json::to_string(&ManualIndex { ids }).map_err(|e| ApiError::internal(e.to_string()))?;
    state
        .global_config
        .lock()
        .map_err(|_| ApiError::internal("config lock poisoned"))?
        .set_setting(MANUAL_INDEX, &raw)?;
    Ok(())
}

fn read_manual(state: &AppState, id: &str) -> ApiResult<Result<ManualNode, ManualBroken>> {
    let raw = state
        .global_config
        .lock()
        .map_err(|_| ApiError::internal("config lock poisoned"))?
        .get_setting(&manual_setting(id))?;
    let Some(raw) = raw else {
        return Ok(Err(ManualBroken { id: id.into(), message: "записи нет в конфиге".into(), origin_path: None, origin_set: None }));
    };
    Ok(decode_manual(&raw).map_err(|message| {
        // What can still be read of a broken record names the spot.
        let v: Option<Value> = serde_json::from_str(&raw).ok();
        let field = |k: &str| v.as_ref().and_then(|v| v.get("node")).and_then(|n| n.get(k)).and_then(|x| x.as_str()).map(String::from);
        ManualBroken { id: id.into(), message, origin_path: field("origin_path"), origin_set: field("origin_set") }
    }))
}

/// Every manual node (never cached: they are few and small), and the records that cannot be read.
pub fn load_manuals(state: &AppState) -> ApiResult<(Vec<ManualNode>, Vec<ManualBroken>)> {
    let mut ok = Vec::new();
    let mut bad = Vec::new();
    for id in manual_ids(state) {
        match read_manual(state, &id)? {
            Ok(n) => ok.push(n),
            Err(b) => bad.push(b),
        }
    }
    Ok((ok, bad))
}

// ---------------------------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------------------------

fn set_cache() -> &'static Mutex<HashMap<String, Arc<MdaSet>>> {
    static C: OnceLock<Mutex<HashMap<String, Arc<MdaSet>>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Serialize)]
struct StoredSetOut<'a> {
    format: u32,
    meta: &'a MdaSetMeta,
    spots: &'a [MdaSpot],
    issues: &'a [MdaIssue],
}

#[derive(Deserialize)]
struct StoredSetIn {
    format: u32,
    meta: MdaSetMeta,
    spots: Vec<MdaSpot>,
    #[serde(default)]
    issues: Vec<MdaIssue>,
}

/// The config record of a set: `{"format": 2, "meta": {..}, "spots": [..], "issues": [..]}`.
pub fn encode_set(s: &MdaSet) -> Result<String, String> {
    serde_json::to_string(&StoredSetOut { format: SET_FORMAT, meta: &s.meta, spots: &s.spots, issues: &s.issues })
        .map_err(|e| e.to_string())
}

/// Reads a record written by [`encode_set`]; the error says why it cannot be read.
pub fn decode_set(raw: &str) -> Result<MdaSet, String> {
    #[derive(Deserialize)]
    struct Head {
        #[serde(default)]
        format: Option<u32>,
    }
    match serde_json::from_str::<StoredSetIn>(raw) {
        Ok(s) if s.format == SET_FORMAT => Ok(MdaSet { meta: s.meta, spots: s.spots, issues: s.issues }),
        Ok(s) => Err(format!("запись в формате {}, а эта версия читает формат {SET_FORMAT}", s.format)),
        Err(e) => Err(match serde_json::from_str::<Head>(raw) {
            Ok(Head { format: None }) => "набор сохранён первой сборкой вкладки, которая записывала наборы в нечитаемом виде".into(),
            Ok(Head { format: Some(f) }) if f != SET_FORMAT => {
                format!("запись в формате {f}, а эта версия читает формат {SET_FORMAT}")
            }
            _ => format!("запись повреждена ({e})"),
        }),
    }
}

fn unreadable(state: &AppState, id: &str, why: &str) -> ApiError {
    let name = load_index(state).sets.into_iter().find(|m| m.id == id).map(|m| m.name);
    let name = name.map(|n| format!("«{n}» ")).unwrap_or_default();
    ApiError::with_status(
        axum::http::StatusCode::UNPROCESSABLE_ENTITY,
        UNREADABLE_CODE,
        format!("Набор MDA {name}не читается: {why}. Импортируйте его файл заново или удалите набор."),
    )
}

fn load_index(state: &AppState) -> MdaIndex {
    let raw = state.global_config.lock().ok().and_then(|cfg| cfg.get_setting(SETTING_INDEX).ok().flatten());
    let Some(raw) = raw else { return MdaIndex::default() };
    match serde_json::from_str(&raw) {
        Ok(idx) => idx,
        Err(e) => {
            // Never lose the sets to a broken index: they are listed again from their records.
            tracing::warn!("MDA index {SETTING_INDEX} unreadable ({e}), rebuilt from the set records");
            rebuild_index(state)
        }
    }
}

/// The index from the set records themselves (only those that can be read).
fn rebuild_index(state: &AppState) -> MdaIndex {
    let all = state.global_config.lock().ok().and_then(|cfg| cfg.list_settings().ok()).unwrap_or_default();
    let sets = all
        .iter()
        .filter(|(k, _)| k.starts_with("mda_set_"))
        .filter_map(|(_, v)| decode_set(v).ok().map(|s| s.meta))
        .collect();
    MdaIndex { sets }
}

fn save_index(state: &AppState, idx: &MdaIndex) -> ApiResult<()> {
    let raw = serde_json::to_string(idx).map_err(|e| ApiError::internal(e.to_string()))?;
    state
        .global_config
        .lock()
        .map_err(|_| ApiError::internal("config lock poisoned"))?
        .set_setting(SETTING_INDEX, &raw)?;
    Ok(())
}

/// An MDA set by id (the parsed copy is kept in memory). A set the index lists but whose record is
/// missing or cannot be read is an [`UNREADABLE_CODE`] error (422), an unknown id is 404.
pub fn load_set(state: &AppState, id: &str) -> ApiResult<Arc<MdaSet>> {
    if let Some(s) = set_cache().lock().ok().and_then(|c| c.get(id).cloned()) {
        return Ok(s);
    }
    let raw = state
        .global_config
        .lock()
        .map_err(|_| ApiError::internal("config lock poisoned"))?
        .get_setting(&set_setting(id))?;
    let Some(raw) = raw else {
        if load_index(state).sets.iter().any(|m| m.id == id) {
            return Err(unreadable(state, id, "его записи нет в конфиге"));
        }
        return Err(ApiError::not_found(format!("MDA set {id} not found")));
    };
    let s = decode_set(&raw).map_err(|why| unreadable(state, id, &why))?;
    let s = Arc::new(s);
    if let Ok(mut c) = set_cache().lock() {
        c.insert(id.to_string(), s.clone());
    }
    Ok(s)
}

/// All imported sets, regs first.
pub fn list_set_metas(state: &AppState) -> Vec<MdaSetMeta> {
    let mut v = load_index(state).sets;
    v.sort_by(|a, b| {
        (a.limit.as_str(), a.table_size.as_str(), a.ante.as_str(), type_rank(&a.player_type))
            .cmp(&(b.limit.as_str(), b.table_size.as_str(), b.ante.as_str(), type_rank(&b.player_type)))
    });
    v
}

// ---------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route(
            "/mda/sets",
            get(list_sets)
                .post(import_set)
                .layer(axum::extract::DefaultBodyLimit::max(IMPORT_BODY_LIMIT)),
        )
        .route("/mda/sets/{id}", axum::routing::delete(delete_set))
        .route("/mda/sets/{id}/tree", get(get_tree))
        .route("/mda/sets/{id}/spot", get(get_spot))
        .route("/mda/match", get(match_handler))
        .route("/mda/gto/coverage", get(gto_coverage_handler))
        .route("/mda/gto/spot", get(gto_spot_handler))
        .route("/mda/manual", get(list_manual).post(save_manual))
        .route("/mda/manual/{id}", get(get_manual).delete(delete_manual))
}

#[derive(Debug, Clone, Serialize)]
pub struct MdaImportInfo {
    pub id: String,
    pub name: String,
    pub spots: usize,
    /// A set of the same pool and player type was there and has been replaced.
    pub replaced: bool,
    pub issues: Vec<MdaIssue>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MdaSetsResponse {
    pub sets: Vec<MdaSetMeta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub imported: Option<MdaImportInfo>,
}

pub async fn list_sets(State(state): State<Arc<AppState>>) -> ApiResult<Json<MdaSetsResponse>> {
    Ok(Json(MdaSetsResponse { sets: list_set_metas(&state), imported: None }))
}

#[derive(Debug, Deserialize)]
pub struct ImportRequest {
    pub file_name: String,
    /// File bytes, base64.
    pub data_b64: String,
}

pub async fn import_set(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ImportRequest>,
) -> ApiResult<Json<MdaSetsResponse>> {
    use base64::Engine as _;
    let (set, raw) = tokio::task::spawn_blocking(move || -> ApiResult<(MdaSet, String)> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(req.data_b64.trim())
            .map_err(|e| ApiError::bad_request(format!("base64: {e}")))?;
        let s = parse_mda(&bytes, &req.file_name).map_err(ApiError::bad_request)?;
        let raw = encode_set(&s).map_err(ApiError::internal)?;
        Ok((s, raw))
    })
    .await
    .map_err(|e| ApiError::internal(format!("MDA import task: {e}")))??;
    state
        .global_config
        .lock()
        .map_err(|_| ApiError::internal("config lock poisoned"))?
        .set_setting(&set_setting(&set.meta.id), &raw)?;
    let mut idx = load_index(&state);
    let replaced = idx.sets.iter().any(|m| m.id == set.meta.id);
    idx.sets.retain(|m| m.id != set.meta.id);
    idx.sets.push(set.meta.clone());
    save_index(&state, &idx)?;
    let info = MdaImportInfo {
        id: set.meta.id.clone(),
        name: set.meta.name.clone(),
        spots: set.spots.len(),
        replaced,
        issues: set.issues.clone(),
    };
    if let Ok(mut c) = set_cache().lock() {
        c.insert(set.meta.id.clone(), Arc::new(set));
    }
    Ok(Json(MdaSetsResponse { sets: list_set_metas(&state), imported: Some(info) }))
}

pub async fn delete_set(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
) -> ApiResult<Json<MdaSetsResponse>> {
    let mut idx = load_index(&state);
    idx.sets.retain(|m| m.id != id);
    state
        .global_config
        .lock()
        .map_err(|_| ApiError::internal("config lock poisoned"))?
        .delete_setting(&set_setting(&id))?;
    save_index(&state, &idx)?;
    if let Ok(mut c) = set_cache().lock() {
        c.remove(&id);
    }
    Ok(Json(MdaSetsResponse { sets: list_set_metas(&state), imported: None }))
}

/// A spot of the tree: everything but the hands.
#[derive(Debug, Clone, Serialize)]
pub struct MdaSpotHead<'a> {
    pub path: &'a str,
    pub name: &'a str,
    pub level: u8,
    pub hero: &'a str,
    pub key: &'a str,
    pub mkey: &'a str,
    pub line: &'a [MdaStep],
    pub actions: &'a [MdaAction],
    pub reach: f64,
    pub sample: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct MdaTree<'a> {
    pub meta: &'a MdaSetMeta,
    pub spots: Vec<MdaSpotHead<'a>>,
    pub issues: &'a [MdaIssue],
}

pub async fn get_tree(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
) -> ApiResult<Json<Value>> {
    let s = load_set(&state, &id)?;
    let tree = MdaTree {
        meta: &s.meta,
        spots: s
            .spots
            .iter()
            .map(|p| MdaSpotHead {
                path: &p.path,
                name: &p.name,
                level: p.level,
                hero: &p.hero,
                key: &p.key,
                mkey: &p.mkey,
                line: &p.line,
                actions: &p.actions,
                reach: p.reach,
                sample: p.sample.overall,
            })
            .collect(),
        issues: &s.issues,
    };
    Ok(Json(serde_json::to_value(&tree).map_err(|e| ApiError::internal(e.to_string()))?))
}

#[derive(Debug, Deserialize)]
pub struct SpotQuery {
    pub path: String,
}

pub async fn get_spot(
    State(state): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
    Query(q): Query<SpotQuery>,
) -> ApiResult<Json<MdaSpot>> {
    let s = load_set(&state, &id)?;
    let spot = s
        .spots
        .iter()
        .find(|p| p.path == q.path)
        .ok_or_else(|| ApiError::not_found(format!("spot «{}» not found", q.path)))?;
    Ok(Json(spot.clone()))
}

#[derive(Debug, Deserialize)]
pub struct MatchQuery {
    pub from: String,
    pub to: String,
    pub path: String,
}

pub async fn match_handler(
    State(state): State<Arc<AppState>>,
    Query(q): Query<MatchQuery>,
) -> ApiResult<Json<Option<MdaMatch>>> {
    let src = load_set(&state, &q.from)?;
    let dst = load_set(&state, &q.to)?;
    Ok(Json(match_spot(&src, &q.path, &dst)))
}

/// A solver template by id; a chart template is refused (it has no 6-max cash nodes).
fn solver_template(state: &AppState, id: &str) -> ApiResult<Arc<GtoTemplate>> {
    let t = load_template(state, id)?;
    if t.kind == KIND_CHART {
        return Err(ApiError::bad_request(format!("«{}» — чартовый шаблон, а сравнивать можно только с солверным (GTO)", t.name)));
    }
    Ok(t)
}

#[derive(Debug, Deserialize)]
pub struct GtoQuery {
    pub set: String,
    pub template: String,
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct GtoCoverage {
    pub template_id: String,
    pub template_name: String,
    /// Spots of the set that have a GTO node: of the template or entered by hand.
    pub paths: Vec<String>,
    /// Of `paths`, the spots whose node is entered by hand (it is shown instead of the template's).
    pub manual_paths: Vec<String>,
}

pub async fn gto_coverage_handler(
    State(state): State<Arc<AppState>>,
    Query(q): Query<GtoQuery>,
) -> ApiResult<Json<GtoCoverage>> {
    let set = load_set(&state, &q.set)?;
    let t = solver_template(&state, &q.template)?;
    let (manual, _) = load_manuals(&state)?;
    let mm = manual_matches(&set, &manual);
    let mut paths = Vec::new();
    let mut manual_paths = Vec::new();
    for ((s, m), man) in set.spots.iter().zip(gto_matches(&set, &t)).zip(mm) {
        if man.is_some() {
            manual_paths.push(s.path.clone());
        }
        if man.is_some() || m.is_ok() {
            paths.push(s.path.clone());
        }
    }
    Ok(Json(GtoCoverage { template_id: t.id.clone(), template_name: t.name.clone(), paths, manual_paths }))
}

#[derive(Debug, Clone, Serialize)]
pub struct GtoSpotAnswer {
    pub template_id: String,
    pub template_name: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gto: Option<GtoSide>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diff: Option<GtoDiff>,
    /// Why the template has no node for the spot (also when a manual node is shown instead).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub miss: Option<GtoMiss>,
    /// The template has a node for the spot (hidden when `gto` is a manual node).
    pub template_node: bool,
}

/// The node of the template for a spot of a set (with where the field leaves it), or why there is none.
pub fn gto_spot_answer(set: &MdaSet, path: &str, t: &GtoTemplate) -> Option<GtoSpotAnswer> {
    gto_spot_answer_with(set, path, t, &[])
}

/// [`gto_spot_answer`] where a manual node of the spot is shown instead of the template's.
pub fn gto_spot_answer_with(set: &MdaSet, path: &str, t: &GtoTemplate, manual: &[ManualNode]) -> Option<GtoSpotAnswer> {
    let i = set.spots.iter().position(|s| s.path == path)?;
    let m = gto_matches(set, t).swap_remove(i);
    let man = manual_matches(set, manual)[i];
    let spot = &set.spots[i];
    let template_node = m.is_ok();
    let gto = match (man, &m) {
        (Some(j), _) => Some(manual_side(&manual[j])),
        (None, Ok(n)) => Some(gto_side(n, template_stack(t))),
        (None, Err(_)) => None,
    };
    let diff = gto.as_ref().map(|g| gto_diff(spot, g));
    Some(GtoSpotAnswer {
        template_id: t.id.clone(),
        template_name: t.name.clone(),
        path: path.to_string(),
        gto,
        diff,
        miss: m.err(),
        template_node,
    })
}

pub async fn gto_spot_handler(
    State(state): State<Arc<AppState>>,
    Query(q): Query<GtoQuery>,
) -> ApiResult<Json<GtoSpotAnswer>> {
    let set = load_set(&state, &q.set)?;
    let t = solver_template(&state, &q.template)?;
    let (manual, _) = load_manuals(&state)?;
    let path = q.path.unwrap_or_default();
    gto_spot_answer_with(&set, &path, &t, &manual)
        .map(Json)
        .ok_or_else(|| ApiError::not_found(format!("spot «{path}» not found")))
}

/// Error code of a manual node record that cannot be read: the tab offers to delete it.
pub const MANUAL_UNREADABLE_CODE: &str = "MDA_MANUAL_UNREADABLE";

#[derive(Debug, Clone, Serialize)]
pub struct ManualList {
    pub nodes: Vec<ManualMeta>,
    pub broken: Vec<ManualBroken>,
}

fn manual_list(state: &AppState) -> ApiResult<ManualList> {
    let (ok, broken) = load_manuals(state)?;
    Ok(ManualList { nodes: ok.iter().map(|n| n.meta()).collect(), broken })
}

pub async fn list_manual(State(state): State<Arc<AppState>>) -> ApiResult<Json<ManualList>> {
    Ok(Json(manual_list(&state)?))
}

fn check_manual_id(id: &str) -> ApiResult<()> {
    if id.is_empty() || id.len() > 64 || !id.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(ApiError::bad_request(format!("непонятный id ручного узла «{id}»")));
    }
    Ok(())
}

/// A manual node with its texts (for editing); a record that cannot be read is 422.
pub async fn get_manual(State(state): State<Arc<AppState>>, AxPath(id): AxPath<String>) -> ApiResult<Json<ManualNode>> {
    check_manual_id(&id)?;
    match read_manual(&state, &id)? {
        Ok(n) => Ok(Json(n)),
        Err(b) if manual_ids(&state).contains(&id) => Err(ApiError::with_status(
            axum::http::StatusCode::UNPROCESSABLE_ENTITY,
            MANUAL_UNREADABLE_CODE,
            format!("Ручной узел GTO не читается: {}. Удалите его и задайте заново.", b.message),
        )),
        Err(_) => Err(ApiError::not_found(format!("manual node {id} not found"))),
    }
}

#[derive(Debug, Deserialize)]
pub struct ManualSave {
    /// The node edited; a new one gets an id from the spot's line.
    #[serde(default)]
    pub id: Option<String>,
    /// The set and the spot it is entered for.
    pub set: String,
    pub path: String,
    #[serde(default)]
    pub note: String,
    pub actions: Vec<ManualAction>,
    pub hands: BTreeMap<String, Vec<f32>>,
    #[serde(default)]
    pub texts: ManualTexts,
    #[serde(default)]
    pub all_reach: bool,
}

/// Saves a manual node. An edited node keeps the spot it was entered for; a new one for a spot that
/// already has a node of its own line replaces it.
pub async fn save_manual(State(state): State<Arc<AppState>>, Json(req): Json<ManualSave>) -> ApiResult<Json<ManualMeta>> {
    let set = load_set(&state, &req.set)?;
    let spot = set
        .spots
        .iter()
        .find(|s| s.path == req.path)
        .ok_or_else(|| ApiError::not_found(format!("spot «{}» not found", req.path)))?;
    let id = match &req.id {
        Some(id) => {
            check_manual_id(id)?;
            id.clone()
        }
        None => format!("{:x}", seahash(format!("{}|{}", spot.mkey, spot.line_key).as_bytes())),
    };
    let now = now_secs();
    let mut node = ManualNode {
        id: id.clone(),
        mkey: spot.mkey.clone(),
        key: spot.key.clone(),
        hero: spot.hero.clone(),
        line: spot.line.clone(),
        line_key: spot.line_key.clone(),
        origin_set: set.meta.name.clone(),
        origin_set_id: set.meta.id.clone(),
        origin_path: spot.path.clone(),
        note: req.note.trim().to_string(),
        actions: req.actions,
        hands: req.hands.into_iter().filter(|(_, ws)| ws.iter().any(|w| *w > 0.0)).collect(),
        texts: req.texts,
        all_reach: req.all_reach,
        created_at: now,
        updated_at: now,
    };
    if let Ok(old) = read_manual(&state, &id)? {
        if old.mkey != node.mkey {
            return Err(ApiError::bad_request(format!(
                "ручной узел {id} задан для другой линии ({}), а спот «{}» — {}",
                old.origin_path, spot.path, spot.mkey
            )));
        }
        // An edit keeps where the node was entered (it may be edited from another player type).
        node.line = old.line;
        node.line_key = old.line_key;
        node.key = old.key;
        node.origin_set = old.origin_set;
        node.origin_set_id = old.origin_set_id;
        node.origin_path = old.origin_path;
        node.created_at = old.created_at;
    }
    check_manual(&node).map_err(ApiError::bad_request)?;
    let raw = encode_manual(&node).map_err(ApiError::internal)?;
    state
        .global_config
        .lock()
        .map_err(|_| ApiError::internal("config lock poisoned"))?
        .set_setting(&manual_setting(&id), &raw)?;
    let mut ids = manual_ids(&state);
    if !ids.contains(&id) {
        ids.push(id);
        save_manual_ids(&state, ids)?;
    }
    Ok(Json(node.meta()))
}

pub async fn delete_manual(State(state): State<Arc<AppState>>, AxPath(id): AxPath<String>) -> ApiResult<Json<ManualList>> {
    check_manual_id(&id)?;
    state
        .global_config
        .lock()
        .map_err(|_| ApiError::internal("config lock poisoned"))?
        .delete_setting(&manual_setting(&id))?;
    let ids: Vec<String> = manual_ids(&state).into_iter().filter(|x| *x != id).collect();
    save_manual_ids(&state, ids)?;
    Ok(Json(manual_list(&state)?))
}

// ---------------------------------------------------------------------------------------------
// Tests (synthetic fixtures: no MDA data in the repository)
// ---------------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// positionId of a hand class (ranks 2..A, suited below the diagonal).
    fn pid(h: &str) -> u64 {
        let r = |c: char| "23456789TJQKA".find(c).unwrap() as u64;
        let c: Vec<char> = h.chars().collect();
        let (a, b) = (r(c[0]), r(c[1]));
        match c.get(2) {
            None => a * 13 + a,
            Some('s') => a.max(b) * 13 + a.min(b),
            _ => a.min(b) * 13 + a.max(b),
        }
    }

    fn table(hero: &str, acts: &[(&str, &str, f64)]) -> Value {
        let ps: Vec<Value> = POS
            .iter()
            .enumerate()
            .map(|(i, p)| {
                let (a, b) = acts
                    .iter()
                    .find(|x| x.0 == *p)
                    .map(|x| (x.1, x.2))
                    .unwrap_or(("W", if *p == "SB" { 0.5 } else if *p == "BB" { 1.0 } else { 0.0 }));
                json!({"id": i, "position": p, "activePlayer": *p == hero, "dealer": *p == "BU", "stack": 0, "bet": b, "knockout": 0, "action": a})
            })
            .collect();
        json!({"enabled": true, "numberOfPlayers": 6, "position": 0, "ante": 0, "positions": ps})
    }

    fn base_palette(raise: &str) -> Vec<Value> {
        vec![
            json!({"id": 1, "hint": "Check", "colors": [{"color": "#db970a", "frequency": 100}], "limit": 100}),
            json!({"id": 2, "hint": "Call", "colors": [{"color": "#79a65a", "frequency": 100}], "limit": 100}),
            json!({"id": 3, "hint": raise, "colors": [{"color": "#e55656", "frequency": 100}], "limit": 100}),
            json!({"id": 4, "hint": "All-in", "colors": [{"color": "#992e2e", "frequency": 100}], "limit": 100}),
        ]
    }

    /// A spot: painted cells `(hand, limit, colorId)` and per-hand samples.
    /// Cells not listed reach the spot with `rest` % (100 in an open, 0 deeper).
    fn spot(name: &str, td: Value, pal: Vec<Value>, rest: f64, cells: &[(&str, f64, Option<i64>)], counts: &[(&str, Value)]) -> Value {
        let cl: Vec<Value> = (0..169u64)
            .map(|p| match cells.iter().find(|c| pid(c.0) == p) {
                Some((_, lim, Some(cid))) => json!({"positionId": p, "checked": true, "colorId": cid, "limit": lim}),
                Some((_, lim, None)) => json!({"positionId": p, "checked": false, "colorId": null, "limit": lim}),
                None => json!({"positionId": p, "checked": false, "colorId": null, "limit": rest}),
            })
            .collect();
        let positions: serde_json::Map<String, Value> = counts.iter().map(|(h, v)| (pid(h).to_string(), v.clone())).collect();
        json!({
            "name": name, "uuid": format!("r_{name}"), "rangeKey": name, "listName": "6max test NL0 NoAnte",
            "cells": cl, "colorsEntity": pal, "tableData": td,
            "handsInfo": {"totalHands": {"call": 10, "raise": 20, "all-in": 1, "fold": 69, "overall": 100},
                          "totalShowdowns": {"overall": 7}, "positions": positions}
        })
    }

    /// Three spots of one line (LJ open, vs HJ 3-bet, vs HJ 5-bet) and one broken spot.
    fn fixture(player: &str, three_bet: f64) -> Vec<u8> {
        let open = spot(
            "Open",
            table("LJ", &[]),
            {
                let mut p = base_palette("Raise 3");
                p.push(json!({"id": 5, "hint": "raise + call", "colors": [{"color": "#e55656", "frequency": 75}, {"color": "#79a65a", "frequency": 25}], "limit": 100}));
                p
            },
            100.0,
            // AA all raise, AKs 3/4 raise 1/4 call, AKo half in range raising, 72o folded.
            &[("AA", 100.0, Some(3)), ("AKs", 100.0, Some(5)), ("AKo", 50.0, Some(3)), ("72o", 100.0, None)],
            &[("AA", json!({"raise": 40, "call": 2, "overall": 42})), ("72o", json!({"fold": 3, "overall": 3}))],
        );
        let tb = format!("vs HJ {three_bet}");
        let vs3 = spot(
            &tb,
            table("LJ", &[("LJ", "W", 2.5), ("HJ", "W", three_bet), ("CO", "F", 0.0), ("BU", "F", 0.0), ("SB", "F", 0.5), ("BB", "F", 1.0)]),
            {
                // No check facing a 3-bet: the site's palette has none either.
                let mut p: Vec<Value> = base_palette("Raise 21").into_iter().filter(|e| e["id"] != 1).collect();
                p.push(json!({"id": 6, "hint": "all-in + call", "colors": [{"color": "#992e2e", "frequency": 50}, {"color": "#79a65a", "frequency": 50}], "limit": 100}));
                p
            },
            0.0,
            &[("AA", 100.0, Some(6)), ("AKs", 75.0, Some(2))],
            &[("AA", json!({"all-in": 5, "call": 4, "overall": 9}))],
        );
        let vs5 = spot(
            "vs HJ 40",
            table("LJ", &[("LJ", "W", 21.2), ("HJ", "W", 40.0), ("CO", "F", 0.0), ("BU", "F", 0.0), ("SB", "F", 0.5), ("BB", "F", 1.0)]),
            base_palette("Raise 60"),
            0.0,
            &[("AA", 100.0, Some(4))],
            &[],
        );
        let broken = spot("vs ZZ 3", table("BB", &[]), base_palette("Raise 3"), 0.0, &[], &[]);
        // Two spots the site names alike: the BB shoves over an LJ open and over an LJ limp.
        let shove = |lj: f64, bb: f64, uuid: &str| {
            let mut d = spot(
                "vs BB AI",
                table("LJ", &[("LJ", "W", lj), ("HJ", "F", 0.0), ("CO", "F", 0.0), ("BU", "F", 0.0), ("SB", "F", 0.5), ("BB", "W", bb)]),
                base_palette("Raise 3").into_iter().filter(|e| e["id"] == 2 || e["id"] == 4).collect(),
                0.0,
                &[("AA", 100.0, Some(2))],
                &[],
            );
            d["uuid"] = json!(uuid);
            d["parents"] = json!(["r_Open", "f_LJ"]);
            d
        };
        let ranges = json!([
            {"path": "LJ / Open", "level": 2, "data": open},
            {"path": format!("LJ / Open / {tb}"), "level": 3, "data": vs3},
            {"path": format!("LJ / Open / {tb} / vs HJ 40"), "level": 4, "data": vs5},
            {"path": "LJ / Open / vs BB AI", "level": 3, "data": shove(2.5, 30.0, "r_shove_open")},
            {"path": "LJ / Open / vs BB AI", "level": 3, "data": shove(1.0, 40.0, "r_shove_limp")},
            {"path": "BB / vs ZZ / vs ZZ 3", "level": 3, "data": broken},
        ]);
        let tree = json!([
            {"uuid": "f_LJ", "level": 1, "type": "folder", "name": "LJ", "path": "LJ"},
            {"uuid": "r_Open", "level": 2, "type": "range", "name": "Open", "path": "LJ / Open"},
            {"uuid": format!("r_{tb}"), "level": 3, "type": "range", "name": tb, "path": format!("LJ / Open / {tb}")},
            {"uuid": "r_vs HJ 40", "level": 4, "type": "range", "name": "vs HJ 40", "path": format!("LJ / Open / {tb} / vs HJ 40")},
            {"uuid": "r_shove_open", "level": 3, "type": "range", "name": "vs BB AI", "path": "LJ / Open / vs BB AI"},
            {"uuid": "r_shove_limp", "level": 3, "type": "range", "name": "vs BB AI", "path": "LJ / Open / vs BB AI"},
            {"uuid": "r_missing", "level": 2, "type": "range", "name": "Open", "path": "HJ / Open"},
        ]);
        serde_json::to_vec(&json!({
            "source": "freebetrange.com MDA", "saved_at": "2026-01-01T00:00:00Z",
            "filters": {"rooms": "Euro", "ante": "NoAnte", "player-type": player, "table-size": "6max", "limit": "NL0", "list-id": "x1"},
            "tree": tree, "ranges": ranges
        }))
        .unwrap()
    }

    fn by_label<'a>(s: &'a MdaSpot, l: &str) -> &'a MdaAction {
        s.actions.iter().find(|a| a.label == l).unwrap()
    }

    #[test]
    fn parses_spots_lines_and_combos() {
        let set = parse_mda(&fixture("reg", 8.0), "reg.json").unwrap();
        assert_eq!(set.meta.name, "Reg");
        assert_eq!(set.meta.limit, "NL0");
        assert_eq!(set.meta.list_name, "6max test NL0 NoAnte");
        assert_eq!(set.spots.len(), 5);
        // The broken spot and the tree range without data are reported, not dropped.
        assert_eq!(set.issues.len(), 2, "{:?}", set.issues);
        assert!(set.issues.iter().any(|i| i.path == "HJ / Open" && i.reason.contains("не выгружен")));
        assert!(set.issues.iter().any(|i| i.path == "BB / vs ZZ / vs ZZ 3" && i.reason.contains("ZZ")));

        let open = &set.spots[0];
        assert_eq!(open.path, "LJ / Open");
        assert_eq!(open.hero, "LJ");
        assert_eq!(open.key, "LJ|");
        assert_eq!(
            open.actions.iter().map(|a| a.label.as_str()).collect::<Vec<_>>(),
            ["Check", "Call", "Raise 3", "All-in", "Fold"]
        );
        // AA 6 + AKs 4*0.75 + AKo 12*0.5 = 15 raise; AKs 4*0.25 = 1 call.
        assert_eq!(by_label(open, "Raise 3").combos, 15.0);
        assert_eq!(by_label(open, "Raise 3").size, Some(3.0));
        assert_eq!(by_label(open, "Call").combos, 1.0);
        assert_eq!(by_label(open, "All-in").combos, 0.0);
        // Every hand reaches an open but the half of AKo the chart leaves out.
        assert_eq!(open.reach, 1320.0);
        assert_eq!(by_label(open, "Fold").combos, 1320.0 - 16.0);
        assert_eq!(by_label(open, "Raise 3").pct, (100.0 * 15.0 / 1326.0 * 100.0f64).round() / 100.0);
        let aks = &open.hands["AKs"];
        assert_eq!(aks.w, 1.0);
        assert_eq!(aks.f, vec![0.0, 0.25, 0.75, 0.0, 0.0]);
        assert_eq!(open.hands["AA"].n, Some([0, 2, 40, 0, 0, 42]));
        assert_eq!(open.hands["72o"].f, vec![0.0, 0.0, 0.0, 0.0, 1.0]);
        assert_eq!(open.sample.overall, 100);
        assert_eq!(open.tree_sizes, vec![2.5]);

        let vs3 = &set.spots[1];
        assert_eq!(vs3.key, "LJ|0:R/1:R/2:F/3:F/4:F/5:F");
        assert_eq!(vs3.line_key, "0:R2.5/1:R8/2:F/3:F/4:F/5:F");
        assert_eq!(vs3.line[0], MdaStep { pos: "LJ".into(), act: "R".into(), bb: Some(2.5), hero: true });
        // AA all-in 3 + call 3, AKs (3 of 4 reach) call 3.
        assert_eq!(by_label(vs3, "All-in").combos, 3.0);
        assert_eq!(by_label(vs3, "Call").combos, 6.0);
        assert_eq!(vs3.reach, 9.0);
        assert_eq!(by_label(vs3, "Call").share, 66.67);
        assert_eq!(by_label(vs3, "Fold").combos, 0.0);

        let vs5 = &set.spots[2];
        assert_eq!(vs5.level, 4);
        assert_eq!(vs5.key, "LJ|0:R/1:R/2:F/3:F/4:F/5:F/0:R/1:R");
        assert_eq!(vs5.line_key, "0:R2.5/1:R8/2:F/3:F/4:F/5:F/0:R21.2/1:R40");

        // Spots the site names alike stay two spots, told apart by the hero's previous action.
        let shoves: Vec<&MdaSpot> = set.spots.iter().filter(|s| s.path.starts_with("LJ / Open / vs BB AI")).collect();
        assert_eq!(shoves.len(), 2);
        assert_eq!(shoves[0].path, "LJ / Open / vs BB AI (LJ 2.5)");
        assert_eq!(shoves[0].name, "vs BB AI (LJ 2.5)");
        assert_eq!(shoves[0].id, "r_shove_open");
        assert_eq!(shoves[0].mkey, "LJ|0:R/1:F/2:F/3:F/4:F/5:A");
        assert_eq!(shoves[1].path, "LJ / Open / vs BB AI (LJ 1)");
        assert_eq!(shoves[1].mkey, "LJ|0:C/1:F/2:F/3:F/4:F/5:A");
        assert_eq!(open.tree_sizes, vec![2.5]);
    }

    #[test]
    fn rebuilds_multiway_and_allin_lines() {
        // HJ limps, CO (hero) isolates to 4, BB calls (bucket 3), HJ raises to 10.4.
        let no_parent = |_: &str| -> Option<Vec<Seat>> { None };
        let parent = |p: &str| {
            (p == "CO / vs HJ / vs HJ 1").then(|| {
                parse_table(&json!({"tableData": table("CO", &[("LJ", "F", 0.0), ("HJ", "W", 1.0)])})).unwrap().0
            })
        };
        let (own, hero) = parse_table(&json!({"tableData": table(
            "CO",
            &[("LJ", "W", 0.0), ("HJ", "W", 10.4), ("CO", "W", 4.0), ("BU", "F", 0.0), ("SB", "F", 0.5), ("BB", "W", 4.0)]
        )}))
        .unwrap();
        let line = rebuild_line("CO / vs HJ / vs HJ 1 / vs BB 3 + HJ 10", hero, &own, &parent).unwrap();
        let (key, _, _) = line_keys(hero, &line);
        assert_eq!(key, "CO|0:F/1:C/2:R/3:F/4:F/5:C/1:R");
        assert!(rebuild_line("CO / vs HJ / vs HJ 1 / vs BB 3 + HJ 10", hero, &own, &no_parent)
            .unwrap_err()
            .contains("нет родительского"));
        // BB facing an SB all-in: the all-in is `A` in mkey and `R` in key.
        let (own, hero) = parse_table(&json!({"tableData": table("BB", &[("SB", "W", 8.5)])})).unwrap();
        let line = rebuild_line("BB / vs SB / vs SB AI", hero, &own, &no_parent).unwrap();
        let (key, mkey, _) = line_keys(hero, &line);
        assert_eq!(key, "BB|0:F/1:F/2:F/3:F/4:R");
        assert_eq!(mkey, "BB|0:F/1:F/2:F/3:F/4:A");
        // An opponent named after the hero in the first decision cannot be.
        let (own, hero) = parse_table(&json!({"tableData": table("HJ", &[("CO", "W", 2.5)])})).unwrap();
        assert!(rebuild_line("HJ / vs CO / vs CO 2.5", hero, &own, &no_parent).is_err());
    }

    #[test]
    fn matches_spots_between_sets() {
        let reg = parse_mda(&fixture("reg", 8.0), "reg.json").unwrap();
        let fish = parse_mda(&fixture("fish50", 9.0), "fish.json").unwrap();
        assert_eq!(fish.meta.name, "Fish 50+");
        assert_ne!(reg.meta.id, fish.meta.id);
        // Same line, another 3-bet size.
        assert_eq!(
            match_spot(&reg, "LJ / Open / vs HJ 8", &fish),
            Some(MdaMatch { path: "LJ / Open / vs HJ 9".into(), exact: true })
        );
        assert_eq!(
            match_spot(&reg, "LJ / Open / vs HJ 8 / vs HJ 40", &fish),
            Some(MdaMatch { path: "LJ / Open / vs HJ 9 / vs HJ 40".into(), exact: true })
        );
        // Spots the site names alike match by the hero's own previous action.
        assert_eq!(
            match_spot(&reg, "LJ / Open / vs BB AI (LJ 1)", &fish),
            Some(MdaMatch { path: "LJ / Open / vs BB AI (LJ 1)".into(), exact: true })
        );
        // A spot the other set does not have: its nearest parent.
        let mut thin = fish.clone();
        thin.spots.retain(|s| s.level < 4);
        assert_eq!(
            match_spot(&reg, "LJ / Open / vs HJ 8 / vs HJ 40", &thin),
            Some(MdaMatch { path: "LJ / Open / vs HJ 9".into(), exact: false })
        );
        // Nothing of the hero there.
        assert_eq!(match_spot(&reg, "BB / vs SB / vs SB 3", &fish), None);
    }

    #[test]
    fn reimport_keeps_the_id_and_gto_node_bridge() {
        let a = parse_mda(&fixture("reg", 8.0), "a.json").unwrap();
        let b = parse_mda(&fixture("reg", 8.0), "renamed.json").unwrap();
        assert_eq!(a.meta.id, b.meta.id);
        let n = a.spots[1].to_gto_node();
        assert_eq!(n.key, "LJ|0:R/1:R/2:F/3:F/4:F/5:F");
        assert_eq!(n.actions, ["Fold", "Call", "Raise 21", "All-in"]);
        assert_eq!(n.kinds, ["F", "C", "R", "R"]);
        assert_eq!(n.sizes, [None, None, Some(21.0), Some(100.0)]);
        assert_eq!(n.hands["AA"].f, vec![0.0, 0.5, 0.0, 0.5]);
        assert_eq!(n.reach, 9.0);
    }

    #[test]
    fn rejects_files_that_are_not_mda() {
        assert!(parse_mda(b"{\"a\":1}", "x.json").unwrap_err().contains("ranges"));
        assert!(parse_mda(b"not json", "x.json").is_err());
    }

    #[test]
    fn stored_set_reads_back() {
        let set = parse_mda(&fixture("reg", 8.0), "reg.json").unwrap();
        let raw = encode_set(&set).unwrap();
        let v: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(v["format"], json!(SET_FORMAT));
        assert_eq!(v["meta"]["spots"], json!(set.spots.len()));
        assert_eq!(v["spots"].as_array().map(|a| a.len()), Some(set.spots.len()));
        let back = decode_set(&raw).unwrap();
        assert_eq!(back.meta, set.meta);
        assert_eq!(back.spots, set.spots);
        assert_eq!(back.issues, set.issues);
        assert!(!back.issues.is_empty());

        // The first build's record: the meta flattened next to the spots, two `spots` keys.
        let meta = serde_json::to_string(&set.meta).unwrap();
        let old = format!("{},\"spots\":[],\"issues\":[]}}", meta.trim_end_matches('}'));
        assert!(decode_set(&old).unwrap_err().contains("первой сборкой"), "{}", decode_set(&old).unwrap_err());
        assert!(decode_set("{\"format\":7}").unwrap_err().contains("формате 7"));
        assert!(decode_set("{\"format\":2,\"meta\":1}").unwrap_err().contains("повреждена"));
        assert!(decode_set("not json").unwrap_err().contains("повреждена"));
    }

    #[tokio::test]
    async fn imported_sets_survive_a_restart() {
        use crate::state::ServerConfig;
        use base64::Engine as _;

        let dir = std::env::temp_dir().join(format!("pd_mda_store_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cfg_path = dir.join("config.sqlite");
        let open = || {
            let cfg = ServerConfig { host: "127.0.0.1".into(), port: 0, initial_db: None, ui_dist_dir: None, ..Default::default() };
            AppState::new_with_config_path(cfg, cfg_path.clone()).unwrap()
        };
        let forget = |id: &str| {
            set_cache().lock().unwrap().remove(id);
        };
        let bytes = fixture("reg", 8.0);
        let expected = parse_mda(&bytes, "reg.json").unwrap();
        let id = expected.meta.id.clone();

        let state = open();
        let req = ImportRequest {
            file_name: "reg.json".into(),
            data_b64: base64::engine::general_purpose::STANDARD.encode(&bytes),
        };
        let resp = import_set(State(state.clone()), Json(req)).await.unwrap().0;
        assert_eq!(resp.sets.len(), 1);
        assert_eq!(resp.sets[0].spots, expected.spots.len());
        drop(state);

        // A restart: a new state on the same config, nothing in memory.
        forget(&id);
        let state = open();
        assert_eq!(list_set_metas(&state).len(), 1);
        let back = load_set(&state, &id).unwrap();
        assert_eq!(back.meta.id, expected.meta.id);
        assert_eq!(back.meta.spots, expected.meta.spots);
        assert_eq!(back.spots, expected.spots);
        assert_eq!(back.issues, expected.issues);
        forget(&id);
        let tree = get_tree(State(state.clone()), AxPath(id.clone())).await.unwrap().0;
        assert_eq!(tree["spots"].as_array().unwrap().len(), expected.spots.len());
        let spot = get_spot(State(state.clone()), AxPath(id.clone()), Query(SpotQuery { path: "LJ / Open".into() }))
            .await
            .unwrap()
            .0;
        assert_eq!(&spot, expected.spots.iter().find(|s| s.path == "LJ / Open").unwrap());

        // A broken record: a clear error naming the set, not an empty screen.
        let broken = |raw: &str| {
            state.global_config.lock().unwrap().set_setting(&set_setting(&id), raw).unwrap();
            forget(&id);
            load_set(&state, &id).unwrap_err()
        };
        let e = broken("{\"id\":\"x\",\"spots\":658,\"spots\":[]}");
        assert_eq!((e.status.as_u16(), e.code), (422, UNREADABLE_CODE));
        assert!(e.message.contains("«Reg»") && e.message.contains("первой сборкой"), "{}", e.message);
        assert_eq!(broken("{oops").code, UNREADABLE_CODE);
        state.global_config.lock().unwrap().delete_setting(&set_setting(&id)).unwrap();
        forget(&id);
        assert_eq!(load_set(&state, &id).unwrap_err().code, UNREADABLE_CODE);
        assert_eq!(load_set(&state, "nope").unwrap_err().status.as_u16(), 404);
        // ... and it can be deleted.
        let left = delete_set(State(state.clone()), AxPath(id.clone())).await.unwrap().0;
        assert!(left.sets.is_empty());

        // A broken index is rebuilt from the set records.
        let req = ImportRequest {
            file_name: "reg.json".into(),
            data_b64: base64::engine::general_purpose::STANDARD.encode(&bytes),
        };
        let _ = import_set(State(state.clone()), Json(req)).await.unwrap();
        state.global_config.lock().unwrap().set_setting(SETTING_INDEX, "{broken").unwrap();
        let metas = list_set_metas(&state);
        assert_eq!(metas.len(), 1);
        assert_eq!((&metas[0].id, &metas[0].name, metas[0].spots), (&expected.meta.id, &expected.meta.name, expected.meta.spots));

        forget(&id);
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A GTO node: `(hand, w, f)` in the order of `actions` (fold first), EV = 10 × frequency.
    fn gto_node(hero: &str, line: &str, actions: &[&str], hands: &[(&str, f32, &[f32])]) -> GtoNode {
        let kinds = actions.iter().map(|a| kind_of_hint(a).unwrap().to_string()).collect();
        let sizes = actions.iter().map(|a| label_size(a)).collect();
        let key = format!(
            "{hero}|{}",
            gto_line_steps(line).iter().map(|(p, a, _)| format!("{p}:{a}")).collect::<Vec<_>>().join("/")
        );
        GtoNode {
            key,
            path: format!("{hero} / x"),
            name: "node".into(),
            hero: hero.into(),
            line: line.into(),
            actions: actions.iter().map(|a| a.to_string()).collect(),
            kinds,
            sizes,
            mix: vec![0.0; actions.len()],
            reach: 0.0,
            hands: hands
                .iter()
                .map(|(h, w, f)| (h.to_string(), GtoHand { w: *w, f: f.to_vec(), ev: f.iter().map(|x| x * 10.0).collect() }))
                .collect(),
            chart: None,
        }
    }

    /// LJ open, LJ vs an HJ 3-bet to `hj` (with a hero shove), BB shoving over an LJ open, a BB node.
    fn gto_template(hj: &str) -> GtoTemplate {
        GtoTemplate {
            id: "tst".into(),
            name: "Test 100bb".into(),
            source_file: "t.fbrange2".into(),
            imported_at: 0,
            kind: "gto".into(),
            nodes: vec![
                gto_node("LJ", "", &["Fold", "Raise 2.5"], &[("AA", 1.0, &[0.0, 1.0]), ("AKs", 1.0, &[0.5, 0.5]), ("72o", 1.0, &[1.0, 0.0])]),
                gto_node(
                    "LJ",
                    &format!("0:R2.5/1:R{hj}/2:F/3:F/4:F/5:F"),
                    &["Fold", "Call", "Raise 21.5", "Raise 100"],
                    &[("AA", 1.0, &[0.0, 0.0, 0.25, 0.75]), ("AKs", 1.0, &[0.5, 0.5, 0.0, 0.0]), ("72o", 0.0, &[1.0, 0.0, 0.0, 0.0])],
                ),
                gto_node("LJ", "0:R2.5/1:F/2:F/3:F/4:F/5:R100", &["Fold", "Call"], &[("AA", 1.0, &[0.0, 1.0])]),
                gto_node("BB", "0:F/1:F/2:F/3:R2.5/4:F", &["Fold", "Call", "Raise 13.5"], &[("AA", 1.0, &[0.0, 0.0, 1.0])]),
            ],
            stages: vec![],
            villains: vec![],
            unrecognized: vec![],
        }
    }

    /// The fixture's "vs HJ 8" again under another name, with HJ's 3-bet changed.
    fn with_vs_hj(set: &MdaSet, name: &str, act: &str, bb: f64) -> MdaSet {
        let mut set = set.clone();
        let mut s = set.spots.iter().find(|s| s.path == "LJ / Open / vs HJ 8").unwrap().clone();
        s.path = format!("LJ / Open / {name}");
        s.name = name.into();
        s.line[1].act = act.into();
        s.line[1].bb = Some(bb);
        let (k, mk, lk) = line_keys(0, &s.line);
        (s.key, s.mkey, s.line_key) = (k, mk, lk);
        set.spots.push(s);
        set
    }

    fn matched<'a>(set: &MdaSet, t: &'a GtoTemplate, path: &str) -> Result<&'a GtoNode, GtoMiss> {
        let i = set.spots.iter().position(|s| s.path == path).unwrap();
        gto_matches(set, t).swap_remove(i)
    }

    #[test]
    fn gto_nodes_match_by_key() {
        let set = parse_mda(&fixture("reg", 8.0), "reg.json").unwrap();
        let t = gto_template("8");
        assert_eq!(template_stack(&t), Some(100.0));
        assert_eq!(matched(&set, &t, "LJ / Open").unwrap().key, "LJ|");
        assert_eq!(matched(&set, &t, "LJ / Open / vs HJ 8").unwrap().line, "0:R2.5/1:R8/2:F/3:F/4:F/5:F");
        // The 5-bet spot and the shove over a limp: the template has no such line.
        assert_eq!(matched(&set, &t, "LJ / Open / vs HJ 8 / vs HJ 40").unwrap_err(), GtoMiss::code("no_node"));
        assert_eq!(matched(&set, &t, "LJ / Open / vs BB AI (LJ 1)").unwrap_err().code, "no_node");
        // The BB's shove is `R100` in the template and `A` in the field's line.
        assert_eq!(matched(&set, &t, "LJ / Open / vs BB AI (LJ 2.5)").unwrap().line, "0:R2.5/1:F/2:F/3:F/4:F/5:R100");

        // The node in the shape of a spot: MDA order, the raise to the stack as an all-in.
        let a = gto_spot_answer(&set, "LJ / Open / vs HJ 8", &t).unwrap();
        let g = a.gto.unwrap();
        assert_eq!(g.actions.iter().map(|x| (x.label.as_str(), x.kind.as_str())).collect::<Vec<_>>(), [
            ("Call", "C"),
            ("Raise 21.5", "R"),
            ("All-in", "A"),
            ("Fold", "F")
        ]);
        // AA 6 + AKs 4 reach; AA 1.5 raise + 4.5 all-in, AKs 2 call + 2 fold.
        assert_eq!(g.reach, 10.0);
        assert_eq!(g.actions.iter().map(|x| x.combos).collect::<Vec<_>>(), [2.0, 1.5, 4.5, 2.0]);
        assert_eq!(g.actions[2].share, 45.0);
        assert_eq!(g.actions[2].size, Some(100.0));
        assert_eq!(g.hands["AA"].f, vec![0.0, 0.25, 0.75, 0.0]);
        assert_eq!(g.hands["AA"].ev, vec![0.0, 2.5, 7.5, 0.0]);
        // A hand that does not reach the node is left out.
        assert!(!g.hands.contains_key("72o"));
        assert_eq!(g.line[0], MdaStep { pos: "LJ".into(), act: "R".into(), bb: Some(2.5), hero: true });
        assert_eq!(g.line[1], MdaStep { pos: "HJ".into(), act: "R".into(), bb: Some(8.0), hero: false });
        assert_eq!(g.line[2].act, "F");
        let shove = gto_side(matched(&set, &t, "LJ / Open / vs BB AI (LJ 2.5)").unwrap(), Some(100.0));
        assert_eq!(shove.line[5], MdaStep { pos: "BB".into(), act: "A".into(), bb: Some(100.0), hero: false });
        assert!(gto_spot_answer(&set, "LJ / nope", &t).is_none());
    }

    #[test]
    fn gto_node_goes_to_the_raise_or_to_the_allin() {
        let base = parse_mda(&fixture("reg", 8.0), "reg.json").unwrap();
        let set = with_vs_hj(&base, "vs HJ AI", "A", 100.0);
        let ai = set.spots.last().unwrap();
        assert_eq!(ai.key, "LJ|0:R/1:R/2:F/3:F/4:F/5:F");
        assert_eq!(ai.mkey, "LJ|0:R/1:A/2:F/3:F/4:F/5:F");

        // HJ 3-bets to 8 in the template: the node is the raise's, the all-in has none.
        let t = gto_template("8");
        assert!(matched(&set, &t, "LJ / Open / vs HJ 8").is_ok());
        assert_eq!(
            matched(&set, &t, "LJ / Open / vs HJ AI").unwrap_err(),
            GtoMiss { pos: Some("HJ".into()), field_bb: Some(100.0), gto_bb: Some(8.0), field_allin: true, ..GtoMiss::code("allin") }
        );
        // HJ shoves in the template: the other way round.
        let t = gto_template("100");
        assert_eq!(matched(&set, &t, "LJ / Open / vs HJ AI").unwrap().line, "0:R2.5/1:R100/2:F/3:F/4:F/5:F");
        assert_eq!(
            matched(&set, &t, "LJ / Open / vs HJ 8").unwrap_err(),
            GtoMiss { pos: Some("HJ".into()), field_bb: Some(8.0), gto_bb: Some(100.0), field_allin: false, ..GtoMiss::code("allin") }
        );
        let a = gto_spot_answer(&set, "LJ / Open / vs HJ AI", &t).unwrap();
        assert_eq!(a.gto.unwrap().line[1].act, "A");

        // Two field spots of one line, other sizes: the nearer one gets the node.
        let set = with_vs_hj(&base, "vs HJ 12", "R", 12.0);
        let t = gto_template("11");
        assert!(matched(&set, &t, "LJ / Open / vs HJ 12").is_ok());
        assert_eq!(
            matched(&set, &t, "LJ / Open / vs HJ 8").unwrap_err(),
            GtoMiss { other_path: Some("LJ / Open / vs HJ 12".into()), ..GtoMiss::code("taken") }
        );
        // Without a template stack (no raise of 40 bb or more) nothing is an all-in.
        let mut small = gto_template("8");
        small.nodes.retain(|n| n.line.is_empty());
        small.nodes[0].sizes = vec![None, Some(2.5)];
        assert_eq!(template_stack(&small), None);
        assert!(!is_allin_size(Some(100.0), None));
    }

    #[test]
    fn gto_diff_compares_shares_of_the_spot() {
        let set = parse_mda(&fixture("reg", 8.0), "reg.json").unwrap();
        let t = gto_template("8");
        // Field: reach 9, call 6, all-in 3. GTO: reach 10, fold 2, call 2, raise 1.5 + all-in 4.5.
        let d = gto_spot_answer(&set, "LJ / Open / vs HJ 8", &t).unwrap().diff.unwrap();
        assert_eq!((d.field_reach, d.gto_reach), (9.0, 10.0));
        assert_eq!(
            d.rows,
            vec![
                GtoDiffRow { kind: "F", field: 0.0, gto: 20.0, diff: -20.0 },
                GtoDiffRow { kind: "C", field: 66.67, gto: 20.0, diff: 46.67 },
                GtoDiffRow { kind: "R", field: 33.33, gto: 60.0, diff: -26.67 },
            ]
        );
        // The open: no call in GTO, a little in the field; a type neither side has is left out.
        let open = gto_spot_answer(&set, "LJ / Open", &t).unwrap().diff.unwrap();
        assert_eq!(open.rows.iter().map(|r| r.kind).collect::<Vec<_>>(), ["F", "C", "R"]);
        assert_eq!(open.rows[1].gto, 0.0);
        let shove = gto_spot_answer(&set, "LJ / Open / vs BB AI (LJ 2.5)", &t).unwrap().diff.unwrap();
        assert_eq!(shove.rows.iter().map(|r| r.kind).collect::<Vec<_>>(), ["F", "C", "R"]);
        let mut no_raise = t.clone();
        no_raise.nodes[2].actions = vec!["Fold".into(), "Call".into()];
        let mut field = set.clone();
        let sp = field.spots.iter_mut().find(|s| s.path == "LJ / Open / vs BB AI (LJ 2.5)").unwrap();
        sp.actions.retain(|a| a.kind == "C" || a.kind == "F");
        let d = gto_spot_answer(&field, "LJ / Open / vs BB AI (LJ 2.5)", &no_raise).unwrap().diff.unwrap();
        assert_eq!(d.rows.iter().map(|r| r.kind).collect::<Vec<_>>(), ["F", "C"]);
    }

    #[tokio::test]
    async fn gto_routes_read_the_stored_template() {
        use crate::state::ServerConfig;
        use base64::Engine as _;

        let dir = std::env::temp_dir().join(format!("pd_mda_gto_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = ServerConfig { host: "127.0.0.1".into(), port: 0, initial_db: None, ui_dist_dir: None, ..Default::default() };
        let state = AppState::new_with_config_path(cfg, dir.join("config.sqlite")).unwrap();
        let bytes = fixture("fish35-50", 8.0);
        let req = ImportRequest { file_name: "f.json".into(), data_b64: base64::engine::general_purpose::STANDARD.encode(&bytes) };
        let set_id = import_set(State(state.clone()), Json(req)).await.unwrap().0.imported.unwrap().id;
        let mut t = gto_template("8");
        t.id = format!("mdagtotest{}", std::process::id());
        let mut chart = t.clone();
        chart.id = format!("{}c", t.id);
        chart.kind = KIND_CHART.into();
        for x in [&t, &chart] {
            let raw = serde_json::to_string(x).unwrap();
            state.global_config.lock().unwrap().set_setting(&format!("gto_template_{}", x.id), &raw).unwrap();
        }
        let q = |template: &str, path: Option<&str>| {
            Query(GtoQuery { set: set_id.clone(), template: template.into(), path: path.map(String::from) })
        };
        let cov = gto_coverage_handler(State(state.clone()), q(&t.id, None)).await.unwrap().0;
        assert_eq!(cov.template_name, "Test 100bb");
        assert_eq!(cov.paths, ["LJ / Open", "LJ / Open / vs HJ 8", "LJ / Open / vs BB AI (LJ 2.5)"]);
        let a = gto_spot_handler(State(state.clone()), q(&t.id, Some("LJ / Open / vs HJ 8 / vs HJ 40"))).await.unwrap().0;
        assert!(a.gto.is_none() && a.diff.is_none());
        assert_eq!(a.miss.unwrap().code, "no_node");
        let v = serde_json::to_value(gto_spot_handler(State(state.clone()), q(&t.id, Some("LJ / Open"))).await.unwrap().0).unwrap();
        assert_eq!(v["gto"]["actions"][0]["label"], json!("Raise 2.5"));
        assert!(v.get("miss").is_none());
        assert_eq!(gto_spot_handler(State(state.clone()), q(&t.id, Some("nope"))).await.unwrap_err().status.as_u16(), 404);
        assert_eq!(gto_coverage_handler(State(state.clone()), q(&chart.id, None)).await.unwrap_err().status.as_u16(), 400);
        assert_eq!(gto_coverage_handler(State(state.clone()), q("none", None)).await.unwrap_err().status.as_u16(), 404);
        set_cache().lock().unwrap().remove(&set_id);
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A manual node for a spot of `set`: actions `(kind, size)` (fold last), hands with an absolute
    /// weight per action.
    fn manual_for(set: &MdaSet, path: &str, acts: &[(&str, Option<f64>)], hands: &[(&str, &[f32])]) -> ManualNode {
        let s = set.spots.iter().find(|s| s.path == path).unwrap();
        ManualNode {
            id: format!("{:x}", seahash(format!("{}|{}", s.mkey, s.line_key).as_bytes())),
            mkey: s.mkey.clone(),
            key: s.key.clone(),
            hero: s.hero.clone(),
            line: s.line.clone(),
            line_key: s.line_key.clone(),
            origin_set: set.meta.name.clone(),
            origin_set_id: set.meta.id.clone(),
            origin_path: path.into(),
            note: "test solver".into(),
            actions: acts.iter().map(|(k, size)| ManualAction { kind: k.to_string(), size: *size }).collect(),
            hands: hands.iter().map(|(h, w)| (h.to_string(), w.to_vec())).collect(),
            texts: ManualTexts { fold: "AKs:0.5".into(), ..Default::default() },
            all_reach: false,
            created_at: 1,
            updated_at: 1,
        }
    }

    const CRF: &[(&str, Option<f64>)] = &[("C", None), ("R", Some(21.5)), ("F", None)];

    #[test]
    fn manual_node_reads_back_and_is_checked() {
        let set = parse_mda(&fixture("reg", 8.0), "reg.json").unwrap();
        let n = manual_for(&set, "LJ / Open / vs HJ 8", CRF, &[("AA", &[0.0, 1.0, 0.0]), ("AKs", &[0.5, 0.25, 0.25])]);
        check_manual(&n).unwrap();
        let raw = encode_manual(&n).unwrap();
        let v: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(v["format"], json!(MANUAL_FORMAT));
        assert_eq!(decode_manual(&raw).unwrap(), n);
        assert!(decode_manual("{\"format\":7}").unwrap_err().contains("формате 7"));
        assert!(decode_manual("not json").unwrap_err().contains("повреждена"));
        // A sum over 1, a weight out of 0..1, a class that is no hand: the error names the hand.
        let bad = |hands: &[(&str, &[f32])]| check_manual(&manual_for(&set, "LJ / Open / vs HJ 8", CRF, hands)).unwrap_err();
        assert!(bad(&[("AKs", &[0.5, 0.75, 0.0])]).contains("AKs: сумма весов 1.250"));
        assert!(bad(&[("KK", &[-0.1, 0.5, 0.0])]).contains("KK: вес -0.1"));
        assert!(bad(&[("AKx", &[0.0, 1.0, 0.0])]).contains("AKx"));
        assert!(bad(&[("AA", &[0.0, 1.0])]).contains("2 весов на 3"));
        assert!(bad(&[("AA", &[0.0, 0.0, 0.0])]).contains("ни одной руки"));
        let mut no_fold = n.clone();
        no_fold.actions.pop();
        assert!(check_manual(&no_fold).unwrap_err().contains("Fold"));
        let mut only_fold = n.clone();
        only_fold.actions = vec![ManualAction { kind: "F".into(), size: None }];
        only_fold.hands = [("AA".to_string(), vec![1.0])].into();
        assert!(check_manual(&only_fold).unwrap_err().contains("кроме фолда"));
        // A stored record that does not pass the checks is not read.
        let mut over = n.clone();
        over.hands.insert("QQ".into(), vec![0.6, 0.6, 0.0]);
        let raw = serde_json::to_string(&json!({"format": MANUAL_FORMAT, "node": over})).unwrap();
        assert!(decode_manual(&raw).unwrap_err().contains("QQ"));
    }

    #[test]
    fn manual_nodes_bind_by_mkey_and_line_sizes() {
        let base = parse_mda(&fixture("reg", 8.0), "reg.json").unwrap();
        // Two spots of one mkey: HJ 3-bets to 8 or to 12.
        let set = with_vs_hj(&base, "vs HJ 12", "R", 12.0);
        let at = |set: &MdaSet, nodes: &[ManualNode], path: &str| {
            let i = set.spots.iter().position(|s| s.path == path).unwrap();
            manual_matches(set, nodes)[i].map(|j| nodes[j].origin_path.clone())
        };
        let a = manual_for(&set, "LJ / Open / vs HJ 8", CRF, &[("AA", &[0.0, 1.0, 0.0])]);
        let nodes = vec![a.clone()];
        assert_eq!(at(&set, &nodes, "LJ / Open / vs HJ 8").as_deref(), Some("LJ / Open / vs HJ 8"));
        // The other size has none: the node is not stuck onto a spot it was not entered for.
        assert_eq!(at(&set, &nodes, "LJ / Open / vs HJ 12"), None);
        assert_eq!(at(&set, &nodes, "LJ / Open"), None);
        let mut b = manual_for(&set, "LJ / Open / vs HJ 12", CRF, &[("KK", &[1.0, 0.0, 0.0])]);
        b.updated_at = 2;
        let nodes = vec![a.clone(), b.clone()];
        assert_eq!(at(&set, &nodes, "LJ / Open / vs HJ 8").as_deref(), Some("LJ / Open / vs HJ 8"));
        assert_eq!(at(&set, &nodes, "LJ / Open / vs HJ 12").as_deref(), Some("LJ / Open / vs HJ 12"));
        // Another player type with one such spot (HJ 9): the nearest node.
        let fish = parse_mda(&fixture("fish50", 9.0), "fish.json").unwrap();
        assert_eq!(at(&fish, &nodes, "LJ / Open / vs HJ 9").as_deref(), Some("LJ / Open / vs HJ 8"));
        let fish14 = parse_mda(&fixture("fish50", 14.0), "fish.json").unwrap();
        assert_eq!(at(&fish14, &nodes, "LJ / Open / vs HJ 14").as_deref(), Some("LJ / Open / vs HJ 12"));
        // Deeper spots follow the line, whatever the names.
        let deep = manual_for(&base, "LJ / Open / vs HJ 8 / vs HJ 40", &[("C", None), ("F", None)], &[("AA", &[1.0, 0.0])]);
        assert_eq!(at(&fish, &[deep], "LJ / Open / vs HJ 9 / vs HJ 40").as_deref(), Some("LJ / Open / vs HJ 8 / vs HJ 40"));

        // The node as a GTO side: labels, shares, no EV; the summary against the field.
        let side = manual_side(&manual_for(&set, "LJ / Open / vs HJ 8", CRF, &[("AA", &[0.0, 0.75, 0.25]), ("AKs", &[0.5, 0.0, 0.0])]));
        assert_eq!(side.actions.iter().map(|a| a.label.as_str()).collect::<Vec<_>>(), ["Call", "Raise 21.5", "Fold"]);
        assert_eq!(side.actions[1].size, Some(21.5));
        // AA 6 reach (4.5 raise, 1.5 fold), AKs 2 reach (call).
        assert_eq!(side.reach, 8.0);
        assert_eq!(side.actions.iter().map(|a| a.combos).collect::<Vec<_>>(), [2.0, 4.5, 1.5]);
        assert_eq!(side.actions[1].share, 56.25);
        assert_eq!(side.hands["AKs"].w, 0.5);
        assert_eq!(side.hands["AKs"].f, vec![1.0, 0.0, 0.0]);
        assert!(side.hands["AA"].ev.is_empty());
        let v = serde_json::to_value(&side).unwrap();
        assert!(v["hands"]["AA"].get("ev").is_none());
        assert_eq!(v["manual"]["note"], json!("test solver"));
        let field = set.spots.iter().find(|s| s.path == "LJ / Open / vs HJ 8").unwrap();
        // Field: reach 9, call 6, all-in 3.
        let d = gto_diff(field, &side);
        assert_eq!(
            d.rows,
            vec![
                GtoDiffRow { kind: "F", field: 0.0, gto: 18.75, diff: -18.75 },
                GtoDiffRow { kind: "C", field: 66.67, gto: 25.0, diff: 41.67 },
                GtoDiffRow { kind: "R", field: 33.33, gto: 56.25, diff: -22.92 },
            ]
        );
    }

    #[tokio::test]
    async fn manual_nodes_survive_a_restart_and_win_over_the_template() {
        use crate::state::ServerConfig;
        use base64::Engine as _;

        let dir = std::env::temp_dir().join(format!("pd_mda_manual_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cfg_path = dir.join("config.sqlite");
        let open = || {
            let cfg = ServerConfig { host: "127.0.0.1".into(), port: 0, initial_db: None, ui_dist_dir: None, ..Default::default() };
            AppState::new_with_config_path(cfg, cfg_path.clone()).unwrap()
        };
        let state = open();
        let mut ids = Vec::new();
        for (player, size) in [("reg", 8.0), ("fish35-50", 9.0)] {
            let bytes = fixture(player, size);
            let req = ImportRequest { file_name: format!("{player}.json"), data_b64: base64::engine::general_purpose::STANDARD.encode(&bytes) };
            ids.push(import_set(State(state.clone()), Json(req)).await.unwrap().0.imported.unwrap().id);
        }
        let (reg, fish) = (ids[0].clone(), ids[1].clone());
        let mut t = gto_template("8");
        t.id = format!("mdamantest{}", std::process::id());
        state.global_config.lock().unwrap().set_setting(&format!("gto_template_{}", t.id), &serde_json::to_string(&t).unwrap()).unwrap();
        let forget = || {
            set_cache().lock().unwrap().remove(&reg);
            set_cache().lock().unwrap().remove(&fish);
        };
        let q = |set: &str, path: Option<&str>| Query(GtoQuery { set: set.into(), template: t.id.clone(), path: path.map(String::from) });
        let save = |set: &str, path: &str, id: Option<String>, acts: &[(&str, Option<f64>)], hands: &[(&str, &[f32])]| ManualSave {
            id,
            set: set.into(),
            path: path.into(),
            note: " GTO Wizard, NL50 100bb ".into(),
            actions: acts.iter().map(|(k, size)| ManualAction { kind: k.to_string(), size: *size }).collect(),
            hands: hands.iter().map(|(h, w)| (h.to_string(), w.to_vec())).collect(),
            texts: ManualTexts { pass: "KK:0.5".into(), allin: "AA,KK:0.5".into(), ..Default::default() },
            all_reach: false,
        };
        let deep = "LJ / Open / vs HJ 8 / vs HJ 40";
        let fish_deep = "LJ / Open / vs HJ 9 / vs HJ 40";

        // A spot the template has no node for.
        let a = gto_spot_handler(State(state.clone()), q(&reg, Some(deep))).await.unwrap().0;
        assert!(a.gto.is_none() && !a.template_node);
        let ca = &[("C", None), ("A", None), ("F", None)];
        let meta = save_manual(State(state.clone()), Json(save(&reg, deep, None, ca, &[("AA", &[0.0, 1.0, 0.0]), ("KK", &[0.5, 0.5, 0.0]), ("72o", &[0.0, 0.0, 0.0])])))
            .await
            .unwrap()
            .0;
        assert_eq!((meta.origin_set.as_str(), meta.origin_path.as_str(), meta.note.as_str()), ("Reg", deep, "GTO Wizard, NL50 100bb"));
        let id = meta.id.clone();
        drop(state);

        // A restart: a new state on the same config, nothing in memory.
        forget();
        let state = open();
        let list = list_manual(State(state.clone())).await.unwrap().0;
        assert_eq!(list.nodes.len(), 1);
        assert!(list.broken.is_empty());
        let full = get_manual(State(state.clone()), AxPath(id.clone())).await.unwrap().0;
        assert_eq!(full.texts.allin, "AA,KK:0.5");
        assert!(!full.hands.contains_key("72o"), "hands that do not reach the spot are not stored");
        for (set, path) in [(&reg, deep), (&fish, fish_deep)] {
            let a = gto_spot_handler(State(state.clone()), q(set, Some(path))).await.unwrap().0;
            let g = a.gto.expect("manual node shown");
            assert_eq!(g.manual.as_ref().map(|m| m.id.as_str()), Some(id.as_str()));
            assert_eq!(g.actions.iter().map(|x| x.label.as_str()).collect::<Vec<_>>(), ["Call", "All-in", "Fold"]);
            // AA 6 + KK 6 reach: KK 3 call, AA 6 + KK 3 all-in.
            assert_eq!(g.reach, 12.0);
            assert_eq!(g.actions.iter().map(|x| x.combos).collect::<Vec<_>>(), [3.0, 9.0, 0.0]);
            assert!(!a.template_node);
            assert_eq!(a.miss.as_ref().map(|m| m.code), Some("no_node"));
            let d = a.diff.unwrap();
            assert_eq!(d.gto_reach, 12.0);
            assert_eq!(d.rows.iter().find(|r| r.kind == "R").unwrap().gto, 75.0);
            let cov = gto_coverage_handler(State(state.clone()), q(set, None)).await.unwrap().0;
            assert!(cov.paths.iter().any(|p| p == path) && cov.manual_paths == [path]);
        }

        // A spot the template has: the manual node wins, and the template comes back on delete.
        let spot = "LJ / Open / vs HJ 8";
        let m2 = save_manual(State(state.clone()), Json(save(&reg, spot, None, CRF, &[("AA", &[0.0, 1.0, 0.0])]))).await.unwrap().0;
        let a = gto_spot_handler(State(state.clone()), q(&reg, Some(spot))).await.unwrap().0;
        assert!(a.template_node);
        assert_eq!(a.gto.as_ref().unwrap().manual.as_ref().unwrap().id, m2.id);
        assert_eq!(a.diff.as_ref().unwrap().gto_reach, 6.0);
        let cov = gto_coverage_handler(State(state.clone()), q(&reg, None)).await.unwrap().0;
        assert_eq!(cov.paths, ["LJ / Open", spot, deep, "LJ / Open / vs BB AI (LJ 2.5)"]);
        assert_eq!(cov.manual_paths, [spot, deep]);
        // An edit from the other player type keeps where it was entered.
        let edited = save_manual(State(state.clone()), Json(save(&fish, "LJ / Open / vs HJ 9", Some(m2.id.clone()), CRF, &[("AA", &[0.5, 0.5, 0.0])])))
            .await
            .unwrap()
            .0;
        assert_eq!((edited.id.as_str(), edited.origin_set.as_str(), edited.origin_path.as_str()), (m2.id.as_str(), "Reg", spot));
        assert_eq!(list_manual(State(state.clone())).await.unwrap().0.nodes.len(), 2);
        let left = delete_manual(State(state.clone()), AxPath(m2.id.clone())).await.unwrap().0;
        assert_eq!(left.nodes.len(), 1);
        let a = gto_spot_handler(State(state.clone()), q(&reg, Some(spot))).await.unwrap().0;
        let g = a.gto.unwrap();
        assert!(g.manual.is_none());
        assert_eq!(g.line_key, "0:R2.5/1:R8/2:F/3:F/4:F/5:F");
        assert_eq!(g.hands["AA"].ev, vec![0.0, 2.5, 7.5, 0.0]);

        // Saving what cannot be: a clear error, nothing stored.
        let e = save_manual(State(state.clone()), Json(save(&reg, spot, None, CRF, &[("AKs", &[0.5, 0.75, 0.0])]))).await.unwrap_err();
        assert_eq!(e.status.as_u16(), 400);
        assert!(e.message.contains("AKs"), "{}", e.message);
        assert_eq!(save_manual(State(state.clone()), Json(save(&reg, "LJ / nope", None, CRF, &[]))).await.unwrap_err().status.as_u16(), 404);
        assert_eq!(save_manual(State(state.clone()), Json(save(&reg, spot, Some(id.clone()), CRF, &[("AA", &[0.0, 1.0, 0.0])]))).await.unwrap_err().status.as_u16(), 400);
        assert_eq!(get_manual(State(state.clone()), AxPath("../x".into())).await.unwrap_err().status.as_u16(), 400);
        assert_eq!(list_manual(State(state.clone())).await.unwrap().0.nodes.len(), 1);

        // A broken record: the tab still works, the record is listed with the spot, and it can be deleted.
        let rec = state.global_config.lock().unwrap().get_setting(&manual_setting(&id)).unwrap().unwrap();
        let broken = rec.replacen("\"hands\":{", "\"hands\":{\"QQ\":[0.9,0.9,0.0],", 1);
        state.global_config.lock().unwrap().set_setting(&manual_setting(&id), &broken).unwrap();
        let list = list_manual(State(state.clone())).await.unwrap().0;
        assert!(list.nodes.is_empty());
        assert_eq!(list.broken.len(), 1);
        assert_eq!(list.broken[0].origin_path.as_deref(), Some(deep));
        assert!(list.broken[0].message.contains("QQ"), "{}", list.broken[0].message);
        let a = gto_spot_handler(State(state.clone()), q(&reg, Some(deep))).await.unwrap().0;
        assert!(a.gto.is_none());
        let e = get_manual(State(state.clone()), AxPath(id.clone())).await.unwrap_err();
        assert_eq!((e.status.as_u16(), e.code), (422, MANUAL_UNREADABLE_CODE));
        state.global_config.lock().unwrap().set_setting(&manual_setting(&id), "{oops").unwrap();
        assert!(list_manual(State(state.clone())).await.unwrap().0.broken[0].message.contains("повреждена"));
        let left = delete_manual(State(state.clone()), AxPath(id.clone())).await.unwrap().0;
        assert!(left.nodes.is_empty() && left.broken.is_empty());
        assert_eq!(get_manual(State(state.clone()), AxPath(id.clone())).await.unwrap_err().status.as_u16(), 404);

        // A broken index is rebuilt from the records.
        let m3 = save_manual(State(state.clone()), Json(save(&reg, deep, None, ca, &[("AA", &[0.0, 1.0, 0.0])]))).await.unwrap().0;
        state.global_config.lock().unwrap().set_setting(MANUAL_INDEX, "{broken").unwrap();
        let list = list_manual(State(state.clone())).await.unwrap().0;
        assert_eq!(list.nodes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(), [m3.id.as_str()]);

        forget();
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn player_type_names() {
        assert_eq!(player_type_name("reg"), "Reg");
        assert_eq!(player_type_name("fish35-50"), "Fish 35-50");
        assert_eq!(player_type_name("fish50"), "Fish 50+");
        assert!(type_rank("reg") < type_rank("fish35-50"));
        assert!(type_rank("fish35-50") < type_rank("fish50"));
    }

    /// Checks real exports outside the repository: `MDA_DIR=D:\...\freebetrange_mda cargo test
    /// -p pd-server mda_real -- --ignored --nocapture` (`GTO_TEMPLATE_JSON=<stored template>` adds the
    /// GTO coverage).
    #[test]
    #[ignore]
    fn mda_real_exports() {
        let Ok(dir) = std::env::var("MDA_DIR") else { return };
        let mut files: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.path()).collect();
        files.retain(|p| p.extension().is_some_and(|e| e == "json"));
        files.sort();
        let mut sets = Vec::new();
        for f in files {
            let bytes = std::fs::read(&f).unwrap();
            let s = parse_mda(&bytes, &f.file_name().unwrap().to_string_lossy()).unwrap();
            let open = s.spots.iter().find(|p| p.path == "LJ / Open").unwrap();
            let played: f64 = open.actions.iter().filter(|a| a.kind != "F").map(|a| a.combos).sum();
            println!(
                "{} ({}): {} spots, {} issues; LJ / Open {:.2} combos = {:.1}%: {}",
                s.meta.name,
                s.meta.list_name,
                s.spots.len(),
                s.issues.len(),
                played,
                100.0 * played / ALL_COMBOS,
                open.actions.iter().map(|a| format!("{} {}", a.label, a.combos)).collect::<Vec<_>>().join(", ")
            );
            for i in &s.issues {
                println!("   issue: {} — {}", i.path, i.reason);
            }
            let mut keys: HashMap<&str, usize> = HashMap::new();
            for p in &s.spots {
                *keys.entry(&p.mkey).or_default() += 1;
            }
            println!("   distinct mkeys {}, spots sharing an mkey {}", keys.len(), keys.values().filter(|n| **n > 1).map(|n| *n).sum::<usize>());
            // The stored record reads back as it was.
            let raw = encode_set(&s).unwrap();
            assert_eq!(decode_set(&raw).unwrap(), s, "{}: stored record differs", s.meta.name);
            println!("   stored record {} MB, reads back equal", raw.len() as f64 / 1e6);
            sets.push(s);
        }
        // With a solver template (its stored JSON, `GTO_TEMPLATE_JSON=...`): how many spots get a node.
        if let Ok(tp) = std::env::var("GTO_TEMPLATE_JSON") {
            let t: GtoTemplate = serde_json::from_str(&std::fs::read_to_string(tp).unwrap()).unwrap();
            println!("GTO {} ({} nodes), stack {:?}", t.name, t.nodes.len(), template_stack(&t));
            for s in &sets {
                let ms = gto_matches(s, &t);
                let by_key = s.spots.iter().filter(|p| t.nodes.iter().any(|n| n.key == p.key)).count();
                let count = |c: &str| ms.iter().filter(|m| m.as_ref().err().is_some_and(|e| e.code == c)).count();
                let ok: Vec<&GtoNode> = ms.iter().filter_map(|m| m.as_ref().ok().copied()).collect();
                let distinct: HashSet<*const GtoNode> = ok.iter().map(|n| *n as *const GtoNode).collect();
                println!(
                    "   {}: {} of {} spots have a node ({} distinct; by key alone {}), no_node {}, allin {}, taken {}",
                    s.meta.name,
                    ok.len(),
                    s.spots.len(),
                    distinct.len(),
                    by_key,
                    count("no_node"),
                    count("allin"),
                    count("taken")
                );
                for (p, m) in s.spots.iter().zip(&ms) {
                    if let Err(e) = m {
                        if e.code != "no_node" {
                            println!("      {} -> {:?}", p.path, e);
                        }
                    }
                }
                for path in ["LJ / Open / vs HJ 8", "LJ / Open / vs HJ AI"] {
                    match gto_spot_answer(s, path, &t) {
                        Some(a) => println!(
                            "      {path}: node {:?}, miss {:?}, diff {:?}",
                            a.gto.as_ref().map(|g| (&g.line_key, g.actions.iter().map(|x| (x.label.clone(), x.combos)).collect::<Vec<_>>())),
                            a.miss,
                            a.diff
                        ),
                        None => println!("      {path}: no such spot"),
                    }
                }
            }
        }
        for a in &sets {
            for b in &sets {
                if a.meta.id == b.meta.id {
                    continue;
                }
                let exact = a.spots.iter().filter(|s| match_spot(a, &s.path, b).is_some_and(|m| m.exact)).count();
                println!("{} -> {}: {} of {} spots matched exactly", a.meta.name, b.meta.name, exact, a.spots.len());
            }
        }
    }
}
