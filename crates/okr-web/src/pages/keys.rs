//! API Keys page: table, create/edit modals, one-time plaintext, quotas and lifecycle.

use crate::api;
use crate::components::{
    children_opt, ConfirmDialog, CopyButton, CopyableId, EmptyState, ErrorNote, Icon, Modal,
    PageHeader, Pagination, SectionCard, SkeletonTable, StatTile,
};
use crate::format::*;
use crate::layout::SetupBanner;
use crate::logic::{
    client_page, date_time_local_value, expiry_from_input, key_access_from_fields, key_edit_patch,
    key_status, limits_from_fields, models_to_text, pagination_page_count, restrictions_to_text,
    KeyEditForm,
};
use crate::pages::{err_text, parse_json, pill_class, s, CreatedKey, FormField, KeysResponse};
use crate::state::{load_resource, now_signal, set_document_title, Resource};
use crate::toast::use_toast;
use crate::types::*;
use leptos::prelude::*;
use serde_json::json;
use wasm_bindgen_futures::spawn_local;

#[derive(Clone, Debug, PartialEq)]
struct FreshKey {
    plaintext: String,
    key: ApiKey,
    rotated: bool,
}

#[derive(Clone, Debug, PartialEq)]
enum PendingAction {
    Revoke(ApiKey),
    Rotate(ApiKey),
    Delete(ApiKey),
}

#[component]
pub fn KeysPage() -> impl IntoView {
    set_document_title("API Keys · OpenCode Router");
    let toast = use_toast();
    let now = now_signal(30_000);
    let resource = Resource::<KeysResponse>::new();
    load_resource(
        resource,
        || "keys".to_string(),
        || true,
        |signal| async move {
            api::keys_list(signal)
                .await
                .and_then(parse_json::<KeysResponse>)
        },
    );

    let search = RwSignal::new(String::new());
    let page = RwSignal::new(1u32);
    let page_size = RwSignal::new(10u32);
    let create_open = RwSignal::new(false);
    let new_name = RwSignal::new(String::new());
    let new_rate_limit = RwSignal::new(String::new());
    let new_models = RwSignal::new(String::new());
    let new_cidrs = RwSignal::new(String::new());
    let new_surfaces = RwSignal::new(String::new());
    let new_expires_at = RwSignal::new(String::new());
    let name_error = RwSignal::new(None::<String>);
    let rate_limit_error = RwSignal::new(None::<String>);
    let models_error = RwSignal::new(None::<String>);
    let cidrs_error = RwSignal::new(None::<String>);
    let surfaces_error = RwSignal::new(None::<String>);
    let expires_at_error = RwSignal::new(None::<String>);
    let creating = RwSignal::new(false);
    let fresh_key = RwSignal::new(None::<FreshKey>);
    let fresh_copy_ok = RwSignal::new(false);
    let fresh_manual_confirm = RwSignal::new(false);
    let editing = RwSignal::new(None::<ApiKey>);
    let edit_name = RwSignal::new(String::new());
    let edit_rate_limit = RwSignal::new(String::new());
    let edit_models = RwSignal::new(String::new());
    let edit_cidrs = RwSignal::new(String::new());
    let edit_surfaces = RwSignal::new(String::new());
    let edit_expires_at = RwSignal::new(String::new());
    let edit_name_error = RwSignal::new(None::<String>);
    let edit_rate_limit_error = RwSignal::new(None::<String>);
    let edit_models_error = RwSignal::new(None::<String>);
    let edit_cidrs_error = RwSignal::new(None::<String>);
    let edit_surfaces_error = RwSignal::new(None::<String>);
    let edit_expires_at_error = RwSignal::new(None::<String>);
    let saving_edit = RwSignal::new(false);
    let pending_action = RwSignal::new(None::<PendingAction>);
    let busy_keys = RwSignal::new(Vec::<String>::new());
    let selected = RwSignal::new(Vec::<String>::new());
    let bulk_busy = RwSignal::new(false);
    let confirm_busy = RwSignal::new(false);

    let keys = move || resource.data.get().map(|d| d.keys).unwrap_or_default();
    let filtered = move || {
        let list = keys();
        let query = search.get().trim().to_lowercase();
        if query.is_empty() {
            return list;
        }
        list.into_iter()
            .filter(|key| {
                key.name.to_lowercase().contains(&query)
                    || key.prefix.to_lowercase().contains(&query)
                    || key.id.to_lowercase().contains(&query)
            })
            .collect()
    };
    let total_pages = move || pagination_page_count(filtered().len() as u64, page_size.get(), None);
    let safe_page = move || page.get().min(total_pages()).max(1);
    let page_rows = move || client_page(&filtered(), page.get(), page_size.get());
    let page_all_selected = move || {
        let rows = page_rows();
        !rows.is_empty() && rows.iter().all(|key| selected.get().contains(&key.id))
    };
    let loading = move || resource.loading.get() && resource.data.get().is_none();

    let toggle_selected = Callback::new(move |id: String| {
        selected.update(|current| {
            if let Some(pos) = current.iter().position(|v| v == &id) {
                current.remove(pos);
            } else {
                current.push(id);
            }
        });
    });
    let toggle_page_selection = Callback::new(move |_: ()| {
        let rows = page_rows();
        let all_selected = !rows.is_empty()
            && rows
                .iter()
                .all(|key| selected.get_untracked().contains(&key.id));
        selected.update(|current| {
            for key in &rows {
                if all_selected {
                    if let Some(pos) = current.iter().position(|v| v == &key.id) {
                        current.remove(pos);
                    }
                } else if !current.contains(&key.id) {
                    current.push(key.id.clone());
                }
            }
        });
    });

    let open_create = Callback::new(move |_: ()| {
        new_name.set(String::new());
        new_rate_limit.set(String::new());
        new_models.set(String::new());
        new_cidrs.set(String::new());
        new_surfaces.set(String::new());
        new_expires_at.set(String::new());
        name_error.set(None);
        rate_limit_error.set(None);
        models_error.set(None);
        cidrs_error.set(None);
        surfaces_error.set(None);
        expires_at_error.set(None);
        create_open.set(true);
    });

    let open_edit = Callback::new(move |key: ApiKey| {
        edit_name.set(key.name.clone());
        edit_rate_limit.set(if key.rate_limit_rpm > 0 {
            key.rate_limit_rpm.to_string()
        } else {
            String::new()
        });
        edit_models.set(models_to_text(&key.allowed_models));
        edit_cidrs.set(restrictions_to_text(&key.allowed_cidrs));
        edit_surfaces.set(restrictions_to_text(&key.allowed_surfaces));
        edit_expires_at.set(date_time_local_value(key.expires_at));
        edit_name_error.set(None);
        edit_rate_limit_error.set(None);
        edit_models_error.set(None);
        edit_cidrs_error.set(None);
        edit_surfaces_error.set(None);
        edit_expires_at_error.set(None);
        editing.set(Some(key));
    });

    let run_bulk = Callback::new(move |action: &'static str| {
        if bulk_busy.get_untracked() || selected.get_untracked().is_empty() {
            return;
        }
        let ids = selected.get_untracked();
        if action == "delete" {
            let message = format!(
                "Delete {} selected key(s)? This cannot be undone.",
                ids.len()
            );
            let confirmed = web_sys::window()
                .and_then(|w| w.confirm_with_message(&message).ok())
                .unwrap_or(false);
            if !confirmed {
                return;
            }
        }
        bulk_busy.set(true);
        let toast = toast;
        spawn_local(async move {
            let mut failure: Option<String> = None;
            for id in &ids {
                let result = if action == "delete" {
                    api::key_remove(id).await
                } else {
                    api::key_update(id, json!({ "enabled": action == "enable" })).await
                };
                if let Err(err) = result {
                    failure = Some(err.message);
                    break;
                }
            }
            match failure {
                Some(message) => toast.error("Bulk action failed", Some(&message)),
                None => {
                    toast.success(
                        "Bulk update complete",
                        Some(&format!("{} key(s)", ids.len())),
                    );
                    selected.set(Vec::new());
                    resource.refresh();
                }
            }
            bulk_busy.set(false);
        });
    });

    let create = Callback::new(move |_: ()| {
        if creating.get_untracked() {
            return;
        }
        let name = new_name.get_untracked().trim().to_string();
        if name.is_empty() {
            name_error.set(Some(
                "Give the key a name so you can identify it later.".into(),
            ));
            return;
        }
        let parsed =
            limits_from_fields(&new_rate_limit.get_untracked(), &new_models.get_untracked());
        let (rate, models) = match parsed {
            Ok(values) => {
                rate_limit_error.set(None);
                models_error.set(None);
                values
            }
            Err((rate_err, models_err)) => {
                rate_limit_error.set(rate_err);
                models_error.set(models_err);
                (0, Vec::new())
            }
        };
        let (cidrs, surfaces) =
            match key_access_from_fields(&new_cidrs.get_untracked(), &new_surfaces.get_untracked())
            {
                Ok(values) => {
                    cidrs_error.set(None);
                    surfaces_error.set(None);
                    values
                }
                Err((cidr_err, surface_err)) => {
                    cidrs_error.set(cidr_err);
                    surfaces_error.set(surface_err);
                    (Vec::new(), Vec::new())
                }
            };
        let expires = match expiry_from_input(&new_expires_at.get_untracked(), now_ms()) {
            Ok(value) => {
                expires_at_error.set(None);
                value
            }
            Err(message) => {
                expires_at_error.set(Some(message));
                None
            }
        };
        if rate_limit_error.get_untracked().is_some()
            || models_error.get_untracked().is_some()
            || cidrs_error.get_untracked().is_some()
            || surfaces_error.get_untracked().is_some()
            || expires_at_error.get_untracked().is_some()
        {
            return;
        }
        let body = json!({
            "name": name,
            "rateLimitRpm": rate,
            "allowedModels": models,
            "allowedCidrs": cidrs,
            "allowedSurfaces": surfaces,
            "expiresAt": expires,
        });
        creating.set(true);
        let toast = toast;
        spawn_local(async move {
            match api::key_create(body)
                .await
                .and_then(parse_json::<CreatedKey>)
            {
                Ok(created) => {
                    fresh_copy_ok.set(false);
                    fresh_manual_confirm.set(false);
                    fresh_key.set(Some(FreshKey {
                        plaintext: created.plaintext,
                        key: created.key,
                        rotated: false,
                    }));
                    create_open.set(false);
                    new_name.set(String::new());
                    new_rate_limit.set(String::new());
                    new_models.set(String::new());
                    new_cidrs.set(String::new());
                    new_surfaces.set(String::new());
                    new_expires_at.set(String::new());
                    name_error.set(None);
                    rate_limit_error.set(None);
                    models_error.set(None);
                    cidrs_error.set(None);
                    surfaces_error.set(None);
                    expires_at_error.set(None);
                    resource.refresh();
                    toast.success(
                        "API key created",
                        Some("Copy the plaintext key now — it is shown only once."),
                    );
                }
                Err(err) => toast.error("Could not create key", Some(&err.message)),
            }
            creating.set(false);
        });
    });

    let toggle_enabled = Callback::new(move |key: ApiKey| {
        let id = key.id.clone();
        if busy_keys.get_untracked().contains(&id) {
            return;
        }
        busy_keys.update(|list| list.push(id.clone()));
        let toast = toast;
        spawn_local(async move {
            match api::key_update(&id, json!({ "enabled": !key.enabled })).await {
                Ok(_) => {
                    resource.refresh();
                    toast.success(
                        if key.enabled {
                            "Key disabled"
                        } else {
                            "Key enabled"
                        },
                        Some(&key.name),
                    );
                }
                Err(err) => toast.error("Update failed", Some(&err.message)),
            }
            busy_keys.update(|list| list.retain(|v| v != &id));
        });
    });

    let save_edit = Callback::new(move |_: ()| {
        let Some(key) = editing.get_untracked() else {
            return;
        };
        let name = edit_name.get_untracked().trim().to_string();
        if name.is_empty() {
            edit_name_error.set(Some(
                "Give the key a name so you can identify it later.".into(),
            ));
            return;
        }
        edit_name_error.set(None);
        let rate_limit = edit_rate_limit.get_untracked();
        let models = edit_models.get_untracked();
        let cidrs = edit_cidrs.get_untracked();
        let surfaces = edit_surfaces.get_untracked();
        let expires_at = edit_expires_at.get_untracked();
        let patch = match key_edit_patch(
            &key,
            KeyEditForm {
                name: &name,
                rate_limit: &rate_limit,
                models: &models,
                cidrs: &cidrs,
                surfaces: &surfaces,
                expires_at: &expires_at,
            },
            now_ms(),
        ) {
            Ok(patch) => patch,
            Err(errors) => {
                edit_name_error.set(errors.name);
                edit_rate_limit_error.set(errors.rate_limit);
                edit_models_error.set(errors.models);
                edit_expires_at_error.set(errors.expires_at);
                edit_cidrs_error.set(errors.cidrs);
                edit_surfaces_error.set(errors.surfaces);
                return;
            }
        };
        let body = serde_json::to_value(&patch).unwrap_or(serde_json::Value::Null);
        saving_edit.set(true);
        let toast = toast;
        spawn_local(async move {
            match api::key_update(&key.id, body).await {
                Ok(_) => {
                    editing.set(None);
                    resource.refresh();
                    toast.success("Key updated", Some(&name));
                }
                Err(err) => toast.error("Update failed", Some(&err.message)),
            }
            saving_edit.set(false);
        });
    });

    let run_pending = Callback::new(move |_: ()| {
        let Some(pending) = pending_action.get_untracked() else {
            return;
        };
        if confirm_busy.get_untracked() {
            return;
        }
        confirm_busy.set(true);
        let toast = toast;
        spawn_local(async move {
            match pending {
                PendingAction::Revoke(key) => match api::key_revoke(&key.id).await {
                    Ok(_) => {
                        toast.warning(
                            "Key revoked",
                            Some(&format!("{} can no longer authenticate.", key.name)),
                        );
                        pending_action.set(None);
                        resource.refresh();
                    }
                    Err(err) => toast.error("Action failed", Some(&err.message)),
                },
                PendingAction::Rotate(key) => {
                    match api::key_rotate(&key.id)
                        .await
                        .and_then(parse_json::<CreatedKey>)
                    {
                        Ok(rotated) => {
                            pending_action.set(None);
                            fresh_copy_ok.set(false);
                            fresh_manual_confirm.set(false);
                            fresh_key.set(Some(FreshKey {
                                plaintext: rotated.plaintext,
                                key: rotated.key,
                                rotated: true,
                            }));
                            resource.refresh();
                        }
                        Err(err) => toast.error("Action failed", Some(&err.message)),
                    }
                }
                PendingAction::Delete(key) => match api::key_remove(&key.id).await {
                    Ok(_) => {
                        toast.success("Key deleted", Some(&key.name));
                        pending_action.set(None);
                        resource.refresh();
                    }
                    Err(err) => toast.error("Action failed", Some(&err.message)),
                },
            }
            confirm_busy.set(false);
        });
    });

    let active_count = move || {
        let current_now = now.get();
        keys()
            .iter()
            .filter(|key| {
                key.enabled
                    && key.revoked_at.is_none()
                    && key.expires_at.map(|exp| exp > current_now).unwrap_or(true)
            })
            .count()
    };

    view! {
        <div>
            <PageHeader
                eyebrow="Access"
                title="API Keys"
                description="Clients authenticate to /v1 with these keys. Plaintext is shown exactly once at creation — store it somewhere safe."
                actions=children_opt(move || view! {
                    <button type="button" aria-label="Refresh keys" title="Refresh keys" class="btn btn-ghost btn-icon"
                        on:click=move |_| resource.refresh()>
                        <span class=move || if resource.refreshing.get() { "flex spin" } else { "flex" }>
                            <Icon name="RefreshCw" class="h-4 w-4"/>
                        </span>
                    </button>
                    <button type="button" class="btn btn-primary" on:click=move |_| open_create.run(())>
                        <Icon name="Plus" class="h-4 w-4"/>
                        "Create key"
                    </button>
                })/>

            <SetupBanner/>

            {move || resource.error.get().map(|message| view! {
                <ErrorNote class="mb-4" message=Signal::from(message)
                    on_retry=Some(Callback::new(move |_| resource.refresh()))/ >
            })}

            <div class="mb-4 grid gap-3 sm:grid-cols-3">
                <StatTile label="Total keys" value=Signal::derive(move || format_number(Some(keys().len() as f64)))/>
                <StatTile label="Active" value=Signal::derive(move || format_number(Some(active_count() as f64))) tone=Some("var(--ok)")/>
                <StatTile label="Requests served" value=Signal::derive(move || format_number(Some(keys().iter().map(|key| key.request_count).sum::<u64>() as f64)))/>
            </div>

            <SectionCard
                title="Keys"
                description=Some(Signal::derive(move || format!("{} of {} shown", filtered().len(), keys().len())))
                icon=Some("KeyRound")
                body_class="p-0"
                action=children_opt(move || view! {
                    <div class="relative">
                        <Icon name="Search" class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2" />
                        <input class="input !pl-8 !w-56" type="text" placeholder="Search name, prefix, id…"
                            aria-label="Search keys" prop:value=move || search.get()
                            on:input=move |ev| { search.set(event_target_value(&ev)); page.set(1); }/>
                    </div>
                })>
                {move || {
                    if loading() {
                        return view! { <SkeletonTable rows=4 cols=5/> }.into_any();
                    }
                    let rows = page_rows();
                    let all_keys = keys();
                    let keys_empty = all_keys.is_empty();
                    if rows.is_empty() {
                        let empty_action = if all_keys.is_empty() {
                            children_opt(move || view! {
                                <button type="button" class="btn btn-primary" on:click=move |_| open_create.run(())>
                                    <Icon name="Plus" class="h-4 w-4"/>
                                    "Create key"
                                </button>
                            })
                        } else {
                            None
                        };
                        return view! {
                            <EmptyState
                                icon=Some("KeyRound")
                                title=Signal::derive(move || if keys_empty { "No gateway keys yet".to_string() } else { "No keys match your search".to_string() })
                                description=Some(Signal::derive(move || if keys_empty {
                                    "Create a key, then send it as Authorization: Bearer <key> or x-api-key when calling /v1.".to_string()
                                } else {
                                    "Try a different name or prefix.".to_string()
                                }))
                                action=empty_action/>
                        }.into_any();
                    }
                    let current_now = now.get();
                    let selected_count = selected.get().len();
                    view! {
                        <div>
                            {if selected_count > 0 {
                                Some(view! {
                                    <div class="flex flex-wrap items-center gap-2 border-b px-4 py-2.5" style="border-color: var(--border)">
                                        <span class="text-[12px] t-muted">{format!("{} selected", selected_count)}</span>
                                        <button type="button" class="btn btn-secondary btn-sm" disabled=move || bulk_busy.get()
                                            on:click=move |_| run_bulk.run("enable")>"Enable"</button>
                                        <button type="button" class="btn btn-secondary btn-sm" disabled=move || bulk_busy.get()
                                            on:click=move |_| run_bulk.run("disable")>"Disable"</button>
                                        <button type="button" class="btn btn-danger btn-sm" disabled=move || bulk_busy.get()
                                            aria-busy=move || if bulk_busy.get() { Some("true") } else { None }
                                            on:click=move |_| run_bulk.run("delete")>
                                            {move || if bulk_busy.get() { Some(view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any()) } else { None }}
                                            "Delete"
                                        </button>
                                    </div>
                                })
                            } else { None }}
                            <div class="table-wrap">
                                <table class="table">
                                    <thead>
                                        <tr>
                                            <th>
                                                <input type="checkbox" aria-label="Select all keys on this page"
                                                    prop:checked=page_all_selected
                                                    on:change=move |_| toggle_page_selection.run(())/>
                                            </th>
                                            <th>"Name"</th>
                                            <th>"Key"</th>
                                            <th>"Status"</th>
                                            <th>"Rate limit"</th>
                                            <th>"Expires"</th>
                                            <th>"Models"</th>
                                            <th>"Restrictions"</th>
                                            <th class="text-right">"Requests"</th>
                                            <th>"Last used"</th>
                                            <th>"Created"</th>
                                            <th aria-label="Actions"></th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {rows.into_iter().map(|key| {
                                            let status = key_status(&key, current_now);
                                            let revoked = status == "revoked";
                                            let id = key.id.clone();
                                            let id_busy = id.clone();
                                            let id_select = key.id.clone();
                                            let id_check = key.id.clone();
                                            let key_toggle = key.clone();
                                            let key_edit = key.clone();
                                            let key_rotate = key.clone();
                                            let key_revoke = key.clone();
                                            let key_delete = key.clone();
                                            let usage = key.usage.clone().unwrap_or_default();
                                            let mut quota_text = String::new();
                                            if key.daily_request_limit > 0 {
                                                quota_text.push_str(&format!("{}/{} req/day",
                                                    format_number(Some(usage.day.requests as f64)),
                                                    format_number(Some(key.daily_request_limit as f64))));
                                            }
                                            if key.daily_token_limit > 0 {
                                                quota_text.push_str(&format!(" · {}/{} tok/day",
                                                    format_number(Some(usage.day.tokens as f64)),
                                                    format_number(Some(key.daily_token_limit as f64))));
                                            }
                                            if key.monthly_token_limit > 0 {
                                                quota_text.push_str(&format!(" · {}/{} tok/mo",
                                                    format_number(Some(usage.month.tokens as f64)),
                                                    format_number(Some(key.monthly_token_limit as f64))));
                                            }
                                            let has_quota = key.daily_request_limit > 0 || key.daily_token_limit > 0 || key.monthly_token_limit > 0;
                                            let expires_text = match key.expires_at {
                                                None => view! { <span class="t-subtle">"Never"</span> }.into_any(),
                                                Some(exp) if exp <= current_now => view! { <span class=pill_class("err")>"Expired"</span> }.into_any(),
                                                Some(exp) => view! { {format_date_time(Some(exp))} }.into_any(),
                                            };
                                            let status_cell = if status == "revoked" {
                                                view! {
                                                    <span class=pill_class("err")>
                                                        <Icon name="ShieldOff" class="h-3 w-3"/>
                                                        " Revoked"
                                                    </span>
                                                }.into_any()
                                            } else if status == "expired" {
                                                view! { <span class=pill_class("err")>"Expired"</span> }.into_any()
                                            } else {
                                                crate::pages::enabled_pill(key.enabled, "Active", "Disabled").into_any()
                                            };
                                            let models_cell = if key.allowed_models.is_empty() {
                                                view! { <span class="t-subtle">"All models"</span> }.into_any()
                                            } else {
                                                let joined = key.allowed_models.join(", ");
                                                let title = key.allowed_models.join("\n");
                                                view! {
                                                    <span class="block max-w-[18rem] truncate" title=title>{joined}</span>
                                                }.into_any()
                                            };
                                            let restrictions_cell = if key.allowed_cidrs.is_empty() && key.allowed_surfaces.is_empty() {
                                                view! { <span class="t-subtle">"Any"</span> }.into_any()
                                            } else {
                                                let cidrs_text = key.allowed_cidrs.join(", ");
                                                let surfaces_text = key.allowed_surfaces.join(", ");
                                                let full = format!(
                                                    "CIDRs: {}\nSurfaces: {}",
                                                    if cidrs_text.is_empty() { "any" } else { &cidrs_text },
                                                    if surfaces_text.is_empty() { "all" } else { &surfaces_text }
                                                );
                                                view! {
                                                    <div class="flex max-w-[16rem] flex-col gap-0.5 text-[11px] t-muted" title=full>
                                                        {(!key.allowed_cidrs.is_empty()).then(|| view! {
                                                            <span class="truncate"><span class="t-subtle">"CIDR "</span>{cidrs_text}</span>
                                                        })}
                                                        {(!key.allowed_surfaces.is_empty()).then(|| view! {
                                                            <span class="truncate"><span class="t-subtle">"Surfaces "</span>{surfaces_text}</span>
                                                        })}
                                                    </div>
                                                }.into_any()
                                            };
                                            let last_used = match key.last_used_at {
                                                Some(ts) if ts != 0.0 => format_relative(Some(ts), current_now),
                                                _ => "never".to_string(),
                                            };
                                            let created = format_relative(Some(key.created_at), current_now);
                                            let name_for_label = key.name.clone();
                                            view! {
                                                <tr>
                                                    <td>
                                                        <input type="checkbox" aria-label=format!("Select {}", name_for_label)
                                                            prop:checked=move || selected.get().contains(&id_check)
                                                            on:change=move |_| toggle_selected.run(id_select.clone())/>
                                                    </td>
                                                    <td>
                                                        <div class="flex min-w-0 flex-col">
                                                            <span class="truncate text-[12.5px] font-medium t-fg">{key.name.clone()}</span>
                                                            <CopyableId value=key.id.clone() truncate_at=14 class="t-subtle"/>
                                                        </div>
                                                    </td>
                                                    <td>
                                                        <span class="mono t-muted">{format!("{}…{}", key.prefix, key.suffix)}</span>
                                                    </td>
                                                    <td>{status_cell}</td>
                                                    <td class="num t-fg">
                                                        {if key.rate_limit_rpm > 0 {
                                                            view! { {format!("{}/min", format_number(Some(key.rate_limit_rpm as f64)))} }.into_any()
                                                        } else {
                                                            view! { <span class="t-subtle">"Unlimited"</span> }.into_any()
                                                        }}
                                                        {has_quota.then(|| view! { <div class="mt-0.5 text-[10.5px] t-subtle">{quota_text.clone()}</div> })}
                                                    </td>
                                                    <td class="num t-muted">{expires_text}</td>
                                                    <td class="t-muted">{models_cell}</td>
                                                    <td class="t-muted">{restrictions_cell}</td>
                                                    <td class="text-right num t-fg">{format_number(Some(key.request_count as f64))}</td>
                                                    <td class="t-muted">{last_used}</td>
                                                    <td class="t-muted">{created}</td>
                                                    <td>
                                                        <div class="row-actions flex items-center justify-end gap-1">
                                                            <button type="button" aria-label=if key.enabled { "Disable key" } else { "Enable key" }
                                                                title=if key.enabled { "Disable key" } else { "Enable key" }
                                                                class="btn btn-ghost btn-icon btn-sm"
                                                                disabled=move || revoked || confirm_busy.get()
                                                                aria-busy=move || if busy_keys.get().contains(&id_busy) { Some("true") } else { None }
                                                                on:click=move |_| toggle_enabled.run(key_toggle.clone())>
                                                                {move || if busy_keys.get().contains(&id) {
                                                                    view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any()
                                                                } else if key.enabled {
                                                                    view! { <Icon name="ShieldOff" class="h-3.5 w-3.5"/> }.into_any()
                                                                } else {
                                                                    view! { <Icon name="RotateCcw" class="h-3.5 w-3.5"/> }.into_any()
                                                                }}
                                                            </button>
                                                            <button type="button" aria-label="Edit key" title="Edit key" class="btn btn-ghost btn-icon btn-sm"
                                                                disabled=move || confirm_busy.get()
                                                                on:click=move |_| open_edit.run(key_edit.clone())>
                                                                <Icon name="Pencil" class="h-3.5 w-3.5"/>
                                                            </button>
                                                            {if !revoked {
                                                                Some(view! {
                                                                    <button type="button" aria-label="Rotate key" title="Rotate key" class="btn btn-ghost btn-icon btn-sm"
                                                                        disabled=move || confirm_busy.get()
                                                                        on:click=move |_| pending_action.set(Some(PendingAction::Rotate(key_rotate.clone())))>
                                                                        <Icon name="RefreshCw" class="h-3.5 w-3.5"/>
                                                                    </button>
                                                                })
                                                            } else { None }}
                                                            {if !revoked {
                                                                Some(view! {
                                                                    <button type="button" aria-label="Revoke key" title="Revoke key" class="btn btn-ghost btn-icon btn-sm"
                                                                        disabled=move || confirm_busy.get()
                                                                        on:click=move |_| pending_action.set(Some(PendingAction::Revoke(key_revoke.clone())))>
                                                                        <Icon name="TriangleAlert" class="h-3.5 w-3.5"/>
                                                                    </button>
                                                                })
                                                            } else { None }}
                                                            <button type="button" aria-label="Delete key" title="Delete key" class="btn btn-ghost btn-icon btn-sm"
                                                                disabled=move || confirm_busy.get()
                                                                on:click=move |_| pending_action.set(Some(PendingAction::Delete(key_delete.clone())))>
                                                                <Icon name="Trash2" class="h-3.5 w-3.5"/>
                                                            </button>
                                                        </div>
                                                    </td>
                                                </tr>
                                            }
                                        }).collect_view()}
                                    </tbody>
                                </table>
                            </div>
                            <div class="px-4 py-3" style="border-top: 1px solid var(--border)">
                                <Pagination
                                    page=Signal::derive(safe_page)
                                    page_size=Signal::derive(move || page_size.get())
                                    total=Signal::derive(move || filtered().len() as u64)
                                    on_page_change=Callback::new(move |next: u32| page.set(next))
                                    on_page_size_change=Some(Callback::new(move |size: u32| { page_size.set(size); page.set(1); }))/>
                            </div>
                        </div>
                    }.into_any()
                }}
            </SectionCard>

            <Modal
                open=create_open
                on_close=Callback::new(move |_| create_open.set(false))
                title=Signal::derive(move || "Create gateway key".to_string())
                description=Some(Signal::derive(move || "The plaintext key is returned once by the admin API.".to_string()))
                size="md"
                busy=Some(Signal::derive(move || creating.get()))
                footer=children_opt(move || view! {
                    <button type="button" class="btn btn-ghost" disabled=move || creating.get()
                        on:click=move |_| create_open.set(false)>"Cancel"</button>
                    <button type="button" class="btn btn-primary" disabled=move || creating.get()
                        aria-busy=move || if creating.get() { Some("true") } else { None }
                        on:click=move |_| create.run(())>
                        {move || if creating.get() { Some(view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any()) } else { None }}
                        "Create key"
                    </button>
                })>
                <div class="space-y-4">
                    <FormField label="Key name" html_for=Some("key-name") required=true
                        error=Some(err_text(name_error))
                        hint=Some(s("Used in logs and the last-used column, e.g. “production-app”."))>
                        <input id="key-name" class="input" type="text" placeholder="production-app"
                            prop:value=move || new_name.get()
                            aria-invalid=move || if name_error.get().is_some() { Some("true") } else { None }
                            aria-describedby=move || if name_error.get().is_some() { "key-name-error" } else { "key-name-hint" }
                            on:input=move |ev| { new_name.set(event_target_value(&ev)); name_error.set(None); }/>
                    </FormField>
                    <FormField label="Request limit" html_for=Some("key-rate-limit")
                        error=Some(err_text(rate_limit_error))
                        hint=Some(s("Requests per minute for this key. Leave empty for unlimited."))>
                        <input id="key-rate-limit" class="input input-mono" type="text" inputmode="numeric" placeholder="0"
                            prop:value=move || new_rate_limit.get()
                            aria-invalid=move || if rate_limit_error.get().is_some() { Some("true") } else { None }
                            aria-describedby=move || if rate_limit_error.get().is_some() { "key-rate-limit-error" } else { "key-rate-limit-hint" }
                            on:input=move |ev| { new_rate_limit.set(event_target_value(&ev)); rate_limit_error.set(None); }/>
                    </FormField>
                    <FormField label="Model allowlist" html_for=Some("key-models")
                        error=Some(err_text(models_error))
                        hint=Some(s("One exact model id per line. Leave empty to allow every model."))>
                        <textarea id="key-models" rows="4" class="textarea input-mono"
                            placeholder="opencode/flint-40b-free\nopencode/hy4-flash-free"
                            prop:value=move || new_models.get()
                            aria-invalid=move || if models_error.get().is_some() { Some("true") } else { None }
                            aria-describedby=move || if models_error.get().is_some() { "key-models-error" } else { "key-models-hint" }
                            on:input=move |ev| { new_models.set(event_target_value(&ev)); models_error.set(None); }></textarea>
                    </FormField>
                    <FormField label="Allowed CIDRs" html_for=Some("key-cidrs")
                        error=Some(err_text(cidrs_error))
                        hint=Some(s("One CIDR or IP per line or comma-separated, e.g. 203.0.113.0/24 or 2001:db8::/32. Leave empty to allow any source address."))>
                        <textarea id="key-cidrs" rows="3" class="textarea input-mono"
                            placeholder="203.0.113.0/24\n2001:db8::/32"
                            prop:value=move || new_cidrs.get()
                            aria-invalid=move || if cidrs_error.get().is_some() { Some("true") } else { None }
                            aria-describedby=move || if cidrs_error.get().is_some() { "key-cidrs-error" } else { "key-cidrs-hint" }
                            on:input=move |ev| { new_cidrs.set(event_target_value(&ev)); cidrs_error.set(None); }></textarea>
                    </FormField>
                    <FormField label="Allowed surfaces" html_for=Some("key-surfaces")
                        error=Some(err_text(surfaces_error))
                        hint=Some(s("Comma- or newline-separated: chat, responses, messages, embeddings, models. Leave empty to allow every surface."))>
                        <textarea id="key-surfaces" rows="2" class="textarea input-mono"
                            placeholder="chat, responses"
                            prop:value=move || new_surfaces.get()
                            aria-invalid=move || if surfaces_error.get().is_some() { Some("true") } else { None }
                            aria-describedby=move || if surfaces_error.get().is_some() { "key-surfaces-error" } else { "key-surfaces-hint" }
                            on:input=move |ev| { new_surfaces.set(event_target_value(&ev)); surfaces_error.set(None); }></textarea>
                    </FormField>
                    <FormField label="Expires" html_for=Some("key-expires-at")
                        error=Some(err_text(expires_at_error))
                        hint=Some(s("Optional. Leave empty for a key that never expires."))>
                        <input id="key-expires-at" class="input" type="datetime-local"
                            prop:value=move || new_expires_at.get()
                            aria-invalid=move || if expires_at_error.get().is_some() { Some("true") } else { None }
                            aria-describedby=move || if expires_at_error.get().is_some() { "key-expires-at-error" } else { "key-expires-at-hint" }
                            on:input=move |ev| { new_expires_at.set(event_target_value(&ev)); expires_at_error.set(None); }/>
                    </FormField>
                </div>
            </Modal>

            <Modal
                open=Signal::derive(move || fresh_key.get().is_some())
                on_close=Callback::new(move |_| { fresh_key.set(None); fresh_copy_ok.set(false); fresh_manual_confirm.set(false); })
                title=Signal::derive(move || if fresh_key.get().map(|f| f.rotated).unwrap_or(false) {
                    "Key rotated — copy the new key".to_string()
                } else {
                    "Copy your new key now".to_string()
                })
                description=Some(Signal::derive(move || if fresh_key.get().map(|f| f.rotated).unwrap_or(false) {
                    "The previous secret stopped working immediately. This is the only time the admin API returns the new plaintext value.".to_string()
                } else {
                    "This is the only time the admin API returns the plaintext value.".to_string()
                }))
                size="sm"
                busy=Some(Signal::derive(move || fresh_key.get().is_some()))
                footer=children_opt(move || view! {
                    <button type="button" class="btn btn-primary" disabled=move || !(fresh_copy_ok.get() || fresh_manual_confirm.get())
                        on:click=move |_| { fresh_key.set(None); fresh_copy_ok.set(false); fresh_manual_confirm.set(false); }>"I copied it"</button>
                })>
                {move || fresh_key.get().map(|fresh| view! {
                    <div class="space-y-3">
                        <div class="flex items-start gap-2.5 rounded-xl border px-3.5 py-3" style="border-color: var(--warn-border); background: var(--warn-bg)">
                            <span class="mt-0.5 flex-none" style="color: var(--warn)"><Icon name="TriangleAlert" class="h-4 w-4"/></span>
                            <p class="text-[12.5px] t-muted">
                                "Store this key in your secret manager. Only a SHA-256 hash and the prefix/suffix are kept by the router."
                            </p>
                        </div>
                        <div class="code-block">{fresh.plaintext.clone()}</div>
                        <div class="flex items-center gap-2">
                            <CopyButton value=fresh.plaintext.clone() label="Copy key" size="md"
                                on_result=Callback::new(move |ok: bool| fresh_copy_ok.set(ok))/>
                            <span class="hint">
                                "Use "<code class="mono">"Authorization: Bearer"</code>" or "<code class="mono">"x-api-key"</code>"."
                            </span>
                        </div>
                        <label class="flex items-start gap-2 text-[12.5px] t-muted">
                            <input type="checkbox" class="mt-0.5" prop:checked=move || fresh_manual_confirm.get()
                                on:change=move |ev| fresh_manual_confirm.set(event_target_checked(&ev))/>
                            <span>"I saved the key somewhere else without copying it here."</span>
                        </label>
                    </div>
                })}
            </Modal>

            <Modal
                open=Signal::derive(move || editing.get().is_some())
                on_close=Callback::new(move |_| editing.set(None))
                title=Signal::derive(move || "Edit key".to_string())
                size="md"
                busy=Some(Signal::derive(move || saving_edit.get()))
                footer=children_opt(move || view! {
                    <button type="button" class="btn btn-ghost" disabled=move || saving_edit.get()
                        on:click=move |_| editing.set(None)>"Cancel"</button>
                    <button type="button" class="btn btn-primary" disabled=move || saving_edit.get()
                        aria-busy=move || if saving_edit.get() { Some("true") } else { None }
                        on:click=move |_| save_edit.run(())>
                        {move || if saving_edit.get() { Some(view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any()) } else { None }}
                        "Save"
                    </button>
                })>
                <div class="space-y-4">
                    <FormField label="Key name" html_for=Some("key-rename") required=true
                        error=Some(err_text(edit_name_error))>
                        <input id="key-rename" class="input" type="text" prop:value=move || edit_name.get()
                            aria-invalid=move || if edit_name_error.get().is_some() { Some("true") } else { None }
                            aria-describedby=move || if edit_name_error.get().is_some() { Some("key-rename-error") } else { None }
                            on:input=move |ev| { edit_name.set(event_target_value(&ev)); edit_name_error.set(None); }/>
                    </FormField>
                    <FormField label="Request limit" html_for=Some("key-edit-rate-limit")
                        error=Some(err_text(edit_rate_limit_error))
                        hint=Some(s("Requests per minute for this key. Leave empty for unlimited."))>
                        <input id="key-edit-rate-limit" class="input input-mono" type="text" inputmode="numeric" placeholder="0"
                            prop:value=move || edit_rate_limit.get()
                            aria-invalid=move || if edit_rate_limit_error.get().is_some() { Some("true") } else { None }
                            aria-describedby=move || if edit_rate_limit_error.get().is_some() { "key-edit-rate-limit-error" } else { "key-edit-rate-limit-hint" }
                            on:input=move |ev| { edit_rate_limit.set(event_target_value(&ev)); edit_rate_limit_error.set(None); }/>
                    </FormField>
                    <FormField label="Model allowlist" html_for=Some("key-edit-models")
                        error=Some(err_text(edit_models_error))
                        hint=Some(s("One exact model id per line. Leave empty to allow every model."))>
                        <textarea id="key-edit-models" rows="4" class="textarea input-mono"
                            placeholder="opencode/flint-40b-free\nopencode/hy4-flash-free"
                            prop:value=move || edit_models.get()
                            aria-invalid=move || if edit_models_error.get().is_some() { Some("true") } else { None }
                            aria-describedby=move || if edit_models_error.get().is_some() { "key-edit-models-error" } else { "key-edit-models-hint" }
                            on:input=move |ev| { edit_models.set(event_target_value(&ev)); edit_models_error.set(None); }></textarea>
                    </FormField>
                    <FormField label="Allowed CIDRs" html_for=Some("key-edit-cidrs")
                        error=Some(err_text(edit_cidrs_error))
                        hint=Some(s("One CIDR or IP per line or comma-separated, e.g. 203.0.113.0/24 or 2001:db8::/32. Leave empty to allow any source address."))>
                        <textarea id="key-edit-cidrs" rows="3" class="textarea input-mono"
                            placeholder="203.0.113.0/24\n2001:db8::/32"
                            prop:value=move || edit_cidrs.get()
                            aria-invalid=move || if edit_cidrs_error.get().is_some() { Some("true") } else { None }
                            aria-describedby=move || if edit_cidrs_error.get().is_some() { "key-edit-cidrs-error" } else { "key-edit-cidrs-hint" }
                            on:input=move |ev| { edit_cidrs.set(event_target_value(&ev)); edit_cidrs_error.set(None); }></textarea>
                    </FormField>
                    <FormField label="Allowed surfaces" html_for=Some("key-edit-surfaces")
                        error=Some(err_text(edit_surfaces_error))
                        hint=Some(s("Comma- or newline-separated: chat, responses, messages, embeddings, models. Leave empty to allow every surface."))>
                        <textarea id="key-edit-surfaces" rows="2" class="textarea input-mono"
                            placeholder="chat, responses"
                            prop:value=move || edit_surfaces.get()
                            aria-invalid=move || if edit_surfaces_error.get().is_some() { Some("true") } else { None }
                            aria-describedby=move || if edit_surfaces_error.get().is_some() { "key-edit-surfaces-error" } else { "key-edit-surfaces-hint" }
                            on:input=move |ev| { edit_surfaces.set(event_target_value(&ev)); edit_surfaces_error.set(None); }></textarea>
                    </FormField>
                    <FormField label="Expires" html_for=Some("key-rename-expires")
                        error=Some(err_text(edit_expires_at_error))
                        hint=Some(s("Optional. Leave empty for a key that never expires."))>
                        <input id="key-rename-expires" class="input" type="datetime-local"
                            prop:value=move || edit_expires_at.get()
                            aria-invalid=move || if edit_expires_at_error.get().is_some() { Some("true") } else { None }
                            aria-describedby=move || if edit_expires_at_error.get().is_some() { "key-rename-expires-error" } else { "key-rename-expires-hint" }
                            on:input=move |ev| { edit_expires_at.set(event_target_value(&ev)); edit_expires_at_error.set(None); }/>
                    </FormField>
                </div>
            </Modal>

            <ConfirmDialog
                open=Signal::derive(move || matches!(pending_action.get(), Some(PendingAction::Revoke(_))))
                title=Signal::derive(move || "Revoke this key?".to_string())
                message=Signal::derive(move || match pending_action.get() {
                    Some(PendingAction::Revoke(key)) => format!("{} will stop authenticating immediately. Existing logs keep referencing it.", key.name),
                    _ => String::new(),
                })
                confirm_label="Revoke key"
                loading=Some(Signal::derive(move || confirm_busy.get()))
                on_cancel=Callback::new(move |_| pending_action.set(None))
                on_confirm=Callback::new(move |_| run_pending.run(()))/>

            <ConfirmDialog
                open=Signal::derive(move || matches!(pending_action.get(), Some(PendingAction::Rotate(_))))
                title=Signal::derive(move || "Rotate this key?".to_string())
                message=Signal::derive(move || match pending_action.get() {
                    Some(PendingAction::Rotate(key)) => format!("{} gets a new secret immediately: the current key stops authenticating right away, so every client using it must be updated. The key id, name and request history are kept.", key.name),
                    _ => String::new(),
                })
                confirm_label="Rotate key"
                loading=Some(Signal::derive(move || confirm_busy.get()))
                on_cancel=Callback::new(move |_| pending_action.set(None))
                on_confirm=Callback::new(move |_| run_pending.run(()))/>

            <ConfirmDialog
                open=Signal::derive(move || matches!(pending_action.get(), Some(PendingAction::Delete(_))))
                title=Signal::derive(move || "Delete this key?".to_string())
                message=Signal::derive(move || match pending_action.get() {
                    Some(PendingAction::Delete(key)) => format!("{} will be permanently removed from the database. This cannot be undone — revoke instead if you only want to disable it.", key.name),
                    _ => String::new(),
                })
                confirm_label="Delete key"
                loading=Some(Signal::derive(move || confirm_busy.get()))
                on_cancel=Callback::new(move |_| pending_action.set(None))
                on_confirm=Callback::new(move |_| run_pending.run(()))/>
        </div>
    }
}
