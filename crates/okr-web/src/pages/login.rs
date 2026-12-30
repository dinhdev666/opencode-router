//! Login page: password form, brute-force rate-limit copy and the session probe screen.

use crate::api::extract_error_message;
use crate::auth::{login_auth, use_auth, AuthStatus};
use crate::components::{BootScreen, Icon, PasswordInput};
use crate::layout::{AmbientBackground, ThemeToggle};
use crate::pages::{focus_by_id, schedule_after};
use crate::state::set_document_title;
use leptos::prelude::*;
use leptos_router::hooks::use_navigate;
use leptos_router::NavigateOptions;
use wasm_bindgen_futures::spawn_local;

const LOGIN_FROM_KEY: &str = "okr-login-from";

/// Reads the intended destination stored by the router guard without consuming it
/// (LoginRoute clears it once the authenticated redirect lands).
fn login_target() -> String {
    let Some(storage) = web_sys::window().and_then(|w| w.session_storage().ok().flatten()) else {
        return "/dashboard/overview".into();
    };
    let raw = storage
        .get_item(LOGIN_FROM_KEY)
        .ok()
        .flatten()
        .unwrap_or_default();
    if raw.is_empty() || raw == "/login" {
        "/dashboard/overview".into()
    } else {
        raw
    }
}

#[component]
pub fn LoginPage() -> impl IntoView {
    set_document_title("Sign in · OpenCode Router");
    let auth = use_auth();
    let navigate = use_navigate();
    Effect::new(move |_| focus_by_id("okr-password"));
    let password = RwSignal::new(String::new());
    let error = RwSignal::new(None::<String>);
    let submitting = RwSignal::new(false);
    let shake = RwSignal::new(false);

    let submit = Callback::new(move |_: ()| {
        if submitting.get_untracked() {
            return;
        }
        let pass = password.get_untracked();
        if pass.is_empty() {
            error.set(Some("Enter the dashboard password.".into()));
            shake.set(true);
            schedule_after(460, move || shake.set(false));
            return;
        }
        submitting.set(true);
        error.set(None);
        let target = login_target();
        let navigate = navigate.clone();
        spawn_local(async move {
            match login_auth(auth, &pass).await {
                Ok(()) => {
                    submitting.set(false);
                    navigate(
                        &target,
                        NavigateOptions {
                            replace: true,
                            ..Default::default()
                        },
                    );
                }
                Err(err) => {
                    let message = if err.status == 429 {
                        "Too many failed attempts. Try again in a few minutes.".to_string()
                    } else {
                        extract_error_message(&err)
                    };
                    error.set(Some(message));
                    shake.set(true);
                    schedule_after(460, move || shake.set(false));
                    password.set(String::new());
                    submitting.set(false);
                }
            }
        });
    });

    let form = move || {
        let error_value = error;
        view! {
            <div class="relative flex min-h-screen items-center justify-center px-4 py-10">
                <AmbientBackground/>
                <div class="absolute right-4 top-4 z-20"><ThemeToggle/></div>
                <div class=move || format!("relative z-10 w-full max-w-[26rem] {}", if shake.get() { "shake" } else { "" })>
                    <div class="mb-5 flex flex-col items-center text-center">
                        <img src="/apple-touch-icon-v3.png" alt="" width="44" height="44" class="mb-3 h-11 w-11 rounded-xl border"
                            style="border-color: var(--border-strong); box-shadow: var(--inset-hi)" aria-hidden="true"/>
                        <h1 class="text-[24px] font-semibold tracking-[-0.035em] t-fg">"OpenCode Router"</h1>
                        <p class="mt-1 text-[13px] t-muted">"Multi-provider LLM gateway control plane"</p>
                    </div>
                    <form class="panel-solid enter p-5" on:submit=move |ev: web_sys::SubmitEvent| { ev.prevent_default(); submit.run(()); }>
                        <div class="mb-4 flex items-center gap-2">
                            <span class="flex h-7 w-7 items-center justify-center rounded-lg border"
                                style="border-color: var(--border); background: var(--panel-2); color: var(--fg-subtle)">
                                <Icon name="Lock" class="h-3.5 w-3.5"/>
                            </span>
                            <div>
                                <p class="text-[13px] font-medium t-fg">"Dashboard sign in"</p>
                                <p class="hint">"Session cookie · 7 day lifetime"</p>
                            </div>
                        </div>
                        <div>
                            <div class="flex items-center justify-between gap-2">
                                <label class="label" for="okr-password">"Password"<span class="t-err">"*"</span></label>
                            </div>
                            <PasswordInput value=password id=Some("okr-password")
                                invalid=Some(Signal::derive(move || error_value.get().is_some()))
                                autocomplete=Some("current-password") on_enter=Some(submit)/>
                            {move || error_value.get().map(|text| view! {
                                <p id="okr-password-error" class="field-error mt-1" role="alert">{text}</p>
                            })}
                        </div>
                        <button type="submit" class="btn btn-primary btn-lg mt-4 w-full"
                            disabled=move || submitting.get() aria-busy=move || if submitting.get() { Some("true") } else { None }>
                            {move || if submitting.get() {
                                Some(view! { <Icon name="LoaderCircle" class="spin h-4 w-4"/> }.into_any())
                            } else {
                                Some(view! { <Icon name="ArrowRight" class="h-4 w-4"/> }.into_any())
                            }}
                            {move || if submitting.get() { "Signing in…" } else { "Sign in" }}
                        </button>
                        <p class="hint mt-3 flex items-start gap-1.5">
                            <span class="mt-0.5 flex-none"><Icon name="ShieldCheck" class="h-3.5 w-3.5"/></span>
                            "Sign in with the dashboard password from Settings. Failed attempts are rate limited per IP."
                        </p>
                    </form>
                    <p class="mt-4 text-center text-[11px] t-subtle">
                        "Dashboard at "<span class="mono">"/dashboard"</span>" · API at "<span class="mono">"/v1"</span>
                    </p>
                </div>
            </div>
        }
    };

    move || match auth.status.get() {
        AuthStatus::Loading => view! { <BootScreen/> }.into_any(),
        AuthStatus::Unavailable => view! { <BootScreen/> }.into_any(),
        AuthStatus::Authenticated => view! { <BootScreen/> }.into_any(),
        AuthStatus::Anonymous => form().into_any(),
    }
}
