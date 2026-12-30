use crate::static_files::WebDist;
use okr_admin::AdminState;
use okr_core::config::AppConfig;
use okr_gateway::state::GatewayState;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

#[derive(Clone)]
pub struct ServerState {
    pub config: Arc<AppConfig>,
    pub admin: AdminState,
    pub gateway: GatewayState,
    pub web: Arc<WebDist>,
    pub started_at: i64,
    pub draining: Arc<AtomicBool>,
}
