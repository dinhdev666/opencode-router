//! Overview page: live KPIs, traffic chart, provider health and activity feeds.

use crate::api;
use crate::charts::{AreaChart, BarDatum, Bars, Donut, KpiCard, RankedBars};
use crate::components::{
    children_opt, EmptyState, ErrorNote, Icon, PageHeader, RelativeTime, SectionCard,
    SegmentedControl, SkeletonTable,
};
use crate::format::*;
use crate::layout::navigate_to;
use crate::layout::SetupBanner;
use crate::logic::LogFilters;
use crate::logic::{is_live_at, success_rate_of, success_rate_value};
use crate::pages::{
    dot, http_status_pill, pill_class, provider_status_pill, some_s, ActivityResponse, DynCard,
};
use crate::readiness::{use_readiness, use_realtime_ctx};
use crate::realtime::RealtimeMode;
use crate::state::{load_resource, now_signal, poll_resource, set_document_title, Resource};
use crate::types::*;
use leptos::prelude::*;
use leptos_router::hooks::use_location;

const WINDOW_BUCKETS: [(&str, f64); 5] = [
    ("1h", 60_000.0),
    ("6h", 300_000.0),
    ("24h", 600_000.0),
    ("7d", 3_600_000.0),
    ("30d", 21_600_000.0),
];
const WINDOW_PERIODS: [(&str, &str); 5] = [
    ("1h", "minute"),
    ("6h", "5 minutes"),
    ("24h", "10 minutes"),
    ("7d", "hour"),
    ("30d", "6 hours"),
];

fn bucket_ms(window: &str) -> f64 {
    WINDOW_BUCKETS
        .iter()
        .find(|(k, _)| *k == window)
        .map(|(_, ms)| *ms)
        .unwrap_or(600_000.0)
}
fn requests_series_title(window: &str) -> String {
    let period = WINDOW_PERIODS
        .iter()
        .find(|(k, _)| *k == window)
        .map(|(_, p)| *p)
        .unwrap_or("10 minutes");
    format!("Requests per {period}")
}
fn feed_buckets(feed: &[RequestLog], bucket: f64) -> Vec<StatsSeriesPoint> {
    use std::collections::BTreeMap;
    let mut buckets: BTreeMap<i64, (u64, u64, u64)> = BTreeMap::new();
    for log in feed {
        let key = (log.ts / bucket).floor() as i64 * bucket as i64;
        let entry = buckets.entry(key).or_default();
        entry.0 += 1;
        if !log.ok {
            entry.1 += 1;
        }
        entry.2 += log.total_tokens;
    }
    buckets
        .into_iter()
        .map(|(t, (requests, errors, tokens))| StatsSeriesPoint {
            t: t as f64,
            requests,
            errors,
            tokens,
        })
        .collect()
}
/// Mirrors web/src/lib/overview-series.ts: newest bucket takes the max of server/live counts.
fn merge_series(series: &[StatsSeriesPoint], feed: &[RequestLog]) -> Vec<StatsSeriesPoint> {
    if series.is_empty() {
        return feed_buckets(feed, 5_000.0);
    }
    let last_start = series[series.len() - 1].t;
    let recent: Vec<&RequestLog> = feed.iter().filter(|log| log.ts >= last_start).collect();
    if recent.is_empty() {
        return series.to_vec();
    }
    let live_requests = recent.len() as u64;
    let live_errors = recent.iter().filter(|log| !log.ok).count() as u64;
    series
        .iter()
        .map(|point| {
            if point.t == last_start {
                StatsSeriesPoint {
                    requests: point.requests.max(live_requests),
                    errors: point.errors.max(live_errors),
                    ..point.clone()
                }
            } else {
                point.clone()
            }
        })
        .collect()
}
fn success_rate_series(series: &[StatsSeriesPoint]) -> Vec<f64> {
    series
        .iter()
        .filter(|p| p.requests > 0)
        .map(|p| ((p.requests.saturating_sub(p.errors)) as f64 / p.requests as f64).clamp(0.0, 1.0))
        .collect()
}
fn format_success(value: f64) -> String {
    if value < 0.0 {
        "—".to_string()
    } else {
        format_percent(Some(value), 1)
    }
}

#[component]
fn ProviderHealthBadge(cooldown_until: Option<f64>, success_rate: f64) -> impl IntoView {
    let now = now_signal(1000);
    move || {
        if let Some(until) = cooldown_until {
            if until > now.get() {
                return view! { <span class="pill pill-warn num">{format!("cooldown {}", format_countdown(Some(until), now.get()))}</span> }.into_any();
            }
        }
        view! { <span class="text-[10.5px] t-subtle num">{format!("{} ok", format_percent(Some(success_rate), 1))}</span> }.into_any()
    }
}

#[component]
pub fn OverviewPage() -> impl IntoView {
    set_document_title("Overview · OpenCode Router");
    let readiness = use_readiness();
    let realtime = use_realtime_ctx();
    let location = use_location();
    let now = now_signal(5_000);
    let window_key = Signal::derive(move || {
        location
            .query
            .get()
            .get("window")
            .filter(|w| STATUS_WINDOWS.contains(&w.as_str()))
            .unwrap_or_else(|| "24h".into())
    });

    let stats = Resource::<StatsResponse>::new();
    load_resource(
        stats,
        move || window_key.get(),
        || true,
        move |signal| {
            let w = window_key.get_untracked();
            async move { api::stats(&w, signal).await }
        },
    );
    poll_resource(stats, || Some(5_000));

    let activity = Resource::<ActivityResponse>::new();
    load_resource(
        activity,
        || "activity".to_string(),
        || true,
        |signal| async move {
            api::activity(12, signal)
                .await
                .and_then(crate::pages::parse_json::<ActivityResponse>)
        },
    );
    poll_resource(activity, move || {
        if realtime.mode.get() == RealtimeMode::Sse {
            None
        } else {
            Some(15_000)
        }
    });

    let stats_data = move || {
        let key = window_key.get();
        if stats.stale(&key) {
            None
        } else {
            stats.data.get()
        }
    };
    let loading = move || {
        stats.stale(&window_key.get()) || (stats.loading.get() && stats.data.get().is_none())
    };
    let totals = move || stats_data().map(|s| s.totals).unwrap_or_default();
    let series = move || stats_data().map(|s| s.series).unwrap_or_default();
    let chart_points = Signal::derive(move || {
        merge_series(&series(), &realtime.feed.get())
            .into_iter()
            .map(|p| (p.t, p.requests as f64, Some(p.errors as f64)))
            .collect::<Vec<_>>()
    });
    let kpi_spark = Signal::derive(move || {
        series()
            .iter()
            .map(|p| p.requests as f64)
            .collect::<Vec<_>>()
    });
    let token_spark =
        Signal::derive(move || series().iter().map(|p| p.tokens as f64).collect::<Vec<_>>());
    let success_spark = Signal::derive(move || success_rate_series(&series()));
    let requests_last60s = move || {
        realtime
            .stats
            .get()
            .map(|s| s.requests_last60s)
            .or_else(|| stats_data().map(|s| s.requests_last60s))
    };
    let realtime_live = Signal::derive(move || {
        realtime.mode.get() == RealtimeMode::Sse
            && is_live_at(realtime.stats.get().map(|s| s.at), now.get())
    });
    let success_rate = Signal::derive(move || {
        let t = totals();
        success_rate_value(Some(&t), loading())
    });
    let success_hint = Signal::derive(move || {
        if success_rate.get().is_some() {
            format!("{} errors", format_number(Some(totals().errors as f64)))
        } else if stats.error.get().is_some() {
            "Stats unavailable".into()
        } else if loading() {
            "Loading stats…".into()
        } else {
            "No requests in this window".into()
        }
    });
    let success_tone = Signal::derive(move || match success_rate.get() {
        None => "neutral",
        Some(r) if r >= 0.98 => "ok",
        Some(r) if r >= 0.9 => "warn",
        _ => "err",
    });
    let success_value = Signal::derive(move || success_rate.get().unwrap_or(-1.0));
    let active_requests = Signal::derive(move || {
        realtime
            .stats
            .get()
            .map(|s| s.active_requests)
            .or_else(|| stats_data().map(|s| s.active_requests))
            .or_else(|| readiness.bootstrap().map(|b| b.active_requests))
            .unwrap_or(0) as f64
    });
    let active_tone = Signal::derive(move || {
        if active_requests.get() > 0.0 {
            "ok"
        } else {
            "neutral"
        }
    });
    let active_hint = Signal::derive(move || {
        format!(
            "{} requests in the last 60s",
            format_number(Some(requests_last60s().unwrap_or(0) as f64))
        )
    });
    let requests_hint = Signal::derive(move || {
        format!(
            "{} window · {} streamed",
            window_key.get(),
            format_number(Some(totals().streaming as f64))
        )
    });
    let tokens_hint = Signal::derive(move || {
        format!(
            "{} in · {} out",
            format_tokens(Some(totals().tokens_in as f64)),
            format_tokens(Some(totals().tokens_out as f64))
        )
    });
    let latency_hint = Signal::derive(move || {
        format!(
            "p95 {} · ttfb {}",
            format_duration(Some(totals().p95_latency_ms)),
            format_duration(Some(totals().avg_ttfb_ms))
        )
    });
    let window_reset = Some(Signal::derive(move || window_key.get()));

    let health_providers = move || stats_data().map(|s| s.health.providers).unwrap_or_default();
    let top_models = move || stats_data().map(|s| s.by_model).unwrap_or_default();
    let surface_slices = Signal::derive(move || {
        stats_data()
            .map(|s| s.by_surface)
            .unwrap_or_default()
            .into_iter()
            .map(|e| (surface_label(Some(&e.surface)), e.requests as f64))
            .collect::<Vec<_>>()
    });
    let status_bars = Signal::derive(move || {
        stats_data()
            .map(|s| s.by_status)
            .unwrap_or_default()
            .into_iter()
            .take(6)
            .map(|e| {
                let tone = if e.status >= 500 {
                    "err"
                } else if e.status >= 400 {
                    "warn"
                } else if (200..300).contains(&e.status) {
                    "ok"
                } else {
                    "accent"
                };
                BarDatum {
                    label: e.status.to_string(),
                    value: e.requests as f64,
                    hint: Some(format!("{} responses with HTTP {}", e.requests, e.status)),
                    tone,
                }
            })
            .collect::<Vec<_>>()
    });
    let provider_bars = Signal::derive(move || {
        stats_data()
            .map(|s| s.by_provider)
            .unwrap_or_default()
            .into_iter()
            .map(|e| BarDatum {
                label: if e.provider_name.is_empty() {
                    if e.provider_id.is_empty() {
                        "unknown".into()
                    } else {
                        e.provider_id.clone()
                    }
                } else {
                    e.provider_name.clone()
                },
                value: e.requests as f64,
                tone: if e.errors > 0 { "warn" } else { "accent" },
                hint: Some(format!(
                    "{} errors · avg {}",
                    format_number(Some(e.errors as f64)),
                    format_duration(Some(e.avg_latency_ms))
                )),
            })
            .collect::<Vec<_>>()
    });
    let key_bars = Signal::derive(move || {
        stats_data()
            .map(|s| s.by_key)
            .unwrap_or_default()
            .into_iter()
            .map(|e| BarDatum {
                label: if e.key_name.is_empty() {
                    if e.key_id.is_empty() {
                        "unknown".into()
                    } else {
                        e.key_id.clone()
                    }
                } else {
                    e.key_name.clone()
                },
                value: e.requests as f64,
                tone: "accent",
                hint: Some(format!("{} tokens", format_tokens(Some(e.tokens as f64)))),
            })
            .collect::<Vec<_>>()
    });

    let mode_label = move || {
        let m = realtime.mode.get();
        if m == RealtimeMode::Sse {
            "SSE stream"
        } else if m == RealtimeMode::Poll {
            "Polling"
        } else {
            "Connecting"
        }
    };
    let window_options: Vec<(String, String)> = STATUS_WINDOWS
        .iter()
        .map(|w| (w.to_string(), w.to_string()))
        .collect();

    view! {
        <div>
            <PageHeader eyebrow="Control plane" title="Overview"
                description="Live traffic, provider health and gateway readiness. Streams /admin/api/events and falls back to 5s polling of /admin/api/stats."
                actions=children_opt(move || view! {
                    <SegmentedControl
                        options=window_options.clone()
                        value=Signal::derive(move || window_key.get())
                        on_change=Callback::new(move |next: String| navigate_to(&format!("/dashboard/overview?window={next}"), true))
                        aria_label="Stats window"/>
                    <button type="button" class="btn btn-ghost btn-icon" aria-label="Refresh stats" title="Refresh stats"
                        on:click=move |_| { stats.refresh(); activity.refresh(); }>
                        <span class=move || if stats.refreshing.get() { "flex spin" } else { "flex" }><Icon name="RefreshCw" class="h-4 w-4"/></span>
                    </button>
                })/>
            <SetupBanner/>
            {move || stats.error.get().map(|msg| view! {
                <ErrorNote class="mb-4" message=Signal::from(msg) on_retry=Some(Callback::new(move |_| stats.refresh()))/ >
            })}
            <div class="mb-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                <KpiCard label="Requests" value=Signal::derive(move || totals().requests as f64) format=format_number_f
                    hint=requests_hint icon=Some("Activity") tone=Signal::from("neutral") spark=Some(kpi_spark)
                    index=0 live=Signal::from(false) reset_key=window_reset/>
                <KpiCard label="Success rate" value=success_value format=format_success
                    hint=success_hint icon=Some("Zap") tone=success_tone spark=Some(success_spark)
                    index=1 live=Signal::from(false) reset_key=window_reset/>
                <KpiCard label="Tokens" value=Signal::derive(move || totals().tokens_total as f64) format=format_compact_f
                    hint=tokens_hint icon=Some("Hash") tone=Signal::from("neutral") spark=Some(token_spark)
                    index=2 live=Signal::from(false) reset_key=window_reset/>
                <KpiCard label="Avg latency" value=Signal::derive(move || totals().avg_latency_ms) format=format_duration_f
                    hint=latency_hint icon=Some("Timer") tone=Signal::from("neutral")
                    index=3 live=Signal::from(false) reset_key=window_reset/>
                <KpiCard label="Active now" value=active_requests format=format_number_f
                    hint=active_hint icon=Some("Gauge") tone=active_tone
                    index=4 live=realtime_live/>
            </div>

            <div class="mb-4 grid gap-3 xl:grid-cols-3">
                <DynCard class_name="xl:col-span-2" title=Signal::derive(move || requests_series_title(&window_key.get()))
                    description=some_s("Server buckets merged with live SSE observations") icon=Some("Gauge")
                    action=children_opt(move || view! {
                        <div class="flex items-center gap-2">
                            {move || {
                                let m = realtime.mode.get();
                                let tone = if m == RealtimeMode::Sse { "ok" } else { "warn" };
                                view! { <span class=pill_class(tone)>{dot(tone)}{mode_label()}</span> }
                            }}
                            <span class="pill num">{move || format!("{}/min", format_number(Some(requests_last60s().unwrap_or(0) as f64)))}</span>
                        </div>
                    })>
                    {move || if loading() { view! { <SkeletonTable rows=4 cols=4/> }.into_any() } else {
                        view! { <AreaChart points=chart_points bucket_ms=Some(bucket_ms(&window_key.get())) height=248
                            format=Some(format_compact_f) primary_label="Requests" secondary_label="Errors"/> }.into_any()
                    }}
                </DynCard>
                <SectionCard title="Provider health" description=some_s("Cooldowns, latency and failure counts") icon=Some("Server")
                    action=children_opt(move || view! { <a href="/dashboard/providers" class="btn btn-ghost btn-sm"
                        on:click=move |ev| { ev.prevent_default(); navigate_to("/dashboard/providers", false); }>"Manage"</a> })
                    body_class="p-2.5">
                    {move || {
                        let providers = health_providers();
                        if providers.is_empty() {
                            return view! {
                                <EmptyState icon=Some("Server") title="No providers configured"
                                    description=some_s("Add an upstream provider to start routing requests.")
                                    action=children_opt(move || view! { <a href="/dashboard/providers" class="btn btn-primary btn-sm"
                                        on:click=move |ev| { ev.prevent_default(); navigate_to("/dashboard/providers", false); }>"Add provider"</a> })/>
                            }.into_any();
                        }
                        view! {
                            <ul class="space-y-1">
                                {providers.into_iter().map(|provider| {
                                    let rate = success_rate_of(provider.success_count, provider.failure_count);
                                    view! {
                                        <li class="rounded-lg px-2 py-2 transition-colors hover:bg-[var(--accent-soft)]">
                                            <div class="flex items-center justify-between gap-2">
                                                <div class="min-w-0">
                                                    <p class="truncate text-[12.5px] font-medium t-fg">{provider.name.clone()}</p>
                                                    <p class="hint mt-0.5 truncate num">
                                                        {format!("{} · {} ok / {} fail", provider.last_latency_ms.filter(|v| *v != 0.0).map(|v| format_duration(Some(v))).unwrap_or_else(|| "no samples".into()), format_number(Some(provider.success_count as f64)), format_number(Some(provider.failure_count as f64)))}
                                                    </p>
                                                </div>
                                                <div class="flex flex-none flex-col items-end gap-1">
                                                    {provider_status_pill(&provider.status, provider.enabled)}
                                                    <ProviderHealthBadge cooldown_until=provider.cooldown_until success_rate=rate/>
                                                </div>
                                            </div>
                                        </li>
                                    }
                                }).collect_view()}
                            </ul>
                        }.into_any()
                    }}
                </SectionCard>
            </div>

            <div class="mb-4 grid gap-3 lg:grid-cols-3">
                <SectionCard title="Top models" description=Some(Signal::derive(move || format!("By request volume · {}", window_key.get()))) icon=Some("Cpu")>
                    {move || {
                        let models = top_models();
                        if models.is_empty() {
                            return view! { <EmptyState icon=Some("Cpu") title="No model traffic yet"
                                description=some_s("Requests will appear here once clients call /v1 with an enabled model.")/> }.into_any();
                        }
                        let max_requests = models.iter().map(|m| m.requests).max().unwrap_or(0).max(1) as f64;
                        view! {
                            <ul class="space-y-2.5">
                                {models.into_iter().take(7).map(|model| {
                                    let href = LogFilters { model: model.model.clone(), ..Default::default() }.href();
                                    let href_click = href.clone();
                                    let width = (model.requests as f64 / max_requests * 100.0).max(0.0);
                                    view! {
                                        <li>
                                            <a href=href class="block rounded-lg px-1.5 py-1 transition-colors hover:bg-[var(--accent-soft)]"
                                                title=format!("Filter logs by {}", model.model)
                                                on:click=move |ev| { ev.prevent_default(); navigate_to(&href_click, false); }>
                                                <div class="flex items-baseline justify-between gap-2">
                                                    <span class="mono min-w-0 truncate t-fg">{model.model.clone()}</span>
                                                    <span class="flex-none text-[11.5px] t-muted num">{format!("{} · {} tok", format_number(Some(model.requests as f64)), format_compact(Some(model.tokens as f64)))}</span>
                                                </div>
                                                <div class="mt-1.5 h-1.5 overflow-hidden rounded-full" style="background: var(--accent-soft)">
                                                    <div class="h-full rounded-full" style=format!("width: {width}%; background: var(--fg); opacity: 0.75")></div>
                                                </div>
                                            </a>
                                        </li>
                                    }
                                }).collect_view()}
                            </ul>
                        }.into_any()
                    }}
                </SectionCard>
                <SectionCard title="Surface split" description=some_s("Chat · Responses · Messages") icon=Some("Layers")>
                    <Donut slices=surface_slices center_label="Requests" size=156 thickness=15/>
                </SectionCard>
                <SectionCard title="Response codes" description=Some(Signal::derive(move || format!("HTTP status distribution · {}", window_key.get()))) icon=Some("Activity")>
                    {move || {
                        if status_bars.get().is_empty() {
                            view! { <EmptyState icon=Some("Activity") title="No responses logged"
                                description=some_s("Status codes appear as soon as traffic flows.")/> }.into_any()
                        } else {
                            view! { <Bars data=status_bars height=132/> }.into_any()
                        }
                    }}
                </SectionCard>
            </div>

            <div class="mb-4 grid gap-3 lg:grid-cols-2">
                <SectionCard title="Top providers" description=Some(Signal::derive(move || format!("Requests per provider · {}", window_key.get()))) icon=Some("Server")>
                    {move || if provider_bars.get().is_empty() {
                        view! { <EmptyState icon=Some("Server") title="No provider traffic yet"
                            description=some_s("Providers appear here once requests are routed through them.")/> }.into_any()
                    } else {
                        view! { <RankedBars data=provider_bars format=Some(format_number_f)/> }.into_any()
                    }}
                </SectionCard>
                <SectionCard title="Top keys" description=Some(Signal::derive(move || format!("Requests per API key · {}", window_key.get()))) icon=Some("KeyRound")>
                    {move || if key_bars.get().is_empty() {
                        view! { <EmptyState icon=Some("KeyRound") title="No key traffic yet"
                            description=some_s("Client keys appear here once they authenticate a request.")/> }.into_any()
                    } else {
                        view! { <RankedBars data=key_bars format=Some(format_number_f)/> }.into_any()
                    }}
                </SectionCard>
            </div>

            <div class="grid gap-3 lg:grid-cols-2">
                <SectionCard title="Live activity"
                    description=Some(Signal::derive(move || if realtime.mode.get() == RealtimeMode::Sse { "Streaming requests from /admin/api/events".to_string() } else { "Polled activity feed".to_string() }))
                    icon=Some("Activity")
                    action=children_opt(move || view! { <a href="/dashboard/logs" class="btn btn-ghost btn-sm"
                        on:click=move |ev| { ev.prevent_default(); navigate_to("/dashboard/logs", false); }>"All logs"</a> })
                    body_class="p-2.5">
                    {move || {
                        let feed = realtime.feed.get();
                        if !feed.is_empty() {
                            return view! {
                                <ul class="space-y-0.5">
                                    {feed.into_iter().take(7).map(|log| view! {
                                        <li class="flex items-center gap-2 rounded-lg px-2 py-1.5 text-[12px] hover:bg-[var(--accent-soft)]">
                                            {http_status_pill(log.status, Some(log.ok))}
                                            <span class="mono min-w-0 flex-1 truncate t-fg">{log.model.clone().unwrap_or_else(|| "unknown model".into())}</span>
                                            <span class="hidden text-[11px] t-subtle sm:inline">{surface_label(Some(&log.surface))}</span>
                                            <span class="flex-none text-[11px] t-subtle num">{format_duration(log.latency_ms)}</span>
                                            <span class="flex-none text-[11px] t-subtle num"><RelativeTime ts=Some(log.ts)/></span>
                                        </li>
                                    }).collect_view()}
                                </ul>
                            }.into_any();
                        }
                        let items = activity.data.get().map(|a| a.items).unwrap_or_default();
                        if !items.is_empty() {
                            return view! {
                                <ul class="space-y-0.5">
                                    {items.into_iter().take(7).map(|item| view! {
                                        <li class="flex items-center gap-2 rounded-lg px-2 py-1.5 text-[12px] hover:bg-[var(--accent-soft)]">
                                            <span class="dot flex-none" style=format!("background: {};", if item.ok { "var(--fg-subtle)" } else { "var(--err)" }) aria-hidden="true"></span>
                                            <span class="min-w-0 flex-1 truncate t-fg">{item.title.clone()}</span>
                                            <span class="flex-none text-[11px] t-subtle num"><RelativeTime ts=Some(item.ts)/></span>
                                        </li>
                                    }).collect_view()}
                                </ul>
                            }.into_any();
                        }
                        view! {
                            <EmptyState icon=Some("Activity") title="No activity yet"
                                description=some_s("Send a request to /v1/chat/completions to see it stream in here.")
                                action=children_opt(move || view! { <a href="/dashboard/logs" class="btn btn-secondary btn-sm"
                                    on:click=move |ev| { ev.prevent_default(); navigate_to("/dashboard/logs", false); }>"Open logs"</a> })/>
                        }.into_any()
                    }}
                </SectionCard>
                <SectionCard title="Recent errors" description=Some(Signal::derive(move || format!("Failed requests · {}", window_key.get()))) icon=Some("TriangleAlert")
                    action=children_opt(move || view! { <a href="/dashboard/logs" class="btn btn-ghost btn-sm"
                        on:click=move |ev| { ev.prevent_default(); navigate_to("/dashboard/logs", false); }>"Investigate "<Icon name="ArrowUpRight" class="h-3 w-3"/></a> })
                    body_class="p-2.5">
                    {move || {
                        let errors = stats_data().map(|s| s.recent_errors).unwrap_or_default();
                        if errors.is_empty() {
                            return view! {
                                <div class="flex flex-col items-center justify-center py-10 text-center">
                                    <span class="mb-2 flex h-10 w-10 items-center justify-center rounded-xl border"
                                        style="border-color: var(--ok-border); background: var(--ok-bg); color: var(--ok)">
                                        <Icon name="CircleAlert" class="h-5 w-5"/>
                                    </span>
                                    <p class="text-[13px] font-medium t-fg">"No errors in this window"</p>
                                    <p class="hint mt-1">"Failed attempts will surface here with codes and provider names."</p>
                                </div>
                            }.into_any();
                        }
                        view! {
                            <ul class="space-y-1">
                                {errors.into_iter().map(|error| {
                                    let filter = LogFilters { ok: "error".into(), model: error.model.clone().unwrap_or_default(), ..Default::default() };
                                    let href = filter.href();
                                    let href_click = href.clone();
                                    view! {
                                        <li>
                                            <a href=href class="block rounded-lg px-2 py-2 transition-colors hover:bg-[var(--accent-soft)]"
                                                title="Open these errors in Logs"
                                                on:click=move |ev| { ev.prevent_default(); navigate_to(&href_click, false); }>
                                                <div class="flex items-center gap-2">
                                                    {http_status_pill(error.status, Some(false))}
                                                    <span class="mono min-w-0 flex-1 truncate t-fg">{error.error_code.clone().unwrap_or_else(|| "upstream_error".into())}</span>
                                                    <span class="flex-none text-[11px] t-subtle num"><RelativeTime ts=Some(error.ts)/></span>
                                                </div>
                                                <p class="hint mt-1 line-clamp-2">
                                                    {format!("{} · {} · {}", error.provider_name.clone().unwrap_or_else(|| "unknown provider".into()), error.model.clone().unwrap_or_else(|| "unknown model".into()), error.error_message.clone().unwrap_or_else(|| "no message".into()))}
                                                </p>
                                            </a>
                                        </li>
                                    }
                                }).collect_view()}
                            </ul>
                        }.into_any()
                    }}
                </SectionCard>
            </div>
        </div>
    }
}
