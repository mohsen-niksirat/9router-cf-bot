/**
 * Native WebCrypto security helpers for Cloudflare Workers:
 * - AES-256-GCM encryption for user API keys at rest
 * - HMAC-SHA256 verification for Telegram Mini App initData
 * - Masking, Base64, and message fingerprinting
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

export function uint8ToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToUint8(b64) {
  const binary = atob(String(b64 || '').replace(/[^A-Za-z0-9+/=]/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function base64DecodeString(str) {
  try {
    return dec.decode(base64ToUint8(str));
  } catch {
    return '';
  }
}

async function importAesKey(secretStr) {
  const raw = await crypto.subtle.digest('SHA-256', enc.encode(String(secretStr || 'fallback-dev-secret')));
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/**
 * Encrypt plaintext with AES-256-GCM. Format: `gcm:<base64(iv[12] || ciphertext+tag)>`
 */
export async function encryptKey(plaintext, secret) {
  if (!plaintext) return null;
  const key = await importAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ctBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(String(plaintext)));
  const ct = new Uint8Array(ctBuf);
  const out = new Uint8Array(12 + ct.length);
  out.set(iv, 0);
  out.set(ct, 12);
  return `gcm:${uint8ToBase64(out)}`;
}

/**
 * Decrypt a `gcm:...` ciphertext back to plaintext.
 */
export async function decryptKey(cipher, secret) {
  if (!cipher || typeof cipher !== 'string') return '';
  if (!cipher.startsWith('gcm:')) return '';
  try {
    const data = base64ToUint8(cipher.slice(4));
    if (data.length < 13) return '';
    const iv = data.slice(0, 12);
    const ct = data.slice(12);
    const key = await importAesKey(secret);
    const ptBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    return dec.decode(ptBuf);
  } catch {
    return '';
  }
}

export function maskKey(plaintext) {
  if (!plaintext || plaintext.length < 12) return '••••••••';
  return `${plaintext.slice(0, 6)}••••${plaintext.slice(-4)}`;
}

export function fingerprint(text) {
  const s = String(text || '');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return `${h}-${s.length}`;
}

/**
 * Verify Telegram WebApp initData signature per official Telegram docs:
 * secret_key = HMAC-SHA256("WebAppData", bot_token)
 * hash       = hex(HMAC-SHA256(secret_key, data_check_string))
 * Returns parsed user object on success, or null if invalid/expired.
 */
export async function verifyTelegramInitData(initDataRaw, botToken, maxAgeSec = 86400) {
  if (!initDataRaw || !botToken) return null;
  try {
    const params = new URLSearchParams(initDataRaw);
    const hash = params.get('hash');
    if (!hash) return null;

    const authDate = parseInt(params.get('auth_date') || '0', 10);
    if (maxAgeSec > 0 && authDate > 0) {
      const now = Math.floor(Date.now() / 1000);
      if (now - authDate > maxAgeSec) return null;
    }

    const pairs = [];
    for (const [k, v] of params.entries()) {
      if (k !== 'hash') pairs.push(`${k}=${v}`);
    }
    pairs.sort();
    const dataCheckString = pairs.join('\n');

    const webAppKey = await crypto.subtle.importKey(
      'raw',
      enc.encode('WebAppData'),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const secretKeyBytes = await crypto.subtle.sign('HMAC', webAppKey, enc.encode(botToken));
    const secretKey = await crypto.subtle.importKey(
      'raw',
      secretKeyBytes,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const sigBuf = await crypto.subtle.sign('HMAC', secretKey, enc.encode(dataCheckString));
    const computedHex = Array.from(new Uint8Array(sigBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');

    if (computedHex.length !== hash.length) return null;
    let diff = 0;
    for (let i = 0; i < computedHex.length; i++) {
      diff |= computedHex.charCodeAt(i) ^ hash.toLowerCase().charCodeAt(i);
    }
    if (diff !== 0) return null;

    const userJson = params.get('user');
    if (!userJson) return null;
    const user = JSON.parse(userJson);
    return user && user.id ? user : null;
  } catch {
    return null;
  }
}
