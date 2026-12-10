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
use crate::gto_preflop::{combos, hand_label, seahash, GtoHand, GtoNode};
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

    #[test]
    fn player_type_names() {
        assert_eq!(player_type_name("reg"), "Reg");
        assert_eq!(player_type_name("fish35-50"), "Fish 35-50");
        assert_eq!(player_type_name("fish50"), "Fish 50+");
        assert!(type_rank("reg") < type_rank("fish35-50"));
        assert!(type_rank("fish35-50") < type_rank("fish50"));
    }

    /// Checks real exports outside the repository: `MDA_DIR=D:\...\freebetrange_mda cargo test
    /// -p pd-server mda_real -- --ignored --nocapture`.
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
