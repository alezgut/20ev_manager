//! Reference ("etalon") profiles: a frozen snapshot of one popup evaluated for a group of
//! reference players (one alias per player, e.g. the fund's top MTT regulars), kept in the global
//! app config so any database can be compared against it.
//!
//! Each popup cell gets a corridor across the reference players — every player counts once,
//! however many hands he has — so a candidate is judged against how the group plays, not against
//! the player with the biggest sample. Players below the cell's minimum sample are left out of
//! that cell.

use crate::dto::{FilterSpec, SubjectSpec};
use crate::error::{ApiError, ApiResult};
use crate::handlers_popups::{evaluate_popup, EvaluatePopupRequest};
use crate::state::AppState;
use axum::extract::{Path as AxumPath, State};
use axum::Json;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Arc;

const SETTING_INDEX: &str = "etalon_profiles_v1";
const SETTING_PROFILE_PREFIX: &str = "etalon_profile_v1:";
const MAX_MEMBERS: usize = 100;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EtalonMember {
    pub alias_id: i64,
    pub name: String,
    pub total_hands: u64,
}

/// Corridor of one popup cell across the reference players.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct EtalonCell {
    pub stat_id: Option<String>,
    /// Players with enough sample in this cell.
    pub n: usize,
    pub min: Option<f64>,
    pub p25: Option<f64>,
    pub median: Option<f64>,
    pub p75: Option<f64>,
    pub max: Option<f64>,
    /// `[member index, value, opportunities]` for every counted player.
    pub values: Vec<(usize, f64, u64)>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EtalonSummary {
    pub id: String,
    pub name: String,
    pub popup_id: i64,
    pub db_path: String,
    pub created_at: i64,
    pub members: usize,
    pub total_hands: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EtalonProfile {
    #[serde(flatten)]
    pub summary: EtalonSummary,
    #[serde(default)]
    pub filter: Option<FilterSpec>,
    pub member_list: Vec<EtalonMember>,
    pub cells: BTreeMap<String, EtalonCell>,
}

#[derive(Debug, Deserialize)]
pub struct BuildEtalonRequest {
    pub name: String,
    pub popup_id: i64,
    /// Database holding the reference players' hands (need not be the active one).
    pub db_path: String,
    pub alias_ids: Vec<i64>,
    #[serde(default)]
    pub filter: Option<FilterSpec>,
    /// Rebuild an existing profile in place (keeps its id, so popups set to it keep working).
    #[serde(default)]
    pub replace_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct EtalonListResponse {
    pub profiles: Vec<EtalonSummary>,
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 40 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn load_index(state: &AppState) -> ApiResult<Vec<EtalonSummary>> {
    let cfg = state
        .global_config
        .lock()
        .map_err(|_| ApiError::internal("config lock poisoned"))?;
    Ok(cfg
        .get_setting(SETTING_INDEX)?
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default())
}

/// Linear-interpolated quantile of an ascending slice.
fn quantile(sorted: &[f64], q: f64) -> Option<f64> {
    match sorted.len() {
        0 => None,
        1 => Some(sorted[0]),
        n => {
            let pos = q.clamp(0.0, 1.0) * (n - 1) as f64;
            let lo = pos.floor() as usize;
            let hi = pos.ceil() as usize;
            Some(sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo as f64))
        }
    }
}

pub fn corridor(stat_id: Option<String>, values: Vec<(usize, f64, u64)>) -> EtalonCell {
    let mut v: Vec<f64> = values.iter().map(|x| x.1).collect();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    EtalonCell {
        stat_id,
        n: v.len(),
        min: v.first().copied(),
        p25: quantile(&v, 0.25),
        median: quantile(&v, 0.5),
        p75: quantile(&v, 0.75),
        max: v.last().copied(),
        values,
    }
}

pub async fn list_etalon_profiles(State(state): State<Arc<AppState>>) -> ApiResult<Json<EtalonListResponse>> {
    Ok(Json(EtalonListResponse { profiles: load_index(&state)? }))
}

pub async fn get_etalon_profile(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> ApiResult<Json<EtalonProfile>> {
    if !valid_id(&id) {
        return Err(ApiError::bad_request("invalid profile id"));
    }
    let cfg = state
        .global_config
        .lock()
        .map_err(|_| ApiError::internal("config lock poisoned"))?;
    let raw = cfg
        .get_setting(&format!("{SETTING_PROFILE_PREFIX}{id}"))?
        .ok_or_else(|| ApiError::not_found("etalon profile not found"))?;
    let p: EtalonProfile =
        serde_json::from_str(&raw).map_err(|e| ApiError::internal(format!("corrupt etalon profile: {e}")))?;
    Ok(Json(p))
}

pub async fn delete_etalon_profile(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> ApiResult<Json<EtalonListResponse>> {
    if !valid_id(&id) {
        return Err(ApiError::bad_request("invalid profile id"));
    }
    let mut cfg = state
        .global_config
        .lock()
        .map_err(|_| ApiError::internal("config lock poisoned"))?;
    let mut index: Vec<EtalonSummary> = cfg
        .get_setting(SETTING_INDEX)?
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    index.retain(|s| s.id != id);
    cfg.delete_setting(&format!("{SETTING_PROFILE_PREFIX}{id}"))?;
    let raw = serde_json::to_string(&index).map_err(|e| ApiError::internal(e.to_string()))?;
    cfg.set_setting(SETTING_INDEX, &raw)?;
    Ok(Json(EtalonListResponse { profiles: index }))
}

/// Evaluates the popup for every reference alias on `db_path` and stores the per-cell corridors.
pub async fn build_etalon_profile(
    State(state): State<Arc<AppState>>,
    Json(req): Json<BuildEtalonRequest>,
) -> ApiResult<Json<EtalonSummary>> {
    let name = req.name.trim().to_string();
    if name.is_empty() || name.chars().count() > 80 {
        return Err(ApiError::bad_request("profile name must be 1..80 characters"));
    }
    if req.alias_ids.is_empty() || req.alias_ids.len() > MAX_MEMBERS {
        return Err(ApiError::bad_request(format!("select 1..{MAX_MEMBERS} aliases")));
    }
    if let Some(id) = &req.replace_id {
        if !valid_id(id) {
            return Err(ApiError::bad_request("invalid replace_id"));
        }
    }

    let mut members = Vec::with_capacity(req.alias_ids.len());
    // cell_id -> (stat_id, values)
    let mut acc: BTreeMap<String, (Option<String>, Vec<(usize, f64, u64)>)> = BTreeMap::new();
    for &alias_id in &req.alias_ids {
        let alias = state
            .get_global_alias(alias_id)?
            .ok_or_else(|| ApiError::bad_request(format!("alias {alias_id} not found")))?;
        let res = evaluate_popup(
            State(state.clone()),
            AxumPath(req.popup_id),
            Some(Json(EvaluatePopupRequest {
                subject: SubjectSpec::Alias { alias_id },
                filter: req.filter.clone(),
                page_ids: None,
                db_path: Some(req.db_path.clone()),
            })),
        )
        .await?
        .0;
        let idx = members.len();
        members.push(EtalonMember { alias_id, name: alias.name, total_hands: res.total_hands });
        for (cell_id, ev) in res.cells {
            let entry = acc.entry(cell_id).or_insert_with(|| (ev.stat_id.clone(), Vec::new()));
            if ev.no_data || ev.below_min_sample {
                continue;
            }
            if let Some(v) = ev.value.filter(|v| v.is_finite()) {
                entry.1.push((idx, v, ev.opps));
            }
        }
    }

    let cells: BTreeMap<String, EtalonCell> =
        acc.into_iter().map(|(k, (sid, vals))| (k, corridor(sid, vals))).collect();
    let id = req.replace_id.clone().unwrap_or_else(|| format!("e{}", now_secs()));
    let summary = EtalonSummary {
        id: id.clone(),
        name,
        popup_id: req.popup_id,
        db_path: req.db_path.clone(),
        created_at: now_secs(),
        members: members.len(),
        total_hands: members.iter().map(|m| m.total_hands).sum(),
    };
    let profile = EtalonProfile {
        summary: summary.clone(),
        filter: req.filter,
        member_list: members,
        cells,
    };
    let raw = serde_json::to_string(&profile).map_err(|e| ApiError::internal(e.to_string()))?;

    let mut cfg = state
        .global_config
        .lock()
        .map_err(|_| ApiError::internal("config lock poisoned"))?;
    let mut index: Vec<EtalonSummary> = cfg
        .get_setting(SETTING_INDEX)?
        .and_then(|r| serde_json::from_str(&r).ok())
        .unwrap_or_default();
    index.retain(|s| s.id != id);
    index.push(summary.clone());
    index.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    cfg.set_setting(&format!("{SETTING_PROFILE_PREFIX}{id}"), &raw)?;
    let raw_index = serde_json::to_string(&index).map_err(|e| ApiError::internal(e.to_string()))?;
    cfg.set_setting(SETTING_INDEX, &raw_index)?;
    Ok(Json(summary))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn corridor_uses_one_value_per_player() {
        let c = corridor(Some("s".into()), vec![(0, 10.0, 100), (1, 20.0, 50), (2, 30.0, 40), (3, 40.0, 30)]);
        assert_eq!(c.n, 4);
        assert_eq!(c.min, Some(10.0));
        assert_eq!(c.max, Some(40.0));
        assert_eq!(c.median, Some(25.0));
        assert_eq!(c.p25, Some(17.5));
        assert_eq!(c.p75, Some(32.5));
    }

    #[test]
    fn corridor_handles_empty_and_single() {
        let e = corridor(None, vec![]);
        assert_eq!((e.n, e.median), (0, None));
        let s = corridor(None, vec![(0, 7.0, 10)]);
        assert_eq!((s.p25, s.p75), (Some(7.0), Some(7.0)));
    }

    #[test]
    fn ids_are_restricted() {
        assert!(valid_id("e1796658027"));
        assert!(!valid_id("../x"));
        assert!(!valid_id(""));
    }
}
