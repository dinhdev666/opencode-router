//! Single source of truth for gateway readiness, shared SSE and live feed.

use crate::api::{self, suspended_signal};
use crate::auth::{use_auth, AuthStatus};
use crate::realtime::{use_realtime, RealtimeCtx};
use crate::state::{load_resource, poll_resource, Resource};
use crate::types::Bootstrap;
use leptos::prelude::*;

#[derive(Clone, Copy)]
pub struct ReadinessCtx {
    pub resource: Resource<Bootstrap>,
}
impl ReadinessCtx {
    pub fn refresh(&self) {
        self.resource.refresh();
    }
    pub fn bootstrap(&self) -> Option<Bootstrap> {
        let auth = use_auth();
        if auth.status.get() == AuthStatus::Authenticated {
            self.resource.data.get()
        } else {
            None
        }
    }
    pub fn loading(&self) -> bool {
        let auth = use_auth();
        auth.status.get() == AuthStatus::Authenticated && self.resource.loading_exposed()
    }
    pub fn error(&self) -> Option<String> {
        let auth = use_auth();
        if auth.status.get() == AuthStatus::Authenticated {
            self.resource.error.get()
        } else {
            None
        }
    }
}

pub fn use_readiness() -> ReadinessCtx {
    expect_context::<ReadinessCtx>()
}
pub fn use_realtime_ctx() -> RealtimeCtx {
    expect_context::<RealtimeCtx>()
}

#[derive(Clone, Debug, PartialEq)]
pub struct SetupStep {
    pub key: &'static str,
    pub label: &'static str,
    pub description: &'static str,
    pub to: &'static str,
    pub done: bool,
    pub count: u64,
}
pub fn setup_steps(bootstrap: Option<&Bootstrap>) -> Vec<SetupStep> {
    vec![
        SetupStep {
            key: "providers",
            label: "Connect a provider",
            description: "Add an upstream OpenAI/Anthropic compatible endpoint and API key.",
            to: "/dashboard/providers",
            done: bootstrap.map(|b| b.has_providers).unwrap_or(false),
            count: bootstrap.map(|b| b.provider_count).unwrap_or(0),
        },
        SetupStep {
            key: "models",
            label: "Enable models",
            description: "Sync the model catalog from a provider, or add a model manually.",
            to: "/dashboard/models",
            done: bootstrap.map(|b| b.has_models).unwrap_or(false),
            count: bootstrap.map(|b| b.model_count).unwrap_or(0),
        },
        SetupStep {
            key: "keys",
            label: "Create a gateway key",
            description: "Clients authenticate to /v1 with a key created in the dashboard.",
            to: "/dashboard/keys",
            done: bootstrap.map(|b| b.has_api_keys).unwrap_or(false),
            count: bootstrap.map(|b| b.key_count).unwrap_or(0),
        },
    ]
}

#[component]
pub fn ReadinessProvider(children: Children) -> impl IntoView {
    let auth = use_auth();
    let suspended = suspended_signal();
    let resource = Resource::<Bootstrap>::new();
    load_resource(
        resource,
        || "bootstrap".to_string(),
        move || auth.status.get() == AuthStatus::Authenticated && !suspended.get(),
        |signal| api::bootstrap(signal),
    );
    poll_resource(resource, move || {
        if auth.status.get() == AuthStatus::Authenticated && !suspended.get() {
            Some(10_000)
        } else {
            None
        }
    });
    let readiness = ReadinessCtx { resource };
    provide_context(readiness);
    let realtime = use_realtime(
        move || auth.status.get() == AuthStatus::Authenticated && !suspended.get(),
        5_000,
    );
    provide_context(realtime);
    children()
}
