//! Providers page: upstream cards, connection tests, model sync and the add/edit modal.

use crate::api;
use crate::components::{
    children_opt, ConfirmDialog, CopyButton, CopyableId, EmptyState, ErrorNote, Icon, Modal,
    PageHeader, RelativeTime, SectionCard, SkeletonTable, Switch,
};
use crate::format::*;
use crate::layout::SetupBanner;
use crate::logic::{provider_to_form, success_rate_of, validate_provider, ProviderForm};
use crate::pages::{
    parse_json, provider_status_pill, s, toast_summary, FormField, ProvidersResponse,
};
use crate::readiness::use_readiness;
use crate::state::{load_resource, now_signal, poll_resource, set_document_title, Resource};
use crate::toast::use_toast;
use crate::types::*;
use leptos::prelude::*;
use serde_json::{Map, Value};
use std::collections::HashMap;
use wasm_bindgen_futures::spawn_local;

#[component]
fn ProviderStatusNote(
    cooldown_until: Option<f64>,
    last_error: Option<String>,
    last_checked_at: Option<f64>,
) -> impl IntoView {
    let now = now_signal(1000);
    move || {
        let fallback = if let Some(err) = last_error.clone() {
            let err_title = err.clone();
            view! { <p class="hint mt-3 line-clamp-2" title=err_title>{err}</p> }.into_any()
        } else {
            view! { <p class="hint mt-3">"Last checked "<RelativeTime ts=last_checked_at fallback="never"/></p> }.into_any()
        };
        if let Some(until) = cooldown_until {
            let current = now.get();
            if until > current {
                return view! {
                    <p class="mt-3 flex items-center gap-1.5 text-[11.5px]" style="color: var(--warn)">
                        <Icon name="TriangleAlert" class="h-3.5 w-3.5"/>
                        {format!("Cooldown for {}", format_countdown(Some(until), current))}
                    </p>
                }.into_any();
            }
        }
        fallback
    }
}

fn number_or(text: &str, fallback: i64) -> i64 {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        fallback
    } else {
        trimmed.parse::<i64>().unwrap_or(fallback)
    }
}

#[component]
pub fn ProvidersPage() -> impl IntoView {
    set_document_title("Providers · OpenCode Router");
    let toast = use_toast();
    let readiness = use_readiness();
    let resource = Resource::<ProvidersResponse>::new();
    load_resource(
        resource,
        || "providers".to_string(),
        || true,
        |signal| async move {
            api::providers_list(signal)
                .await
                .and_then(parse_json::<ProvidersResponse>)
        },
    );
    poll_resource(resource, || Some(20_000));

    let editing_id = RwSignal::new(None::<String>);
    let form = RwSignal::new(None::<ProviderForm>);
    let form_open = RwSignal::new(false);
    let errors = RwSignal::new(HashMap::<String, String>::new());
    let saving = RwSignal::new(false);
    let draft_version = RwSignal::new(0u32);
    let test_result = RwSignal::new(None::<TestResult>);
    let testing = RwSignal::new(false);
    let busy_actions = RwSignal::new(Vec::<String>::new());
    let pending_delete = RwSignal::new(None::<Provider>);

    let providers = move || resource.data.get().map(|d| d.providers).unwrap_or_default();
    let sorted = move || {
        let mut list = providers();
        list.sort_by(|a, b| {
            a.priority.cmp(&b.priority).then_with(|| {
                a.created_at
                    .partial_cmp(&b.created_at)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
        });
        list
    };
    let loading = move || resource.loading.get() && resource.data.get().is_none();
    let err_for = move |key: &'static str| {
        Signal::derive(move || errors.get().get(key).cloned().unwrap_or_default())
    };

    let open_create = Callback::new(move |_: ()| {
        draft_version.update(|value| *value += 1);
        editing_id.set(None);
        form.set(Some(ProviderForm::default()));
        errors.set(HashMap::new());
        test_result.set(None);
        form_open.set(true);
    });
    let open_edit = Callback::new(move |provider: Provider| {
        draft_version.update(|value| *value += 1);
        editing_id.set(Some(provider.id.clone()));
        form.set(Some(provider_to_form(&provider)));
        errors.set(HashMap::new());
        test_result.set(None);
        form_open.set(true);
    });
    let close_form = Callback::new(move |_: ()| {
        draft_version.update(|value| *value += 1);
        form_open.set(false);
        form.set(None);
        editing_id.set(None);
        errors.set(HashMap::new());
        test_result.set(None);
    });
    let update_text = Callback::new(move |(field, value): (&'static str, String)| {
        draft_version.update(|value| *value += 1);
        form.update(|current| {
            if let Some(draft) = current {
                match field {
                    "id" => draft.id = value,
                    "name" => draft.name = value,
                    "baseUrl" => draft.base_url = value,
                    "apiKey" => draft.api_key = value,
                    "priority" => draft.priority = value,
                    "maxConcurrency" => draft.max_concurrency = value,
                    "weight" => draft.weight = value,
                    "modelAliasesText" => draft.model_aliases_text = value,
                    "headersText" => draft.headers_text = value,
                    _ => {}
                }
            }
        });
        if field == "id" {
            errors.update(|current| {
                current.remove("id");
            });
        }
        test_result.set(None);
    });
    let update_enabled = Callback::new(move |next: bool| {
        draft_version.update(|value| *value += 1);
        form.update(|current| {
            if let Some(draft) = current {
                draft.enabled = next;
            }
        });
        test_result.set(None);
    });

    let validate_draft = move |draft: &ProviderForm| -> bool {
        let editing = editing_id.get_untracked().is_some();
        let next = validate_provider(draft, editing);
        let ok = next.is_empty();
        errors.set(
            next.into_iter()
                .map(|(key, message)| (key.to_string(), message))
                .collect(),
        );
        ok
    };

    let run_draft_test = Callback::new(move |_: ()| {
        let Some(draft) = form.get_untracked() else {
            return;
        };
        let base_url = draft.base_url.trim().to_string();
        let lower = base_url.to_ascii_lowercase();
        if !(lower.starts_with("http://") || lower.starts_with("https://")) {
            errors.update(|current| {
                current.insert(
                    "baseUrl".into(),
                    "Base URL must start with http:// or https://".into(),
                );
            });
            return;
        }
        let api_key = draft.api_key.trim().to_string();
        let current_editing = editing_id.get_untracked();
        let stored = current_editing
            .as_ref()
            .and_then(|id| providers().into_iter().find(|provider| &provider.id == id));
        if api_key.is_empty() && current_editing.is_none() {
            errors.update(|current| {
                current.insert(
                    "apiKey".into(),
                    "Enter the API key to test the connection.".into(),
                );
            });
            return;
        }
        if api_key.is_empty()
            && !stored
                .as_ref()
                .map(|provider| provider.has_api_key)
                .unwrap_or(false)
        {
            errors.update(|current| {
                current.insert(
                    "apiKey".into(),
                    "No API key is stored for this provider. Enter a key to test the draft base URL.".into(),
                );
            });
            return;
        }
        testing.set(true);
        test_result.set(None);
        let version = draft_version.get();
        let mut body = Map::new();
        body.insert("baseUrl".into(), Value::String(base_url));
        if !api_key.is_empty() {
            body.insert("apiKey".into(), Value::String(api_key));
        } else if let Some(id) = &current_editing {
            body.insert("id".into(), Value::String(id.clone()));
        }
        let body = Value::Object(body);
        let toast = toast;
        spawn_local(async move {
            match api::provider_test_draft(body).await {
                Ok(result) => {
                    if version == draft_version.get() {
                        if result.ok {
                            toast.success(
                                "Connection OK",
                                Some(&format!(
                                    "{} models · {}",
                                    result.models,
                                    format_duration(result.latency_ms)
                                )),
                            );
                        } else {
                            let reason =
                                result.error.clone().unwrap_or_else(|| match result.status {
                                    Some(status) => format!("HTTP {status}"),
                                    None => "HTTP error".to_string(),
                                });
                            toast.error("Connection failed", Some(&reason));
                        }
                        test_result.set(Some(result));
                    }
                }
                Err(err) => toast.error("Test failed", Some(&err.message)),
            }
            testing.set(false);
        });
    });

    let save = Callback::new(move |_: ()| {
        if saving.get_untracked() {
            return;
        }
        let Some(draft) = form.get_untracked() else {
            return;
        };
        if !validate_draft(&draft) {
            return;
        }
        saving.set(true);
        let editing = editing_id.get_untracked();
        let name = draft.name.trim().to_string();
        let base_url = draft.base_url.trim().to_string();
        let priority = number_or(&draft.priority, 0);
        let max_concurrency = number_or(&draft.max_concurrency, 0);
        let weight = number_or(&draft.weight, 1);
        let model_aliases: Value = if draft.model_aliases_text.trim().is_empty() {
            serde_json::json!({})
        } else {
            serde_json::from_str(&draft.model_aliases_text)
                .unwrap_or_else(|_| serde_json::json!({}))
        };
        let headers: Option<Value> = if draft.headers_text.trim().is_empty() {
            None
        } else {
            serde_json::from_str(&draft.headers_text).ok()
        };
        let mut body = Map::new();
        if editing.is_none() && !draft.id.trim().is_empty() {
            body.insert("id".into(), Value::String(draft.id.trim().to_string()));
        }
        body.insert("name".into(), Value::String(name.clone()));
        body.insert("baseUrl".into(), Value::String(base_url));
        body.insert("priority".into(), serde_json::json!(priority));
        body.insert("enabled".into(), Value::Bool(draft.enabled));
        body.insert("modelAliases".into(), model_aliases);
        body.insert("maxConcurrency".into(), serde_json::json!(max_concurrency));
        body.insert("weight".into(), serde_json::json!(weight));
        if let Some(headers) = headers {
            body.insert("headers".into(), headers);
        }
        if editing.is_none() {
            body.insert(
                "apiKey".into(),
                Value::String(draft.api_key.trim().to_string()),
            );
        } else if !draft.api_key.trim().is_empty() {
            body.insert(
                "apiKey".into(),
                Value::String(draft.api_key.trim().to_string()),
            );
        }
        let body = Value::Object(body);
        let toast = toast;
        spawn_local(async move {
            let result = match &editing {
                Some(id) => api::provider_update(id, body).await,
                None => api::provider_create(body).await,
            };
            match result {
                Ok(_) => {
                    toast.success(
                        if editing.is_some() {
                            "Provider updated"
                        } else {
                            "Provider added"
                        },
                        Some(if editing.is_some() {
                            &name
                        } else {
                            "Sync models to populate the catalog."
                        }),
                    );
                    draft_version.update(|value| *value += 1);
                    form_open.set(false);
                    form.set(None);
                    editing_id.set(None);
                    errors.set(HashMap::new());
                    test_result.set(None);
                    resource.refresh();
                    readiness.refresh();
                }
                Err(err) => {
                    if err.code.as_deref() == Some("provider_exists") {
                        let message = if err.message.is_empty() {
                            "A provider with this id already exists.".to_string()
                        } else {
                            err.message.clone()
                        };
                        errors.update(|current| {
                            current.insert("id".into(), message.clone());
                        });
                        toast.error("Provider id already exists", Some(&message));
                    } else {
                        toast.error("Save failed", Some(&err.message));
                    }
                }
            }
            saving.set(false);
        });
    });

    let toggle_enabled = Callback::new(move |provider: Provider| {
        let current = resource
            .data
            .get_untracked()
            .and_then(|data| data.providers.into_iter().find(|row| row.id == provider.id))
            .unwrap_or(provider);
        let next = !current.enabled;
        let action_key = format!("toggle:{}", current.id);
        if busy_actions.get_untracked().contains(&action_key) {
            return;
        }
        busy_actions.update(|list| list.push(action_key.clone()));
        let toast = toast;
        let id = current.id.clone();
        let name = current.name.clone();
        spawn_local(async move {
            match api::provider_update(&id, serde_json::json!({ "enabled": next })).await {
                Ok(_) => {
                    resource.refresh();
                    readiness.refresh();
                    toast.success(
                        if next {
                            "Provider enabled"
                        } else {
                            "Provider disabled"
                        },
                        Some(&name),
                    );
                }
                Err(err) => toast.error("Update failed", Some(&err.message)),
            }
            busy_actions.update(|list| list.retain(|value| value != &action_key));
        });
    });

    let test_provider = Callback::new(move |provider: Provider| {
        let action_key = format!("test:{}", provider.id);
        if busy_actions.get_untracked().contains(&action_key) {
            return;
        }
        busy_actions.update(|list| list.push(action_key.clone()));
        let toast = toast;
        let id = provider.id.clone();
        let name = provider.name.clone();
        spawn_local(async move {
            match api::provider_test(&id).await {
                Ok(result) => {
                    resource.refresh();
                    if result.ok {
                        toast.success(
                            &format!("{name} reachable"),
                            Some(&format!(
                                "{} models · {}",
                                result.models,
                                format_duration(result.latency_ms)
                            )),
                        );
                    } else {
                        let reason = result.error.clone().unwrap_or_else(|| match result.status {
                            Some(status) => format!("HTTP {status}"),
                            None => "HTTP error".to_string(),
                        });
                        toast.error(&format!("{name} failed"), Some(&reason));
                    }
                }
                Err(err) => toast.error("Test failed", Some(&err.message)),
            }
            busy_actions.update(|list| list.retain(|value| value != &action_key));
        });
    });

    let sync_models = Callback::new(move |provider: Provider| {
        let action_key = format!("sync:{}", provider.id);
        if busy_actions.get_untracked().contains(&action_key) {
            return;
        }
        busy_actions.update(|list| list.push(action_key.clone()));
        let toast = toast;
        let id = provider.id.clone();
        spawn_local(async move {
            match api::provider_sync_models(&id).await {
                Ok(result) => {
                    resource.refresh();
                    readiness.refresh();
                    toast_summary(toast, &result);
                }
                Err(err) => toast.error("Sync failed", Some(&err.message)),
            }
            busy_actions.update(|list| list.retain(|value| value != &action_key));
        });
    });

    let test_model = Callback::new(move |provider: Provider| {
        let prompt = format!("Model id to test on {}", provider.name);
        let Some(input) =
            web_sys::window().and_then(|window| window.prompt_with_message(&prompt).ok().flatten())
        else {
            return;
        };
        let model = input.trim().to_string();
        if model.is_empty() {
            return;
        }
        let action_key = format!("test-model:{}", provider.id);
        if busy_actions.get_untracked().contains(&action_key) {
            return;
        }
        busy_actions.update(|list| list.push(action_key.clone()));
        let toast = toast;
        let id = provider.id.clone();
        let name = provider.name.clone();
        spawn_local(async move {
            match api::provider_test_model(&id, &model).await {
                Ok(value) => {
                    let ok = value.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                    let status = value.get("status").and_then(|v| v.as_i64());
                    let latency = value.get("latencyMs").and_then(|v| v.as_f64());
                    let error = value
                        .get("error")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());
                    if ok {
                        toast.success(
                            &format!("{name} generated"),
                            Some(&format!("{} · {}", model, format_duration(latency))),
                        );
                    } else {
                        let reason = error.unwrap_or_else(|| match status {
                            Some(status) => format!("HTTP {status}"),
                            None => "HTTP error".to_string(),
                        });
                        toast.error(&format!("{name} model test failed"), Some(&reason));
                    }
                }
                Err(err) => toast.error("Model test failed", Some(&err.message)),
            }
            busy_actions.update(|list| list.retain(|value| value != &action_key));
        });
    });

    let remove = Callback::new(move |_: ()| {
        let Some(provider) = pending_delete.get_untracked() else {
            return;
        };
        let action_key = format!("delete:{}", provider.id);
        if busy_actions.get_untracked().contains(&action_key) {
            return;
        }
        busy_actions.update(|list| list.push(action_key.clone()));
        let toast = toast;
        let id = provider.id.clone();
        let name = provider.name.clone();
        spawn_local(async move {
            match api::provider_remove(&id).await {
                Ok(_) => {
                    toast.success("Provider removed", Some(&name));
                    pending_delete.set(None);
                    resource.refresh();
                    readiness.refresh();
                }
                Err(err) => toast.error("Delete failed", Some(&err.message)),
            }
            busy_actions.update(|list| list.retain(|value| value != &action_key));
        });
    });

    view! {
        <div>
            <PageHeader
                eyebrow="Routing"
                title="Providers"
                description="Upstream OpenAI / Anthropic compatible endpoints. Requests rotate by priority and fail over automatically; failing providers enter cooldown."
                actions=children_opt(move || view! {
                    <button type="button" aria-label="Refresh providers" title="Refresh providers" class="btn btn-ghost btn-icon"
                        on:click=move |_| resource.refresh()>
                        <span class=move || if resource.refreshing.get() { "flex spin" } else { "flex" }>
                            <Icon name="RefreshCw" class="h-4 w-4"/>
                        </span>
                    </button>
                    <button type="button" class="btn btn-primary" on:click=move |_| open_create.run(())>
                        <Icon name="Plus" class="h-4 w-4"/>
                        "Add provider"
                    </button>
                })/>

            <SetupBanner/>

            {move || resource.error.get().map(|message| view! {
                <ErrorNote class="mb-4" message=Signal::from(message)
                    on_retry=Some(Callback::new(move |_| resource.refresh()))/ >
            })}

            <div class="grid gap-3 lg:grid-cols-2 xl:grid-cols-3">
                {move || {
                    let items = sorted();
                    if loading() && items.is_empty() {
                        return view! {
                            <div class="panel lg:col-span-2 xl:col-span-3"><SkeletonTable rows=4 cols=4/></div>
                        }.into_any();
                    }
                    if items.is_empty() {
                        return view! {
                            <div class="panel lg:col-span-2 xl:col-span-3">
                                <EmptyState
                                    icon=Some("Server")
                                    title=Signal::derive(move || "No providers configured".to_string())
                                    description=Some(Signal::derive(move || "Add your first upstream endpoint — for example https://api.example.com/v1 with its API key.".to_string()))
                                    action=children_opt(move || view! {
                                        <button type="button" class="btn btn-primary" on:click=move |_| open_create.run(())>
                                            <Icon name="Plus" class="h-4 w-4"/>
                                            "Add provider"
                                        </button>
                                    })/>
                            </div>
                        }.into_any();
                    }
                    let actions = busy_actions.get();
                    items.into_iter().enumerate().map(|(index, provider)| {
                        let total = provider.success_count + provider.failure_count;
                        let success_rate = success_rate_of(provider.success_count, provider.failure_count);
                        let is_busy = actions.iter().any(|key| key.ends_with(&format!(":{}", provider.id)));
                        let test_busy = actions.contains(&format!("test:{}", provider.id));
                        let sync_busy = actions.contains(&format!("sync:{}", provider.id));
                        let p_test = provider.clone();
                        let p_test_model = provider.clone();
                        let p_sync = provider.clone();
                        let p_edit = provider.clone();
                        let p_toggle = provider.clone();
                        let p_delete = provider.clone();
                        view! {
                            <section class="panel panel-hover enter p-4" style=format!("--i: {index};")>
                                <header class="flex items-start justify-between gap-3">
                                    <div class="min-w-0">
                                        <h2 class="truncate text-[14px] font-semibold tracking-tight t-fg">{provider.name.clone()}</h2>
                                        <div class="mt-1 flex items-center gap-1.5">
                                            <CopyableId value=provider.id.clone() truncate_at=16 class="t-subtle"/>
                                        </div>
                                    </div>
                                    {provider_status_pill(&provider.status, provider.enabled)}
                                </header>

                                <div class="mt-3 flex items-center gap-1.5">
                                    <code class="mono min-w-0 flex-1 truncate t-muted" title=provider.base_url.clone()>{provider.base_url.clone()}</code>
                                    <CopyButton value=provider.base_url.clone() label="Copy base URL"/>
                                </div>

                                <div class="mt-1 flex items-center gap-1.5">
                                    <code class="mono min-w-0 flex-1 truncate t-subtle">
                                        {if provider.has_api_key { provider.api_key_masked.clone() } else { "no api key".to_string() }}
                                    </code>
                                    <span class=format!("pill num")>{format!("priority {}", provider.priority)}</span>
                                </div>

                                <dl class="mt-3.5 grid grid-cols-3 gap-2">
                                    <div class="panel-flat px-2.5 py-2">
                                        <dt class="text-[10px] uppercase tracking-[0.1em] t-subtle">"Latency"</dt>
                                        <dd class="mt-0.5 text-[13px] t-fg num">{format_duration(provider.last_latency_ms)}</dd>
                                    </div>
                                    <div class="panel-flat px-2.5 py-2">
                                        <dt class="text-[10px] uppercase tracking-[0.1em] t-subtle">"Success"</dt>
                                        <dd class="mt-0.5 text-[13px] t-fg num">{format_percent(Some(success_rate), 1)}</dd>
                                    </div>
                                    <div class="panel-flat px-2.5 py-2">
                                        <dt class="text-[10px] uppercase tracking-[0.1em] t-subtle">"Attempts"</dt>
                                        <dd class="mt-0.5 text-[13px] t-fg num">{format_number(Some(total as f64))}</dd>
                                    </div>
                                </dl>

                                <ProviderStatusNote cooldown_until=provider.cooldown_until
                                    last_error=provider.last_error.clone()
                                    last_checked_at=provider.last_checked_at/>

                                <footer class="mt-4 flex flex-wrap items-center gap-1.5">
                                    <button type="button" class="btn btn-secondary btn-sm" disabled=is_busy
                                        aria-busy=if test_busy { Some("true") } else { None }
                                        on:click=move |_| test_provider.run(p_test.clone())>
                                        {if test_busy {
                                            view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any()
                                        } else {
                                            view! { <Icon name="FlaskConical" class="h-3.5 w-3.5"/> }.into_any()
                                        }}
                                        "Test"
                                    </button>
                                    <button type="button" class="btn btn-secondary btn-sm" disabled=is_busy
                                        on:click=move |_| test_model.run(p_test_model.clone())>"Test model"</button>
                                    <button type="button" class="btn btn-secondary btn-sm" disabled=is_busy
                                        aria-busy=if sync_busy { Some("true") } else { None }
                                        on:click=move |_| sync_models.run(p_sync.clone())>
                                        {if sync_busy {
                                            view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any()
                                        } else {
                                            view! { <Icon name="Zap" class="h-3.5 w-3.5"/> }.into_any()
                                        }}
                                        "Sync models"
                                    </button>
                                    <button type="button" class="btn btn-ghost btn-sm" disabled=is_busy
                                        on:click=move |_| open_edit.run(p_edit.clone())>
                                        <Icon name="Pencil" class="h-3.5 w-3.5"/>
                                        "Edit"
                                    </button>
                                    <button type="button" class="btn btn-ghost btn-sm" disabled=is_busy
                                        on:click=move |_| toggle_enabled.run(p_toggle.clone())>
                                        {if provider.enabled { "Disable" } else { "Enable" }}
                                    </button>
                                    <button type="button" aria-label="Delete provider" title="Delete provider"
                                        class="btn btn-ghost btn-icon btn-sm" disabled=is_busy
                                        on:click=move |_| pending_delete.set(Some(p_delete.clone()))>
                                        <Icon name="Trash2" class="h-3.5 w-3.5"/>
                                    </button>
                                </footer>
                            </section>
                        }
                    }).collect_view().into_any()
                }}
            </div>

            <SectionCard
                class_name="mt-4"
                title="Rotation order"
                description=Some(s("Providers are tried by ascending priority, then by creation time. Failing providers are skipped while cooling down."))
                icon=Some("Gauge")>
                {move || {
                    let items = sorted();
                    if items.is_empty() {
                        view! { <p class="hint">"No providers to order yet."</p> }.into_any()
                    } else {
                        view! {
                            <ol class="space-y-1.5">
                                {items.into_iter().enumerate().map(|(index, provider)| view! {
                                    <li class="flex items-center gap-3 rounded-lg px-2 py-1.5 text-[12.5px]">
                                        <span class="flex h-5 w-5 flex-none items-center justify-center rounded-full border text-[10px] num"
                                            style="border-color: var(--border-strong); color: var(--fg-subtle)">
                                            {index + 1}
                                        </span>
                                        <span class="min-w-0 flex-1 truncate t-fg">{provider.name.clone()}</span>
                                        <span class="pill num">{format!("priority {}", provider.priority)}</span>
                                        <span class="hidden text-[11px] t-subtle num sm:inline">
                                            {format!("{} ok / {} fail", format_number(Some(provider.success_count as f64)), format_number(Some(provider.failure_count as f64)))}
                                        </span>
                                        {(!provider.enabled).then(|| view! { <span class="pill">"skipped"</span> })}
                                    </li>
                                }).collect_view()}
                            </ol>
                        }.into_any()
                    }
                }}
            </SectionCard>

            <Modal
                open=form_open
                on_close=close_form
                title=Signal::derive(move || if editing_id.get().is_some() { "Edit provider".to_string() } else { "Add provider".to_string() })
                description=Some(Signal::derive(move || "OpenAI and Anthropic compatible base URLs both work. The API key is stored server-side and never returned.".to_string()))
                size="lg"
                busy=Some(Signal::derive(move || saving.get()))
                footer=children_opt(move || view! {
                    <button type="button" class="btn btn-ghost" disabled=move || saving.get()
                        on:click=move |_| close_form.run(())>"Cancel"</button>
                    <button type="button" class="btn btn-secondary" disabled=move || saving.get()
                        aria-busy=move || if testing.get() { Some("true") } else { None }
                        on:click=move |_| run_draft_test.run(())>
                        {move || if testing.get() {
                            view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any()
                        } else {
                            view! { <Icon name="FlaskConical" class="h-3.5 w-3.5"/> }.into_any()
                        }}
                        "Test connection"
                    </button>
                    <button type="button" class="btn btn-primary" disabled=move || saving.get()
                        aria-busy=move || if saving.get() { Some("true") } else { None }
                        on:click=move |_| save.run(())>
                        {move || if saving.get() { Some(view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any()) } else { None }}
                        {move || if editing_id.get().is_some() { "Save changes" } else { "Add provider" }}
                    </button>
                })>
                {move || {
                    let is_editing = editing_id.get_untracked().is_some();
                    view! {
                        <div class="space-y-3.5">
                            <div class="grid gap-3.5 sm:grid-cols-2">
                                <FormField label="Display name" html_for=Some("provider-name") required=true
                                    error=Some(err_for("name"))>
                                    <input id="provider-name" class="input" type="text" placeholder="OpenCode Zen"
                                        prop:value=move || form.get().map(|f| f.name).unwrap_or_default()
                                        aria-invalid=move || if errors.get().contains_key("name") { Some("true") } else { None }
                                        aria-describedby=move || if errors.get().contains_key("name") { "provider-name-error" } else { "provider-name-hint" }
                                        on:input=move |ev| update_text.run(("name", event_target_value(&ev)))/>
                                </FormField>
                                <FormField label="Provider id" html_for=Some("provider-id")
                                    error=Some(err_for("id"))
                                    hint=Some(Signal::derive(move || if editing_id.get().is_some() { "Ids are immutable.".to_string() } else { "Optional — generated from the name when omitted.".to_string() }))>
                                    <input id="provider-id" class="input input-mono" type="text" placeholder="opencode-zen"
                                        disabled=move || editing_id.get().is_some()
                                        prop:value=move || form.get().map(|f| f.id).unwrap_or_default()
                                        aria-invalid=move || if errors.get().contains_key("id") { Some("true") } else { None }
                                        aria-describedby=move || if errors.get().contains_key("id") { "provider-id-error" } else { "provider-id-hint" }
                                        on:input=move |ev| update_text.run(("id", event_target_value(&ev)))/>
                                </FormField>
                            </div>

                            <FormField label="Base URL" html_for=Some("provider-url") required=true
                                error=Some(err_for("baseUrl"))
                                hint=Some(s("Must include the API root, e.g. https://api.example.com/v1"))>
                                <input id="provider-url" class="input input-mono" type="text" placeholder="https://api.example.com/v1"
                                    prop:value=move || form.get().map(|f| f.base_url).unwrap_or_default()
                                    aria-invalid=move || if errors.get().contains_key("baseUrl") { Some("true") } else { None }
                                    aria-describedby=move || if errors.get().contains_key("baseUrl") { "provider-url-error" } else { "provider-url-hint" }
                                    on:input=move |ev| update_text.run(("baseUrl", event_target_value(&ev)))/>
                            </FormField>

                            <FormField label="API key" html_for=Some("provider-key") required=!is_editing
                                error=Some(err_for("apiKey"))
                                hint=Some(Signal::derive(move || if editing_id.get().is_some() { "Leave blank to keep the stored key.".to_string() } else { "Sent as Authorization: Bearer and x-api-key upstream.".to_string() }))>
                                <input id="provider-key" class="input input-mono" type="password" autocomplete="off"
                                    placeholder=move || if editing_id.get().is_some() { "unchanged".to_string() } else { "sk-…".to_string() }
                                    prop:value=move || form.get().map(|f| f.api_key).unwrap_or_default()
                                    aria-invalid=move || if errors.get().contains_key("apiKey") { Some("true") } else { None }
                                    aria-describedby=move || if errors.get().contains_key("apiKey") { "provider-key-error" } else { "provider-key-hint" }
                                    on:input=move |ev| update_text.run(("apiKey", event_target_value(&ev)))/>
                            </FormField>

                            <div class="grid gap-3.5 sm:grid-cols-2">
                                <FormField label="Priority" html_for=Some("provider-priority")
                                    error=Some(err_for("priority"))
                                    hint=Some(s("Lower numbers are tried first."))>
                                    <input id="provider-priority" class="input num" type="text" inputmode="numeric"
                                        prop:value=move || form.get().map(|f| f.priority).unwrap_or_default()
                                        aria-invalid=move || if errors.get().contains_key("priority") { Some("true") } else { None }
                                        aria-describedby=move || if errors.get().contains_key("priority") { "provider-priority-error" } else { "provider-priority-hint" }
                                        on:input=move |ev| update_text.run(("priority", event_target_value(&ev)))/>
                                </FormField>
                                <div class="flex items-end pb-1">
                                    <Switch checked=Signal::derive(move || form.get().map(|f| f.enabled).unwrap_or(true))
                                        on_change=update_enabled
                                        label="Enabled"
                                        description=Some("Disabled providers are skipped by rotation.")
                                        id=Some("provider-enabled")/>
                                </div>
                            </div>
                            <div class="grid gap-3.5 sm:grid-cols-2">
                                <FormField label="Max concurrency" html_for=Some("provider-concurrency")
                                    error=Some(err_for("maxConcurrency"))
                                    hint=Some(s("0 = unlimited; otherwise maximum in-flight attempts."))>
                                    <input id="provider-concurrency" class="input" type="text" inputmode="numeric"
                                        prop:value=move || form.get().map(|f| f.max_concurrency).unwrap_or_default()
                                        aria-invalid=move || if errors.get().contains_key("maxConcurrency") { Some("true") } else { None }
                                        aria-describedby=move || if errors.get().contains_key("maxConcurrency") { "provider-concurrency-error" } else { "provider-concurrency-hint" }
                                        on:input=move |ev| update_text.run(("maxConcurrency", event_target_value(&ev)))/>
                                </FormField>
                                <FormField label="Weight" html_for=Some("provider-weight")
                                    error=Some(err_for("weight"))
                                    hint=Some(s("Relative routing weight (1–100)."))>
                                    <input id="provider-weight" class="input" type="text" inputmode="numeric"
                                        prop:value=move || form.get().map(|f| f.weight).unwrap_or_default()
                                        aria-invalid=move || if errors.get().contains_key("weight") { Some("true") } else { None }
                                        aria-describedby=move || if errors.get().contains_key("weight") { "provider-weight-error" } else { "provider-weight-hint" }
                                        on:input=move |ev| update_text.run(("weight", event_target_value(&ev)))/>
                                </FormField>
                            </div>
                            <FormField label="Model aliases (JSON)" html_for=Some("provider-aliases")
                                error=Some(err_for("modelAliasesText"))
                                hint=Some(s(r#"Map gateway model ids to provider ids, e.g. {"gpt": "provider/gpt-4"}."#))>
                                <textarea id="provider-aliases" rows="3" class="textarea input-mono"
                                    prop:value=move || form.get().map(|f| f.model_aliases_text).unwrap_or_default()
                                    aria-invalid=move || if errors.get().contains_key("modelAliasesText") { Some("true") } else { None }
                                    aria-describedby=move || if errors.get().contains_key("modelAliasesText") { "provider-aliases-error" } else { "provider-aliases-hint" }
                                    on:input=move |ev| update_text.run(("modelAliasesText", event_target_value(&ev)))></textarea>
                            </FormField>
                            <FormField label="Custom upstream headers (JSON)" html_for=Some("provider-headers")
                                error=Some(err_for("headersText"))
                                hint=Some(s("Optional; blank keeps existing headers. Values are never returned by the API."))>
                                <textarea id="provider-headers" rows="3" class="textarea input-mono" placeholder={"{\"api-key\":\"…\"}"}
                                    prop:value=move || form.get().map(|f| f.headers_text).unwrap_or_default()
                                    aria-invalid=move || if errors.get().contains_key("headersText") { Some("true") } else { None }
                                    aria-describedby=move || if errors.get().contains_key("headersText") { "provider-headers-error" } else { "provider-headers-hint" }
                                    on:input=move |ev| update_text.run(("headersText", event_target_value(&ev)))></textarea>
                            </FormField>

                            {move || test_result.get().map(|result| {
                                let (border, background, color, label) = if result.ok {
                                    ("var(--ok-border)", "var(--ok-bg)", "var(--ok)", "Connection succeeded")
                                } else {
                                    ("var(--err-border)", "var(--err-bg)", "var(--err)", "Connection failed")
                                };
                                let detail = format!(
                                    "HTTP {} · {} · {} models{}",
                                    result.status.map(|s| s.to_string()).unwrap_or_else(|| "—".into()),
                                    format_duration(result.latency_ms),
                                    result.models,
                                    result.error.as_ref().map(|e| format!(" · {e}")).unwrap_or_default()
                                );
                                view! {
                                    <div class="rounded-xl border px-3.5 py-3" style=format!("border-color: {border}; background: {background}")>
                                        <p class="flex items-center gap-1.5 text-[12.5px] font-medium" style=format!("color: {color}")>
                                            <Icon name="Activity" class="h-3.5 w-3.5"/>
                                            {label}
                                        </p>
                                        <p class="hint mt-1 num">{detail}</p>
                                    </div>
                                }
                            })}
                        </div>
                    }
                }}
            </Modal>

            <ConfirmDialog
                open=Signal::derive(move || pending_delete.get().is_some())
                title=Signal::derive(move || "Delete provider?".to_string())
                message=Signal::derive(move || pending_delete.get().map(|provider| {
                    format!("{} and its synced models will be removed. Manual models stay in the catalog. This cannot be undone.", provider.name)
                }).unwrap_or_default())
                confirm_label="Delete provider"
                loading=Some(Signal::derive(move || pending_delete.get().map(|provider| busy_actions.get().contains(&format!("delete:{}", provider.id))).unwrap_or(false)))
                on_cancel=Callback::new(move |_| pending_delete.set(None))
                on_confirm=Callback::new(move |_| remove.run(()))/>
        </div>
    }
}
