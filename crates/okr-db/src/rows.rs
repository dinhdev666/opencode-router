//! Flexible SQLite row/value readers matching the TS mappers (`num`, `numOrNull`,
//! `strOrNull`, `bool`) and shared query helpers.

use rusqlite::types::ValueRef;
use rusqlite::Row;

pub(crate) fn i64_from_ref(value: ValueRef<'_>) -> i64 {
    match value {
        ValueRef::Integer(v) => v,
        ValueRef::Real(v) => v as i64,
        ValueRef::Text(text) => std::str::from_utf8(text)
            .ok()
            .and_then(|s| s.trim().parse::<i64>().ok())
            .unwrap_or(0),
        ValueRef::Blob(_) | ValueRef::Null => 0,
    }
}

pub(crate) fn f64_from_ref(value: ValueRef<'_>) -> f64 {
    match value {
        ValueRef::Integer(v) => v as f64,
        ValueRef::Real(v) => v,
        ValueRef::Text(text) => std::str::from_utf8(text)
            .ok()
            .and_then(|s| s.trim().parse::<f64>().ok())
            .unwrap_or(0.0),
        ValueRef::Blob(_) | ValueRef::Null => 0.0,
    }
}

pub(crate) fn string_from_ref(value: ValueRef<'_>) -> String {
    match value {
        ValueRef::Text(text) => String::from_utf8_lossy(text).to_string(),
        ValueRef::Integer(v) => v.to_string(),
        ValueRef::Real(v) => v.to_string(),
        ValueRef::Blob(blob) => String::from_utf8_lossy(blob).to_string(),
        ValueRef::Null => String::new(),
    }
}

pub(crate) fn col_i64(row: &Row<'_>, name: &str) -> i64 {
    row.get_ref(name).map(i64_from_ref).unwrap_or(0)
}

pub(crate) fn col_f64(row: &Row<'_>, name: &str) -> f64 {
    row.get_ref(name).map(f64_from_ref).unwrap_or(0.0)
}

pub(crate) fn col_bool(row: &Row<'_>, name: &str) -> bool {
    col_i64(row, name) == 1
}

pub(crate) fn col_opt_i64(row: &Row<'_>, name: &str) -> Option<i64> {
    match row.get_ref(name) {
        Ok(ValueRef::Null) | Err(_) => None,
        Ok(value) => Some(i64_from_ref(value)),
    }
}

pub(crate) fn col_string(row: &Row<'_>, name: &str) -> String {
    row.get_ref(name).map(string_from_ref).unwrap_or_default()
}

pub(crate) fn col_opt_string(row: &Row<'_>, name: &str) -> Option<String> {
    match row.get_ref(name) {
        Ok(ValueRef::Null) | Err(_) => None,
        Ok(value) => Some(string_from_ref(value)),
    }
}

/// Escapes LIKE metacharacters so a user-supplied `%`/`_`/`\\` matches literally.
pub(crate) fn escape_like(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        if ch == '\\' || ch == '%' || ch == '_' {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// FTS5 query built from the whitespace-separated terms of a search string.
pub(crate) fn fts_term(value: &str) -> String {
    value
        .split_whitespace()
        .filter(|term| !term.is_empty())
        .map(|term| format!("\"{}\"*", term.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" AND ")
}
