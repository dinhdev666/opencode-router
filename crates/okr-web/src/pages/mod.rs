//! Route pages. Each page mirrors the React dashboard oracle in web/src/pages.

use crate::api::ApiError;
use crate::components::Icon;
use crate::format::status_tone;
use crate::types::*;
use leptos::prelude::*;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::Value;
use wasm_bindgen::JsCast;

pub mod keys;
pub mod login;
pub mod logs;
pub mod models;
pub mod overview;
pub mod providers;
pub mod settings;

pub use keys::KeysPage;
pub use login::LoginPage;
pub use logs::LogsPage;
pub use models::ModelsPage;
pub use overview::OverviewPage;
pub use providers::ProvidersPage;
pub use settings::SettingsPage;

/// Snake-case aliases kept for callers that follow the original assignment naming.
pub fn login_page() -> impl IntoView {
    view! { <LoginPage/> }
}
pub fn overview_page() -> impl IntoView {
    view! { <OverviewPage/> }
}
pub fn keys_page() -> impl IntoView {
    view! { <KeysPage/> }
}
pub fn providers_page() -> impl IntoView {
    view! { <ProvidersPage/> }
}
pub fn models_page() -> impl IntoView {
    view! { <ModelsPage/> }
}
pub fn logs_page() -> impl IntoView {
    view! { <LogsPage/> }
}
pub fn settings_page() -> impl IntoView {
    view! { <SettingsPage/> }
}

/* ------------------------------------------------------------ api shapes */

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct KeysResponse {
    pub keys: Vec<ApiKey>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProvidersResponse {
    pub providers: Vec<Provider>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ModelsResponse {
    pub models: Vec<ModelRow>,
    pub synced_at: Option<f64>,
    pub sync_provider_id: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreatedKey {
    pub key: ApiKey,
    pub plaintext: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RemovedCount {
    pub removed: u64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RevokedCount {
    pub revoked: u64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BulkResult {
    pub updated: u64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ActivityResponse {
    pub items: Vec<ActivityItem>,
}

pub fn parse_json<T: DeserializeOwned>(value: Value) -> Result<T, ApiError> {
    serde_json::from_value(value).map_err(|e| ApiError {
        message: format!("Unexpected response from gateway: {e}"),
        status: 0,
        code: None,
    })
}

/* ----------------------------------------------------------- small prop helpers */

pub fn s(text: impl Into<String>) -> Signal<String> {
    Signal::from(text.into())
}
pub fn some_s(text: impl Into<String>) -> Option<Signal<String>> {
    Some(s(text))
}
pub fn err_text(sig: RwSignal<Option<String>>) -> Signal<String> {
    Signal::derive(move || sig.get().unwrap_or_default())
}

/// Toast helper for the shared sync summary tone.
pub fn toast_summary(toast: crate::toast::ToastCtx, result: &SyncResult) {
    let (tone, title, message) = crate::logic::sync_summary(result);
    match tone {
        "error" => toast.error(&title, Some(&message)),
        "warning" => toast.warning(&title, Some(&message)),
        _ => toast.success(&title, Some(&message)),
    }
}

/* --------------------------------------------------------------- ui helpers */

pub fn pill_class(tone: &str) -> String {
    if tone == "neutral" {
        "pill".to_string()
    } else {
        format!("pill pill-{tone}")
    }
}

pub fn dot(tone: &str) -> impl IntoView {
    let color = match tone {
        "ok" => "var(--ok)",
        "warn" => "var(--warn)",
        "err" => "var(--err)",
        _ => "var(--fg-subtle)",
    };
    view! { <span class="dot" style=format!("background: {color};") aria-hidden="true"></span> }
}

pub fn http_status_pill(status: i64, ok: Option<bool>) -> impl IntoView {
    let tone = match ok {
        Some(true) => "ok",
        Some(false) => "err",
        None => status_tone(Some(status)),
    };
    let icon = match tone {
        "ok" => "CircleCheck",
        "err" => "CircleX",
        "warn" => "TriangleAlert",
        _ => "CircleDot",
    };
    view! {
        <span class=pill_class(tone)><Icon name=icon class="h-3 w-3"/>{status}</span>
    }
}

pub fn provider_status_pill(status: &str, enabled: bool) -> impl IntoView {
    if !enabled {
        return view! { <span class=pill_class("neutral")>{dot("neutral")}" Disabled"</span> }
            .into_any();
    }
    let (tone, label) = match status {
        "ok" => ("ok", "Healthy"),
        "cooldown" => ("warn", "Cooldown"),
        "error" => ("err", "Error"),
        _ => ("neutral", "Untested"),
    };
    view! { <span class=pill_class(tone)>{dot(tone)}" "{label}</span> }.into_any()
}

pub fn enabled_pill(
    enabled: bool,
    on_label: &'static str,
    off_label: &'static str,
) -> impl IntoView {
    let tone = if enabled { "ok" } else { "neutral" };
    view! { <span class=pill_class(tone)>{dot(tone)}" "{if enabled { on_label } else { off_label }}</span> }
}

pub fn surface_badge(surface: &str) -> impl IntoView {
    view! { <span class=pill_class("accent")>{crate::format::surface_label(Some(surface))}</span> }
}

pub fn source_pill(source: &str) -> impl IntoView {
    let manual = source == "manual";
    view! { <span class=pill_class(if manual { "accent" } else { "neutral" })>{if manual { "Manual" } else { "Synced" }}</span> }
}

pub fn focus_by_id(id: &str) {
    if let Some(document) = web_sys::window().and_then(|w| w.document()) {
        if let Some(el) = document.get_element_by_id(id) {
            if let Ok(el) = el.dyn_into::<web_sys::HtmlElement>() {
                let _ = el.focus();
            }
        }
    }
}

pub fn schedule_after<F: FnOnce() + 'static>(ms: i32, f: F) {
    let Some(window) = web_sys::window() else {
        return;
    };
    let cb = wasm_bindgen::closure::Closure::once_into_js(f);
    if let Ok(func) = cb.dyn_into::<js_sys::Function>() {
        let _ = window.set_timeout_with_callback_and_timeout_and_arguments_0(&func, ms);
    }
}

/// SectionCard with a reactive title (used by the Overview chart whose title follows the window).
#[component]
pub fn DynCard(
    #[prop(into)] title: Signal<String>,
    #[prop(optional_no_strip)] description: Option<Signal<String>>,
    #[prop(optional_no_strip)] icon: Option<&'static str>,
    #[prop(optional_no_strip)] action: Option<ChildrenFn>,
    #[prop(optional)] class_name: &'static str,
    #[prop(default = "p-4")] body_class: &'static str,
    children: ChildrenFn,
) -> impl IntoView {
    let description = description.clone();
    view! {
        <section class=format!("panel overflow-hidden {class_name}")>
            <header class="flex flex-wrap items-start justify-between gap-3 px-4 py-3.5" style="border-bottom: 1px solid var(--border)">
                <div class="flex min-w-0 items-start gap-2.5">
                    {icon.map(|name| view! { <span class="mt-0.5 t-subtle"><Icon name=name class="h-4 w-4"/></span> })}
                    <div class="min-w-0">
                        <h2 class="text-[13px] font-semibold tracking-tight t-fg">{move || title.get()}</h2>
                        {description.map(|d| view! { <p class="hint mt-0.5">{move || d.get()}</p> })}
                    </div>
                </div>
                {action.map(|a| view! { <div class="flex flex-none items-center gap-1.5">{a()}</div> })}
            </header>
            <div class=body_class>{children()}</div>
        </section>
    }
}

/* ------------------------------------------------------------ form field */

/// Labelled field matching the React `Field`: label/action row, control, then either the
/// error or the hint (never both), with stable `{id}-error` / `{id}-hint` ids.
#[component]
pub fn FormField(
    label: &'static str,
    #[prop(optional_no_strip)] html_for: Option<&'static str>,
    #[prop(optional_no_strip)] hint: Option<Signal<String>>,
    #[prop(optional_no_strip)] error: Option<Signal<String>>,
    #[prop(default = false)] required: bool,
    #[prop(optional_no_strip)] action: Option<ChildrenFn>,
    #[prop(optional)] class_name: &'static str,
    children: ChildrenFn,
) -> impl IntoView {
    let error_id = html_for.map(|id| format!("{id}-error"));
    let hint_id = html_for.map(|id| format!("{id}-hint"));
    view! {
        <div class=class_name>
            <div class="flex items-center justify-between gap-2">
                {match html_for {
                    Some(id) => view! { <label class="label" for=id>{label}{required.then(|| view! { <span class="t-err">"*"</span> })}</label> }.into_any(),
                    None => view! { <span class="label">{label}{required.then(|| view! { <span class="t-err">"*"</span> })}</span> }.into_any(),
                }}
                {action.map(|a| view! { <span class="flex items-center">{a()}</span> })}
            </div>
            {children()}
            {move || {
                let text = error.map(|e| e.get()).unwrap_or_default();
                if !text.is_empty() {
                    Some(view! { <p id=error_id.clone() class="field-error mt-1" role="alert">{text}</p> }.into_any())
                } else {
                    hint.map(|h| view! { <p id=hint_id.clone() class="hint mt-1">{move || h.get()}</p> }.into_any())
                }
            }}
        </div>
    }
}

/* -------------------------------------------------------------- checkbox */

#[component]
pub fn Checkbox(
    #[prop(into)] checked: Signal<bool>,
    on_change: Callback<bool>,
    #[prop(optional_no_strip)] indeterminate: Option<Signal<bool>>,
    #[prop(optional)] aria_label: String,
) -> impl IntoView {
    let input_ref = NodeRef::<leptos::html::Input>::new();
    let mixed = move || indeterminate.map(|i| i.get()).unwrap_or(false);
    Effect::new(move |_| {
        if let Some(input) = input_ref.get() {
            input.set_indeterminate(mixed());
        }
    });
    view! {
        <label class="inline-flex cursor-pointer items-center gap-2">
            <span class="relative inline-flex">
                <input node_ref=input_ref type="checkbox" class="peer sr-only" prop:checked=move || checked.get()
                    aria-label=aria_label
                    aria-checked=move || if mixed() { "mixed" } else if checked.get() { "true" } else { "false" }
                    on:change=move |ev| on_change.run(event_target_checked(&ev))/>
                <span class="flex h-[1.05rem] w-[1.05rem] items-center justify-center rounded-[0.3rem] border transition-colors"
                    style=move || { let on = checked.get() || mixed(); format!("background: {}; border-color: {};", if on { "var(--accent)" } else { "var(--panel-2)" }, if on { "var(--accent)" } else { "var(--border-strong)" }) } aria-hidden="true">
                    {move || if checked.get() { Some(view! { <span style="color: var(--accent-fg)"><Icon name="Check" class="h-3 w-3" stroke_width=3.0/></span> }.into_any()) } else if mixed() { Some(view! { <span class="h-[2px] w-2 rounded-full" style="background: var(--accent-fg)"></span> }.into_any()) } else { None }}
                </span>
            </span>
        </label>
    }
}

/* ----------------------------------------------------------- toggle pills */

#[component]
pub fn TogglePills(
    options: Vec<String>,
    #[prop(into)] selected: Signal<Vec<String>>,
    on_toggle: Callback<String>,
) -> impl IntoView {
    view! {
        <div class="mt-1.5 flex flex-wrap gap-1.5">
            {options.into_iter().map(|option| {
                let option_active = option.clone();
                let active = Signal::derive(move || selected.get().iter().any(|v| v == &option_active));
                let click_value = option.clone();
                view! {
                    <button type="button" aria-pressed=move || active.get() on:click=move |_| on_toggle.run(click_value.clone())
                        class=move || format!("pill cursor-pointer {}", if active.get() { "pill-accent" } else { "" })>
                        {move || active.get().then(|| view! { <span><Icon name="Check" class="h-3 w-3"/></span> })}
                        {option.clone()}
                    </button>
                }
            }).collect_view()}
        </div>
    }
}
