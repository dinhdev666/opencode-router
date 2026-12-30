//! Models page: catalog table, filters, bulk actions, manual add/edit and sync picker.

use crate::api;
use crate::components::{
    children_opt, ConfirmDialog, CopyableId, EmptyState, ErrorNote, Icon, Modal, PageHeader,
    Pagination, SectionCard, SegmentedControl, SkeletonTable, StatTile, Switch,
};
use crate::format::*;
use crate::layout::SetupBanner;
use crate::logic::{
    build_model_payload, client_page, model_form_from, options_including_stored,
    pagination_page_count, toggle_value, validate_model_draft, with_efforts, ModelForm,
};
use crate::pages::{
    parse_json, s, source_pill, toast_summary, BulkResult, Checkbox, FormField, ModelsResponse,
    ProvidersResponse, TogglePills,
};
use crate::readiness::use_readiness;
use crate::state::{
    debounced, load_resource, now_signal, poll_resource, set_document_title, Resource,
};
use crate::toast::use_toast;
use crate::types::*;
use leptos::prelude::*;
use serde_json::{json, Value};
use std::collections::HashMap;
use wasm_bindgen_futures::spawn_local;

#[component]
pub fn ModelsPage() -> impl IntoView {
    set_document_title("Models · OpenCode Router");
    let toast = use_toast();
    let readiness = use_readiness();
    let now = now_signal(30_000);
    let resource = Resource::<ModelsResponse>::new();
    load_resource(
        resource,
        || "models".to_string(),
        || true,
        |signal| async move {
            api::models_list(signal)
                .await
                .and_then(parse_json::<ModelsResponse>)
        },
    );
    poll_resource(resource, || Some(30_000));
    let provider_resource = Resource::<ProvidersResponse>::new();
    load_resource(
        provider_resource,
        || "model-providers".to_string(),
        || true,
        |signal| async move {
            api::providers_list(signal)
                .await
                .and_then(parse_json::<ProvidersResponse>)
        },
    );

    let search = RwSignal::new(String::new());
    let debounced_search = debounced(Signal::derive(move || search.get()), 220);
    let enabled_filter = RwSignal::new("all".to_string());
    let source_filter = RwSignal::new("all".to_string());
    let page = RwSignal::new(1u32);
    let page_size = RwSignal::new(25u32);
    let selected = RwSignal::new(Vec::<String>::new());
    let form = RwSignal::new(None::<ModelForm>);
    let form_open = RwSignal::new(false);
    let editing_id = RwSignal::new(None::<String>);
    let errors = RwSignal::new(HashMap::<String, String>::new());
    let saving = RwSignal::new(false);
    let sync_open = RwSignal::new(false);
    let sync_provider = RwSignal::new(String::new());
    let syncing = RwSignal::new(false);
    let bulk_pending = RwSignal::new(None::<String>);
    let delete_target = RwSignal::new(None::<ModelRow>);
    let bulk_busy = RwSignal::new(false);
    let enabled_pending = RwSignal::new(Vec::<String>::new());
    let enabled_overrides = RwSignal::new(HashMap::<String, bool>::new());

    let models = move || resource.data.get().map(|d| d.models).unwrap_or_default();
    let provider_options = move || {
        provider_resource
            .data
            .get()
            .map(|d| d.providers)
            .unwrap_or_default()
    };
    let enabled_providers = move || {
        provider_options()
            .into_iter()
            .filter(|provider| provider.enabled)
            .collect::<Vec<_>>()
    };
    let providers_loading =
        move || provider_resource.loading.get() && provider_resource.data.get().is_none();
    let providers_error = move || provider_resource.error.get();
    let filtered = move || {
        let query = debounced_search.get().trim().to_lowercase();
        let overrides = enabled_overrides.get();
        let enabled_now = enabled_filter.get();
        let source_now = source_filter.get();
        models()
            .into_iter()
            .filter(|model| {
                let enabled = overrides.get(&model.id).copied().unwrap_or(model.enabled);
                if !query.is_empty()
                    && !model.id.to_lowercase().contains(&query)
                    && !model.name.to_lowercase().contains(&query)
                {
                    return false;
                }
                if enabled_now == "enabled" && !enabled {
                    return false;
                }
                if enabled_now == "disabled" && enabled {
                    return false;
                }
                if source_now != "all" && model.source != source_now {
                    return false;
                }
                true
            })
            .collect::<Vec<_>>()
    };
    let total_pages = move || pagination_page_count(filtered().len() as u64, page_size.get(), None);
    let safe_page = move || page.get().min(total_pages()).max(1);
    let page_rows = move || client_page(&filtered(), page.get(), page_size.get());
    let loading = move || resource.loading.get() && resource.data.get().is_none();
    let visible_ids = move || {
        page_rows()
            .into_iter()
            .map(|model| model.id)
            .collect::<Vec<_>>()
    };
    let all_page_selected = move || {
        let visible = visible_ids();
        if visible.is_empty() {
            return false;
        }
        let current = selected.get();
        visible.iter().all(|id| current.contains(id))
    };
    let some_page_selected = move || {
        let visible = visible_ids();
        let current = selected.get();
        visible.iter().any(|id| current.contains(id))
    };
    let enabled_count = move || {
        let overrides = enabled_overrides.get();
        models()
            .iter()
            .filter(|model| overrides.get(&model.id).copied().unwrap_or(model.enabled))
            .count()
    };
    let err_for = move |key: &'static str| {
        Signal::derive(move || errors.get().get(key).cloned().unwrap_or_default())
    };

    // Reconcile optimistic enable/disable overrides once the server payload agrees.
    Effect::new(move |_| {
        let rows = models();
        let current = enabled_overrides.get_untracked();
        let mut next: HashMap<String, bool> = HashMap::new();
        let mut changed = false;
        for (id, value) in current.iter() {
            match rows
                .iter()
                .find(|model| &model.id == id)
                .map(|model| model.enabled)
            {
                None => changed = true,
                Some(server) if server == *value => changed = true,
                Some(_) => {
                    next.insert(id.clone(), *value);
                }
            }
        }
        if changed {
            enabled_overrides.set(next);
        }
    });

    // Selection only ever covers rows currently visible on the page.
    Effect::new(move |_| {
        let visible = visible_ids();
        let current = selected.get_untracked();
        let pruned: Vec<String> = current
            .iter()
            .filter(|id| visible.contains(id))
            .cloned()
            .collect();
        if pruned.len() != current.len() {
            selected.set(pruned);
        }
    });

    // A deleted or disabled provider must not stay picked in the sync modal.
    Effect::new(move |_| {
        if !sync_open.get() {
            return;
        }
        let current = sync_provider.get_untracked();
        let enabled = enabled_providers();
        if !current.is_empty() && !enabled.iter().any(|provider| provider.id == current) {
            sync_provider.set(
                enabled
                    .first()
                    .map(|provider| provider.id.clone())
                    .unwrap_or_default(),
            );
        }
    });

    let sync_hint = move || -> String {
        if providers_error().is_some() {
            return "Providers could not be loaded — retry before starting a sync.".into();
        }
        if providers_loading() {
            return "Loading providers…".into();
        }
        let enabled = enabled_providers();
        if enabled.is_empty() {
            return "Add or enable a provider first — sync needs a reachable upstream.".into();
        }
        let current = sync_provider.get();
        if !current.is_empty() {
            let name = provider_options()
                .into_iter()
                .find(|provider| provider.id == current)
                .map(|provider| provider.name)
                .unwrap_or_else(|| current.clone());
            format!("This run targets {name}.")
        } else {
            let names = enabled
                .iter()
                .map(|provider| provider.name.clone())
                .collect::<Vec<_>>()
                .join(", ");
            format!("Automatic: every enabled provider ({names}).")
        }
    };

    let open_sync = Callback::new(move |_: ()| {
        let enabled = enabled_providers();
        let current = sync_provider.get_untracked();
        if current.is_empty() || !enabled.iter().any(|provider| provider.id == current) {
            sync_provider.set(
                enabled
                    .first()
                    .map(|provider| provider.id.clone())
                    .unwrap_or_default(),
            );
        }
        sync_open.set(true);
    });

    let toggle_selection = Callback::new(move |id: String| {
        selected.update(|current| {
            if let Some(pos) = current.iter().position(|value| value == &id) {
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
                .all(|model| selected.get_untracked().contains(&model.id));
        selected.update(|current| {
            for model in &rows {
                if all_selected {
                    if let Some(pos) = current.iter().position(|value| value == &model.id) {
                        current.remove(pos);
                    }
                } else if !current.contains(&model.id) {
                    current.push(model.id.clone());
                }
            }
        });
    });

    let open_create = Callback::new(move |_: ()| {
        editing_id.set(None);
        form.set(Some(ModelForm::default()));
        errors.set(HashMap::new());
        form_open.set(true);
    });
    let open_edit = Callback::new(move |model: ModelRow| {
        editing_id.set(Some(model.id.clone()));
        form.set(Some(model_form_from(&model)));
        errors.set(HashMap::new());
        form_open.set(true);
    });
    let close_form = Callback::new(move |_: ()| {
        form_open.set(false);
        form.set(None);
        editing_id.set(None);
        errors.set(HashMap::new());
    });

    let save = Callback::new(move |_: ()| {
        if saving.get_untracked() {
            return;
        }
        let Some(draft) = form.get_untracked() else {
            return;
        };
        let editing = editing_id.get_untracked();
        let next = validate_model_draft(&draft, editing.is_some());
        let ok = next.is_empty();
        errors.set(
            next.into_iter()
                .map(|(key, message)| (key.to_string(), message))
                .collect(),
        );
        if !ok {
            return;
        }
        saving.set(true);
        let payload = build_model_payload(&draft);
        let id = draft.id.trim().to_string();
        let toast = toast;
        spawn_local(async move {
            let result = match &editing {
                Some(editing_value) => api::model_update(editing_value, payload).await,
                None => {
                    let mut body = payload;
                    if let Value::Object(ref mut map) = body {
                        map.insert("id".into(), Value::String(id.clone()));
                    }
                    api::model_create(body).await
                }
            };
            match result {
                Ok(_) => {
                    toast.success(
                        if editing.is_some() {
                            "Model updated"
                        } else {
                            "Model added"
                        },
                        Some(&id),
                    );
                    form_open.set(false);
                    form.set(None);
                    editing_id.set(None);
                    errors.set(HashMap::new());
                    resource.refresh();
                    readiness.refresh();
                }
                Err(err) => toast.error("Save failed", Some(&err.message)),
            }
            saving.set(false);
        });
    });

    let sync = Callback::new(move |_: ()| {
        if syncing.get_untracked() {
            return;
        }
        syncing.set(true);
        let current = sync_provider.get_untracked();
        let provider_arg = if current.is_empty() {
            None
        } else {
            Some(current)
        };
        let toast = toast;
        spawn_local(async move {
            match api::models_sync(provider_arg.as_deref()).await {
                Ok(result) => {
                    sync_open.set(false);
                    resource.refresh();
                    readiness.refresh();
                    toast_summary(toast, &result);
                }
                Err(err) => toast.error("Sync failed", Some(&err.message)),
            }
            syncing.set(false);
        });
    });

    let run_bulk = Callback::new(move |action: &'static str| {
        if bulk_busy.get_untracked() {
            return;
        }
        let ids = selected.get_untracked();
        if ids.is_empty() {
            return;
        }
        bulk_busy.set(true);
        let toast = toast;
        spawn_local(async move {
            match api::models_bulk(action, ids)
                .await
                .and_then(parse_json::<BulkResult>)
            {
                Ok(result) => {
                    toast.success(
                        &format!("Bulk {action} complete"),
                        Some(&format!(
                            "{} models updated.",
                            format_number(Some(result.updated as f64))
                        )),
                    );
                    selected.set(Vec::new());
                    bulk_pending.set(None);
                    resource.refresh();
                    readiness.refresh();
                }
                Err(err) => toast.error("Bulk action failed", Some(&err.message)),
            }
            bulk_busy.set(false);
        });
    });

    let remove_one = Callback::new(move |_: ()| {
        if bulk_busy.get_untracked() {
            return;
        }
        let Some(target) = delete_target.get_untracked() else {
            return;
        };
        bulk_busy.set(true);
        let toast = toast;
        spawn_local(async move {
            match api::model_remove(&target.id).await {
                Ok(_) => {
                    toast.success("Model deleted", Some(&target.id));
                    delete_target.set(None);
                    resource.refresh();
                    readiness.refresh();
                }
                Err(err) => toast.error("Delete failed", Some(&err.message)),
            }
            bulk_busy.set(false);
        });
    });

    let toggle_enabled = Callback::new(move |(model, enabled): (ModelRow, bool)| {
        if enabled_pending.get_untracked().contains(&model.id) {
            return;
        }
        enabled_pending.update(|list| list.push(model.id.clone()));
        enabled_overrides.update(|map| {
            map.insert(model.id.clone(), enabled);
        });
        let toast = toast;
        let id = model.id.clone();
        spawn_local(async move {
            match api::model_update(&id, json!({ "enabled": enabled })).await {
                Ok(_) => {
                    resource.refresh();
                    readiness.refresh();
                }
                Err(err) => {
                    toast.error("Update failed", Some(&err.message));
                    resource.refresh();
                    enabled_overrides.update(|map| {
                        map.remove(&id);
                    });
                }
            }
            enabled_pending.update(|list| list.retain(|value| value != &id));
        });
    });

    view! {
        <div>
            <PageHeader
                eyebrow="Catalog"
                title="Models"
                description="Models exposed on /v1/models. Sync from a provider or add manual rows; only enabled models are routable."
                actions=children_opt(move || view! {
                    <button type="button" aria-label="Refresh models" title="Refresh models" class="btn btn-ghost btn-icon"
                        on:click=move |_| resource.refresh()>
                        <span class=move || if resource.refreshing.get() { "flex spin" } else { "flex" }>
                            <Icon name="RefreshCw" class="h-4 w-4"/>
                        </span>
                    </button>
                    <button type="button" class="btn btn-secondary" on:click=move |_| open_sync.run(())>
                        <Icon name="Zap" class="h-4 w-4"/>
                        "Sync models"
                    </button>
                    <button type="button" class="btn btn-primary" on:click=move |_| open_create.run(())>
                        <Icon name="Plus" class="h-4 w-4"/>
                        "Add model"
                    </button>
                })/>

            <SetupBanner/>

            {move || resource.error.get().map(|message| view! {
                <ErrorNote class="mb-4" message=Signal::from(message)
                    on_retry=Some(Callback::new(move |_| resource.refresh()))/ >
            })}

            <div class="mb-4 grid gap-3 sm:grid-cols-3">
                <StatTile label="Catalog size" value=Signal::derive(move || format_number(Some(models().len() as f64)))/>
                <StatTile label="Enabled" value=Signal::derive(move || format_number(Some(enabled_count() as f64))) tone=Some("var(--ok)")/>
                <StatTile label="Last sync"
                    value=Signal::derive(move || resource.data.get().and_then(|data| data.synced_at).filter(|ts| *ts != 0.0).map(|ts| format_relative(Some(ts), now.get())).unwrap_or_else(|| "never".to_string()))
                    value_class="text-[15px] font-medium t-fg num"
                    hint=Some(Signal::derive(move || {
                        match resource.data.get().and_then(|data| data.sync_provider_id) {
                            Some(id) => provider_options().into_iter().find(|provider| provider.id == id).map(|provider| provider.name).unwrap_or(id),
                            None => "no provider synced yet".to_string(),
                        }
                    }))/>
            </div>

            <SectionCard
                title="Model catalog"
                description=Some(Signal::derive(move || format!("{} of {} models", filtered().len(), models().len())))
                icon=Some("Boxes")
                body_class="p-0"
                action=children_opt(move || view! {
                    <div class="flex flex-wrap items-center gap-2">
                        <div class="relative">
                            <Icon name="Search" class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2"/>
                            <input class="input !pl-8 !w-52" type="text" placeholder="Search models…" aria-label="Search models"
                                prop:value=move || search.get()
                                on:input=move |ev| { search.set(event_target_value(&ev)); page.set(1); }/>
                        </div>
                        <SegmentedControl
                            options=vec![("all".to_string(), "All".to_string()), ("enabled".to_string(), "Enabled".to_string()), ("disabled".to_string(), "Disabled".to_string())]
                            value=Signal::derive(move || enabled_filter.get())
                            on_change=Callback::new(move |next: String| { enabled_filter.set(next); page.set(1); })
                            aria_label="Enabled filter"/>
                        <SegmentedControl
                            options=vec![("all".to_string(), "Any source".to_string()), ("sync".to_string(), "Synced".to_string()), ("manual".to_string(), "Manual".to_string())]
                            value=Signal::derive(move || source_filter.get())
                            on_change=Callback::new(move |next: String| { source_filter.set(next); page.set(1); })
                            aria_label="Source filter"/>
                    </div>
                })>
                {move || {
                    let count = selected.get().len();
                    if count == 0 {
                        return None;
                    }
                    Some(view! {
                        <div class="flex flex-wrap items-center gap-2 px-4 py-2.5"
                            style="border-bottom: 1px solid var(--border); background: var(--accent-soft)">
                            <span class="pill pill-accent num">{format!("{count} selected on this page")}</span>
                            <button type="button" class="btn btn-secondary btn-sm"
                                on:click=move |_| bulk_pending.set(Some("enable".to_string()))>"Enable"</button>
                            <button type="button" class="btn btn-secondary btn-sm"
                                on:click=move |_| bulk_pending.set(Some("disable".to_string()))>"Disable"</button>
                            <button type="button" class="btn btn-danger btn-sm"
                                on:click=move |_| bulk_pending.set(Some("delete".to_string()))>
                                <Icon name="Trash2" class="h-3.5 w-3.5"/>
                                "Delete"
                            </button>
                            <button type="button" class="btn btn-ghost btn-sm"
                                on:click=move |_| selected.set(Vec::new())>"Clear"</button>
                        </div>
                    })
                }}
                {move || {
                    if loading() {
                        return view! { <SkeletonTable rows=8 cols=6/> }.into_any();
                    }
                    let rows = page_rows();
                    let all_models = models();
                    let models_empty = all_models.is_empty();
                    if rows.is_empty() {
                        let empty_action = if all_models.is_empty() {
                            children_opt(move || view! {
                                <button type="button" class="btn btn-primary" on:click=move |_| open_sync.run(())>
                                    <Icon name="Zap" class="h-4 w-4"/>
                                    "Sync models"
                                </button>
                            })
                        } else {
                            None
                        };
                        return view! {
                            <EmptyState
                                icon=Some("Cpu")
                                title=Signal::derive(move || if models_empty { "No models in the catalog".to_string() } else { "No models match your filters".to_string() })
                                description=Some(Signal::derive(move || if models_empty {
                                    "Sync from a provider to import its model list, or add a model manually with its capabilities.".to_string()
                                } else {
                                    "Adjust the search or filters to see more models.".to_string()
                                }))
                                action=empty_action/>
                        }.into_any();
                    }
                    let overrides = enabled_overrides.get();
                    let pending_ids = enabled_pending.get();
                    view! {
                        <div>
                            <div class="table-wrap">
                                <table class="table">
                                    <thead>
                                        <tr>
                                            <th class="w-10">
                                                <Checkbox
                                                    checked=Signal::derive(move || all_page_selected())
                                                    indeterminate=Some(Signal::derive(move || !all_page_selected() && some_page_selected()))
                                                    on_change=Callback::new(move |_: bool| toggle_page_selection.run(()))
                                                    aria_label="Select all models on this page".to_string()/>
                                            </th>
                                            <th>"Model"</th>
                                            <th>"Provider"</th>
                                            <th>"Context"</th>
                                            <th>"Capabilities"</th>
                                            <th>"Reasoning"</th>
                                            <th>"Source"</th>
                                            <th class="text-right">"Enabled"</th>
                                            <th aria-label="Actions"></th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {rows.into_iter().enumerate().map(|(index, model)| {
                                            let enabled = overrides.get(&model.id).copied().unwrap_or(model.enabled);
                                            let pending = pending_ids.contains(&model.id);
                                            let id_check = model.id.clone();
                                            let id_select = model.id.clone();
                                            let id_select_checked = id_select.clone();
                                            let model_switch = model.clone();
                                            let model_edit = model.clone();
                                            let model_delete = model.clone();
                                            let context_text = model.context_length.filter(|value| *value != 0.0).map(|value| format_compact(Some(value))).unwrap_or_else(|| "—".to_string());
                                            let provider_text = model.provider_id.clone().unwrap_or_else(|| "—".to_string());
                                            let reasoning_cell = if model.reasoning.supported {
                                                let label = if model.reasoning.efforts.is_empty() { "yes".to_string() } else { model.reasoning.efforts.join(" · ") };
                                                view! {
                                                    <span class="pill pill-accent">
                                                        <Icon name="Sparkles" class="h-3 w-3"/>
                                                        {label}
                                                    </span>
                                                }.into_any()
                                            } else {
                                                view! { <span class="text-[11.5px] t-subtle">"—"</span> }.into_any()
                                            };
                                            view! {
                                                <tr data-selected=move || if selected.get().contains(&id_check) { "true" } else { "false" }
                                                    class="enter" style=format!("--i: {};", index % 8)>
                                                    <td>
                                                        <Checkbox
                                                            checked=Signal::derive(move || selected.get().contains(&id_select_checked))
                                                            on_change=Callback::new(move |_: bool| toggle_selection.run(id_select.clone()))
                                                            aria_label=format!("Select {}", model.id)/>
                                                    </td>
                                                    <td>
                                                        <div class="flex min-w-0 flex-col">
                                                            <span class="truncate text-[12.5px] font-medium t-fg">{model.name.clone()}</span>
                                                            <CopyableId value=model.id.clone() truncate_at=28 class="t-subtle"/>
                                                        </div>
                                                    </td>
                                                    <td class="t-muted">{provider_text}</td>
                                                    <td class="num t-muted">{context_text}</td>
                                                    <td>
                                                        <div class="flex flex-wrap gap-1">
                                                            {model.capabilities.tools.then(|| view! { <span class="pill">"tools"</span> })}
                                                            {model.capabilities.input.iter().map(|modality| view! {
                                                                <span class="pill">{format!("in:{}", modality)}</span>
                                                            }).collect_view()}
                                                        </div>
                                                    </td>
                                                    <td>{reasoning_cell}</td>
                                                    <td>{source_pill(&model.source)}</td>
                                                    <td class="text-right">
                                                        <button type="button" role="switch"
                                                            aria-checked=if enabled { "true" } else { "false" }
                                                            aria-busy=if pending { Some("true") } else { None }
                                                            aria-label=format!("{} {}", if enabled { "Disable" } else { "Enable" }, model.id)
                                                            disabled=pending
                                                            on:click=move |_| toggle_enabled.run((model_switch.clone(), !enabled))
                                                            class="relative inline-flex h-[1.2rem] w-[2.1rem] items-center rounded-full border align-middle transition-colors disabled:cursor-wait disabled:opacity-60"
                                                            style=format!("background: {}; border-color: {};",
                                                                if enabled { "var(--accent)" } else { "var(--panel-2)" },
                                                                if enabled { "var(--accent)" } else { "var(--border-strong)" })>
                                                            <span class="absolute h-[0.85rem] w-[0.85rem] rounded-full transition-all"
                                                                style=format!("left: {}; background: {};",
                                                                    if enabled { "calc(100% - 0.98rem)" } else { "0.13rem" },
                                                                    if enabled { "var(--accent-fg)" } else { "var(--fg-subtle)" })></span>
                                                        </button>
                                                    </td>
                                                    <td>
                                                        <div class="row-actions flex items-center justify-end gap-1">
                                                            <button type="button" aria-label="Edit model" title="Edit model" class="btn btn-ghost btn-icon btn-sm"
                                                                on:click=move |_| open_edit.run(model_edit.clone())>
                                                                <Icon name="Pencil" class="h-3.5 w-3.5"/>
                                                            </button>
                                                            <button type="button" aria-label="Delete model" title="Delete model" class="btn btn-ghost btn-icon btn-sm"
                                                                on:click=move |_| delete_target.set(Some(model_delete.clone()))>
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
                                    page=Signal::derive(move || safe_page())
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
                open=form_open
                on_close=close_form
                title=Signal::derive(move || if editing_id.get().is_some() { "Edit model".to_string() } else { "Add model manually".to_string() })
                description=Some(Signal::derive(move || "Manual rows are never removed by catalog sync. Capabilities and reasoning metadata are surfaced on GET /v1/models.".to_string()))
                size="lg"
                busy=Some(Signal::derive(move || saving.get()))
                footer=children_opt(move || view! {
                    <button type="button" class="btn btn-ghost" disabled=move || saving.get()
                        on:click=move |_| close_form.run(())>"Cancel"</button>
                    <button type="button" class="btn btn-primary" disabled=move || saving.get()
                        aria-busy=move || if saving.get() { Some("true") } else { None }
                        on:click=move |_| save.run(())>
                        {move || if saving.get() { Some(view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any()) } else { None }}
                        {move || if editing_id.get().is_some() { "Save changes" } else { "Add model" }}
                    </button>
                })>
                {move || {
                    let is_editing = editing_id.get_untracked().is_some();
                    let initial = form.get_untracked().unwrap_or_default();
                    let input_options = options_including_stored(&IO_MODALITIES, &initial.input);
                    let output_options = options_including_stored(&IO_MODALITIES, &initial.output);
                    let effort_options: Vec<String> = EFFORT_LEVELS.iter().map(|effort| effort.to_string()).collect();
                    let reasoning_supported = Memo::new(move |_| form.get().map(|draft| draft.reasoning_supported).unwrap_or(false));
                    view! {
                        <div class="space-y-4">
                            <div class="grid gap-3.5 sm:grid-cols-2">
                                <FormField label="Model id" html_for=Some("model-id") required=!is_editing
                                    error=Some(err_for("id"))
                                    hint=Some(Signal::derive(move || if editing_id.get().is_some() { "Model ids are immutable.".to_string() } else { "Exactly as clients send it in “model”.".to_string() }))>
                                    <input id="model-id" class="input input-mono" type="text" placeholder="opencode/flint-40b-free"
                                        disabled=move || editing_id.get().is_some()
                                        prop:value=move || form.get().map(|draft| draft.id).unwrap_or_default()
                                        aria-invalid=move || if errors.get().contains_key("id") { Some("true") } else { None }
                                        aria-describedby=move || if errors.get().contains_key("id") { "model-id-error" } else { "model-id-hint" }
                                        on:input=move |ev| {
                                            let value = event_target_value(&ev);
                                            form.update(|current| { if let Some(draft) = current { draft.id = value; } });
                                        }/>
                                </FormField>
                                <FormField label="Display name" html_for=Some("model-name")>
                                    <input id="model-name" class="input" type="text" placeholder="Flint 40B Free"
                                        prop:value=move || form.get().map(|draft| draft.name).unwrap_or_default()
                                        on:input=move |ev| {
                                            let value = event_target_value(&ev);
                                            form.update(|current| { if let Some(draft) = current { draft.name = value; } });
                                        }/>
                                </FormField>
                                <FormField label="Context length" html_for=Some("model-context")
                                    error=Some(err_for("contextLength"))
                                    hint=Some(s("Tokens, e.g. 262144"))>
                                    <input id="model-context" class="input num" type="text" inputmode="numeric"
                                        prop:value=move || form.get().map(|draft| draft.context_length).unwrap_or_default()
                                        aria-invalid=move || if errors.get().contains_key("contextLength") { Some("true") } else { None }
                                        aria-describedby=move || if errors.get().contains_key("contextLength") { "model-context-error" } else { "model-context-hint" }
                                        on:input=move |ev| {
                                            let value = event_target_value(&ev);
                                            form.update(|current| { if let Some(draft) = current { draft.context_length = value; } });
                                        }/>
                                </FormField>
                                <FormField label="Max output tokens" html_for=Some("model-output")
                                    error=Some(err_for("maxOutputTokens"))
                                    hint=Some(s("Tokens, e.g. 65536"))>
                                    <input id="model-output" class="input num" type="text" inputmode="numeric"
                                        prop:value=move || form.get().map(|draft| draft.max_output_tokens).unwrap_or_default()
                                        aria-invalid=move || if errors.get().contains_key("maxOutputTokens") { Some("true") } else { None }
                                        aria-describedby=move || if errors.get().contains_key("maxOutputTokens") { "model-output-error" } else { "model-output-hint" }
                                        on:input=move |ev| {
                                            let value = event_target_value(&ev);
                                            form.update(|current| { if let Some(draft) = current { draft.max_output_tokens = value; } });
                                        }/>
                                </FormField>
                            </div>

                            <div class="panel-flat p-3.5">
                                <p class="label !mb-2.5">"Capabilities"</p>
                                <div class="grid gap-3 sm:grid-cols-2">
                                    <Switch
                                        checked=Signal::derive(move || form.get().map(|draft| draft.tools).unwrap_or(false))
                                        on_change=Callback::new(move |next: bool| {
                                            form.update(|current| { if let Some(draft) = current { draft.tools = next; } });
                                        })
                                        label="Tool calling" description=Some("Function / tool calls allowed") id=Some("model-tools")/>
                                    <Switch
                                        checked=Signal::derive(move || form.get().map(|draft| draft.temperature).unwrap_or(false))
                                        on_change=Callback::new(move |next: bool| {
                                            form.update(|current| { if let Some(draft) = current { draft.temperature = next; } });
                                        })
                                        label="Temperature" description=Some("Sampling temperature supported") id=Some("model-temperature")/>
                                </div>
                                <div class="mt-3 grid gap-3 sm:grid-cols-2">
                                    <div>
                                        <p class="text-[11.5px] font-medium t-muted">"Input modalities"</p>
                                        <TogglePills
                                            options=input_options
                                            selected=Signal::derive(move || form.get().map(|draft| draft.input).unwrap_or_default())
                                            on_toggle=Callback::new(move |modality: String| {
                                                form.update(|current| {
                                                    if let Some(draft) = current {
                                                        draft.input = toggle_value(&draft.input, &modality);
                                                    }
                                                });
                                            })/>
                                    </div>
                                    <div>
                                        <p class="text-[11.5px] font-medium t-muted">"Output modalities"</p>
                                        <TogglePills
                                            options=output_options
                                            selected=Signal::derive(move || form.get().map(|draft| draft.output).unwrap_or_default())
                                            on_toggle=Callback::new(move |modality: String| {
                                                form.update(|current| {
                                                    if let Some(draft) = current {
                                                        draft.output = toggle_value(&draft.output, &modality);
                                                    }
                                                });
                                            })/>
                                    </div>
                                </div>
                            </div>

                            <div class="panel-flat p-3.5">
                                <Switch
                                    checked=Signal::derive(move || form.get().map(|draft| draft.reasoning_supported).unwrap_or(false))
                                    on_change=Callback::new(move |next: bool| {
                                        form.update(|current| {
                                            if let Some(draft) = current {
                                                draft.reasoning_supported = next;
                                                if !next {
                                                    draft.default_effort.clear();
                                                }
                                            }
                                        });
                                    })
                                    label="Reasoning model"
                                    description=Some("Expose reasoning metadata and accept effort hints")
                                    id=Some("model-reasoning")/>
                                {move || {
                                    if !reasoning_supported.get() {
                                        return None;
                                    }
                                    Some(view! {
                                        <div class="mt-3">
                                            <p class="text-[11.5px] font-medium t-muted">"Supported efforts"</p>
                                            <TogglePills
                                                options=effort_options.clone()
                                                selected=Signal::derive(move || form.get().map(|draft| draft.efforts).unwrap_or_default())
                                                on_toggle=Callback::new(move |effort: String| {
                                                    form.update(|current| {
                                                        if let Some(draft) = current {
                                                            let next = toggle_value(&draft.efforts, &effort);
                                                            let updated = with_efforts(draft.clone(), next);
                                                            *draft = updated;
                                                        }
                                                    });
                                                })/>
                                            {move || errors.get().get("efforts").map(|message| view! {
                                                <p class="field-error mt-1.5">{message.clone()}</p>
                                            })}
                                            <div class="mt-3">
                                                <FormField label="Default effort" html_for=Some("model-default-effort")
                                                    error=Some(err_for("defaultEffort"))
                                                    hint=Some(s("Optional — leaves the provider default when unset."))>
                                                    <select id="model-default-effort" class="select"
                                                        prop:value=move || form.get().map(|draft| draft.default_effort).unwrap_or_default()
                                                        aria-invalid=move || if errors.get().contains_key("defaultEffort") { Some("true") } else { None }
                                                        aria-describedby=move || if errors.get().contains_key("defaultEffort") { "model-default-effort-error" } else { "model-default-effort-hint" }
                                                        on:change=move |ev| {
                                                            let value = event_target_value(&ev);
                                                            form.update(|current| { if let Some(draft) = current { draft.default_effort = value; } });
                                                        }>
                                                        <option value="">"Provider default"</option>
                                                        {move || form.get().map(|draft| draft.efforts).unwrap_or_default().into_iter().map(|effort| view! {
                                                            <option value=effort.clone()>{title_case(&effort)}</option>
                                                        }).collect_view()}
                                                    </select>
                                                </FormField>
                                            </div>
                                        </div>
                                    })
                                }}
                            </div>

                            <Switch
                                checked=Signal::derive(move || form.get().map(|draft| draft.enabled).unwrap_or(true))
                                on_change=Callback::new(move |next: bool| {
                                    form.update(|current| { if let Some(draft) = current { draft.enabled = next; } });
                                })
                                label="Enabled"
                                description=Some("Only enabled models are routable and listed on /v1/models.")
                                id=Some("model-enabled")/>
                        </div>
                    }
                }}
            </Modal>

            <Modal
                open=sync_open
                on_close=Callback::new(move |_| sync_open.set(false))
                title=Signal::derive(move || "Sync model catalog".to_string())
                description=Some(Signal::derive(move || "Fetches GET {baseUrl}/models from the selected provider, upserts rows and removes stale synced models.".to_string()))
                size="sm"
                busy=Some(Signal::derive(move || syncing.get()))
                footer=children_opt(move || view! {
                    <button type="button" class="btn btn-ghost" disabled=move || syncing.get()
                        on:click=move |_| sync_open.set(false)>"Cancel"</button>
                    <button type="button" class="btn btn-primary"
                        disabled=move || syncing.get() || enabled_providers().is_empty() || providers_loading() || providers_error().is_some()
                        aria-busy=move || if syncing.get() { Some("true") } else { None }
                        on:click=move |_| sync.run(())>
                        {move || if syncing.get() {
                            view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any()
                        } else {
                            view! { <Icon name="Zap" class="h-4 w-4"/> }.into_any()
                        }}
                        "Sync now"
                    </button>
                })>
                {move || {
                    if providers_loading() {
                        view! { <p class="hint" role="status">"Loading providers…"</p> }.into_any()
                    } else if let Some(message) = providers_error() {
                        view! {
                            <ErrorNote message=Signal::from(message)
                                on_retry=Some(Callback::new(move |_| provider_resource.refresh()))/ >
                        }.into_any()
                    } else {
                        let enabled = enabled_providers();
                        let disabled = enabled.is_empty();
                        view! {
                            <FormField label="Provider" html_for=Some("sync-provider")
                                hint=Some(Signal::derive(move || sync_hint()))>
                                <select id="sync-provider" class="select" disabled=disabled
                                    aria-describedby="sync-provider-hint"
                                    prop:value=move || sync_provider.get()
                                    on:change=move |ev| sync_provider.set(event_target_value(&ev))>
                                    <option value="">"All enabled providers"</option>
                                    {enabled.clone().into_iter().map(|provider| view! {
                                        <option value=provider.id.clone()>{format!("{} ({})", provider.name, provider.id)}</option>
                                    }).collect_view()}
                                </select>
                            </FormField>
                        }.into_any()
                    }
                }}
            </Modal>

            <ConfirmDialog
                open=Signal::derive(move || delete_target.get().is_some())
                title=Signal::derive(move || "Delete this model?".to_string())
                message=Signal::derive(move || delete_target.get().map(|model| format!("{} will be removed from the catalog and immediately stop routing.", model.id)).unwrap_or_default())
                confirm_label="Delete model"
                loading=Some(Signal::derive(move || bulk_busy.get()))
                on_cancel=Callback::new(move |_| delete_target.set(None))
                on_confirm=Callback::new(move |_| remove_one.run(()))/>

            <ConfirmDialog
                open=Signal::derive(move || bulk_pending.get().as_deref() == Some("delete"))
                title=Signal::derive(move || format!("Delete {} models?", selected.get().len()))
                message=Signal::derive(move || "Selected models will be removed from the catalog. Synced models will come back on the next sync unless they disappear upstream.".to_string())
                confirm_label="Delete models"
                tone="danger"
                loading=Some(Signal::derive(move || bulk_busy.get()))
                on_cancel=Callback::new(move |_| bulk_pending.set(None))
                on_confirm=Callback::new(move |_| run_bulk.run("delete"))/>

            <ConfirmDialog
                open=Signal::derive(move || matches!(bulk_pending.get().as_deref(), Some("enable") | Some("disable")))
                title=Signal::derive(move || {
                    let label = if bulk_pending.get().as_deref() == Some("enable") { "Enable" } else { "Disable" };
                    format!("{} {} models?", label, selected.get().len())
                })
                message=Signal::derive(move || "Selected models will change enabled state right away.".to_string())
                confirm_label="Apply"
                tone="default"
                loading=Some(Signal::derive(move || bulk_busy.get()))
                on_cancel=Callback::new(move |_| bulk_pending.set(None))
                on_confirm=Callback::new(move |_| {
                    let action = match bulk_pending.get_untracked().as_deref() {
                        Some("enable") => "enable",
                        Some("disable") => "disable",
                        _ => return,
                    };
                    run_bulk.run(action);
                })/>
        </div>
    }
}
