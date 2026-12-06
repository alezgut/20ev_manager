//! Pasha's / foldev exploit lines against fish (heads-up postflop, SRP and 3-bet pots): when the
//! hand in progress reaches the spot of one line, the dynamic HUD names it and the bluff size the
//! research used. Source: `D:\ITSMYLYFE\POKER\Эксплойты против фишей — линии и сайзинги.md`.
//!
//! Lines are written as in the source: `X` check, `B` bet, `C` call, `R` raise, `F` fold, streets
//! separated by dots (flop.turn.river). The villain's line ends with the fold the bet aims at; the
//! hero's line ends with that bet. Roles (PFR / CC, IP / OOP) belong to the villain.

use pd_model::{ActionKind, CanonicalHand, Street};
use serde::Serialize;

pub struct LineRow {
    /// Main line number in the source (1..8); `None` for river continuations.
    pub no: Option<u8>,
    pub villain_pfr: bool,
    pub villain_ip: bool,
    pub villain: &'static str,
    pub hero: &'static str,
    pub srp: &'static str,
    pub three_bet: Option<&'static str>,
    pub note: &'static str,
}

const fn row(
    no: Option<u8>,
    villain_pfr: bool,
    villain_ip: bool,
    villain: &'static str,
    hero: &'static str,
    srp: &'static str,
    three_bet: Option<&'static str>,
    note: &'static str,
) -> LineRow {
    LineRow { no, villain_pfr, villain_ip, villain, hero, srp, three_bet, note }
}

pub const LINES: &[LineRow] = &[
    row(Some(1), false, false, "XF", "B", "90%", Some("90%"), "Кбет IP: сравни 25–33%, крупно и чек"),
    row(Some(2), false, true, "X.F", "X.B", "90%", Some("90%"), "Отложенный кбет OOP после чек-чека"),
    row(Some(3), false, false, "X.XF", "X.B", "125%", Some("90%"), "Отложенный кбет IP — овербет"),
    row(Some(4), true, false, "B.XF", "C.B", "90%", Some("90%"), "Рейзер остановился — забираем"),
    row(Some(5), false, false, "XC.X.XF", "B.X.B", "75–90%", Some("90%"), "Кбет, пауза, ставка ривера"),
    row(Some(6), true, true, "B.X.F", "XC.X.B", "90%", Some("66%"), "Пропустил второй баррель"),
    row(Some(7), true, false, "B.X.XF", "C.X.B", "90%", Some("90%"), "Второй чек рейзера после одной ставки"),
    row(Some(8), true, false, "B.B.XF", "C.C.B", "66%", Some("66%"), "После двух баррелей — меньше"),
    row(None, true, false, "B.XC.XF", "C.B.B", "90%", None, "Продолжение ривера"),
    row(None, false, true, "X.C.F", "X.B.B", "75%", None, "Продолжение ривера"),
    row(None, false, false, "X.XC.XF", "X.B.B", "90–125%", None, "Продолжение ривера"),
    row(None, false, false, "XC.XC.XF", "B.B.B", "66%", None, "Продолжение ривера"),
    row(None, true, false, "X.B.XF", "X.C.B", "125%", None, "Продолжение ривера"),
];

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct LineHintDto {
    /// Villain the line is played against (hand-history name, as the overlay's seats).
    pub name: String,
    pub seat_no: u8,
    /// `B.X.B` — our line, the last letter is the suggested bet.
    pub hero_line: String,
    pub villain_line: String,
    /// Size from the research for this pot type (`90%`), in % of the pot.
    pub size: String,
    pub street: String,
    pub three_bet_pot: bool,
    /// Main line number (1..8), absent for river continuations.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub no: Option<u8>,
    pub note: String,
}

/// Row whose spot is reached: earlier streets match exactly, on the current street (= the
/// line's last) the villain has made his part except the fold and the hero has not acted yet.
pub fn match_line(
    villain_pfr: bool,
    villain_ip: bool,
    three_bet_pot: bool,
    villain_acts: &[String; 3],
    hero_acts: &[String; 3],
    street: usize,
) -> Option<&'static LineRow> {
    if !(1..=3).contains(&street) {
        return None;
    }
    LINES.iter().find(|r| {
        if r.villain_pfr != villain_pfr || r.villain_ip != villain_ip {
            return false;
        }
        if three_bet_pot && r.three_bet.is_none() {
            return false;
        }
        let v: Vec<&str> = r.villain.split('.').collect();
        let h: Vec<&str> = r.hero.split('.').collect();
        if h.len() != street || v.len() != street {
            return false;
        }
        for k in 0..street - 1 {
            if villain_acts[k] != v[k] || hero_acts[k] != h[k] {
                return false;
            }
        }
        let last_v = v[street - 1].strip_suffix('F').unwrap_or(v[street - 1]);
        villain_acts[street - 1] == last_v && hero_acts[street - 1].is_empty()
    })
}

fn letter(a: ActionKind) -> Option<char> {
    Some(match a {
        ActionKind::Check => 'X',
        ActionKind::Bet => 'B',
        ActionKind::Call => 'C',
        ActionKind::Raise => 'R',
        ActionKind::Fold => 'F',
        _ => return None,
    })
}

const STREET_RU: [&str; 3] = ["флоп", "тёрн", "ривер"];

/// Line hint for the hand in progress: heads-up from the flop between the hero and one villain,
/// single-raised or 3-bet pot, no all-in. `villain_ip`: the villain acts after the hero postflop.
pub fn line_hint(ch: &CanonicalHand, hero_idx: usize, villain_idx: usize, villain_ip: bool, street: usize) -> Option<LineHintDto> {
    let hero = ch.players.get(hero_idx)?;
    let villain = ch.players.get(villain_idx)?;
    // Only the two saw the flop.
    let others_out = ch.players.iter().enumerate().all(|(i, p)| {
        i == hero_idx || i == villain_idx || p.folded_street == Some(Street::Preflop)
    });
    if !others_out || hero.folded_street.is_some() || villain.folded_street.is_some() {
        return None;
    }
    // Canonical events name the actor by player index, not by seat number.
    let (hs, vs) = (hero_idx as u8, villain_idx as u8);
    let mut raises = 0;
    let mut last_raiser = None;
    let mut v_acts: [String; 3] = Default::default();
    let mut h_acts: [String; 3] = Default::default();
    for e in &ch.events {
        let a = ActionKind::from_u8(e.action);
        if a == ActionKind::AllIn || a == ActionKind::PostAutoAllin {
            return None;
        }
        if e.street == Street::Preflop as u8 {
            if matches!(a, ActionKind::Raise | ActionKind::Bet) {
                raises += 1;
                last_raiser = Some(e.actor_seat);
            }
            continue;
        }
        let s = e.street as usize;
        if !(1..=3).contains(&s) {
            continue;
        }
        let Some(c) = letter(a) else { continue };
        if e.actor_seat == vs {
            v_acts[s - 1].push(c);
        } else if e.actor_seat == hs {
            h_acts[s - 1].push(c);
        }
    }
    let three_bet_pot = match raises {
        1 => false,
        2 => true,
        _ => return None,
    };
    let villain_pfr = match last_raiser {
        Some(s) if s == vs => true,
        Some(s) if s == hs => false,
        _ => return None,
    };
    let r = match_line(villain_pfr, villain_ip, three_bet_pot, &v_acts, &h_acts, street)?;
    let size = if three_bet_pot { r.three_bet? } else { r.srp };
    Some(LineHintDto {
        name: villain.player_name.clone(),
        seat_no: villain.rec.seat_no,
        hero_line: r.hero.to_string(),
        villain_line: r.villain.to_string(),
        size: size.to_string(),
        street: STREET_RU[street - 1].to_string(),
        three_bet_pot,
        no: r.no,
        note: r.note.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn acts(a: [&str; 3]) -> [String; 3] {
        a.map(|s| s.to_string())
    }

    fn canon(text: &str) -> CanonicalHand {
        use pd_parsers::RoomParser;
        let raw = pd_parsers::group_b::winamax::WinamaxParser.parse_hand(text).unwrap();
        pd_model::canonicalize_hand_in_progress(raw).unwrap()
    }

    #[test]
    fn line_hint_from_a_hand_in_progress() {
        // We open the CO, the fish calls in the BB and checks the flop: line 1.
        let text = "Winamax Poker - CashGame - HandId: #1-2-1796565251 - Holdem no limit (0.10€/0.25€) - 2026/12/06 13:54:11 UTC
Table: 'Lyon' 6-max (real money) Seat #6 is the button
Seat 1: Fishy (25€)
Seat 2: Bob (25€)
Seat 3: Carl (25€)
Seat 4: Dan (25€)
Seat 5: Poker.EXP (25€)
Seat 6: Eve (25€)
*** ANTE/BLINDS ***
Bob posts small blind 0.10€
Fishy posts big blind 0.25€
Dealt to Poker.EXP [Ah Kd]
*** PRE-FLOP *** 
Carl folds
Dan folds
Poker.EXP raises 0.38€ to 0.63€
Eve folds
Bob folds
Fishy calls 0.38€
*** FLOP *** [2d 8d Tc]
Fishy checks
";
        let ch = canon(text);
        let h = ch.players.iter().position(|p| p.player_name == "Poker.EXP").unwrap();
        let v = ch.players.iter().position(|p| p.player_name == "Fishy").unwrap();
        let hint = line_hint(&ch, h, v, false, 1).expect("line 1");
        assert_eq!((hint.no, hint.size.as_str(), hint.seat_no), (Some(1), "90%", 1));
        assert!(line_hint(&ch, h, v, true, 1).is_none());
    }

    #[test]
    fn lines_match_at_the_decision_point() {
        // 1: we raised IP, fish checks the flop.
        let r = match_line(false, false, false, &acts(["X", "", ""]), &acts(["", "", ""]), 1).unwrap();
        assert_eq!(r.no, Some(1));
        // Not after we already acted.
        assert!(match_line(false, false, false, &acts(["X", "", ""]), &acts(["B", "", ""]), 1).is_none());
        // 2: we raised OOP, flop check-check, our turn first.
        let r = match_line(false, true, false, &acts(["X", "", ""]), &acts(["X", "", ""]), 2).unwrap();
        assert_eq!(r.no, Some(2));
        // 3: we raised IP, check-check flop, he checks the turn.
        let r = match_line(false, false, false, &acts(["X", "X", ""]), &acts(["X", "", ""]), 2).unwrap();
        assert_eq!((r.no, r.srp), (Some(3), "125%"));
        // 8: fish raised OOP, bet-bet, checks the river.
        let r = match_line(true, false, false, &acts(["B", "B", "X"]), &acts(["C", "C", ""]), 3).unwrap();
        assert_eq!((r.no, r.srp), (Some(8), "66%"));
        // Continuation: we raised IP, check-check flop, we bet turn, he check-called, checks river.
        let r = match_line(false, false, false, &acts(["X", "XC", "X"]), &acts(["X", "B", ""]), 3).unwrap();
        assert_eq!(r.srp, "90–125%");
        // ... but not in a 3-bet pot (no size in the source).
        assert!(match_line(false, false, true, &acts(["X", "XC", "X"]), &acts(["X", "B", ""]), 3).is_none());
        // Fish raised IP and missed the c-bet: the source has no size for our probe.
        assert!(match_line(true, true, false, &acts(["X", "", ""]), &acts(["X", "", ""]), 2).is_none());
    }
}
