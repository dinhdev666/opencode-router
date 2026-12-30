//! Hand-written SVG/HTML charts with hover, focus labels and accessible summaries.

use crate::components::{AnimatedNumber, Icon};
use crate::format::{format_axis_time, format_compact_f};
use crate::logic::{describe_bar, summarize_bars, summarize_series};
use leptos::prelude::*;
use wasm_bindgen::JsCast;
use web_sys::*;

#[derive(Clone, Debug, PartialEq)]
pub struct BarDatum {
    pub label: String,
    pub value: f64,
    pub hint: Option<String>,
    pub tone: &'static str,
}

fn tone_color(tone: &str) -> &'static str {
    match tone {
        "ok" => "var(--ok)",
        "warn" => "var(--warn)",
        "err" => "var(--err)",
        "neutral" => "var(--fg-muted)",
        _ => "var(--fg)",
    }
}

/* -------------------------------------------------------------- Sparkline */

#[component]
pub fn Sparkline(
    #[prop(into)] points: Signal<Vec<f64>>,
    #[prop(default = "neutral")] tone: &'static str,
    #[prop(default = "")] class: &'static str,
) -> impl IntoView {
    let color = match tone {
        "ok" => "var(--ok)",
        "warn" => "var(--warn)",
        "err" => "var(--err)",
        "accent" => "var(--fg)",
        _ => "var(--fg-muted)",
    };
    move || {
        let points = points.get();
        if points.len() < 2 {
            return view! { <div class=format!("h-7 w-24 {class}") aria-hidden="true"></div> }
                .into_any();
        }
        let width = 100.0;
        let height = 30.0;
        let min = points.iter().cloned().fold(f64::INFINITY, f64::min);
        let max = points.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
        let span = if (max - min).abs() < f64::EPSILON {
            1.0
        } else {
            max - min
        };
        let step = width / (points.len() - 1) as f64;
        let coords: Vec<(f64, f64)> = points
            .iter()
            .enumerate()
            .map(|(i, v)| {
                (
                    i as f64 * step,
                    height - 3.0 - ((v - min) / span) * (height - 8.0),
                )
            })
            .collect();
        let line = coords
            .iter()
            .enumerate()
            .map(|(i, (x, y))| format!("{}{:.2},{:.2}", if i == 0 { "M" } else { "L" }, x, y))
            .collect::<Vec<_>>()
            .join(" ");
        let area = format!("{line} L{width},{height} L0,{height} Z");
        let last = *coords.last().unwrap();
        let label = format!(
            "Trend: {} points, latest {}",
            points.len(),
            points[points.len() - 1]
        );
        view! {
            <svg class=class viewBox="0 0 100 30" preserveAspectRatio="none" role="img" aria-label=label>
                <path d=area fill=color opacity="0.18"/>
                <path d=line fill="none" stroke=color stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
                <circle cx=format!("{:.2}", last.0) cy=format!("{:.2}", last.1) r="1.6" fill=color vector-effect="non-scaling-stroke"/>
            </svg>
        }.into_any()
    }
}

/* -------------------------------------------------------------- Bar charts */

#[component]
pub fn Bars(
    #[prop(into)] data: Signal<Vec<BarDatum>>,
    #[prop(default = 150)] height: u32,
    #[prop(optional_no_strip)] format: Option<fn(f64) -> String>,
) -> impl IntoView {
    let format = format.unwrap_or(format_compact_f);
    let active = RwSignal::new(None::<usize>);
    move || {
        let data = data.get();
        let max = data.iter().map(|d| d.value).fold(1.0, f64::max);
        let summary = summarize_bars(
            &data
                .iter()
                .map(|d| (d.label.clone(), d.value))
                .collect::<Vec<_>>(),
            format,
        );
        if data.is_empty() {
            return view! { <div class="flex items-center justify-center text-[12.5px] t-subtle" style=format!("height: {height}px")>"No data"</div> }.into_any();
        }
        let labels: Vec<(String, usize)> = data
            .iter()
            .enumerate()
            .map(|(i, d)| (d.label.clone(), i))
            .collect();
        view! {
            <div>
                <div class="flex items-end gap-1.5" style=format!("height: {height}px") role="group" aria-label=format!("Bar chart — {summary}")>
                    {data.iter().enumerate().map(|(index, datum)| {
                        let ratio = datum.value / max;
                        let aria = describe_bar(&datum.label, datum.value, format);
                        let hint = datum.hint.clone().unwrap_or_else(|| aria.clone());
                        let tone = datum.tone;
                        let label = datum.label.clone(); let value = datum.value;
                        view! {
                            <div class="group relative flex h-full min-w-0 flex-1 flex-col justify-end rounded-sm" role="img" tabindex="0"
                                aria-label=aria title=hint
                                on:mouseenter=move |_| active.set(Some(index)) on:mouseleave=move |_| active.set(None)
                                on:focus=move |_| active.set(Some(index)) on:blur=move |_| active.set(None)>
                                {move || if active.get() == Some(index) {
                                    view! { <span class="chart-tip left-1/2 top-0 -translate-x-1/2 -translate-y-1/2"><span class="t-subtle">{label.clone()}</span> " " <span class="num t-fg">{format(value)}</span></span> }.into_any()
                                } else { ().into_any() }}
                                <div class="w-full rounded-t-[0.35rem] transition-all duration-200"
                                    style=format!("height: {}%; background: {}; opacity: {};", (ratio * 100.0).max(2.0), tone_color(tone), if active.get().is_none() || active.get() == Some(index) { 0.85 } else { 0.35 })></div>
                            </div>
                        }
                    }).collect_view()}
                </div>
                <div class="mt-2 flex gap-1.5" aria-hidden="true">
                    {labels.into_iter().map(|(label, index)| view! {
                        <span class="min-w-0 flex-1 truncate text-center text-[10.5px] num"
                            style=move || format!("color: {};", if active.get() == Some(index) { "var(--fg)" } else { "var(--fg-subtle)" })>{label}</span>
                    }).collect_view()}
                </div>
            </div>
        }.into_any()
    }
}

#[component]
pub fn RankedBars(
    #[prop(into)] data: Signal<Vec<BarDatum>>,
    #[prop(optional_no_strip)] format: Option<fn(f64) -> String>,
) -> impl IntoView {
    let format = format.unwrap_or(format_compact_f);
    move || {
        let data = data.get();
        if data.is_empty() {
            return view! { <p class="hint">"No data yet"</p> }.into_any();
        }
        let max = data.iter().map(|d| d.value).fold(1.0, f64::max);
        view! {
            <ul class="space-y-2.5">
                {data.into_iter().map(|datum| {
                    let width = (datum.value / max * 100.0).max(0.0);
                    let tone = tone_color(datum.tone);
                    view! {
                        <li>
                            <div class="w-full rounded-lg px-1.5 py-1 text-left">
                                <div class="flex items-baseline justify-between gap-3">
                                    <span class="min-w-0 truncate text-[12.5px] t-fg" title=datum.label.clone()>{datum.label.clone()}</span>
                                    <span class="flex-none text-[12px] t-muted num">{format(datum.value)}</span>
                                </div>
                                <div class="mt-1.5 h-1.5 w-full overflow-hidden rounded-full" style="background: var(--accent-soft)" aria-hidden="true">
                                    <div class="h-full rounded-full transition-[width] duration-500" style=format!("width: {width}%; background: {tone};")></div>
                                </div>
                                {datum.hint.map(|h| view! { <p class="hint mt-1">{h}</p> })}
                            </div>
                        </li>
                    }
                }).collect_view()}
            </ul>
        }.into_any()
    }
}

/* ------------------------------------------------------------------ Donut */

#[component]
pub fn Donut(
    #[prop(into)] slices: Signal<Vec<(String, f64)>>,
    #[prop(default = 168)] size: u32,
    #[prop(default = 16)] thickness: u32,
    #[prop(default = "Total")] center_label: &'static str,
    #[prop(optional_no_strip)] format: Option<fn(f64) -> String>,
) -> impl IntoView {
    let format = format.unwrap_or(format_compact_f);
    let active = RwSignal::new(None::<usize>);
    let colors = [
        "var(--fg)",
        "var(--fg-muted)",
        "var(--fg-subtle)",
        "var(--border-strong)",
        "var(--ok)",
        "var(--warn)",
    ];
    move || {
        let slices = slices.get();
        let total: f64 = slices.iter().map(|(_, v)| v.max(0.0)).sum();
        let radius = (size as f64 - thickness as f64) / 2.0;
        let circumference = 2.0 * std::f64::consts::PI * radius;
        let center = size as f64 / 2.0;
        let mut offset = 0.0;
        let segments: Vec<(usize, String, f64, f64, f64, String)> = slices
            .iter()
            .enumerate()
            .map(|(i, (label, value))| {
                let v = value.max(0.0);
                let fraction = if total > 0.0 { v / total } else { 0.0 };
                let length = fraction * circumference;
                let seg = (
                    i,
                    label.clone(),
                    v,
                    length,
                    -offset,
                    colors[i % colors.len()].to_string(),
                );
                offset += length;
                seg
            })
            .collect();
        let active_idx = active.get();
        let highlighted = active_idx.and_then(|i| slices.get(i)).cloned();
        view! {
            <div class="flex items-center gap-5">
                <div class="relative flex-none" style=format!("width: {size}px; height: {size}px")>
                    <svg width=size height=size viewBox=format!("0 0 {size} {size}") role="group" aria-label="Distribution">
                        <circle cx=center cy=center r=radius fill="none" stroke="var(--accent-soft)" stroke-width=thickness></circle>
                        <g transform=format!("rotate(-90 {center} {center})")>
                            {segments.into_iter().map(|(index, label, value, length, dash_offset, color)| {
                                let fraction = if total > 0.0 { value / total } else { 0.0 };
                                let aria = format!("{label}: {} ({:.0}%)", format(value), fraction * 100.0);
                                let is_active = active_idx == Some(index);
                                let stroke_width = if is_active { thickness + 4 } else { thickness };
                                view! {
                                    <circle cx=center cy=center r=radius fill="none" stroke=color stroke-width=stroke_width
                                        stroke-dasharray=format!("{length} {}", (circumference - length).max(0.0)) stroke-dashoffset=dash_offset
                                        stroke-linecap="butt" role="img" tabindex="0" aria-label=aria
                                        style=format!("transition: stroke-width 160ms ease, opacity 160ms ease; opacity: {};", if active_idx.is_none() || is_active { 1.0 } else { 0.45 })
                                        on:focus=move |_| active.set(Some(index)) on:blur=move |_| active.set(None)
                                        on:mouseenter=move |_| active.set(Some(index)) on:mouseleave=move |_| active.set(None)></circle>
                                }
                            }).collect_view()}
                        </g>
                    </svg>
                    <div class="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
                        <span class="text-[10px] font-medium uppercase tracking-[0.14em] t-subtle">{highlighted.as_ref().map(|(l, _)| l.clone()).unwrap_or_else(|| center_label.to_string())}</span>
                        <span class="mt-0.5 text-[19px] font-semibold tracking-[-0.03em] t-fg num">{format(highlighted.as_ref().map(|(_, v)| *v).unwrap_or(total))}</span>
                        {highlighted.and_then(|(_, v)| if total > 0.0 { Some(format!("{:.1}%", v / total * 100.0)) } else { None }).map(|p| view! { <span class="text-[10.5px] t-subtle num">{p}</span> })}
                    </div>
                </div>
                <ul class="min-w-0 flex-1 space-y-1.5">
                    {slices.is_empty().then(|| view! { <li class="hint">"No data yet"</li> })}
                    {slices.iter().enumerate().map(|(index, (label, value))| {
                        let fraction = if total > 0.0 { value.max(0.0) / total } else { 0.0 };
                        let color = colors[index % colors.len()].to_string();
                        let is_active = active_idx == Some(index);
                        view! {
                            <li class="flex items-center gap-2 rounded-md px-1.5 py-1 transition-colors"
                                style=format!("background: {};", if is_active { "var(--accent-soft)" } else { "transparent" })
                                on:mouseenter=move |_| active.set(Some(index)) on:mouseleave=move |_| active.set(None)>
                                <span class="h-2 w-2 flex-none rounded-full" style=format!("background: {color}") aria-hidden="true"></span>
                                <span class="min-w-0 flex-1 truncate text-[12px] t-muted">{label.clone()}</span>
                                <span class="text-[12px] t-fg num">{format(*value)}</span>
                                <span class="w-10 text-right text-[11px] t-subtle num">{format!("{:.0}%", fraction * 100.0)}</span>
                            </li>
                        }
                    }).collect_view()}
                </ul>
            </div>
        }.into_any()
    }
}

/* -------------------------------------------------------------- AreaChart */

fn fill_gaps(
    points: &[(f64, f64, Option<f64>)],
    bucket_ms: Option<f64>,
) -> Vec<(f64, f64, Option<f64>)> {
    if points.len() < 2 {
        return points.to_vec();
    }
    let mut sorted = points.to_vec();
    sorted.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    let t0 = sorted[0].0;
    let t1 = sorted[sorted.len() - 1].0;
    let mut step = bucket_ms.filter(|s| *s > 0.0).unwrap_or(f64::INFINITY);
    if !step.is_finite() {
        for i in 1..sorted.len() {
            step = step.min(sorted[i].0 - sorted[i - 1].0);
        }
    }
    if !step.is_finite() || step <= 0.0 {
        return sorted;
    }
    if sorted.iter().any(|p| ((p.0 - t0) % step).abs() > 1e-6) {
        return sorted;
    }
    let count = ((t1 - t0) / step).floor() as i64 + 1;
    if count <= sorted.len() as i64 || count > 2000 {
        return sorted;
    }
    let has_secondary = sorted.iter().any(|p| p.2.is_some());
    let mut dense = Vec::with_capacity(count as usize);
    for i in 0..count {
        let t = t0 + i as f64 * step;
        if let Some(p) = sorted.iter().find(|p| (p.0 - t).abs() < 1e-6) {
            dense.push(p.clone());
        } else {
            dense.push((t, 0.0, if has_secondary { Some(0.0) } else { None }));
        }
    }
    dense
}

fn smooth_path(points: &[(f64, f64)]) -> String {
    if points.is_empty() {
        return String::new();
    }
    if points.len() == 1 {
        return format!("M{},{}", points[0].0, points[0].1);
    }
    let mut path = format!("M{:.2},{:.2}", points[0].0, points[0].1);
    for i in 0..points.len() - 1 {
        let (cx, cy) = points[i];
        let (nx, ny) = points[i + 1];
        let control_x = (cx + nx) / 2.0;
        path.push_str(&format!(
            " C{:.2},{:.2} {:.2},{:.2} {:.2},{:.2}",
            control_x, cy, control_x, ny, nx, ny
        ));
    }
    path
}

#[component]
pub fn AreaChart(
    #[prop(into)] points: Signal<Vec<(f64, f64, Option<f64>)>>,
    #[prop(default = 220)] height: u32,
    #[prop(optional_no_strip)] bucket_ms: Option<f64>,
    #[prop(optional_no_strip)] format: Option<fn(f64) -> String>,
    #[prop(default = "Requests")] primary_label: &'static str,
    #[prop(default = "Errors")] secondary_label: &'static str,
) -> impl IntoView {
    let format = format.unwrap_or(format_compact_f);
    let hover = RwSignal::new(None::<usize>);
    let width = 800.0_f64;
    let height_f = height as f64;
    move || {
        let series = fill_gaps(&points.get(), bucket_ms);
        if series.is_empty() {
            return view! { <div class="relative w-full" style=format!("height: {height}px")><div class="flex h-full items-center justify-center text-[12.5px] t-subtle">"No traffic in this window yet"</div></div> }.into_any();
        }
        let pad_top = 14.0;
        let pad_right = 10.0;
        let pad_bottom = 22.0;
        let pad_left = 38.0;
        let inner_width = (width - pad_left - pad_right).max(10.0);
        let inner_height = (height_f - pad_top - pad_bottom).max(10.0);
        let max_value = series
            .iter()
            .map(|p| p.1.max(p.2.unwrap_or(0.0)))
            .fold(1.0, f64::max);
        let t0 = series[0].0;
        let t1 = series[series.len() - 1].0;
        let span = t1 - t0;
        let x_for_time = |t: f64| {
            if span > 0.0 {
                pad_left + ((t - t0) / span) * inner_width
            } else {
                pad_left
            }
        };
        let y_for = |v: f64| pad_top + inner_height - (v / max_value) * inner_height;
        let primary: Vec<(f64, f64)> = series
            .iter()
            .map(|p| (x_for_time(p.0), y_for(p.1)))
            .collect();
        let secondary: Vec<(f64, f64)> = series
            .iter()
            .map(|p| (x_for_time(p.0), y_for(p.2.unwrap_or(0.0))))
            .collect();
        let baseline = pad_top + inner_height;
        let primary_path = smooth_path(&primary);
        let area_path = if primary.is_empty() {
            String::new()
        } else {
            format!(
                "{primary_path} L{:.2},{:.2} L{:.2},{:.2} Z",
                primary.last().unwrap().0,
                baseline,
                primary[0].0,
                baseline
            )
        };
        let secondary_path = smooth_path(&secondary);
        let has_secondary = series.iter().any(|p| p.2.unwrap_or(0.0) > 0.0);
        let secondary_area = if secondary.is_empty() {
            String::new()
        } else {
            format!(
                "{secondary_path} L{:.2},{:.2} L{:.2},{:.2} Z",
                secondary.last().unwrap().0,
                baseline,
                secondary[0].0,
                baseline
            )
        };
        let y_ticks: Vec<(f64, f64)> = [0.0, 0.25, 0.5, 0.75, 1.0]
            .iter()
            .map(|r| (max_value * r, pad_top + inner_height - r * inner_height))
            .collect();
        let tick_count = series.len().clamp(2, 5);
        let x_ticks: Vec<(usize, f64, f64)> = if series.len() > 1 {
            (0..tick_count)
                .map(|i| {
                    let idx = ((i as f64 / (tick_count - 1) as f64) * (series.len() - 1) as f64)
                        .round() as usize;
                    (idx, x_for_time(series[idx].0), series[idx].0)
                })
                .collect()
        } else {
            Vec::new()
        };
        let summary = summarize_series(&series, primary_label, secondary_label);
        let hovered = hover
            .get()
            .filter(|i| *i < series.len())
            .map(|i| (i, series[i].clone()));
        let label_for = |t: f64| format_axis_time(t, span);
        view! {
            <div class="relative w-full" style=format!("height: {height}px")>
                <svg width="100%" height=height viewBox=format!("0 0 {width} {height}") role="img" aria-label=summary
                    on:mouseleave=move |_| hover.set(None)
                    on:mousemove=move |event: MouseEvent| {
                        let Some(target) = event.current_target().and_then(|t| t.dyn_into::<Element>().ok()) else { return; };
                        let rect = Element::get_bounding_client_rect(&target);
                        let relative = event.client_x() as f64 - rect.left() - pad_left;
                        if span <= 0.0 || series.len() == 1 { hover.set(Some(0)); return; }
                        let target_t = t0 + (relative.clamp(0.0, inner_width) / inner_width) * span;
                        let mut nearest = 0; let mut distance = f64::INFINITY;
                        for (i, p) in series.iter().enumerate() {
                            let d = (p.0 - target_t).abs();
                            if d < distance { distance = d; nearest = i; }
                        }
                        hover.set(Some(nearest));
                    }>
                    <defs>
                        <linearGradient id="area-grad" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="0%" stop-color="var(--fg)" stop-opacity="0.24"/>
                            <stop offset="60%" stop-color="var(--fg)" stop-opacity="0.06"/>
                            <stop offset="100%" stop-color="var(--fg)" stop-opacity="0"/>
                        </linearGradient>
                        <linearGradient id="area-grad-err" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="0%" stop-color="var(--err)" stop-opacity="0.22"/>
                            <stop offset="100%" stop-color="var(--err)" stop-opacity="0"/>
                        </linearGradient>
                    </defs>
                    {y_ticks.iter().map(|(value, y)| view! {
                        <g>
                            <line x1=pad_left x2=pad_left + inner_width y1=*y y2=*y stroke="var(--chart-grid)" stroke-width="1" stroke-dasharray=if *value == 0.0 { None } else { Some("3 5") }></line>
                            <text x=pad_left - 8.0 y=*y + 3.5 text-anchor="end" font-size="10" fill="var(--fg-subtle)" class="num">{format(*value)}</text>
                        </g>
                    }).collect_view()}
                    {(!area_path.is_empty()).then(|| view! { <path d=area_path fill="url(#area-grad)"/> })}
                    {(!primary_path.is_empty()).then(|| view! { <path d=primary_path fill="none" stroke="var(--fg)" stroke-width="1.75" stroke-linejoin="round" stroke-linecap="round"/> })}
                    {has_secondary.then(|| view! {
                        <path d=secondary_area fill="url(#area-grad-err)"/>
                        <path d=secondary_path fill="none" stroke="var(--err)" stroke-width="1.35" stroke-dasharray="4 3" stroke-linejoin="round"/>
                    })}
                    {x_ticks.iter().map(|(_, x, t)| view! { <text x=*x y=height_f - 6.0 text-anchor="middle" font-size="10" fill="var(--fg-subtle)" class="num">{label_for(*t)}</text> }).collect_view()}
                    {hovered.clone().map(|(_index, point)| {
                        let x = x_for_time(point.0); let y = y_for(point.1);
                        view! {
                            <g>
                                <line x1=x x2=x y1=pad_top y2=pad_top + inner_height stroke="var(--border-strong)" stroke-width="1" stroke-dasharray="3 3"></line>
                                <circle cx=x cy=y r="4" fill="var(--bg)" stroke="var(--fg)" stroke-width="2"></circle>
                                {point.2.map(|secondary_value| {
                                    let sy = y_for(secondary_value);
                                    view! { <circle cx=x cy=sy r="3" fill="var(--bg)" stroke="var(--err)" stroke-width="1.75"></circle> }
                                })}
                            </g>
                        }
                    })}
                </svg>
                {hovered.map(|(_index, point)| {
                    let x = x_for_time(point.0); let y = y_for(point.1);
                    let left_pct = (x / width * 100.0).clamp(0.0, 100.0);
                    view! {
                        <div class="chart-tip" style=format!("left: {left_pct}%; top: {}px;", y.max(18.0))>
                            <p class="t-subtle num">{label_for(point.0)}</p>
                            <p class="mt-0.5 flex items-center gap-1.5 t-fg"><span class="dot" style="background: var(--fg)" aria-hidden="true"></span>{primary_label} " " <span class="num font-medium">{format(point.1)}</span></p>
                            {point.2.map(|s| view! { <p class="mt-0.5 flex items-center gap-1.5 t-muted"><span class="dot" style="background: var(--err)" aria-hidden="true"></span>{secondary_label} " " <span class="num">{format(s)}</span></p> })}
                        </div>
                    }
                })}
            </div>
        }.into_any()
    }
}

/* ---------------------------------------------------------------- KpiCard */

#[component]
pub fn KpiCard(
    label: &'static str,
    #[prop(into)] value: Signal<f64>,
    format: fn(f64) -> String,
    #[prop(into)] hint: Signal<String>,
    #[prop(optional_no_strip)] icon: Option<&'static str>,
    #[prop(into)] tone: Signal<&'static str>,
    #[prop(optional_no_strip)] spark: Option<Signal<Vec<f64>>>,
    #[prop(default = 0)] index: u32,
    #[prop(into)] live: Signal<bool>,
    #[prop(optional_no_strip)] reset_key: Option<Signal<String>>,
) -> impl IntoView {
    let color = move || match tone.get() {
        "ok" => "var(--ok)",
        "warn" => "var(--warn)",
        "err" => "var(--err)",
        _ => "var(--fg)",
    };
    view! {
        <div class="panel panel-hover enter p-4" style=format!("--i: {index}")>
            <div class="flex items-start justify-between gap-3">
                <div class="min-w-0">
                    <p class="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-[0.12em] t-subtle">
                        {label}
                        {move || if live.get() { Some(view! { <span class="live-dot" role="img" aria-label="Live"></span> }) } else { None }}
                    </p>
                    <p class="mt-2 text-[26px] font-semibold leading-none tracking-[-0.03em]" style=move || format!("color: {};", color())>
                        <AnimatedNumber value=value format=format reset_key=reset_key/>
                    </p>
                </div>
                {icon.map(|name| view! {
                    <span class="flex h-8 w-8 flex-none items-center justify-center rounded-lg border" style="border-color: var(--border); background: var(--panel-2); color: var(--fg-subtle)">
                        <Icon name=name class="h-4 w-4"/>
                    </span>
                })}
            </div>
            <div class="mt-3 flex items-end justify-between gap-3">
                <p class="hint min-w-0">{move || hint.get()}</p>
                {spark.map(|points| view! { <Sparkline points=points tone=tone.get() class="h-7 w-24 flex-none"/> })}
            </div>
        </div>
    }
}
