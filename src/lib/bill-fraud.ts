/**
 * Bill fraud / plausibility engine.
 *
 * Signals (each adds to a 0..1 fraud score):
 *  - duplicate image   : perceptual hash (dHash) very close to a bill already in the system
 *  - future / stale date
 *  - amount implausible
 *  - items do not add up to the total
 *  - shop-name mismatch (fuzzy match between OCR header and the shop it is claimed for)
 *  - invalid GSTIN (format + checksum) or GSTIN that differs from the shop's registered one
 *  - editor traces in metadata (Photoshop, GIMP, Canva...), very low resolution
 */

import sharp from 'sharp';
import type { ParsedBill } from './bill-parser';

export interface FraudFlag {
  code: string;
  severity: number; // contribution to the fraud score (0..1)
  message: string;
}

export interface FraudReport {
  score: number; // 0..1
  flags: FraudFlag[];
  blocked: boolean; // too suspicious to verify automatically
}

export const BLOCK_THRESHOLD = 0.7;

// ------------------------------------------------------------------
// Perceptual hash (dHash 256 bit: 16 rows x 16 gradients; fine enough to tell two receipts with the same layout apart)
// ------------------------------------------------------------------

export async function perceptualHash(image: Buffer): Promise<string> {
  const { data } = await sharp(image)
    .rotate()
    .grayscale()
    .normalise()
    .resize(17, 16, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });

  let bits = '';
  for (let y = 0; y < 16; y += 1) {
    for (let x = 0; x < 16; x += 1) {
      bits += data[y * 17 + x] > data[y * 17 + x + 1] ? '1' : '0';
    }
  }
  let hex = '';
  for (let i = 0; i < 256; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}

export function hammingDistance(a: string, b: string): number {
  if (a.length !== b.length) return Math.max(a.length, b.length) * 4;
  let dist = 0;
  for (let i = 0; i < a.length; i += 1) {
    let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (x) {
      dist += x & 1;
      x >>= 1;
    }
  }
  return dist;
}

export interface KnownBill {
  id: string;
  imageHash: string | null;
  billNumber?: string | null;
  totalAmount?: number | null;
  billDate?: Date | string | null;
}

function sameDay(a?: Date | string | null, b?: Date | string | null) {
  if (!a || !b) return false;
  return new Date(a).toISOString().slice(0, 10) === new Date(b).toISOString().slice(0, 10);
}

/**
 * Duplicate-bill detection. A perceptual hash alone is NOT enough: two different receipts printed
 * with the same template look alike at low resolution (tested: different bill 11/256 bits vs same bill
 * re-compressed 8/256). So a near match must be CONFIRMED by the parsed fields:
 *   - distance <= 3 bits (practically the same file)                         => duplicate
 *   - distance <= 20 bits AND (same bill number OR same total + same date)    => duplicate
 */
export function findDuplicateBill(
  hash: string,
  parsed: { billNumber?: string; totalAmount?: number; date?: string },
  known: KnownBill[]
): { id: string; distance: number } | null {
  let best: { id: string; distance: number } | null = null;
  for (const k of known) {
    if (!k.imageHash) continue;
    const d = hammingDistance(hash, k.imageHash);
    if (d > 20) continue;
    const sameNumber = !!parsed.billNumber && !!k.billNumber && parsed.billNumber.toLowerCase() === k.billNumber.toLowerCase();
    const sameTotalAndDate =
      parsed.totalAmount !== undefined &&
      k.totalAmount != null &&
      Math.abs(parsed.totalAmount - k.totalAmount) < 0.01 &&
      sameDay(parsed.date, k.billDate);
    if (d <= 3 || sameNumber || sameTotalAndDate) {
      if (!best || d < best.distance) best = { id: k.id, distance: d };
    }
  }
  return best;
}

// ------------------------------------------------------------------
// GSTIN validation (format + mod-36 checksum)
// ------------------------------------------------------------------

const GST_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

export function isValidGstin(gstin: string): boolean {
  const g = gstin.trim().toUpperCase();
  if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g)) return false;
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const v = GST_CHARS.indexOf(g[i]);
    const product = v * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  const check = GST_CHARS[(36 - (sum % 36)) % 36];
  return check === g[14];
}

/** helper for tests / seed data: append the correct check digit to a 14 char GSTIN body */
export function gstinCheckChar(first14: string): string {
  const g = first14.toUpperCase();
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const v = GST_CHARS.indexOf(g[i]);
    const product = v * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return GST_CHARS[(36 - (sum % 36)) % 36];
}

// ------------------------------------------------------------------
// Fuzzy shop name similarity
// ------------------------------------------------------------------

function normalizeName(s: string) {
  return s
    .toLowerCase()
    .replace(/\b(pvt|ltd|llp|co|company|the|and|&|store|stores|shop|shoppe|mart)\b/g, ' ')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 1; j <= n; j += 1) dp[0][j] = j;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[m][n];
}

export function nameSimilarity(a: string, b: string): number {
  const x = normalizeName(a);
  const y = normalizeName(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const charSim = 1 - levenshtein(x, y) / Math.max(x.length, y.length);
  // token-set similarity (word order / extra words tolerant)
  const tx = new Set(x.split(' '));
  const ty = new Set(y.split(' '));
  let inter = 0;
  for (const t of tx) {
    if (ty.has(t)) inter += 1;
    else if ([...ty].some((u) => u.length > 3 && t.length > 3 && 1 - levenshtein(t, u) / Math.max(t.length, u.length) >= 0.75)) inter += 0.8;
  }
  const tokenSim = inter / Math.max(tx.size, ty.size);
  return Math.max(charSim, tokenSim);
}

export function bestNameSimilarity(candidates: string[], shopName: string): number {
  return candidates.reduce((best, c) => Math.max(best, nameSimilarity(c, shopName)), 0);
}

// ------------------------------------------------------------------
// Image forensics (lightweight, honest "indicators", not proof)
// ------------------------------------------------------------------

const EDITOR_SIGNATURES = ['photoshop', 'gimp', 'canva', 'pixlr', 'snapseed', 'lightroom', 'affinity', 'paint.net', 'picsart'];

export async function imageIndicators(image: Buffer): Promise<FraudFlag[]> {
  const flags: FraudFlag[] = [];
  try {
    const meta = await sharp(image).metadata();
    const hay = Buffer.concat([meta.exif ?? Buffer.alloc(0), meta.xmp ?? Buffer.alloc(0), meta.iptc ?? Buffer.alloc(0)])
      .toString('latin1')
      .toLowerCase();
    const editor = EDITOR_SIGNATURES.find((s) => hay.includes(s));
    if (editor) {
      flags.push({ code: 'EDITOR_TRACE', severity: 0.35, message: `Image metadata mentions an editing tool (${editor}).` });
    }
    if ((meta.width ?? 0) < 400 || (meta.height ?? 0) < 400) {
      flags.push({ code: 'LOW_RESOLUTION', severity: 0.1, message: 'Image resolution is very low; bill may be unreadable.' });
    }
  } catch {
    flags.push({ code: 'UNREADABLE_IMAGE', severity: 0.3, message: 'Image could not be decoded.' });
  }
  return flags;
}

// ------------------------------------------------------------------
// Main evaluation
// ------------------------------------------------------------------

export interface FraudInput {
  parsed: Pick<ParsedBill, 'billNumber' | 'shopNameCandidates' | 'date' | 'totalAmount' | 'gstin' | 'items'>;
  claimedShop?: { name: string; gstNumber?: string | null } | null;
  billDate?: Date | null;
  duplicateOf?: { id: string; distance: number } | null;
  imageFlags?: FraudFlag[];
  now?: Date;
}

export function evaluateBillFraud(input: FraudInput): FraudReport {
  const now = input.now ?? new Date();
  const flags: FraudFlag[] = [...(input.imageFlags ?? [])];
  const { parsed } = input;

  if (input.duplicateOf) {
    flags.push({
      code: 'DUPLICATE_IMAGE',
      severity: input.duplicateOf.distance <= 6 ? 0.9 : 0.7,
      message: 'This bill photo looks like one that was already uploaded.',
    });
  }

  const date = input.billDate ?? (parsed.date ? new Date(parsed.date) : null);
  if (date && !Number.isNaN(date.getTime())) {
    const ageDays = (now.getTime() - date.getTime()) / 86_400_000;
    if (ageDays < -1) flags.push({ code: 'FUTURE_DATE', severity: 0.5, message: 'Bill date is in the future.' });
    else if (ageDays > 90) flags.push({ code: 'STALE_BILL', severity: 0.25, message: 'Bill is more than 90 days old.' });
  } else {
    flags.push({ code: 'NO_DATE', severity: 0.1, message: 'Could not read a date from the bill.' });
  }

  const total = parsed.totalAmount;
  if (total === undefined || !Number.isFinite(total) || total <= 0) {
    flags.push({ code: 'NO_TOTAL', severity: 0.15, message: 'Could not read the total amount.' });
  } else if (total > 500_000) {
    flags.push({ code: 'AMOUNT_TOO_HIGH', severity: 0.3, message: 'Amount is unusually high for a local shop.' });
  }

  if (total && parsed.items.length >= 2) {
    const sum = parsed.items.reduce((s, i) => s + i.amount, 0);
    // GST and rounding can add a bit; allow 18% + Rs 5
    if (sum > 0 && (total < sum - 5 || total > sum * 1.18 + 5)) {
      flags.push({ code: 'ITEMS_TOTAL_MISMATCH', severity: 0.25, message: 'Line items do not add up to the total.' });
    }
  }

  if (!parsed.billNumber) flags.push({ code: 'NO_BILL_NUMBER', severity: 0.1, message: 'No bill number found.' });

  if (input.claimedShop) {
    const sim = bestNameSimilarity(parsed.shopNameCandidates, input.claimedShop.name);
    if (parsed.shopNameCandidates.length && sim < 0.5) {
      flags.push({
        code: 'SHOP_NAME_MISMATCH',
        severity: 0.4,
        message: `Shop name on the bill does not match "${input.claimedShop.name}".`,
      });
    }
    if (parsed.gstin) {
      if (!isValidGstin(parsed.gstin)) {
        flags.push({ code: 'INVALID_GSTIN', severity: 0.3, message: 'GSTIN on the bill fails the checksum.' });
      } else if (input.claimedShop.gstNumber && input.claimedShop.gstNumber.toUpperCase() !== parsed.gstin.toUpperCase()) {
        flags.push({ code: 'GSTIN_MISMATCH', severity: 0.5, message: "GSTIN on the bill differs from the shop's registered GSTIN." });
      }
    }
  }

  // combine with noisy-OR so many small flags add up but never exceed 1
  const score = 1 - flags.reduce((p, f) => p * (1 - clamp01(f.severity)), 1);
  return { score: Math.round(score * 1000) / 1000, flags, blocked: score >= BLOCK_THRESHOLD };
}

function clamp01(x: number) {
  return Math.max(0, Math.min(1, x));
}
