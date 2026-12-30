//! Router, auth guards and root error boundary.

use crate::auth::{refresh_auth, use_auth, AuthStatus};
use crate::components::{BootScreen, Icon};
use crate::layout::{navigate_to, AmbientBackground, AppShell};
use crate::pages::{
    KeysPage, LoginPage, LogsPage, ModelsPage, OverviewPage, ProvidersPage, SettingsPage,
};
use leptos::prelude::*;
use leptos_router::components::{Outlet, ParentRoute, Route, Router, Routes};
use leptos_router::path;
use wasm_bindgen_futures::spawn_local;

const LOGIN_FROM_KEY: &str = "okr-login-from";

fn session_storage() -> Option<web_sys::Storage> {
    web_sys::window()?.session_storage().ok().flatten()
}

#[component]
fn GatewayUnavailable() -> impl IntoView {
    let auth = use_auth();
    let retrying = RwSignal::new(false);
    view! {
        <div class="relative flex min-h-screen items-center justify-center px-4 py-10">
            <AmbientBackground/>
            <div class="panel-solid enter relative z-10 w-full max-w-[26rem] p-5 text-center" role="alert">
                <div class="mx-auto mb-3 flex h-9 w-9 items-center justify-center rounded-xl border" style="border-color: var(--border); background: var(--panel-2); color: var(--fg-subtle)">
                    <Icon name="CircleAlert" class="h-4 w-4"/>
                </div>
                <p class="text-[14px] font-medium t-fg">"Cannot reach the gateway"</p>
                <p class="mt-1 text-[12px] t-muted">"The dashboard session could not be checked, so you have not been signed out. The gateway may be restarting — retry in a moment."</p>
                <button type="button" class="btn btn-primary mt-4" disabled=move || retrying.get()
                    on:click=move |_| {
                        if retrying.get_untracked() { return; }
                        retrying.set(true);
                        spawn_local(async move {
                            refresh_auth(auth).await;
                            retrying.set(false);
                        });
                    }>
                    {move || if retrying.get() { Some(view! { <Icon name="LoaderCircle" class="spin h-3.5 w-3.5"/> }) } else { None }}
                    "Retry"
                </button>
            </div>
        </div>
    }
}

#[component]
fn RootRedirect() -> impl IntoView {
    let auth = use_auth();
    Effect::new(move |_| match auth.status.get() {
        AuthStatus::Authenticated => navigate_to("/dashboard/overview", true),
        AuthStatus::Anonymous => navigate_to("/login", true),
        _ => {}
    });
    move || match auth.status.get() {
        AuthStatus::Unavailable => view! { <GatewayUnavailable/> }.into_any(),
        _ => view! { <BootScreen/> }.into_any(),
    }
}

#[component]
fn RedirectTo(#[prop(into)] to: String) -> impl IntoView {
    let target = to.clone();
    Effect::new(move |_| navigate_to(&target, true));
    view! { <BootScreen/> }
}
#[component]
fn ToOverview() -> impl IntoView {
    view! { <RedirectTo to="/dashboard/overview".to_string()/> }
}
#[component]
fn ToRoot() -> impl IntoView {
    view! { <RedirectTo to="/".to_string()/> }
}

/// The authenticated shell. Stores the intended path before redirecting to /login.
#[component]
fn DashboardLayout() -> impl IntoView {
    let auth = use_auth();
    let location = leptos_router::hooks::use_location();
    let pathname = location.pathname;
    let search = location.search;
    Effect::new(move |_| {
        if auth.status.get() == AuthStatus::Anonymous {
            let from = format!("{}{}", pathname.get_untracked(), search.get_untracked());
            if let Some(storage) = session_storage() {
                let _ = storage.set_item(LOGIN_FROM_KEY, &from);
            }
            navigate_to("/login", true);
        }
    });
    move || match auth.status.get() {
        AuthStatus::Loading | AuthStatus::Anonymous => view! { <BootScreen/> }.into_any(),
        AuthStatus::Unavailable => view! { <GatewayUnavailable/> }.into_any(),
        AuthStatus::Authenticated => view! {
            <AppShell><Outlet/></AppShell>
        }
        .into_any(),
    }
}

/// Session probe on /login: while loading show the boot screen; a valid session routes
/// back to the remembered destination.
#[component]
fn LoginRoute() -> impl IntoView {
    let auth = use_auth();
    Effect::new(move |_| {
        if auth.status.get() == AuthStatus::Authenticated {
            let target = session_storage()
                .and_then(|s| s.get_item(LOGIN_FROM_KEY).ok().flatten())
                .filter(|from| !from.is_empty() && from != "/login")
                .unwrap_or_else(|| "/dashboard/overview".into());
            if let Some(storage) = session_storage() {
                let _ = storage.remove_item(LOGIN_FROM_KEY);
            }
            navigate_to(&target, true);
        }
    });
    move || match auth.status.get() {
        AuthStatus::Loading => view! { <BootScreen/> }.into_any(),
        AuthStatus::Authenticated => view! { <BootScreen/> }.into_any(),
        AuthStatus::Unavailable => view! { <GatewayUnavailable/> }.into_any(),
        AuthStatus::Anonymous => view! { <LoginPage/> }.into_any(),
    }
}

#[component]
pub fn App() -> impl IntoView {
    view! {
        <crate::toast::ToastProvider>
            <crate::auth::AuthProvider>
                <ErrorBoundary fallback=move |_errors| view! {
                    <div class="flex min-h-screen items-center justify-center px-4 py-10">
                        <AmbientBackground/>
                        <div class="panel-solid w-full max-w-[32rem] p-5" role="alert" style="border-color: var(--err-border); background: var(--err-bg)">
                            <div class="flex items-start gap-2.5">
                                <span class="mt-0.5 flex h-8 w-8 flex-none items-center justify-center rounded-lg border" style="border-color: var(--err-border); background: var(--panel-2); color: var(--err)"><Icon name="TriangleAlert" class="h-4 w-4"/></span>
                                <div class="min-w-0">
                                    <p class="text-[13px] font-medium t-fg">"The dashboard hit an unexpected error"</p>
                                    <p class="hint mt-1 break-words">"A restore or render failure interrupted the dashboard. Reload to continue."</p>
                                </div>
                            </div>
                            <div class="mt-4 flex flex-wrap items-center gap-2">
                                <button type="button" class="btn btn-primary" on:click=move |_| { if let Some(w) = web_sys::window() { let _ = w.location().reload(); } }><Icon name="RefreshCw" class="h-4 w-4"/>"Reload dashboard"</button>
                                <a class="btn btn-secondary" href="/dashboard/overview">"Go to Overview"</a>
                            </div>
                        </div>
                    </div>
                }>
                    <Router>
                        <Routes fallback=|| view! { <ToRoot/> }>
                            <Route path=path!("/") view=RootRedirect/>
                            <Route path=path!("/login") view=LoginRoute/>
                            <ParentRoute path=path!("/dashboard") view=DashboardLayout>
                                <Route path=path!("") view=ToOverview/>
                                <Route path=path!("overview") view=OverviewPage/>
                                <Route path=path!("keys") view=KeysPage/>
                                <Route path=path!("providers") view=ProvidersPage/>
                                <Route path=path!("models") view=ModelsPage/>
                                <Route path=path!("logs") view=LogsPage/>
                                <Route path=path!("settings") view=SettingsPage/>
                                <Route path=path!("*any") view=ToOverview/>
                            </ParentRoute>
                            <Route path=path!("*any") view=ToRoot/>
                        </Routes>
                    </Router>
                </ErrorBoundary>
            </crate::auth::AuthProvider>
        </crate::toast::ToastProvider>
    }
}
