use crate::state::ServerState;
use crate::trust_proxy::{resolve_client_ip, resolve_protocol};
use axum::extract::{ConnectInfo, Request, State};
use axum::http::header;
use axum::middleware::Next;
use axum::response::Response;
use okr_admin::RequestInfo;
use okr_gateway::state::ClientIp;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};

fn peer_ip(req: &Request) -> IpAddr {
    if let Some(ConnectInfo(addr)) = req.extensions().get::<ConnectInfo<SocketAddr>>() {
        return addr.ip();
    }
    IpAddr::V4(Ipv4Addr::LOCALHOST)
}

pub async fn request_metadata_middleware(
    State(state): State<ServerState>,
    mut req: Request,
    next: Next,
) -> Response {
    let peer = peer_ip(&req);
    let forwarded_for = req
        .headers()
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok());
    let forwarded_proto = req
        .headers()
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok());
    let ip = resolve_client_ip(peer, &state.config.trust_proxy, forwarded_for);
    let protocol = resolve_protocol(peer, &state.config.trust_proxy, forwarded_proto);
    let user_agent = req
        .headers()
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    req.extensions_mut().insert(RequestInfo {
        ip: Some(ip.clone()),
        protocol,
        user_agent,
        session: None,
    });
    req.extensions_mut().insert(ClientIp(ip));
    next.run(req).await
}
