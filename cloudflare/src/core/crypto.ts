const enc = new TextEncoder();
const dec = new TextDecoder();

export async function sha256Hex(input: string | ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = typeof input === "string" ? enc.encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomHex(byteCount: number): string {
  const buf = new Uint8Array(byteCount);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function generatePatToken(): Promise<{ raw: string; hash: string; prefix: string }> {
  const secret = randomHex(24);
  const raw = `bb_live_${secret}`;
  const hash = await sha256Hex(raw);
  const prefix = raw.slice(0, 16);
  return { raw, hash, prefix };
}

async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: enc.encode("bookbridge-byok-v1"),
      info: enc.encode("aes-gcm-key"),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function toB64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function fromB64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function encryptSecret(masterSecret: string, plaintext: string): Promise<string> {
  if (!plaintext) return "";
  const key = await deriveAesKey(masterSecret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(plaintext));
  return `${toB64(iv)}.${toB64(new Uint8Array(ct))}`;
}

export async function decryptSecret(masterSecret: string, packed: string): Promise<string> {
  if (!packed || !packed.includes(".")) return "";
  const [ivB64, ctB64] = packed.split(".", 2);
  const key = await deriveAesKey(masterSecret);
  const iv = fromB64(ivB64);
  const ct = fromB64(ctB64);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
  return dec.decode(plain);
}
