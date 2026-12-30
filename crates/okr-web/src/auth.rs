//! Dashboard auth session state and provider.

use crate::api::{self, ApiError};
use crate::types::SessionResponse;
use leptos::prelude::*;
use std::rc::Rc;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuthStatus {
    Loading,
    Authenticated,
    Anonymous,
    Unavailable,
}

#[derive(Clone, Copy)]
pub struct AuthCtx {
    pub status: RwSignal<AuthStatus>,
    pub session: RwSignal<Option<SessionResponse>>,
}
impl AuthCtx {
    pub fn refresh(self) {
        wasm_bindgen_futures::spawn_local(async move {
            refresh_auth(self).await;
        });
    }
    pub fn touch(self) {
        if self.status.get_untracked() == AuthStatus::Loading {
            self.status.set(AuthStatus::Authenticated);
        }
    }
}
pub fn use_auth() -> AuthCtx {
    expect_context::<AuthCtx>()
}

pub async fn refresh_auth(ctx: AuthCtx) {
    match api::session().await {
        Ok(next) => {
            if next.authenticated {
                ctx.status.set(AuthStatus::Authenticated);
                ctx.session.set(Some(next));
            } else {
                ctx.status.set(AuthStatus::Anonymous);
                ctx.session.set(None);
            }
        }
        Err(err) => {
            ctx.session.set(None);
            if err.status_zero_or_5xx() {
                ctx.status.set(AuthStatus::Unavailable);
            } else {
                ctx.status.set(AuthStatus::Anonymous);
            }
        }
    }
}

pub async fn login_auth(ctx: AuthCtx, password: &str) -> Result<(), ApiError> {
    api::login(password).await?;
    let next = api::session().await?;
    if !next.authenticated {
        ctx.status.set(AuthStatus::Anonymous);
        ctx.session.set(None);
        return Err(ApiError { message: "Signed in, but no session cookie was stored. Allow cookies for this site and try again.".into(), status: 0, code: Some("network_error".into()) });
    }
    ctx.status.set(AuthStatus::Authenticated);
    ctx.session.set(Some(next));
    Ok(())
}

pub async fn logout_auth(ctx: AuthCtx) -> Result<(), ApiError> {
    api::logout().await?;
    ctx.status.set(AuthStatus::Anonymous);
    ctx.session.set(None);
    Ok(())
}

#[component]
pub fn AuthProvider(children: Children) -> impl IntoView {
    let ctx = AuthCtx {
        status: RwSignal::new(AuthStatus::Loading),
        session: RwSignal::new(None),
    };
    provide_context(ctx);
    api::set_unauthorized_handler(Some(Rc::new(move || {
        ctx.status.set(AuthStatus::Anonymous);
        ctx.session.set(None);
    })));
    wasm_bindgen_futures::spawn_local(async move {
        refresh_auth(ctx).await;
    });
    children()
}
