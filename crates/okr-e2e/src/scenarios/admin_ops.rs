//! Admin operations: settings, transfer, password, sessions, audit, CSRF, diagnostics,
//! alerts, log prune/clear and secret-masking sweeps.

use serde_json::json;

use crate::harness::{Harness, MOCK_KEY, MODEL};
use crate::http::{BoxError, Res};
use crate::report::Reporter;

fn code(body: &serde_json::Value) -> &str {
    body["error"]["code"].as_str().unwrap_or("")
}

pub async fn run(h: &Harness, r: &mut Reporter) {
    r.check("settings patch + read back (no hash leak)", || async {
        let before = h.get("/settings").await?;
        let settings = &before["settings"];
        crate::http::require(
            settings["log_retention_days"] == "3",
            format!(
                "default log retention={}, expected 3",
                settings["log_retention_days"]
            ),
        )?;
        crate::http::require(
            settings["auto_sync_models"] == "false",
            format!(
                "default auto_sync_models={}, expected false",
                settings["auto_sync_models"]
            ),
        )?;
        crate::http::require(
            settings["model_sync_interval_ms"] == "10800000",
            format!(
                "default model_sync_interval_ms={}, expected 10800000",
                settings["model_sync_interval_ms"]
            ),
        )?;
        h.patch(
            "/settings",
            json!({"max_retries": "3", "log_retention_days": "7"}),
        )
        .await?;
        let body = h.get("/settings").await?;
        crate::http::require(
            body["settings"]["log_retention_days"] == "7",
            format!("retention={}", body["settings"]["log_retention_days"]),
        )?;
        let text = body["settings"].to_string();
        crate::http::require(
            !text.contains("dashboard_password_hash"),
            "password hash leaked",
        )?;
        crate::http::require(!text.contains("scrypt$"), "password hash leaked")?;
        Ok::<_, BoxError>("defaults retention=3/sync off/3h, retention=7, hash hidden".to_string())
    })
    .await;

    r.check("settings export → import round-trip (password confirmed, logs excluded)", || async {
        let denied = h
            .admin_resp("POST", "/settings/export", Some(json!({"password": "wrong-password"})))
            .await?;
        crate::http::require(denied.status == 401, format!("wrong password export → {}, expected 401", denied.status))?;
        let denied_body = denied.json()?;
        crate::http::require(
            code(&denied_body) == "invalid_password",
            format!("wrong password code={}", code(&denied_body)),
        )?;
        let exported = h
            .admin_resp(
                "POST",
                "/settings/export",
                Some(json!({"password": "123456", "encrypt": false})),
            )
            .await?;
        crate::http::require(exported.ok(), format!("export failed: {}", exported.status))?;
        crate::http::require(
            exported
                .header("content-disposition")
                .unwrap_or_default()
                .starts_with("attachment; filename=\"opencode-router-settings-"),
            format!("unexpected content-disposition: {:?}", exported.header("content-disposition")),
        )?;
        let snapshot = exported.json()?;
        crate::http::require(
            snapshot["kind"] == "opencode-router.settings" && snapshot["version"] == 1,
            format!("unexpected snapshot envelope: {} v{}", snapshot["kind"], snapshot["version"]),
        )?;
        let provider_count = snapshot["providers"].as_array().map(|p| p.len()).unwrap_or(0);
        let model_count = snapshot["models"].as_array().map(|m| m.len()).unwrap_or(0);
        crate::http::require(provider_count > 0, "snapshot must carry the configured providers")?;
        crate::http::require(model_count > 0, "snapshot must carry the configured models")?;
        crate::http::require(!snapshot.to_string().contains("request_logs"), "snapshot must not contain request logs")?;
        crate::http::require(snapshot["settings"]["max_retries"] == "3", format!("snapshot max_retries={}", snapshot["settings"]["max_retries"]))?;
        h.patch("/settings", json!({"max_retries": "9"})).await?;
        let imported = h
            .post("/settings/import", json!({"password": "123456", "data": snapshot}))
            .await?;
        crate::http::require(imported["ok"] == true, "import did not report ok")?;
        crate::http::require(
            imported["imported"]["providers"] == provider_count,
            format!("imported providers={}, expected {provider_count}", imported["imported"]["providers"]),
        )?;
        crate::http::require(
            imported["imported"]["models"] == model_count,
            format!("imported models={}, expected {model_count}", imported["imported"]["models"]),
        )?;
        let after = h.get("/settings").await?;
        crate::http::require(after["settings"]["max_retries"] == "3", format!("restored max_retries={}, expected 3", after["settings"]["max_retries"]))?;
        let rejected = h
            .admin_resp("POST", "/settings/import", Some(json!({"password": "nope", "data": snapshot})))
            .await?;
        crate::http::require(rejected.status == 401, format!("wrong password import → {}, expected 401", rejected.status))?;
        Ok::<_, BoxError>(format!("exported {provider_count} providers / {model_count} models, restored max_retries=3, logs excluded"))
    })
    .await;

    r.check("settings encrypted export → import round-trip", || async {
        let exported = h
            .admin_resp(
                "POST",
                "/settings/export",
                Some(json!({"password": "123456", "encrypt": true})),
            )
            .await?;
        crate::http::require(
            exported.ok(),
            format!("encrypted export failed: {}", exported.status),
        )?;
        let envelope = exported.json()?;
        crate::http::require(
            envelope["kind"] == "opencode-router.settings.encrypted",
            format!("kind={}", envelope["kind"]),
        )?;
        crate::http::require(
            envelope["version"] == 1,
            "encrypted snapshot version must be 1",
        )?;
        crate::http::require(
            envelope["kdf"]["name"] == "scrypt",
            "kdf.name must be scrypt",
        )?;
        crate::http::require(
            envelope["cipher"] == "aes-256-gcm",
            format!("cipher={}", envelope["cipher"]),
        )?;
        crate::http::require(
            envelope["iv"].is_string()
                && envelope["tag"].is_string()
                && envelope["data"].is_string(),
            "encrypted envelope fields missing",
        )?;
        crate::http::require(
            !envelope.to_string().contains("dashboard_password_hash"),
            "encrypted envelope leaked settings in plaintext",
        )?;
        h.patch("/settings", json!({"max_retries": "8"})).await?;
        let imported = h
            .post(
                "/settings/import",
                json!({"password": "123456", "data": envelope}),
            )
            .await?;
        crate::http::require(imported["ok"] == true, "encrypted import did not report ok")?;
        let after = h.get("/settings").await?;
        crate::http::require(
            after["settings"]["max_retries"] == "3",
            format!(
                "encrypted import did not restore max_retries: {}",
                after["settings"]["max_retries"]
            ),
        )?;
        let tampered = h
            .admin_resp(
                "POST",
                "/settings/import",
                Some(json!({"password": "wrong", "data": envelope})),
            )
            .await?;
        crate::http::require(
            tampered.status == 400,
            format!(
                "wrong password encrypted import → {}, expected 400",
                tampered.status
            ),
        )?;
        Ok::<_, BoxError>("encrypted envelope exported, imported, wrong password 400".to_string())
    })
    .await;

    r.check(
        "PATCH /settings ignores inherited prototype keys",
        || async {
            let body = h
                .patch(
                    "/settings",
                    json!({"constructor": 7, "toString": 9, "log_store_bodies": true}),
                )
                .await?;
            let ignored = body["ignored"].as_array().cloned().unwrap_or_default();
            for key in ["constructor", "toString", "log_store_bodies"] {
                crate::http::require(
                    ignored.iter().any(|entry| entry == key),
                    format!("{key} not ignored: {ignored:?}"),
                )?;
            }
            crate::http::require(
                body["settings"].get("constructor").is_none(),
                "constructor was persisted as a setting",
            )?;
            crate::http::require(
                body["changed"]
                    .as_array()
                    .map(|c| c.is_empty())
                    .unwrap_or(false),
                format!("unexpectedly changed {}", body["changed"]),
            )?;
            Ok::<_, BoxError>("ignored=constructor,toString,log_store_bodies".to_string())
        },
    )
    .await;

    r.check(
        "settings validation rejects bad values without partial apply",
        || async {
            let response = h
                .admin_resp(
                    "PATCH",
                    "/settings",
                    Some(json!({"max_retries": "3", "log_retention_days": "0"})),
                )
                .await?;
            let body = response.json()?;
            crate::http::require(
                response.status == 400,
                format!("expected 400, got {}", response.status),
            )?;
            crate::http::require(
                code(&body) == "invalid_request",
                format!("unexpected code {}", code(&body)),
            )?;
            let after = h.get("/settings").await?;
            crate::http::require(
                after["settings"]["log_retention_days"] == "7",
                "a bad setting changed log_retention_days",
            )?;
            crate::http::require(
                after["settings"]["max_retries"] == "3",
                "a rejected patch partially applied max_retries",
            )?;
            Ok::<_, BoxError>("400 invalid_request, no partial apply".to_string())
        },
    )
    .await;

    r.check("password change → new login → revert", || async {
        let change = h
            .admin_resp(
                "POST",
                "/settings/password",
                Some(json!({"currentPassword": "123456", "newPassword": "newpass123"})),
            )
            .await?;
        crate::http::require(
            change.ok(),
            format!("password change failed: {}", change.status),
        )?;
        let login = h.login("newpass123").await?;
        crate::http::require(
            login.ok(),
            format!("login with new password failed: {}", login.status),
        )?;
        let revert = h
            .admin_resp(
                "POST",
                "/settings/password",
                Some(json!({"currentPassword": "newpass123", "newPassword": "newpass456"})),
            )
            .await?;
        crate::http::require(revert.ok(), format!("revert failed: {}", revert.status))?;
        let relogin = h.login("newpass456").await?;
        crate::http::require(
            relogin.ok(),
            format!("login with reverted password failed: {}", relogin.status),
        )?;
        h.set_password("newpass456");
        let old = h
            .admin_raw(
                "POST",
                "/login",
                Some(&json!({"password": "123456"})),
                false,
                &[],
            )
            .await?;
        crate::http::require(
            old.status == 401,
            format!("old password still works ({})", old.status),
        )?;
        Ok::<_, BoxError>("password rotated to newpass456 and old password rejected".to_string())
    })
    .await;

    r.check(
        "password change rejects short, default-equal and wrong-current passwords",
        || async {
            let password = h.current_password();
            for (label, current, new_password) in [
                ("short", password.as_str(), "short"),
                ("default-equal", password.as_str(), "123456"),
                ("wrong-current", "not-the-password", "newpass789"),
            ] {
                let response = h
                    .admin_resp(
                        "POST",
                        "/settings/password",
                        Some(json!({"currentPassword": current, "newPassword": new_password})),
                    )
                    .await?;
                crate::http::require(
                    response.status == 400,
                    format!("{label}: expected 400, got {}", response.status),
                )?;
            }
            Ok::<_, BoxError>("400 for short, default-equal and wrong-current".to_string())
        },
    )
    .await;

    r.check("logout invalidates session", || async {
        let password = h.current_password();
        let login = h.login_fresh(&password).await?;
        crate::http::require(login.ok(), format!("extra login failed: {}", login.status))?;
        let other_cookie = crate::http::extract_cookie(login.header("set-cookie").as_deref())?;
        let logout = h
            .admin_raw("POST", "/logout", None, false, &[("cookie", &other_cookie)])
            .await?;
        crate::http::require(logout.ok(), format!("logout failed: {}", logout.status))?;
        let after = h
            .admin_raw(
                "GET",
                "/bootstrap",
                None,
                false,
                &[("cookie", &other_cookie)],
            )
            .await?;
        crate::http::require(
            after.status == 401,
            format!("expected 401 after logout, got {}", after.status),
        )?;
        Ok::<_, BoxError>("session revoked".to_string())
    })
    .await;

    r.check("audit log records mutations", || async {
        let body = h.get("/audit?limit=50").await?;
        let items = body["items"].as_array().cloned().unwrap_or_default();
        crate::http::require(!items.is_empty(), "expected audit entries")?;
        crate::http::require(
            items.iter().any(|item| item["action"] == "provider.create"),
            "expected provider.create in audit",
        )?;
        Ok::<_, BoxError>(format!("{} entries", items.len()))
    })
    .await;

    r.check(
        "revoke-all sessions covers more than 50 sessions",
        || async {
            let password = h.current_password();
            // Batched concurrent logins: scrypt verification (~1s each in debug builds) would
            // otherwise dominate the suite. Batches stay below the login guard's 10 in-flight
            // reservation cap, which counts concurrent attempts as well as failures.
            let mut cookies = Vec::new();
            for batch in 0..7 {
                let logins = (0..8).map(|_| h.login_fresh(&password));
                let responses = futures_util::future::join_all(logins).await;
                for (offset, response) in responses.into_iter().enumerate() {
                    let index = batch * 8 + offset;
                    let response = response?;
                    crate::http::require(
                        response.ok(),
                        format!("login {index} failed: {}", response.status),
                    )?;
                    cookies.push(crate::http::extract_cookie(
                        response.header("set-cookie").as_deref(),
                    )?);
                    if cookies.len() == 55 {
                        break;
                    }
                }
                if cookies.len() == 55 {
                    break;
                }
            }
            let revoke = h.delete("/settings/sessions").await?;
            crate::http::require(revoke["ok"] == true, "revoke-all did not report ok")?;
            let revoked = revoke["revoked"].as_u64().unwrap_or(0);
            crate::http::require(
                revoked >= 55,
                format!("expected >=55 revoked sessions, got {revoked}"),
            )?;
            let stale = h
                .admin_raw("GET", "/bootstrap", None, false, &[("cookie", &cookies[0])])
                .await?;
            crate::http::require(
                stale.status == 401,
                format!("an old session cookie still works ({})", stale.status),
            )?;
            let current = h.admin_resp("GET", "/bootstrap", None).await?;
            crate::http::require(
                current.ok(),
                format!("the current session was revoked ({})", current.status),
            )?;
            Ok::<_, BoxError>(format!(
                "revoked={revoked}, stale cookie 401, current session intact"
            ))
        },
    )
    .await;

    r.check(
        "T9: per-session revoke by id → 404 unknown, 400 current, ok + audit otherwise",
        || async {
            let password = h.current_password();
            let (first, second) = tokio::join!(h.login_fresh(&password), h.login_fresh(&password));
            let first = first?;
            let second = second?;
            crate::http::require(first.ok(), "extra login failed")?;
            crate::http::require(second.ok(), "extra login failed")?;
            let first_cookie = crate::http::extract_cookie(first.header("set-cookie").as_deref())?;
            let second_cookie =
                crate::http::extract_cookie(second.header("set-cookie").as_deref())?;
            let sid_from_cookie = |value: &str| -> String {
                value
                    .split_once('=')
                    .map(|(_, rest)| rest)
                    .unwrap_or(value)
                    .split('.')
                    .next()
                    .unwrap_or("")
                    .to_string()
            };
            let second_sid = sid_from_cookie(&second_cookie);
            let missing = h
                .admin_resp("DELETE", "/settings/sessions/does-not-exist", None)
                .await?;
            let missing_body = missing.json()?;
            crate::http::require(
                missing.status == 404,
                format!("unknown session expected 404, got {}", missing.status),
            )?;
            crate::http::require(
                code(&missing_body) == "session_not_found",
                format!("unexpected code {}", code(&missing_body)),
            )?;
            let current_sid = sid_from_cookie(&h.cookie());
            let current_attempt = h
                .admin_resp("DELETE", &format!("/settings/sessions/{current_sid}"), None)
                .await?;
            let current_body = current_attempt.json()?;
            crate::http::require(
                current_attempt.status == 400,
                format!(
                    "revoking the current session expected 400, got {}",
                    current_attempt.status
                ),
            )?;
            crate::http::require(
                code(&current_body) == "cannot_revoke_current",
                format!("unexpected code {}", code(&current_body)),
            )?;
            let revoke = h
                .delete(&format!("/settings/sessions/{second_sid}"))
                .await?;
            crate::http::require(
                revoke["ok"] == true && revoke["revoked"] == 1,
                format!("per-session revoke returned {revoke}"),
            )?;
            let stale = h
                .admin_raw(
                    "GET",
                    "/bootstrap",
                    None,
                    false,
                    &[("cookie", &second_cookie)],
                )
                .await?;
            crate::http::require(
                stale.status == 401,
                format!("the revoked session still works ({})", stale.status),
            )?;
            let untouched = h
                .admin_raw(
                    "GET",
                    "/bootstrap",
                    None,
                    false,
                    &[("cookie", &first_cookie)],
                )
                .await?;
            crate::http::require(
                untouched.ok(),
                format!("the other session was revoked too ({})", untouched.status),
            )?;
            let still_current = h.admin_resp("GET", "/bootstrap", None).await?;
            crate::http::require(
                still_current.ok(),
                format!("the current session was revoked ({})", still_current.status),
            )?;
            let audit = h.get("/audit?limit=50").await?;
            crate::http::require(
                audit["items"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default()
                    .iter()
                    .any(|item| item["action"] == "settings.session.revoke"),
                "the per-session revoke wrote no audit row",
            )?;
            Ok::<_, BoxError>(
                "404 session_not_found, 400 cannot_revoke_current, revoked=1, audit row"
                    .to_string(),
            )
        },
    )
    .await;

    r.check("B-20: /admin/api/diagnostics requires a session and reports the documented shape", || async {
        let unauth = h.admin_raw("GET", "/diagnostics", None, false, &[]).await?;
        crate::http::require(unauth.status == 401, format!("unauthenticated diagnostics expected 401, got {}", unauth.status))?;
        // Clear any cooldown left over from the rotation checks so the configuration is healthy.
        let providers = h.get("/providers").await?;
        for provider in providers["providers"].as_array().cloned().unwrap_or_default() {
            if provider["cooldownUntil"].is_u64() {
                let id = provider["id"].as_str().unwrap_or("");
                let _ = h.patch(&format!("/providers/{id}"), json!({"apiKey": MOCK_KEY})).await;
            }
        }
        let report = h.get("/diagnostics").await?;
        crate::http::require(report["scheduler"]["running"] == true, "scheduler should be running")?;
        let storage = &report["storage"];
        {
            let field = "dbPath";
            crate::http::require(
                storage[field].as_str().map(|s| !s.is_empty()).unwrap_or(false),
                format!("storage.{field} missing"),
            )?;
        }
        for field in ["walSizeBytes", "dbSizeBytes", "busyTimeoutMs", "logRows", "attemptRows", "sessionRows"] {
            crate::http::require(
                storage[field].is_number(),
                format!("storage.{field}={} is not numeric", storage[field]),
            )?;
        }
        crate::http::require(
            storage["oldestLogTs"].is_null() || storage["oldestLogTs"].is_number(),
            format!("storage.oldestLogTs={}", storage["oldestLogTs"]),
        )?;
        crate::http::require(
            storage["logRows"].as_u64().unwrap_or(0) > 0,
            "storage.logRows should count the traffic this run produced",
        )?;
        crate::http::require(
            storage["busyTimeoutMs"].as_u64().unwrap_or(0) > 0,
            format!("storage.busyTimeoutMs={} (B-04 pragma missing)", storage["busyTimeoutMs"]),
        )?;
        let checks = report["checks"].as_array().cloned().unwrap_or_default();
        let ids: Vec<&str> = checks.iter().filter_map(|entry| entry["id"].as_str()).collect();
        crate::http::require(
            ids.join(",") == "password.default,providers.enabled,keys.active,models.enabled,version.schema,clock.skew,providers.cooldown",
            format!("unexpected checks: {}", ids.join(",")),
        )?;
        crate::http::require(
            checks.iter().all(|entry| matches!(entry["status"].as_str(), Some("ok" | "warn" | "fail"))),
            "every check needs an ok/warn/fail status",
        )?;
        crate::http::require(
            checks.iter().all(|entry| entry["detail"].as_str().map(|d| !d.is_empty()).unwrap_or(false)),
            "every check needs a detail line",
        )?;
        let warns: Vec<String> = checks
            .iter()
            .filter(|entry| entry["status"] != "ok")
            .filter_map(|entry| entry["id"].as_str().map(str::to_string))
            .collect();
        crate::http::require(warns.is_empty(), format!("expected no warnings after configuration, warns={}", warns.join(",")))?;
        crate::http::require(!report.to_string().contains(MOCK_KEY), "diagnostics leaked provider key material")?;
        Ok::<_, BoxError>("401 unauth, 7 checks, no warnings".to_string())
    })
    .await;

    r.check(
        "B-20: diagnostics on a fresh DB reports the documented warn checks",
        || async {
            let alt = h.start_alt(&[]).await?;
            let result = async {
                let cookie = alt.login("123456").await?;
                let report = alt
                    .admin_json("GET", "/admin/api/diagnostics", &cookie, None)
                    .await?;
                crate::http::require(
                    report["scheduler"]["running"] == true,
                    "fresh server scheduler not running",
                )?;
                crate::http::require(
                    report["storage"]["logRows"] == 0,
                    format!("fresh DB has {} log rows", report["storage"]["logRows"]),
                )?;
                let statuses: std::collections::BTreeMap<String, String> = report["checks"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .filter_map(|entry| {
                        Some((
                            entry["id"].as_str()?.to_string(),
                            entry["status"].as_str()?.to_string(),
                        ))
                    })
                    .collect();
                for id in [
                    "password.default",
                    "providers.enabled",
                    "keys.active",
                    "models.enabled",
                ] {
                    crate::http::require(
                        statuses.get(id).map(String::as_str) == Some("warn"),
                        format!("fresh DB check {id}={:?}, expected warn", statuses.get(id)),
                    )?;
                }
                crate::http::require(
                    statuses.get("clock.skew").map(String::as_str) == Some("ok"),
                    format!("fresh DB clock.skew={:?}", statuses.get("clock.skew")),
                )?;
                Ok::<_, BoxError>("fresh DB warns on password/providers/keys/models".to_string())
            }
            .await;
            alt.stop().await;
            result
        },
    )
    .await;

    r.check(
        "B-20: custom DASHBOARD_PASSWORD is not flagged as password.default",
        || async {
            let alt = h
                .start_alt(&[("DASHBOARD_PASSWORD", "custom-bootstrap-pass")])
                .await?;
            let result = async {
                let cookie = alt.login("custom-bootstrap-pass").await?;
                let report = alt
                    .admin_json("GET", "/admin/api/diagnostics", &cookie, None)
                    .await?;
                let password_check = report["checks"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .find(|entry| entry["id"] == "password.default");
                let status = password_check
                    .as_ref()
                    .and_then(|entry| entry["status"].as_str())
                    .unwrap_or("");
                crate::http::require(
                    status == "ok",
                    format!("password.default={status}, expected ok"),
                )?;
                Ok::<_, BoxError>("custom bootstrap password → password.default ok".to_string())
            }
            .await;
            alt.stop().await;
            result
        },
    )
    .await;

    r.check("B-15: cross-site mutations are rejected, same-origin and login are not", || async {
        let before = h.get("/settings").await?;
        let original_retention = before["settings"]["log_retention_days"].as_str().unwrap_or("3").to_string();
        let cross_site = h
            .admin_resp_headers(
                "PATCH",
                "/settings",
                Some(json!({"log_retention_days": "11"})),
                &[("origin", "https://evil.example")],
            )
            .await?;
        let cross_body = cross_site.json()?;
        crate::http::require(cross_site.status == 403, format!("cross-origin PATCH expected 403, got {}", cross_site.status))?;
        crate::http::require(code(&cross_body) == "cross_site_request", format!("unexpected code {}", code(&cross_body)))?;
        let after_reject = h.get("/settings").await?;
        crate::http::require(
            after_reject["settings"]["log_retention_days"] == original_retention.as_str(),
            format!("the rejected cross-site mutation still changed the setting ({})", after_reject["settings"]["log_retention_days"]),
        )?;
        let sec_fetch = h
            .admin_resp_headers(
                "PATCH",
                "/settings",
                Some(json!({"log_retention_days": "11"})),
                &[("sec-fetch-site", "cross-site")],
            )
            .await?;
        let _ = sec_fetch.text();
        crate::http::require(sec_fetch.status == 403, format!("Sec-Fetch-Site: cross-site expected 403, got {}", sec_fetch.status))?;
        let same_origin_value = format!("http://127.0.0.1:{}", h.port);
        let same_origin = h
            .admin_resp_headers(
                "PATCH",
                "/settings",
                Some(json!({"log_retention_days": "12"})),
                &[("origin", &same_origin_value)],
            )
            .await?;
        crate::http::require(same_origin.ok(), format!("same-origin PATCH failed: {}", same_origin.status))?;
        let after_allowed = h.get("/settings").await?;
        crate::http::require(
            after_allowed["settings"]["log_retention_days"] == "12",
            format!("same-origin PATCH did not apply: {}", after_allowed["settings"]["log_retention_days"]),
        )?;
        let headerless = h
            .admin_resp(
                "PATCH",
                "/settings",
                Some(json!({"log_retention_days": original_retention})),
            )
            .await?;
        crate::http::require(headerless.ok(), format!("header-less PATCH failed: {}", headerless.status))?;
        let password = h.current_password();
        let cross_login = h
            .admin_raw(
                "POST",
                "/login",
                Some(&json!({"password": password})),
                false,
                &[("origin", "https://evil.example"), ("sec-fetch-site", "cross-site")],
            )
            .await?;
        crate::http::require(cross_login.ok(), format!("cross-site login was gated: {}", cross_login.status))?;
        Ok::<_, BoxError>("403 cross_site_request (Origin + Sec-Fetch-Site), no state change; same-origin/header-less/login fine".to_string())
    })
    .await;

    r.check(
        "POST /admin/api/alerts/test rejects a missing webhook with 400 invalid_request",
        || async {
            let response = h
                .admin_resp("POST", "/alerts/test", Some(json!({})))
                .await?;
            let body = response.json()?;
            crate::http::require(
                response.status == 400,
                format!("expected 400, got {}", response.status),
            )?;
            crate::http::require(
                code(&body) == "invalid_request",
                format!("unexpected code {}", code(&body)),
            )?;
            Ok::<_, BoxError>("400 invalid_request without a configured webhook".to_string())
        },
    )
    .await;

    r.check(
        "POST /admin/api/logs/prune validates days strictly",
        || async {
            for bad in [
                json!(0),
                json!("1.5"),
                json!("1e2"),
                json!(3651),
                json!(1.5),
            ] {
                let response = h
                    .admin_resp("POST", "/logs/prune", Some(json!({"days": bad})))
                    .await?;
                crate::http::require(
                    response.status == 400,
                    format!("days={bad} expected 400, got {}", response.status),
                )?;
            }
            let ok = h.post("/logs/prune", json!({"days": 3650})).await?;
            crate::http::require(
                ok.get("removed").map(|v| v.is_u64()).unwrap_or(false),
                format!("expected removed count, got {ok}"),
            )?;
            Ok::<_, BoxError>("400 for 0/1.5/1e2/3651, 3650 accepted".to_string())
        },
    )
    .await;

    r.check("no provider key material in any admin response", || async {
        let endpoints = [
            "/providers",
            "/bootstrap",
            "/models",
            "/keys",
            "/settings",
            "/logs?limit=200",
            "/audit?limit=200",
            "/stats?window=1h",
        ];
        for endpoint in endpoints {
            let response = h.admin_resp("GET", endpoint, None).await?;
            crate::http::require(response.ok(), format!("{endpoint} → {}", response.status))?;
            let text = response.text();
            crate::http::require(
                !text.contains(MOCK_KEY),
                format!("{endpoint} leaked the provider API key"),
            )?;
            crate::http::require(
                !text.contains("\"apiKey\""),
                format!("{endpoint} exposes a raw apiKey field"),
            )?;
        }
        let export = h
            .admin_resp("GET", "/logs/export?format=json", None)
            .await?;
        crate::http::require(export.ok(), format!("log export {}", export.status))?;
        crate::http::require(
            !export.text().contains(MOCK_KEY),
            "log export leaked the provider API key",
        )?;
        Ok::<_, BoxError>(format!(
            "{} admin endpoints + log export clean",
            endpoints.len()
        ))
    })
    .await;

    r.check("DELETE /admin/api/logs clears traffic and invalidates stats cache", || async {
        let before = h.get("/stats?window=1h").await?;
        crate::http::require(
            before["totals"]["requests"].as_u64().unwrap_or(0) > 0,
            "expected traffic before clearing logs",
        )?;
        let cleared = h.delete("/logs").await?;
        crate::http::require(cleared["ok"] == true, "clear did not report ok")?;
        crate::http::require(cleared["removed"].as_u64().unwrap_or(0) > 0, "clear removed no rows")?;
        let logs = h.get("/logs?limit=1").await?;
        crate::http::require(logs["total"] == 0, format!("expected 0 logs after clear, got {}", logs["total"]))?;
        let stats = h.get("/stats?window=1h").await?;
        crate::http::require(
            stats["totals"]["requests"] == 0,
            format!("stats cache kept cleared traffic: {}", stats["totals"]["requests"]),
        )?;
        let response = h
            .gateway(
                "/v1/chat/completions",
                json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}),
            )
            .await?;
        crate::http::require(response.ok(), format!("post-clear gateway status {}", response.status))?;
        let after = h.wait_for_log_total_stable(1, 1_000).await?;
        crate::http::require(after == 1, format!("expected exactly one log row after clear, got {after}"))?;
        Ok::<_, BoxError>("cleared rows, stats cache invalidated, one fresh log row".to_string())
    })
    .await;

    let _: Res<()> = Ok(());
}
