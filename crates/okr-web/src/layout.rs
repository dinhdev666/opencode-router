//! Authenticated shell, sidebar, topbar, readiness checklist and theme/live chrome.

use crate::api::extract_error_message;
use crate::auth::{logout_auth, use_auth};
use crate::components::{use_dialog_focus, Icon};
use crate::format::format_number;
use crate::logic::is_live_at;
use crate::readiness::{setup_steps, use_readiness, ReadinessProvider, SetupStep};
use crate::realtime::RealtimeMode;
use crate::state::{now_signal, on_cleanup_local};
use crate::theme::{set_theme_preference, theme_preference};
use crate::toast::use_toast;
use crate::types::LiveStats;
use leptos::prelude::*;
use leptos_router::hooks::use_location;
use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;
use web_sys::*;

pub fn navigate_to(path: &str, replace: bool) {
    let Some(win) = web_sys::window() else {
        return;
    };
    let Ok(history) = win.history() else {
        return;
    };
    let ok = if replace {
        history.replace_state_with_url(&JsValue::NULL, "", Some(path))
    } else {
        history.push_state_with_url(&JsValue::NULL, "", Some(path))
    };
    if ok.is_ok() {
        if let Ok(event) = Event::new("popstate") {
            let _ = win.dispatch_event(&event);
        }
    }
}

#[component]
pub fn AmbientBackground() -> impl IntoView {
    view! { <div class="ambient" aria-hidden="true"></div><div class="grain" aria-hidden="true"></div> }
}

/* -------------------------------------------------------------- ThemeToggle */

#[component]
pub fn ThemeToggle(#[prop(optional)] class: &'static str) -> impl IntoView {
    let preference = theme_preference();
    let options = [
        ("system", "System theme", "Monitor"),
        ("light", "Light theme", "Sun"),
        ("dark", "Dark theme", "Moon"),
    ];
    view! {
        <div class=format!("inline-flex flex-none items-center gap-0.5 rounded-lg border p-0.5 {class}") role="group" aria-label="Theme preference"
            style="border-color: var(--border); background: var(--panel-2)">
            {options.into_iter().map(|(value, label, icon)| {
                let active = { let value = value.to_string(); move || preference.get() == value };
                let value_for_click = value.to_string();
                view! {
                    <button type="button" aria-pressed=active aria-label=label title=label
                        class="rounded-[0.4rem] p-1.5 transition-colors"
                        style=move || { let on = preference.get() == value; format!("background: {}; color: {}; box-shadow: {};", if on { "var(--panel-strong)" } else { "transparent" }, if on { "var(--fg)" } else { "var(--fg-subtle)" }, if on { "0 1px 2px rgba(0,0,0,.12)" } else { "none" }) }
                        on:click=move |_| set_theme_preference(&value_for_click)>
                        <Icon name=icon class="h-3.5 w-3.5"/>
                    </button>
                }
            }).collect_view()}
        </div>
    }
}

/* ------------------------------------------------------------- LiveIndicator */

#[component]
pub fn LiveIndicator(
    #[prop(into)] mode: Signal<RealtimeMode>,
    #[prop(into)] active_requests: Signal<u32>,
    #[prop(into)] stats: Signal<Option<LiveStats>>,
    #[prop(optional)] class: &'static str,
) -> impl IntoView {
    let now = now_signal(5_000);
    let fresh = move || match stats.get() {
        Some(s) => is_live_at(Some(s.at), now.get()),
        None => mode.get() == RealtimeMode::Sse,
    };
    let label = move || {
        let mode_now = mode.get();
        let fresh_now = fresh();
        if mode_now == RealtimeMode::Sse && fresh_now {
            "Live"
        } else if mode_now == RealtimeMode::Sse {
            "Stale"
        } else if mode_now == RealtimeMode::Poll {
            "Polling"
        } else if mode_now == RealtimeMode::Connecting {
            "Connecting"
        } else {
            "Offline"
        }
    };
    let title = move || {
        let mode_now = mode.get();
        let fresh_now = fresh();
        if mode_now == RealtimeMode::Sse && fresh_now {
            "Streaming /admin/api/events"
        } else if mode_now == RealtimeMode::Sse {
            "Connected to /admin/api/events but no fresh stats arrived in the last 20 s"
        } else {
            "Falling back to 5s polling of /admin/api/stats"
        }
    };
    view! {
        <div class=format!("flex items-center gap-2 {class}")>
            <span class="pill" title=title
                style=move || { let live = mode.get() == RealtimeMode::Sse && fresh(); let tone = if live { "var(--ok)" } else if mode.get() == RealtimeMode::Poll || (mode.get() == RealtimeMode::Sse && !fresh()) { "var(--warn)" } else { "var(--fg-subtle)" }; if live { "border-color: var(--ok-border); background: var(--ok-bg); color: var(--ok)".to_string() } else { format!("color: {tone};") } }>
                {move || if mode.get() == RealtimeMode::Sse && fresh() { view! { <span class="live-dot" aria-hidden="true"></span> }.into_any() } else if mode.get() == RealtimeMode::Off { view! { <Icon name="WifiOff" class="h-3 w-3"/> }.into_any() } else { view! { <Icon name="Radio" class="h-3 w-3"/> }.into_any() }}
                {label}
            </span>
            <span class="flex items-center gap-1.5 text-[12px] t-muted" title="Requests in flight right now">
                <span style=move || format!("color: {};", if active_requests.get() > 0 { "var(--ok)" } else { "var(--fg-subtle)" })><Icon name="Activity" class="h-3.5 w-3.5"/></span>
                <span class="num t-fg">{move || format_number(Some(active_requests.get() as f64))}</span>
                <span class="hidden sm:inline">"active"</span>
            </span>
            {move || stats.get().map(|s| view! { <span class="hidden text-[12px] t-subtle md:inline num" title="Requests recorded in the trailing 60 seconds">{format!("{}/min", format_number(Some(s.requests_last60s as f64)))}</span> })}
        </div>
    }
}

/* -------------------------------------------------------- ReadinessChecklist */

#[component]
pub fn ReadinessChecklist(
    steps: Vec<SetupStep>,
    #[prop(default = "full")] variant: &'static str,
    #[prop(optional_no_strip)] on_navigate: Option<Callback<()>>,
) -> impl IntoView {
    if variant == "compact" {
        return view! {
            <ul class="space-y-1.5">
                {steps.into_iter().map(|step| {
                    let to = step.to.to_string();
                    view! {
                        <li class="flex items-center gap-2">
                            <span class="flex h-4 w-4 flex-none items-center justify-center rounded-full border"
                                style=if step.done { "border-color: var(--ok-border); background: var(--ok-bg)" } else { "border-color: var(--border-strong); background: transparent" } aria-hidden="true">
                                {step.done.then(|| view! { <span style="color: var(--ok)"><Icon name="Check" class="h-2.5 w-2.5" stroke_width=3.0/></span> })}
                            </span>
                            <span class=format!("min-w-0 flex-1 truncate text-[12px] {}", if step.done { "t-subtle line-through" } else { "t-muted" })>{step.label}</span>
                            {if step.done { Some(view! { <span class="text-[11px] t-subtle num">{step.count.to_string()}</span> }.into_any()) } else { Some(view! {
                                <a href=to.clone() class="flex items-center gap-0.5 text-[11px] font-medium t-fg hover:underline"
                                    on:click=move |ev| { ev.prevent_default(); if let Some(cb) = on_navigate { cb.run(()); } navigate_to(&to, false); }>
                                    "Fix" <Icon name="ArrowUpRight" class="h-3 w-3"/>
                                </a>
                            }.into_any()) }}
                        </li>
                    }
                }).collect_view()}
            </ul>
        }.into_any();
    }
    let full = view! {
        <ol class="grid gap-2.5 sm:grid-cols-3">
            {steps.into_iter().enumerate().map(|(index, step)| {
                let to = step.to.to_string();
                view! {
                    <li class="panel-flat flex flex-col gap-2 p-3.5">
                        <div class="flex items-center justify-between gap-2">
                            <span class="flex items-center gap-2">
                                <span class="flex h-5 w-5 items-center justify-center rounded-full border text-[10px] font-semibold"
                                    style=if step.done { "border-color: var(--ok-border); background: var(--ok-bg); color: var(--ok)" } else { "border-color: var(--border-strong); background: var(--panel-2); color: var(--fg-subtle)" }>
                                    {if step.done { view! { <Icon name="Check" class="h-3 w-3" stroke_width=3.0/> }.into_any() } else { (index + 1).to_string().into_any() }}
                                </span>
                                <span class="text-[12.5px] font-medium t-fg">{step.label}</span>
                            </span>
                            {step.done.then(|| view! { <span class="pill pill-ok">"Ready"</span> })}
                        </div>
                        <p class="hint flex-1">{step.description}</p>
                        <a href=to.clone() class="inline-flex items-center gap-1 text-[12px] font-medium t-fg hover:underline"
                            on:click=move |ev| { ev.prevent_default(); if let Some(cb) = on_navigate { cb.run(()); } navigate_to(&to, false); }>
                            {if step.done { "Review" } else { "Configure" }} <Icon name="ArrowUpRight" class="h-3.5 w-3.5"/>
                        </a>
                    </li>
                }
            }).collect_view()}
        </ol>
    }.into_any();
    full
}

#[component]
pub fn SetupBanner(#[prop(optional_no_strip)] on_navigate: Option<Callback<()>>) -> impl IntoView {
    let readiness = use_readiness();
    move || {
        if readiness.loading() {
            return None;
        }
        let bootstrap = readiness.bootstrap()?;
        if bootstrap.gateway_ready {
            return None;
        }
        let steps = setup_steps(Some(&bootstrap));
        Some(view! {
            <section class="panel enter mb-5 overflow-hidden" style="border-color: var(--warn-border)" aria-label="Setup needed">
                <div class="flex flex-wrap items-start gap-3 px-4 py-3.5" style="background: linear-gradient(90deg, var(--warn-bg), transparent 65%)">
                    <span class="mt-0.5 flex h-7 w-7 flex-none items-center justify-center rounded-lg border" style="border-color: var(--warn-border); background: var(--warn-bg); color: var(--warn)">
                        <Icon name="TriangleAlert" class="h-4 w-4"/>
                    </span>
                    <div class="min-w-0 flex-1">
                        <p class="text-[13.5px] font-semibold tracking-tight t-fg">"Setup needed"</p>
                        <p class="mt-0.5 text-[12.5px] t-muted">"The gateway is reachable but not ready to serve "<code class="mono">"/v1"</code>" traffic yet. Finish the checklist below — each step links to the right tab."</p>
                    </div>
                    <a href="/dashboard/settings" class="btn btn-secondary btn-sm" on:click=move |ev| { ev.prevent_default(); navigate_to("/dashboard/settings", false); }>
                        <Icon name="ShieldCheck" class="h-3.5 w-3.5"/> "Readiness"
                    </a>
                </div>
                <div class="p-4"><ReadinessChecklist steps=steps on_navigate=on_navigate/></div>
            </section>
        })
    }
}

/* ----------------------------------------------------------------- Sidebar */

fn brand_mark() -> impl IntoView {
    view! { <img src="/apple-touch-icon-v3.png" alt="" width="32" height="32" class="h-8 w-8 flex-none rounded-lg border" style="border-color: var(--border-strong); box-shadow: var(--inset-hi)" aria-hidden="true"/> }
}

const NAV_ITEMS: [(&str, &str, &str, &str); 6] = [
    (
        "/dashboard/overview",
        "Overview",
        "LayoutDashboard",
        "Traffic, health and live activity",
    ),
    (
        "/dashboard/keys",
        "API Keys",
        "KeyRound",
        "Gateway credentials for your clients",
    ),
    (
        "/dashboard/providers",
        "Providers",
        "Server",
        "Upstream endpoints, priorities and failover",
    ),
    (
        "/dashboard/models",
        "Models",
        "Boxes",
        "Model catalog, capabilities and reasoning",
    ),
    (
        "/dashboard/logs",
        "Logs",
        "ScrollText",
        "Every request, attempt and error",
    ),
    (
        "/dashboard/settings",
        "Settings",
        "Settings",
        "Routing, retention, security and diagnostics",
    ),
];

fn use_desktop_viewport() -> RwSignal<bool> {
    let desktop = RwSignal::new(
        web_sys::window()
            .map(|w| w.inner_width().ok().and_then(|v| v.as_f64()).unwrap_or(0.0) >= 1024.0)
            .unwrap_or(false),
    );
    Effect::new(move |_| {
        let Some(win) = web_sys::window() else {
            return;
        };
        if let Ok(Some(media)) = win.match_media("(min-width: 1024px)") {
            desktop.set(media.matches());
            let media_cb = media.clone();
            let cb = Closure::<dyn FnMut(Event)>::new(move |_| {
                desktop.set(media_cb.matches());
            });
            let _ = media.add_event_listener_with_callback("change", cb.as_ref().unchecked_ref());
            let media_cleanup = media.clone();
            on_cleanup_local(move || {
                let _ = media_cleanup
                    .remove_event_listener_with_callback("change", cb.as_ref().unchecked_ref());
                drop(cb);
            });
        }
    });
    desktop
}

#[component]
pub fn Sidebar(#[prop(into)] mobile_open: Signal<bool>, on_close: Callback<()>) -> impl IntoView {
    let readiness = use_readiness();
    let location = use_location();
    let desktop = use_desktop_viewport();
    let mobile_ref = NodeRef::<leptos::html::Div>::new();
    let trap_open = Signal::derive(move || mobile_open.get() && !desktop.get());
    use_dialog_focus(trap_open, mobile_ref, on_close, Signal::from(true), false);
    Effect::new(move |_| {
        if desktop.get() && mobile_open.get() {
            on_close.run(());
        }
    });

    let content = move || {
        let bootstrap = readiness.bootstrap();
        let steps = setup_steps(bootstrap.as_ref());
        let ready = bootstrap.as_ref().map(|b| b.gateway_ready).unwrap_or(false);
        let version = bootstrap
            .as_ref()
            .map(|b| b.version.clone())
            .unwrap_or_else(|| "1.0.0".into());
        let pathname = location.pathname.get();
        let port = web_sys::window()
            .and_then(|w| {
                let loc = w.location();
                let port = loc.port().unwrap_or_default();
                if !port.is_empty() {
                    Some(port)
                } else {
                    Some(if loc.protocol().unwrap_or_default() == "https:" {
                        "443".into()
                    } else {
                        "80".into()
                    })
                }
            })
            .unwrap_or_else(|| "80".into());
        view! {
            <div class="flex h-full flex-col gap-4 p-3.5">
                <div class="flex items-center justify-between gap-2 px-1 pt-1">
                    <a href="/dashboard/overview" class="flex min-w-0 items-center gap-2.5"
                        on:click=move |ev| { ev.prevent_default(); on_close.run(()); navigate_to("/dashboard/overview", false); }>
                        {brand_mark()}
                        <span class="min-w-0">
                            <span class="block truncate text-[13.5px] font-semibold tracking-[-0.02em] t-fg">"OpenCode Router"</span>
                            <span class="block text-[10.5px] t-subtle num">{format!("v{version} · LLM gateway")}</span>
                        </span>
                    </a>
                    <button type="button" class="btn btn-ghost btn-icon btn-sm lg:hidden" on:click=move |_| on_close.run(()) aria-label="Close navigation"><Icon name="X" class="h-4 w-4"/></button>
                </div>
                <nav class="flex flex-col gap-0.5" aria-label="Dashboard sections">
                    {NAV_ITEMS.iter().map(|(to, label, icon, description)| {
                        let to = to.to_string(); let active = pathname == to || pathname.starts_with(&format!("{to}/"));
                        let to_click = to.clone();
                        view! {
                            <a href=to title=*description class=format!("nav-item {}", if active { "active" } else { "" })
                                on:click=move |ev| { ev.prevent_default(); on_close.run(()); navigate_to(&to_click, false); }>
                                <Icon name=icon class="nav-icon"/>
                                <span class="truncate">{*label}</span>
                            </a>
                        }
                    }).collect_view()}
                </nav>
                <div class="mt-auto space-y-3">
                    <div class="panel-flat p-3">
                        <div class="mb-2 flex items-center justify-between gap-2">
                            <span class="text-[11px] font-semibold uppercase tracking-[0.12em] t-subtle">"Readiness"</span>
                            <span class=format!("pill {}", if ready { "pill-ok" } else { "pill-warn" })><span class="dot" aria-hidden="true"></span>{if ready { "Ready" } else { "Setup" }}</span>
                        </div>
                        <ReadinessChecklist steps=steps variant="compact" on_navigate=Some(on_close)/>
                    </div>
                    <div class="flex items-center gap-2 px-1 text-[10.5px] t-subtle">
                        <Icon name="Zap" class="h-3 w-3"/>
                        <span class="truncate">"Port "{port}" · "<span class="mono">"/v1"</span>" surface"</span>
                    </div>
                </div>
            </div>
        }
    };
    view! {
        <aside class="fixed inset-y-0 left-0 z-30 hidden w-[248px] border-r lg:block"
            style="border-color: var(--border); background: color-mix(in srgb, var(--bg) 82%, transparent); backdrop-filter: blur(20px)">
            {content()}
        </aside>
        {move || {
            if !(mobile_open.get() && !desktop.get()) { return None; }
            Some(view! {
                <div class="backdrop lg:hidden" on:click=move |_| on_close.run(()) aria-hidden="true"></div>
                <div node_ref=mobile_ref class="fixed inset-y-0 left-0 z-[80] w-[264px] border-r lg:hidden" style="border-color: var(--border); background: var(--panel-strong); backdrop-filter: blur(28px)" role="dialog" aria-modal="true" aria-label="Navigation">
                    {content()}
                </div>
            })
        }}
    }
}

/* ------------------------------------------------------------------ Topbar */

#[component]
pub fn Topbar(#[prop(into)] on_open_mobile: Callback<()>) -> impl IntoView {
    let auth = use_auth();
    let toast = use_toast();
    let readiness = use_readiness();
    let realtime = crate::readiness::use_realtime_ctx();
    let location = use_location();
    let pathname = location.pathname;
    let item = move || {
        NAV_ITEMS
            .iter()
            .find(|(to, _, _, _)| {
                pathname.get() == *to || pathname.get().starts_with(&format!("{to}/"))
            })
            .copied()
    };
    let ready = move || {
        readiness
            .bootstrap()
            .map(|b| b.gateway_ready)
            .unwrap_or(false)
    };
    let active_requests = Signal::derive(move || {
        realtime
            .stats
            .get()
            .map(|s| s.active_requests)
            .or_else(|| readiness.bootstrap().map(|b| b.active_requests))
            .unwrap_or(0)
    });
    view! {
        <header class="sticky top-0 z-40 border-b" style="border-color: var(--border); background: color-mix(in srgb, var(--bg) 78%, transparent); backdrop-filter: blur(18px) saturate(150%); -webkit-backdrop-filter: blur(18px) saturate(150%)">
            <div class="mx-auto flex w-full max-w-[1440px] items-center gap-3 px-4 py-2.5 sm:px-6">
                <button type="button" class="btn btn-ghost btn-icon lg:hidden" aria-label="Open navigation" title="Open navigation" on:click=move |_| on_open_mobile.run(())><Icon name="Menu" class="h-4 w-4"/></button>
                <div class="min-w-0 flex-1">
                    <h1 class="truncate text-[14px] font-semibold tracking-[-0.02em] t-fg">{move || item().map(|i| i.1).unwrap_or("Dashboard")}</h1>
                    <p class="hint hidden truncate sm:block">{move || item().map(|i| i.3).unwrap_or("OpenCode Router control plane")}</p>
                </div>
                <a href="/dashboard/settings" class=move || format!("pill {} hidden sm:inline-flex", if ready() { "pill-ok" } else { "pill-warn" })
                    title=move || if ready() { "Gateway is ready to serve /v1 traffic" } else { "Finish setup to serve /v1 traffic" }
                    on:click=move |ev| { ev.prevent_default(); navigate_to("/dashboard/settings", false); }>
                    {move || if ready() { view! { <span class="dot" aria-hidden="true"></span> }.into_any() } else { view! { <Icon name="ShieldCheck" class="h-3 w-3"/> }.into_any() }}
                    {move || if ready() { "Gateway ready" } else { "Setup needed" }}
                </a>
                <LiveIndicator mode=Signal::derive(move || realtime.mode.get()) active_requests=active_requests stats=Signal::derive(move || realtime.stats.get()) class="hidden md:flex"/>
                <ThemeToggle/>
                <button type="button" class="btn btn-ghost btn-icon" aria-label="Sign out" title="Sign out" on:click=move |_| {
                    let toast = toast; let auth = auth;
                    wasm_bindgen_futures::spawn_local(async move {
                        match logout_auth(auth).await {
                            Ok(()) => { toast.info("Signed out", Some("Your dashboard session was cleared.")); navigate_to("/login", true); }
                            Err(err) => { toast.error("Sign out failed", Some(&extract_error_message(&err))); }
                        }
                    });
                }><Icon name="LogOut" class="h-4 w-4"/></button>
            </div>
        </header>
    }
}

/* ---------------------------------------------------------------- AppShell */

#[component]
pub fn AppShell(children: ChildrenFn) -> impl IntoView {
    let mobile_open = RwSignal::new(false);
    let close_mobile = Callback::new(move |_: ()| mobile_open.set(false));
    let open_mobile = Callback::new(move |_: ()| mobile_open.set(true));
    let children = children.clone();
    view! {
        <ReadinessProvider>
            <div class="relative min-h-screen">
                <AmbientBackground/>
                <Sidebar mobile_open=mobile_open on_close=close_mobile/>
                <div class="relative z-10 flex min-h-screen flex-col lg:pl-[248px]">
                    <a class="skip-link" href="#main">"Skip to content"</a>
                    <Topbar on_open_mobile=open_mobile/>
                    <main id="main" tabindex="-1" class="mx-auto w-full max-w-[1440px] flex-1 px-4 pb-20 pt-5 sm:px-6">
                        <ErrorBoundary fallback=move |_errors| view! {
                            <div class="flex justify-center py-6">
                                <div class="panel-solid w-full max-w-[32rem] p-5" role="alert" style="border-color: var(--err-border); background: var(--err-bg)">
                                    <div class="flex items-start gap-2.5">
                                        <span class="mt-0.5 flex h-8 w-8 flex-none items-center justify-center rounded-lg border" style="border-color: var(--err-border); background: var(--panel-2); color: var(--err)"><Icon name="TriangleAlert" class="h-4 w-4"/></span>
                                        <div class="min-w-0">
                                            <p class="text-[13px] font-medium t-fg">"The dashboard hit an unexpected error"</p>
                                            <p class="hint mt-1 break-words">"A page failed to render. Reload the dashboard to recover."</p>
                                        </div>
                                    </div>
                                    <div class="mt-4 flex flex-wrap items-center gap-2">
                                        <button type="button" class="btn btn-primary" on:click=move |_| { if let Some(w) = web_sys::window() { let _ = w.location().reload(); } }><Icon name="RefreshCw" class="h-4 w-4"/>"Reload dashboard"</button>
                                        <a class="btn btn-secondary" href="/dashboard/overview">"Go to Overview"</a>
                                    </div>
                                </div>
                            </div>
                        }>{children()}</ErrorBoundary>
                    </main>
                    <footer class="mx-auto w-full max-w-[1440px] px-4 pb-8 sm:px-6">
                        <div class="flex flex-wrap items-center justify-between gap-2 text-[11px] t-subtle">
                            <span>"OpenCode Router · dashboard served from web/dist"</span>
                            <span class="mono">"/admin/api · /v1/chat/completions · /v1/messages"</span>
                        </div>
                    </footer>
                </div>
            </div>
        </ReadinessProvider>
    }
}
