//! Provider rotation, cooldown skipping and failover ordering.

use okr_core::types::ProviderRow;
use std::cmp::Ordering;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RotationStrategy {
    RoundRobin,
    Priority,
    Random,
    Health,
}

pub fn parse_rotation_strategy(value: Option<&str>) -> RotationStrategy {
    match value {
        Some("priority") => RotationStrategy::Priority,
        Some("random") => RotationStrategy::Random,
        Some("health") => RotationStrategy::Health,
        _ => RotationStrategy::RoundRobin,
    }
}

#[derive(Debug, Default)]
pub struct RotationCursor {
    cursor: usize,
}

impl RotationCursor {
    pub fn reset(&mut self, value: usize) {
        self.cursor = value;
    }
}

#[derive(Debug, Clone, Default)]
pub struct RotationOptions {
    pub owner_provider_id: Option<String>,
    pub sticky_provider_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ProviderRotation {
    pub candidates: Vec<ProviderRow>,
    pub cooldown_fallback: bool,
}

fn shuffled(providers: &[ProviderRow], random: &mut dyn FnMut() -> f64) -> Vec<ProviderRow> {
    let mut items = providers.to_vec();
    let mut index = items.len();
    while index > 1 {
        index -= 1;
        let swap = (random() * (index + 1) as f64).floor() as usize;
        let swap = swap.min(index);
        items.swap(index, swap);
    }
    items
}

fn weight_of(provider: &ProviderRow) -> usize {
    provider.weight.clamp(1, 100) as usize
}

fn gcd(a: usize, b: usize) -> usize {
    if b == 0 {
        a.max(1)
    } else {
        gcd(b, a % b)
    }
}

fn normalized_weights(providers: &[ProviderRow]) -> Vec<usize> {
    let mut divisor = 0usize;
    for provider in providers {
        divisor = gcd(divisor, weight_of(provider));
    }
    providers
        .iter()
        .map(|provider| weight_of(provider) / divisor.max(1))
        .collect()
}

fn weighted_shuffle(
    providers: &[ProviderRow],
    random: &mut dyn FnMut() -> f64,
) -> Vec<ProviderRow> {
    let weights = normalized_weights(providers);
    if weights.iter().all(|weight| *weight == weights[0]) {
        return shuffled(providers, random);
    }
    let mut items: Vec<(ProviderRow, usize)> = providers.iter().cloned().zip(weights).collect();
    let mut out = Vec::with_capacity(items.len());
    while !items.is_empty() {
        let total: usize = items.iter().map(|(_, weight)| *weight).sum();
        let roll = random();
        let mut pick = if roll <= 0.0 {
            0
        } else if roll >= 1.0 {
            total - 1
        } else {
            ((roll * total as f64).floor() as usize).min(total - 1)
        };
        let mut index = 0usize;
        for (position, (_, weight)) in items.iter().enumerate() {
            if pick < *weight {
                index = position;
                break;
            }
            pick -= *weight;
        }
        out.push(items.remove(index).0);
    }
    out
}

fn ordered_providers(
    providers: &[ProviderRow],
    strategy: RotationStrategy,
    cursor: &mut RotationCursor,
    random: &mut dyn FnMut() -> f64,
) -> Vec<ProviderRow> {
    if providers.is_empty() {
        return Vec::new();
    }
    match strategy {
        RotationStrategy::Random => weighted_shuffle(providers, random),
        RotationStrategy::Health => {
            let rate = |p: &ProviderRow| -> f64 {
                let total = p.success_count + p.failure_count;
                if total == 0 {
                    1.0
                } else {
                    p.success_count as f64 / total as f64
                }
            };
            let mut items = providers.to_vec();
            items.sort_by(|a, b| {
                rate(b)
                    .partial_cmp(&rate(a))
                    .unwrap_or(Ordering::Equal)
                    .then_with(|| weight_of(b).cmp(&weight_of(a)))
                    .then_with(|| {
                        let la = a.last_latency_ms.map(|v| v as f64).unwrap_or(f64::INFINITY);
                        let lb = b.last_latency_ms.map(|v| v as f64).unwrap_or(f64::INFINITY);
                        la.partial_cmp(&lb).unwrap_or(Ordering::Equal)
                    })
                    .then_with(|| a.priority.cmp(&b.priority))
            });
            items
        }
        RotationStrategy::Priority => providers.to_vec(),
        RotationStrategy::RoundRobin => {
            let weights = normalized_weights(providers);
            let total: usize = weights.iter().sum();
            let start = cursor.cursor % total.max(1);
            cursor.cursor = (start + 1) % total.max(1);
            let mut index = 0usize;
            let mut remaining = start;
            for (position, weight) in weights.iter().enumerate() {
                if remaining < *weight {
                    index = position;
                    break;
                }
                remaining -= *weight;
            }
            let mut out = Vec::with_capacity(providers.len());
            out.extend_from_slice(&providers[index..]);
            out.extend_from_slice(&providers[..index]);
            out
        }
    }
}

/// Rotation + failover order for one request. `random` is the optional test seam.
pub fn order_providers(
    providers: &[ProviderRow],
    now: i64,
    strategy: RotationStrategy,
    options: &RotationOptions,
    cursor: &mut RotationCursor,
    mut random: impl FnMut() -> f64,
) -> ProviderRotation {
    let enabled: Vec<ProviderRow> = providers.iter().filter(|p| p.enabled).cloned().collect();
    if enabled.is_empty() {
        return ProviderRotation {
            candidates: Vec::new(),
            cooldown_fallback: false,
        };
    }
    let ordered = ordered_providers(&enabled, strategy, cursor, &mut random);
    let preferred_id = options
        .owner_provider_id
        .as_deref()
        .or(options.sticky_provider_id.as_deref());
    let ordered = match preferred_id.and_then(|id| ordered.iter().position(|p| p.id == id)) {
        Some(index) if index > 0 => {
            let mut out = Vec::with_capacity(ordered.len());
            out.push(ordered[index].clone());
            out.extend(ordered[..index].iter().cloned());
            out.extend(ordered[index + 1..].iter().cloned());
            out
        }
        _ => ordered,
    };
    let warm: Vec<ProviderRow> = ordered
        .iter()
        .filter(|p| p.cooldown_until.map(|until| until <= now).unwrap_or(true))
        .cloned()
        .collect();
    if !warm.is_empty() {
        return ProviderRotation {
            candidates: warm,
            cooldown_fallback: false,
        };
    }
    let mut least_cooling = ordered;
    least_cooling.sort_by_key(|p| p.cooldown_until.unwrap_or(0));
    ProviderRotation {
        candidates: least_cooling,
        cooldown_fallback: true,
    }
}
