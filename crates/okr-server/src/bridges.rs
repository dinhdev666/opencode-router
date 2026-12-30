use okr_admin::events as admin_events;
use okr_admin::{AdminState, GatewayHooks};
use okr_core::types::RequestLogRow;
use okr_gateway::state::{
    GatewayAlerts, GatewayEvents, GatewayMetrics, GatewayState, ProviderEvent as GwProviderEvent,
    ProviderEventState, RequestEndEvent as GwRequestEnd, RequestStartEvent as GwRequestStart,
};

/// Publishes gateway pipeline events onto the admin SSE bus.
#[derive(Clone)]
pub struct AdminEventBridge {
    pub bus: admin_events::EventBus,
}

impl GatewayEvents for AdminEventBridge {
    fn emit_request_start(&self, event: GwRequestStart) {
        self.bus
            .emit_request_start(&admin_events::RequestStartEvent {
                id: event.id,
                ts: event.ts,
                surface: event.surface,
                model: event.model,
                stream: event.stream,
                key_name: event.key_name,
            });
    }

    fn emit_request_end(&self, event: GwRequestEnd) {
        self.bus
            .emit_request_end(&admin_events::RequestEndEvent { log: event.log });
    }

    fn emit_provider(&self, event: GwProviderEvent) {
        self.bus.emit_provider(&to_admin_provider_event(&event));
    }
}

fn to_admin_provider_event(event: &GwProviderEvent) -> admin_events::ProviderEvent {
    admin_events::ProviderEvent {
        provider_id: event.provider_id.clone(),
        state: match event.state {
            ProviderEventState::Ok => "ok",
            ProviderEventState::Cooldown => "cooldown",
            ProviderEventState::Error => "error",
        }
        .to_string(),
        status: event.status,
        message: event.message.clone(),
        ts: event.ts,
    }
}

/// Routes gateway provider transitions and all-providers-failed bursts into alert webhooks.
#[derive(Clone)]
pub struct AdminAlertsBridge {
    pub admin: AdminState,
}

impl GatewayAlerts for AdminAlertsBridge {
    fn provider_event(&self, event: &GwProviderEvent) {
        okr_admin::alerts::notify_provider_event(&self.admin, &to_admin_provider_event(event));
    }

    fn all_providers_failed(&self, status: u16, message: &str) {
        okr_admin::alerts::notify_all_providers_failed(&self.admin, status as i64, message);
    }

    fn key_quota_exhausted(
        &self,
        key_id: &str,
        key_name: &str,
        period: &str,
        retry_after_seconds: i64,
    ) {
        okr_admin::alerts::notify_key_quota_exhausted(
            &self.admin,
            key_id,
            key_name,
            period,
            retry_after_seconds,
        );
    }

    fn key_rate_limited(&self, key_id: &str, key_name: &str, retry_after_seconds: i64) {
        okr_admin::alerts::notify_key_rate_limited(
            &self.admin,
            key_id,
            key_name,
            retry_after_seconds,
        );
    }

    fn provider_rate_limited(&self, provider_id: &str, provider_name: &str, status: i64) {
        okr_admin::alerts::notify_provider_rate_limited(
            &self.admin,
            provider_id,
            provider_name,
            status,
        );
    }
}

/// Feeds process-lifetime Prometheus request/token counters.
#[derive(Clone)]
pub struct AdminMetricsBridge {
    pub admin: AdminState,
}

impl GatewayMetrics for AdminMetricsBridge {
    fn record_request(&self, log: &RequestLogRow) {
        okr_admin::metrics::record_request_metrics(&self.admin, log);
        okr_admin::alerts::observe_request(&self.admin, log);
    }

    fn record_cache_hit(&self) {
        okr_admin::metrics::record_cache_hit_metric(&self.admin);
    }
}

/// Applies admin mutations that reset gateway in-memory state back onto the gateway.
#[derive(Clone)]
pub struct GatewayHooksBridge {
    pub gateway: GatewayState,
}

impl GatewayHooks for GatewayHooksBridge {
    fn reset_rotation_cursor(&self) {
        if let Ok(mut rotation) = self.gateway.rotation.lock() {
            rotation.reset(0);
        }
    }

    fn reset_key_rate_limiter(&self) {
        if let Ok(mut limiter) = self.gateway.key_limiter.lock() {
            limiter.reset();
        }
    }

    fn reset_auth_failure_throttle(&self) {
        if let Ok(mut throttle) = self.gateway.throttle.lock() {
            throttle.reset();
        }
    }

    fn reset_api_key_touch_throttle(&self) {
        okr_gateway::auth::reset_api_key_touch_throttle(&self.gateway);
    }

    fn reset_model_affinity(&self) {
        if let Ok(mut affinity) = self.gateway.affinity.lock() {
            okr_gateway::affinity::reset_model_affinity(&mut affinity);
        }
        self.gateway.provider_slots.reset();
    }

    fn forget_key(&self, key_id: &str) {
        if let Ok(mut limiter) = self.gateway.key_limiter.lock() {
            limiter.forget(key_id);
        }
    }
}
