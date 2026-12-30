//! Logs page: URL-owned filters, saved views, live tail, sortable table, detail drawer,
//! export downloads and the prune/clear retention dialog.

use crate::api::{self, download_text, extract_error_message};
use crate::components::{
    children_opt, CopyButton, CopyableId, Drawer, EmptyState, ErrorNote, Icon, InfoRow, Modal,
    PageHeader, Pagination, RelativeTime, SectionCard, SegmentedControl, SkeletonTable,
};
use crate::format::{
    format_date_time, format_duration, format_number, format_tokens, now_ms, surface_label,
};
use crate::layout::{navigate_to, SetupBanner};
use crate::logic::{
    aria_sort_for, epoch_ms_to_local_input, local_input_to_epoch_ms, log_filters_to_query,
    matching_saved_view, max_log_page, normalize_log_page_size, parse_epoch_ms, parse_saved_views,
    read_saved_views, rename_saved_view, serialize_saved_views, sort_logs, toggle_sort,
    validate_absolute_range, write_saved_views, LogFilters, LogSort, SavedView, LOG_RANGE_MS,
    MAX_LOG_SEARCH_LENGTH, MAX_SAVED_VIEWS,
};
use crate::pages::{
    http_status_pill, parse_json, pill_class, s, some_s, surface_badge, FormField, KeysResponse,
    ProvidersResponse,
};
use crate::readiness::use_realtime_ctx;
use crate::realtime::RealtimeMode;
use crate::state::{
    debounced, document_hidden, load_resource, now, on_cleanup_local, set_document_title,
    use_interval, visible_signal, Resource,
};
use crate::toast::use_toast;
use crate::types::*;
use leptos::prelude::*;
use leptos_router::hooks::use_location;
use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;
use wasm_bindgen_futures::{spawn_local, JsFuture};

const TAIL_POLL_MS: u32 = 5_000;
const TAIL_SSE_REFRESH_MS: f64 = 1_000.0;

fn base_query(filters: &LogFilters) -> Vec<(String, String)> {
    let mut query = log_filters_to_query(filters, now());
    if filters.range != "any" && filters.range != "custom" {
        query.retain(|(key, _)| key != "since");
    }
    query
}

/// Resolves a relative range at request time so "15m" keeps sliding with the clock.
fn with_since(query: Vec<(String, String)>, range: &str) -> Vec<(String, String)> {
    if range == "any" || range == "custom" {
        return query;
    }
    let Some((_, ms)) = LOG_RANGE_MS.iter().find(|(key, _)| *key == range) else {
        return query;
    };
    let mut query = query;
    query.retain(|(key, _)| key != "since");
    query.push(("since".into(), (now_ms() - ms).to_string()));
    query
}

fn active_filter_list(
    filters: &LogFilters,
    providers: &[Provider],
    keys: &[ApiKey],
    debounced_search: &str,
) -> Vec<(String, String)> {
    let mut active: Vec<(String, String)> = Vec::new();
    if filters.surface != "all" {
        active.push((
            "surface".into(),
            format!("surface={}", surface_label(Some(&filters.surface))),
        ));
    }
    if filters.ok != "all" {
        active.push(("ok".into(), format!("outcome={}", filters.ok)));
    }
    if filters.stream != "all" {
        active.push(("stream".into(), format!("transport={}", filters.stream)));
    }
    if filters.range != "any" {
        let from_ms = parse_epoch_ms(&filters.from);
        let to_ms = parse_epoch_ms(&filters.to);
        let label = if filters.range == "custom" {
            match (from_ms, to_ms) {
                (Some(from), Some(to)) => format!(
                    "range={} – {}",
                    format_date_time(Some(from)),
                    format_date_time(Some(to))
                ),
                _ => format!("range={}", filters.range),
            }
        } else {
            format!("range={}", filters.range)
        };
        active.push(("range".into(), label));
    }
    if !filters.model.trim().is_empty() {
        active.push(("model".into(), format!("model={}", filters.model.trim())));
    }
    if !filters.provider_id.is_empty() {
        let label = providers
            .iter()
            .find(|p| p.id == filters.provider_id)
            .map(|p| p.name.clone())
            .unwrap_or_else(|| filters.provider_id.clone());
        active.push(("provider".into(), format!("provider={label}")));
    }
    if !filters.key_id.is_empty() {
        let label = keys
            .iter()
            .find(|k| k.id == filters.key_id)
            .map(|k| k.name.clone())
            .unwrap_or_else(|| filters.key_id.clone());
        active.push(("key".into(), format!("key={label}")));
    }
    if !debounced_search.trim().is_empty() {
        active.push((
            "search".into(),
            format!("search={}", debounced_search.trim()),
        ));
    }
    active
}

fn clear_timer(timer: RwSignal<Option<i32>>) {
    if let Some(handle) = timer.get_untracked() {
        if let Some(window) = web_sys::window() {
            window.clear_timeout_with_handle(handle);
        }
    }
    timer.set(None);
}

#[component]
fn LiveTailSwitch(
    #[prop(into)] checked: Signal<bool>,
    on_change: Callback<bool>,
    description: Signal<String>,
) -> impl IntoView {
    let label_id = "log-live-tail-label";
    let desc_id = "log-live-tail-description";
    view! {
        <button id="log-live-tail" type="button" role="switch" aria-checked=move || checked.get()
            aria-labelledby=label_id aria-describedby=desc_id on:click=move |_| on_change.run(!checked.get_untracked())
            class="flex w-full items-start justify-between gap-4 text-left">
            <span class="min-w-0">
                <span id=label_id class="block text-[13px] font-medium t-fg">"Live tail"</span>
                <span id=desc_id class="hint mt-0.5 block">{move || description.get()}</span>
            </span>
            <span aria-hidden="true" class="relative mt-0.5 h-[1.35rem] w-[2.35rem] flex-none rounded-full border transition-colors"
                style=move || format!("background: {}; border-color: {};", if checked.get() { "var(--accent)" } else { "var(--panel-2)" }, if checked.get() { "var(--accent)" } else { "var(--border-strong)" })>
                <span class="absolute top-1/2 h-[0.95rem] w-[0.95rem] -translate-y-1/2 rounded-full transition-all"
                    style=move || format!("left: {}; background: {}; box-shadow: 0 1px 2px rgba(0,0,0,.3);", if checked.get() { "calc(100% - 1.05rem)" } else { "0.15rem" }, if checked.get() { "var(--accent-fg)" } else { "var(--fg-subtle)" })></span>
            </span>
        </button>
    }
}

#[component]
fn SortHeader(
    label: &'static str,
    sort_key: &'static str,
    sort: RwSignal<LogSort>,
    #[prop(optional)] class_name: &'static str,
) -> impl IntoView {
    let key_click = sort_key.to_string();
    let key_view = sort_key.to_string();
    let title = format!("Sort by {}", label.to_lowercase());
    view! {
        <button type="button" class=format!("inline-flex items-center gap-1 {class_name}") title=title
            on:click=move |_| { let key = key_click.clone(); sort.update(|s| *s = toggle_sort(s, &key)); }>
            {label}
            {move || {
                let current = sort.get();
                if current.key == key_view {
                    if current.dir == "asc" {
                        view! { <Icon name="ArrowUp" class="h-3 w-3"/> }.into_any()
                    } else {
                        view! { <Icon name="ArrowDown" class="h-3 w-3"/> }.into_any()
                    }
                } else {
                    view! { <Icon name="ArrowUpDown" class="h-3 w-3 opacity-40"/> }.into_any()
                }
            }}
        </button>
    }
}

#[component]
fn AttemptTimeline(attempts: Vec<Attempt>) -> impl IntoView {
    if attempts.is_empty() {
        return view! { <p class="hint">"No per-attempt rows recorded for this request."</p> }
            .into_any();
    }
    view! {
        <ol class="relative space-y-3 pl-5">
            <span class="absolute left-[0.3rem] top-1 bottom-1 w-px" style="background: var(--border-strong)" aria-hidden="true"></span>
            {attempts.into_iter().map(|attempt| {
                let dot_style = format!("border-color: {}; background: var(--bg);", if attempt.ok { "var(--ok)" } else { "var(--err)" });
                let provider = attempt.provider_name.clone().unwrap_or_else(|| attempt.provider_id.clone());
                let error_text = attempt.error_message.as_ref().map(|message| {
                    let prefix = attempt.error_code.as_ref().map(|code| format!("{code}: ")).unwrap_or_default();
                    format!("{prefix}{message}")
                });
                view! {
                    <li class="relative">
                        <span class="absolute -left-5 top-1.5 h-2.5 w-2.5 rounded-full border-2" style=dot_style aria-hidden="true"></span>
                        <div class="flex flex-wrap items-center gap-2">
                            <span class=pill_class("neutral")><span class="num">{format!("attempt {}", attempt.attempt)}</span></span>
                            {http_status_pill(attempt.status.unwrap_or(0), Some(attempt.ok))}
                            <span class="text-[12px] t-fg">{provider}</span>
                            <span class="text-[11px] t-subtle num">{format_duration(attempt.latency_ms)}</span>
                            <span class="text-[11px] t-subtle num">{format_date_time(Some(attempt.ts))}</span>
                        </div>
                        {error_text.map(|text| view! { <p class="mt-1 text-[11.5px]" style="color: var(--err)">{text}</p> })}
                    </li>
                }
            }).collect_view()}
        </ol>
    }.into_any()
}

#[component]
fn RequestDetail(
    log: RequestLog,
    attempts: Vec<Attempt>,
    permalink: String,
    on_permalink_open: Callback<()>,
) -> impl IntoView {
    let iso = js_sys::Date::new(&JsValue::from_f64(log.ts))
        .to_iso_string()
        .as_string()
        .unwrap_or_default();
    let permalink_click = permalink.clone();
    let error_box = log.error_message.clone().map(|message| {
        let code = log.error_code.clone().unwrap_or_else(|| "error".into());
        view! {
            <div class="flex items-start gap-2.5 rounded-xl border px-3.5 py-3" style="border-color: var(--err-border); background: var(--err-bg)">
                <span class="mt-0.5 flex-none" style="color: var(--err)"><Icon name="CircleAlert" class="h-4 w-4"/></span>
                <div class="min-w-0">
                    <p class="text-[12.5px] font-medium" style="color: var(--err)">{code}</p>
                    <p class="mt-0.5 break-words text-[12px] t-muted">{message}</p>
                </div>
            </div>
        }
    });
    let user_agent = log.user_agent.clone().map(|agent| {
        let short: String = agent.chars().take(42).collect();
        let display = if agent.chars().count() > 42 {
            format!("{short}…")
        } else {
            short
        };
        view! { <span title=agent>{display}</span> }.into_any()
    });
    let provider = log
        .provider_name
        .clone()
        .or_else(|| log.provider_id.clone())
        .unwrap_or_else(|| "—".into());
    let model = log.model.clone().unwrap_or_else(|| "—".into());
    let key_name = log.key_name.clone().unwrap_or_else(|| "—".into());
    let client_ip = log.client_ip.clone().unwrap_or_else(|| "—".into());
    let log_id = log.id.clone();
    view! {
        <div class="space-y-5">
            <div class="flex flex-wrap items-center gap-2">
                {http_status_pill(log.status, Some(log.ok))}
                {surface_badge(&log.surface)}
                {if log.stream { view! { <span class=pill_class("neutral")>"streamed"</span> }.into_any() } else { view! { <span class=pill_class("neutral")>"buffered"</span> }.into_any() }}
                <span class=pill_class("neutral")><span class="num">{format!("{} attempts", format_number(Some(log.attempts as f64)))}</span></span>
            </div>
            {error_box}
            <section>
                <h3 class="mb-1 text-[11px] font-semibold uppercase tracking-[0.12em] t-subtle">"Request"</h3>
                <div class="panel-flat divide-y px-3.5 py-1" style="border-color: var(--border)">
                    <InfoRow label="Request id">
                        <span class="inline-flex items-center gap-1.5">
                            <CopyableId value=log_id.clone() truncate_at=22/>
                            <a href=permalink class="btn btn-ghost btn-sm" title="Filter logs by this request id"
                                aria-label=format!("Filter logs by request id {}", log_id.clone())
                                on:click=move |ev| { ev.prevent_default(); ev.stop_propagation(); navigate_to(&permalink_click, false); on_permalink_open.run(()); }>
                                <Icon name="ChevronRight" class="h-3.5 w-3.5"/>
                            </a>
                        </span>
                    </InfoRow>
                    <InfoRow label="Model" mono=true>{model}</InfoRow>
                    <InfoRow label="Provider">{provider}</InfoRow>
                    <InfoRow label="API key">{key_name}</InfoRow>
                    <InfoRow label="Timestamp">
                        <span class="inline-flex items-center gap-1.5">
                            <span class="num">{format_date_time(Some(log.ts))}</span>
                            <CopyButton value=iso label="Copy timestamp"/>
                        </span>
                    </InfoRow>
                    <InfoRow label="Client IP" mono=true>{client_ip}</InfoRow>
                    <InfoRow label="User agent">{user_agent.unwrap_or_else(|| view! { <span>"—"</span> }.into_any())}</InfoRow>
                </div>
            </section>
            <section>
                <h3 class="mb-1 text-[11px] font-semibold uppercase tracking-[0.12em] t-subtle">"Performance"</h3>
                <div class="panel-flat divide-y px-3.5 py-1" style="border-color: var(--border)">
                    <InfoRow label="Total latency">{format_duration(log.latency_ms)}</InfoRow>
                    <InfoRow label="Time to first byte">{format_duration(log.ttfb_ms)}</InfoRow>
                    <InfoRow label="Input tokens">{format_number(Some(log.input_tokens as f64))}</InfoRow>
                    <InfoRow label="Output tokens">{format_number(Some(log.output_tokens as f64))}</InfoRow>
                    <InfoRow label="Total tokens">{format_number(Some(log.total_tokens as f64))}</InfoRow>
                    <InfoRow label="Reasoning tokens">{format_number(Some(log.reasoning_tokens as f64))}</InfoRow>
                    <InfoRow label="Cached tokens">{format_number(Some(log.cached_tokens as f64))}</InfoRow>
                </div>
            </section>
            <section>
                <h3 class="mb-2 text-[11px] font-semibold uppercase tracking-[0.12em] t-subtle">"Attempts timeline"</h3>
                <AttemptTimeline attempts=attempts/>
            </section>
        </div>
    }
}

#[component]
pub fn LogsPage() -> impl IntoView {
    let toast = use_toast();
    let realtime = use_realtime_ctx();
    let location = use_location();
    let search_param = location.search;
    let visible = visible_signal();
    let filters_now = move || LogFilters::from_query_string(&search_param.get());
    let filters_untracked = move || LogFilters::from_query_string(&search_param.get_untracked());
    let debounced_search = debounced(Signal::derive(move || filters_now().search), 280);
    let effective_filters = Signal::derive(move || {
        let mut f = filters_now();
        f.search = debounced_search.get();
        f
    });
    let custom_range_error = Signal::derive(move || {
        let f = filters_now();
        if f.range == "custom" {
            validate_absolute_range(&f.from, &f.to).err()
        } else {
            None
        }
    });
    let custom_range_invalid = Signal::derive(move || custom_range_error.get().is_some());
    let update_filters = move |mut next: LogFilters, reset_page: bool, replace: bool| {
        next = next.normalized();
        if reset_page {
            next.page = 1;
        }
        navigate_to(&next.href(), replace);
    };

    let resource = Resource::<LogListResponse>::new();
    let list_key = Signal::derive(move || {
        let f = effective_filters.get();
        format!(
            "{:?}|{}|{}",
            base_query(&f),
            f.range,
            custom_range_invalid.get()
        )
    });
    load_resource(
        resource,
        move || list_key.get(),
        || true,
        move |signal| {
            let f = effective_filters.get_untracked();
            let invalid = custom_range_invalid.get_untracked();
            async move {
                if invalid {
                    return Ok(LogListResponse {
                        logs: Vec::new(),
                        total: 0,
                        limit: f.page_size,
                        offset: 0,
                    });
                }
                let query = with_since(base_query(&f), &f.range);
                api::logs_list(&query, signal).await
            }
        },
    );

    let providers_res = Resource::<ProvidersResponse>::new();
    load_resource(
        providers_res,
        || "providers".to_string(),
        || true,
        |signal| async move {
            api::providers_list(signal)
                .await
                .and_then(parse_json::<ProvidersResponse>)
        },
    );
    let keys_res = Resource::<KeysResponse>::new();
    load_resource(
        keys_res,
        || "keys".to_string(),
        || true,
        |signal| async move {
            api::keys_list(signal)
                .await
                .and_then(parse_json::<KeysResponse>)
        },
    );
    let provider_options = Signal::derive(move || {
        providers_res
            .data
            .get()
            .map(|r| r.providers)
            .unwrap_or_default()
    });
    let key_options =
        Signal::derive(move || keys_res.data.get().map(|r| r.keys).unwrap_or_default());

    let detail_id = RwSignal::new(None::<String>);
    let detail = Resource::<LogDetailResponse>::new();
    load_resource(
        detail,
        move || detail_id.get().unwrap_or_default(),
        move || detail_id.get().is_some(),
        move |signal| {
            let id = detail_id.get_untracked().unwrap_or_default();
            async move { api::log_get(&id, signal).await }
        },
    );

    let logs = Signal::derive(move || {
        if resource.stale(&list_key.get()) {
            Vec::new()
        } else {
            resource.data.get().map(|d| d.logs).unwrap_or_default()
        }
    });
    let total = Signal::derive(move || {
        if resource.stale(&list_key.get()) {
            0
        } else {
            resource.data.get().map(|d| d.total).unwrap_or(0)
        }
    });
    let settled_total = Signal::derive(move || resource.data.get().map(|d| d.total).unwrap_or(0));
    let page_count = Signal::derive(move || {
        let size = filters_now().page_size.max(1);
        let count = (((settled_total.get() as f64) / size as f64).ceil() as u32).max(1);
        count.min(max_log_page(size))
    });
    let safe_page = Signal::derive(move || filters_now().page.min(page_count.get()).max(1));
    let sort = RwSignal::new(LogSort::default());
    let sorted_logs = Signal::derive(move || sort_logs(&logs.get(), &sort.get()));
    let filters_open = RwSignal::new(false);
    let clear_open = RwSignal::new(false);
    let prune_days = RwSignal::new("30".to_string());
    let confirm_phrase = RwSignal::new(String::new());
    let pending_action = RwSignal::new(None::<String>);
    let exporting = RwSignal::new(None::<String>);
    let pending_new = RwSignal::new(0u32);
    let views = RwSignal::new(read_saved_views());
    let view_name = RwSignal::new(String::new());
    let selected_view = Signal::derive(move || matching_saved_view(&views.get(), &filters_now()));
    let active_filters = Signal::derive(move || {
        let f = filters_now();
        let providers = providers_res
            .data
            .get()
            .map(|r| r.providers)
            .unwrap_or_default();
        let keys = keys_res.data.get().map(|r| r.keys).unwrap_or_default();
        active_filter_list(&f, &providers, &keys, &debounced_search.get())
    });
    let prune_valid = Signal::derive(move || {
        let raw = prune_days.get();
        let trimmed = raw.trim();
        if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        trimmed
            .parse::<u32>()
            .map(|n| (1..=3650).contains(&n))
            .unwrap_or(false)
    });
    let prune_error = Signal::derive(move || {
        if prune_valid.get() {
            String::new()
        } else {
            "Enter a whole number of days between 1 and 3650.".to_string()
        }
    });
    let confirm_phrase_valid =
        Signal::derive(move || confirm_phrase.get().trim().eq_ignore_ascii_case("clear"));
    let dialog_busy = Signal::derive(move || pending_action.get().is_some());

    // Never strand the operator on a page that no longer has rows (only a settled payload can prove it).
    Effect::new(move |_| {
        let _settled = settled_total.get();
        let _loading = resource.loading.get();
        let _stale = resource.stale(&list_key.get());
        if resource.data.get().is_none()
            || resource.loading.get()
            || resource.stale(&list_key.get())
        {
            return;
        }
        let count = page_count.get();
        let page = filters_now().page;
        if page > count {
            let mut next = filters_untracked();
            next.page = count;
            update_filters(next, false, true);
        }
    });

    // Live tail bookkeeping (SSE arrivals coalesced to one refresh per second).
    let tail_seen_key = RwSignal::new(String::new());
    let tail_seen_ts = RwSignal::new(0.0f64);
    let tail_last_refresh = RwSignal::new(0.0f64);
    let tail_timer = RwSignal::new(None::<i32>);
    let tail_was_hidden = RwSignal::new(false);
    let flush_new_rows = move || {
        clear_timer(tail_timer);
        tail_last_refresh.set(now_ms());
        pending_new.set(0);
        resource.refresh();
    };
    use_interval(
        move || {
            if filters_now().live_tail
                && filters_now().page == 1
                && realtime.mode.get() == RealtimeMode::Poll
            {
                Some(TAIL_POLL_MS)
            } else {
                None
            }
        },
        move || {
            resource.refresh();
        },
    );

    Effect::new(move |_| {
        let live = filters_now().live_tail;
        let mode = realtime.mode.get();
        let feed = realtime.feed.get();
        if !live || mode != RealtimeMode::Sse {
            tail_seen_key.set(String::new());
            tail_seen_ts.set(0.0);
            clear_timer(tail_timer);
            pending_new.set(0);
            return;
        }
        let Some(newest) = feed.first().cloned() else {
            return;
        };
        let seen_key = tail_seen_key.get_untracked();
        let seen_ts = tail_seen_ts.get_untracked();
        if newest.id == seen_key {
            return;
        }
        if seen_key.is_empty() {
            tail_seen_key.set(newest.id.clone());
            tail_seen_ts.set(newest.ts);
            return;
        }
        let added = feed.iter().filter(|row| row.ts > seen_ts).count().max(1) as u32;
        tail_seen_key.set(newest.id.clone());
        tail_seen_ts.set(newest.ts);
        pending_new.update(|count| *count += added);
        if tail_timer.get_untracked().is_some() {
            return;
        }
        let wait = (TAIL_SSE_REFRESH_MS - (now_ms() - tail_last_refresh.get_untracked())).max(0.0);
        let Some(window) = web_sys::window() else {
            return;
        };
        let cb = Closure::once_into_js(move || {
            tail_timer.set(None);
            tail_last_refresh.set(now_ms());
            if filters_untracked().page == 1 && !document_hidden() {
                pending_new.set(0);
                resource.refresh();
            }
        });
        if let Ok(func) = cb.dyn_into::<js_sys::Function>() {
            if let Ok(handle) =
                window.set_timeout_with_callback_and_timeout_and_arguments_0(&func, wait as i32)
            {
                tail_timer.set(Some(handle));
            }
        }
    });
    Effect::new(move |_| {
        let live = filters_now().live_tail;
        let is_visible = visible.get();
        let page = filters_now().page;
        if !live {
            tail_was_hidden.set(false);
            return;
        }
        if !is_visible {
            tail_was_hidden.set(true);
            return;
        }
        if !tail_was_hidden.get_untracked() {
            return;
        }
        tail_was_hidden.set(false);
        if page == 1 {
            flush_new_rows();
        }
    });
    on_cleanup_local(move || {
        clear_timer(tail_timer);
    });
    Effect::new(move |_| {
        let live = filters_now().live_tail;
        let is_visible = visible.get();
        let pending = pending_new.get();
        if live && !is_visible && pending > 0 {
            set_document_title(&format!("({pending} new) Logs · OpenCode Router"));
        } else {
            set_document_title("Logs · OpenCode Router");
        }
    });

    let reset_filters = move || {
        let f = filters_untracked();
        let next = LogFilters {
            page_size: f.page_size,
            time_mode: f.time_mode,
            ..Default::default()
        };
        update_filters(next, true, true);
    };
    let clear_range = move || {
        let mut next = filters_untracked();
        next.range = "any".into();
        next.from.clear();
        next.to.clear();
        update_filters(next, true, true);
    };
    let set_range = move |value: String| {
        let mut next = filters_untracked();
        next.range = value.clone();
        if value != "custom" {
            next.from.clear();
            next.to.clear();
        }
        update_filters(next, true, true);
    };
    let set_range_control = Callback::new(move |value: String| set_range(value));
    let close_clear = move || {
        clear_open.set(false);
        confirm_phrase.set(String::new());
    };
    let prune_valid_for_dialog = prune_valid;
    let prune = move || {
        if !prune_valid_for_dialog.get_untracked() {
            toast.error(
                "Invalid retention",
                Some("Enter a whole number of days between 1 and 3650."),
            );
            return;
        }
        let days = prune_days
            .get_untracked()
            .trim()
            .parse::<u32>()
            .unwrap_or(0);
        pending_action.set(Some("prune".into()));
        spawn_local(async move {
            match api::logs_prune(days).await {
                Ok(result) => {
                    let removed = result
                        .get("removed")
                        .and_then(|v| v.as_f64())
                        .unwrap_or(0.0);
                    toast.success(
                        "Logs pruned",
                        Some(&format!("{} rows removed.", format_number(Some(removed)))),
                    );
                    close_clear();
                    resource.refresh();
                }
                Err(err) => toast.error("Prune failed", Some(&extract_error_message(&err))),
            }
            pending_action.set(None);
        });
    };
    let clear_logs = move || {
        pending_action.set(Some("clear".into()));
        spawn_local(async move {
            match api::logs_clear().await {
                Ok(result) => {
                    let removed = result
                        .get("removed")
                        .and_then(|v| v.as_f64())
                        .unwrap_or(0.0);
                    toast.success(
                        "Logs cleared",
                        Some(&format!("{} rows removed.", format_number(Some(removed)))),
                    );
                    close_clear();
                    resource.refresh();
                }
                Err(err) => toast.error("Could not clear logs", Some(&extract_error_message(&err))),
            }
            pending_action.set(None);
        });
    };
    let run_export = move |format: &'static str| {
        if let Some(error) = custom_range_error.get_untracked() {
            toast.error("Invalid time range", Some(&error));
            return;
        }
        exporting.set(Some(format.to_string()));
        let f = effective_filters.get_untracked();
        let query = with_since(base_query(&f), &f.range);
        spawn_local(async move {
            match api::logs_export(format, &query).await {
                Ok((truncated, filename)) => {
                    if truncated {
                        toast.warning("Export truncated", Some("The export is capped at 500 rows — narrow the filters to capture the rest."));
                    } else {
                        toast.success("Export ready", Some(&filename));
                    }
                }
                Err(err) => toast.error("Export failed", Some(&extract_error_message(&err))),
            }
            exporting.set(None);
        });
    };

    let save_view = move || {
        let name = view_name.get_untracked().trim().to_string();
        if name.is_empty() {
            toast.error(
                "Name the view",
                Some("Enter a name before saving the current filters."),
            );
            return;
        }
        let entry = SavedView {
            name: name.clone(),
            query: filters_untracked().to_query_string(),
            sort: Some(sort.get_untracked()),
        };
        let mut next: Vec<SavedView> = views
            .get_untracked()
            .into_iter()
            .filter(|view| view.name != name)
            .collect();
        next.push(entry);
        while next.len() > MAX_SAVED_VIEWS {
            next.remove(0);
        }
        write_saved_views(&next);
        views.set(next);
        view_name.set(String::new());
        toast.success("View saved", Some(&name));
    };
    let apply_view = move |name: String| {
        if name.is_empty() {
            return;
        }
        let Some(view) = views
            .get_untracked()
            .into_iter()
            .find(|view| view.name == name)
        else {
            return;
        };
        let href = if view.query.is_empty() {
            "/dashboard/logs".to_string()
        } else {
            format!("/dashboard/logs?{}", view.query)
        };
        navigate_to(&href, false);
        if let Some(next_sort) = view.sort {
            sort.set(next_sort);
        }
    };
    let delete_view = move || {
        let name = selected_view.get_untracked();
        if name.is_empty() {
            return;
        }
        let next: Vec<SavedView> = views
            .get_untracked()
            .into_iter()
            .filter(|view| view.name != name)
            .collect();
        write_saved_views(&next);
        views.set(next);
        toast.success("View deleted", Some(&name));
    };
    let export_views = move || {
        let current = views.get_untracked();
        let count = current.len();
        download_text(
            &serialize_saved_views(&current),
            "opencode-router-log-views.json",
        );
        toast.success("Saved views exported", Some(&format!("{count} view(s)")));
    };
    let rename_view = move || {
        let selected = selected_view.get_untracked();
        if selected.is_empty() {
            return;
        }
        let Some(window) = web_sys::window() else {
            return;
        };
        let next_name = window
            .prompt_with_message_and_default("Rename saved view", &selected)
            .ok()
            .flatten()
            .unwrap_or_default()
            .trim()
            .to_string();
        if next_name.is_empty() || next_name == selected {
            return;
        }
        let next = rename_saved_view(&views.get_untracked(), &selected, &next_name);
        write_saved_views(&next);
        views.set(next);
    };
    let select_view_control = Callback::new(move |name: String| apply_view(name));
    let toggle_filters = move |_| filters_open.update(|open| *open = !*open);
    let change_page = Callback::new(move |value: u32| {
        let mut next = filters_untracked();
        next.page = value.max(1).min(page_count.get_untracked());
        next = next.normalized();
        navigate_to(&next.href(), true);
    });
    let change_page_size = Callback::new(move |value: u32| {
        let mut next = filters_untracked();
        next.page_size = normalize_log_page_size(Some(value));
        next.page = 1;
        next = next.normalized();
        navigate_to(&next.href(), true);
    });
    let clear_filter = move |id: String| {
        let mut next = filters_untracked();
        match id.as_str() {
            "surface" => next.surface = "all".into(),
            "ok" => next.ok = "all".into(),
            "stream" => next.stream = "all".into(),
            "range" => {
                next.range = "any".into();
                next.from.clear();
                next.to.clear();
            }
            "model" => next.model.clear(),
            "provider" => next.provider_id.clear(),
            "key" => next.key_id.clear(),
            "search" => next.search.clear(),
            _ => {}
        }
        update_filters(next, true, true);
    };

    let export_json_click = Callback::new(move |_: ()| run_export("json"));
    let export_csv_click = Callback::new(move |_: ()| run_export("csv"));
    let flush_click = Callback::new(move |_: ()| flush_new_rows());
    let import_views_click = Callback::new(move |_: ()| {
        if let Some(document) = web_sys::window().and_then(|w| w.document()) {
            if let Some(input) = document
                .get_element_by_id("log-views-file")
                .and_then(|el| el.dyn_into::<web_sys::HtmlInputElement>().ok())
            {
                input.click();
            }
        }
    });

    view! {
        <div>
            <PageHeader eyebrow="Observability" title="Logs"
                description="Every client request with provider attempts, tokens, latency and error codes. Live tail follows the SSE stream when available and falls back to polled refreshes."
                actions=children_opt(move || view! {
                    <button type="button" class=move || if filters_now().live_tail { "btn btn-primary" } else { "btn btn-secondary" }
                        on:click=move |_| { let mut next = filters_untracked(); next.live_tail = !next.live_tail; update_filters(next, false, true); }>
                        <Icon name="History" class="h-4 w-4"/>
                        {move || if filters_now().live_tail { "Live tail on" } else { "Live tail" }}
                    </button>
                    <button type="button" class="btn btn-ghost btn-icon" aria-label="Refresh logs" title="Refresh logs"
                        on:click=move |_| resource.refresh()>
                        <span class=move || if resource.refreshing.get() { "flex spin" } else { "flex" }><Icon name="RefreshCw" class="h-4 w-4"/></span>
                    </button>
                })/>
            <SetupBanner/>

            <SectionCard title="Filters" icon=Some("Filter")
                action=children_opt(move || view! {
                    <div class="flex items-center gap-2">
                        {move || {
                            let active = active_filters.get();
                            if active.is_empty() { return None; }
                            Some(view! {
                                <button type="button" class="btn btn-ghost btn-sm" on:click=move |_| reset_filters()>
                                    <Icon name="X" class="h-3.5 w-3.5"/>
                                    {format!("Clear ({})", active.len())}
                                </button>
                            })
                        }}
                        <button type="button" class="btn btn-ghost btn-sm lg:hidden" aria-expanded=move || filters_open.get()
                            aria-controls="log-filters-panel" on:click=toggle_filters>
                            {move || if filters_open.get() { "Hide" } else { "Show" }}
                        </button>
                    </div>
                })
                body_id=Some("log-filters-panel") body_class="p-4">
                <div class=move || if filters_open.get() { "block" } else { "hidden lg:block" }>
                    <div class="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
                        <FormField label="Search" html_for=Some("log-search")
                            hint=some_s(format!("Model, provider, key or error message · up to {MAX_LOG_SEARCH_LENGTH} characters"))>
                            <div class="relative">
                                <span class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2" style="color: var(--fg-subtle)"><Icon name="Search" class="h-3.5 w-3.5"/></span>
                                <input id="log-search" class="input !pl-8" type="text" placeholder="flint-40b" maxlength="200"
                                    prop:value=move || filters_now().search aria-describedby="log-search-hint"
                                    on:input=move |ev| { let value = event_target_value(&ev); let mut next = filters_now(); next.search = value; update_filters(next, true, true); }/>
                            </div>
                        </FormField>
                        <FormField label="Surface" html_for=Some("log-surface")>
                            <select id="log-surface" class="select" prop:value=move || filters_now().surface
                                on:change=move |ev| { let value = event_target_value(&ev); let mut next = filters_now(); next.surface = value; update_filters(next, true, true); }>
                                <option value="all">"All surfaces"</option>
                                {SURFACES.iter().map(|value| view! { <option value=*value>{surface_label(Some(value))}</option> }).collect_view()}
                            </select>
                        </FormField>
                        <FormField label="Outcome" html_for=Some("log-ok")>
                            <select id="log-ok" class="select" prop:value=move || filters_now().ok
                                on:change=move |ev| { let value = event_target_value(&ev); let mut next = filters_now(); next.ok = value; update_filters(next, true, true); }>
                                <option value="all">"Any outcome"</option>
                                <option value="ok">"Success only"</option>
                                <option value="error">"Errors only"</option>
                            </select>
                        </FormField>
                        <FormField label="Transport" html_for=Some("log-stream")>
                            <select id="log-stream" class="select" prop:value=move || filters_now().stream
                                on:change=move |ev| { let value = event_target_value(&ev); let mut next = filters_now(); next.stream = value; update_filters(next, true, true); }>
                                <option value="all">"Stream + buffered"</option>
                                <option value="stream">"Streaming"</option>
                                <option value="buffered">"Non-streaming"</option>
                            </select>
                        </FormField>
                        <FormField label="Model contains" html_for=Some("log-model")>
                            <input id="log-model" class="input input-mono" type="text" placeholder="opencode/"
                                prop:value=move || filters_now().model
                                on:input=move |ev| { let value = event_target_value(&ev); let mut next = filters_now(); next.model = value; update_filters(next, true, true); }/>
                        </FormField>
                        <FormField label="Provider" html_for=Some("log-provider")>
                            <select id="log-provider" class="select" prop:value=move || filters_now().provider_id
                                disabled=move || providers_res.loading.get() && providers_res.data.get().is_none()
                                on:change=move |ev| { let value = event_target_value(&ev); let mut next = filters_now(); next.provider_id = value; update_filters(next, true, true); }>
                                <option value="">"All providers"</option>
                                {move || provider_options.get().into_iter().map(|provider| view! {
                                    <option value=provider.id.clone()>{format!("{} ({})", provider.name, provider.id)}</option>
                                }).collect_view()}
                            </select>
                        </FormField>
                        <FormField label="API key" html_for=Some("log-key")>
                            <select id="log-key" class="select" prop:value=move || filters_now().key_id
                                disabled=move || keys_res.loading.get() && keys_res.data.get().is_none()
                                on:change=move |ev| { let value = event_target_value(&ev); let mut next = filters_now(); next.key_id = value; update_filters(next, true, true); }>
                                <option value="">"All keys"</option>
                                {move || key_options.get().into_iter().map(|key| {
                                    let label = format!("{}{}", key.name, if key.revoked_at.is_some() { " (revoked)" } else { "" });
                                    view! { <option value=key.id.clone()>{label}</option> }
                                }).collect_view()}
                            </select>
                        </FormField>
                        <FormField label="Time range">
                            <SegmentedControl
                                options=vec![("any".into(),"Any".into()),("15m".into(),"15m".into()),("1h".into(),"1h".into()),("24h".into(),"24h".into()),("7d".into(),"7d".into()),("custom".into(),"Custom".into())]
                                value=Signal::derive(move || filters_now().range) on_change=set_range_control aria_label="Time range"/>
                        </FormField>
                        <div class=move || if filters_now().range == "custom" { "grid gap-3 sm:grid-cols-2 md:col-span-2 xl:col-span-4" } else { "hidden" }>
                            <FormField label="From" html_for=Some("log-from")>
                                <input id="log-from" type="datetime-local" step="1" class="input"
                                    prop:value=move || parse_epoch_ms(&filters_now().from).map(epoch_ms_to_local_input).unwrap_or_default()
                                    aria-invalid=move || if custom_range_error.get().is_some() { Some("true") } else { None }
                                    aria-describedby=move || if custom_range_error.get().is_some() { Some("log-range-error") } else { None }
                                    on:input=move |ev| { let value = event_target_value(&ev); let ms = if value.is_empty() { None } else { local_input_to_epoch_ms(&value) }; let mut next = filters_now(); next.range = "custom".into(); next.from = ms.map(|m| m.to_string()).unwrap_or_default(); update_filters(next, true, true); }/>
                            </FormField>
                            <FormField label="To" html_for=Some("log-to")>
                                <input id="log-to" type="datetime-local" step="1" class="input"
                                    prop:value=move || parse_epoch_ms(&filters_now().to).map(epoch_ms_to_local_input).unwrap_or_default()
                                    aria-invalid=move || if custom_range_error.get().is_some() { Some("true") } else { None }
                                    aria-describedby=move || if custom_range_error.get().is_some() { Some("log-range-error") } else { None }
                                    on:input=move |ev| { let value = event_target_value(&ev); let ms = if value.is_empty() { None } else { local_input_to_epoch_ms(&value) }; let mut next = filters_now(); next.range = "custom".into(); next.to = ms.map(|m| m.to_string()).unwrap_or_default(); update_filters(next, true, true); }/>
                            </FormField>
                            {move || custom_range_error.get().map(|message| view! { <p id="log-range-error" class="field-error md:col-span-2" role="alert">{message}</p> })}
                        </div>
                        <div class="flex items-end gap-2 pb-1">
                            <LiveTailSwitch checked=Signal::derive(move || filters_now().live_tail)
                                on_change=Callback::new(move |next: bool| { let mut f = filters_now(); f.live_tail = next; update_filters(f, false, true); })
                                description=Signal::derive(move || if realtime.mode.get() == RealtimeMode::Poll { format!("Refresh every {}s while polling /admin/api/stats", TAIL_POLL_MS / 1000) } else { "Refresh as requests arrive (coalesced to 1/s)".to_string() })/>
                        </div>
                    </div>

                    <div class="mt-3.5 flex flex-wrap items-end gap-2.5 pt-3.5" style="border-top: 1px solid var(--border)">
                        <FormField label="Saved views" html_for=Some("log-saved-view") class_name="min-w-[12rem]">
                            <select id="log-saved-view" class="select" prop:value=move || selected_view.get() disabled=move || views.get().is_empty()
                                on:change=move |ev| select_view_control.run(event_target_value(&ev))>
                                <option value="">{move || if views.get().is_empty() { "No saved views yet" } else { "Apply a saved view…" }}</option>
                                {move || views.get().into_iter().map(|view| view! { <option value=view.name.clone()>{view.name.clone()}</option> }).collect_view()}
                            </select>
                        </FormField>
                        <FormField label="Save current filters" html_for=Some("log-view-name") class_name="min-w-[14rem]">
                            <div class="flex items-center gap-2">
                                <input id="log-view-name" class="input" type="text" maxlength="60" placeholder="Failed payments"
                                    prop:value=move || view_name.get() on:input=move |ev| view_name.set(event_target_value(&ev))/>
                                <button type="button" class="btn btn-secondary" disabled=move || view_name.get().trim().is_empty() on:click=move |_| save_view()>
                                    <Icon name="BookmarkPlus" class="h-3.5 w-3.5"/>"Save"
                                </button>
                            </div>
                        </FormField>
                        <button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label="Delete saved view" title="Delete saved view"
                            disabled=move || selected_view.get().is_empty() on:click=move |_| delete_view()>
                            <Icon name="Trash2" class="h-3.5 w-3.5"/>
                        </button>
                        <button type="button" class="btn btn-ghost btn-sm" on:click=move |_| export_views()>"Export views"</button>
                        <button type="button" class="btn btn-ghost btn-sm" on:click=move |_| import_views_click.run(())>"Import views"</button>
                        <input id="log-views-file" class="hidden" type="file" accept="application/json,.json"
                            on:change=move |ev| {
                                let input: web_sys::HtmlInputElement = event_target(&ev);
                                let file = input.files().and_then(|list| list.item(0));
                                input.set_value("");
                                let Some(file) = file else { return; };
                                spawn_local(async move {
                                    let text = JsFuture::from(file.text()).await.ok().and_then(|v| v.as_string()).unwrap_or_default();
                                    match parse_saved_views(&text) {
                                        Some(parsed) => {
                                            let count = parsed.len();
                                            write_saved_views(&parsed);
                                            views.set(parsed);
                                            toast.success("Saved views imported", Some(&format!("{count} view(s)")));
                                        }
                                        None => toast.error("Import failed", Some("The file is not a saved-views JSON document.")),
                                    }
                                });
                            }/>
                        <button type="button" class="btn btn-ghost btn-sm" disabled=move || selected_view.get().is_empty() on:click=move |_| rename_view()>"Rename view"</button>
                        <FormField label="Time column">
                            <SegmentedControl options=vec![("relative".into(),"Relative".into()),("absolute".into(),"Absolute".into())]
                                value=Signal::derive(move || filters_now().time_mode)
                                on_change=Callback::new(move |value: String| { let mut next = filters_now(); next.time_mode = value; update_filters(next, false, true); })
                                aria_label="Timestamp display"/>
                        </FormField>
                        {move || {
                            let active = active_filters.get();
                            if active.is_empty() { return None; }
                            Some(view! {
                                <div class="flex w-full flex-wrap items-center gap-1.5">
                                    {active.into_iter().map(|(id, label)| {
                                        let clear_id = id.clone();
                                        let aria = format!("Remove filter {label}");
                                        view! {
                                            <button type="button" class="pill pill-accent num cursor-pointer"
                                                aria-label=aria.clone() title=aria on:click=move |_| clear_filter(clear_id.clone())>
                                                {label.clone()}<Icon name="X" class="h-3 w-3"/>
                                            </button>
                                        }
                                    }).collect_view()}
                                    <button type="button" class="btn btn-ghost btn-sm" on:click=move |_| reset_filters()>"Clear all filters"</button>
                                </div>
                            })
                        }}
                        <p class="hint w-full">"Every filter lives in the URL — copy the address bar to share this exact query. Saved views stay in this browser (max 10, no server round-trip)."</p>
                    </div>
                </div>
            </SectionCard>

            {move || resource.error.get().map(|message| view! {
                <ErrorNote class="mt-4" message=s(message) on_retry=Some(Callback::new(move |_| resource.refresh()))/>
            })}

            <SectionCard class_name="mt-4" title="Requests"
                description=Some(Signal::derive(move || format!("{} rows match the current filter", format_number(Some(total.get() as f64)))))
                icon=Some("ScrollText") body_class="p-0"
                action=children_opt(move || view! {
                    <div class="flex items-center gap-1.5">
                        {move || {
                            let pending = pending_new.get();
                            if pending == 0 { return None; }
                            Some(view! {
                                <button type="button" class="btn btn-secondary btn-sm" on:click=move |_| flush_click.run(())>
                                    <Icon name="History" class="h-3.5 w-3.5"/>{format!("{} new", format_number(Some(pending as f64)))}
                                </button>
                            })
                        }}
                        {move || if resource.refreshing.get() { Some(view! {
                            <span class=pill_class("neutral")><span class="spin flex"><Icon name="RefreshCw" class="h-3 w-3"/></span>"Refreshing…"</span>
                        }) } else { None }}
                        <button type="button" class="btn btn-ghost btn-sm" disabled=move || exporting.get().is_some() || custom_range_invalid.get()
                            aria-busy=move || if exporting.get().as_deref() == Some("json") { Some("true") } else { None }
                            on:click=move |_| export_json_click.run(())>
                            {move || if exporting.get().as_deref() == Some("json") { view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any() } else { view! { <Icon name="Download" class="h-3.5 w-3.5"/> }.into_any() }}
                            "JSON"
                        </button>
                        <button type="button" class="btn btn-ghost btn-sm" disabled=move || exporting.get().is_some() || custom_range_invalid.get()
                            aria-busy=move || if exporting.get().as_deref() == Some("csv") { Some("true") } else { None }
                            on:click=move |_| export_csv_click.run(())>
                            {move || if exporting.get().as_deref() == Some("csv") { view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any() } else { view! { <Icon name="Download" class="h-3.5 w-3.5"/> }.into_any() }}
                            "CSV"
                        </button>
                        <button type="button" class="btn btn-danger btn-sm" on:click=move |_| { confirm_phrase.set(String::new()); clear_open.set(true); }>
                            <Icon name="Trash2" class="h-3.5 w-3.5"/>"Clear"
                        </button>
                    </div>
                })>
                {move || {
                    if resource.loading.get() || resource.stale(&list_key.get()) {
                        return view! { <SkeletonTable rows=8 cols=7/> }.into_any();
                    }
                    let rows = sorted_logs.get();
                    if rows.is_empty() {
                        let active = active_filters.get();
                        let range_error = custom_range_error.get();
                        let title = if range_error.is_some() { "Fix the custom time range".to_string() } else if !active.is_empty() { "No requests match these filters".to_string() } else { "No requests logged yet".to_string() };
                        let description = if let Some(error) = range_error.clone() { error } else if !active.is_empty() { "Widen the filters or clear them to see the full request history.".to_string() } else { "Traffic to /v1/chat/completions, /v1/responses, /v1/messages and /v1/embeddings is recorded here.".to_string() };
                        let has_range_error = range_error.is_some();
                        let has_active = !active.is_empty();
                        let action = if has_range_error {
                            children_opt(move || view! { <button type="button" class="btn btn-secondary" on:click=move |_| clear_range()>"Clear time range"</button> })
                        } else if has_active {
                            children_opt(move || view! { <button type="button" class="btn btn-secondary" on:click=move |_| reset_filters()>"Clear filters"</button> })
                        } else { None };
                        return view! {
                            <EmptyState icon=Some("ScrollText") title=s(title) description=Some(s(description)) action=action/>
                        }.into_any();
                    }
                    let time_mode = filters_now().time_mode;
                    let aria_ts = aria_sort_for(&sort.get(), "ts");
                    let aria_status = aria_sort_for(&sort.get(), "status");
                    let aria_latency = aria_sort_for(&sort.get(), "latencyMs");
                    let aria_tokens = aria_sort_for(&sort.get(), "totalTokens");
                    let refresh_busy = resource.refreshing.get();
                    let current_filters = filters_untracked();
                    view! {
                        <>
                            <div class="table-wrap" aria-busy=if refresh_busy { Some("true") } else { None }>
                                <table class="table">
                                    <thead>
                                        <tr>
                                            <th aria-sort=aria_ts><SortHeader label="Time" sort_key="ts" sort=sort/></th>
                                            <th aria-sort=aria_status><SortHeader label="Status" sort_key="status" sort=sort/></th>
                                            <th>"Model"</th>
                                            <th>"Surface"</th>
                                            <th>"Provider"</th>
                                            <th>"Key"</th>
                                            <th class="text-right" aria-sort=aria_latency><SortHeader label="Latency" sort_key="latencyMs" sort=sort class_name="justify-end"/></th>
                                            <th class="text-right" aria-sort=aria_tokens><SortHeader label="Tokens" sort_key="totalTokens" sort=sort class_name="justify-end"/></th>
                                            <th class="text-right">"Attempts"</th>
                                            <th aria-label="Open"></th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {rows.into_iter().map(|log| {
                                            let row_id_click = log.id.clone();
                                            let row_id_button = log.id.clone();
                                            let open_label = format!("Open details for request {}", log.id);
                                            let open_label_attr = open_label.clone();
                                            let model_href = if let Some(model) = log.model.clone() {
                                                let mut f = current_filters.clone(); f.model = model; f.page = 1; f.live_tail = false; Some(f.href())
                                            } else { None };
                                            let provider_href = log.provider_id.clone().map(|id| {
                                                let mut f = current_filters.clone(); f.provider_id = id; f.page = 1; f.live_tail = false; f.href()
                                            });
                                            let key_href = log.key_id.clone().map(|id| {
                                                let mut f = current_filters.clone(); f.key_id = id; f.page = 1; f.live_tail = false; f.href()
                                            });
                                            let model_label = log.model.clone();
                                            let provider_title = format!("Filter logs by {}", log.provider_name.clone().unwrap_or_else(|| log.provider_id.clone().unwrap_or_default()));
                                            let key_title = format!("Filter logs by {}", log.key_name.clone().unwrap_or_else(|| log.key_id.clone().unwrap_or_default()));
                                            let provider_text = log.provider_name.clone().or_else(|| log.provider_id.clone());
                                            let key_text = log.key_name.clone();
                                            let time_title = format_date_time(Some(log.ts));
                                            let latency = format_duration(log.latency_ms);
                                            let tokens = format_tokens(Some(log.total_tokens as f64));
                                            let attempts = format_number(Some(log.attempts as f64));
                                            let status = log.status; let ok = log.ok; let surface = log.surface.clone(); let stream = log.stream;
                                            let error_code = log.error_code.clone();
                                            let ts = log.ts;
                                            view! {
                                                <tr role="row" class="cursor-pointer" aria-label=open_label_attr
                                                    on:click=move |_| detail_id.set(Some(row_id_click.clone()))>
                                                    <td class="whitespace-nowrap t-muted num" title=time_title>
                                                        {if time_mode == "absolute" { format_date_time(Some(ts)).into_any() } else { view! { <RelativeTime ts=Some(ts)/> }.into_any() }}
                                                    </td>
                                                    <td>{http_status_pill(status, Some(ok))}</td>
                                                    <td>
                                                        <div class="flex min-w-0 flex-col">
                                                            {match (model_label.clone(), model_href) {
                                                                (Some(model), Some(href)) => {
                                                                    let href_click = href.clone();
                                                                    let model_title = format!("Filter logs by {model}");
                                                                    view! { <a href=href class="mono truncate t-fg" title=model_title
                                                                        on:click=move |ev| { ev.prevent_default(); ev.stop_propagation(); navigate_to(&href_click, false); }>{model}</a> }.into_any()
                                                                }
                                                                _ => view! { <span class="mono truncate t-fg">"—"</span> }.into_any(),
                                                            }}
                                                            {error_code.map(|code| view! { <span class="text-[10.5px]" style="color: var(--err)">{code}</span> })}
                                                        </div>
                                                    </td>
                                                    <td>{surface_badge(&surface)}</td>
                                                    <td class="t-muted">
                                                        {match (provider_text, provider_href) {
                                                            (Some(name), Some(href)) => {
                                                                let href_click = href.clone();
                                                                view! { <a href=href class="truncate hover:t-fg" title=provider_title
                                                                    on:click=move |ev| { ev.prevent_default(); ev.stop_propagation(); navigate_to(&href_click, false); }>{name}</a> }.into_any()
                                                            }
                                                            (Some(name), None) => view! { <span class="truncate">{name}</span> }.into_any(),
                                                            _ => view! { <span class="truncate">"—"</span> }.into_any(),
                                                        }}
                                                        {stream.then(|| view! { <span class="pill ml-1.5">"stream"</span> })}
                                                    </td>
                                                    <td class="t-muted">
                                                        {match (key_text, key_href) {
                                                            (Some(name), Some(href)) => {
                                                                let href_click = href.clone();
                                                                view! { <a href=href class="truncate hover:t-fg" title=key_title
                                                                    on:click=move |ev| { ev.prevent_default(); ev.stop_propagation(); navigate_to(&href_click, false); }>{name}</a> }.into_any()
                                                            }
                                                            (Some(name), None) => view! { <span class="truncate">{name}</span> }.into_any(),
                                                            _ => view! { <span class="truncate">"—"</span> }.into_any(),
                                                        }}
                                                    </td>
                                                    <td class="text-right num t-fg">{latency}</td>
                                                    <td class="text-right num t-muted">{tokens}</td>
                                                    <td class="text-right num t-muted">{attempts}</td>
                                                    <td class="text-right">
                                                        <button type="button" class="row-actions btn btn-ghost btn-sm" aria-label=open_label
                                                            on:click=move |ev| { ev.stop_propagation(); detail_id.set(Some(row_id_button.clone())); }>
                                                            "details"<Icon name="ChevronRight" class="h-3.5 w-3.5"/>
                                                        </button>
                                                    </td>
                                                </tr>
                                            }
                                        }).collect_view()}
                                    </tbody>
                                </table>
                            </div>
                            <div class="px-4 py-3" style="border-top: 1px solid var(--border)">
                                <Pagination page=safe_page page_size=Signal::derive(move || filters_now().page_size.max(1)) total=total
                                    page_count=Some(page_count) on_page_change=change_page on_page_size_change=Some(change_page_size)/>
                            </div>
                        </>
                    }.into_any()
                }}
            </SectionCard>

            <Drawer open=Signal::derive(move || detail_id.get().is_some()) on_close=Callback::new(move |_| detail_id.set(None))
                title=s("Request detail")
                subtitle=children_opt(move || detail_id.get().map(|id| view! { <CopyableId value=id truncate_at=26/> }))
                footer=children_opt(move || view! {
                    <button type="button" class="btn btn-ghost" on:click=move |_| detail_id.set(None)>"Close"</button>
                })>
                {move || {
                    let Some(id) = detail_id.get() else {
                        return view! { <p class="hint">"Select a request row to inspect it."</p> }.into_any();
                    };
                    if let Some(data) = detail.data.get().filter(|data| data.log.id == id) {
                        let mut f = filters_now();
                        f.search = data.log.id.clone(); f.page = 1; f.live_tail = false;
                        let permalink = f.href();
                        return view! {
                            <RequestDetail log=data.log attempts=data.attempts permalink=permalink on_permalink_open=Callback::new(move |_| detail_id.set(None))/>
                        }.into_any();
                    }
                    if let Some(message) = detail.error.get() {
                        return view! {
                            <ErrorNote message=s(message) on_retry=Some(Callback::new(move |_| detail.refresh()))/>
                        }.into_any();
                    }
                    view! { <SkeletonTable rows=5 cols=2/> }.into_any()
                }}
            </Drawer>

            <Modal open=Signal::derive(move || clear_open.get()) on_close=Callback::new(move |_| close_clear())
                title=s("Log retention")
                description=Some(s("Prune old rows by default. Deleting the whole table cannot be undone."))
                size="sm" busy=Some(dialog_busy)
                footer=children_opt(move || view! {
                    <button type="button" class="btn btn-ghost" disabled=move || dialog_busy.get() on:click=move |_| close_clear()>"Cancel"</button>
                    <button type="button" class="btn btn-primary" disabled=move || !prune_valid.get() || dialog_busy.get()
                        aria-busy=move || if pending_action.get().as_deref() == Some("prune") { Some("true") } else { None }
                        on:click=move |_| prune()>
                        {move || if pending_action.get().as_deref() == Some("prune") { Some(view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }) } else { None }}
                        "Prune older"
                    </button>
                    <button type="button" class="btn btn-danger" disabled=move || !confirm_phrase_valid.get() || dialog_busy.get()
                        aria-busy=move || if pending_action.get().as_deref() == Some("clear") { Some("true") } else { None }
                        on:click=move |_| clear_logs()>
                        {move || if pending_action.get().as_deref() == Some("clear") { Some(view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }) } else { None }}
                        "Clear all logs"
                    </button>
                })>
                <div class="space-y-4">
                    <div class="panel-flat p-3.5">
                        <p class="text-[12.5px] font-medium t-fg">"Prune older entries"</p>
                        <p class="hint mt-1">"Keeps the newest rows and removes everything older than the retention window."</p>
                        <FormField label="Prune entries older than (days)" html_for=Some("prune-days") error=Some(prune_error) class_name="mt-2.5">
                            <input id="prune-days" class="input num !w-24" type="text" inputmode="numeric"
                                prop:value=move || prune_days.get()
                                aria-invalid=move || if prune_valid.get() { None } else { Some("true") } aria-describedby="prune-days-error"
                                on:input=move |ev| prune_days.set(event_target_value(&ev))/>
                        </FormField>
                    </div>
                    <div class="panel-flat p-3.5" style="border-color: var(--err-border)">
                        <p class="text-[12.5px] font-medium" style="color: var(--err)">"Delete every row in "<code class="mono">"request_logs"</code></p>
                        <p class="hint mt-1">"This is irreversible and also removes the per-attempt history. Type "<code class="mono">"clear"</code>" to enable the danger action."</p>
                        <input class="input mt-2.5" type="text" autocomplete="off" aria-label="Type clear to confirm deleting every log row" placeholder="clear"
                            prop:value=move || confirm_phrase.get() on:input=move |ev| confirm_phrase.set(event_target_value(&ev))/>
                    </div>
                </div>
            </Modal>
        </div>
    }
}
