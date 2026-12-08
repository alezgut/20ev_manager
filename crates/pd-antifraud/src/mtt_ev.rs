//! MTT EV report: EV bb/100 split by tournament stage (GTO Wizard-style "share of field left").
//!
//! Stage estimate: chips in a tournament = entries × starting stack, so the share of the field
//! still alive ≈ starting stack / average stack. The average stack is taken from the stacks at
//! the hero's table (all seated players), smoothed per tournament with a rolling median. The starting stack is the hero's stack in his
//! first hand of the tournament snapped to a round value. No entrant count or payout table is needed.
//!
//! The stage is estimated on all of the subject's hands of a tournament; the user's filter only
//! decides which hands are counted.
//!
//! Validated on 1 459 fund tournaments with known places: estimate / (place / entries) in the
//! hero's last hand has median 0.99, IQR 0.85–1.15.

use crate::error::{AntiFraudError, Result};
use crate::stats_math::antifraud_pool;
use pd_model::{GameFormat, PlayerHandRec};
use pd_stats::{QueryFilter, Subject};
use pd_storage::{Database, SegmentReader};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::time::Instant;

/// Round starting stacks the hero's first-hand stack is snapped to (chips).
const NICE_STACKS: &[f64] = &[
    1000.0, 1500.0, 2000.0, 2500.0, 3000.0, 4000.0, 5000.0, 6000.0, 7500.0, 10000.0, 12500.0,
    15000.0, 20000.0, 25000.0, 30000.0, 40000.0, 50000.0, 60000.0, 75000.0, 100000.0, 125000.0,
    150000.0, 200000.0, 250000.0, 300000.0, 400000.0, 500000.0, 1000000.0,
];

/// A known cash finishing deeper than this share of the field is treated as bad data
/// (multi-day stages, leaderboard bonuses): no tournament pays that many places.
const MAX_CASH_FRAC: f64 = 0.40;
/// A known finish within this share of the field without a cash is treated as bad data too
/// (missing payout in the source).
const MIN_NO_CASH_FRAC: f64 = 0.05;

/// Stage buckets (share of field left, upper bound inclusive), GTO Wizard naming.
pub const STAGES: &[(&str, f64, f64)] = &[
    ("100-75", 0.75, f64::INFINITY),
    ("75-50", 0.50, 0.75),
    ("50-37", 0.37, 0.50),
    ("37-25", 0.25, 0.37),
    ("25-itm", -1.0, 0.25), // upper part of the late stage before ITM; lower bound replaced by itm_frac
    ("itm", -1.0, -1.0),
];

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MttEvPeriod {
    pub label: String,
    #[serde(default)]
    pub from_ts: Option<i64>,
    #[serde(default)]
    pub to_ts: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MttEvParams {
    pub periods: Vec<MttEvPeriod>,
    /// "Верх": buy-in ≥ this many USD cents (currency ~1:1).
    pub top_buyin_cents: i32,
    /// Late stage: share of field left ≤ this (0.25 = 25%).
    pub late_frac: f64,
    /// In the money: share of field left ≤ this (≈ paid places share).
    pub itm_frac: f64,
    /// Buy-in tiers of the matrix ("$30+", "$50+", …) in USD cents; an "all buy-ins" row comes first.
    #[serde(default = "default_buyin_tiers")]
    pub buyin_tiers_cents: Vec<i32>,
}

fn default_buyin_tiers() -> Vec<i32> {
    vec![3000, 5000, 10000]
}

/// Boundary between the early and the middle stage of the matrix (share of field left).
pub const MID_FRAC: f64 = 0.50;

impl Default for MttEvParams {
    fn default() -> Self {
        Self {
            periods: vec![],
            top_buyin_cents: 5000,
            late_frac: 0.25,
            itm_frac: 0.15,
            buyin_tiers_cents: default_buyin_tiers(),
        }
    }
}

/// One row of the buy-in × stage matrix.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct MttEvTierRow {
    /// Buy-in ≥ this many USD cents; 0 = all buy-ins (hands with an unknown buy-in included).
    pub min_buyin_cents: i32,
    /// The whole tournament, from the first hand.
    pub total: MttEvCell,
    /// More than half of the field left, before the money.
    pub early: MttEvCell,
    /// From half of the field down to the late threshold, before the money.
    pub mid: MttEvCell,
    /// Late threshold and below, ITM included (the fund's "late").
    pub late: MttEvCell,
    pub itm: MttEvCell,
    /// Wizard stages in `STAGES` order.
    pub stages: Vec<(String, MttEvCell)>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct MttEvCell {
    pub hands: u64,
    pub tournaments: u64,
    pub ev_bb_per_100: Option<f64>,
    pub bb_per_100: Option<f64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct MttEvPeriodResult {
    pub label: String,
    pub from_ts: Option<i64>,
    pub to_ts: Option<i64>,
    pub total: MttEvCell,
    pub top: MttEvCell,
    pub late: MttEvCell,
    pub itm: MttEvCell,
    /// Wizard stages in `STAGES` order.
    pub stages: Vec<(String, MttEvCell)>,
    /// Buy-in × stage matrix: "all" first, then each tier of `buyin_tiers_cents`.
    #[serde(default)]
    pub matrix: Vec<MttEvTierRow>,
    /// First and last counted hand with a valid date (hands dated before 2000 are left out).
    pub first_ts: Option<i64>,
    pub last_ts: Option<i64>,
    pub abi_usd_cents: Option<i64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct MttEvReport {
    pub subject_label: String,
    pub params: Option<MttEvParams>,
    pub periods: Vec<MttEvPeriodResult>,
    /// Hands without a stage estimate (no table stacks / no tournament id).
    pub hands_without_stage: u64,
    /// Tournaments of the subject with a known result (imported results or tournament summaries).
    pub tournaments_with_result: u64,
    /// Tournaments of the subject with a stage estimate.
    pub tournaments_staged: u64,
    /// Most common starting stacks seen: (room, chips, tournaments).
    pub start_stacks: Vec<(u8, i64, u64)>,
    pub eval_ms: f64,
    /// The same report for the reference group, when requested.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub etalon: Option<Box<MttEvReport>>,
}

#[derive(Clone, Copy)]
struct Sample {
    pid: u64,
    ts: i64,
    room: u8,
    thash: u64,
    buyin_usd_cents: i32,
    bb: i64,
    hero_stack: i64,
    avg_stack: f64,
    net: i64,
    ev: i64,
    /// Matches the user's filter (counted); other hands only help the stage estimate.
    counted: bool,
}

#[derive(Default)]
struct Acc {
    hands: u64,
    ev_bb: f64,
    net_bb: f64,
    tours: HashSet<(u8, u64)>,
}

impl Acc {
    fn add(&mut self, s: &Sample) {
        let bb = s.bb.max(1) as f64;
        self.hands += 1;
        self.ev_bb += s.ev as f64 / bb;
        self.net_bb += s.net as f64 / bb;
        if s.thash != 0 {
            self.tours.insert((s.room, s.thash));
        }
    }
    fn cell(&self) -> MttEvCell {
        let per100 = |v: f64| (self.hands > 0).then(|| v / self.hands as f64 * 100.0);
        MttEvCell {
            hands: self.hands,
            tournaments: self.tours.len() as u64,
            ev_bb_per_100: per100(self.ev_bb),
            bb_per_100: per100(self.net_bb),
        }
    }
}

/// Hands dated before 2000-01-01 have a broken timestamp: counted, but not used for the date range.
const MIN_VALID_TS: i64 = 946_684_800;

/// Accumulators of one buy-in tier of the matrix.
struct TierAcc {
    total: Acc,
    early: Acc,
    mid: Acc,
    late: Acc,
    itm: Acc,
    stages: Vec<Acc>,
}

impl TierAcc {
    fn new() -> Self {
        Self {
            total: Acc::default(),
            early: Acc::default(),
            mid: Acc::default(),
            late: Acc::default(),
            itm: Acc::default(),
            stages: (0..STAGES.len()).map(|_| Acc::default()).collect(),
        }
    }
    fn add(&mut self, s: &Sample, f: Option<f64>, in_money: bool, late: f64) {
        self.total.add(s);
        let Some(f) = f else { return };
        if in_money {
            self.itm.add(s);
            self.late.add(s);
        } else if f <= late {
            self.late.add(s);
        } else if f <= MID_FRAC {
            self.mid.add(s);
        } else {
            self.early.add(s);
        }
        self.stages[stage_idx(f, in_money)].add(s);
    }
    fn row(&self, min_buyin_cents: i32) -> MttEvTierRow {
        MttEvTierRow {
            min_buyin_cents,
            total: self.total.cell(),
            early: self.early.cell(),
            mid: self.mid.cell(),
            late: self.late.cell(),
            itm: self.itm.cell(),
            stages: STAGES
                .iter()
                .zip(self.stages.iter())
                .map(|((k, _, _), a)| (k.to_string(), a.cell()))
                .collect(),
        }
    }
}

fn cancelled() -> AntiFraudError {
    AntiFraudError::Stats(pd_stats::StatsError::Cancelled)
}

fn snap_start(v: f64) -> f64 {
    let mut best = NICE_STACKS[0];
    let mut err = f64::INFINITY;
    for &s in NICE_STACKS {
        let e = (s - v).abs() / s;
        if e < err {
            err = e;
            best = s;
        }
    }
    best
}

fn rolling_median(v: &[f64], w: usize) -> Vec<f64> {
    let half = w / 2;
    let mut out = Vec::with_capacity(v.len());
    let mut buf: Vec<f64> = Vec::with_capacity(w);
    for i in 0..v.len() {
        let lo = i.saturating_sub(half);
        let hi = (i + half + 1).min(v.len());
        buf.clear();
        buf.extend_from_slice(&v[lo..hi]);
        buf.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let n = buf.len();
        out.push(if n % 2 == 1 {
            buf[n / 2]
        } else {
            (buf[n / 2 - 1] + buf[n / 2]) / 2.0
        });
    }
    out
}

/// Stage bucket index in `STAGES` for a share of field left.
fn stage_idx(f: f64, in_money: bool) -> usize {
    if in_money {
        5
    } else if f <= 0.25 {
        4
    } else if f <= 0.37 {
        3
    } else if f <= 0.50 {
        2
    } else if f <= 0.75 {
        1
    } else {
        0
    }
}

/// Drop a known outcome that contradicts itself (cash far down the field, no cash near the top).
fn sane_outcome(cashed: Option<bool>, frac: Option<f64>) -> Option<(Option<bool>, Option<f64>)> {
    match (cashed, frac) {
        (Some(true), Some(fr)) if fr > MAX_CASH_FRAC => None,
        (Some(false), Some(fr)) if fr <= MIN_NO_CASH_FRAC => None,
        _ => Some((cashed, frac)),
    }
}

/// Share-of-field threshold below which the hands of a tournament are in the money.
/// `last` is the (anchored) estimate of the hero's last hand; -1 = no hand is in the money.
fn itm_threshold(itm: f64, cashed: Option<bool>, frac: Option<f64>, last: f64) -> f64 {
    match cashed {
        Some(true) => itm.max(frac.unwrap_or(last)),
        Some(false) => -1.0,
        None => itm,
    }
}

/// Collect the subject's tournament hands of one segment with the average table stack.
/// `scope` selects the hands used for the stage estimate, `counted` the hands that are reported.
fn collect_segment<F: Fn() -> bool>(
    db: &Database,
    seg: &SegmentReader,
    subject: &Subject,
    alias_map: &Option<HashMap<u64, Vec<(Option<i64>, Option<i64>)>>>,
    scope: &pd_stats::CompiledFilter,
    counted: &pd_stats::CompiledFilter,
    is_cancelled: &F,
) -> Result<Vec<Sample>> {
    let hands = seg.hands();
    let recs: Vec<PlayerHandRec> = match subject {
        Subject::SinglePlayer(pid) => seg.read_player_hands_ephemeral(*pid)?,
        Subject::Cohort { player_ids, .. } => {
            let members: Vec<(u64, Option<i64>, Option<i64>)> =
                player_ids.iter().map(|&p| (p, None, None)).collect();
            seg.read_multi_player_hands_ephemeral_cancellable(&members, 0, false, None, |_, _, _| true)?
        }
        Subject::Alias { .. } => {
            let members: Vec<(u64, Option<i64>, Option<i64>)> = alias_map
                .as_ref()
                .map(|m| m.keys().map(|&p| (p, None, None)).collect())
                .unwrap_or_default();
            seg.read_multi_player_hands_ephemeral_cancellable(&members, 0, false, None, |_, _, _| true)?
        }
        Subject::AllPlayers | Subject::RoomFilter(_) => vec![],
    };
    if is_cancelled() {
        return Err(cancelled());
    }

    let mut kept: Vec<(PlayerHandRec, bool)> = Vec::with_capacity(recs.len());
    for rec in recs {
        if db.is_upload_tombstoned(rec.upload_id) {
            continue;
        }
        let Some(hand) = hands.get(rec.hand_local_idx as usize) else { continue };
        if db.is_upload_tombstoned(hand.upload_id) {
            continue;
        }
        if let Subject::Alias { .. } = subject {
            let ok = alias_map.as_ref().is_some_and(|m| {
                m.get(&rec.player_id).is_some_and(|ranges| {
                    ranges.iter().any(|&(lo, hi)| {
                        lo.is_none_or(|l| hand.timestamp_utc >= l)
                            && hi.is_none_or(|h| hand.timestamp_utc <= h)
                    })
                })
            });
            if !ok {
                continue;
            }
        }
        if !scope.matches_hand(hand, &rec) {
            continue;
        }
        let ok = counted.matches_hand(hand, &rec);
        kept.push((rec, ok));
    }
    if kept.is_empty() {
        return Ok(vec![]);
    }

    // One sequential pass over the segment's player blocks: sum of stacks per needed hand.
    let mut need: HashMap<u32, (i64, u32)> = kept.iter().map(|(r, _)| (r.hand_local_idx, (0, 0))).collect();
    seg.for_each_player_block_serial_cancellable(None, |blk| {
        for r in blk {
            if let Some(e) = need.get_mut(&r.hand_local_idx) {
                e.0 += r.starting_stack;
                e.1 += 1;
            }
        }
    })?;
    if is_cancelled() {
        return Err(cancelled());
    }

    Ok(kept
        .into_iter()
        .filter_map(|(rec, ok)| {
            let hand = hands.get(rec.hand_local_idx as usize)?;
            let (sum, n) = need.get(&rec.hand_local_idx).copied().unwrap_or((0, 0));
            Some(Sample {
                pid: rec.player_id,
                ts: hand.timestamp_utc,
                room: hand.room_id,
                thash: seg.tournament_hash(rec.hand_local_idx),
                buyin_usd_cents: hand.buyin_usd_cents(),
                bb: hand.bb_units,
                hero_stack: rec.starting_stack,
                // All seated players, the hero included: on 1 459 known finishes this matches the
                // place better than the average of the others (|log error| 0.155 vs 0.180).
                avg_stack: if n >= 2 { sum as f64 / n as f64 } else { 0.0 },
                net: rec.net_units,
                ev: rec.ev_net_units,
                counted: ok,
            })
        })
        .collect())
}

pub fn build_mtt_ev_report_cancellable<F: Fn() -> bool + Sync>(
    db: &Database,
    subject: &Subject,
    subject_label: String,
    filter: &QueryFilter,
    params: &MttEvParams,
    is_cancelled: &F,
) -> Result<MttEvReport> {
    let t0 = Instant::now();
    if matches!(subject, Subject::AllPlayers | Subject::RoomFilter(_)) {
        return Err(AntiFraudError::InvalidParameter(
            "EV-отчёт МТТ строится по игроку, алиасу или группе, а не по всему пулу".into(),
        ));
    }

    // Scope: tournament hands in the whole span of all periods, without the user's filter (the
    // stage estimate needs every hand of a tournament). The user's filter marks the counted hands.
    let mtt = vec![GameFormat::Mtt, GameFormat::Pko, GameFormat::MysteryBounty];
    let mut sf = QueryFilter { game_formats: mtt.clone(), ..Default::default() };
    let lo = params.periods.iter().map(|p| p.from_ts).collect::<Option<Vec<_>>>();
    let hi = params.periods.iter().map(|p| p.to_ts).collect::<Option<Vec<_>>>();
    if let Some(v) = lo.filter(|v| !v.is_empty()) {
        sf.min_timestamp_utc = v.into_iter().min();
    }
    if let Some(v) = hi.filter(|v| !v.is_empty()) {
        sf.max_timestamp_utc = v.into_iter().max();
    }
    let scope = sf.compile(subject);
    let mut f = filter.clone();
    f.game_formats = mtt;
    let counted = f.compile(subject);

    let alias_map: Option<HashMap<u64, Vec<(Option<i64>, Option<i64>)>>> = match subject {
        Subject::Alias { members, .. } => {
            let mut m: HashMap<u64, Vec<(Option<i64>, Option<i64>)>> = HashMap::new();
            for mem in members {
                m.entry(mem.player_id)
                    .or_default()
                    .push((mem.min_timestamp_utc, mem.max_timestamp_utc));
            }
            Some(m)
        }
        _ => None,
    };
    let member_ids: Vec<u64> = match subject {
        Subject::SinglePlayer(p) => vec![*p],
        Subject::Cohort { player_ids, .. } => player_ids.clone(),
        _ => alias_map.as_ref().map(|m| m.keys().copied().collect()).unwrap_or_default(),
    };

    let segs: Vec<&SegmentReader> = db
        .segments()
        .iter()
        .filter(|seg| {
            let hdr = seg.header();
            !(hdr.upload_id != 0 && db.is_upload_tombstoned(hdr.upload_id))
                && scope.segment_may_match(hdr)
                && member_ids.iter().any(|&p| seg.player_csr_entry(p).is_some())
        })
        .collect();

    let parts: Vec<Vec<Sample>> = antifraud_pool().install(|| {
        segs.par_iter()
            .map(|seg| {
                if is_cancelled() {
                    return Err(cancelled());
                }
                collect_segment(db, seg, subject, &alias_map, &scope, &counted, is_cancelled)
            })
            .collect::<Result<Vec<_>>>()
    })?;

    // Known results: imported per-player results, then tournament summaries of the same player.
    let mut known: HashMap<(u64, u8, u64), (Option<bool>, Option<f64>)> = HashMap::new();
    for r in db.tournament_results_for_players(&member_ids).unwrap_or_default() {
        let frac = match (r.place, r.entries) {
            (Some(p), Some(e)) if p > 0 && e > 0 && p <= e => Some(p as f64 / e as f64),
            _ => None,
        };
        let cashed = r.prize_cents.map(|c| c > 0);
        known.insert((r.player_id, r.room_id, r.tournament_hash), (cashed, frac));
    }
    let names = db.player_names_batch(&member_ids);
    let summaries = db.get_tournament_summaries_map().unwrap_or_default();

    // Group by player and tournament, estimate share of field left per hand.
    let mut by_t: HashMap<(u64, u8, u64), Vec<Sample>> = HashMap::new();
    let mut loose: Vec<Sample> = vec![];
    for s in parts.into_iter().flatten() {
        if s.thash == 0 || s.avg_stack <= 0.0 {
            loose.push(s);
        } else {
            by_t.entry((s.pid, s.room, s.thash)).or_default().push(s);
        }
    }
    let itm = params.itm_frac;
    let late = params.late_frac.max(itm);
    // (sample, share of field left, in the money)
    let mut staged: Vec<(Sample, Option<f64>, bool)> =
        loose.into_iter().map(|s| (s, None, false)).collect();
    let mut start_counts: HashMap<(u8, i64), u64> = HashMap::new();
    let (mut tournaments_with_result, mut tournaments_staged) = (0u64, 0u64);
    for ((pid, room, thash), mut v) in by_t {
        v.sort_by_key(|s| s.ts);
        let any_counted = v.iter().any(|s| s.counted);
        // The hero's first hand: later hands may already be doubled up or crippled
        // (where it differs from the max of the first three, |log error| 0.13 vs 0.32).
        let first = v.first().map_or(0, |s| s.hero_stack) as f64 / pd_model::UNIT_SCALE as f64;
        if first <= 0.0 {
            staged.extend(v.into_iter().map(|s| (s, None, false)));
            continue;
        }
        if any_counted {
            tournaments_staged += 1;
        }
        let start = snap_start(first);
        *start_counts.entry((room, start as i64)).or_default() += 1;
        let start_units = start * pd_model::UNIT_SCALE as f64;
        let raw: Vec<f64> = v.iter().map(|s| start_units / s.avg_stack).collect();
        let mut sm = rolling_median(&raw, 9);

        let outcome = known.get(&(pid, room, thash)).copied().or_else(|| {
            let sum = summaries.get(&(room, thash))?;
            let place = sum.hero_place.filter(|&p| p > 0)?;
            let (_, name) = names.get(&pid)?;
            if !sum.hero_name.eq_ignore_ascii_case(name) {
                return None;
            }
            let frac = sum
                .players_count
                .filter(|&n| n >= place)
                .map(|n| place as f64 / n as f64);
            Some((Some(sum.hero_prize_cents.unwrap_or(0) > 0), frac))
        });
        let mut itm_t = itm;
        if let Some((cashed, frac)) = outcome.and_then(|(c, fr)| sane_outcome(c, fr)) {
            if any_counted {
                tournaments_with_result += 1;
            }
            let last = *sm.last().unwrap_or(&0.0);
            // Anchor the estimate to the known finish: the last hand is at place / entries.
            if let Some(fr) = frac {
                if last > 0.0 {
                    let k = (fr / last).clamp(1.0 / 3.0, 3.0);
                    sm.iter_mut().for_each(|x| *x *= k);
                }
            }
            let last = *sm.last().unwrap_or(&0.0);
            itm_t = itm_threshold(itm, cashed, frac, last);
        }
        staged.extend(v.into_iter().zip(sm).map(|(s, f)| (s, Some(f), f <= itm_t)));
    }

    // Only the hands of the user's filter are reported.
    staged.retain(|(s, _, _)| s.counted);
    let hands_without_stage = staged.iter().filter(|(_, f, _)| f.is_none()).count() as u64;

    let mut periods = vec![];
    let all_period = [MttEvPeriod { label: "all".into(), from_ts: None, to_ts: None }];
    let plist: &[MttEvPeriod] = if params.periods.is_empty() { &all_period } else { &params.periods };
    for p in plist {
        if is_cancelled() {
            return Err(cancelled());
        }
        let (mut total, mut top, mut lt, mut it) =
            (Acc::default(), Acc::default(), Acc::default(), Acc::default());
        let mut st: Vec<Acc> = (0..STAGES.len()).map(|_| Acc::default()).collect();
        let mut tiers: Vec<i32> = params.buyin_tiers_cents.iter().copied().filter(|&c| c > 0).collect();
        tiers.sort_unstable();
        tiers.dedup();
        tiers.insert(0, 0);
        let mut mx: Vec<TierAcc> = tiers.iter().map(|_| TierAcc::new()).collect();
        let (mut first_ts, mut last_ts) = (None::<i64>, None::<i64>);
        let mut buyins: HashMap<(u8, u64), i32> = HashMap::new();
        for (s, f, in_money) in &staged {
            if p.from_ts.is_some_and(|x| s.ts < x) || p.to_ts.is_some_and(|x| s.ts > x) {
                continue;
            }
            total.add(s);
            if s.ts >= MIN_VALID_TS {
                first_ts = Some(first_ts.map_or(s.ts, |x| x.min(s.ts)));
                last_ts = Some(last_ts.map_or(s.ts, |x| x.max(s.ts)));
            }
            for (ti, &min_c) in tiers.iter().enumerate() {
                if min_c == 0 || s.buyin_usd_cents >= min_c {
                    mx[ti].add(s, *f, *in_money, late);
                }
            }
            if s.thash != 0 && s.buyin_usd_cents > 0 {
                buyins.insert((s.room, s.thash), s.buyin_usd_cents);
            }
            if s.buyin_usd_cents >= params.top_buyin_cents {
                top.add(s);
            }
            if let Some(f) = f {
                if *f <= late || *in_money {
                    lt.add(s);
                }
                if *in_money {
                    it.add(s);
                }
                st[stage_idx(*f, *in_money)].add(s);
            }
        }
        let abi = (!buyins.is_empty())
            .then(|| buyins.values().map(|&c| c as i64).sum::<i64>() / buyins.len() as i64);
        periods.push(MttEvPeriodResult {
            label: p.label.clone(),
            from_ts: p.from_ts,
            to_ts: p.to_ts,
            total: total.cell(),
            top: top.cell(),
            late: lt.cell(),
            itm: it.cell(),
            stages: STAGES
                .iter()
                .zip(st.iter())
                .map(|((k, _, _), a)| (k.to_string(), a.cell()))
                .collect(),
            matrix: tiers.iter().zip(mx.iter()).map(|(&c, a)| a.row(c)).collect(),
            first_ts,
            last_ts,
            abi_usd_cents: abi,
        });
    }

    let mut start_stacks: Vec<(u8, i64, u64)> =
        start_counts.into_iter().map(|((r, s), n)| (r, s, n)).collect();
    start_stacks.sort_by(|a, b| b.2.cmp(&a.2));
    start_stacks.truncate(12);

    Ok(MttEvReport {
        subject_label,
        params: Some(params.clone()),
        periods,
        hands_without_stage,
        tournaments_with_result,
        tournaments_staged,
        start_stacks,
        eval_ms: t0.elapsed().as_secs_f64() * 1000.0,
        etalon: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snaps_to_round_starting_stacks() {
        assert_eq!(snap_start(10_000.0), 10_000.0);
        assert_eq!(snap_start(19_400.0), 20_000.0);
        assert_eq!(snap_start(1_480.0), 1_500.0);
    }

    #[test]
    fn rolling_median_drops_spikes() {
        let v = [1.0, 1.0, 9.0, 1.0, 1.0];
        assert_eq!(rolling_median(&v, 3), vec![1.0, 1.0, 1.0, 1.0, 1.0]);
        assert!(rolling_median(&[], 9).is_empty());
    }

    #[test]
    fn stage_buckets_do_not_depend_on_late_setting() {
        assert_eq!(stage_idx(0.9, false), 0);
        assert_eq!(stage_idx(0.6, false), 1);
        assert_eq!(stage_idx(0.45, false), 2);
        assert_eq!(stage_idx(0.30, false), 3);
        assert_eq!(stage_idx(0.20, false), 4);
        assert_eq!(stage_idx(0.10, false), 4);
        assert_eq!(stage_idx(0.10, true), 5);
    }

    fn sample(buyin: i32) -> Sample {
        Sample {
            pid: 1,
            ts: 1_700_000_000,
            room: 1,
            thash: 7,
            buyin_usd_cents: buyin,
            bb: 100,
            hero_stack: 10_000,
            avg_stack: 10_000.0,
            net: 0,
            ev: 0,
            counted: true,
        }
    }

    #[test]
    fn matrix_columns_split_by_field_share() {
        let mut t = TierAcc::new();
        let s = sample(5000);
        t.add(&s, Some(0.80), false, 0.25); // early
        t.add(&s, Some(0.40), false, 0.25); // mid
        t.add(&s, Some(0.20), false, 0.25); // late
        t.add(&s, Some(0.10), true, 0.25); // late + itm
        t.add(&s, None, false, 0.25); // total only
        let r = t.row(0);
        assert_eq!(
            (r.total.hands, r.early.hands, r.mid.hands, r.late.hands, r.itm.hands),
            (5, 1, 1, 2, 1)
        );
        // A late threshold above the middle bound leaves the middle column empty.
        let mut t = TierAcc::new();
        t.add(&s, Some(0.45), false, 0.50);
        assert_eq!((t.row(0).mid.hands, t.row(0).late.hands), (0, 1));
    }

    #[test]
    fn itm_threshold_follows_known_result() {
        // Cashed deeper than the default paid share: ITM down to the actual finish.
        assert_eq!(itm_threshold(0.15, Some(true), Some(0.20), 0.2), 0.20);
        assert_eq!(itm_threshold(0.15, Some(true), Some(0.05), 0.05), 0.15);
        // Busted before the money: no ITM hands at all.
        assert_eq!(itm_threshold(0.15, Some(false), Some(0.30), 0.3), -1.0);
        // Unknown payout (bounty tournaments): default paid share.
        assert_eq!(itm_threshold(0.15, None, Some(0.10), 0.1), 0.15);
    }

    #[test]
    fn contradictory_outcomes_are_ignored() {
        assert!(sane_outcome(Some(true), Some(0.55)).is_none());
        assert!(sane_outcome(Some(false), Some(0.01)).is_none());
        assert!(sane_outcome(Some(true), Some(0.12)).is_some());
        assert!(sane_outcome(Some(false), Some(0.30)).is_some());
        assert!(sane_outcome(None, Some(0.02)).is_some());
    }
}
