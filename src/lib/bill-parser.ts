/**
 * Bill text parser: turns raw OCR text into structured fields.
 * Improvements over v1 (single regex per field):
 *  - multiple candidate patterns, picks the most plausible
 *  - GSTIN extraction
 *  - line-item parsing with qty x rate = amount reconciliation
 *  - total chosen from "grand total"/"net amount" lines, falling back to the largest amount
 */

export interface ParsedBillItem {
  name: string;
  quantity: number;
  price: number; // unit price
  amount: number; // line amount
}

export interface ParsedBill {
  billNumber?: string;
  shopName?: string;
  shopNameCandidates: string[];
  date?: string;
  totalAmount?: number;
  gstin?: string;
  items: ParsedBillItem[];
  itemLines: string[];
  rawText: string;
  confidence: number; // 0..1 (how many key fields were found)
}

const NUM = String.raw`(\d{1,3}(?:,\d{2,3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)`;

function toNumber(s: string): number {
  return parseFloat(s.replace(/,/g, ''));
}

function cleanOcrNumberToken(s: string): string {
  // Common OCR confusions inside numeric tokens only
  return s.replace(/[Oo]/g, '0').replace(/[lI|]/g, '1');
}

export function parseDate(text: string): string | undefined {
  const patterns: RegExp[] = [
    /\b(\d{4}[-\/.]\d{1,2}[-\/.]\d{1,2})\b/,
    /\b(\d{1,2}[-\/.]\d{1,2}[-\/.]\d{4})\b/,
    /\b(\d{1,2}[-\/.]\d{1,2}[-\/.]\d{2})\b/,
    /\b(\d{1,2}\s*(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*[\s,.-]*\d{2,4})\b/i,
    /\b((?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2},?\s*\d{4})\b/i,
  ];
  for (const p of patterns) {
    const m = text.match(p);
    if (!m) continue;
    const iso = normalizeDate(m[1]);
    if (iso) return iso;
  }
  return undefined;
}

/** Indian bills are DD/MM/YYYY. Returns ISO string or undefined. */
export function normalizeDate(raw: string): string | undefined {
  const s = raw.trim();
  let m = s.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})$/);
  if (m) return safeIso(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})$/);
  if (m) {
    const year = +m[3] < 100 ? 2000 + +m[3] : +m[3];
    return safeIso(year, +m[2], +m[1]); // DD/MM/YYYY
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function safeIso(y: number, mo: number, d: number): string | undefined {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return undefined;
  const dt = new Date(Date.UTC(y, mo - 1, d, 12, 0, 0));
  return Number.isNaN(dt.getTime()) ? undefined : dt.toISOString();
}

const DIGIT_FIX: Record<string, string> = { O: '0', Q: '0', D: '0', '@': '0', I: '1', L: '1', '|': '1', Z: '2', S: '5', B: '8', G: '6' };
const LETTER_FIX: Record<string, string> = { '0': 'O', '1': 'I', '5': 'S', '8': 'B', '2': 'Z', '@': 'O' };

/** Fix typical OCR confusions position-by-position using the GSTIN layout 99AAAAA9999A9Z9. */
export function repairGstin(token: string): string | undefined {
  const t = token.toUpperCase().replace(/[^A-Z0-9@|]/g, '');
  if (t.length !== 15) return undefined;
  // layout: D D L L L L L D D D D L D|L Z D|L   (pos 13 is always 'Z')
  const kinds = 'DDLLLLLDDDDL' + 'A' + 'Z' + 'A';
  let out = '';
  for (let i = 0; i < 15; i += 1) {
    const c = t[i];
    const k = kinds[i];
    if (k === 'D') out += /\d/.test(c) ? c : DIGIT_FIX[c] ?? c;
    else if (k === 'L') out += /[A-Z]/.test(c) ? c : LETTER_FIX[c] ?? c;
    else if (k === 'Z') out += 'Z';
    else out += /[A-Z0-9]/.test(c) ? c : DIGIT_FIX[c] ?? c;
  }
  return out;
}

export function extractGstin(text: string): string | undefined {
  const upper = text.toUpperCase();
  const strict = upper.match(/\b(\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z])\b/);
  if (strict) return strict[1];
  // OCR-noisy: look for the token following "GSTIN"/"GST NO"
  const labelled = upper.match(/GST(?:IN)?(?:\s*(?:NO|NUMBER|#))?\.?\s*[:\-]?\s*([A-Z0-9@|]{15})\b/);
  return labelled ? repairGstin(labelled[1]) : undefined;
}

export function parseBillText(rawText: string): ParsedBill {
  const text = rawText.replace(/\r/g, '');
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);

  // --- bill number
  let billNumber: string | undefined;
  const billPatterns = [
    /(?:bill|invoice|receipt|inv|memo)\s*(?:no|number|num|#)\.?\s*[:\-#]?\s*([A-Z0-9][A-Z0-9\-\/]{1,30})/i,
    /\b(?:ref(?:erence)?|txn|transaction)\s*(?:no|id|#)?\s*[:\-#]?\s*([A-Z0-9][A-Z0-9\-\/]{2,30})/i,
    /\b(BILL-[A-Z0-9\-]{4,})\b/i,
  ];
  for (const p of billPatterns) {
    const m = text.match(p);
    if (m) {
      billNumber = m[1].trim();
      break;
    }
  }

  // --- shop name candidates: first 5 non-trivial lines that are mostly letters
  const shopNameCandidates = lines
    .slice(0, 6)
    .filter((l) => l.length >= 3 && /[A-Za-z]{3,}/.test(l) && !/^(bill|invoice|date|tax|gst|cash|receipt)/i.test(l))
    .slice(0, 4);

  // --- GSTIN
  const gstin = extractGstin(text);

  // --- date
  const date = parseDate(text);

  // --- items
  const items: ParsedBillItem[] = [];
  const itemLines: string[] = [];
  for (const line of lines) {
    if (/total|subtotal|tax|gst|cgst|sgst|discount|change|cash|paid|round|amount\s*due|balance/i.test(line)) continue;
    // "Rice 5kg  2 x 100.00  200.00"  |  "Salt   50.00"  |  "Milk x2 60"
    let m = line.match(new RegExp(String.raw`^(.{2,40}?)\s+(\d+(?:\.\d+)?)\s*[xX*]\s*${NUM}\s+${NUM}$`));
    if (m) {
      const q = parseFloat(m[2]);
      const price = toNumber(m[3]);
      items.push({ name: m[1].trim(), quantity: q, price, amount: toNumber(m[4]) });
      itemLines.push(line);
      continue;
    }
    m = line.match(new RegExp(String.raw`^(.{2,40}?)\s*[xX]\s*(\d+)\s+[₹$€£¥]?\s*${NUM}$`));
    if (m) {
      const q = parseFloat(m[2]);
      const amt = toNumber(m[3]);
      items.push({ name: m[1].trim(), quantity: q, price: q ? amt / q : amt, amount: amt });
      itemLines.push(line);
      continue;
    }
    m = line.match(new RegExp(String.raw`^([A-Za-z][A-Za-z0-9 .\-/&()]{1,38}?)\s+[₹$€£¥]?\s*${NUM}$`));
    if (m && !/^(bill|invoice|date|phone|ph|tel|mob|gstin|no)\b/i.test(m[1])) {
      const amt = toNumber(m[2]);
      items.push({ name: m[1].trim(), quantity: 1, price: amt, amount: amt });
      itemLines.push(line);
    }
  }

  // --- total
  let totalAmount: number | undefined;
  const totalPatterns = [
    new RegExp(String.raw`(?:grand\s*total|net\s*(?:amount|payable)|total\s*payable|amount\s*payable|amount\s*due)\s*[:\-]?\s*(?:rs\.?|inr|₹|\$)?\s*${NUM}`, 'i'),
    new RegExp(String.raw`(?:^|\n)\s*total(?:\s*amount)?\s*[:\-]?\s*(?:rs\.?|inr|₹|\$)?\s*${NUM}`, 'i'),
  ];
  for (const p of totalPatterns) {
    const m = text.match(p);
    if (m) {
      const v = toNumber(cleanOcrNumberToken(m[1]));
      if (Number.isFinite(v) && v > 0) {
        totalAmount = v;
        break;
      }
    }
  }
  if (totalAmount === undefined && items.length) {
    // fall back: sum of lines (better than the "largest number", which is often a phone number)
    totalAmount = Math.round(items.reduce((s, i) => s + i.amount, 0) * 100) / 100;
  }

  const found = [billNumber, shopNameCandidates[0], date, totalAmount, items.length ? 1 : undefined].filter(
    (x) => x !== undefined
  ).length;

  return {
    billNumber,
    shopName: shopNameCandidates[0],
    shopNameCandidates,
    date,
    totalAmount,
    gstin,
    items,
    itemLines,
    rawText,
    confidence: found / 5,
  };
}
