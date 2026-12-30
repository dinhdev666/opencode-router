//! Shared dashboard UI primitives, overlays, feedback and accessible controls.

use crate::format::format_relative;
use crate::icons::icon_inner;
use crate::logic::{page_size_options, pagination_page_count};
use crate::state::{copy_text, now_signal, on_cleanup_local};
use crate::toast::use_toast;
use leptos::prelude::*;
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::spawn_local;
use web_sys::*;

/// Builds an optional children closure prop from any view-producing closure.
pub fn children_opt<F, V>(f: F) -> Option<ChildrenFn>
where
    F: Fn() -> V + Send + Sync + 'static,
    V: IntoView + 'static,
{
    Some(Arc::new(move || f().into_any()))
}

/* -------------------------------------------------------------------- icon */

#[component]
pub fn Icon(
    name: &'static str,
    #[prop(optional)] class: &'static str,
    #[prop(optional)] stroke_width: Option<f64>,
) -> impl IntoView {
    let paths = icon_inner(name);
    let width = stroke_width.unwrap_or(2.0);
    view! {
        <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none"
            stroke="currentColor" stroke-width=width stroke-linecap="round" stroke-linejoin="round"
            class=class aria-hidden="true" inner_html=paths></svg>
    }
}

#[component]
pub fn BootScreen() -> impl IntoView {
    view! {
        <div class="flex min-h-screen flex-col items-center justify-center gap-3">
            <div class="ambient" aria-hidden="true"></div>
            <Icon name="LoaderCircle" class="spin h-5 w-5 t-muted"/>
            <p class="text-[12px] t-subtle" role="status">"Checking dashboard session…"</p>
        </div>
    }
}

/* --------------------------------------------------------------- focus trap */

fn body_scroll_lock(acquire: bool) {
    thread_local! {
        static HOLDERS: Cell<u32> = const { Cell::new(0) };
        static ORIGINAL: RefCell<String> = const { RefCell::new(String::new()) };
    }
    let Some(body) = web_sys::window()
        .and_then(|w| w.document())
        .and_then(|d| d.body())
    else {
        return;
    };
    HOLDERS.with(|holders| {
        if acquire {
            if holders.get() == 0 {
                let original = body
                    .style()
                    .get_property_value("overflow")
                    .unwrap_or_default();
                ORIGINAL.with(|o| *o.borrow_mut() = original);
                let _ = body.style().set_property("overflow", "hidden");
            }
            holders.set(holders.get() + 1);
        } else if holders.get() > 0 {
            holders.set(holders.get() - 1);
            if holders.get() == 0 {
                let original = ORIGINAL.with(|o| o.borrow().clone());
                let _ = body.style().set_property("overflow", &original);
            }
        }
    });
}

fn is_visible(element: &HtmlElement) -> bool {
    if element.has_attribute("disabled") {
        return false;
    }
    if element.get_attribute("aria-hidden").as_deref() == Some("true") {
        return false;
    }
    element.offset_parent().is_some()
}

fn focusable(container: &Element) -> Vec<HtmlElement> {
    const SELECTOR: &str = "a[href],button:not([disabled]),input:not([disabled]):not([type=\"hidden\"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex=\"-1\"]),[contenteditable=\"true\"]";
    let mut out = Vec::new();
    if let Ok(list) = container.query_selector_all(SELECTOR) {
        for i in 0..list.length() {
            if let Some(node) = list.item(i) {
                if let Ok(el) = node.dyn_into::<HtmlElement>() {
                    if is_visible(&el) {
                        out.push(el);
                    }
                }
            }
        }
    }
    out
}

fn inert_background(container: &Element) -> Vec<HtmlElement> {
    let Some(document) = web_sys::window().and_then(|w| w.document()) else {
        return Vec::new();
    };
    let Some(body) = document.body() else {
        return Vec::new();
    };
    let mut inerted = Vec::new();
    let mut current: Option<Element> = Some(container.clone());
    while let Some(node) = current {
        if node.is_same_node(Some(&body)) {
            break;
        }
        let Some(parent) = node.parent_element() else {
            break;
        };
        let children = parent.children();
        for i in 0..children.length() {
            let Some(child) = children.item(i) else {
                continue;
            };
            if child.is_same_node(Some(&node)) {
                continue;
            }
            let tag = child.tag_name();
            if ["SCRIPT", "STYLE", "LINK", "META"].contains(&tag.as_str()) {
                continue;
            }
            if child.has_attribute("inert") {
                continue;
            }
            if child.class_list().contains("backdrop") {
                continue;
            }
            if child.class_list().contains("toast-stack") {
                continue;
            }
            if child.has_attribute("aria-live") {
                continue;
            }
            if child.query_selector("[aria-live]").ok().flatten().is_some() {
                continue;
            }
            let _ = child.set_attribute("inert", "");
            if let Ok(el) = child.dyn_into::<HtmlElement>() {
                inerted.push(el);
            }
        }
        current = Some(parent);
    }
    inerted
}

/// Focus trap, Escape routing, focus restore, inert background, scroll lock.
pub fn use_dialog_focus(
    open: Signal<bool>,
    node: NodeRef<leptos::html::Div>,
    on_close: Callback<()>,
    escape_enabled: Signal<bool>,
    initial_cancel: bool,
) {
    Effect::new(move |_| {
        if !open.get() {
            return;
        }
        let Some(container) = node.get() else {
            return;
        };
        let restore: Rc<RefCell<Option<HtmlElement>>> = Rc::new(RefCell::new(document_active()));
        let inerted = inert_background(&container);
        body_scroll_lock(true);
        let container_el: Element = container.clone().into();
        if let Some(document) = web_sys::window().and_then(|w| w.document()) {
            let container_for_key = container_el.clone();
            let cb = Closure::<dyn FnMut(KeyboardEvent)>::new(move |event: KeyboardEvent| {
                if event.key() == "Escape" && escape_enabled.get_untracked() {
                    event.stop_propagation();
                    on_close.run(());
                    return;
                }
                if event.key() != "Tab" {
                    return;
                }
                let nodes = focusable(&container_for_key);
                if nodes.is_empty() {
                    event.prevent_default();
                    return;
                }
                let first = nodes.first().unwrap();
                let last = nodes.last().unwrap();
                let current = document_active();
                let inside = current
                    .as_ref()
                    .map(|c| container_for_key.contains(Some(c)))
                    .unwrap_or(false);
                if event.shift_key() {
                    if !inside
                        || current
                            .as_ref()
                            .map(|c| c.is_same_node(Some(first)))
                            .unwrap_or(false)
                    {
                        event.prevent_default();
                        let _ = last.focus();
                    }
                } else if !inside
                    || current
                        .as_ref()
                        .map(|c| c.is_same_node(Some(last)))
                        .unwrap_or(false)
                {
                    event.prevent_default();
                    let _ = first.focus();
                }
            });
            let _ =
                document.add_event_listener_with_callback("keydown", cb.as_ref().unchecked_ref());
            let nodes = focusable(&container_el);
            let target = if initial_cancel {
                nodes
                    .iter()
                    .find(|el| {
                        el.get_attribute("data-dialog-initial-focus").as_deref() == Some("cancel")
                    })
                    .cloned()
            } else {
                None
            };
            let target = target
                .or_else(|| {
                    nodes
                        .iter()
                        .find(|el| {
                            let tag = el.tag_name();
                            tag == "INPUT" || tag == "SELECT" || tag == "TEXTAREA"
                        })
                        .cloned()
                })
                .or_else(|| nodes.first().cloned());
            if let Some(target) = target {
                let _ = target.focus();
            }
            on_cleanup_local(move || {
                let _ = document
                    .remove_event_listener_with_callback("keydown", cb.as_ref().unchecked_ref());
                drop(cb);
                for element in &inerted {
                    element.remove_attribute("inert").ok();
                }
                body_scroll_lock(false);
                if let Some(el) = restore.borrow_mut().take() {
                    if document
                        .body()
                        .map(|b| b.contains(Some(&el)))
                        .unwrap_or(false)
                    {
                        let _ = el.focus();
                    }
                }
            });
        }
    });
}

fn document_active() -> Option<HtmlElement> {
    web_sys::window()
        .and_then(|w| w.document())
        .and_then(|d| d.active_element())
        .and_then(|e| e.dyn_into::<HtmlElement>().ok())
}

/* ------------------------------------------------------------------ modal */

fn modal_width(size: &str) -> &'static str {
    match size {
        "sm" => "26rem",
        "lg" => "42rem",
        "xl" => "54rem",
        _ => "32rem",
    }
}

#[component]
pub fn Modal(
    #[prop(into)] open: Signal<bool>,
    on_close: Callback<()>,
    #[prop(into)] title: Signal<String>,
    #[prop(optional_no_strip)] description: Option<Signal<String>>,
    #[prop(default = "md")] size: &'static str,
    #[prop(optional_no_strip)] busy: Option<Signal<bool>>,
    #[prop(default = false)] initial_focus_cancel: bool,
    children: ChildrenFn,
    #[prop(optional_no_strip)] footer: Option<ChildrenFn>,
) -> impl IntoView {
    let card_ref = NodeRef::<leptos::html::Div>::new();
    let busy_sig = busy.unwrap_or_else(|| Signal::from(false));
    use_dialog_focus(
        open,
        card_ref,
        on_close,
        Signal::derive(move || !busy_sig.get()),
        initial_focus_cancel,
    );
    let width = modal_width(size);
    let children = children.clone();
    let footer = footer.clone();
    view! {
        {move || {
            if !open.get() { return None; }
            let children = children.clone();
            let footer = footer.clone();
            let description = description;
            let title_text = title.get();
            let title_attr = title_text.clone();
            let desc_text = description.as_ref().map(|d| d.get());
            let has_desc = desc_text.is_some();
            Some(view! {
                <div class="backdrop" aria-hidden="true"></div>
                <div class="modal" on:click=move |event: MouseEvent| {
                    let target = event.target().and_then(|t| t.dyn_into::<Element>().ok());
                    let current = event.current_target().and_then(|t| t.dyn_into::<Element>().ok());
                    let backdrop = target.as_ref().zip(current.as_ref()).map(|(a, b)| a.is_same_node(Some(b))).unwrap_or(false);
                    if backdrop && !busy_sig.get_untracked() { on_close.run(()); }
                }>
                    <div node_ref=card_ref class="modal-card" style=format!("max-width: {width}") role="dialog" aria-modal="true"
                        aria-label=title_attr aria-describedby=if has_desc { Some("modal-description") } else { None }>
                        <header class="flex items-start justify-between gap-4 border-b px-5 py-4" style="border-color: var(--border)">
                            <div class="min-w-0">
                                <h2 class="truncate text-[15px] font-semibold tracking-tight t-fg">{title_text}</h2>
                                {desc_text.map(|d| view! { <p id="modal-description" class="hint mt-1">{d}</p> })}
                            </div>
                            <button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label="Close" title="Close"
                                disabled=move || busy_sig.get()
                                on:click=move |_| on_close.run(())><Icon name="X" class="h-4 w-4"/></button>
                        </header>
                        <div class="scroll-thin max-h-[70vh] overflow-y-auto px-5 py-4">{children()}</div>
                        {footer.map(|f| view! {
                            <footer class="flex flex-wrap items-center justify-end gap-2 border-t px-5 py-3.5" style="border-color: var(--border)">{f()}</footer>
                        })}
                    </div>
                </div>
            })
        }}
    }
}

#[component]
pub fn Drawer(
    #[prop(into)] open: Signal<bool>,
    on_close: Callback<()>,
    #[prop(into)] title: Signal<String>,
    #[prop(optional_no_strip)] subtitle: Option<ChildrenFn>,
    children: ChildrenFn,
    #[prop(optional_no_strip)] footer: Option<ChildrenFn>,
) -> impl IntoView {
    let panel_ref = NodeRef::<leptos::html::Div>::new();
    use_dialog_focus(open, panel_ref, on_close, Signal::from(true), false);
    let children = children.clone();
    let footer = footer.clone();
    let subtitle = subtitle.clone();
    view! {
        {move || {
            if !open.get() { return None; }
            let children = children.clone(); let footer = footer.clone(); let subtitle = subtitle.clone();
            let title_text = title.get();
            let title_attr = title_text.clone();
            Some(view! {
                <div class="backdrop" aria-hidden="true" on:click=move |_| on_close.run(())></div>
                <div node_ref=panel_ref class="drawer" role="dialog" aria-modal="true" aria-label=title_attr>
                    <header class="flex items-start justify-between gap-4 border-b px-5 py-4" style="border-color: var(--border)">
                        <div class="min-w-0">
                            <h2 class="truncate text-[15px] font-semibold tracking-tight t-fg">{title_text}</h2>
                            {subtitle.as_ref().map(|s| view! { <div class="hint mt-0.5">{s()}</div> })}
                        </div>
                        <button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label="Close" title="Close" on:click=move |_| on_close.run(())><Icon name="X" class="h-4 w-4"/></button>
                    </header>
                    <div class="scroll-thin flex-1 overflow-y-auto px-5 py-4">{children()}</div>
                    {footer.map(|f| view! { <footer class="flex flex-wrap items-center justify-end gap-2 border-t px-5 py-3.5" style="border-color: var(--border)">{f()}</footer> })}
                </div>
            })
        }}
    }
}

#[component]
pub fn ConfirmDialog(
    #[prop(into)] open: Signal<bool>,
    #[prop(into)] title: Signal<String>,
    #[prop(into)] message: Signal<String>,
    #[prop(default = "Confirm")] confirm_label: &'static str,
    #[prop(default = "Cancel")] cancel_label: &'static str,
    #[prop(default = "danger")] tone: &'static str,
    #[prop(optional_no_strip)] loading: Option<Signal<bool>>,
    on_confirm: Callback<()>,
    on_cancel: Callback<()>,
) -> impl IntoView {
    let loading_sig = loading.unwrap_or_else(|| Signal::from(false));
    let confirm_variant = if tone == "danger" {
        "btn-danger"
    } else {
        "btn-primary"
    };
    view! {
        <Modal open=open on_close=on_cancel title=title size="sm"
            busy=Some(loading_sig) initial_focus_cancel=true
            footer=children_opt(move || view! {
                <button type="button" class="btn btn-ghost" data-dialog-initial-focus="cancel"
                    disabled=move || loading_sig.get() on:click=move |_| on_cancel.run(())>{cancel_label}</button>
                <button type="button" class=format!("btn {confirm_variant}") disabled=move || loading_sig.get()
                    on:click=move |_| on_confirm.run(())>
                    {move || if loading_sig.get() { view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }.into_any() } else { ().into_any() }}
                    {confirm_label}
                </button>
            })>
            <div class="text-[13px] leading-relaxed t-muted">{move || message.get()}</div>
        </Modal>
    }
}

/* --------------------------------------------------------------- buttons */

pub fn button_class(variant: &str, size: &str) -> String {
    let mut parts = vec!["btn".to_string(), format!("btn-{variant}")];
    match size {
        "sm" => parts.push("btn-sm".into()),
        "lg" => parts.push("btn-lg".into()),
        "icon" => parts.push("btn-icon".into()),
        _ => {}
    }
    parts.join(" ")
}

#[component]
pub fn Switch(
    #[prop(into)] checked: Signal<bool>,
    on_change: Callback<bool>,
    label: &'static str,
    #[prop(optional_no_strip)] description: Option<&'static str>,
    #[prop(optional_no_strip)] id: Option<&'static str>,
) -> impl IntoView {
    let button_id = id.unwrap_or("switch-control");
    let label_id = format!("{button_id}-label");
    let desc_id = format!("{button_id}-description");
    let desc = description.map(|s| s.to_string());
    view! {
        <button id=button_id type="button" role="switch" aria-checked=move || checked.get()
            aria-labelledby=label_id.clone() aria-describedby=desc.as_ref().map(|_| desc_id.clone())
            disabled=false on:click=move |_| on_change.run(!checked.get_untracked())
            class="flex w-full items-start justify-between gap-4 text-left disabled:cursor-not-allowed disabled:opacity-40">
            <span class="min-w-0">
                <span id=label_id.clone() class="block text-[13px] font-medium t-fg">{label}</span>
                {desc.clone().map(|d| view! { <span id=desc_id.clone() class="hint mt-0.5 block">{d}</span> })}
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
pub fn SegmentedControl(
    options: Vec<(String, String)>,
    #[prop(into)] value: Signal<String>,
    on_change: Callback<String>,
    aria_label: &'static str,
) -> impl IntoView {
    let options = Rc::new(options);
    view! {
        <div class="inline-flex items-center gap-0.5 rounded-lg border p-0.5" style="border-color: var(--border); background: var(--panel-2)"
            role="group" aria-label=aria_label>
            {options.iter().map(|(opt_value, label)| {
                let opt_value = opt_value.clone();
                let active = { let opt_value = opt_value.clone(); move || value.get() == opt_value };
                let click_value = opt_value.clone();
                let style = {
                    let opt_value = opt_value.clone();
                    move || {
                        let on = value.get() == opt_value;
                        format!("background: {}; color: {}; box-shadow: {};", if on { "var(--panel-strong)" } else { "transparent" }, if on { "var(--fg)" } else { "var(--fg-subtle)" }, if on { "0 1px 2px rgba(0,0,0,.12)" } else { "none" })
                    }
                };
                view! {
                    <button type="button" aria-pressed=active on:click=move |_| on_change.run(click_value.clone())
                        class="rounded-[0.4rem] px-2.5 py-1 text-[11.5px] font-medium transition-colors" style=style>
                        {label.clone()}
                    </button>
                }
            }).collect_view()}
        </div>
    }
}

/* -------------------------------------------------------------- copy/pills */

#[component]
pub fn CopyButton(
    value: String,
    #[prop(default = "Copy")] label: &'static str,
    #[prop(default = "sm")] size: &'static str,
    #[prop(optional)] on_result: Option<Callback<bool>>,
) -> impl IntoView {
    let copied = RwSignal::new(false);
    let failed = RwSignal::new(false);
    let toast = use_toast();
    let value_for_click = value.clone();
    let click = move |_| {
        let value = value_for_click.clone();
        let toast = toast;
        let on_result = on_result;
        spawn_local(async move {
            let ok = copy_text(&value).await;
            copied.set(ok);
            failed.set(!ok);
            if let Some(cb) = on_result {
                cb.run(ok);
            }
            if !ok {
                toast.error(
                    "Copy failed",
                    Some("Select the value and copy it manually before closing this dialog."),
                );
            }
            // Success feedback is transient; a failure stays visible until retry succeeds.
            if ok {
                if let Some(win) = web_sys::window() {
                    let reset = Closure::once_into_js(move || {
                        copied.set(false);
                    });
                    if let Ok(func) = reset.dyn_into::<js_sys::Function>() {
                        let _ =
                            win.set_timeout_with_callback_and_timeout_and_arguments_0(&func, 1600);
                    }
                }
            }
        });
    };
    let aria = move || {
        if copied.get() {
            "Copied".to_string()
        } else if failed.get() {
            "Copy failed — select and copy manually".to_string()
        } else {
            label.to_string()
        }
    };
    view! {
        <button type="button" class="btn btn-ghost btn-sm" on:click=click aria-label=aria title=aria>
            {move || if copied.get() {
                view! { <span style="color: var(--ok)"><Icon name="Check" class="h-3.5 w-3.5"/></span> }.into_any()
            } else if failed.get() {
                view! { <span style="color: var(--warn)"><Icon name="TriangleAlert" class="h-3.5 w-3.5"/></span> }.into_any()
            } else {
                view! { <Icon name="Copy" class="h-3.5 w-3.5"/> }.into_any()
            }}
            {if size == "md" { Some(view! { <span>{move || if copied.get() { "Copied".to_string() } else if failed.get() { "Copy failed".to_string() } else { label.to_string() }}</span> }) } else { None }}
        </button>
    }
}

#[component]
pub fn CopyableId(
    value: String,
    #[prop(default = 0)] truncate_at: usize,
    #[prop(optional)] class: &'static str,
) -> impl IntoView {
    let copied = RwSignal::new(false);
    let failed = RwSignal::new(false);
    let toast = use_toast();
    let display = if truncate_at > 0 && value.chars().count() > truncate_at {
        format!("{}…", value.chars().take(truncate_at).collect::<String>())
    } else {
        value.clone()
    };
    let click_value = value.clone();
    let click = move |_| {
        let value = click_value.clone();
        let toast = toast;
        spawn_local(async move {
            let ok = copy_text(&value).await;
            copied.set(ok);
            failed.set(!ok);
            if !ok {
                toast.error(
                    "Copy failed",
                    Some("Select the value and copy it manually."),
                );
            }
            if let Some(win) = web_sys::window() {
                let reset = Closure::once_into_js(move || {
                    copied.set(false);
                    failed.set(false);
                });
                if let Ok(func) = reset.dyn_into::<js_sys::Function>() {
                    let _ = win.set_timeout_with_callback_and_timeout_and_arguments_0(&func, 1600);
                }
            }
        });
    };
    let aria_value = value.clone();
    let aria = move || {
        if copied.get() {
            "Copied".to_string()
        } else if failed.get() {
            "Copy failed".to_string()
        } else {
            format!("Copy {aria_value}")
        }
    };
    view! {
        <span class=format!("copy-id inline-flex max-w-full items-center gap-1 {class}")>
            <code class="mono truncate t-fg" title=display.clone()>{display.clone()}</code>
            <button type="button" class="copy-btn flex-none rounded p-0.5 transition-opacity"
                style=move || format!("color: {};", if copied.get() { "var(--ok)" } else if failed.get() { "var(--warn)" } else { "var(--fg-subtle)" })
                aria-label=aria on:click=click>
                {move || if copied.get() { view! { <Icon name="Check" class="h-3 w-3"/> }.into_any() }
                    else if failed.get() { view! { <Icon name="TriangleAlert" class="h-3 w-3"/> }.into_any() }
                    else { view! { <Icon name="Copy" class="h-3 w-3"/> }.into_any() }}
            </button>
        </span>
    }
}

/* ------------------------------------------------------------- feedback */

#[component]
pub fn SkeletonTable(
    #[prop(default = 6)] rows: u32,
    #[prop(default = 5)] cols: u32,
) -> impl IntoView {
    let cols = cols.max(1);
    view! {
        <div class="p-4" role="status" aria-busy="true" aria-label="Loading">
            <span class="sr-only">"Loading…"</span>
            <div class="mb-3 flex gap-3">
                {(0..cols).map(|index| view! { <span class="skeleton block h-2.5 flex-1" style=if index == 0 { "max-width: 22%" } else { "" } aria-hidden="true"></span> }).collect_view()}
            </div>
            <div class="space-y-2.5">
                {(0..rows).map(|row| view! {
                    <div class="flex gap-3">
                        {(0..cols).map(|col| view! { <span class="skeleton block h-3 flex-1" style=format!("opacity: {}; {}", (1.0 - row as f64 * 0.1).max(0.1), if col == 0 { "max-width: 22%" } else { "" }) aria-hidden="true"></span> }).collect_view()}
                    </div>
                }).collect_view()}
            </div>
        </div>
    }
}

#[component]
pub fn ErrorNote(
    message: Signal<String>,
    #[prop(optional_no_strip)] on_retry: Option<Callback<()>>,
    #[prop(optional)] class: &'static str,
) -> impl IntoView {
    view! {
        <div class=format!("flex items-start gap-2.5 rounded-xl border px-3.5 py-3 {class}") style="border-color: var(--err-border); background: var(--err-bg)" role="alert">
            <span style="color: var(--err)"><Icon name="TriangleAlert" class="mt-0.5 h-4 w-4 flex-none"/></span>
            <div class="min-w-0 flex-1">
                <p class="text-[12.5px] font-medium" style="color: var(--err)">"Something went wrong"</p>
                <p class="mt-0.5 break-words text-[12px] t-muted">{move || message.get()}</p>
            </div>
            {on_retry.map(|retry| view! { <button type="button" class="btn btn-secondary btn-sm" on:click=move |_| retry.run(())>"Retry"</button> })}
        </div>
    }
}

#[component]
pub fn EmptyState(
    #[prop(into)] title: Signal<String>,
    #[prop(optional_no_strip)] description: Option<Signal<String>>,
    #[prop(optional_no_strip)] icon: Option<&'static str>,
    #[prop(optional_no_strip)] action: Option<ChildrenFn>,
) -> impl IntoView {
    view! {
        <div class="flex flex-col items-center justify-center px-6 py-14 text-center">
            {icon.map(|name| view! {
                <div class="mb-3 flex h-11 w-11 items-center justify-center rounded-xl border" style="border-color: var(--border); background: var(--panel-2); color: var(--fg-subtle)">
                    <Icon name=name class="h-5 w-5"/>
                </div>
            })}
            <p class="text-[13.5px] font-medium t-fg">{move || title.get()}</p>
            {description.map(|d| view! { <p class="hint mt-1 max-w-sm">{move || d.get()}</p> })}
            {action.map(|a| view! { <div class="mt-4">{a()}</div> })}
        </div>
    }
}

#[component]
pub fn InfoRow(
    label: &'static str,
    #[prop(optional)] mono: bool,
    children: Children,
) -> impl IntoView {
    view! {
        <div class="flex items-start justify-between gap-4 py-2">
            <span class="flex-none text-[12px] t-subtle">{label}</span>
            <span class=format!("min-w-0 break-words text-right text-[12.5px] t-fg {}", if mono { "mono" } else { "num" })>{children()}</span>
        </div>
    }
}

/* ------------------------------------------------------------------ cards */

#[component]
pub fn SectionCard(
    title: &'static str,
    #[prop(optional_no_strip)] description: Option<Signal<String>>,
    #[prop(optional_no_strip)] icon: Option<&'static str>,
    #[prop(optional_no_strip)] action: Option<ChildrenFn>,
    #[prop(optional)] class_name: &'static str,
    #[prop(default = "p-4")] body_class: &'static str,
    #[prop(optional_no_strip)] body_id: Option<&'static str>,
    children: ChildrenFn,
) -> impl IntoView {
    view! {
        <section class=format!("panel overflow-hidden {class_name}")>
            <header class="flex flex-wrap items-start justify-between gap-3 px-4 py-3.5" style="border-bottom: 1px solid var(--border)">
                <div class="flex min-w-0 items-start gap-2.5">
                    {icon.map(|name| view! { <span class="mt-0.5 t-subtle"><Icon name=name class="h-4 w-4"/></span> })}
                    <div class="min-w-0">
                        <h2 class="text-[13px] font-semibold tracking-tight t-fg">{title}</h2>
                        {description.map(|d| view! { <p class="hint mt-0.5">{move || d.get()}</p> })}
                    </div>
                </div>
                {action.map(|a| view! { <div class="flex flex-none items-center gap-1.5">{a()}</div> })}
            </header>
            <div id=body_id class=body_class>{children()}</div>
        </section>
    }
}

#[component]
pub fn PageHeader(
    eyebrow: &'static str,
    title: &'static str,
    description: &'static str,
    #[prop(optional_no_strip)] actions: Option<ChildrenFn>,
) -> impl IntoView {
    view! {
        <div class="mb-5 flex flex-wrap items-end justify-between gap-4">
            <div class="min-w-0">
                <p class="mb-1 text-[10.5px] font-semibold uppercase tracking-[0.14em] t-subtle">{eyebrow}</p>
                <h1 class="text-[22px] font-semibold tracking-[-0.03em] t-fg">{title}</h1>
                <p class="mt-1 max-w-2xl text-[13px] leading-relaxed t-muted">{description}</p>
            </div>
            {actions.map(|a| view! { <div class="flex flex-wrap items-center gap-2">{a()}</div> })}
        </div>
    }
}

#[component]
pub fn StatTile(
    label: &'static str,
    #[prop(into)] value: Signal<String>,
    #[prop(optional_no_strip)] tone: Option<&'static str>,
    #[prop(default = "text-[22px] font-semibold tracking-[-0.03em] num")] value_class: &'static str,
    #[prop(optional_no_strip)] hint: Option<Signal<String>>,
) -> impl IntoView {
    view! {
        <div class="panel p-4">
            <p class="text-[11px] font-medium uppercase tracking-[0.12em] t-subtle">{label}</p>
            <p class=format!("mt-1.5 {value_class}") style=tone.map(|t| format!("color: {t}"))>{move || value.get()}</p>
            {hint.map(|h| view! { <p class="hint mt-0.5 truncate">{move || h.get()}</p> })}
        </div>
    }
}

/* ------------------------------------------------------------ form inputs */

#[component]
pub fn PasswordInput(
    value: RwSignal<String>,
    #[prop(optional_no_strip)] id: Option<&'static str>,
    #[prop(optional_no_strip)] invalid: Option<Signal<bool>>,
    #[prop(optional_no_strip)] autocomplete: Option<&'static str>,
    #[prop(optional_no_strip)] placeholder: Option<&'static str>,
    #[prop(optional_no_strip)] on_enter: Option<Callback<()>>,
) -> impl IntoView {
    let visible = RwSignal::new(false);
    let invalid_sig = invalid.unwrap_or_else(|| Signal::from(false));
    let placeholder = placeholder.unwrap_or("••••••••");
    let autocomplete = autocomplete.unwrap_or("current-password");
    view! {
        <div class="relative">
            <input id=id type=move || if visible.get() { "text" } else { "password" }
                class="input pr-20" prop:value=move || value.get() autocomplete=autocomplete placeholder=placeholder
                aria-invalid=move || if invalid_sig.get() { Some("true") } else { None }
                on:input=move |ev| value.set(event_target_value(&ev))
                on:keydown=move |ev: KeyboardEvent| { if ev.key() == "Enter" { if let Some(cb) = on_enter { cb.run(()); } } }/>
            <button type="button" aria-label=move || if visible.get() { "Hide password" } else { "Show password" }
                aria-pressed=move || visible.get()
                class="absolute right-1.5 top-1/2 inline-flex -translate-y-1/2 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium t-subtle hover:t-fg"
                on:click=move |_| visible.update(|v| *v = !*v)>
                {move || if visible.get() { view! { <Icon name="EyeOff" class="h-3.5 w-3.5"/> }.into_any() } else { view! { <Icon name="Eye" class="h-3.5 w-3.5"/> }.into_any() }}
                {move || if visible.get() { "Hide" } else { "Show" }}
            </button>
        </div>
    }
}

/* -------------------------------------------------------------- pagination */

#[component]
pub fn Pagination(
    #[prop(into)] page: Signal<u32>,
    #[prop(into)] page_size: Signal<u32>,
    #[prop(into)] total: Signal<u64>,
    #[prop(optional_no_strip)] page_count: Option<Signal<u32>>,
    on_page_change: Callback<u32>,
    #[prop(optional_no_strip)] on_page_size_change: Option<Callback<u32>>,
    #[prop(default = vec![10, 25, 50, 100])] page_sizes: Vec<u32>,
) -> impl IntoView {
    let count =
        move || pagination_page_count(total.get(), page_size.get(), page_count.map(|c| c.get()));
    let from = move || {
        let total = total.get();
        if total == 0 {
            0
        } else {
            (page.get() - 1) as u64 * page_size.get() as u64 + 1
        }
    };
    let to = move || {
        let total = total.get();
        total.min(page.get() as u64 * page_size.get() as u64)
    };
    let sizes = move || page_size_options(&page_sizes, page_size.get());
    view! {
        <div class="flex flex-wrap items-center justify-between gap-3">
            <p class="text-[11.5px] t-subtle num">{move || { let total = total.get(); if total == 0 { "No results".to_string() } else { format!("{}–{} of {}", crate::format::format_number_f(from() as f64), crate::format::format_number_f(to() as f64), crate::format::format_number_f(total as f64)) } }}</p>
            <div class="flex items-center gap-1.5">
                {on_page_size_change.map(|change| view! {
                    <label class="mr-2 flex items-center gap-1.5 text-[11.5px] t-subtle">"Rows"
                        <select class="select !w-auto !py-1 !text-[11.5px]" prop:value=move || page_size.get().to_string() aria-label="Rows per page"
                            on:change=move |ev| { if let Ok(v) = event_target_value(&ev).parse::<u32>() { change.run(v); } }>
                            {move || sizes().into_iter().map(|s| view! { <option value=s.to_string()>{s.to_string()}</option> }).collect_view()}
                        </select>
                    </label>
                }.into_any()).unwrap_or_else(|| ().into_any())}
                <button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label="First page" title="First page" disabled=move || page.get() <= 1 on:click=move |_| on_page_change.run(1)><Icon name="ChevronsLeft" class="h-3.5 w-3.5"/></button>
                <button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label="Previous page" title="Previous page" disabled=move || page.get() <= 1 on:click=move |_| on_page_change.run(page.get().saturating_sub(1))><Icon name="ChevronLeft" class="h-3.5 w-3.5"/></button>
                <span class="px-1.5 text-[11.5px] t-muted num">{move || format!("{} / {}", page.get(), count())}</span>
                <button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label="Next page" title="Next page" disabled=move || page.get() >= count() on:click=move |_| on_page_change.run(page.get() + 1)><Icon name="ChevronRight" class="h-3.5 w-3.5"/></button>
                <button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label="Last page" title="Last page" disabled=move || page.get() >= count() on:click=move |_| on_page_change.run(count())><Icon name="ChevronsRight" class="h-3.5 w-3.5"/></button>
            </div>
        </div>
    }
}

/* --------------------------------------------------------------- relative */

#[component]
pub fn RelativeTime(
    ts: Option<f64>,
    #[prop(default = 30_000)] interval_ms: u32,
    #[prop(default = "—")] fallback: &'static str,
) -> impl IntoView {
    let now = now_signal(interval_ms);
    view! {
        {move || match ts {
            Some(ts) if ts != 0.0 => format_relative(Some(ts), now.get()),
            _ => fallback.to_string(),
        }}
    }
}

/* ---------------------------------------------------------- animated number */

fn prefers_reduced_motion() -> bool {
    web_sys::window()
        .and_then(|w| {
            w.match_media("(prefers-reduced-motion: reduce)")
                .ok()
                .flatten()
        })
        .map(|m| m.matches())
        .unwrap_or(false)
}

struct NumberAnimation {
    handle: Option<i32>,
    closure: Option<Closure<dyn FnMut()>>,
}

fn stop_number_animation(slot: &Rc<RefCell<Option<NumberAnimation>>>) {
    let Some(animation) = slot.borrow_mut().take() else {
        return;
    };
    if let Some(handle) = animation.handle {
        if let Some(win) = web_sys::window() {
            win.clear_interval_with_handle(handle);
        }
    }
    drop(animation.closure);
}

#[component]
pub fn AnimatedNumber(
    #[prop(into)] value: Signal<f64>,
    format: fn(f64) -> String,
    #[prop(optional_no_strip)] reset_key: Option<Signal<String>>,
) -> impl IntoView {
    let display = RwSignal::new(if prefers_reduced_motion() {
        value.get_untracked()
    } else {
        0.0
    });
    let last_reset = RwSignal::new(reset_key.map(|k| k.get_untracked()).unwrap_or_default());
    let animation: Rc<RefCell<Option<NumberAnimation>>> = Rc::new(RefCell::new(None));
    let generation = Rc::new(Cell::new(0u64));
    {
        let animation = animation.clone();
        on_cleanup_local(move || stop_number_animation(&animation));
    }
    Effect::new(move |_| {
        stop_number_animation(&animation);
        let target = value.get();
        let target = if target.is_finite() { target } else { 0.0 };
        let reset_now = reset_key.map(|k| k.get()).unwrap_or_default();
        let reset_changed = reset_now != last_reset.get_untracked();
        last_reset.set(reset_now);
        if reset_changed || prefers_reduced_motion() {
            display.set(target);
            return;
        }
        let from = display.get_untracked();
        if (from - target).abs() < 0.0001 {
            display.set(target);
            return;
        }
        let Some(win) = web_sys::window() else {
            display.set(target);
            return;
        };
        let next_generation = generation.get().wrapping_add(1);
        generation.set(next_generation);
        let started = crate::format::now_ms();
        let window_tick = win.clone();
        let animation_tick = animation.clone();
        let generation_tick = generation.clone();
        let tick = Closure::<dyn FnMut()>::new(move || {
            let progress = ((crate::format::now_ms() - started) / 750.0).min(1.0);
            let eased = 1.0 - (1.0 - progress).powi(3);
            let next = from + (target - from) * eased;
            if progress >= 1.0 {
                display.set(target);
                if let Some(anim) = animation_tick.borrow_mut().as_mut() {
                    if let Some(handle) = anim.handle.take() {
                        window_tick.clear_interval_with_handle(handle);
                    }
                }
                // Drop the callback after it returns: dropping a closure while it is
                // executing would free the wasm-bindgen trampoline still on the stack.
                let animation_drop = animation_tick.clone();
                let generation_drop = generation_tick.clone();
                let drop_cb = Closure::once_into_js(move || {
                    if generation_drop.get() != next_generation {
                        return;
                    }
                    if let Ok(mut slot) = animation_drop.try_borrow_mut() {
                        slot.take();
                    }
                });
                if let Ok(func) = drop_cb.dyn_into::<js_sys::Function>() {
                    if let Some(win) = web_sys::window() {
                        let _ = win.set_timeout_with_callback_and_timeout_and_arguments_0(&func, 0);
                    }
                }
            } else {
                display.set(next);
            }
        });
        if let Ok(h) = win.set_interval_with_callback_and_timeout_and_arguments_0(
            tick.as_ref().unchecked_ref(),
            16,
        ) {
            *animation.borrow_mut() = Some(NumberAnimation {
                handle: Some(h),
                closure: Some(tick),
            });
        }
    });
    view! { <span class="num">{move || format(display.get())}</span> }
}
