//! In-process event bus for the admin SSE feed (ported from src/core/events.ts).
//! Gateway/server publish request and provider events through a cloneable handle.

use okr_core::types::{RequestLogRow, Surface};
use serde::Serialize;
use std::sync::{Arc, Mutex};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestStartEvent {
    pub id: String,
    pub ts: i64,
    pub surface: Surface,
    pub model: Option<String>,
    pub stream: bool,
    pub key_name: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestEndEvent {
    pub log: RequestLogRow,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEvent {
    pub provider_id: String,
    /// "ok" | "cooldown" | "error"
    pub state: String,
    pub status: Option<i64>,
    pub message: Option<String>,
    pub ts: i64,
}

type StartCb = Arc<dyn Fn(&RequestStartEvent) + Send + Sync>;
type EndCb = Arc<dyn Fn(&RequestEndEvent) + Send + Sync>;
type ProviderCb = Arc<dyn Fn(&ProviderEvent) + Send + Sync>;

#[derive(Default)]
struct Inner {
    next_id: u64,
    start: Vec<(u64, StartCb)>,
    end: Vec<(u64, EndCb)>,
    provider: Vec<(u64, ProviderCb)>,
}

#[derive(Clone, Default)]
pub struct EventBus {
    inner: Arc<Mutex<Inner>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Start,
    End,
    Provider,
}

/** Unsubscribes on drop. */
pub struct Subscription {
    bus: EventBus,
    kind: Kind,
    id: u64,
}

impl Drop for Subscription {
    fn drop(&mut self) {
        let mut inner = self.bus.inner.lock().unwrap_or_else(|e| e.into_inner());
        match self.kind {
            Kind::Start => inner.start.retain(|(id, _)| *id != self.id),
            Kind::End => inner.end.retain(|(id, _)| *id != self.id),
            Kind::Provider => inner.provider.retain(|(id, _)| *id != self.id),
        }
    }
}

impl EventBus {
    pub fn new() -> Self {
        Self::default()
    }

    fn safe_invoke<F: FnOnce()>(label: &str, f: F) {
        if std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).is_err() {
            tracing::warn!(event = label, "event listener failed");
        }
    }

    pub fn emit_request_start(&self, event: &RequestStartEvent) {
        let callbacks: Vec<StartCb> = {
            let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.start.iter().map(|(_, cb)| cb.clone()).collect()
        };
        for cb in callbacks {
            Self::safe_invoke("request:start", || cb(event));
        }
    }

    pub fn emit_request_end(&self, event: &RequestEndEvent) {
        let callbacks: Vec<EndCb> = {
            let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.end.iter().map(|(_, cb)| cb.clone()).collect()
        };
        for cb in callbacks {
            Self::safe_invoke("request:end", || cb(event));
        }
    }

    pub fn emit_provider(&self, event: &ProviderEvent) {
        let callbacks: Vec<ProviderCb> = {
            let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.provider.iter().map(|(_, cb)| cb.clone()).collect()
        };
        for cb in callbacks {
            Self::safe_invoke("provider:update", || cb(event));
        }
    }

    pub fn publish_request_start(&self, event: &RequestStartEvent) {
        self.emit_request_start(event);
    }
    pub fn publish_request_end(&self, event: &RequestEndEvent) {
        self.emit_request_end(event);
    }
    pub fn publish_provider(&self, event: &ProviderEvent) {
        self.emit_provider(event);
    }

    pub fn on_request_start<F>(&self, listener: F) -> Subscription
    where
        F: Fn(&RequestStartEvent) + Send + Sync + 'static,
    {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.next_id += 1;
        let id = inner.next_id;
        inner.start.push((id, Arc::new(listener)));
        Subscription {
            bus: self.clone(),
            kind: Kind::Start,
            id,
        }
    }

    pub fn on_request_end<F>(&self, listener: F) -> Subscription
    where
        F: Fn(&RequestEndEvent) + Send + Sync + 'static,
    {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.next_id += 1;
        let id = inner.next_id;
        inner.end.push((id, Arc::new(listener)));
        Subscription {
            bus: self.clone(),
            kind: Kind::End,
            id,
        }
    }

    pub fn on_provider<F>(&self, listener: F) -> Subscription
    where
        F: Fn(&ProviderEvent) + Send + Sync + 'static,
    {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.next_id += 1;
        let id = inner.next_id;
        inner.provider.push((id, Arc::new(listener)));
        Subscription {
            bus: self.clone(),
            kind: Kind::Provider,
            id,
        }
    }
}
