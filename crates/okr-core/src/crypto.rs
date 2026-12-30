use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, Mac};
use rand::RngCore;
use scrypt::{scrypt, Params};
use sha2::{Digest, Sha256};
use uuid::Uuid;

const SCRYPT_N: u32 = 16384;
const SCRYPT_R: u32 = 8;
const SCRYPT_P: u32 = 1;
const KEY_LEN: usize = 32;
const SCRYPT_MIN_N: u64 = 1 << 14;
const SCRYPT_MAX_N: u64 = 1 << 20;
const SCRYPT_MIN_R: u32 = 1;
const SCRYPT_MAX_R: u32 = 32;
const SCRYPT_MIN_P: u32 = 1;
const SCRYPT_MAX_P: u32 = 32;
const SCRYPT_MAX_MEM_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct DecodedScryptHash {
    pub n: u32,
    pub r: u32,
    pub p: u32,
    pub salt: Vec<u8>,
    pub key: Vec<u8>,
}

fn is_power_of_two(v: u64) -> bool {
    v > 0 && (v & (v - 1)) == 0
}

fn params_in_band(n: u64, r: u32, p: u32) -> bool {
    if !is_power_of_two(n) || !(SCRYPT_MIN_N..=SCRYPT_MAX_N).contains(&n) {
        return false;
    }
    if !(SCRYPT_MIN_R..=SCRYPT_MAX_R).contains(&r) {
        return false;
    }
    if !(SCRYPT_MIN_P..=SCRYPT_MAX_P).contains(&p) {
        return false;
    }
    if (r as u64) < 4 && n >= (1u64 << (16 * r)) {
        return false;
    }
    128u64.saturating_mul(n).saturating_mul(r as u64) < SCRYPT_MAX_MEM_BYTES
}

pub fn decode_scrypt_hash(stored: &str) -> Option<DecodedScryptHash> {
    let parts: Vec<&str> = stored.split('$').collect();
    if parts.len() != 6 || parts[0] != "scrypt" {
        return None;
    }
    if !parts[1..4]
        .iter()
        .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    let n = parts[1].parse::<u64>().ok()?;
    let r = parts[2].parse::<u32>().ok()?;
    let p = parts[3].parse::<u32>().ok()?;
    if !params_in_band(n, r, p) {
        return None;
    }
    let salt_raw = parts[4];
    let key_raw = parts[5];
    if salt_raw.is_empty() || key_raw.is_empty() {
        return None;
    }
    if !salt_raw
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    if !key_raw
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    let salt = URL_SAFE_NO_PAD.decode(salt_raw).ok()?;
    let key = URL_SAFE_NO_PAD.decode(key_raw).ok()?;
    if URL_SAFE_NO_PAD.encode(&salt) != salt_raw || URL_SAFE_NO_PAD.encode(&key) != key_raw {
        return None;
    }
    if salt.len() < 16 || key.len() < 32 {
        return None;
    }
    Some(DecodedScryptHash {
        n: n as u32,
        r,
        p,
        salt,
        key,
    })
}

pub fn is_valid_scrypt_hash(stored: &str) -> bool {
    decode_scrypt_hash(stored).is_some()
}

pub fn uuid() -> String {
    Uuid::new_v4().to_string()
}

pub fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

pub fn generate_api_key() -> String {
    format!("okr-{}", random_hex(16))
}

fn sha256_bytes(value: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(value);
    let out = hasher.finalize();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&out);
    arr
}

pub fn hash_api_key(key: &str) -> String {
    hex::encode(sha256_bytes(key.trim().as_bytes()))
}

pub fn hash_password(password: &str) -> String {
    let mut salt = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut salt);
    let params = Params::new(14, SCRYPT_R, SCRYPT_P, KEY_LEN).expect("valid scrypt params");
    let mut derived = [0u8; KEY_LEN];
    scrypt(password.as_bytes(), &salt, &params, &mut derived).expect("scrypt derivation");
    let parts = [
        "scrypt".to_string(),
        SCRYPT_N.to_string(),
        SCRYPT_R.to_string(),
        SCRYPT_P.to_string(),
        URL_SAFE_NO_PAD.encode(salt),
        URL_SAFE_NO_PAD.encode(derived),
    ];
    parts.join("$")
}

pub fn verify_password(password: &str, stored: &str) -> bool {
    let Some(decoded) = decode_scrypt_hash(stored) else {
        return false;
    };
    let log_n = decoded.n.trailing_zeros() as u8;
    let Ok(params) = Params::new(log_n, decoded.r, decoded.p, decoded.key.len()) else {
        return false;
    };
    let mut derived = vec![0u8; decoded.key.len()];
    if scrypt(password.as_bytes(), &decoded.salt, &params, &mut derived).is_err() {
        return false;
    }
    if derived.len() != decoded.key.len() {
        return false;
    }
    constant_time_eq(&derived, &decoded.key)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn hmac_sign(secret: &str, payload: &str) -> String {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("hmac accepts any key length");
    mac.update(payload.as_bytes());
    URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
}

pub fn safe_equal(a: &str, b: &str) -> bool {
    constant_time_eq(&sha256_bytes(a.as_bytes()), &sha256_bytes(b.as_bytes()))
}
