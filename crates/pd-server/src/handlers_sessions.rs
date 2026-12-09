//! Playing sessions of one player or alias (`POST /api/sessions`, `POST /api/sessions/hands`).
//!
//! A session is a run of the subject's hands where the gap between two consecutive hands is at
//! most `gap_minutes`. Hands of all tables are merged in time order, so multi-tabling counts as
//! one session. Notable hands are marked automatically (big pots won/lost, all-ins far from EV).

use crate::dto::{build_query_filter, resolve_subject_global, FilterSpec, SubjectSpec};
use crate::error::{ApiError, ApiResult};
use crate::state::{AppState, CancelOnDrop};
use axum::extract::State;
use axum::Json;
use pd_model::{pf_flags, Card, Currency, PlayerHandRec, UNIT_SCALE};
use pd_stats::Subject;
use pd_storage::Database;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

const DEFAULT_GAP_MINUTES: u32 = 30;
/// A won/lost pot of at least this many big blinds is marked.
const BIG_POT_BB: f64 = 30.0;
/// An all-in hand whose result differs from its All-in EV by at least this many big blinds is marked.
const ALLIN_LUCK_BB: f64 = 15.0;
/// Most marked hands kept per session in the session list.
const MARKS_PER_SESSION: usize = 8;

#[derive(Deserialize)]
pub struct SessionsRequest {
    pub subject: SubjectSpec,
    #[serde(default)]
    pub filter: Option<FilterSpec>,
    #[serde(default)]
    pub gap_minutes: Option<u32>,
}

#[derive(Deserialize)]
pub struct SessionHandsRequest {
    pub subject: SubjectSpec,
    #[serde(default)]
    pub filter: Option<FilterSpec>,
    /// Inclusive UTC seconds of the session's first and last hand.
    pub from_utc: i64,
    pub to_utc: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct SessionHandDto {
    pub hand_uid: u64,
    pub timestamp_utc: i64,
    pub bb_cash: f64,
    pub table_max: u8,
    pub position: &'static str,
    pub hole_cards: String,
    pub net_bb: f64,
    pub ev_bb: f64,
    pub net_cash: f64,
    pub ev_cash: f64,
    pub vpip: bool,
    pub pfr: bool,
    pub went_to_sd: bool,
    pub had_allin: bool,
    /// Why the hand is marked (`big_win`, `big_loss`, `allin_lucky`, `allin_unlucky`); empty if not.
    pub marks: Vec<&'static str>,
    /// Pot-report row fields (session hand list only; absent in the session summaries).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub board: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pot_bb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invested_bb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stack_bb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pot_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub players_on_flop: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allin_preflop: Option<bool>,
}

#[derive(Clone, Debug, Serialize)]
pub struct SessionDto {
    pub start_utc: i64,
    pub end_utc: i64,
    pub duration_min: f64,
    pub hands: u64,
    /// Distinct big blinds played, in money (e.g. `[0.2, 0.3]`).
    pub stakes: Vec<f64>,
    pub table_sizes: Vec<u8>,
    pub net_cash: f64,
    pub ev_cash: f64,
    pub net_bb: f64,
    pub ev_bb: f64,
    pub rake_cash: f64,
    pub bb_per_100: Option<f64>,
    pub ev_bb_per_100: Option<f64>,
    pub vpip_pct: Option<f64>,
    pub pfr_pct: Option<f64>,
    pub wtsd_pct: Option<f64>,
    pub allin_hands: u64,
    pub marked: Vec<SessionHandDto>,
}

#[derive(Serialize)]
pub struct SessionsResponse {
    pub subject_label: String,
    pub currency_symbol: String,
    pub gap_minutes: u32,
    pub total_hands: u64,
    pub eval_ms: f64,
    /// Newest session first.
    pub sessions: Vec<SessionDto>,
}

#[derive(Serialize)]
pub struct SessionHandsResponse {
    pub subject_label: String,
    pub currency_symbol: String,
    /// Time order.
    pub hands: Vec<SessionHandDto>,
}

#[derive(Clone)]
struct Row {
    ts: i64,
    uid: u64,
    bb_units: i64,
    table_max: u8,
    currency: u8,
    rec: PlayerHandRec,
    detail: Option<pd_stats::PotTopHand>,
}

/// Position label as in the rest of the app (`pd_model::Position`: `EP` / `EP1` / `EP2` / `MP`
/// ...); empty when unknown.
fn position_label(p: u8) -> &'static str {
    match pd_model::Position::from_u8(p) {
        pd_model::Position::Unknown => "",
        pos => pos.as_str(),
    }
}

fn currency_symbol(c: Currency) -> &'static str {
    match c {
        Currency::Usd => "$",
        Currency::Eur => "€",
        Currency::Gbp => "£",
        Currency::Usdt => "₮",
        Currency::Cny => "¥",
        Currency::Cad => "C$",
        Currency::Brl => "R$",
        Currency::Rub => "₽",
        Currency::Chips | Currency::Other => "",
    }
}

fn hole_cards(rec: &PlayerHandRec) -> String {
    rec.hole_cards
        .iter()
        .take(rec.hole_len as usize)
        .filter_map(|&b| {
            let c = Card(b);
            c.is_valid().then(|| c.to_string())
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn hand_dto(r: &Row) -> SessionHandDto {
    let bb = r.bb_units.max(1) as f64;
    let scale = UNIT_SCALE as f64;
    let net_bb = r.rec.net_units as f64 / bb;
    let ev_bb = r.rec.ev_net_units as f64 / bb;
    let flags = r.rec.preflop_flags;
    let had_allin = flags & pf_flags::HAD_ALLIN != 0;
    let mut marks = Vec::new();
    if net_bb >= BIG_POT_BB {
        marks.push("big_win");
    }
    if net_bb <= -BIG_POT_BB {
        marks.push("big_loss");
    }
    if had_allin {
        let luck = net_bb - ev_bb;
        if luck >= ALLIN_LUCK_BB {
            marks.push("allin_lucky");
        } else if luck <= -ALLIN_LUCK_BB {
            marks.push("allin_unlucky");
        }
    }
    SessionHandDto {
        hand_uid: r.uid,
        timestamp_utc: r.ts,
        bb_cash: bb / scale,
        table_max: r.table_max,
        position: position_label(r.rec.position),
        hole_cards: hole_cards(&r.rec),
        net_bb,
        ev_bb,
        net_cash: r.rec.net_units as f64 / scale,
        ev_cash: r.rec.ev_net_units as f64 / scale,
        vpip: flags & pf_flags::VPIP != 0,
        pfr: flags & pf_flags::PFR != 0,
        went_to_sd: flags & pf_flags::WENT_TO_SD != 0,
        had_allin,
        marks,
        board: r.detail.as_ref().map(|d| d.board.clone()),
        pot_bb: r.detail.as_ref().map(|d| d.pot_bb),
        invested_bb: r.detail.as_ref().map(|d| d.invested_bb),
        stack_bb: r.detail.as_ref().map(|d| d.stack_bb),
        pot_type: r.detail.as_ref().map(|d| d.pot_type.clone()),
        players_on_flop: r.detail.as_ref().map(|d| d.players_on_flop),
        allin_preflop: r.detail.as_ref().map(|d| d.allin_preflop),
    }
}

/// All of the subject's hands that pass the filter (and the optional time window), in time order.
fn collect_rows(
    state: &AppState,
    db: &Database,
    spec: &SubjectSpec,
    filter: Option<&FilterSpec>,
    window: Option<(i64, i64)>,
    detail: bool,
    cancel: &AtomicBool,
) -> ApiResult<(Vec<Row>, String)> {
    let (subject, label) = resolve_subject_global(state, db, spec)?;
    // (player_id, from, to) per member; alias members may be limited to a time range.
    let members: Vec<(u64, Option<i64>, Option<i64>)> = match &subject {
        Subject::SinglePlayer(pid) => vec![(*pid, None, None)],
        Subject::Alias { members, .. } => members
            .iter()
            .map(|m| (m.player_id, m.min_timestamp_utc, m.max_timestamp_utc))
            .collect(),
        _ => {
            return Err(ApiError::bad_request(
                "sessions need one player or an alias, not a pool",
            ))
        }
    };
    let ranges: HashMap<u64, Vec<(Option<i64>, Option<i64>)>> =
        members.iter().fold(HashMap::new(), |mut m, &(pid, lo, hi)| {
            m.entry(pid).or_default().push((lo, hi));
            m
        });
    let read_members: Vec<(u64, Option<i64>, Option<i64>)> =
        ranges.keys().map(|&pid| (pid, None, None)).collect();

    let mut qf = build_query_filter(filter)?;
    if let Some((lo, hi)) = window {
        qf.min_timestamp_utc = Some(qf.min_timestamp_utc.map_or(lo, |x| x.max(lo)));
        qf.max_timestamp_utc = Some(qf.max_timestamp_utc.map_or(hi, |x| x.min(hi)));
    }
    let compiled = qf.compile(&subject);
    let apply_overlays = compiled.only_with_hole_cards && db.has_overlays();
    let overlays = db.card_overlay_view();

    let mut rows = Vec::new();
    for seg in db.segments() {
        if cancel.load(Ordering::Relaxed) {
            return Err(ApiError::cancelled("sessions cancelled by client"));
        }
        let hdr = seg.header();
        if hdr.upload_id != 0 && db.is_upload_tombstoned(hdr.upload_id) {
            continue;
        }
        if !compiled.segment_may_match(hdr) {
            continue;
        }
        let hands = seg.hands();
        for raw in
            seg.read_multi_player_hands_ephemeral_cancellable(&read_members, 0, false, Some(cancel), |_, _, _| true)?
        {
            if db.is_upload_tombstoned(raw.upload_id) {
                continue;
            }
            let Some(hand) = hands.get(raw.hand_local_idx as usize) else {
                continue;
            };
            let in_range = ranges.get(&raw.player_id).is_some_and(|rs| {
                rs.iter().any(|&(lo, hi)| {
                    lo.is_none_or(|l| hand.timestamp_utc >= l) && hi.is_none_or(|h| hand.timestamp_utc <= h)
                })
            });
            if !in_range {
                continue;
            }
            let mut rec = raw;
            if apply_overlays {
                overlays.apply(&mut rec);
            }
            if !compiled.matches_hand(hand, &rec) {
                continue;
            }
            let detail = if detail {
                seg.read_hand_events(hand)
                    .ok()
                    .map(|ev| pd_stats::pot_report::describe_hand(hand, &rec, &ev))
            } else {
                None
            };
            rows.push(Row {
                ts: hand.timestamp_utc,
                uid: hand.hand_uid,
                bb_units: hand.bb_units,
                table_max: hand.table_max,
                currency: hand.currency,
                rec,
                detail,
            });
        }
    }
    rows.sort_unstable_by(|a, b| a.ts.cmp(&b.ts).then_with(|| a.uid.cmp(&b.uid)));
    // An alias may hold two ids seated in the same hand only by mistake; keep one row per hand.
    rows.dedup_by_key(|r| r.uid);
    Ok((rows, label))
}

fn dominant_currency(rows: &[Row]) -> &'static str {
    let mut counts = [0u64; 16];
    for r in rows {
        counts[(r.currency as usize).min(15)] += 1;
    }
    let idx = counts
        .iter()
        .enumerate()
        .max_by_key(|(_, c)| **c)
        .map(|(i, _)| i)
        .unwrap_or(0);
    currency_symbol(Currency::from_u8(idx as u8))
}

fn pct(num: u64, den: u64) -> Option<f64> {
    (den > 0).then(|| num as f64 * 100.0 / den as f64)
}

fn summarize(rows: &[Row]) -> SessionDto {
    let scale = UNIT_SCALE as f64;
    let first = rows.first().map(|r| r.ts).unwrap_or(0);
    let last = rows.last().map(|r| r.ts).unwrap_or(first);
    let mut stakes = BTreeSet::new();
    let mut sizes = BTreeSet::new();
    let (mut net_c, mut ev_c, mut net_bb, mut ev_bb, mut rake_c) = (0.0, 0.0, 0.0, 0.0, 0.0);
    let (mut vpip, mut pfr, mut saw_flop, mut wtsd, mut allin) = (0u64, 0u64, 0u64, 0u64, 0u64);
    let mut marked = Vec::new();
    for r in rows {
        stakes.insert(r.bb_units);
        sizes.insert(r.table_max);
        let bb = r.bb_units.max(1) as f64;
        net_c += r.rec.net_units as f64 / scale;
        ev_c += r.rec.ev_net_units as f64 / scale;
        net_bb += r.rec.net_units as f64 / bb;
        ev_bb += r.rec.ev_net_units as f64 / bb;
        rake_c += r.rec.rake_units.max(0) as f64 / scale;
        let f = r.rec.preflop_flags;
        vpip += (f & pf_flags::VPIP != 0) as u64;
        pfr += (f & pf_flags::PFR != 0) as u64;
        saw_flop += (f & pf_flags::SAW_FLOP != 0) as u64;
        wtsd += (f & pf_flags::WENT_TO_SD != 0) as u64;
        allin += (f & pf_flags::HAD_ALLIN != 0) as u64;
        let d = hand_dto(r);
        if !d.marks.is_empty() {
            marked.push(d);
        }
    }
    // Keep the biggest swings: by |net| for pots, by |net - ev| for all-ins.
    marked.sort_by(|a, b| {
        let ka = a.net_bb.abs().max((a.net_bb - a.ev_bb).abs());
        let kb = b.net_bb.abs().max((b.net_bb - b.ev_bb).abs());
        kb.total_cmp(&ka)
    });
    marked.truncate(MARKS_PER_SESSION);
    marked.sort_by_key(|d| (d.timestamp_utc, d.hand_uid));
    let n = rows.len() as u64;
    SessionDto {
        start_utc: first,
        end_utc: last,
        duration_min: (last - first) as f64 / 60.0,
        hands: n,
        stakes: stakes.into_iter().map(|u| u as f64 / scale).collect(),
        table_sizes: sizes.into_iter().collect(),
        net_cash: net_c,
        ev_cash: ev_c,
        net_bb,
        ev_bb,
        rake_cash: rake_c,
        bb_per_100: (n > 0).then(|| net_bb * 100.0 / n as f64),
        ev_bb_per_100: (n > 0).then(|| ev_bb * 100.0 / n as f64),
        vpip_pct: pct(vpip, n),
        pfr_pct: pct(pfr, n),
        wtsd_pct: pct(wtsd, saw_flop),
        allin_hands: allin,
        marked,
    }
}

/// Splits time-ordered rows into sessions at gaps longer than `gap_secs`.
fn split_sessions(rows: &[Row], gap_secs: i64) -> Vec<&[Row]> {
    let mut out = Vec::new();
    let mut start = 0;
    for i in 1..rows.len() {
        if rows[i].ts - rows[i - 1].ts > gap_secs {
            out.push(&rows[start..i]);
            start = i;
        }
    }
    if start < rows.len() {
        out.push(&rows[start..]);
    }
    out
}

async fn run_blocking<T: Send + 'static>(
    state: &Arc<AppState>,
    f: impl FnOnce(&AppState, &Database, &AtomicBool) -> ApiResult<T> + Send + 'static,
) -> ApiResult<T> {
    let (_p, db_arc) = state.active_db()?;
    let cancel = Arc::new(AtomicBool::new(false));
    let _guard = CancelOnDrop(cancel.clone());
    let permit = state
        .heavy_query_sem
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| ApiError::internal("query semaphore closed"))?;
    let st = state.clone();
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let db = db_arc.read().map_err(|_| ApiError::internal("db lock poisoned"))?;
        f(&st, &db, &cancel)
    })
    .await
    .map_err(|e| ApiError::internal(format!("join error: {e}")))?
}

pub async fn list_sessions(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SessionsRequest>,
) -> ApiResult<Json<SessionsResponse>> {
    let gap_minutes = req.gap_minutes.unwrap_or(DEFAULT_GAP_MINUTES).clamp(5, 24 * 60);
    let resp = run_blocking(&state, move |st, db, cancel| {
        let t0 = Instant::now();
        let (rows, label) = collect_rows(st, db, &req.subject, req.filter.as_ref(), None, false, cancel)?;
        let mut sessions: Vec<SessionDto> = split_sessions(&rows, gap_minutes as i64 * 60)
            .into_iter()
            .map(summarize)
            .collect();
        sessions.reverse();
        Ok(SessionsResponse {
            subject_label: label,
            currency_symbol: dominant_currency(&rows).to_string(),
            gap_minutes,
            total_hands: rows.len() as u64,
            eval_ms: t0.elapsed().as_secs_f64() * 1000.0,
            sessions,
        })
    })
    .await?;
    Ok(Json(resp))
}

pub async fn session_hands(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SessionHandsRequest>,
) -> ApiResult<Json<SessionHandsResponse>> {
    if req.to_utc < req.from_utc {
        return Err(ApiError::bad_request("to_utc is before from_utc"));
    }
    let resp = run_blocking(&state, move |st, db, cancel| {
        let (rows, label) = collect_rows(
            st,
            db,
            &req.subject,
            req.filter.as_ref(),
            Some((req.from_utc, req.to_utc)),
            true,
            cancel,
        )?;
        Ok(SessionHandsResponse {
            subject_label: label,
            currency_symbol: dominant_currency(&rows).to_string(),
            hands: rows.iter().map(hand_dto).collect(),
        })
    })
    .await?;
    Ok(Json(resp))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn zeroed_rec() -> PlayerHandRec {
        // SAFETY: PlayerHandRec is a plain-old-data `#[repr(C)]` record (bytemuck::Pod).
        unsafe { std::mem::zeroed() }
    }

    fn row(ts: i64, uid: u64) -> Row {
        Row { ts, uid, bb_units: 3000, table_max: 5, currency: 1, rec: zeroed_rec(), detail: None }
    }

    #[test]
    fn splits_at_gaps_longer_than_the_limit() {
        let rows = vec![row(0, 1), row(600, 2), row(600 + 1800, 3), row(600 + 1800 + 1801, 4)];
        let s = split_sessions(&rows, 1800);
        assert_eq!(s.iter().map(|x| x.len()).collect::<Vec<_>>(), vec![3, 1]);
        assert!(split_sessions(&[], 1800).is_empty());
    }

    #[test]
    fn position_labels_match_the_model() {
        let labels: Vec<&str> = [1u8, 2, 3, 4, 5, 6, 7, 8, 9, 11].iter().map(|&p| position_label(p)).collect();
        assert_eq!(labels, vec!["SB", "BB", "EP1", "EP2", "MP", "LJ", "HJ", "CO", "BTN", "EP"]);
        assert_eq!(position_label(0), "");
        assert_eq!(position_label(10), "");
    }
}
