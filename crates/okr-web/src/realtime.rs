//! SSE + fallback polling realtime state. Reconnects close the old stream, back off with
//! jitter, and poll /stats at 5s while the stream is unavailable.

use crate::api;
use crate::format::now_ms;
use crate::logic::{is_live_at, next_retry_delay};
use crate::state::{document_hidden, on_cleanup_local};
use crate::types::{LiveStats, RequestLog};
use leptos::prelude::*;
use serde_json::Value;
use std::cell::RefCell;
use std::rc::Rc;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::spawn_local;
use web_sys::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RealtimeMode {
    Off,
    Connecting,
    Sse,
    Poll,
}
impl RealtimeMode {
    pub fn label(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Connecting => "connecting",
            Self::Sse => "sse",
            Self::Poll => "poll",
        }
    }
}

#[derive(Clone, Copy)]
pub struct RealtimeCtx {
    pub mode: RwSignal<RealtimeMode>,
    pub stats: RwSignal<Option<LiveStats>>,
    pub feed: RwSignal<Vec<RequestLog>>,
}
impl RealtimeCtx {
    pub fn clear_feed(&self) {
        self.feed.set(Vec::new());
    }
    pub fn is_live(&self, now: f64) -> bool {
        self.mode.get() == RealtimeMode::Sse && is_live_at(self.stats.get().map(|s| s.at), now)
    }
}

#[derive(Default)]
struct RtInner {
    disposed: bool,
    source: Option<EventSource>,
    listeners: Vec<Closure<dyn FnMut(Event)>>,
    visibility: Option<Closure<dyn FnMut(Event)>>,
    retry_timer: Option<i32>,
    poll_timer: Option<i32>,
    poll_controller: Option<AbortController>,
    polling_wanted: bool,
    retry_attempt: u32,
    poll_in_flight: bool,
    poll_issued: u64,
    poll_newest: u64,
}

pub fn use_realtime(enabled: impl Fn() -> bool + 'static, poll_ms: u32) -> RealtimeCtx {
    let ctx = RealtimeCtx {
        mode: RwSignal::new(RealtimeMode::Off),
        stats: RwSignal::new(None),
        feed: RwSignal::new(Vec::new()),
    };
    Effect::new(move |_| {
        if !enabled() {
            ctx.mode.set(RealtimeMode::Off);
            ctx.stats.set(None);
            ctx.feed.set(Vec::new());
            return;
        }
        ctx.mode.set(RealtimeMode::Connecting);
        let inner: Rc<RefCell<RtInner>> = Rc::new(RefCell::new(RtInner::default()));
        // Visibility listener.
        if let Some(document) = web_sys::window().and_then(|w| w.document()) {
            let weak = Rc::downgrade(&inner);
            let callback = Closure::<dyn FnMut(Event)>::new(move |_| {
                if let Some(inner) = weak.upgrade() {
                    rt_visibility(inner, ctx, poll_ms);
                }
            });
            let _ = document.add_event_listener_with_callback(
                "visibilitychange",
                callback.as_ref().unchecked_ref(),
            );
            inner.borrow_mut().visibility = Some(callback);
        }
        rt_connect(inner.clone(), ctx, poll_ms);
        on_cleanup_local(move || {
            rt_dispose(inner.clone());
        });
    });
    ctx
}

fn rt_dispose(inner: Rc<RefCell<RtInner>>) {
    let (source, visibility, listeners) = {
        let mut st = inner.borrow_mut();
        st.disposed = true;
        if let Some(win) = web_sys::window() {
            if let Some(h) = st.retry_timer.take() {
                win.clear_timeout_with_handle(h);
            }
            if let Some(h) = st.poll_timer.take() {
                win.clear_timeout_with_handle(h);
            }
        }
        if let Some(ctrl) = st.poll_controller.take() {
            ctrl.abort();
        }
        (
            st.source.take(),
            st.visibility.take(),
            std::mem::take(&mut st.listeners),
        )
    };
    if let Some(source) = source {
        source.close();
    }
    if let Some(document) = web_sys::window().and_then(|w| w.document()) {
        if let Some(cb) = visibility.as_ref() {
            let _ = document.remove_event_listener_with_callback(
                "visibilitychange",
                cb.as_ref().unchecked_ref(),
            );
        }
    }
    drop(visibility);
    drop(listeners);
}

fn rt_set_mode(ctx: RealtimeCtx, mode: RealtimeMode) {
    if ctx.mode.get_untracked() != mode {
        ctx.mode.set(mode);
    }
}

fn rt_connect(inner: Rc<RefCell<RtInner>>, ctx: RealtimeCtx, poll_ms: u32) {
    if inner.borrow().disposed {
        return;
    }
    // Close a previously open stream before creating a new one.
    let previous = inner.borrow_mut().source.take();
    if let Some(previous) = previous {
        previous.close();
    }
    inner.borrow_mut().listeners.clear();
    if ctx.mode.get_untracked() != RealtimeMode::Sse {
        rt_set_mode(ctx, RealtimeMode::Connecting);
    }
    let init = EventSourceInit::new();
    init.set_with_credentials(true);
    let source = match EventSource::new_with_event_source_init_dict(&api::event_stream_url(), &init)
    {
        Ok(s) => s,
        Err(_) => {
            rt_start_polling(inner.clone(), ctx, poll_ms);
            rt_schedule_retry(inner, ctx, poll_ms);
            return;
        }
    };
    let weak = Rc::downgrade(&inner);
    let open = Closure::<dyn FnMut(Event)>::new(move |_| {
        if let Some(inner) = weak.upgrade() {
            if inner.borrow().disposed {
                return;
            }
            let mut st = inner.borrow_mut();
            st.retry_attempt = 0;
            st.polling_wanted = false;
            drop(st);
            rt_set_mode(ctx, RealtimeMode::Sse);
            rt_stop_polling(inner.clone());
            rt_abort_poll(inner);
        }
    });
    let weak = Rc::downgrade(&inner);
    let stats = Closure::<dyn FnMut(Event)>::new(move |ev: Event| {
        if let Some(inner) = weak.upgrade() {
            if inner.borrow().disposed {
                return;
            }
            let raw = ev
                .dyn_ref::<MessageEvent>()
                .and_then(|e| e.data().as_string())
                .unwrap_or_default();
            let Ok(payload) = serde_json::from_str::<Value>(&raw) else {
                return;
            };
            let num = |k: &str| payload.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0);
            ctx.stats.set(Some(LiveStats {
                active_requests: num("activeRequests") as u32,
                requests_last60s: num("requestsLast60s") as u64,
                errors_last60s: num("errorsLast60s") as u64,
                at: now_ms(),
            }));
        }
    });
    let weak = Rc::downgrade(&inner);
    let request_end = Closure::<dyn FnMut(Event)>::new(move |ev: Event| {
        if let Some(inner) = weak.upgrade() {
            if inner.borrow().disposed {
                return;
            }
            let raw = ev
                .dyn_ref::<MessageEvent>()
                .and_then(|e| e.data().as_string())
                .unwrap_or_default();
            let Ok(payload) = serde_json::from_str::<Value>(&raw) else {
                return;
            };
            let Some(log) = payload.get("log").cloned() else {
                return;
            };
            let Ok(log) = serde_json::from_value::<RequestLog>(log) else {
                return;
            };
            ctx.feed.update(|feed| {
                feed.insert(0, log);
                feed.truncate(60);
            });
        }
    });
    let weak = Rc::downgrade(&inner);
    let error = Closure::<dyn FnMut(Event)>::new(move |_| {
        if let Some(inner) = weak.upgrade() {
            if inner.borrow().disposed {
                return;
            }
            let stream = { inner.borrow_mut().source.take() };
            if let Some(stream) = stream {
                stream.close();
            }
            rt_start_polling(inner.clone(), ctx, poll_ms);
            rt_schedule_retry(inner, ctx, poll_ms);
        }
    });
    let _ = source.add_event_listener_with_callback("open", open.as_ref().unchecked_ref());
    let _ = source.add_event_listener_with_callback("stats", stats.as_ref().unchecked_ref());
    let _ = source
        .add_event_listener_with_callback("request:end", request_end.as_ref().unchecked_ref());
    let _ = source.add_event_listener_with_callback("error", error.as_ref().unchecked_ref());
    {
        let mut st = inner.borrow_mut();
        st.source = Some(source);
        st.listeners.push(open);
        st.listeners.push(stats);
        st.listeners.push(request_end);
        st.listeners.push(error);
    }
}

fn rt_schedule_retry(inner: Rc<RefCell<RtInner>>, ctx: RealtimeCtx, poll_ms: u32) {
    if inner.borrow().disposed || inner.borrow().retry_timer.is_some() {
        return;
    }
    let attempt = inner.borrow().retry_attempt;
    let delay = next_retry_delay(attempt, js_sys::Math::random());
    let Some(win) = web_sys::window() else {
        return;
    };
    let weak = Rc::downgrade(&inner);
    let cb = Closure::once_into_js(move || {
        if let Some(inner) = weak.upgrade() {
            if inner.borrow().disposed {
                return;
            }
            inner.borrow_mut().retry_timer = None;
            rt_connect(inner, ctx, poll_ms);
        }
    });
    if let Ok(func) = cb.dyn_into::<js_sys::Function>() {
        if let Ok(h) =
            win.set_timeout_with_callback_and_timeout_and_arguments_0(&func, delay as i32)
        {
            let mut st = inner.borrow_mut();
            st.retry_timer = Some(h);
            st.retry_attempt = st.retry_attempt.saturating_add(1);
        }
    }
}

fn rt_start_polling(inner: Rc<RefCell<RtInner>>, ctx: RealtimeCtx, poll_ms: u32) {
    if inner.borrow().disposed {
        return;
    }
    {
        let mut st = inner.borrow_mut();
        st.polling_wanted = true;
    }
    if ctx.mode.get_untracked() != RealtimeMode::Off {
        rt_set_mode(ctx, RealtimeMode::Poll);
    }
    if !document_hidden() {
        rt_poll_once(inner, ctx, poll_ms);
    }
}

fn rt_schedule_poll(inner: Rc<RefCell<RtInner>>, ctx: RealtimeCtx, poll_ms: u32) {
    let should = {
        let st = inner.borrow();
        !st.disposed && st.polling_wanted && st.poll_timer.is_none()
    };
    if !should || document_hidden() {
        return;
    }
    let Some(win) = web_sys::window() else {
        return;
    };
    let weak = Rc::downgrade(&inner);
    let cb = Closure::once_into_js(move || {
        if let Some(inner) = weak.upgrade() {
            inner.borrow_mut().poll_timer = None;
            rt_poll_once(inner, ctx, poll_ms);
        }
    });
    if let Ok(func) = cb.dyn_into::<js_sys::Function>() {
        if let Ok(h) =
            win.set_timeout_with_callback_and_timeout_and_arguments_0(&func, poll_ms as i32)
        {
            inner.borrow_mut().poll_timer = Some(h);
        }
    }
}

fn rt_stop_polling(inner: Rc<RefCell<RtInner>>) {
    let handle = inner.borrow_mut().poll_timer.take();
    if let Some(h) = handle {
        if let Some(win) = web_sys::window() {
            win.clear_timeout_with_handle(h);
        }
    }
}

fn rt_abort_poll(inner: Rc<RefCell<RtInner>>) {
    let ctrl = inner.borrow_mut().poll_controller.take();
    if let Some(ctrl) = ctrl {
        ctrl.abort();
    }
}

fn rt_poll_once(inner: Rc<RefCell<RtInner>>, ctx: RealtimeCtx, poll_ms: u32) {
    let (disposed, in_flight) = {
        let st = inner.borrow();
        (st.disposed, st.poll_in_flight)
    };
    if disposed {
        return;
    }
    if in_flight {
        rt_schedule_poll(inner, ctx, poll_ms);
        return;
    }
    let Some(controller) = AbortController::new().ok() else {
        return;
    };
    let token = {
        let mut st = inner.borrow_mut();
        st.poll_issued += 1;
        st.poll_in_flight = true;
        st.poll_controller = Some(controller.clone());
        st.poll_issued
    };
    let signal = controller.signal();
    let track = controller.clone();
    let weak = Rc::downgrade(&inner);
    spawn_local(async move {
        let result = api::stats("1h", Some(signal)).await;
        let aborted = track.signal().aborted();
        let Some(inner) = weak.upgrade() else {
            return;
        };
        if !aborted {
            if let Ok(data) = result {
                let mut accept = false;
                {
                    let mut st = inner.borrow_mut();
                    if token >= st.poll_newest {
                        st.poll_newest = token;
                        accept = true;
                    }
                }
                if accept && !inner.borrow().disposed {
                    let now = now_ms();
                    let requests = data.requests_last60s;
                    let errors = data.errors_last60s;
                    ctx.stats.set(Some(LiveStats {
                        active_requests: data.active_requests,
                        requests_last60s: requests,
                        errors_last60s: errors,
                        at: now,
                    }));
                    inner.borrow_mut().retry_attempt = 0;
                }
            }
        }
        let should_reschedule = {
            let mut st = inner.borrow_mut();
            if st
                .poll_controller
                .as_ref()
                .map(|c| c == &track)
                .unwrap_or(false)
            {
                st.poll_controller = None;
            }
            st.poll_in_flight = false;
            !st.disposed && st.polling_wanted
        };
        if should_reschedule {
            rt_schedule_poll(inner, ctx, poll_ms);
        }
    });
}

fn rt_visibility(inner: Rc<RefCell<RtInner>>, ctx: RealtimeCtx, poll_ms: u32) {
    let (disposed, wanted) = {
        let st = inner.borrow();
        (st.disposed, st.polling_wanted)
    };
    if disposed {
        return;
    }
    if document_hidden() {
        rt_stop_polling(inner);
    } else if wanted {
        rt_start_polling(inner, ctx, poll_ms);
    }
}

/// True when the dashboard recently observed traffic (used by the live indicator).
pub fn is_live(stats: Option<&LiveStats>, now: f64) -> bool {
    stats.map(|s| is_live_at(Some(s.at), now)).unwrap_or(false)
}
