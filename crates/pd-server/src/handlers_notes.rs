//! Player notes: a colour tag and free text per nickname, kept in the global app config so they
//! survive database switches and rebuilds. Shown in the HUD (live table and replayer) and edited
//! from the player's popup window.

use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use axum::extract::State;
use axum::Json;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Arc;

pub const SETTING_PLAYER_NOTES: &str = "player_notes_v1";

/// Colour tags offered in the UI; anything else is dropped.
pub const NOTE_COLORS: [&str; 6] = ["red", "orange", "yellow", "green", "blue", "purple"];

const MAX_TEXT: usize = 2000;
const MAX_NAME: usize = 64;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct PlayerNote {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Serialize)]
pub struct NotesResponse {
    pub notes: BTreeMap<String, PlayerNote>,
}

#[derive(Debug, Deserialize)]
pub struct PutNoteRequest {
    pub name: String,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub text: String,
}

fn load(state: &AppState) -> BTreeMap<String, PlayerNote> {
    state
        .global_config
        .lock()
        .ok()
        .and_then(|cfg| cfg.get_setting(SETTING_PLAYER_NOTES).ok().flatten())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

/// Normalised note: unknown colours dropped, text trimmed and capped. `None` = nothing to keep.
fn clean(color: Option<String>, text: &str) -> Option<(Option<String>, String)> {
    let color = color.filter(|c| NOTE_COLORS.contains(&c.as_str()));
    let mut text = text.trim().to_string();
    if text.chars().count() > MAX_TEXT {
        text = text.chars().take(MAX_TEXT).collect();
    }
    if color.is_none() && text.is_empty() {
        None
    } else {
        Some((color, text))
    }
}

pub async fn list_notes(State(state): State<Arc<AppState>>) -> ApiResult<Json<NotesResponse>> {
    Ok(Json(NotesResponse { notes: load(&state) }))
}

/// Sets (or, when colour and text are both empty, removes) the note of one nickname.
pub async fn put_note(
    State(state): State<Arc<AppState>>,
    Json(req): Json<PutNoteRequest>,
) -> ApiResult<Json<NotesResponse>> {
    let name = req.name.trim().to_string();
    if name.is_empty() || name.chars().count() > MAX_NAME {
        return Err(ApiError::bad_request("invalid player name"));
    }
    let mut cfg = state
        .global_config
        .lock()
        .map_err(|_| ApiError::internal("config lock poisoned"))?;
    let mut notes: BTreeMap<String, PlayerNote> = cfg
        .get_setting(SETTING_PLAYER_NOTES)?
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    match clean(req.color, &req.text) {
        Some((color, text)) => {
            let updated_at = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            notes.insert(name, PlayerNote { color, text, updated_at });
        }
        None => {
            notes.remove(&name);
        }
    }
    let raw = serde_json::to_string(&notes)
        .map_err(|e| ApiError::internal(format!("serialize notes: {e}")))?;
    cfg.set_setting(SETTING_PLAYER_NOTES, &raw)?;
    Ok(Json(NotesResponse { notes }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_drops_unknown_colors_and_empty_notes() {
        assert_eq!(clean(Some("pink".into()), "  "), None);
        assert_eq!(clean(Some("red".into()), " fish "), Some((Some("red".into()), "fish".into())));
        assert_eq!(clean(None, "x"), Some((None, "x".into())));
        let long = "a".repeat(MAX_TEXT + 10);
        assert_eq!(clean(None, &long).unwrap().1.len(), MAX_TEXT);
    }
}
