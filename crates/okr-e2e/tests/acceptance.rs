//! Full acceptance run as an ignored integration test.
//!
//! Run with: cargo test -p okr-e2e --test acceptance -- --ignored --nocapture
//! Requires a built `okr` binary (OKR_BIN or target/{debug,release}/okr) and free fixed ports.

use okr_e2e::harness::{locate_okr_binary, Harness, HarnessConfig};
use okr_e2e::report::{completeness_failures, Reporter};

#[tokio::test]
#[ignore = "requires a built okr binary and free E2E ports"]
async fn full_acceptance_suite() {
    let binary = locate_okr_binary().expect("okr binary");
    let cfg = HarnessConfig::from_env().expect("port env knobs");
    let harness = Harness::start(binary, cfg).await.expect("start harness");
    let mut reporter = Reporter::new();
    okr_e2e::scenarios::run_all(&harness, &mut reporter).await;
    harness.shutdown().await;
    let failures =
        completeness_failures(&reporter.names(), reporter.results.len(), reporter.failed());
    for result in reporter.results.iter().filter(|result| !result.ok) {
        eprintln!("FAIL {}: {}", result.name, result.detail);
    }
    assert!(failures.is_empty(), "e2e incomplete: {failures:?}");
}
