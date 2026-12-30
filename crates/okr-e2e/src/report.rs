//! Check results, completeness floor and required check names (mirrors F7 in
//! scripts/e2e.ts).

use std::future::Future;
use std::time::Instant;

use crate::http::Res;

pub struct CheckResult {
    pub name: String,
    pub ok: bool,
    pub detail: String,
    pub ms: u128,
}

/// Pinned floor: the suite must never pass vacuously. Bump deliberately when checks are
/// added; a lower number weakens the gate.
pub const MIN_E2E_CHECKS: usize = 148;

/// Stable name substrings that must appear among the recorded checks.
pub const REQUIRED_E2E_CHECK_NAMES: [&str; 4] = [
    "exactly one log row",
    "round-robin distributes",
    "CORS preflight",
    "embeddings surface",
];

/// Returns [] for a healthy run and an actionable list otherwise.
pub fn completeness_failures(names: &[String], total: usize, failed: usize) -> Vec<String> {
    let mut failures = Vec::new();
    if total < MIN_E2E_CHECKS {
        failures.push(if total == 0 {
            format!("no e2e checks ran; the suite passed vacuously (expected at least {MIN_E2E_CHECKS})")
        } else {
            format!("only {total} e2e check(s) ran; at least {MIN_E2E_CHECKS} are required or the suite passes vacuously")
        });
    }
    let missing: Vec<&str> = REQUIRED_E2E_CHECK_NAMES
        .iter()
        .copied()
        .filter(|required| !names.iter().any(|name| name.contains(required)))
        .collect();
    if !missing.is_empty() {
        failures.push(format!(
            "required e2e check(s) did not run: {}",
            missing.join(", ")
        ));
    }
    if failed > 0 {
        failures.push(format!("{failed} e2e check(s) failed"));
    }
    failures
}

pub struct Reporter {
    pub results: Vec<CheckResult>,
    filter: Option<String>,
}

impl Reporter {
    pub fn new() -> Self {
        Self {
            results: Vec::new(),
            filter: None,
        }
    }

    /// Only run checks whose name contains `filter` (debugging aid; disables the floor).
    pub fn with_filter(filter: Option<String>) -> Self {
        Self {
            results: Vec::new(),
            filter,
        }
    }

    pub fn is_filtered(&self) -> bool {
        self.filter.is_some()
    }

    /// Runs one named check, prints PASS/FAIL with timing and records the result.
    pub async fn check<F, Fut>(&mut self, name: &str, f: F)
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Res<String>>,
    {
        if let Some(filter) = &self.filter {
            if !name.contains(filter.as_str()) {
                return;
            }
        }
        let started = Instant::now();
        let outcome = f().await;
        let ms = started.elapsed().as_millis();
        match outcome {
            Ok(detail) => {
                println!(
                    "PASS  {name}  ({ms}ms){}",
                    if detail.is_empty() {
                        String::new()
                    } else {
                        format!(" — {detail}")
                    }
                );
                self.results.push(CheckResult {
                    name: name.to_string(),
                    ok: true,
                    detail,
                    ms,
                });
            }
            Err(error) => {
                let detail = error.to_string();
                println!("FAIL  {name}  ({ms}ms) — {detail}");
                self.results.push(CheckResult {
                    name: name.to_string(),
                    ok: false,
                    detail,
                    ms,
                });
            }
        }
    }

    pub fn names(&self) -> Vec<String> {
        self.results.iter().map(|r| r.name.clone()).collect()
    }
    pub fn failed(&self) -> usize {
        self.results.iter().filter(|r| !r.ok).count()
    }
}

impl Default for Reporter {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn completeness_accepts_healthy_run() {
        let names: Vec<String> = REQUIRED_E2E_CHECK_NAMES
            .iter()
            .map(|required| format!("{required} (fixture)"))
            .collect();
        let mut all = names;
        while all.len() < MIN_E2E_CHECKS {
            all.push(format!("filler {}", all.len()));
        }
        assert!(completeness_failures(&all, MIN_E2E_CHECKS, 0).is_empty());
    }

    #[test]
    fn completeness_flags_floor_breach_missing_names_and_failures() {
        let failures = completeness_failures(&[], 0, 0);
        assert!(failures[0].contains("no e2e checks ran"));
        assert!(failures[0].contains(&format!("at least {MIN_E2E_CHECKS}")));
        let names: Vec<String> = REQUIRED_E2E_CHECK_NAMES
            .iter()
            .map(|s| s.to_string())
            .collect();
        let failures = completeness_failures(&names, MIN_E2E_CHECKS - 1, 0);
        assert!(failures[0].contains(&format!("at least {MIN_E2E_CHECKS}")));
        assert!(failures[0].contains(&format!("{} e2e check(s) ran", MIN_E2E_CHECKS - 1)));
        let failures = completeness_failures(&names, MIN_E2E_CHECKS, 2);
        assert!(failures.iter().any(|f| f.contains("2 e2e check(s) failed")));
        let missing = completeness_failures(&["unrelated".to_string()], MIN_E2E_CHECKS, 0);
        assert!(missing
            .iter()
            .any(|f| f.contains("required e2e check(s) did not run")));
    }

    #[tokio::test]
    async fn reporter_records_pass_and_fail() {
        let mut reporter = Reporter::new();
        reporter
            .check("ok", || async { Ok("fine".to_string()) })
            .await;
        reporter
            .check("bad", || async {
                Err::<String, crate::http::BoxError>("boom".into())
            })
            .await;
        assert_eq!(reporter.results.len(), 2);
        assert!(reporter.results[0].ok);
        assert!(!reporter.results[1].ok);
        assert_eq!(reporter.failed(), 1);
    }
}
