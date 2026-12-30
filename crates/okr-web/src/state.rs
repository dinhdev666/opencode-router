//! CSR runtime helpers: resources with abort/stale/poll support, shared clocks,
//! visibility, debouncing, clipboard and listener lifecycle.

use crate::api::ApiError;
use leptos::prelude::*;
use std::cell::{Cell, RefCell};
use std::future::Future;
use std::rc::Rc;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{spawn_local, JsFuture};
use web_sys::*;

/// Owner cleanup that allows local (!Send) wasm handles. We only run on the UI thread.
pub fn on_cleanup_local(f: impl FnOnce() + 'static) {
    let f = send_wrapper::SendWrapper::new(f);
    on_cleanup(move || {
        f.take()();
    });
}

/* --------------------------------------------------------------- resources */

pub struct Resource<T: Clone + Send + Sync + 'static> {
    pub data: RwSignal<Option<T>>,
    pub error: RwSignal<Option<String>>,
    pub error_key: RwSignal<Option<String>>,
    pub loaded_key: RwSignal<Option<String>>,
    pub loading: RwSignal<bool>,
    pub refreshing: RwSignal<bool>,
    pub nonce: RwSignal<u32>,
    pub in_flight: RwSignal<bool>,
}
impl<T: Clone + Send + Sync + 'static> Clone for Resource<T> {
    fn clone(&self) -> Self {
        *self
    }
}
impl<T: Clone + Send + Sync + 'static> Copy for Resource<T> {}
impl<T: Clone + Send + Sync + 'static> Resource<T> {
    pub fn new() -> Self {
        Self {
            data: RwSignal::new(None),
            error: RwSignal::new(None),
            error_key: RwSignal::new(None),
            loaded_key: RwSignal::new(None),
            loading: RwSignal::new(false),
            refreshing: RwSignal::new(false),
            nonce: RwSignal::new(0),
            in_flight: RwSignal::new(false),
        }
    }
    pub fn refresh(&self) {
        self.nonce.update(|n| *n = n.wrapping_add(1));
    }
    pub fn loading_exposed(&self) -> bool {
        self.loading.get() || (self.refreshing.get() && self.data.get().is_none())
    }
    pub fn stale(&self, key: &str) -> bool {
        self.data.get().is_some() && self.loaded_key.get().as_deref() != Some(key)
    }
    pub fn error_for(&self, key: &str) -> Option<String> {
        if self.error_key.get().as_deref() == Some(key) {
            self.error.get()
        } else {
            None
        }
    }
}
impl<T: Clone + Send + Sync + 'static> Default for Resource<T> {
    fn default() -> Self {
        Self::new()
    }
}

/// Loads a resource whenever key, enabled or refresh() changes, aborting the previous
/// request. Stale payloads stay in the signal but consumers hide them via stale().
pub fn load_resource<T, Fut, F, K, E>(res: Resource<T>, key: K, enabled: E, loader: F)
where
    T: Clone + Send + Sync + 'static,
    Fut: Future<Output = Result<T, ApiError>> + 'static,
    F: Fn(Option<AbortSignal>) -> Fut + 'static,
    K: Fn() -> String + 'static,
    E: Fn() -> bool + 'static,
{
    let loader = Rc::new(loader);
    Effect::new(move |_| {
        let enabled_now = enabled();
        let _nonce = res.nonce.get();
        if !enabled_now {
            res.loading.set(false);
            res.refreshing.set(false);
            res.error.set(None);
            res.error_key.set(None);
            res.in_flight.set(false);
            return;
        }
        let key_now = key();
        let controller = AbortController::new().ok();
        let signal = controller.as_ref().map(|c| c.signal());
        let has_data = res.data.get_untracked().is_some();
        res.in_flight.set(true);
        if has_data {
            res.refreshing.set(true);
        } else {
            res.loading.set(true);
        }
        res.error.set(None);
        res.error_key.set(None);
        let abort_controller = controller.clone();
        on_cleanup_local(move || {
            if let Some(c) = abort_controller {
                c.abort();
            }
            res.in_flight.set(false);
        });
        let loader = loader.clone();
        spawn_local(async move {
            let result = loader(signal).await;
            let aborted = controller
                .as_ref()
                .map(|c| c.signal().aborted())
                .unwrap_or(false);
            if aborted {
                return;
            }
            match result {
                Ok(value) => {
                    res.data.set(Some(value));
                    res.loaded_key.set(Some(key_now));
                    res.error.set(None);
                    res.error_key.set(None);
                }
                Err(err) => {
                    res.error.set(Some(err.message));
                    res.error_key.set(Some(key_now));
                }
            }
            res.loading.set(false);
            res.refreshing.set(false);
            res.in_flight.set(false);
        });
    });
}

pub fn poll_resource<T: Clone + Send + Sync + 'static>(
    res: Resource<T>,
    enabled: impl Fn() -> Option<u32> + 'static,
) {
    use_interval(enabled, move || {
        if !res.in_flight.get_untracked() {
            res.refresh();
        }
    });
}

/* ----------------------------------------------------------------- timers */

#[derive(Default)]
struct Clocks {
    fine: Option<RwSignal<f64>>,
    coarse: Option<RwSignal<f64>>,
    visible: Option<RwSignal<bool>>,
}
thread_local! { static CLOCKS: RefCell<Clocks> = RefCell::new(Clocks::default()); }
fn ensure_clocks() -> Clocks {
    CLOCKS.with(|cell| {
        let mut st = cell.borrow_mut();
        if st.fine.is_none() {
            let fine = RwSignal::new(crate::format::now_ms());
            let coarse = RwSignal::new(crate::format::now_ms());
            let visible = RwSignal::new(!document_hidden());
            st.fine = Some(fine);
            st.coarse = Some(coarse);
            st.visible = Some(visible);
            if let Some(win) = web_sys::window() {
                if let Some(document) = win.document() {
                    let cb = Closure::<dyn FnMut()>::new(move || {
                        fine.set(crate::format::now_ms());
                    });
                    if let Ok(_h) = win.set_interval_with_callback_and_timeout_and_arguments_0(
                        cb.as_ref().unchecked_ref(),
                        1000,
                    ) {
                        std::mem::forget(cb);
                    }
                    let coarse_cb = Closure::<dyn FnMut()>::new(move || {
                        coarse.set(crate::format::now_ms());
                    });
                    if let Ok(_h) = win.set_interval_with_callback_and_timeout_and_arguments_0(
                        coarse_cb.as_ref().unchecked_ref(),
                        30_000,
                    ) {
                        std::mem::forget(coarse_cb);
                    }
                    let visible_cb = Closure::<dyn FnMut(Event)>::new(move |_| {
                        visible.set(!document_hidden());
                    });
                    let _ = document.add_event_listener_with_callback(
                        "visibilitychange",
                        visible_cb.as_ref().unchecked_ref(),
                    );
                    std::mem::forget(visible_cb);
                }
            }
        }
        Clocks {
            fine: st.fine,
            coarse: st.coarse,
            visible: st.visible,
        }
    })
}
pub fn now_signal(interval_ms: u32) -> RwSignal<f64> {
    let clocks = ensure_clocks();
    if interval_ms > 0 && interval_ms <= 1000 {
        clocks.fine.unwrap()
    } else {
        clocks.coarse.unwrap()
    }
}
pub fn visible_signal() -> RwSignal<bool> {
    ensure_clocks().visible.unwrap()
}
pub fn document_hidden() -> bool {
    web_sys::window()
        .and_then(|w| w.document())
        .map(|d| d.hidden())
        .unwrap_or(false)
}
pub fn now() -> f64 {
    crate::format::now_ms()
}

/// Interval that pauses while the tab is hidden and fires once on return.
pub fn use_interval<F>(ms: impl Fn() -> Option<u32> + 'static, callback: F)
where
    F: Fn() + 'static,
{
    let callback = Rc::new(callback);
    Effect::new(move |_| {
        let Some(interval_ms) = ms() else {
            return;
        };
        let Some(win) = web_sys::window() else {
            return;
        };
        let Some(document) = win.document() else {
            return;
        };
        let callback: Rc<dyn Fn()> = callback.clone();
        let handle: Rc<Cell<Option<i32>>> = Rc::new(Cell::new(None));
        let slot: IntervalClosure = Rc::new(RefCell::new(None));
        let start: Rc<dyn Fn()> = {
            let win = win.clone();
            let document = document.clone();
            let callback = callback.clone();
            let handle = handle.clone();
            let slot = slot.clone();
            Rc::new(move || {
                if handle.get().is_some() || document.hidden() {
                    return;
                }
                let callback = callback.clone();
                let document = document.clone();
                let closure = Closure::<dyn FnMut()>::new(move || {
                    if !document.hidden() {
                        callback();
                    }
                });
                if let Ok(h) = win.set_interval_with_callback_and_timeout_and_arguments_0(
                    closure.as_ref().unchecked_ref(),
                    interval_ms as i32,
                ) {
                    handle.set(Some(h));
                    *slot.borrow_mut() = Some(closure);
                }
            })
        };
        let stop: Rc<dyn Fn()> = {
            let win = win.clone();
            let handle = handle.clone();
            let slot = slot.clone();
            Rc::new(move || {
                if let Some(h) = handle.take() {
                    win.clear_interval_with_handle(h);
                }
                *slot.borrow_mut() = None;
            })
        };
        let visibility = {
            let start = start.clone();
            let stop = stop.clone();
            let callback = callback.clone();
            let document = document.clone();
            Closure::<dyn FnMut(Event)>::new(move |_| {
                if document.hidden() {
                    stop();
                } else {
                    start();
                    callback();
                }
            })
        };
        let _ = document.add_event_listener_with_callback(
            "visibilitychange",
            visibility.as_ref().unchecked_ref(),
        );
        start();
        on_cleanup_local(move || {
            let _ = document.remove_event_listener_with_callback(
                "visibilitychange",
                visibility.as_ref().unchecked_ref(),
            );
            stop();
            drop(visibility);
        });
    });
}

type IntervalClosure = Rc<RefCell<Option<Closure<dyn FnMut()>>>>;

pub fn debounced(value: Signal<String>, delay_ms: u32) -> RwSignal<String> {
    let out = RwSignal::new(value.get_untracked());
    Effect::new(move |_| {
        let next = value.get();
        let Some(win) = web_sys::window() else {
            out.set(next);
            return;
        };
        let handle: Rc<Cell<Option<i32>>> = Rc::new(Cell::new(None));
        let cb = Closure::once_into_js(move || {
            out.set(next);
        });
        if let Ok(func) = cb.dyn_into::<js_sys::Function>() {
            if let Ok(h) =
                win.set_timeout_with_callback_and_timeout_and_arguments_0(&func, delay_ms as i32)
            {
                handle.set(Some(h));
            }
        }
        let window_cleanup = win.clone();
        on_cleanup_local(move || {
            if let Some(h) = handle.take() {
                window_cleanup.clear_timeout_with_handle(h);
            }
        });
    });
    out
}

pub fn set_document_title(title: &str) {
    if let Some(document) = web_sys::window().and_then(|w| w.document()) {
        document.set_title(title);
    }
}

/* -------------------------------------------------------------- clipboard */

fn legacy_copy(text: &str) -> bool {
    let Some(win) = web_sys::window() else {
        return false;
    };
    let Some(document) = win.document() else {
        return false;
    };
    let Ok(element) = document.create_element("textarea") else {
        return false;
    };
    let Ok(area) = element.dyn_into::<HtmlTextAreaElement>() else {
        return false;
    };
    area.set_value(text);
    let _ = area.set_attribute("readonly", "");
    let style = web_sys::HtmlElement::style(&area);
    let _ = style.set_property("position", "fixed");
    let _ = style.set_property("top", "0");
    let _ = style.set_property("opacity", "0");
    if let Some(body) = document.body() {
        let _ = body.append_child(&area);
    }
    area.select();
    let _ = area.set_selection_range(0, text.encode_utf16().count() as u32);
    let mut ok = false;
    if let Ok(func_value) = js_sys::Reflect::get(&document, &JsValue::from_str("execCommand")) {
        if let Ok(func) = func_value.dyn_into::<js_sys::Function>() {
            if let Ok(result) = func.call1(&document, &JsValue::from_str("copy")) {
                ok = result.as_bool().unwrap_or(false);
            }
        }
    }
    area.remove();
    ok
}

pub async fn copy_text(text: &str) -> bool {
    if let Some(win) = web_sys::window() {
        let navigator = win.navigator();
        if let Ok(clipboard) = js_sys::Reflect::get(&navigator, &JsValue::from_str("clipboard")) {
            if !clipboard.is_undefined() && !clipboard.is_null() {
                if let Ok(write) = js_sys::Reflect::get(&clipboard, &JsValue::from_str("writeText"))
                {
                    if let Ok(func) = write.dyn_into::<js_sys::Function>() {
                        if let Ok(promise) = func.call1(&clipboard, &JsValue::from_str(text)) {
                            if let Ok(promise) = promise.dyn_into::<js_sys::Promise>() {
                                if JsFuture::from(promise).await.is_ok() {
                                    return true;
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    legacy_copy(text)
}
