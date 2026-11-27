/**
 * Signed bill QR codes (Ed25519).
 *
 * When a shopkeeper generates a bill, the server signs a compact canonical
 * payload (bill id, number, shop, amount, date, hash of items). The signature
 * + payload are embedded in a QR token printed on the PDF bill.
 *
 *   token = base64url(JSON payload) + "." + base64url(Ed25519 signature)
 *
 * Anyone holding the PUBLIC key can verify a bill offline; only the server
 * (private key) can create valid bills. If a single rupee or item is changed
 * after signing, verification fails => tamper evidence.
 *
 * Key material: set BILL_SIGNING_SECRET (any long random string). The Ed25519
 * key pair is derived deterministically from it, so it is stable across restarts.
 */

import { createHash, createPrivateKey, createPublicKey, sign, verify, KeyObject } from 'crypto';

export interface BillSignPayload {
  v: 1;
  id: string; // bill id
  n: string; // bill number
  s: string; // shop id
  a: string; // amount, fixed 2 decimals
  d: string; // ISO date
  h: string; // first 16 hex chars of sha256(items canonical JSON)
}

export interface BillLike {
  id: string;
  billNumber: string;
  shopId: string;
  totalAmount: number;
  billDate: Date | string;
  items?: string | null; // JSON string as stored in DB
}

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

let cachedPrivate: KeyObject | null = null;
let cachedPublic: KeyObject | null = null;

function getSecret(): string {
  const secret = process.env.BILL_SIGNING_SECRET || process.env.JWT_SECRET;
  if (!secret) {
    // Dev fallback so the project runs out-of-the-box. Set BILL_SIGNING_SECRET in production!
    return 'dev-only-bill-signing-secret-change-me';
  }
  return secret;
}

function loadKeys() {
  if (cachedPrivate && cachedPublic) return { privateKey: cachedPrivate, publicKey: cachedPublic };
  const seed = createHash('sha256').update(`trustscore-bill-signing-v1:${getSecret()}`).digest();
  cachedPrivate = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  cachedPublic = createPublicKey(cachedPrivate);
  return { privateKey: cachedPrivate, publicKey: cachedPublic };
}

export function getPublicKeyPem(): string {
  return loadKeys().publicKey.export({ type: 'spki', format: 'pem' }).toString();
}

function b64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString('base64url');
}

function canonicalItems(items?: string | null): string {
  if (!items) return '[]';
  try {
    const parsed = JSON.parse(items) as Array<{ name?: string; quantity?: number; price?: number }>;
    return JSON.stringify(
      parsed.map((i) => ({
        name: String(i.name ?? '').trim(),
        quantity: Number(i.quantity ?? 0),
        price: Number(i.price ?? 0),
      }))
    );
  } catch {
    return items;
  }
}

export function buildPayload(bill: BillLike): BillSignPayload {
  const date = bill.billDate instanceof Date ? bill.billDate : new Date(bill.billDate);
  return {
    v: 1,
    id: bill.id,
    n: bill.billNumber,
    s: bill.shopId,
    a: Number(bill.totalAmount).toFixed(2),
    d: date.toISOString(),
    h: createHash('sha256').update(canonicalItems(bill.items)).digest('hex').slice(0, 16),
  };
}

function payloadBytes(payload: BillSignPayload): Buffer {
  // fixed key order => deterministic bytes
  return Buffer.from(
    JSON.stringify({ v: payload.v, id: payload.id, n: payload.n, s: payload.s, a: payload.a, d: payload.d, h: payload.h }),
    'utf8'
  );
}

export function signBill(bill: BillLike): { token: string; signature: string; payload: BillSignPayload } {
  const payload = buildPayload(bill);
  const bytes = payloadBytes(payload);
  const signature = sign(null, bytes, loadKeys().privateKey);
  const sig = b64url(signature);
  return { token: `${b64url(bytes)}.${sig}`, signature: sig, payload };
}

export type TokenCheck =
  | { ok: true; payload: BillSignPayload }
  | { ok: false; reason: 'MALFORMED' | 'BAD_SIGNATURE'; payload?: BillSignPayload };

export function verifyToken(token: string): TokenCheck {
  try {
    const [p, s] = token.trim().split('.');
    if (!p || !s) return { ok: false, reason: 'MALFORMED' };
    const bytes = Buffer.from(p, 'base64url');
    const payload = JSON.parse(bytes.toString('utf8')) as BillSignPayload;
    if (payload?.v !== 1 || !payload.id || !payload.n || !payload.s) return { ok: false, reason: 'MALFORMED' };
    const valid = verify(null, bytes, loadKeys().publicKey, Buffer.from(s, 'base64url'));
    return valid ? { ok: true, payload } : { ok: false, reason: 'BAD_SIGNATURE', payload };
  } catch {
    return { ok: false, reason: 'MALFORMED' };
  }
}

export type BillMatch = { matches: true } | { matches: false; differences: string[] };

/** Compare a signed payload with the CURRENT database bill. Any change after signing => mismatch. */
export function comparePayloadToBill(payload: BillSignPayload, bill: BillLike): BillMatch {
  const current = buildPayload(bill);
  const differences: string[] = [];
  if (payload.id !== current.id) differences.push('bill id');
  if (payload.n !== current.n) differences.push('bill number');
  if (payload.s !== current.s) differences.push('shop');
  if (payload.a !== current.a) differences.push(`amount (signed ${payload.a}, now ${current.a})`);
  if (payload.d !== current.d) differences.push('date');
  if (payload.h !== current.h) differences.push('items');
  return differences.length ? { matches: false, differences } : { matches: true };
}

export function getAppBaseUrl(): string {
  return (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000').replace(/\/$/, '');
}

/** URL printed inside the QR code. Scanning with any phone camera opens the app and auto-verifies. */
export function buildQrUrl(token: string): string {
  return `${getAppBaseUrl()}/?verify=${token}`;
}

/** Accepts either a full URL (from a camera app) or a bare token. */
export function extractToken(input: string): string {
  const trimmed = input.trim();
  try {
    const url = new URL(trimmed);
    const t = url.searchParams.get('verify');
    if (t) return t;
  } catch {
    /* not a URL */
  }
  return trimmed;
}
