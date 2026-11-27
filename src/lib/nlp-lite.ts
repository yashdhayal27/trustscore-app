/**
 * NLP layer v2 (TypeScript, works with or without the Python transformer service)
 *
 *  1. Lexicon sentiment with negation + intensifiers, English + Hinglish + Marathi (romanised)
 *  2. Clause-level ASPECT-BASED sentiment analysis (ABSA)
 *       "cheap but staff was rude"  ->  price +, behavior -
 *     Clauses are split on contrast words/punctuation; each aspect keyword is matched as a whole
 *     word; clause polarity can come from the XLM-R model (when the service is up) blended with
 *     the lexicon, otherwise lexicon only.
 *  3. Rating <-> text mismatch detection
 *  4. Complaint triage: category + urgency + suggested reply
 *  5. Extractive shop summary
 */

import { clamp } from './review-scoring';

export type Aspect = 'price' | 'quality' | 'behavior' | 'service';
export const ASPECTS: Aspect[] = ['price', 'quality', 'behavior', 'service'];

// ------------------------------------------------------------------
// Lexicon
// ------------------------------------------------------------------

const POSITIVE: Record<string, number> = {
  // English
  good: 1, great: 1.5, excellent: 2, amazing: 2, awesome: 1.8, superb: 2, perfect: 1.8, wonderful: 1.8, fantastic: 1.9,
  best: 1.6, nice: 1, fresh: 1, clean: 1, friendly: 1.2, polite: 1.2, helpful: 1.2, courteous: 1.2, kind: 1, honest: 1.5,
  fast: 1, quick: 1, prompt: 1.1, affordable: 1, reasonable: 1, cheap: 0.5, value: 0.6, worth: 1, love: 1.5, loved: 1.5,
  happy: 1, satisfied: 1, recommend: 1.2, recommended: 1.2, trustworthy: 1.5, reliable: 1.3, genuine: 1.3, smooth: 1,
  tasty: 1.3, delicious: 1.6, neat: 1, hygienic: 1.4, professional: 1.2, pleasant: 1.1, welcoming: 1.1, spotless: 1.5,
  // Hinglish / Hindi (romanised)
  accha: 1, acha: 1, achha: 1, achi: 1, badhiya: 1.5, badiya: 1.5, mast: 1.3, zabardast: 2, sahi: 0.8, sasta: 0.8, saste: 0.8,
  taaza: 1, taza: 1, saaf: 1, shandar: 1.8, behtareen: 1.8, behtar: 1.2, maja: 1, khush: 1, bharosemand: 1.4, imaandar: 1.5,
  tez: 0.8, jaldi: 0.8, shaandaar: 1.8, lajawab: 1.8, umda: 1.4,
  // Marathi (romanised)
  chhan: 1.2, chan: 1.2, changla: 1, changle: 1, utkrusht: 2, swasta: 0.8, masta: 1.3, mastach: 1.5, sundar: 1.2,
};

const NEGATIVE: Record<string, number> = {
  // English
  bad: -1, worst: -2, poor: -1, stale: -1.5, dirty: -1.2, rude: -1.5, slow: -1, expensive: -1, overpriced: -1.5, costly: -1,
  cheat: -2, cheated: -2, fraud: -2, scam: -2, fake: -1.8, expired: -2, late: -0.8, delay: -1, delayed: -1, terrible: -2,
  awful: -2, horrible: -2, disappointed: -1.3, disappointing: -1.3, disgusting: -2, unhygienic: -1.8, broken: -1.2,
  defective: -1.5, damaged: -1.2, hate: -1.5, waste: -1.3, ignored: -1.2, arrogant: -1.5, misbehaved: -1.8, overcharged: -1.8,
  overcharge: -1.8, smell: -1, smelly: -1.3, spoiled: -1.5, rotten: -2, unprofessional: -1.4, refused: -1, refund: -0.3,
  long: -0.6, insect: -1.5, cockroach: -2, hair: -0.6, poisoning: -2.2, sick: -1.4, shout: -1.3, shouted: -1.4, insult: -1.6, insulted: -1.6,
  // Hinglish / Hindi
  bekar: -1.5, bekaar: -1.5, ghatiya: -1.8, kharab: -1.5, ganda: -1.2, gandi: -1.2, badtameez: -1.8, loot: -1.8, lutera: -1.8,
  lootte: -1.8, dhoka: -2, baasi: -1.5, basi: -1.5, nakli: -1.8, mehenga: -1, mehengi: -1, mahenga: -1, der: -0.7, dikkat: -1,
  bakwas: -1.8, faltu: -1.3, bura: -1.2, buri: -1.2, thagi: -2, thag: -2, milawat: -2,
  // Marathi
  vaait: -1.2, mahag: -1, mahaag: -1, fasvnuk: -2, ghan: -1, ghaan: -1, uashir: -0.8,
};

const NEGATORS = new Set(['not', 'no', 'never', 'none', 'nothing', 'nahi', 'nahin', 'nhi', 'naahi', 'nai', 'mat', 'without', "isn't", "wasn't", "don't", "didn't", "doesn't", "can't", "won't", "couldn't", 'cannot', 'neither']);
const INTENSIFIERS: Record<string, number> = {
  very: 1.4, really: 1.3, extremely: 1.6, super: 1.4, so: 1.2, too: 1.2, highly: 1.4, totally: 1.4, absolutely: 1.5,
  bahut: 1.4, bohot: 1.4, bahot: 1.4, ekdum: 1.5, kaafi: 1.3, kafi: 1.3, jyada: 1.2, zyada: 1.2, atishay: 1.5, khup: 1.4,
  slightly: 0.6, somewhat: 0.7, bit: 0.7, thoda: 0.7, thodi: 0.7, kinda: 0.7,
};

export function tokenize(text: string): string[] {
  return (text || '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/n['’]t\b/g, "n't")
    .replace(/[^\p{L}\p{N}'\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

export interface LexiconResult {
  polarity: number; // -1..1
  hits: Array<{ word: string; weight: number }>;
}

export function lexiconPolarity(text: string): LexiconResult {
  const toks = tokenize(text);
  let sum = 0;
  const hits: LexiconResult['hits'] = [];
  for (let i = 0; i < toks.length; i += 1) {
    const w = toks[i];
    let weight = POSITIVE[w] ?? NEGATIVE[w];
    if (weight === undefined) continue;

    // look back 3 tokens for negators / intensifiers
    let negated = false;
    let boost = 1;
    for (let k = Math.max(0, i - 3); k < i; k += 1) {
      if (NEGATORS.has(toks[k])) negated = true;
      if (INTENSIFIERS[toks[k]] !== undefined) boost *= INTENSIFIERS[toks[k]];
    }
    // Hindi/Marathi put the negator AFTER the word: "accha nahi", "sasta nahi hai"
    for (let k = i + 1; k <= Math.min(toks.length - 1, i + 2); k += 1) {
      if (['nahi', 'nahin', 'nhi', 'naahi', 'nai'].includes(toks[k])) negated = true;
    }
    weight *= boost;
    if (negated) weight *= -0.8;
    sum += weight;
    hits.push({ word: w, weight });
  }
  const polarity = sum === 0 ? 0 : sum / Math.sqrt(sum * sum + 4); // VADER-style squashing
  return { polarity: clamp(polarity, -1, 1), hits };
}

// ------------------------------------------------------------------
// Aspect keywords (whole-word match)
// ------------------------------------------------------------------

export const ASPECT_WORDS: Record<Aspect, string[]> = {
  price: [
    'price', 'prices', 'pricing', 'cost', 'costly', 'expensive', 'cheap', 'affordable', 'value', 'money', 'worth', 'rate', 'rates',
    'budget', 'overpriced', 'reasonable', 'discount', 'offer', 'deal', 'bargain', 'mrp', 'overcharge', 'overcharged', 'bill',
    'daam', 'dam', 'kimat', 'kimmat', 'mehenga', 'mehengi', 'mahenga', 'sasta', 'saste', 'paisa', 'paise', 'bhav', 'bhaav', 'mahag', 'swasta', 'kimmatt',
  ],
  quality: [
    'quality', 'product', 'products', 'item', 'items', 'fresh', 'stale', 'defective', 'durable', 'broken', 'damaged', 'expired', 'taste',
    'tasty', 'delicious', 'food', 'condition', 'freshness', 'genuine', 'fake', 'original', 'brand', 'hygiene', 'hygienic', 'clean', 'dirty',
    'maal', 'samaan', 'saaman', 'taaza', 'taza', 'baasi', 'basi', 'kharab', 'nakli', 'chav', 'swad', 'gunvatta',
  ],
  behavior: [
    'behavior', 'behaviour', 'rude', 'polite', 'friendly', 'staff', 'owner', 'manager', 'helpful', 'courteous', 'respectful', 'attitude',
    'greeting', 'welcoming', 'kind', 'patient', 'professional', 'shopkeeper', 'cashier', 'salesman', 'misbehaved', 'arrogant',
    'vyavhar', 'vyavahar', 'tameez', 'badtameez', 'baat', 'swabhav', 'dukandar', 'malik',
  ],
  service: [
    'service', 'delivery', 'fast', 'slow', 'waiting', 'wait', 'queue', 'quick', 'efficient', 'speed', 'response', 'support',
    'assistance', 'availability', 'hours', 'delay', 'delayed', 'late', 'prompt', 'refund', 'return', 'exchange', 'packing',
    'der', 'jaldi', 'intezaar', 'intzaar', 'seva', 'vilamb',
  ],
};

const ASPECT_LOOKUP: Map<string, Aspect[]> = (() => {
  const m = new Map<string, Aspect[]>();
  (Object.keys(ASPECT_WORDS) as Aspect[]).forEach((a) => {
    ASPECT_WORDS[a].forEach((w) => m.set(w, [...(m.get(w) ?? []), a]));
  });
  return m;
})();

export function aspectsInText(text: string): Aspect[] {
  const found = new Set<Aspect>();
  tokenize(text).forEach((t) => ASPECT_LOOKUP.get(t)?.forEach((a) => found.add(a)));
  return [...found];
}

// ------------------------------------------------------------------
// Clause splitting
// ------------------------------------------------------------------

const CONTRAST = /\b(?:but|however|although|though|yet|except|while|whereas|lekin|par|magar|parantu|kintu|pan|parna|baki)\b/gi;

export function splitClauses(text: string): string[] {
  const sentences = text.split(/[.!?\n;]+/).map((s) => s.trim()).filter(Boolean);
  const clauses: string[] = [];
  for (const sentence of sentences) {
    for (const part of sentence.split(CONTRAST)) {
      // commas split too, but only when each side has content words
      const pieces = part.split(/,/).map((p) => p.trim()).filter(Boolean);
      let carry = '';
      for (const piece of pieces) {
        const merged = carry ? `${carry}, ${piece}` : piece;
        // keep tiny fragments attached to the next piece ("good, fresh, cheap")
        if (tokenize(merged).length < 3) carry = merged;
        else {
          clauses.push(merged);
          carry = '';
        }
      }
      if (carry) clauses.push(carry);
    }
  }
  // split "X and Y" when both sides name DIFFERENT aspects
  const out: string[] = [];
  for (const c of clauses) {
    const parts = c.split(/\s+(?:and|aur|ani|&)\s+/i);
    if (parts.length === 2) {
      const a = aspectsInText(parts[0]);
      const b = aspectsInText(parts[1]);
      if (a.length && b.length && a.every((x) => !b.includes(x))) {
        out.push(parts[0], parts[1]);
        continue;
      }
    }
    out.push(c);
  }
  return out;
}

// ------------------------------------------------------------------
// ABSA
// ------------------------------------------------------------------

export type ClausePolarityFn = (clauses: string[]) => Promise<number[] | null>;

export interface AbsaResult {
  aspects: Partial<Record<Aspect, number>>; // -1..1, only aspects that were actually mentioned
  clauses: Array<{ text: string; aspects: Aspect[]; polarity: number; source: 'lexicon' | 'blend' }>;
  overall: number; // lexicon overall polarity
}

export async function analyzeAspects(text: string, modelPolarity?: ClausePolarityFn): Promise<AbsaResult> {
  const clauses = splitClauses(text);
  const info = clauses.map((c) => ({ text: c, aspects: aspectsInText(c), lex: lexiconPolarity(c) }));

  // Pass clauses that mention an aspect to the transformer (one batched call)
  let modelScores: number[] | null = null;
  const targets = info.filter((i) => i.aspects.length);
  if (modelPolarity && targets.length) {
    try {
      modelScores = await modelPolarity(targets.map((t) => t.text));
    } catch {
      modelScores = null;
    }
  }

  const perAspect: Record<string, number[]> = {};
  const outClauses: AbsaResult['clauses'] = [];
  let ti = 0;
  for (let idx = 0; idx < info.length; idx += 1) {
    const i = info[idx];
    let polarity = i.lex.polarity;
    let source: 'lexicon' | 'blend' = 'lexicon';
    let borrowed = false;
    if (i.aspects.length && i.lex.hits.length === 0) {
      // "bill ke time extra paisa liya, dhoka hai": the aspect clause has no opinion word, the next/previous clause does
      const neighbour = [info[idx + 1], info[idx - 1]].find((n) => n && n.aspects.length === 0 && n.lex.hits.length > 0);
      if (neighbour) {
        polarity = neighbour.lex.polarity * 0.9;
        borrowed = true;
      }
    }
    if (i.aspects.length) {
      const m = modelScores?.[ti];
      ti += 1;
      if (!borrowed && typeof m === 'number' && Number.isFinite(m)) {
        polarity = i.lex.hits.length ? 0.6 * m + 0.4 * i.lex.polarity : m;
        source = 'blend';
      }
    }
    outClauses.push({ text: i.text, aspects: i.aspects, polarity, source });
    i.aspects.forEach((a) => {
      (perAspect[a] ??= []).push(polarity);
    });
  }

  const aspects: Partial<Record<Aspect, number>> = {};
  (Object.keys(perAspect) as Aspect[]).forEach((a) => {
    aspects[a] = Math.round((perAspect[a].reduce((s, v) => s + v, 0) / perAspect[a].length) * 1000) / 1000;
  });

  return { aspects, clauses: outClauses, overall: lexiconPolarity(text).polarity };
}

// ------------------------------------------------------------------
// Rating <-> text mismatch
// ------------------------------------------------------------------

export interface MismatchResult {
  mismatch: boolean;
  reasons: string[];
  conflictingAspects: Aspect[];
}

export function detectRatingTextMismatch(input: {
  priceRating: number;
  qualityRating: number;
  behaviorRating: number;
  serviceRating: number;
  textPolarity: number;
  aspects?: Partial<Record<Aspect, number>>;
}): MismatchResult {
  const ratings: Record<Aspect, number> = {
    price: input.priceRating,
    quality: input.qualityRating,
    behavior: input.behaviorRating,
    service: input.serviceRating,
  };
  const avg = (ratings.price + ratings.quality + ratings.behavior + ratings.service) / 4;
  const structured = clamp((avg - 5) / 5, -1, 1);
  const reasons: string[] = [];
  const conflicting: Aspect[] = [];

  const overallConflict = Math.abs(input.textPolarity) >= 0.3 && Math.abs(structured - input.textPolarity) >= 1.0;
  if (overallConflict) {
    reasons.push(
      `Ratings average ${avg.toFixed(1)}/10 (${structured > 0 ? 'positive' : 'negative'}) but the text reads ${input.textPolarity > 0 ? 'positive' : 'negative'}.`
    );
  }

  for (const a of ASPECTS) {
    const v = input.aspects?.[a];
    if (v === undefined) continue;
    if ((ratings[a] >= 8 && v <= -0.4) || (ratings[a] <= 3 && v >= 0.4)) {
      conflicting.push(a);
      reasons.push(`${a} rated ${ratings[a]}/10 but the review text about ${a} says the opposite.`);
    }
  }

  // flag when the overall picture disagrees, or at least two separate aspects contradict the text
  return { mismatch: overallConflict || conflicting.length >= 2, reasons, conflictingAspects: conflicting };
}

// ------------------------------------------------------------------
// Complaint triage
// ------------------------------------------------------------------

export type ComplaintCategory =
  | 'HYGIENE_SAFETY'
  | 'QUALITY_DEFECT'
  | 'BILLING_FRAUD'
  | 'PRICE_OVERCHARGE'
  | 'BEHAVIOUR'
  | 'SERVICE_DELAY'
  | 'GENERAL';

const CATEGORY_WORDS: Array<{ cat: ComplaintCategory; words: string[]; high?: boolean }> = [
  { cat: 'HYGIENE_SAFETY', high: true, words: ['dirty', 'unhygienic', 'insect', 'cockroach', 'poisoning', 'sick', 'vomit', 'smell', 'smelly', 'hair', 'rotten', 'ganda', 'gandi', 'bimar', 'fungus'] },
  { cat: 'QUALITY_DEFECT', high: true, words: ['expired', 'stale', 'damaged', 'defective', 'broken', 'spoiled', 'fake', 'nakli', 'kharab', 'baasi', 'basi', 'milawat', 'adulterated', 'duplicate', 'poor', 'ghatiya'] },
  { cat: 'BILLING_FRAUD', high: true, words: ['cheat', 'cheated', 'fraud', 'scam', 'dhoka', 'thagi', 'thag', 'wrong', 'loot', 'lutera', 'lootte', 'fasvnuk'] },
  { cat: 'PRICE_OVERCHARGE', words: ['overcharged', 'overcharge', 'mrp', 'expensive', 'overpriced', 'costly', 'mehenga', 'mehengi', 'mahenga', 'mahag', 'extra', 'zyada'] },
  { cat: 'BEHAVIOUR', words: ['rude', 'arrogant', 'misbehaved', 'shout', 'shouted', 'insult', 'insulted', 'abuse', 'abused', 'badtameez', 'ignored', 'unprofessional', 'vaait'] },
  { cat: 'SERVICE_DELAY', words: ['late', 'delay', 'delayed', 'slow', 'waiting', 'wait', 'queue', 'der', 'refused', 'refund', 'return'] },
];

export interface Triage {
  category: ComplaintCategory;
  urgency: 'LOW' | 'MEDIUM' | 'HIGH';
  suggestedReply: string;
}

const REPLIES: Record<ComplaintCategory, string> = {
  HYGIENE_SAFETY:
    'We are very sorry about this experience - hygiene and safety are our top priority. We are inspecting the area/product you mentioned today. Please contact us with your bill so we can make this right.',
  QUALITY_DEFECT:
    'Thank you for telling us, and we apologise for the poor product quality. Please bring the item with your bill and we will replace it or refund you. We are also checking our stock.',
  BILLING_FRAUD:
    'We take billing concerns very seriously and sincerely apologise. Please contact us with your bill so we can review the charges together and correct any mistake immediately.',
  PRICE_OVERCHARGE:
    'Thank you for your feedback. We are sorry the pricing felt unfair. Please share the item details with your bill - we will review it and adjust if we charged more than the listed price.',
  BEHAVIOUR:
    'We apologise for the behaviour you experienced - this is not the standard we want for our customers. We have spoken to our team and would like to make it up to you on your next visit.',
  SERVICE_DELAY:
    'Sorry for the wait and the delay in service. We are working on faster service, especially at busy hours. Thank you for your patience and for helping us improve.',
  GENERAL:
    'Thank you for your honest feedback and we apologise that your experience fell short. Please contact us with your bill so we can understand more and improve.',
};

export function triageComplaint(text: string, polarity: number): Triage {
  const toks = new Set(tokenize(text));
  let best: { cat: ComplaintCategory; count: number; high: boolean } = { cat: 'GENERAL', count: 0, high: false };
  for (const c of CATEGORY_WORDS) {
    const count = c.words.filter((w) => toks.has(w)).length;
    if (count > best.count) best = { cat: c.cat, count, high: !!c.high };
  }
  let urgency: Triage['urgency'] = 'LOW';
  if (best.high || polarity <= -0.6) urgency = 'HIGH';
  else if (polarity <= -0.3 || best.count > 0) urgency = 'MEDIUM';
  return { category: best.cat, urgency, suggestedReply: REPLIES[best.cat] };
}

// ------------------------------------------------------------------
// Extractive shop summary
// ------------------------------------------------------------------

const ASPECT_LABEL: Record<Aspect, string> = { price: 'pricing', quality: 'product quality', behavior: 'staff behaviour', service: 'service speed' };

export function summarizeShop(input: {
  shopName: string;
  totalReviews: number;
  aspectScores: Record<Aspect, number>;
  reviewTexts: Array<{ text: string; polarity: number }>;
  trend?: 'up' | 'down' | 'stable';
}): string {
  const { shopName, totalReviews, aspectScores } = input;
  if (totalReviews === 0) return `${shopName} has no verified reviews yet.`;

  const ranked = ASPECTS.map((a) => ({ a, v: aspectScores[a] })).sort((x, y) => y.v - x.v);
  const best = ranked[0];
  const worst = ranked[ranked.length - 1];

  // recurring sentiment words from the review text
  const pos = new Map<string, number>();
  const neg = new Map<string, number>();
  for (const r of input.reviewTexts) {
    for (const h of lexiconPolarity(r.text).hits) {
      const target = h.weight > 0 ? pos : neg;
      target.set(h.word, (target.get(h.word) ?? 0) + 1);
    }
  }
  const top = (m: Map<string, number>, n: number) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([w]) => w);
  const posWords = top(pos, 3);
  const negWords = top(neg, 3);

  const parts: string[] = [];
  parts.push(
    `Based on ${totalReviews} purchase-verified review${totalReviews === 1 ? '' : 's'}, customers rate ${shopName} highest for ${ASPECT_LABEL[best.a]} (${best.v.toFixed(0)}/100)`
  );
  if (worst.a !== best.a) {
    parts[0] += worst.v < 60 ? ` and lowest for ${ASPECT_LABEL[worst.a]} (${worst.v.toFixed(0)}/100), which needs attention.` : ` and lowest for ${ASPECT_LABEL[worst.a]} (${worst.v.toFixed(0)}/100).`;
  } else parts[0] += '.';
  if (posWords.length) parts.push(`Customers often describe it as ${posWords.join(', ')}.`);
  if (negWords.length) parts.push(`Complaints mention ${negWords.join(', ')}.`);
  if (input.trend === 'up') parts.push('Its trust score has been rising recently.');
  if (input.trend === 'down') parts.push('Its trust score has dipped recently.');
  return parts.join(' ');
}
