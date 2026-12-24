//! 凭据解密 —— Windows DPAPI 保护的主密钥 + 自实现 Fernet 解业务密文
//!
//! 与旧版 Python secrets.py 完全兼容：
//! - 主密钥文件：%APPDATA%/SSHTools/master.key
//! - 格式：[6 字节 magic "DPAPI1"] + CryptProtectData(key32)
//! - Fernet 前缀：enc:v1:
//! - Entropy：SSHTools.master.key.v1

use std::path::PathBuf;
use std::sync::OnceLock;

use aes::cipher::{BlockDecryptMut, BlockEncryptMut, KeyInit};
use aes::Aes128;
use base64::Engine as _;
use generic_array::GenericArray;
use hmac::{Hmac, Mac};
use sha2::Sha256;

const PREFIX: &str = "enc:v1:";
const KEY_BYTES: usize = 32;
const MAGIC_DPAPI: &[u8; 6] = b"DPAPI1";
const MAGIC_RAW: &[u8; 4] = b"RAW1";
const ENTROPY: &[u8] = b"SSHTools.master.key.v1";

const HMAC_LEN: usize = 32;
const IV_LEN: usize = 16;
const FERNET_HEADER_LEN: usize = 1 + 8 + IV_LEN; // version(1) + timestamp(8) + IV(16)

fn default_key_path() -> PathBuf {
    #[cfg(target_os = "windows")]
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    #[cfg(not(target_os = "windows"))]
    let base = dirs::config_dir().unwrap_or_else(|| {
        dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".config")
    });
    base.join("SSHTools").join("master.key")
}

// ===== Windows DPAPI =====
#[cfg(target_os = "windows")]
fn dpapi_unprotect(blob: &[u8], entropy: &[u8]) -> Result<Vec<u8>, String> {
    use windows::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let make_blob = |data: &[u8]| CRYPT_INTEGER_BLOB {
        cbData: data.len() as _,
        pbData: data.as_ptr() as *mut _,
    };
    let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    unsafe {
        let ok = CryptUnprotectData(
            &make_blob(blob),
            None,
            Some(&make_blob(entropy)),
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out,
        );
        if ok.is_err() || out.pbData.is_null() || out.cbData == 0 {
            return Err("CryptUnprotectData 失败".into());
        }
        let slice = std::slice::from_raw_parts(out.pbData, out.cbData as usize);
        let result = slice.to_vec();
        Ok(result)
    }
}
#[cfg(not(target_os = "windows"))]
fn dpapi_unprotect(_blob: &[u8], _entropy: &[u8]) -> Result<Vec<u8>, String> {
    Err("非 Windows 环境，不支持 DPAPI".into())
}

#[cfg(target_os = "windows")]
fn dpapi_protect(blob: &[u8], entropy: &[u8]) -> Result<Vec<u8>, String> {
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let make_blob = |data: &[u8]| CRYPT_INTEGER_BLOB {
        cbData: data.len() as _,
        pbData: data.as_ptr() as *mut _,
    };
    let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    unsafe {
        let ok = CryptProtectData(
            &make_blob(blob),
            None,
            Some(&make_blob(entropy)),
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out,
        );
        if ok.is_err() || out.pbData.is_null() || out.cbData == 0 {
            return Err("CryptProtectData 失败".into());
        }
        Ok(std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec())
    }
}

fn random_bytes(len: usize) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; len];
    getrandom::getrandom(&mut buf).map_err(|e| format!("生成随机数失败：{e}"))?;
    Ok(buf)
}

/// 首次加密时创建主密钥：Windows 用 DPAPI 保护，Unix 用 0600 权限文件
fn ensure_master_key() -> Result<[u8; KEY_BYTES], String> {
    if let Some(key) = load_master_key() {
        return Ok(key);
    }
    let path = default_key_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建密钥目录失败：{e}"))?;
    }
    let key_vec = random_bytes(KEY_BYTES)?;
    let mut key = [0u8; KEY_BYTES];
    key.copy_from_slice(&key_vec);

    #[cfg(target_os = "windows")]
    let raw = {
        let protected = dpapi_protect(&key, ENTROPY)?;
        let mut out = Vec::with_capacity(MAGIC_DPAPI.len() + protected.len());
        out.extend_from_slice(MAGIC_DPAPI);
        out.extend_from_slice(&protected);
        out
    };
    #[cfg(not(target_os = "windows"))]
    let raw = {
        let mut out = Vec::with_capacity(MAGIC_RAW.len() + key.len());
        out.extend_from_slice(MAGIC_RAW);
        out.extend_from_slice(&key);
        out
    };

    std::fs::write(&path, &raw).map_err(|e| format!("保存主密钥失败：{e}"))?;
    #[cfg(not(target_os = "windows"))]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(key)
}

// ===== 主密钥 =====

fn load_master_key() -> Option<[u8; KEY_BYTES]> {
    let path = default_key_path();
    let raw = std::fs::read(&path).ok()?;
    let key = if raw.starts_with(MAGIC_DPAPI) {
        dpapi_unprotect(&raw[MAGIC_DPAPI.len()..], ENTROPY).ok()?
    } else if raw.starts_with(MAGIC_RAW) {
        raw[MAGIC_RAW.len()..].to_vec()
    } else {
        dpapi_unprotect(&raw, ENTROPY).ok()?
    };
    if key.len() != KEY_BYTES {
        return None;
    }
    let mut arr = [0u8; KEY_BYTES];
    arr.copy_from_slice(&key);
    Some(arr)
}

fn master_key() -> Option<[u8; KEY_BYTES]> {
    static KEY: OnceLock<Option<[u8; KEY_BYTES]>> = OnceLock::new();
    KEY.get_or_init(load_master_key).as_ref().map(|k| *k)
}

// ===== PKCS7 unpad =====

fn pkcs7_unpad(data: &mut Vec<u8>) -> Result<(), String> {
    if data.is_empty() {
        return Err("密文空".into());
    }
    let pad = data[data.len() - 1] as usize;
    if pad == 0 || pad > 16 || pad > data.len() {
        return Err("PKCS7 padding 非法".into());
    }
    for &b in &data[data.len() - pad..] {
        if b as usize != pad {
            return Err("PKCS7 padding 内容不一致".into());
        }
    }
    data.truncate(data.len() - pad);
    Ok(())
}

// ===== Fernet 解密 =====
// Key(32) = AES_key(16) || HMAC_key(16)
// Token = b64url( 0x80 + timestamp(8BE) + IV(16) + ciphertext + HMAC-SHA256 )

fn fernet_decrypt(key_bytes: &[u8; KEY_BYTES], token_b64: &str) -> Result<Vec<u8>, String> {
    let token = base64::engine::general_purpose::URL_SAFE
        .decode(token_b64)
        .map_err(|e| format!("base64 解码失败: {e}"))?;
    if token.len() < FERNET_HEADER_LEN + HMAC_LEN + 16 {
        return Err("token 太短".into());
    }
    if token[0] != 0x80 {
        return Err(format!("不支持的 Fernet 版本 0x{:02x}", token[0]));
    }

    let hmac_key = &key_bytes[..16];
    let aes_key = &key_bytes[16..];
    let iv = &token[9..25];
    let ct_end = token.len() - HMAC_LEN;
    let signed = &token[..ct_end];
    let ciphertext = &token[FERNET_HEADER_LEN..ct_end];
    let sig = &token[ct_end..];

    // HMAC-SHA256 验签
    let mut mac = <Hmac<Sha256> as hmac::Mac>::new_from_slice(hmac_key)
        .map_err(|e| format!("HMAC key: {e}"))?;
    mac.update(signed);
    let got = mac.finalize().into_bytes();
    if got.as_slice() != sig {
        return Err("HMAC 校验失败（密钥错误或数据被篡改）".into());
    }

    // AES-128-CBC 手动解密
    let mut aes = Aes128::new_from_slice(aes_key)
        .map_err(|_| "AES key 长度非法".to_string())?;
    let mut prev_ct: [u8; 16] = iv.try_into().map_err(|_| "IV 长度非法".to_string())?;
    let mut plain: Vec<u8> = Vec::with_capacity(ciphertext.len());

    for chunk in ciphertext.chunks(16) {
        let ct_block: [u8; 16] = chunk.try_into().map_err(|_| "ciphertext 长度非法".to_string())?;

        // AES-ECB 解密
        let mut tmp = ct_block;
        {
            let ga = GenericArray::from_mut_slice(&mut tmp);
            aes.decrypt_block_mut(ga);
        }

        // CBC: tmp XOR 上一块密文
        let mut pt = [0u8; 16];
        for i in 0..16 {
            pt[i] = prev_ct[i] ^ tmp[i];
        }
        plain.extend_from_slice(&pt);

        prev_ct = ct_block;
    }

    pkcs7_unpad(&mut plain)?;
    Ok(plain)
}

// ===== Fernet 加密 =====

fn fernet_encrypt(key_bytes: &[u8; KEY_BYTES], plain: &[u8]) -> Result<String, String> {
    let iv_vec = random_bytes(IV_LEN)?;
    let iv: [u8; IV_LEN] = iv_vec.try_into().map_err(|_| "IV 长度非法".to_string())?;
    let mut data = plain.to_vec();
    let pad = 16 - (data.len() % 16);
    data.extend(std::iter::repeat(pad as u8).take(pad));

    let mut aes = Aes128::new_from_slice(&key_bytes[16..])
        .map_err(|_| "AES key 长度非法".to_string())?;
    let mut prev = iv;
    let mut ct: Vec<u8> = Vec::with_capacity(data.len());
    for chunk in data.chunks(16) {
        let mut block: [u8; 16] = chunk.try_into().map_err(|_| "明文分块非法".to_string())?;
        for i in 0..16 {
            block[i] ^= prev[i];
        }
        {
            let ga = GenericArray::from_mut_slice(&mut block);
            aes.encrypt_block_mut(ga);
        }
        ct.extend_from_slice(&block);
        prev = block;
    }

    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut token = Vec::with_capacity(1 + 8 + IV_LEN + ct.len() + HMAC_LEN);
    token.push(0x80);
    token.extend_from_slice(&ts.to_be_bytes());
    token.extend_from_slice(&iv);
    token.extend_from_slice(&ct);

    let mut mac = <Hmac<Sha256> as hmac::Mac>::new_from_slice(&key_bytes[..16])
        .map_err(|e| format!("HMAC key: {e}"))?;
    mac.update(&token);
    token.extend_from_slice(&mac.finalize().into_bytes());
    Ok(base64::engine::general_purpose::URL_SAFE.encode(token))
}

// ===== 对外接口 =====

pub fn is_encrypted(text: &str) -> bool {
    !text.is_empty() && text.starts_with(PREFIX)
}

/// 写入数据库前的凭据加密；空串和已加密内容原样返回
pub fn encrypt(text: &str) -> String {
    if text.is_empty() || is_encrypted(text) {
        return text.to_string();
    }
    match ensure_master_key().and_then(|key| fernet_encrypt(&key, text.as_bytes())) {
        Ok(token) => format!("{PREFIX}{token}"),
        Err(e) => {
            eprintln!("[secrets] 凭据加密失败，暂以明文保存: {e}");
            text.to_string()
        }
    }
}

pub fn decrypt(text: &str) -> Option<String> {
    if text.is_empty() {
        return Some(String::new());
    }
    if !is_encrypted(text) {
        return Some(text.to_string());
    }
    let k = master_key()?;
    match fernet_decrypt(&k, &text[PREFIX.len()..]) {
        Ok(bytes) => String::from_utf8(bytes).ok(),
        Err(e) => {
            eprintln!("[secrets] Fernet 解密失败: {e}");
            None
        }
    }
}

pub fn resolve_password(raw: &str) -> Option<String> {
    if raw.is_empty() {
        return None;
    }
    match decrypt(raw) {
        Some(pw) if pw.is_empty() => None,
        Some(pw) => Some(pw),
        None => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn plaintext_passthrough() {
        assert_eq!(decrypt("hunter2"), Some("hunter2".into()));
        assert_eq!(decrypt(""), Some("".into()));
    }
    #[test]
    fn recognizes_prefix() {
        assert!(is_encrypted("enc:v1:abc"));
        assert!(!is_encrypted("hunter2"));
    }
    #[test]
    fn fernet_roundtrip() {
        let key = [7u8; KEY_BYTES];
        let token = fernet_encrypt(&key, "SshTest!2026中文".as_bytes()).unwrap();
        let plain = fernet_decrypt(&key, &token).unwrap();
        assert_eq!(String::from_utf8(plain).unwrap(), "SshTest!2026中文");
    }
}
