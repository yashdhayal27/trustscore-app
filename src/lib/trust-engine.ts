/**
 * Trust Engine v2  (pure functions, no DB access, fully unit-testable)
 *
 * Replaces the old "plain average of reviews" with:
 *   1. Per-review CREDIBILITY weights (QR-signed bill > OCR bill, bill amount,
 *      text substance, rating/text agreement, bill-fraud score, reviewer habits)
 *   2. TIME DECAY (recent reviews matter more, half-life configurable)
 *   3. FAKE-REVIEW SUSPICION (near-duplicate texts, same-day extreme bursts)
 *   4. BAYESIAN SHRINKAGE (normal-normal model): few reviews => score stays near
 *      the platform prior; many reviews => score follows the evidence
 *   5. CREDIBLE INTERVAL + CONFIDENCE (score is reported as 82 ± 6, not just 82)
 *   6. PER-ASPECT scores (price / quality / behaviour / service) using the same model
 *   7. BADGES derived from the above
 */

import { clamp } from './review-scoring';

// ------------------------------------------------------------------
// Types
// ------------------------------------------------------------------

export type VerificationMethod = 'QR_SIGNED' | 'OCR_UPLOAD' | 'CONFIRMED' | null | undefined;

export interface EngineReview {
  id?: string;
  customerId?: string | null;
  priceRating: number;
  qualityRating: number;
  behaviorRating: number;
  serviceRating: number;
  sentimentScore: number; // -1..1 (hybrid polarity already blended in review route)
  textPolarity?: number; // -1..1 text-only polarity when known
  reviewText?: string;
  createdAt: Date | string;
  verificationMethod?: VerificationMethod;
  billAmount?: number | null;
  billFraudScore?: number | null; // 0..1
  mismatchFlag?: boolean;
  suspicious?: boolean;
  /** how many reviews this reviewer has written across the platform (incl. this one) */
  reviewerReviewCount?: number;
  /** share (0..1) of that reviewer's ratings that are extreme (<=2 or >=9) */
  reviewerExtremeShare?: number;
}

export interface EngineOptions {
  now?: Date;
  /** platform-wide prior mean (0..100) */
  priorMean?: number;
  /** prior standard deviation of shop quality (0..100 scale). Smaller => stronger shrinkage */
  priorSd?: number;
  /** floor for the within-shop review standard deviation */
  minObsSd?: number;
  halfLifeDays?: number;
}

export interface AspectScores {
  price: number;
  quality: number;
  behavior: number;
  service: number;
}

export interface TrustResult {
  score: number; // posterior mean, 0..100 (what we display)
  lowerBound: number; // 90% credible interval
  upperBound: number;
  rankScore: number; // conservative score for ranking (lower 80% bound)
  confidence: number; // 0..1
  rawAverage: number; // naive weighted mean (no shrinkage) - for comparison/explanations
  effectiveSampleSize: number;
  totalReviews: number;
  suspiciousCount: number;
  positiveCount: number;
  neutralCount: number;
  negativeCount: number;
  qrVerifiedShare: number;
  aspectScores: AspectScores;
  weights: number[];
}

export const DEFAULT_PRIOR_MEAN = 65;
export const DEFAULT_PRIOR_SD = 14;
export const DEFAULT_MIN_OBS_SD = 10;
export const DEFAULT_HALF_LIFE_DAYS = 60;

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

export function ratingAverage(r: Pick<EngineReview, 'priceRating' | 'qualityRating' | 'behaviorRating' | 'serviceRating'>) {
  return (r.priceRating + r.qualityRating + r.behaviorRating + r.serviceRating) / 4;
}

/** 0..100 composite for one review: 85% structured ratings + 15% text (same as v1 so scales are comparable). */
export function reviewScore(r: EngineReview): number {
  const structured = (ratingAverage(r) / 10) * 100;
  const text = ((clamp(r.sentimentScore, -1, 1) + 1) / 2) * 100;
  return clamp(structured * 0.85 + text * 0.15, 0, 100);
}

export function timeWeight(createdAt: Date | string, now: Date, halfLifeDays: number): number {
  const days = Math.max(0, (now.getTime() - toDate(createdAt).getTime()) / 86_400_000);
  return Math.pow(0.5, days / halfLifeDays);
}

// ------------------------------------------------------------------
// 1) Credibility weight of a single review
// ------------------------------------------------------------------

export interface CredibilityBreakdown {
  weight: number;
  factors: Record<string, number>;
}

export function reviewCredibility(r: EngineReview): CredibilityBreakdown {
  const factors: Record<string, number> = {};

  // How was the purchase proven?
  switch (r.verificationMethod) {
    case 'QR_SIGNED':
      factors.verification = 1.0; // cryptographically proven
      break;
    case 'OCR_UPLOAD':
      factors.verification = 0.75; // photo of a bill: good, but forgeable
      break;
    case 'CONFIRMED':
      factors.verification = 0.6; // customer just confirmed
      break;
    default:
      factors.verification = 0.7;
  }

  // Bill fraud indicators (image duplicates, implausible data...) cut the weight.
  const fraud = clamp(r.billFraudScore ?? 0, 0, 1);
  factors.fraud = 1 - 0.8 * fraud;

  // Very small purchases are cheap to fake: slight penalty. Large purchases slight bonus. (log scaled)
  if (r.billAmount && r.billAmount > 0) {
    const x = Math.log10(Math.max(r.billAmount, 1)); // 10 => 1, 100 => 2, 1000 => 3
    factors.amount = clamp(0.8 + (x - 1) * 0.12, 0.8, 1.1);
  } else {
    factors.amount = 0.9;
  }

  // Text substance: one-liners carry less information.
  const len = (r.reviewText ?? '').trim().length;
  factors.text = len >= 120 ? 1.05 : len >= 40 ? 1.0 : len >= 15 ? 0.92 : 0.85;

  // Rating vs text disagree => less trustworthy signal.
  factors.consistency = r.mismatchFlag ? 0.6 : 1.0;

  // Reviewer history: someone who only ever posts 1s or 10s is less informative.
  const n = r.reviewerReviewCount ?? 1;
  const extreme = r.reviewerExtremeShare ?? 0;
  factors.reviewer = n >= 3 ? clamp(1.05 - 0.35 * extreme, 0.7, 1.05) : 1.0;

  // Flagged by burst/duplicate detector.
  factors.suspicion = r.suspicious ? 0.2 : 1.0;

  const weight = clamp(Object.values(factors).reduce((a, b) => a * b, 1), 0.05, 1.3);
  return { weight, factors };
}

// ------------------------------------------------------------------
// 2) Fake-review suspicion: near-duplicate text + extreme same-day bursts
// ------------------------------------------------------------------

function tokens(text: string): string[] {
  return (text || '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

function shingles(text: string, k = 3): Set<string> {
  const t = tokens(text);
  const out = new Set<string>();
  if (t.length < k) {
    if (t.length) out.add(t.join(' '));
    return out;
  }
  for (let i = 0; i <= t.length - k; i += 1) out.add(t.slice(i, i + k).join(' '));
  return out;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/**
 * Returns the set of review INDEXES that look fake.
 *  - near-duplicate: two reviews by DIFFERENT customers with >= 0.6 trigram-Jaccard (copy/paste farms)
 *  - burst: >= 4 reviews inside 24h that are all extreme (<=2 or >=9) while the shop's history is not
 */
export function detectSuspiciousReviews(reviews: EngineReview[]): Set<number> {
  const flagged = new Set<number>();
  const sh = reviews.map((r) => shingles(r.reviewText ?? ''));

  for (let i = 0; i < reviews.length; i += 1) {
    for (let j = i + 1; j < reviews.length; j += 1) {
      if (reviews[i].customerId && reviews[i].customerId === reviews[j].customerId) continue;
      if (sh[i].size >= 3 && sh[j].size >= 3 && jaccard(sh[i], sh[j]) >= 0.6) {
        flagged.add(i);
        flagged.add(j);
      }
    }
  }

  // Burst detection over a sliding 24h window.
  const order = reviews
    .map((r, idx) => ({ idx, t: toDate(r.createdAt).getTime(), avg: ratingAverage(r) }))
    .sort((a, b) => a.t - b.t);
  const DAY = 86_400_000;
  let lo = 0;
  for (let hi = 0; hi < order.length; hi += 1) {
    while (order[hi].t - order[lo].t > DAY) lo += 1;
    const windowItems = order.slice(lo, hi + 1);
    if (windowItems.length >= 4) {
      const extremes = windowItems.filter((w) => w.avg >= 9 || w.avg <= 2);
      const sameDirection =
        extremes.length >= 4 &&
        (extremes.every((w) => w.avg >= 9) || extremes.every((w) => w.avg <= 2));
      const outside = order.filter((o) => !windowItems.includes(o));
      const historyAvg = outside.length ? outside.reduce((s, o) => s + o.avg, 0) / outside.length : null;
      const windowAvg = windowItems.reduce((s, w) => s + w.avg, 0) / windowItems.length;
      const deviates = historyAvg === null || Math.abs(windowAvg - historyAvg) >= 2.5;
      if (sameDirection && deviates) extremes.forEach((w) => flagged.add(w.idx));
    }
  }

  return flagged;
}

// ------------------------------------------------------------------
// 3) Bayesian posterior (normal-normal)
// ------------------------------------------------------------------

interface Posterior {
  mean: number;
  sd: number;
  rawMean: number;
  nEff: number;
}

export function bayesianPosterior(
  values: number[],
  weights: number[],
  priorMean: number,
  priorSd: number,
  minObsSd: number
): Posterior {
  const sumW = weights.reduce((a, b) => a + b, 0);
  if (!values.length || sumW <= 0) {
    return { mean: priorMean, sd: priorSd, rawMean: priorMean, nEff: 0 };
  }
  const rawMean = values.reduce((s, v, i) => s + v * weights[i], 0) / sumW;
  const sumW2 = weights.reduce((a, b) => a + b * b, 0);
  const nEff = (sumW * sumW) / sumW2;
  const variance = values.reduce((s, v, i) => s + weights[i] * (v - rawMean) ** 2, 0) / sumW;
  const obsVar = Math.max(variance, minObsSd * minObsSd);

  // nEff effective observations of variance obsVar, against a prior N(priorMean, priorSd^2)
  const priorPrecision = 1 / (priorSd * priorSd);
  const dataPrecision = nEff / obsVar;
  const precision = priorPrecision + dataPrecision;
  const mean = (priorMean * priorPrecision + rawMean * dataPrecision) / precision;
  return { mean, sd: Math.sqrt(1 / precision), rawMean, nEff };
}

const Z90 = 1.645;
const Z80 = 1.2816;

// ------------------------------------------------------------------
// 4) Main entry
// ------------------------------------------------------------------

export function computeTrust(reviews: EngineReview[], options: EngineOptions = {}): TrustResult {
  const now = options.now ?? new Date();
  const priorMean = options.priorMean ?? DEFAULT_PRIOR_MEAN;
  const priorSd = options.priorSd ?? DEFAULT_PRIOR_SD;
  const minObsSd = options.minObsSd ?? DEFAULT_MIN_OBS_SD;
  const halfLife = options.halfLifeDays ?? DEFAULT_HALF_LIFE_DAYS;

  if (reviews.length === 0) {
    return {
      score: priorMean,
      lowerBound: clamp(priorMean - Z90 * priorSd, 0, 100),
      upperBound: clamp(priorMean + Z90 * priorSd, 0, 100),
      rankScore: clamp(priorMean - Z80 * priorSd, 0, 100),
      confidence: 0,
      rawAverage: priorMean,
      effectiveSampleSize: 0,
      totalReviews: 0,
      suspiciousCount: 0,
      positiveCount: 0,
      neutralCount: 0,
      negativeCount: 0,
      qrVerifiedShare: 0,
      aspectScores: { price: priorMean, quality: priorMean, behavior: priorMean, service: priorMean },
      weights: [],
    };
  }

  // Suspicion pass (merged with any flags already stored on the review)
  const flagged = detectSuspiciousReviews(reviews);
  const prepared = reviews.map((r, i) => ({ ...r, suspicious: r.suspicious || flagged.has(i) }));

  const weights = prepared.map((r) => reviewCredibility(r).weight * timeWeight(r.createdAt, now, halfLife));
  const values = prepared.map(reviewScore);

  const post = bayesianPosterior(values, weights, priorMean, priorSd, minObsSd);
  const score = clamp(post.mean, 0, 100);
  const lowerBound = clamp(post.mean - Z90 * post.sd, 0, 100);
  const upperBound = clamp(post.mean + Z90 * post.sd, 0, 100);
  const rankScore = clamp(post.mean - Z80 * post.sd, 0, 100);

  // confidence: how much of the posterior precision comes from data (vs. prior)
  const confidence = clamp(1 - post.sd / priorSd, 0, 1);

  // Aspect scores with the same posterior model (rating * 10 => 0..100)
  const aspectOf = (pick: (r: EngineReview) => number) =>
    clamp(
      bayesianPosterior(
        prepared.map((r) => pick(r) * 10),
        weights,
        priorMean,
        priorSd,
        minObsSd
      ).mean,
      0,
      100
    );

  const aspectScores: AspectScores = {
    price: aspectOf((r) => r.priceRating),
    quality: aspectOf((r) => r.qualityRating),
    behavior: aspectOf((r) => r.behaviorRating),
    service: aspectOf((r) => r.serviceRating),
  };

  const label = (r: EngineReview) => (r.sentimentScore >= 0.15 ? 'p' : r.sentimentScore <= -0.15 ? 'n' : 'u');
  const qr = prepared.filter((r) => r.verificationMethod === 'QR_SIGNED').length;

  return {
    score,
    lowerBound,
    upperBound,
    rankScore,
    confidence,
    rawAverage: post.rawMean,
    effectiveSampleSize: post.nEff,
    totalReviews: reviews.length,
    suspiciousCount: prepared.filter((r) => r.suspicious).length,
    positiveCount: prepared.filter((r) => label(r) === 'p').length,
    neutralCount: prepared.filter((r) => label(r) === 'u').length,
    negativeCount: prepared.filter((r) => label(r) === 'n').length,
    qrVerifiedShare: qr / reviews.length,
    aspectScores,
    weights,
  };
}

// ------------------------------------------------------------------
// 5) Trend + Badges + Explanation
// ------------------------------------------------------------------

export function computeTrend(current: number, previous?: number | null): 'up' | 'down' | 'stable' {
  if (previous === undefined || previous === null) return 'stable';
  if (current > previous + 2) return 'up';
  if (current < previous - 2) return 'down';
  return 'stable';
}

export function computeBadges(input: {
  result: TrustResult;
  trend: 'up' | 'down' | 'stable';
  complaintResponseRate?: number | null; // 0..1
  complaintCount?: number;
}): string[] {
  const { result, trend } = input;
  const badges: string[] = [];
  const n = result.totalReviews;

  if (n >= 10 && result.lowerBound >= 70 && result.confidence >= 0.5) badges.push('Consistently Reliable');
  if (n >= 5 && result.qrVerifiedShare >= 0.6 && result.score >= 65) badges.push('QR Verified Champion');
  if (n >= 5 && result.aspectScores.price >= 80) badges.push('Great Value');
  if (n >= 5 && result.aspectScores.quality >= 85) badges.push('Top Quality');
  if (n >= 5 && result.aspectScores.behavior >= 85) badges.push('Friendly Service');
  if ((input.complaintCount ?? 0) >= 2 && (input.complaintResponseRate ?? 0) >= 0.8) badges.push('Quick to Respond');
  if (trend === 'up' && n >= 3 && result.score >= 70) badges.push('Rising Star');
  return badges;
}

/** Human readable "why is the score what it is" lines (shown on the trust-score card). */
export function explainScore(result: TrustResult): string[] {
  const lines: string[] = [];
  const diff = result.score - result.rawAverage;
  if (result.totalReviews === 0) return ['No verified reviews yet - showing the platform average.'];
  if (result.totalReviews < 5 && Math.abs(diff) >= 1) {
    lines.push(
      `Only ${result.totalReviews} review${result.totalReviews === 1 ? '' : 's'}: score is pulled ${diff < 0 ? 'down' : 'up'} ${Math.abs(diff).toFixed(1)} points toward the platform average until more evidence arrives.`
    );
  }
  if (result.suspiciousCount > 0) {
    lines.push(`${result.suspiciousCount} review(s) look suspicious (duplicate text or sudden burst) and were heavily down-weighted.`);
  }
  if (result.qrVerifiedShare > 0) {
    lines.push(`${Math.round(result.qrVerifiedShare * 100)}% of reviews are backed by cryptographically signed QR bills.`);
  }
  lines.push(
    `90% credible range: ${result.lowerBound.toFixed(0)} - ${result.upperBound.toFixed(0)} (confidence ${(result.confidence * 100).toFixed(0)}%).`
  );
  return lines;
}

// ------------------------------------------------------------------
// 6) Baseline (old v1 formula) kept for the evaluation script
// ------------------------------------------------------------------

export function baselineScore(reviews: EngineReview[], currentScore = 50): number {
  if (!reviews.length) return currentScore;
  const avg = reviews.reduce((s, r) => s + reviewScore(r), 0) / reviews.length;
  return clamp(avg * 0.8 + currentScore * 0.2, 0, 100);
}

/**
 * Back-compat helper for the (previously broken) /api/trust-score/calculate route import.
 */
export function calculateTrustScoreParams(
  reviews: Array<{ sentimentScore: number; sentimentLabel?: string } & Partial<EngineReview>>
) {
  const prepared: EngineReview[] = reviews.map((r) => ({
    ...r,
    priceRating: r.priceRating ?? 5,
    qualityRating: r.qualityRating ?? 5,
    behaviorRating: r.behaviorRating ?? 5,
    serviceRating: r.serviceRating ?? 5,
    sentimentScore: r.sentimentScore,
    createdAt: r.createdAt ?? new Date(),
  }));
  const res = computeTrust(prepared);
  return {
    score: Math.round(res.score * 100) / 100,
    weightedScore: Math.round(res.score * 100) / 100,
    totalReviews: res.totalReviews,
    positiveCount: res.positiveCount,
    neutralCount: res.neutralCount,
    negativeCount: res.negativeCount,
  };
}
