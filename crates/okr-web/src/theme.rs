//! Tri-state theme preference (system / light / dark) and the `okr-theme` storage key.

use leptos::prelude::*;
use std::cell::RefCell;
use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;
use web_sys::*;

pub const THEME_STORAGE_KEY: &str = "okr-theme";

#[derive(Default)]
struct ThemeState {
    preference: Option<RwSignal<String>>,
    theme: Option<RwSignal<String>>,
    handles: Vec<Closure<dyn FnMut(Event)>>,
    media: Option<MediaListener>,
}
type MediaListener = (MediaQueryList, Closure<dyn FnMut(Event)>);
thread_local! { static STATE: RefCell<ThemeState> = RefCell::new(ThemeState::default()); }

fn ensure() -> (RwSignal<String>, RwSignal<String>) {
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        let pref = *st
            .preference
            .get_or_insert_with(|| RwSignal::new("system".to_string()));
        let theme = *st
            .theme
            .get_or_insert_with(|| RwSignal::new("dark".to_string()));
        (pref, theme)
    })
}
pub fn theme_preference() -> RwSignal<String> {
    ensure().0
}
pub fn theme_current() -> RwSignal<String> {
    ensure().1
}

fn stored() -> Option<String> {
    let win = web_sys::window()?;
    let storage = win.local_storage().ok().flatten()?;
    match storage
        .get_item(THEME_STORAGE_KEY)
        .ok()
        .flatten()
        .as_deref()
    {
        Some("light") => Some("light".into()),
        Some("dark") => Some("dark".into()),
        Some("system") => Some("system".into()),
        _ => None,
    }
}
fn system_theme() -> &'static str {
    match web_sys::window() {
        Some(w) => match w.match_media("(prefers-color-scheme: light)") {
            Ok(Some(m)) if m.matches() => "light",
            _ => "dark",
        },
        None => "dark",
    }
}
fn resolve(preference: &str) -> &'static str {
    match preference {
        "light" => "light",
        "dark" => "dark",
        _ => system_theme(),
    }
}

fn detach_media(st: &mut ThemeState) {
    if let Some((media, callback)) = st.media.take() {
        let _ =
            media.remove_event_listener_with_callback("change", callback.as_ref().unchecked_ref());
    }
}

/// Follow `prefers-color-scheme` only while the operator has not chosen a fixed theme.
fn sync_media_listener(st: &mut ThemeState, preference: &str) {
    if preference != "system" {
        detach_media(st);
        return;
    }
    if st.media.is_some() {
        return;
    }
    let Some(win) = web_sys::window() else {
        return;
    };
    let Ok(Some(media)) = win.match_media("(prefers-color-scheme: light)") else {
        return;
    };
    let callback = Closure::<dyn FnMut(Event)>::new(move |_| {
        let (preference, _) = ensure();
        if preference.get_untracked() == "system" {
            apply(resolve("system"), None);
        }
    });
    let _ = media.add_event_listener_with_callback("change", callback.as_ref().unchecked_ref());
    st.media = Some((media, callback));
}

fn apply(theme: &str, persist: Option<&str>) {
    let Some(win) = web_sys::window() else {
        return;
    };
    let Some(document) = win.document() else {
        return;
    };
    if let Some(root) = document.document_element() {
        let class_list = root.class_list();
        if theme == "dark" {
            let _ = class_list.add_1("dark");
        } else {
            let _ = class_list.remove_1("dark");
        }
        let _ = root.set_attribute("data-theme", theme);
    }
    if let Some(meta) = document
        .query_selector("meta[name=\"theme-color\"]")
        .ok()
        .flatten()
    {
        let _ = meta.set_attribute(
            "content",
            if theme == "dark" {
                "#07070a"
            } else {
                "#f4f4f5"
            },
        );
    }
    if let Some(pref) = persist {
        if let Ok(Some(storage)) = win.local_storage() {
            let _ = storage.set_item(THEME_STORAGE_KEY, pref);
        }
    }
    let (pref, current) = ensure();
    if let Some(p) = persist {
        pref.set(p.to_string());
    }
    current.set(theme.to_string());
    let preference = pref.get_untracked();
    STATE.with(|cell| sync_media_listener(&mut cell.borrow_mut(), &preference));
}

pub fn set_theme_preference(preference: &str) {
    let pref = match preference {
        "light" => "light",
        "dark" => "dark",
        _ => "system",
    };
    apply(resolve(pref), Some(pref));
}

/// Called once before mount. Never persists a preference; an unchosen install keeps
/// following the OS until the operator picks one.
pub fn init_theme() {
    let Some(win) = web_sys::window() else {
        return;
    };
    let pref = stored().unwrap_or_else(|| "system".into());
    let (pref_signal, _) = ensure();
    pref_signal.set(pref.clone());
    apply(resolve(&pref), None);

    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        for handle in st.handles.drain(..) {
            drop(handle);
        }
        detach_media(&mut st);
        let storage_cb = Closure::<dyn FnMut(Event)>::new(move |event: Event| {
            let key = event.dyn_ref::<StorageEvent>().and_then(|e| e.key());
            if key.as_deref() == Some(THEME_STORAGE_KEY) {
                let pref = stored().unwrap_or_else(|| "system".into());
                let (pref_signal, _) = ensure();
                pref_signal.set(pref.clone());
                apply(resolve(&pref), None);
            }
        });
        let win_for_listener = win.clone();
        let _ = win_for_listener
            .add_event_listener_with_callback("storage", storage_cb.as_ref().unchecked_ref());
        st.handles.push(storage_cb);
    });
    STATE.with(|cell| sync_media_listener(&mut cell.borrow_mut(), &pref));
}
