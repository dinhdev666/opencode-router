//! Toast lifecycle: capped at four, per-tone lifetime, independent hover/focus pause.

use crate::components::Icon;
use crate::format::now_ms;
use leptos::prelude::*;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;

#[derive(Clone, Debug, PartialEq)]
pub struct ToastItem {
    pub id: u32,
    pub tone: String,
    pub title: String,
    pub message: Option<String>,
}

struct TimerEntry {
    timer: Option<i32>,
    expires_at: f64,
    remaining_ms: f64,
    lifetime_ms: f64,
    hovered: bool,
    focused: bool,
}

thread_local! {
    static NEXT_ID: Cell<u32> = const { Cell::new(1) };
    static TIMERS: RefCell<HashMap<u32, TimerEntry>> = RefCell::new(HashMap::new());
}

pub fn lifetime_for(tone: &str) -> f64 {
    match tone {
        "error" => 8_000.0,
        "warning" => 6_000.0,
        _ => 4_200.0,
    }
}

#[derive(Clone, Copy)]
pub struct ToastCtx {
    pub toasts: RwSignal<Vec<ToastItem>>,
}
impl ToastCtx {
    pub fn push(&self, tone: &str, title: &str, message: Option<&str>) {
        let id = NEXT_ID.with(|c| {
            let id = c.get();
            c.set(id.wrapping_add(1));
            id
        });
        let item = ToastItem {
            id,
            tone: tone.into(),
            title: title.into(),
            message: message.map(|s| s.to_string()),
        };
        let mut evicted: Vec<u32> = Vec::new();
        self.toasts.update(|current| {
            current.push(item);
            while current.len() > 4 {
                let old = current.remove(0);
                evicted.push(old.id);
            }
        });
        for old in evicted {
            clear_timer(old);
        }
        schedule_dismiss(*self, id, tone);
    }
    pub fn success(&self, title: &str, message: Option<&str>) {
        self.push("success", title, message);
    }
    pub fn error(&self, title: &str, message: Option<&str>) {
        self.push("error", title, message);
    }
    pub fn info(&self, title: &str, message: Option<&str>) {
        self.push("info", title, message);
    }
    pub fn warning(&self, title: &str, message: Option<&str>) {
        self.push("warning", title, message);
    }
    pub fn dismiss(&self, id: u32) {
        self.toasts.update(|current| current.retain(|t| t.id != id));
        clear_timer(id);
    }
    pub fn hold(&self, id: u32, source: &str, active: bool) {
        let mut pause = false;
        let mut resume = false;
        TIMERS.with(|timers| {
            let mut map = timers.borrow_mut();
            let Some(entry) = map.get_mut(&id) else {
                return;
            };
            if source == "hover" {
                entry.hovered = active;
            } else {
                entry.focused = active;
            }
            let paused = entry.hovered || entry.focused;
            if paused {
                pause = true;
            } else {
                resume = true;
            }
            if pause {
                if let Some(handle) = entry.timer.take() {
                    if let Some(window) = web_sys::window() {
                        window.clear_timeout_with_handle(handle);
                    }
                    entry.remaining_ms = (entry.expires_at - now_ms()).max(0.0);
                }
            }
        });
        if resume {
            let ctx = *self;
            resume_timer(ctx, id);
        }
    }
}
pub fn use_toast() -> ToastCtx {
    expect_context::<ToastCtx>()
}

fn clear_timer(id: u32) {
    TIMERS.with(|timers| {
        if let Some(mut entry) = timers.borrow_mut().remove(&id) {
            if let Some(handle) = entry.timer.take() {
                if let Some(window) = web_sys::window() {
                    window.clear_timeout_with_handle(handle);
                }
            }
        }
    });
}

fn schedule_dismiss(ctx: ToastCtx, id: u32, tone: &str) {
    let lifetime = lifetime_for(tone);
    let Some(window) = web_sys::window() else {
        return;
    };
    let cb = Closure::once_into_js(move || {
        ctx.dismiss(id);
    });
    let handle = cb.dyn_into::<js_sys::Function>().ok().and_then(|f| {
        window
            .set_timeout_with_callback_and_timeout_and_arguments_0(&f, lifetime as i32)
            .ok()
    });
    TIMERS.with(|timers| {
        timers.borrow_mut().insert(
            id,
            TimerEntry {
                timer: handle,
                expires_at: now_ms() + lifetime,
                remaining_ms: lifetime,
                lifetime_ms: lifetime,
                hovered: false,
                focused: false,
            },
        );
    });
}

fn resume_timer(ctx: ToastCtx, id: u32) {
    let mut data: Option<(f64, f64)> = None;
    TIMERS.with(|timers| {
        let mut map = timers.borrow_mut();
        let Some(entry) = map.get_mut(&id) else {
            return;
        };
        if entry.timer.is_some() || entry.hovered || entry.focused {
            return;
        }
        let remaining = if entry.remaining_ms > 0.0 {
            entry.remaining_ms
        } else {
            entry.lifetime_ms
        };
        entry.expires_at = now_ms() + remaining;
        data = Some((remaining, entry.expires_at));
    });
    let Some((remaining, _)) = data else {
        return;
    };
    let Some(window) = web_sys::window() else {
        return;
    };
    let cb = Closure::once_into_js(move || {
        ctx.dismiss(id);
    });
    let handle = cb.dyn_into::<js_sys::Function>().ok().and_then(|f| {
        window
            .set_timeout_with_callback_and_timeout_and_arguments_0(&f, remaining.max(1.0) as i32)
            .ok()
    });
    TIMERS.with(|timers| {
        if let Some(entry) = timers.borrow_mut().get_mut(&id) {
            entry.timer = handle;
        }
    });
}

#[component]
pub fn ToastProvider(children: Children) -> impl IntoView {
    let ctx = ToastCtx {
        toasts: RwSignal::new(Vec::new()),
    };
    provide_context(ctx);
    let stack = view! {
        <div class="toast-stack" role="region" aria-live="polite" aria-label="Notifications">
            {move || ctx.toasts.get().into_iter().map(|toast| {
                let id = toast.id;
                let tone = toast.tone.clone();
                let icon = match tone.as_str() {
                    "success" => view! { <span style="color: var(--ok)"><Icon name="CircleCheck" class="h-4 w-4"/></span> }.into_any(),
                    "error" => view! { <span style="color: var(--err)"><Icon name="CircleX" class="h-4 w-4"/></span> }.into_any(),
                    "warning" => view! { <span style="color: var(--warn)"><Icon name="TriangleAlert" class="h-4 w-4"/></span> }.into_any(),
                    _ => view! { <span style="color: var(--fg-muted)"><Icon name="Info" class="h-4 w-4"/></span> }.into_any(),
                };
                view! {
                    <div class="toast" role="status"
                        on:mouseenter=move |_| ctx.hold(id, "hover", true)
                        on:mouseleave=move |_| ctx.hold(id, "hover", false)
                        on:focus=move |_| ctx.hold(id, "focus", true)
                        on:blur=move |ev: web_sys::FocusEvent| {
                            let current = ev.current_target().and_then(|t| t.dyn_into::<web_sys::Node>().ok());
                            let related = ev.related_target().and_then(|t| t.dyn_into::<web_sys::Node>().ok());
                            let inside = match (current, related) { (Some(c), Some(r)) => c.contains(Some(&r)), _ => false };
                            if !inside { ctx.hold(id, "focus", false); }
                        }
                    >
                        <span class="mt-0.5 flex-none">{icon}</span>
                        <div class="min-w-0 flex-1">
                            <p class="text-[12.5px] font-medium leading-snug t-fg">{toast.title.clone()}</p>
                            {toast.message.clone().map(|message| view! { <p class="mt-0.5 text-[11.5px] leading-snug t-muted">{message}</p> })}
                        </div>
                        <button type="button" aria-label="Dismiss notification" class="flex-none rounded p-0.5 t-subtle hover:t-fg"
                            on:click=move |_| ctx.dismiss(id)>
                            <Icon name="X" class="h-3.5 w-3.5"/>
                        </button>
                    </div>
                }
            }).collect_view()}
        </div>
    };
    (children(), stack)
}
