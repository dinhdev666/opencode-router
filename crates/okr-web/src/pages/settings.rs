//! Settings page: gateway readiness, routing/catalog/retention policy, security, sessions,
//! diagnostics, backup & restore and the filtered audit log.

use crate::api::{self, extract_error_message};
use crate::auth::{refresh_auth, use_auth};
use crate::components::{
    children_opt, ConfirmDialog, CopyButton, CopyableId, EmptyState, ErrorNote, Icon, InfoRow,
    Modal, PageHeader, PasswordInput, RelativeTime, SectionCard, SkeletonTable, Switch,
};
use crate::format::{
    format_date_time, format_duration, format_number, format_uptime, now_ms, title_case,
};
use crate::layout::{navigate_to, ReadinessChecklist};
use crate::logic::{
    compute_dirty_keys, field_hint, format_bytes, local_input_to_epoch_ms, parse_backup,
    same_values, settings_defaults, settings_values, snapshot_download_filename, sync_summary,
    to_display_settings, to_server_settings, validate_settings, BackupParse, MAX_SNAPSHOT_BYTES,
};
use crate::pages::{pill_class, s, some_s, FormField};
use crate::readiness::{setup_steps, use_readiness};
use crate::state::{debounced, load_resource, on_cleanup_local, set_document_title, Resource};
use crate::toast::use_toast;
use crate::types::*;
use leptos::prelude::*;
use leptos_router::hooks::use_location;
use serde_json::Value;
use std::collections::HashMap;
use wasm_bindgen::JsCast;
use wasm_bindgen_futures::{spawn_local, JsFuture};

const AUDIT_LIMIT: u32 = 50;
const ROTATION_STRATEGIES: [(&str, &str); 4] = [
    ("round-robin", "Round robin"),
    ("priority", "Priority"),
    ("random", "Random"),
    ("health", "Health weighted"),
];

fn is_true(value: Option<&str>) -> bool {
    matches!(value, Some("true") | Some("1"))
}

fn default_of(key: &str) -> String {
    settings_defaults().get(key).cloned().unwrap_or_default()
}

fn rotation_options(current: &str) -> Vec<(String, String)> {
    let mut options: Vec<(String, String)> = ROTATION_STRATEGIES
        .iter()
        .map(|(value, label)| (value.to_string(), label.to_string()))
        .collect();
    if !options.iter().any(|(value, _)| value == current) {
        options.push((current.to_string(), current.to_string()));
    }
    options
}

fn check_tone(status: &str) -> &'static str {
    if status == "ok" {
        "ok"
    } else if status == "warn" {
        "warn"
    } else {
        "err"
    }
}

fn current_port_label() -> String {
    let Some(window) = web_sys::window() else {
        return "80".into();
    };
    let location = window.location();
    let port = location.port().unwrap_or_default();
    if !port.is_empty() {
        port
    } else if location.protocol().unwrap_or_default() == "https:" {
        "443".into()
    } else {
        "80".into()
    }
}

fn audit_epoch(value: &str) -> Option<f64> {
    if value.is_empty() {
        return None;
    }
    local_input_to_epoch_ms(value)
}

fn replace_audit_query(
    base_search: &str,
    action: &str,
    actor: &str,
    from: &str,
    until: &str,
    offset: u32,
) -> String {
    let mut parts: Vec<String> = base_search
        .trim_start_matches('?')
        .split('&')
        .filter(|p| !p.is_empty())
        .filter(|pair| {
            let key = pair.split('=').next().unwrap_or("");
            !matches!(
                key,
                "auditAction" | "auditActor" | "auditFrom" | "auditUntil" | "auditOffset"
            )
        })
        .map(|pair| pair.to_string())
        .collect();
    let enc = |value: &str| {
        js_sys::encode_uri_component(value)
            .as_string()
            .unwrap_or_default()
    };
    if !action.is_empty() {
        parts.push(format!("auditAction={}", enc(action)));
    }
    if !actor.is_empty() {
        parts.push(format!("auditActor={}", enc(actor)));
    }
    if !from.is_empty() {
        parts.push(format!("auditFrom={}", enc(from)));
    }
    if !until.is_empty() {
        parts.push(format!("auditUntil={}", enc(until)));
    }
    if offset > 0 {
        parts.push(format!("auditOffset={offset}"));
    }
    parts.join("&")
}

fn clear_file_input(id: &str) {
    if let Some(document) = web_sys::window().and_then(|w| w.document()) {
        if let Some(input) = document
            .get_element_by_id(id)
            .and_then(|el| el.dyn_into::<web_sys::HtmlInputElement>().ok())
        {
            input.set_value("");
        }
    }
}

fn snapshot_len(value: &Value, key: &str) -> usize {
    value
        .get(key)
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0)
}

fn snapshot_exported_at(value: &Value) -> f64 {
    value
        .get("exportedAt")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0)
}

#[derive(Clone, Default)]
struct PasswordErrors {
    current: Option<String>,
    next: Option<String>,
    confirm: Option<String>,
    form: Option<String>,
}

#[derive(Clone)]
enum TransferFile {
    Plain { name: String, snapshot: Value },
    Encrypted { envelope: Value },
}

fn field_error_signal(
    field_errors: Signal<HashMap<String, String>>,
    key: &'static str,
) -> Option<Signal<String>> {
    Some(Signal::derive(move || {
        field_errors.get().get(key).cloned().unwrap_or_default()
    }))
}

fn draft_value(draft: RwSignal<Option<SettingsValues>>, key: &'static str) -> Signal<String> {
    Signal::derive(move || {
        draft
            .get()
            .and_then(|values| values.get(key).cloned())
            .unwrap_or_default()
    })
}

#[component]
fn ResetFieldButton(
    label: &'static str,
    #[prop(into)] disabled: Signal<bool>,
    on_reset: Callback<()>,
) -> impl IntoView {
    let aria = format!("Reset {label} to default");
    view! {
        <button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label=aria.clone() title=aria
            disabled=move || disabled.get() on:click=move |_| on_reset.run(())>
            <Icon name="RotateCcw" class="h-3.5 w-3.5"/>
        </button>
    }
}

#[component]
fn SettingsInput(
    id: &'static str,
    #[prop(into)] value: Signal<String>,
    on_input: Callback<String>,
    #[prop(optional_no_strip)] error: Option<Signal<String>>,
    #[prop(default = false)] has_hint: bool,
    #[prop(default = false)] mono: bool,
    #[prop(default = false)] numeric: bool,
    #[prop(optional_no_strip)] max_length: Option<usize>,
    #[prop(optional_no_strip)] placeholder: Option<&'static str>,
    #[prop(default = "text")] input_type: &'static str,
    #[prop(optional_no_strip)] autocomplete: Option<&'static str>,
) -> impl IntoView {
    let err = error.unwrap_or_else(|| Signal::from(String::new()));
    let class = format!(
        "input {}{}",
        if mono { "input-mono " } else { "" },
        if numeric { "num" } else { "" }
    );
    view! {
        <input id=id class=class type=input_type
            prop:value=move || value.get()
            on:input=move |ev| on_input.run(event_target_value(&ev))
            maxlength=max_length.map(|n| n.to_string())
            placeholder=placeholder
            autocomplete=autocomplete
            aria-invalid=move || if err.get().is_empty() { None } else { Some("true") }
            aria-describedby=move || {
                if !err.get().is_empty() { Some(format!("{id}-error")) }
                else if has_hint { Some(format!("{id}-hint")) } else { None }
            }/>
    }
}

#[component]
pub fn SettingsPage() -> impl IntoView {
    set_document_title("Settings · OpenCode Router");
    let toast = use_toast();
    let auth = use_auth();
    let readiness = use_readiness();
    let location = use_location();
    let search_param = location.search;
    let bootstrap = Signal::derive(move || readiness.bootstrap());
    on_cleanup_local(|| api::set_unauthorized_redirects_suspended(false));

    let resource = Resource::<SettingsResponse>::new();
    load_resource(
        resource,
        || "settings".to_string(),
        || true,
        |signal| async move { api::settings_get(signal).await },
    );
    let diagnostics = Resource::<Option<DiagnosticsResponse>>::new();
    load_resource(
        diagnostics,
        || "diagnostics".to_string(),
        || true,
        |signal| async move { api::diagnostics(signal).await },
    );

    // Audit filters live in the URL query string; local signals drive the URL write.
    let initial_query = web_sys::UrlSearchParams::new_with_str(&search_param.get_untracked()).ok();
    let param = |key: &str| {
        initial_query
            .as_ref()
            .and_then(|params| params.get(key))
            .unwrap_or_default()
    };
    let audit_action = RwSignal::new(param("auditAction"));
    let audit_actor = RwSignal::new(param("auditActor"));
    let audit_from = RwSignal::new(param("auditFrom"));
    let audit_until = RwSignal::new(param("auditUntil"));
    let audit_offset = RwSignal::new(param("auditOffset").parse::<u32>().ok().unwrap_or(0));
    Effect::new(move |_| {
        let action = audit_action.get();
        let actor = audit_actor.get();
        let from = audit_from.get();
        let until = audit_until.get();
        let offset = audit_offset.get();
        let current = search_param.get_untracked();
        let next = replace_audit_query(&current, &action, &actor, &from, &until, offset);
        if next != current.trim_start_matches('?') {
            let path = if next.is_empty() {
                "/dashboard/settings".to_string()
            } else {
                format!("/dashboard/settings?{next}")
            };
            navigate_to(&path, true);
        }
    });
    let debounced_action = debounced(Signal::derive(move || audit_action.get()), 300);
    let debounced_actor = debounced(Signal::derive(move || audit_actor.get()), 300);
    let audit_filter_query = move || {
        let mut query: Vec<(String, String)> = Vec::new();
        let action = debounced_action.get().trim().to_string();
        if !action.is_empty() {
            query.push(("action".into(), action));
        }
        let actor = debounced_actor.get().trim().to_string();
        if !actor.is_empty() {
            query.push(("actor".into(), actor));
        }
        if let Some(since) = audit_epoch(&audit_from.get()) {
            query.push(("since".into(), since.to_string()));
        }
        if let Some(until) = audit_epoch(&audit_until.get()) {
            query.push(("until".into(), until.to_string()));
        }
        query
    };
    let audit_list_query = move || {
        let mut query = audit_filter_query();
        query.push(("limit".into(), AUDIT_LIMIT.to_string()));
        query.push(("offset".into(), audit_offset.get().to_string()));
        query
    };
    let audit = Resource::<AuditListResponse>::new();
    let audit_key =
        Signal::derive(move || format!("{:?}|{}", audit_filter_query(), audit_offset.get()));
    load_resource(
        audit,
        move || audit_key.get(),
        || true,
        move |signal| {
            let query = audit_list_query();
            async move { api::audit_list(&query, signal).await }
        },
    );
    let audit_exporting = RwSignal::new(None::<String>);
    let export_audit = move |format: &'static str| {
        audit_exporting.set(Some(format.to_string()));
        let query = audit_filter_query();
        spawn_local(async move {
            match api::audit_export(format, &query).await {
                Ok((truncated, filename)) => {
                    if truncated {
                        toast.warning("Audit export truncated", Some("Only the first 5000 matching entries were written — narrow the filters."));
                    } else {
                        toast.success("Audit export ready", Some(&filename));
                    }
                }
                Err(err) => toast.error("Audit export failed", Some(&extract_error_message(&err))),
            }
            audit_exporting.set(None);
        });
    };

    let settings_view = Signal::derive(move || resource.data.get().map(|data| data.settings));
    let server_settings = Signal::derive(move || {
        settings_view
            .get()
            .map(|view| to_display_settings(&settings_values(&view)))
    });
    let settings = Signal::derive(move || server_settings.get().unwrap_or_else(settings_defaults));
    let password_set = Signal::derive(move || {
        settings_view
            .get()
            .and_then(|view| view.get("passwordSet").and_then(|v| v.as_bool()))
    });
    let password_state = Signal::derive(move || -> &'static str {
        if settings_view.get().is_none() {
            "unknown"
        } else if password_set.get().unwrap_or(false) {
            "set"
        } else {
            "default"
        }
    });
    let password_state_label = Signal::derive(move || match password_state.get() {
        "set" => "Password set".to_string(),
        "default" => "Default password".to_string(),
        _ => {
            if resource.error.get().is_some() {
                "Password state unavailable".to_string()
            } else {
                "Checking password state".to_string()
            }
        }
    });
    let counts = Signal::derive(move || {
        resource
            .data
            .get()
            .map(|data| data.counts)
            .unwrap_or_default()
    });

    let draft = RwSignal::new(None::<SettingsValues>);
    let baseline = RwSignal::new(None::<SettingsValues>);
    Effect::new(move |_| {
        let Some(server) = server_settings.get() else {
            return;
        };
        let current_draft = draft.get();
        let current_baseline = baseline.get();
        if current_draft.is_some()
            && current_baseline.is_some()
            && !same_values(
                current_draft.as_ref().unwrap(),
                current_baseline.as_ref().unwrap(),
            )
        {
            return;
        }
        if current_draft.as_ref() != Some(&server) {
            draft.set(Some(server.clone()));
        }
        if current_baseline.as_ref() != Some(&server) {
            baseline.set(Some(server));
        }
    });
    let draft_ready = Memo::new(move |_| draft.with(|values| values.is_some()));
    let dirty_keys = Signal::derive(move || {
        let current_draft = draft.get();
        let current_server = server_settings.get();
        compute_dirty_keys(current_draft.as_ref(), current_server.as_ref())
    });
    let field_errors = Signal::derive(move || {
        let values = draft.get().unwrap_or_else(|| settings.get());
        validate_settings(&values)
    });
    let invalid_keys = Signal::derive(move || {
        let errors = field_errors.get();
        let mut keys: Vec<String> = errors.keys().cloned().collect();
        keys.sort();
        keys
    });
    let invalid_dirty_keys = Signal::derive(move || {
        let errors = field_errors.get();
        dirty_keys
            .get()
            .into_iter()
            .filter(|key| errors.contains_key(key))
            .collect::<Vec<_>>()
    });
    let stored_out_of_range = Signal::derive(move || {
        invalid_keys
            .get()
            .len()
            .saturating_sub(invalid_dirty_keys.get().len())
    });
    let saving = RwSignal::new(false);
    let patch = move |key: &'static str, value: String| {
        if server_settings.get_untracked().is_none() {
            return;
        }
        draft.update(|current| {
            if let Some(values) = current {
                values.insert(key.to_string(), value);
            }
        });
    };

    let save = move || {
        let Some(current_draft) = draft.get_untracked() else {
            return;
        };
        if server_settings.get_untracked().is_none() {
            return;
        }
        let dirty = dirty_keys.get_untracked();
        if dirty.is_empty() {
            return;
        }
        let invalid = invalid_dirty_keys.get_untracked();
        if !invalid.is_empty() {
            toast.error(
                "Check the highlighted values",
                Some(&format!(
                    "{} changed setting(s) are outside the accepted range.",
                    invalid.len()
                )),
            );
            return;
        }
        let mut payload: SettingsValues = HashMap::new();
        for key in &dirty {
            let mut single: SettingsValues = HashMap::new();
            single.insert(
                key.clone(),
                current_draft.get(key).cloned().unwrap_or_default(),
            );
            let converted = to_server_settings(&single);
            if let Some(value) = converted.get(key) {
                payload.insert(key.clone(), value.clone());
            }
        }
        saving.set(true);
        spawn_local(async move {
            match api::settings_patch(serde_json::json!(payload)).await {
                Ok(result) => {
                    let next_display = to_display_settings(&settings_values(&result.settings));
                    draft.set(Some(next_display.clone()));
                    baseline.set(Some(next_display));
                    let new_settings = result.settings.clone();
                    resource.data.update(|current| {
                        if let Some(current) = current {
                            current.settings = new_settings;
                        }
                    });
                    readiness.refresh();
                    if !result.ignored.is_empty() {
                        toast.warning(
                            "Some settings were ignored",
                            Some(&format!("Not applied: {}", result.ignored.join(", "))),
                        );
                    } else {
                        let count = result.changed.len();
                        toast.success(
                            "Settings saved",
                            Some(&format!(
                                "{count} value{} updated.",
                                if count == 1 { "" } else { "s" }
                            )),
                        );
                    }
                }
                Err(err) => toast.error("Save failed", Some(&extract_error_message(&err))),
            }
            saving.set(false);
        });
    };
    let confirm_reload = RwSignal::new(false);
    let reload_settings = move || {
        if !dirty_keys.get_untracked().is_empty() {
            confirm_reload.set(true);
            return;
        }
        resource.refresh();
        audit.refresh();
    };
    let discard_and_reload = move || {
        confirm_reload.set(false);
        draft.set(None);
        baseline.set(None);
        resource.refresh();
        audit.refresh();
    };

    // Password form
    let pw_current = RwSignal::new(String::new());
    let pw_next = RwSignal::new(String::new());
    let pw_confirm = RwSignal::new(String::new());
    let pw_errors = RwSignal::new(PasswordErrors::default());
    let changing_password = RwSignal::new(false);
    let changing_password_ref = RwSignal::new(false);
    let pw_error_current = Signal::derive(move || pw_errors.get().current.unwrap_or_default());
    let pw_error_next = Signal::derive(move || pw_errors.get().next.unwrap_or_default());
    let pw_error_confirm = Signal::derive(move || pw_errors.get().confirm.unwrap_or_default());
    let pw_error_form = Signal::derive(move || pw_errors.get().form.unwrap_or_default());
    let change_password = move || {
        if changing_password_ref.get_untracked() {
            return;
        }
        let current = pw_current.get_untracked();
        let next = pw_next.get_untracked();
        let confirm = pw_confirm.get_untracked();
        let mut errors = PasswordErrors::default();
        if next.encode_utf16().count() < 4 {
            errors.next = Some("New password must be at least 4 characters.".into());
        }
        if next != confirm {
            errors.confirm = Some("The confirmation does not match.".into());
        }
        if errors.next.is_some() || errors.confirm.is_some() {
            pw_errors.set(errors);
            return;
        }
        changing_password_ref.set(true);
        changing_password.set(true);
        spawn_local(async move {
            match api::settings_password(&current, &next).await {
                Ok(_) => {
                    pw_current.set(String::new());
                    pw_next.set(String::new());
                    pw_confirm.set(String::new());
                    pw_errors.set(PasswordErrors::default());
                    auth.refresh();
                    resource.refresh();
                    toast.success(
                        "Password updated",
                        Some("Other dashboard sessions were invalidated."),
                    );
                }
                Err(err) => {
                    let message = extract_error_message(&err);
                    let mut next_errors = PasswordErrors::default();
                    if err.is_invalid_password() {
                        next_errors.current = Some(message);
                    } else {
                        next_errors.form = Some(message);
                    }
                    pw_errors.set(next_errors);
                }
            }
            changing_password_ref.set(false);
            changing_password.set(false);
        });
    };

    // Sessions and signing secret
    let confirm_rotate = RwSignal::new(false);
    let rotating = RwSignal::new(false);
    let rotating_ref = RwSignal::new(false);
    let new_secret = RwSignal::new(None::<String>);
    let secret_copy_ok = RwSignal::new(false);
    let secret_manual_confirm = RwSignal::new(false);
    let secret_info = RwSignal::new(None::<(Value, String)>);
    let confirm_revoke = RwSignal::new(false);
    let revoking = RwSignal::new(false);
    let revoking_ref = RwSignal::new(false);
    let revoke_target = RwSignal::new(None::<SessionInfo>);
    let revoking_session = RwSignal::new(None::<String>);
    let revoke_session = move || {
        if revoking_session.get_untracked().is_some() {
            return;
        }
        let Some(target) = revoke_target.get_untracked() else {
            return;
        };
        revoking_session.set(Some(target.id.clone()));
        spawn_local(async move {
            match api::settings_revoke_session(&target.id).await {
                Ok(_) => {
                    revoke_target.set(None);
                    resource.refresh();
                    toast.success(
                        "Session revoked",
                        Some("That browser has to sign in again."),
                    );
                }
                Err(err) => toast.error(
                    "Could not revoke session",
                    Some(&extract_error_message(&err)),
                ),
            }
            revoking_session.set(None);
        });
    };
    let revoke_sessions = move || {
        if revoking_ref.get_untracked() {
            return;
        }
        revoking_ref.set(true);
        revoking.set(true);
        spawn_local(async move {
            match api::settings_revoke_sessions().await {
                Ok(result) => {
                    let revoked = result
                        .get("revoked")
                        .and_then(|v| v.as_f64())
                        .unwrap_or(0.0);
                    confirm_revoke.set(false);
                    resource.refresh();
                    toast.success(
                        "Sessions revoked",
                        Some(&format!(
                            "{} session(s) signed out.",
                            format_number(Some(revoked))
                        )),
                    );
                }
                Err(err) => toast.error(
                    "Could not revoke sessions",
                    Some(&extract_error_message(&err)),
                ),
            }
            revoking_ref.set(false);
            revoking.set(false);
        });
    };
    let rotate_secret = move || {
        if rotating_ref.get_untracked() {
            return;
        }
        rotating_ref.set(true);
        api::set_unauthorized_redirects_suspended(true);
        rotating.set(true);
        spawn_local(async move {
            match api::settings_rotate_secret().await {
                Ok(result) => {
                    confirm_rotate.set(false);
                    secret_copy_ok.set(false);
                    secret_manual_confirm.set(false);
                    new_secret.set(Some(result.secret));
                    secret_info.set(Some((result.sessions_revoked, result.notes)));
                    toast.warning("Secret rotated", Some("Every dashboard session was signed out. Store the secret, then sign in again."));
                }
                Err(err) => {
                    api::set_unauthorized_redirects_suspended(false);
                    toast.error("Rotation failed", Some(&extract_error_message(&err)));
                }
            }
            rotating_ref.set(false);
            rotating.set(false);
        });
    };
    let acknowledge_secret = move || {
        api::set_unauthorized_redirects_suspended(false);
        new_secret.set(None);
        secret_copy_ok.set(false);
        secret_manual_confirm.set(false);
        secret_info.set(None);
        spawn_local(async move {
            refresh_auth(auth).await;
            navigate_to("/login", true);
        });
    };

    // Catalog sync and test alert
    let syncing = RwSignal::new(false);
    let syncing_ref = RwSignal::new(false);
    let testing_alert = RwSignal::new(false);
    let testing_alert_ref = RwSignal::new(false);
    let sync_now = move || {
        if syncing_ref.get_untracked() {
            return;
        }
        syncing_ref.set(true);
        syncing.set(true);
        spawn_local(async move {
            match api::models_sync(None).await {
                Ok(result) => {
                    readiness.refresh();
                    resource.refresh();
                    diagnostics.refresh();
                    let (tone, title, message) = sync_summary(&result);
                    match tone {
                        "error" => toast.error(&title, Some(&message)),
                        "warning" => toast.warning(&title, Some(&message)),
                        _ => toast.success(&title, Some(&message)),
                    }
                }
                Err(err) => toast.error("Sync failed", Some(&extract_error_message(&err))),
            }
            syncing_ref.set(false);
            syncing.set(false);
        });
    };
    let test_alert = move || {
        if testing_alert_ref.get_untracked() {
            return;
        }
        testing_alert_ref.set(true);
        testing_alert.set(true);
        spawn_local(async move {
            match api::settings_test_alert().await {
                Ok(_) => toast.success("Test alert sent", Some("Check the webhook receiver.")),
                Err(err) => toast.error("Test alert failed", Some(&extract_error_message(&err))),
            }
            testing_alert_ref.set(false);
            testing_alert.set(false);
        });
    };

    // Backup & restore
    let transfer_action = RwSignal::new(None::<&'static str>);
    let transfer_password = RwSignal::new(String::new());
    let transfer_error = RwSignal::new(None::<String>);
    let transfer_form_error = RwSignal::new(None::<String>);
    let transfer_busy = RwSignal::new(false);
    let transfer_encrypt = RwSignal::new(false);
    let transfer_file = RwSignal::new(None::<TransferFile>);
    let transfer_parse_error = RwSignal::new(None::<String>);
    let transfer_confirm = RwSignal::new(String::new());
    let transfer_result = RwSignal::new(None::<SettingsImportResult>);
    let transfer_confirm_valid = Signal::derive(move || {
        transfer_confirm
            .get()
            .trim()
            .eq_ignore_ascii_case("restore")
    });
    let transfer_password_invalid = Signal::derive(move || transfer_error.get().is_some());
    let last_transfer_password = RwSignal::new(String::new());
    Effect::new(move |_| {
        let current = transfer_password.get();
        if current != last_transfer_password.get_untracked() {
            last_transfer_password.set(current);
            transfer_error.set(None);
            transfer_form_error.set(None);
        }
    });
    let open_transfer = move |action: &'static str| {
        transfer_action.set(Some(action));
        transfer_password.set(String::new());
        transfer_error.set(None);
        transfer_form_error.set(None);
        transfer_file.set(None);
        transfer_parse_error.set(None);
        transfer_confirm.set(String::new());
        transfer_encrypt.set(false);
        if action == "export" {
            transfer_result.set(None);
        }
    };
    let close_transfer = move || {
        transfer_action.set(None);
        transfer_password.set(String::new());
        transfer_error.set(None);
        transfer_form_error.set(None);
        transfer_file.set(None);
        transfer_parse_error.set(None);
        transfer_confirm.set(String::new());
        clear_file_input("transfer-file");
    };
    let pick_transfer_file = move |file: Option<web_sys::File>| {
        transfer_parse_error.set(None);
        transfer_file.set(None);
        let Some(file) = file else {
            return;
        };
        if file.size() > MAX_SNAPSHOT_BYTES {
            transfer_parse_error.set(Some(
                "The file is larger than the 16 MiB backup limit.".into(),
            ));
            return;
        }
        let name = file.name();
        spawn_local(async move {
            let text = match JsFuture::from(file.text()).await {
                Ok(value) => value.as_string().unwrap_or_default(),
                Err(_) => {
                    transfer_parse_error.set(Some("The selected file could not be read.".into()));
                    return;
                }
            };
            let value: Value = match serde_json::from_str(&text) {
                Ok(value) => value,
                Err(_) => {
                    transfer_parse_error.set(Some("The selected file is not valid JSON.".into()));
                    return;
                }
            };
            match parse_backup(&value) {
                Err(error) => transfer_parse_error.set(Some(error)),
                Ok(BackupParse::Encrypted(envelope)) => {
                    let _ = name;
                    transfer_file.set(Some(TransferFile::Encrypted { envelope }));
                }
                Ok(BackupParse::Plain(snapshot)) => {
                    transfer_file.set(Some(TransferFile::Plain { name, snapshot }))
                }
            }
        });
    };
    let export_snapshot = move || {
        if transfer_busy.get_untracked() {
            return;
        }
        transfer_busy.set(true);
        transfer_error.set(None);
        transfer_form_error.set(None);
        let password = transfer_password.get_untracked();
        let encrypt = transfer_encrypt.get_untracked();
        spawn_local(async move {
            match api::settings_export_snapshot(&password, encrypt).await {
                Ok((snapshot, filename)) => {
                    let filename = snapshot_download_filename(
                        if filename.is_empty() {
                            None
                        } else {
                            Some(filename.as_str())
                        },
                        &snapshot,
                        now_ms(),
                    );
                    let text = serde_json::to_string_pretty(&snapshot)
                        .unwrap_or_else(|_| snapshot.to_string());
                    api::download_text(&text, &filename);
                    close_transfer();
                    toast.success(
                        "Backup downloaded",
                        Some(&format!("{filename} — store it somewhere safe.")),
                    );
                }
                Err(err) => {
                    let message = extract_error_message(&err);
                    if err.is_invalid_password() {
                        transfer_error.set(Some(message));
                    } else {
                        transfer_form_error.set(Some(message));
                    }
                }
            }
            transfer_busy.set(false);
        });
    };
    let import_snapshot = move || {
        if transfer_busy.get_untracked() {
            return;
        }
        let Some(file) = transfer_file.get_untracked() else {
            return;
        };
        if !transfer_confirm_valid.get_untracked() {
            return;
        }
        transfer_busy.set(true);
        transfer_error.set(None);
        transfer_form_error.set(None);
        let password = transfer_password.get_untracked();
        let data = match file {
            TransferFile::Plain { snapshot, .. } => snapshot,
            TransferFile::Encrypted { envelope, .. } => envelope,
        };
        spawn_local(async move {
            match api::settings_import_snapshot(&password, &data).await {
                Ok(result) => {
                    transfer_result.set(Some(result.clone()));
                    draft.set(None);
                    baseline.set(None);
                    close_transfer();
                    transfer_file.set(None);
                    clear_file_input("transfer-file");
                    readiness.refresh();
                    resource.refresh();
                    audit.refresh();
                    let imported = result.imported;
                    toast.success(
                        "Backup restored",
                        Some(&format!(
                            "{} provider(s) · {} model(s) · {} key(s) · {} setting(s) restored",
                            format_number(Some(imported.providers as f64)),
                            format_number(Some(imported.models as f64)),
                            format_number(Some(imported.api_keys as f64)),
                            format_number(Some(imported.settings as f64))
                        )),
                    );
                }
                Err(err) => {
                    let message = extract_error_message(&err);
                    if err.is_invalid_password() {
                        transfer_error.set(Some(message));
                    } else {
                        transfer_form_error.set(Some(message));
                    }
                }
            }
            transfer_busy.set(false);
        });
    };

    let refresh_system = move || {
        resource.refresh();
        diagnostics.refresh();
    };
    let diagnostics_payload = Signal::derive(move || diagnostics.data.get().flatten());
    let diagnostics_worst = Signal::derive(move || {
        diagnostics_payload.get().and_then(|payload| {
            if payload.checks.is_empty() {
                return None;
            }
            if payload.checks.iter().any(|check| check.status == "fail") {
                Some("fail")
            } else if payload.checks.iter().any(|check| check.status == "warn") {
                Some("warn")
            } else {
                Some("ok")
            }
        })
    });
    let audit_total = Signal::derive(move || audit.data.get().map(|data| data.total).unwrap_or(0));
    let audit_page_count = Signal::derive(move || {
        (((audit_total.get() as f64) / AUDIT_LIMIT as f64).ceil() as u32).max(1)
    });

    let save_disabled = Signal::derive(move || {
        draft.get().is_none() || dirty_keys.get().is_empty() || !invalid_dirty_keys.get().is_empty()
    });
    let save_label = Signal::derive(move || {
        if draft.get().is_none() {
            "Loading settings".to_string()
        } else if !invalid_dirty_keys.get().is_empty() {
            format!("{} invalid", invalid_dirty_keys.get().len())
        } else if dirty_keys.get().is_empty() {
            "Saved".to_string()
        } else {
            let n = dirty_keys.get().len();
            format!("Save {n} change{}", if n == 1 { "" } else { "s" })
        }
    });
    let save_title = Signal::derive(move || {
        if draft.get().is_none() {
            Some("Waiting for the current settings to load.".to_string())
        } else if !invalid_dirty_keys.get().is_empty() {
            Some("Fix the highlighted values before saving.".to_string())
        } else {
            None
        }
    });

    view! {
        <div>
            <PageHeader eyebrow="Administration" title="Settings"
                description="Routing policy, retention, security and diagnostics. Changes apply to new requests immediately."
                actions=children_opt(move || view! {
                    <button type="button" class="btn btn-ghost btn-icon" aria-label="Reload settings" title="Reload settings" on:click=move |_| reload_settings()>
                        <span class=move || if resource.refreshing.get() { "flex spin" } else { "flex" }><Icon name="RefreshCw" class="h-4 w-4"/></span>
                    </button>
                    {move || {
                        let count = stored_out_of_range.get();
                        if count == 0 { return None; }
                        Some(view! { <span class=pill_class("warn")>{format!("{count} stored value{} out of range", if count == 1 { "" } else { "s" })}</span> })
                    }}
                    <button type="button" class="btn btn-primary" disabled=move || save_disabled.get() || saving.get()
                        aria-busy=move || if saving.get() { Some("true") } else { None }
                        title=move || save_title.get() on:click=move |_| save()>
                        {move || if saving.get() { view! { <Icon name="LoaderCircle" class="spin h-4 w-4"/> }.into_any() } else { view! { <Icon name="Save" class="h-4 w-4"/> }.into_any() }}
                        {move || save_label.get()}
                    </button>
                })/>

            {move || resource.error.get().map(|message| view! {
                <ErrorNote class="mb-4" message=s(message) on_retry=Some(Callback::new(move |_| resource.refresh()))/>
            })}

            <SectionCard class_name="mb-4" title="Gateway readiness"
                description=some_s("The gateway needs a provider, an enabled model and an API key before /v1 traffic is accepted.")
                icon=Some("ShieldCheck")
                action=children_opt(move || view! {
                    {move || {
                        let ready = bootstrap.get().map(|b| b.gateway_ready).unwrap_or(false);
                        view! { <span class=pill_class(if ready { "ok" } else { "warn" })>{if ready { "Gateway ready" } else { "Setup needed" }}</span> }
                    }}
                })>
                {move || { let list = setup_steps(bootstrap.get().as_ref()); view! { <ReadinessChecklist steps=list/> } }}
                <div class="mt-4 flex flex-wrap items-center gap-2">
                    <button type="button" class="btn btn-secondary btn-sm" disabled=move || syncing.get()
                        aria-busy=move || if syncing.get() { Some("true") } else { None } on:click=move |_| sync_now()>
                        {move || if syncing.get() { view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any() } else { view! { <Icon name="Zap" class="h-3.5 w-3.5"/> }.into_any() }}
                        "Sync models now"
                    </button>
                    {move || {
                        let b = bootstrap.get();
                        view! {
                            <span class="hint">"Last sync "<RelativeTime ts=b.as_ref().and_then(|b| b.synced_at) fallback="never" interval_ms=60_000/>
                                {b.and_then(|b| b.sync_provider_id).map(|id| format!(" · {id}")).unwrap_or_default()}
                            </span>
                        }
                    }}
                    <a href="/dashboard/providers" class="btn btn-ghost btn-sm" on:click=move |ev| { ev.prevent_default(); navigate_to("/dashboard/providers", false); }>
                        "Providers "<Icon name="ArrowUpRight" class="h-3 w-3"/>
                    </a>
                    <a href="/dashboard/keys" class="btn btn-ghost btn-sm" on:click=move |ev| { ev.prevent_default(); navigate_to("/dashboard/keys", false); }>
                        "API keys "<Icon name="ArrowUpRight" class="h-3 w-3"/>
                    </a>
                </div>
            </SectionCard>

            <div class="mb-4 grid gap-3 xl:grid-cols-2">
                <SectionCard title="Routing" description=some_s("Rotation, retries, timeouts and the upstream request identity") icon=Some("SlidersHorizontal")>
                    {move || {
                        if !draft_ready.get() { return view! { <SkeletonTable rows=4 cols=2/> }.into_any(); }
                        let err_retries = field_error_signal(field_errors, "max_retries");
                        let err_cooldown = field_error_signal(field_errors, "provider_cooldown_ms");
                        let err_timeout = field_error_signal(field_errors, "request_timeout_ms");
                        let err_stream = field_error_signal(field_errors, "stream_idle_timeout_ms");
                        let err_max_bytes = field_error_signal(field_errors, "upstream_response_max_bytes");
                        let err_agent = field_error_signal(field_errors, "upstream_user_agent");
                        let err_error_rate = field_error_signal(field_errors, "alert_error_rate_threshold_percent");
                        let d_retries = default_of("max_retries");
                        let d_cooldown = default_of("provider_cooldown_ms");
                        let d_timeout = default_of("request_timeout_ms");
                        let d_stream = default_of("stream_idle_timeout_ms");
                        let d_max_bytes = default_of("upstream_response_max_bytes");
                        let d_agent = default_of("upstream_user_agent");
                        let d_error_rate = default_of("alert_error_rate_threshold_percent");
                        let d_alert_quota = default_of("alert_event_quota");
                        let d_alert_rate = default_of("alert_event_rate_limit");
                        view! {
                            <div class="space-y-4">
                                <FormField label="Rotation strategy" html_for=Some("set-rotation") hint=some_s("How providers are ordered for each request.")>
                                    <select id="set-rotation" class="select" aria-describedby="set-rotation-hint" prop:value=move || draft.get().and_then(|d| d.get("rotation_strategy").cloned()).unwrap_or_else(|| "round-robin".into())
                                        on:change=move |ev| patch("rotation_strategy", event_target_value(&ev))>
                                        {move || { let current = draft.get().and_then(|d| d.get("rotation_strategy").cloned()).unwrap_or_else(|| "round-robin".into());
                                            rotation_options(&current).into_iter().map(|(value, label)| view! { <option value=value.clone()>{label}</option> }).collect_view() }}
                                    </select>
                                </FormField>
                                <div class="grid gap-3.5 sm:grid-cols-2">
                                    <FormField label="Max attempts" html_for=Some("set-retries") error=err_retries hint=some_s(field_hint("max_retries"))
                                        action=children_opt(move || { let d = d_retries.clone(); let d2 = d.clone(); view! {
                                            <ResetFieldButton label="Max attempts" disabled=Signal::derive(move || draft_value(draft, "max_retries").get() == d2)
                                                on_reset=Callback::new(move |_| patch("max_retries", d.clone()))/>
                                        } })>
                                        <SettingsInput id="set-retries" value=draft_value(draft, "max_retries") numeric=true error=err_retries has_hint=true
                                            on_input=Callback::new(move |value: String| patch("max_retries", value))/>
                                    </FormField>
                                    <FormField label="Cooldown after failure" html_for=Some("set-cooldown") error=err_cooldown hint=some_s(field_hint("provider_cooldown_ms"))
                                        action=children_opt(move || { let d = d_cooldown.clone(); let d2 = d.clone(); view! {
                                            <ResetFieldButton label="Cooldown after failure" disabled=Signal::derive(move || draft_value(draft, "provider_cooldown_ms").get() == d2)
                                                on_reset=Callback::new(move |_| patch("provider_cooldown_ms", d.clone()))/>
                                        } })>
                                        <SettingsInput id="set-cooldown" value=draft_value(draft, "provider_cooldown_ms") numeric=true error=err_cooldown has_hint=true
                                            on_input=Callback::new(move |value: String| patch("provider_cooldown_ms", value))/>
                                    </FormField>
                                    <FormField label="Upstream timeout" html_for=Some("set-timeout") error=err_timeout hint=some_s(field_hint("request_timeout_ms"))
                                        action=children_opt(move || { let d = d_timeout.clone(); let d2 = d.clone(); view! {
                                            <ResetFieldButton label="Upstream timeout" disabled=Signal::derive(move || draft_value(draft, "request_timeout_ms").get() == d2)
                                                on_reset=Callback::new(move |_| patch("request_timeout_ms", d.clone()))/>
                                        } })>
                                        <SettingsInput id="set-timeout" value=draft_value(draft, "request_timeout_ms") numeric=true error=err_timeout has_hint=true
                                            on_input=Callback::new(move |value: String| patch("request_timeout_ms", value))/>
                                    </FormField>
                                    <div class="flex items-end pb-1">
                                        <Switch checked=Signal::derive(move || is_true(draft.get().and_then(|d| d.get("model_allow_unknown").cloned()).as_deref()))
                                            on_change=Callback::new(move |next: bool| patch("model_allow_unknown", if next { "true".into() } else { "false".into() }))
                                            label="Allow unknown models" description=Some("Pass through models missing from the catalog.")/>
                                    </div>
                                </div>
                                <FormField label="Stream idle timeout" html_for=Some("set-stream-idle") error=err_stream hint=some_s(field_hint("stream_idle_timeout_ms"))
                                    action=children_opt(move || { let d = d_stream.clone(); let d2 = d.clone(); view! {
                                        <ResetFieldButton label="Stream idle timeout" disabled=Signal::derive(move || draft_value(draft, "stream_idle_timeout_ms").get() == d2)
                                            on_reset=Callback::new(move |_| patch("stream_idle_timeout_ms", d.clone()))/>
                                    } })>
                                    <SettingsInput id="set-stream-idle" value=draft_value(draft, "stream_idle_timeout_ms") numeric=true error=err_stream has_hint=true
                                        on_input=Callback::new(move |value: String| patch("stream_idle_timeout_ms", value))/>
                                </FormField>
                                <FormField label="Max upstream response size" html_for=Some("set-upstream-max-bytes") error=err_max_bytes hint=some_s(field_hint("upstream_response_max_bytes"))
                                    action=children_opt(move || { let d = d_max_bytes.clone(); let d2 = d.clone(); view! {
                                        <ResetFieldButton label="Max upstream response size" disabled=Signal::derive(move || draft_value(draft, "upstream_response_max_bytes").get() == d2)
                                            on_reset=Callback::new(move |_| patch("upstream_response_max_bytes", d.clone()))/>
                                    } })>
                                    <SettingsInput id="set-upstream-max-bytes" value=draft_value(draft, "upstream_response_max_bytes") numeric=true error=err_max_bytes has_hint=true
                                        on_input=Callback::new(move |value: String| patch("upstream_response_max_bytes", value))/>
                                </FormField>
                                <FormField label="Upstream User-Agent" html_for=Some("set-user-agent") error=err_agent
                                    hint=some_s("User-Agent the gateway sends upstream. At most 200 characters, no line breaks.")
                                    action=children_opt(move || { let d = d_agent.clone(); let d2 = d.clone(); view! {
                                        <ResetFieldButton label="Upstream User-Agent" disabled=Signal::derive(move || draft_value(draft, "upstream_user_agent").get() == d2)
                                            on_reset=Callback::new(move |_| patch("upstream_user_agent", d.clone()))/>
                                    } })>
                                    <SettingsInput id="set-user-agent" value=draft_value(draft, "upstream_user_agent") mono=true max_length=Some(200)
                                        placeholder=Some("opencode-router/1.0") error=err_agent has_hint=true
                                        on_input=Callback::new(move |value: String| patch("upstream_user_agent", value))/>
                                </FormField>
                                <div class="grid gap-3.5 sm:grid-cols-2">
                                    <FormField label="Alert webhook URL" html_for=Some("set-alert-url") hint=some_s("Optional outbound incident webhook. Empty disables alerts.")>
                                        <SettingsInput id="set-alert-url" value=draft_value(draft, "alert_webhook_url") mono=true has_hint=true
                                            placeholder=Some("https://alerts.example.com/hook")
                                            on_input=Callback::new(move |value: String| patch("alert_webhook_url", value))/>
                                    </FormField>
                                    <FormField label="Alert webhook secret" html_for=Some("set-alert-secret") hint=some_s("Leave blank to keep the stored secret; enter a new one to replace it.")>
                                        <SettingsInput id="set-alert-secret" value=draft_value(draft, "alert_webhook_secret") mono=true input_type="password"
                                            autocomplete=Some("new-password") has_hint=true
                                            on_input=Callback::new(move |value: String| patch("alert_webhook_secret", value))/>
                                    </FormField>
                                </div>
                                <div class="flex flex-wrap items-end gap-3">
                                    <FormField label="Minimum alert severity" html_for=Some("set-alert-severity")>
                                        <select id="set-alert-severity" class="select" prop:value=move || draft.get().and_then(|d| d.get("alert_min_severity").cloned()).unwrap_or_else(|| "warn".into())
                                            on:change=move |ev| patch("alert_min_severity", event_target_value(&ev))>
                                            <option value="info">"Info"</option>
                                            <option value="warn">"Warn"</option>
                                            <option value="error">"Error"</option>
                                        </select>
                                    </FormField>
                                    <button type="button" class="btn btn-secondary" disabled=move || testing_alert.get()
                                        aria-busy=move || if testing_alert.get() { Some("true") } else { None }
                                        on:click=move |_| test_alert()>
                                        {move || if testing_alert.get() { view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any() } else { ().into_any() }}
                                        "Send test alert"
                                    </button>
                                </div>
                                <div class="grid gap-3.5 sm:grid-cols-2">
                                    <div class="flex items-start gap-2">
                                        <div class="flex-1">
                                            <Switch checked=Signal::derive(move || is_true(draft.get().and_then(|d| d.get("alert_event_quota").cloned()).as_deref()))
                                                on_change=Callback::new(move |next: bool| patch("alert_event_quota", if next { "true".into() } else { "false".into() }))
                                                label="Alert on quota exhausted" description=Some("Notify when a gateway key uses up its daily or monthly quota.")/>
                                        </div>
                                        <ResetFieldButton label="Alert on quota exhausted" disabled=Signal::derive(move || draft_value(draft, "alert_event_quota").get() == d_alert_quota)
                                            on_reset=Callback::new(move |_| patch("alert_event_quota", default_of("alert_event_quota")))/>
                                    </div>
                                    <div class="flex items-start gap-2">
                                        <div class="flex-1">
                                            <Switch checked=Signal::derive(move || is_true(draft.get().and_then(|d| d.get("alert_event_rate_limit").cloned()).as_deref()))
                                                on_change=Callback::new(move |next: bool| patch("alert_event_rate_limit", if next { "true".into() } else { "false".into() }))
                                                label="Alert on rate limits" description=Some("Notify when a key or provider hits its rate limit.")/>
                                        </div>
                                        <ResetFieldButton label="Alert on rate limits" disabled=Signal::derive(move || draft_value(draft, "alert_event_rate_limit").get() == d_alert_rate)
                                            on_reset=Callback::new(move |_| patch("alert_event_rate_limit", default_of("alert_event_rate_limit")))/>
                                    </div>
                                </div>
                                <FormField label="Error-rate alert threshold" html_for=Some("set-alert-error-rate") error=err_error_rate
                                    hint=some_s(field_hint("alert_error_rate_threshold_percent"))
                                    action=children_opt(move || { let d = d_error_rate.clone(); let d2 = d.clone(); view! {
                                        <ResetFieldButton label="Error-rate alert threshold" disabled=Signal::derive(move || draft_value(draft, "alert_error_rate_threshold_percent").get() == d2)
                                            on_reset=Callback::new(move |_| patch("alert_error_rate_threshold_percent", d.clone()))/>
                                    } })>
                                    <SettingsInput id="set-alert-error-rate" value=draft_value(draft, "alert_error_rate_threshold_percent") numeric=true error=err_error_rate has_hint=true
                                        on_input=Callback::new(move |value: String| patch("alert_error_rate_threshold_percent", value))/>
                                </FormField>
                            </div>
                        }.into_any()
                    }}
                </SectionCard>

                <SectionCard title="Model catalog" description=some_s("Automatic sync from the first enabled provider") icon=Some("Database")>
                    {move || {
                        if !draft_ready.get() { return view! { <SkeletonTable rows=3 cols=2/> }.into_any(); }
                        let err_interval = field_error_signal(field_errors, "model_sync_interval_ms");
                        let d_interval = default_of("model_sync_interval_ms");
                        view! {
                            <div class="space-y-4">
                                <Switch checked=Signal::derive(move || is_true(draft.get().and_then(|d| d.get("auto_sync_models").cloned()).as_deref()))
                                    on_change=Callback::new(move |next: bool| patch("auto_sync_models", if next { "true".into() } else { "false".into() }))
                                    label="Auto sync models" description=Some("Refresh the catalog on the scheduler interval.")/>
                                <FormField label="Sync interval" html_for=Some("set-sync-interval") error=err_interval hint=some_s(field_hint("model_sync_interval_ms"))
                                    action=children_opt(move || { let d = d_interval.clone(); let d2 = d.clone(); view! {
                                        <ResetFieldButton label="Sync interval" disabled=Signal::derive(move || draft_value(draft, "model_sync_interval_ms").get() == d2)
                                            on_reset=Callback::new(move |_| patch("model_sync_interval_ms", d.clone()))/>
                                    } })>
                                    <SettingsInput id="set-sync-interval" value=draft_value(draft, "model_sync_interval_ms") numeric=true error=err_interval has_hint=true
                                        on_input=Callback::new(move |value: String| patch("model_sync_interval_ms", value))/>
                                </FormField>
                                <div class="panel-flat px-3.5 py-2.5">
                                    <InfoRow label="Models in catalog">{move || format_number(Some(counts.get().get("models").copied().or_else(|| bootstrap.get().map(|b| b.model_count)).unwrap_or(0) as f64))}</InfoRow>
                                    <InfoRow label="Enabled models">{move || format_number(Some(counts.get().get("modelsEnabled").copied().unwrap_or(0) as f64))}</InfoRow>
                                    <InfoRow label="Last sync">{move || { let ts = bootstrap.get().and_then(|b| b.synced_at); view! { <RelativeTime ts=ts fallback="never" interval_ms=60_000/> } }}</InfoRow>
                                </div>
                            </div>
                        }.into_any()
                    }}
                </SectionCard>

                <SectionCard title="Logging" description=some_s("Retention and table sizes") icon=Some("ScrollText")>
                    {move || {
                        if !draft_ready.get() { return view! { <SkeletonTable rows=3 cols=2/> }.into_any(); }
                        let err_retention = field_error_signal(field_errors, "log_retention_days");
                        let err_audit = field_error_signal(field_errors, "audit_retention_days");
                        let d_retention = default_of("log_retention_days");
                        let d_audit = default_of("audit_retention_days");
                        view! {
                            <div class="space-y-4">
                                <FormField label="Retention" html_for=Some("set-retention") error=err_retention hint=some_s(field_hint("log_retention_days"))
                                    action=children_opt(move || { let d = d_retention.clone(); let d2 = d.clone(); view! {
                                        <ResetFieldButton label="Retention" disabled=Signal::derive(move || draft_value(draft, "log_retention_days").get() == d2)
                                            on_reset=Callback::new(move |_| patch("log_retention_days", d.clone()))/>
                                    } })>
                                    <SettingsInput id="set-retention" value=draft_value(draft, "log_retention_days") numeric=true error=err_retention has_hint=true
                                        on_input=Callback::new(move |value: String| patch("log_retention_days", value))/>
                                </FormField>
                                <FormField label="Audit retention" html_for=Some("set-audit-retention") error=err_audit hint=some_s(field_hint("audit_retention_days"))
                                    action=children_opt(move || { let d = d_audit.clone(); let d2 = d.clone(); view! {
                                        <ResetFieldButton label="Audit retention" disabled=Signal::derive(move || draft_value(draft, "audit_retention_days").get() == d2)
                                            on_reset=Callback::new(move |_| patch("audit_retention_days", d.clone()))/>
                                    } })>
                                    <SettingsInput id="set-audit-retention" value=draft_value(draft, "audit_retention_days") numeric=true error=err_audit has_hint=true
                                        on_input=Callback::new(move |value: String| patch("audit_retention_days", value))/>
                                </FormField>
                                <div class="panel-flat px-3.5 py-2.5">
                                    <InfoRow label="Log rows">{move || format_number(Some(counts.get().get("logs").copied().unwrap_or(0) as f64))}</InfoRow>
                                    <InfoRow label="Audit entries">{move || format_number(Some(counts.get().get("audit").copied().unwrap_or(0) as f64))}</InfoRow>
                                </div>
                                <a href="/dashboard/logs" class="btn btn-secondary btn-sm" on:click=move |ev| { ev.prevent_default(); navigate_to("/dashboard/logs", false); }>
                                    "Open logs "<Icon name="ArrowUpRight" class="h-3 w-3"/>
                                </a>
                            </div>
                        }.into_any()
                    }}
                </SectionCard>

                <SectionCard title="Response cache" description=some_s("Opt-in exact-match cache for repeated non-streaming requests") icon=Some("Database")>
                    {move || {
                        if !draft_ready.get() { return view! { <SkeletonTable rows=3 cols=2/> }.into_any(); }
                        let err_ttl = field_error_signal(field_errors, "response_cache_ttl_ms");
                        let err_entries = field_error_signal(field_errors, "response_cache_max_entries");
                        let d_ttl = default_of("response_cache_ttl_ms");
                        let d_entries = default_of("response_cache_max_entries");
                        let d_enabled = default_of("response_cache_enabled");
                        view! {
                            <div class="space-y-4">
                                <div class="flex items-start gap-2">
                                    <div class="flex-1">
                                        <Switch checked=Signal::derive(move || is_true(draft.get().and_then(|d| d.get("response_cache_enabled").cloned()).as_deref()))
                                            on_change=Callback::new(move |next: bool| patch("response_cache_enabled", if next { "true".into() } else { "false".into() }))
                                            label="Enable response cache" description=Some("Cache identical non-streaming responses until their TTL expires.")/>
                                    </div>
                                    <ResetFieldButton label="Enable response cache" disabled=Signal::derive(move || draft_value(draft, "response_cache_enabled").get() == d_enabled)
                                        on_reset=Callback::new(move |_| patch("response_cache_enabled", default_of("response_cache_enabled")))/>
                                </div>
                                <div class="grid gap-3.5 sm:grid-cols-2">
                                    <FormField label="Cache TTL" html_for=Some("set-cache-ttl") error=err_ttl hint=some_s(field_hint("response_cache_ttl_ms"))
                                        action=children_opt(move || { let d = d_ttl.clone(); let d2 = d.clone(); view! {
                                            <ResetFieldButton label="Cache TTL" disabled=Signal::derive(move || draft_value(draft, "response_cache_ttl_ms").get() == d2)
                                                on_reset=Callback::new(move |_| patch("response_cache_ttl_ms", d.clone()))/>
                                        } })>
                                        <SettingsInput id="set-cache-ttl" value=draft_value(draft, "response_cache_ttl_ms") numeric=true error=err_ttl has_hint=true
                                            on_input=Callback::new(move |value: String| patch("response_cache_ttl_ms", value))/>
                                    </FormField>
                                    <FormField label="Max cached responses" html_for=Some("set-cache-max") error=err_entries hint=some_s(field_hint("response_cache_max_entries"))
                                        action=children_opt(move || { let d = d_entries.clone(); let d2 = d.clone(); view! {
                                            <ResetFieldButton label="Max cached responses" disabled=Signal::derive(move || draft_value(draft, "response_cache_max_entries").get() == d2)
                                                on_reset=Callback::new(move |_| patch("response_cache_max_entries", d.clone()))/>
                                        } })>
                                        <SettingsInput id="set-cache-max" value=draft_value(draft, "response_cache_max_entries") numeric=true error=err_entries has_hint=true
                                            on_input=Callback::new(move |value: String| patch("response_cache_max_entries", value))/>
                                    </FormField>
                                </div>
                            </div>
                        }.into_any()
                    }}
                </SectionCard>

                <SectionCard title="Automatic backups" description=some_s("Scheduled verified SQLite backups in the data directory") icon=Some("HardDriveDownload")>
                    {move || {
                        if !draft_ready.get() { return view! { <SkeletonTable rows=3 cols=2/> }.into_any(); }
                        let err_interval = field_error_signal(field_errors, "backup_interval_ms");
                        let err_keep = field_error_signal(field_errors, "backup_keep");
                        let d_interval = default_of("backup_interval_ms");
                        let d_keep = default_of("backup_keep");
                        let d_enabled = default_of("auto_backup_enabled");
                        view! {
                            <div class="space-y-4">
                                <div class="flex items-start gap-2">
                                    <div class="flex-1">
                                        <Switch checked=Signal::derive(move || is_true(draft.get().and_then(|d| d.get("auto_backup_enabled").cloned()).as_deref()))
                                            on_change=Callback::new(move |next: bool| patch("auto_backup_enabled", if next { "true".into() } else { "false".into() }))
                                            label="Enable automatic backups" description=Some("Run a verified online SQLite backup on the scheduler interval.")/>
                                    </div>
                                    <ResetFieldButton label="Enable automatic backups" disabled=Signal::derive(move || draft_value(draft, "auto_backup_enabled").get() == d_enabled)
                                        on_reset=Callback::new(move |_| patch("auto_backup_enabled", default_of("auto_backup_enabled")))/>
                                </div>
                                <div class="grid gap-3.5 sm:grid-cols-2">
                                    <FormField label="Backup interval" html_for=Some("set-backup-interval") error=err_interval hint=some_s(field_hint("backup_interval_ms"))
                                        action=children_opt(move || { let d = d_interval.clone(); let d2 = d.clone(); view! {
                                            <ResetFieldButton label="Backup interval" disabled=Signal::derive(move || draft_value(draft, "backup_interval_ms").get() == d2)
                                                on_reset=Callback::new(move |_| patch("backup_interval_ms", d.clone()))/>
                                        } })>
                                        <SettingsInput id="set-backup-interval" value=draft_value(draft, "backup_interval_ms") numeric=true error=err_interval has_hint=true
                                            on_input=Callback::new(move |value: String| patch("backup_interval_ms", value))/>
                                    </FormField>
                                    <FormField label="Backups to keep" html_for=Some("set-backup-keep") error=err_keep hint=some_s(field_hint("backup_keep"))
                                        action=children_opt(move || { let d = d_keep.clone(); let d2 = d.clone(); view! {
                                            <ResetFieldButton label="Backups to keep" disabled=Signal::derive(move || draft_value(draft, "backup_keep").get() == d2)
                                                on_reset=Callback::new(move |_| patch("backup_keep", d.clone()))/>
                                        } })>
                                        <SettingsInput id="set-backup-keep" value=draft_value(draft, "backup_keep") numeric=true error=err_keep has_hint=true
                                            on_input=Callback::new(move |value: String| patch("backup_keep", value))/>
                                    </FormField>
                                </div>
                            </div>
                        }.into_any()
                    }}
                </SectionCard>

                <SectionCard title="Security" description=some_s("Dashboard password and signing secret") icon=Some("KeyRound")>
                    <div class="space-y-4">
                        <div class="flex items-center justify-between gap-2">
                            <span class="text-[12.5px] font-medium t-fg">"Dashboard password"</span>
                            <span class=move || pill_class(match password_state.get() { "set" => "ok", "default" => "warn", _ => "neutral" })>
                                {move || match password_state.get() { "set" => Some(view! { <Icon name="Check" class="h-3 w-3"/> }), "default" => Some(view! { <Icon name="TriangleAlert" class="h-3 w-3"/> }), _ => None }}
                                {move || password_state_label.get()}
                            </span>
                        </div>
                        {move || if password_state.get() == "default" { Some(view! { <p class="hint">"No dashboard password is stored yet — the built-in default is active until you change it."</p> }) } else { None }}
                        <div class="space-y-3">
                            <FormField label="Current password" html_for=Some("pw-current") required=true error=Some(pw_error_current)>
                                <SettingsInput id="pw-current" value=Signal::derive(move || pw_current.get()) input_type="password" autocomplete=Some("current-password") error=Some(pw_error_current)
                                    on_input=Callback::new(move |value: String| { pw_current.set(value); pw_errors.update(|errors| { errors.current = None; errors.form = None; }); })/>
                            </FormField>
                            <div class="grid gap-3 sm:grid-cols-2">
                                <FormField label="New password" html_for=Some("pw-next") required=true error=Some(pw_error_next)>
                                    <SettingsInput id="pw-next" value=Signal::derive(move || pw_next.get()) input_type="password" autocomplete=Some("new-password") error=Some(pw_error_next)
                                        on_input=Callback::new(move |value: String| { pw_next.set(value); pw_errors.update(|errors| { errors.next = None; errors.form = None; }); })/>
                                </FormField>
                                <FormField label="Confirm new password" html_for=Some("pw-confirm") required=true error=Some(pw_error_confirm)>
                                    <SettingsInput id="pw-confirm" value=Signal::derive(move || pw_confirm.get()) input_type="password" autocomplete=Some("new-password") error=Some(pw_error_confirm)
                                        on_input=Callback::new(move |value: String| { pw_confirm.set(value); pw_errors.update(|errors| { errors.confirm = None; errors.form = None; }); })/>
                                </FormField>
                            </div>
                            {move || { let message = pw_error_form.get(); if message.is_empty() { None } else { Some(view! { <p class="field-error" role="alert">{message}</p> }) } }}
                            <button type="button" class="btn btn-secondary" disabled=move || changing_password.get()
                                aria-busy=move || if changing_password.get() { Some("true") } else { None } on:click=move |_| change_password()>
                                {move || if changing_password.get() { view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any() } else { view! { <Icon name="ShieldCheck" class="h-3.5 w-3.5"/> }.into_any() }}
                                "Update password"
                            </button>
                        </div>
                        <div class="hair-t pt-4">
                            <p class="text-[12.5px] font-medium t-fg">"Rotate signing secret"</p>
                            <p class="hint mt-1">"Signs dashboard session cookies. Gateway API keys are hashed independently and keep working. Rotating signs every dashboard session out."</p>
                            <button type="button" class="btn btn-danger mt-2.5" disabled=move || rotating.get() on:click=move |_| confirm_rotate.set(true)>
                                <Icon name="TriangleAlert" class="h-3.5 w-3.5"/>"Rotate secret"
                            </button>
                        </div>
                    </div>
                </SectionCard>
            </div>

            <div class="mb-4 grid gap-3 xl:grid-cols-2">
                <SectionCard title="Dashboard sessions" description=some_s("Active cookies for /admin/api") icon=Some("Users") body_class="p-0"
                    action=children_opt(move || view! {
                        <button type="button" class="btn btn-secondary btn-sm" on:click=move |_| confirm_revoke.set(true)>
                            <Icon name="Trash2" class="h-3.5 w-3.5"/>"Revoke others"
                        </button>
                    })>
                    {move || {
                        let loading = resource.loading.get() && resource.data.get().is_none();
                        if loading { return view! { <SkeletonTable rows=3 cols=4/> }.into_any(); }
                        let sessions = resource.data.get().map(|data| data.sessions).unwrap_or_default();
                        if sessions.is_empty() {
                            return view! { <EmptyState icon=Some("Users") title="No sessions stored" description=some_s("Sessions appear here after signing in.")/> }.into_any();
                        }
                        view! {
                            <div class="table-wrap">
                                <table class="table">
                                    <thead><tr><th>"Session"</th><th>"Created"</th><th>"Last seen"</th><th>"Expires"</th><th>"Client"</th><th aria-label="Actions"></th></tr></thead>
                                    <tbody>
                                        {sessions.into_iter().map(|session| {
                                            let target_click = session.clone();
                                            let is_current = session.current;
                                            let title = if is_current { "The current session cannot be revoked here." } else { "Revoke this session" };
                                            view! {
                                                <tr>
                                                    <td>
                                                        <div class="flex items-center gap-2">
                                                            <CopyableId value=session.id.clone() truncate_at=16/>
                                                            {if is_current { Some(view! { <span class=pill_class("ok")>"current"</span> }) } else { None }}
                                                        </div>
                                                    </td>
                                                    <td class="t-muted"><RelativeTime ts=Some(session.created_at) interval_ms=60_000/></td>
                                                    <td class="t-muted"><RelativeTime ts=Some(session.last_seen_at) interval_ms=60_000/></td>
                                                    <td class="t-muted">{format_date_time(Some(session.expires_at))}</td>
                                                    <td class="mono t-subtle"><span class="truncate" title=session.user_agent.clone().unwrap_or_default()>{session.client_ip.clone().unwrap_or_else(|| "—".into())}</span></td>
                                                    <td class="text-right">
                                                        <button type="button" class="btn btn-ghost btn-sm" disabled=is_current title=title on:click=move |_| revoke_target.set(Some(target_click.clone()))>
                                                            <Icon name="Trash2" class="h-3.5 w-3.5"/>"Revoke"
                                                        </button>
                                                    </td>
                                                </tr>
                                            }
                                        }).collect_view()}
                                    </tbody>
                                </table>
                            </div>
                        }.into_any()
                    }}
                </SectionCard>

                <SectionCard title="System" description=some_s("Runtime diagnostics") icon=Some("Clock")
                    action=children_opt(move || view! {
                        <button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label="Refresh system info" title="Refresh system info" on:click=move |_| refresh_system()>
                            <Icon name="RefreshCw" class="h-3.5 w-3.5"/>
                        </button>
                    })>
                    {move || {
                        let data = resource.data.get();
                        let b = bootstrap.get();
                        let c = counts.get();
                        let version = data.as_ref().map(|d| d.version.clone()).or_else(|| b.as_ref().map(|b| b.version.clone())).unwrap_or_else(|| "2.0.0".into());
                        let uptime = data.as_ref().map(|d| d.uptime_ms).or_else(|| b.as_ref().map(|b| b.uptime_ms)).unwrap_or(0.0);
                        let started = b.as_ref().map(|b| b.started_at).unwrap_or(0.0);
                        let active = b.as_ref().map(|b| b.active_requests as f64).unwrap_or(0.0);
                        let db_path = data.as_ref().map(|d| d.db_path.clone()).unwrap_or_else(|| "—".into());
                        let data_dir = data.as_ref().map(|d| d.data_dir.clone()).unwrap_or_else(|| "—".into());
                        let providers = c.get("providers").copied().or_else(|| b.as_ref().map(|b| b.provider_count)).unwrap_or(0);
                        let models = c.get("models").copied().unwrap_or(0);
                        let keys = c.get("keys").copied().or_else(|| b.as_ref().map(|b| b.key_count)).unwrap_or(0);
                        let ready = b.as_ref().map(|b| b.gateway_ready).unwrap_or(false);
                        view! {
                            <div class="panel-flat px-3.5 py-1">
                                <InfoRow label="Version"><span class="num">{format!("v{version}")}</span></InfoRow>
                                <InfoRow label="Uptime">{format_uptime(Some(uptime))}</InfoRow>
                                <InfoRow label="Started">{format_date_time(Some(started))}</InfoRow>
                                <InfoRow label="Active requests"><span class="num">{format_number(Some(active))}</span></InfoRow>
                                <InfoRow label="Database"><span class="mono break-all text-[11.5px]">{db_path}</span></InfoRow>
                                <InfoRow label="Data directory"><span class="mono break-all text-[11.5px]">{data_dir}</span></InfoRow>
                                <InfoRow label="Providers">{format_number(Some(providers as f64))}</InfoRow>
                                <InfoRow label="Models">{format_number(Some(models as f64))}</InfoRow>
                                <InfoRow label="Keys">{format_number(Some(keys as f64))}</InfoRow>
                            </div>
                            <div class="mt-3 flex flex-wrap gap-2">
                                <span class=pill_class("neutral")><Icon name="Zap" class="h-3 w-3"/>{format!("port {}", current_port_label())}</span>
                                <span class=pill_class("neutral")><Icon name="ShieldCheck" class="h-3 w-3"/>"cookie auth"</span>
                                <span class=pill_class(if ready { "ok" } else { "warn" })>
                                    {if ready { view! { <Icon name="Check" class="h-3 w-3"/> }.into_any() } else { view! { <Icon name="TriangleAlert" class="h-3 w-3"/> }.into_any() }}
                                    {if ready { "gateway ready" } else { "setup needed" }}
                                </span>
                            </div>
                        }
                    }}
                </SectionCard>
            </div>

            {move || {
                if let Some(payload) = diagnostics_payload.get() {
                    let checks = payload.checks.clone();
                    let scheduler = payload.scheduler.clone();
                    let storage = payload.storage.clone();
                    return view! {
                        <SectionCard class_name="mb-4" title="Diagnostics" description=some_s("Server self-checks, scheduler state and storage facts") icon=Some("Activity")
                            action=children_opt(move || view! {
                                <div class="flex items-center gap-2">
                                    {move || diagnostics_worst.get().map(|worst| view! { <span class=pill_class(check_tone(worst))>{worst}</span> })}
                                    <button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label="Refresh diagnostics" title="Refresh diagnostics" on:click=move |_| diagnostics.refresh()>
                                        <span class=move || if diagnostics.refreshing.get() { "flex spin" } else { "flex" }><Icon name="RefreshCw" class="h-3.5 w-3.5"/></span>
                                    </button>
                                </div>
                            })>
                            <div class="space-y-4">
                                {if checks.is_empty() {
                                    view! { <p class="hint">"The server reported no self-checks."</p> }.into_any()
                                } else {
                                    view! {
                                        <ul class="space-y-1.5">
                                            {checks.clone().into_iter().map(|check| {
                                                let tone = check_tone(&check.status);
                                                let is_ok = check.status == "ok";
                                                let status_label = check.status.clone();
                                                view! {
                                                    <li class="flex items-start gap-2.5 rounded-lg px-2.5 py-2" style="background: var(--panel-2)">
                                                        <span class=pill_class(tone)>
                                                            {if is_ok { view! { <Icon name="Check" class="h-3 w-3"/> }.into_any() } else { view! { <Icon name="TriangleAlert" class="h-3 w-3"/> }.into_any() }}
                                                            {status_label}
                                                        </span>
                                                        <div class="min-w-0">
                                                            <p class="text-[12.5px] font-medium t-fg">{title_case(&check.id)}</p>
                                                            <p class="hint mt-0.5">{check.detail}</p>
                                                        </div>
                                                    </li>
                                                }
                                            }).collect_view()}
                                        </ul>
                                    }.into_any()
                                }}
                                <div class="panel-flat px-3.5 py-1">
                                    <InfoRow label="Scheduler">{if scheduler.running { "running" } else { "stopped" }}</InfoRow>
                                    <InfoRow label="Last sync"><RelativeTime ts=scheduler.last_sync_at fallback="never" interval_ms=60_000/></InfoRow>
                                    <InfoRow label="Next sync in">{match scheduler.next_sync_in_ms { Some(ms) => format_duration(Some(ms)), None => "—".into() }}</InfoRow>
                                    <InfoRow label="Last recovery"><RelativeTime ts=scheduler.last_recovery_at fallback="never" interval_ms=60_000/></InfoRow>
                                    {scheduler.last_sync_error.clone().map(|error| view! { <InfoRow label="Last sync error"><span style="color: var(--err)">{error}</span></InfoRow> })}
                                    <InfoRow label="Last backup"><RelativeTime ts=scheduler.last_backup_at fallback="never" interval_ms=60_000/></InfoRow>
                                    {scheduler.last_backup_error.clone().map(|error| view! { <InfoRow label="Last backup error"><span style="color: var(--err)">{error}</span></InfoRow> })}
                                    <InfoRow label="Log rows"><span class="num">{format_number(Some(storage.log_rows.unwrap_or(0.0)))}</span></InfoRow>
                                    <InfoRow label="Attempt rows"><span class="num">{format_number(Some(storage.attempt_rows.unwrap_or(0.0)))}</span></InfoRow>
                                    <InfoRow label="Sessions"><span class="num">{format_number(Some(storage.session_rows.unwrap_or(0.0)))}</span></InfoRow>
                                    <InfoRow label="Oldest log"><RelativeTime ts=storage.oldest_log_ts fallback="no logs" interval_ms=60_000/></InfoRow>
                                    <InfoRow label="Database size"><span class="num">{format_bytes(storage.db_size_bytes)}</span></InfoRow>
                                    <InfoRow label="WAL size"><span class="num">{format_bytes(storage.wal_size_bytes)}</span></InfoRow>
                                    <InfoRow label="Busy timeout"><span class="num">{match storage.busy_timeout_ms { Some(ms) => format_duration(Some(ms)), None => "—".into() }}</span></InfoRow>
                                    <div class="flex items-start justify-between gap-4 py-2"><span class="flex-none text-[12px] t-subtle">"Database"</span><span class="min-w-0 break-words text-right text-[12.5px] t-fg mono"><span class="mono break-all text-[11.5px]">{storage.db_path.clone()}</span></span></div>
                                </div>
                            </div>
                        </SectionCard>
                    }.into_any();
                }
                if let Some(message) = diagnostics.error.get() {
                    return view! {
                        <SectionCard class_name="mb-4" title="Diagnostics" description=some_s("Server self-checks, scheduler state and storage facts") icon=Some("Activity")
                            action=children_opt(move || view! {
                                <button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label="Refresh diagnostics" title="Refresh diagnostics" on:click=move |_| diagnostics.refresh()>
                                    <span class=move || if diagnostics.refreshing.get() { "flex spin" } else { "flex" }><Icon name="RefreshCw" class="h-3.5 w-3.5"/></span>
                                </button>
                            })>
                            <ErrorNote message=s(message.clone()) on_retry=Some(Callback::new(move |_| diagnostics.refresh()))/>
                        </SectionCard>
                    }.into_any();
                }
                ().into_any()
            }}

            <SectionCard class_name="mb-4" title="Backup & restore"
                description=some_s("Move every setting between routers through one password-protected JSON file") icon=Some("HardDriveDownload")
                action=children_opt(move || view! {
                    <div class="flex flex-wrap items-center gap-2">
                        <button type="button" class="btn btn-secondary btn-sm" disabled=move || transfer_busy.get() on:click=move |_| open_transfer("export")>
                            <Icon name="Download" class="h-3.5 w-3.5"/>"Export"
                        </button>
                        <button type="button" class="btn btn-secondary btn-sm" disabled=move || transfer_busy.get() on:click=move |_| open_transfer("import")>
                            <Icon name="Upload" class="h-3.5 w-3.5"/>"Import"
                        </button>
                    </div>
                })>
                <div class="space-y-3">
                    <div class="flex items-start gap-2.5 rounded-xl border px-3.5 py-3" style="border-color: var(--warn-border); background: var(--warn-bg)">
                        <span class="mt-0.5 flex-none" style="color: var(--warn)"><Icon name="TriangleAlert" class="h-4 w-4"/></span>
                        <p class="text-[12.5px] t-muted">"The backup file contains secrets: provider API keys, gateway key hashes and the dashboard password hash. Request logs are not included. Treat the file like a password and delete it once it is restored."</p>
                    </div>
                    {move || {
                        if let Some(result) = transfer_result.get() {
                            Some(view! {
                                <div class="panel-flat px-3.5 py-1">
                                    <InfoRow label="Providers restored">{format_number(Some(result.imported.providers as f64))}</InfoRow>
                                    <InfoRow label="Models restored">{format_number(Some(result.imported.models as f64))}</InfoRow>
                                    <InfoRow label="Gateway keys restored">{format_number(Some(result.imported.api_keys as f64))}</InfoRow>
                                    <InfoRow label="Settings restored">{format_number(Some(result.imported.settings as f64))}</InfoRow>
                                    <InfoRow label="Other sessions signed out">{format_number(Some(result.sessions_revoked as f64))}</InfoRow>
                                </div>
                            }.into_any())
                        } else {
                            Some(view! {
                                <p class="hint">"Export the current providers, models, gateway keys and settings — the dashboard password included — into one JSON download. Import replaces them on this router and signs out every other dashboard session; the browser you are using stays signed in."</p>
                            }.into_any())
                        }
                    }}
                </div>
            </SectionCard>

            <SectionCard title="Audit log"
                description=Some(Signal::derive(move || format!("Every mutating dashboard action{}", audit.data.get().map(|data| format!(" · {} matching", format_number(Some(data.total as f64)))).unwrap_or_default())))
                icon=Some("ScrollText") body_class="p-0"
                action=children_opt(move || view! {
                    <div class="flex flex-wrap items-center gap-1.5">
                        <button type="button" class="btn btn-ghost btn-sm" disabled=move || audit_exporting.get().is_some()
                            aria-busy=move || if audit_exporting.get().as_deref() == Some("json") { Some("true") } else { None } on:click=move |_| export_audit("json")>
                            {move || if audit_exporting.get().as_deref() == Some("json") { view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any() } else { view! { <Icon name="Download" class="h-3.5 w-3.5"/> }.into_any() }}
                            "JSON"
                        </button>
                        <button type="button" class="btn btn-ghost btn-sm" disabled=move || audit_exporting.get().is_some()
                            aria-busy=move || if audit_exporting.get().as_deref() == Some("csv") { Some("true") } else { None } on:click=move |_| export_audit("csv")>
                            {move || if audit_exporting.get().as_deref() == Some("csv") { view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any() } else { view! { <Icon name="Download" class="h-3.5 w-3.5"/> }.into_any() }}
                            "CSV"
                        </button>
                        <button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label="Refresh audit log" title="Refresh audit log" on:click=move |_| audit.refresh()>
                            <Icon name="RefreshCw" class="h-3.5 w-3.5"/>
                        </button>
                    </div>
                })>
                <div class="grid gap-3 border-b p-4 md:grid-cols-2 xl:grid-cols-4" style="border-color: var(--border)">
                    <FormField label="Action prefix" html_for=Some("audit-action")>
                        <SettingsInput id="audit-action" value=Signal::derive(move || audit_action.get()) mono=true placeholder=Some("provider.")
                            on_input=Callback::new(move |value: String| { audit_action.set(value); audit_offset.set(0); })/>
                    </FormField>
                    <FormField label="Actor" html_for=Some("audit-actor")>
                        <SettingsInput id="audit-actor" value=Signal::derive(move || audit_actor.get()) mono=true placeholder=Some("session:…")
                            on_input=Callback::new(move |value: String| { audit_actor.set(value); audit_offset.set(0); })/>
                    </FormField>
                    <FormField label="From" html_for=Some("audit-from")>
                        <SettingsInput id="audit-from" value=Signal::derive(move || audit_from.get()) input_type="datetime-local"
                            on_input=Callback::new(move |value: String| { audit_from.set(value); audit_offset.set(0); })/>
                    </FormField>
                    <FormField label="Until" html_for=Some("audit-until")>
                        <SettingsInput id="audit-until" value=Signal::derive(move || audit_until.get()) input_type="datetime-local"
                            on_input=Callback::new(move |value: String| { audit_until.set(value); audit_offset.set(0); })/>
                    </FormField>
                </div>
                {move || audit.error.get().map(|message| view! { <ErrorNote class="m-4" message=s(message) on_retry=Some(Callback::new(move |_| audit.refresh()))/> })}
                {move || {
                    if audit.loading.get() && audit.data.get().is_none() { return view! { <SkeletonTable rows=5 cols=5/> }.into_any(); }
                    let items = audit.data.get().map(|data| data.items).unwrap_or_default();
                    if items.is_empty() {
                        let filtered = !audit_action.get().is_empty() || !audit_actor.get().is_empty() || !audit_from.get().is_empty() || !audit_until.get().is_empty();
                        let title = if filtered { "No matching audit entries" } else { "No audit entries yet" };
                        let description = if filtered { "Widen or clear the audit filters to see more history." } else { "Creating keys, editing providers and changing settings are recorded here." };
                        return view! { <EmptyState icon=Some("ScrollText") title=title description=some_s(description)/> }.into_any();
                    }
                    let total = audit_total.get();
                    let offset = audit_offset.get();
                    let page = offset / AUDIT_LIMIT + 1;
                    let pages = audit_page_count.get();
                    let can_next = ((offset as u64) + AUDIT_LIMIT as u64) < total;
                    view! {
                        <>
                            <div class="table-wrap max-h-[420px]">
                                <table class="table">
                                    <thead><tr><th>"Time"</th><th>"Actor"</th><th>"Action"</th><th>"Target"</th><th>"Detail"</th></tr></thead>
                                    <tbody>
                                        {items.into_iter().map(|item| {
                                            let title = format_date_time(Some(item.ts));
                                            let detail_title = item.detail.clone().unwrap_or_default();
                                            view! {
                                                <tr>
                                                    <td class="whitespace-nowrap t-muted num" title=title><RelativeTime ts=Some(item.ts) interval_ms=60_000/></td>
                                                    <td><span class=pill_class("neutral")>{item.actor.clone()}</span></td>
                                                    <td class="mono t-fg">{item.action.clone()}</td>
                                                    <td class="mono t-muted">{item.target.clone().unwrap_or_else(|| "—".into())}</td>
                                                    <td class="t-subtle"><span class="line-clamp-1" title=detail_title>{item.detail.clone().unwrap_or_else(|| "—".into())}</span></td>
                                                </tr>
                                            }
                                        }).collect_view()}
                                    </tbody>
                                </table>
                            </div>
                            <div class="flex items-center justify-between gap-3 border-t px-4 py-3" style="border-color: var(--border)">
                                <span class="hint">{format!("Page {page} of {pages}")}</span>
                                <div class="flex gap-1.5">
                                    <button type="button" class="btn btn-secondary btn-sm" disabled=offset == 0 on:click=move |_| audit_offset.update(|value| *value = value.saturating_sub(AUDIT_LIMIT))>"Previous"</button>
                                    <button type="button" class="btn btn-secondary btn-sm" disabled=!can_next on:click=move |_| audit_offset.update(|value| *value += AUDIT_LIMIT)>"Next"</button>
                                </div>
                            </div>
                        </>
                    }.into_any()
                }}
            </SectionCard>

            <ConfirmDialog open=Signal::derive(move || confirm_rotate.get()) title=s("Rotate the signing secret?")
                message=s("Every dashboard session is signed out immediately and the new secret is written to <dataDir>/.secret. Gateway API keys keep working. Make sure you can store the new secret before continuing.")
                confirm_label="Rotate secret" loading=Some(Signal::derive(move || rotating.get()))
                on_cancel=Callback::new(move |_| confirm_rotate.set(false)) on_confirm=Callback::new(move |_| rotate_secret())/>
            <ConfirmDialog open=Signal::derive(move || confirm_revoke.get()) title=s("Revoke all other sessions?")
                message=s("Every dashboard session except this one is deleted. Other browsers must sign in again.")
                confirm_label="Revoke sessions" loading=Some(Signal::derive(move || revoking.get()))
                on_cancel=Callback::new(move |_| confirm_revoke.set(false)) on_confirm=Callback::new(move |_| revoke_sessions())/>
            <ConfirmDialog open=Signal::derive(move || revoke_target.get().is_some()) title=s("Revoke this session?")
                message=Signal::derive(move || format!("The browser holding session {} is signed out immediately.", revoke_target.get().map(|s| s.id).unwrap_or_default()))
                confirm_label="Revoke session" loading=Some(Signal::derive(move || { let target = revoke_target.get().map(|s| s.id); target.is_some() && revoking_session.get() == target }))
                on_cancel=Callback::new(move |_| revoke_target.set(None)) on_confirm=Callback::new(move |_| revoke_session())/>
            <ConfirmDialog open=Signal::derive(move || confirm_reload.get()) title=s("Discard unsaved changes?")
                message=Signal::derive(move || { let n = dirty_keys.get().len(); format!("Reloading replaces {n} unsaved change{} with the values stored on the server.", if n == 1 { "" } else { "s" }) })
                confirm_label="Discard and reload" on_cancel=Callback::new(move |_| confirm_reload.set(false)) on_confirm=Callback::new(move |_| discard_and_reload())/>

            <Modal open=Signal::derive(move || transfer_action.get().is_some()) on_close=Callback::new(move |_| close_transfer())
                title=Signal::derive(move || if transfer_action.get() == Some("import") { "Restore from a backup file".to_string() } else { "Export settings backup".to_string() })
                description=Some(Signal::derive(move || if transfer_action.get() == Some("import") { "Import replaces the providers, models, gateway keys and settings stored on this router.".to_string() } else { "The admin API returns one JSON file with every stored setting.".to_string() }))
                size="md" busy=Some(Signal::derive(move || transfer_busy.get()))
                footer=children_opt(move || {
                    let is_import = transfer_action.get() == Some("import");
                    view! {
                        <button type="button" class="btn btn-ghost" disabled=move || transfer_busy.get() on:click=move |_| close_transfer()>"Cancel"</button>
                        {if is_import {
                            view! {
                                <button type="button" class="btn btn-primary" disabled=move || transfer_busy.get() || transfer_file.get().is_none() || transfer_parse_error.get().is_some() || !transfer_confirm_valid.get()
                                    aria-busy=move || if transfer_busy.get() { Some("true") } else { None } on:click=move |_| import_snapshot()>
                                    {move || if transfer_busy.get() { view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any() } else { view! { <Icon name="Upload" class="h-3.5 w-3.5"/> }.into_any() }}
                                    "Restore settings"
                                </button>
                            }.into_any()
                        } else {
                            view! {
                                <button type="button" class="btn btn-primary" disabled=move || transfer_busy.get()
                                    aria-busy=move || if transfer_busy.get() { Some("true") } else { None } on:click=move |_| export_snapshot()>
                                    {move || if transfer_busy.get() { view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any() } else { view! { <Icon name="Download" class="h-3.5 w-3.5"/> }.into_any() }}
                                    "Download backup"
                                </button>
                            }.into_any()
                        }}
                    }
                })>
                <div class="space-y-3.5">
                    <div class="flex items-start gap-2.5 rounded-xl border px-3.5 py-3" style="border-color: var(--err-border); background: var(--err-bg)">
                        <span class="mt-0.5 flex-none" style="color: var(--err)"><Icon name="TriangleAlert" class="h-4 w-4"/></span>
                        <p class="text-[12.5px] t-muted">"This file is a credential: it carries provider API keys, gateway key hashes and the dashboard password hash. Anyone holding it can read them. It contains no request logs."</p>
                    </div>
                    {move || if transfer_action.get() == Some("export") { Some(view! {
                        <Switch checked=Signal::derive(move || transfer_encrypt.get()) on_change=Callback::new(move |next: bool| transfer_encrypt.set(next))
                            label="Encrypt backup" description=Some("AES-256-GCM with a key derived from the dashboard password.")/>
                    }) } else { None }}
                    {move || transfer_form_error.get().map(|message| view! {
                        <div class="flex items-start gap-2.5 rounded-xl border px-3.5 py-3" style="border-color: var(--err-border); background: var(--err-bg)" role="alert">
                            <span class="mt-0.5 flex-none" style="color: var(--err)"><Icon name="TriangleAlert" class="h-4 w-4"/></span>
                            <p class="text-[12.5px] t-muted">{message}</p>
                        </div>
                    })}
                    <FormField label="Dashboard password" html_for=Some("transfer-password") required=true error=Some(Signal::derive(move || transfer_error.get().unwrap_or_default()))
                        hint=some_s("Required by the admin API for both export and import.")>
                        <PasswordInput value=transfer_password id=Some("transfer-password") invalid=Some(transfer_password_invalid) autocomplete=Some("current-password")/>
                    </FormField>
                    {move || if transfer_action.get() == Some("import") { Some(view! {
                        <div class="space-y-2.5">
                            <FormField label="Backup file" html_for=Some("transfer-file") error=Some(Signal::derive(move || transfer_parse_error.get().unwrap_or_default()))
                                hint=some_s("A JSON file produced by “Export” on this or another router.")>
                                <input id="transfer-file" class="input" type="file" accept="application/json,.json" disabled=move || transfer_busy.get()
                                    aria-invalid=move || if transfer_parse_error.get().is_some() { Some("true") } else { None }
                                    aria-describedby=move || if transfer_parse_error.get().is_some() { Some("transfer-file-error") } else { Some("transfer-file-hint") }
                                    on:change=move |ev| {
                                        let input: web_sys::HtmlInputElement = event_target(&ev);
                                        let file = input.files().and_then(|list| list.item(0));
                                        pick_transfer_file(file);
                                    }/>
                            </FormField>
                            {move || transfer_file.get().map(|file| match file {
                                TransferFile::Encrypted { .. } => view! {
                                    <div class="panel-flat px-3.5 py-3">
                                        <p class="text-[12.5px] t-muted">"Encrypted backup. Contents stay hidden until the dashboard password decrypts it during restore."</p>
                                    </div>
                                }.into_any(),
                                TransferFile::Plain { name, snapshot } => {
                                    let exported_at = snapshot_exported_at(&snapshot);
                                    let file_providers = snapshot_len(&snapshot, "providers");
                                    let file_models = snapshot_len(&snapshot, "models");
                                    let file_keys = snapshot_len(&snapshot, "apiKeys");
                                    let file_settings = snapshot.get("settings").and_then(|v| v.as_object()).map(|m| m.len()).unwrap_or(0);
                                    let current = counts.get();
                                    let current_settings = settings_view.get().map(|view| settings_values(&view).len()).unwrap_or(0);
                                    let confirm_hint = format!("Restoring deletes every provider, model and gateway key that is not in {name}. This cannot be undone. Every other dashboard session is signed out; this one stays valid.");
                                    view! {
                                        <div class="space-y-2.5">
                                            <div class="panel-flat px-3.5 py-1">
                                                <InfoRow label="File exported"><span class="num">{format_date_time(Some(exported_at))}</span></InfoRow>
                                                <InfoRow label="Providers">{format!("{} in file · {} on this router", format_number(Some(file_providers as f64)), format_number(Some(current.get("providers").copied().unwrap_or(0) as f64)))}</InfoRow>
                                                <InfoRow label="Models">{format!("{} in file · {} on this router", format_number(Some(file_models as f64)), format_number(Some(current.get("models").copied().unwrap_or(0) as f64)))}</InfoRow>
                                                <InfoRow label="Gateway keys">{format!("{} in file · {} on this router", format_number(Some(file_keys as f64)), format_number(Some(current.get("keys").copied().unwrap_or(0) as f64)))}</InfoRow>
                                                <InfoRow label="Settings">{format!("{} in file · {} on this router", format_number(Some(file_settings as f64)), format_number(Some(current_settings as f64)))}</InfoRow>
                                            </div>
                                            <p class="hint">{confirm_hint}</p>
                                            <FormField label="Type restore to confirm" html_for=Some("transfer-confirm") required=true
                                                hint=some_s("The restore replaces the live router's providers, models, keys and settings.")>
                                                <SettingsInput id="transfer-confirm" value=Signal::derive(move || transfer_confirm.get()) autocomplete=Some("off") placeholder=Some("restore") has_hint=true
                                                    on_input=Callback::new(move |value: String| transfer_confirm.set(value))/>
                                            </FormField>
                                        </div>
                                    }.into_any()
                                }
                            })}
                        </div>
                    }) } else { None }}
                </div>
            </Modal>

            <Modal open=Signal::derive(move || new_secret.get().is_some()) on_close=Callback::new(move |_| {})
                title=s("New signing secret")
                description=Some(s("Shown once. Store it in your deployment environment as ROUTER_SECRET."))
                size="md" busy=Some(Signal::from(true))
                footer=children_opt(move || view! {
                    <button type="button" class="btn btn-primary" disabled=move || !(secret_copy_ok.get() || secret_manual_confirm.get())
                        on:click=move |_| acknowledge_secret()>"I stored it"</button>
                })>
                <div class="space-y-3">
                    <div class="flex items-start gap-2.5 rounded-xl border px-3.5 py-3" style="border-color: var(--err-border); background: var(--err-bg)">
                        <span class="mt-0.5 flex-none" style="color: var(--err)"><Icon name="TriangleAlert" class="h-4 w-4"/></span>
                        <p class="text-[12.5px] t-muted">"Sessions signed with the previous secret are invalid. Persist this value to "<code class="mono">"ROUTER_SECRET"</code>" or restarting the router may invalidate sessions again."</p>
                    </div>
                    <div class="code-block">{move || new_secret.get().unwrap_or_default()}</div>
                    {move || new_secret.get().map(|secret| view! { <CopyButton value=secret label="Copy secret" size="md"
                        on_result=Callback::new(move |ok: bool| secret_copy_ok.set(ok))/> })}
                    <label class="flex items-start gap-2 text-[12.5px] t-muted">
                        <input type="checkbox" class="mt-0.5" prop:checked=move || secret_manual_confirm.get()
                            on:change=move |ev| secret_manual_confirm.set(event_target_checked(&ev))/>
                        <span>"I stored the secret somewhere else without copying it here."</span>
                    </label>
                    {move || secret_info.get().map(|(sessions_revoked, notes)| {
                        let text = if let Some(count) = sessions_revoked.as_f64() {
                            format!("{} session(s) signed out.", format_number(Some(count)))
                        } else if sessions_revoked.as_bool().unwrap_or(false) {
                            "Every dashboard session was signed out.".to_string()
                        } else {
                            "No stored sessions were signed out.".to_string()
                        };
                        let full = if notes.is_empty() { text } else { format!("{text} {notes}") };
                        view! { <p class="hint">{full}</p> }
                    })}
                </div>
            </Modal>
        </div>
    }
}
