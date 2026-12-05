//! Dev tool: dumps a decoded H2N3 HUD/popup profile as JSON (`cargo run -p pd-h2n --example dump_hud -- <file> <out.json>`).
use std::path::Path;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let path = Path::new(&args[1]);
    let prof = pd_h2n::read_and_decode(path, pd_h2n::decode_hud_profile)
        .or_else(|_| pd_h2n::read_and_decode(path, pd_h2n::decode_popup_profile).map(|p| pd_h2n::HudProfile { header: p.header, popup: p.popup, was_encrypted: p.was_encrypted }))
        .expect("decode");
    std::fs::write(&args[2], serde_json::to_vec(&prof).unwrap()).unwrap();
}
