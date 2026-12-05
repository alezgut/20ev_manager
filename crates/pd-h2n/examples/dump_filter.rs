//! Dev tool: dumps H2N3 filters by id as JSON (`cargo run -p pd-h2n --example dump_filter -- <Config dir> <id>...`).
fn main() {
    let args: Vec<String> = std::env::args().collect();
    let cat = pd_h2n::config_importer::scan_h2n3_config(&args[1]).expect("scan");
    for id in &args[2..] {
        let id: i32 = id.parse().unwrap();
        match cat.resolve_filter(id) {
            Some(Ok(f)) => println!("{} {}", id, serde_json::to_string(&f).unwrap()),
            other => println!("{} {:?}", id, other.map(|r| r.err())),
        }
    }
}
