/**
 * DB-level trust service: loads reviews, runs the Bayesian engine, persists the result.
 * Single source of truth used by the review route, the recalculation routes and the reminders.
 */

import { db } from './db';
import {
  computeBadges,
  computeTrend,
  computeTrust,
  detectSuspiciousReviews,
  explainScore,
  reviewCredibility,
  type EngineReview,
  type VerificationMethod,
} from './trust-engine';

export async function loadEngineReviews(shopId: string): Promise<{
  engineReviews: EngineReview[];
  rows: Awaited<ReturnType<typeof fetchRows>>;
}> {
  const rows = await fetchRows(shopId);
  const customerIds = [...new Set(rows.map((r) => r.customerId).filter((x): x is string => !!x))];

  // reviewer habits across the platform
  const stats = new Map<string, { n: number; extreme: number }>();
  if (customerIds.length) {
    const history = await db.review.findMany({
      where: { customerId: { in: customerIds } },
      select: { customerId: true, priceRating: true, qualityRating: true, behaviorRating: true, serviceRating: true },
    });
    for (const h of history) {
      if (!h.customerId) continue;
      const avg = (h.priceRating + h.qualityRating + h.behaviorRating + h.serviceRating) / 4;
      const st = stats.get(h.customerId) ?? { n: 0, extreme: 0 };
      st.n += 1;
      if (avg <= 2 || avg >= 9) st.extreme += 1;
      stats.set(h.customerId, st);
    }
  }

  const engineReviews: EngineReview[] = rows.map((r) => {
    const st = r.customerId ? stats.get(r.customerId) : undefined;
    return {
      id: r.id,
      customerId: r.customerId,
      priceRating: r.priceRating,
      qualityRating: r.qualityRating,
      behaviorRating: r.behaviorRating,
      serviceRating: r.serviceRating,
      sentimentScore: r.sentimentScore,
      reviewText: r.reviewText,
      createdAt: r.createdAt,
      verificationMethod: (r.verificationMethod ?? r.bill?.verificationMethod) as VerificationMethod,
      billAmount: r.bill?.totalAmount ?? null,
      billFraudScore: r.bill?.fraudScore ?? 0,
      mismatchFlag: r.mismatchFlag,
      suspicious: r.suspicious,
      reviewerReviewCount: st?.n ?? 1,
      reviewerExtremeShare: st ? st.extreme / st.n : 0,
    };
  });
  return { engineReviews, rows };
}

function fetchRows(shopId: string) {
  return db.review.findMany({
    where: { shopId },
    include: { bill: { select: { verificationMethod: true, totalAmount: true, fraudScore: true } } },
    orderBy: { createdAt: 'asc' },
  });
}

export async function recalculateShopTrust(shopId: string) {
  const { engineReviews, rows } = await loadEngineReviews(shopId);

  // persist suspicion flags + per-review credibility so the UI / admins can see them
  const flagged = detectSuspiciousReviews(engineReviews);
  await Promise.all(
    rows.map(async (row, i) => {
      const suspicious = row.suspicious || flagged.has(i);
      const weight = reviewCredibility({ ...engineReviews[i], suspicious }).weight;
      if (suspicious !== row.suspicious || Math.abs(weight - row.credibilityWeight) > 0.001) {
        await db.review.update({ where: { id: row.id }, data: { suspicious, credibilityWeight: weight } });
      }
    })
  );

  const result = computeTrust(engineReviews.map((r, i) => ({ ...r, suspicious: r.suspicious || flagged.has(i) })));
  const previous = await db.trustScore.findFirst({ where: { shopId }, orderBy: { calculatedAt: 'desc' } });
  const trend = computeTrend(result.score, previous?.score);

  const complaints = rows.filter((r) => r.isComplaint);
  const responded = complaints.filter((r) => !!r.complaintResponse).length;
  const badges = computeBadges({
    result,
    trend,
    complaintCount: complaints.length,
    complaintResponseRate: complaints.length ? responded / complaints.length : null,
  });

  const record = await db.trustScore.create({
    data: {
      shopId,
      score: Math.round(result.score * 100) / 100,
      weightedScore: Math.round(result.score * 100) / 100,
      totalReviews: result.totalReviews,
      positiveCount: result.positiveCount,
      neutralCount: result.neutralCount,
      negativeCount: result.negativeCount,
      trend,
      confidence: Math.round(result.confidence * 1000) / 1000,
      lowerBound: Math.round(result.lowerBound * 100) / 100,
      upperBound: Math.round(result.upperBound * 100) / 100,
      rankScore: Math.round(result.rankScore * 100) / 100,
      aspectScores: JSON.stringify(result.aspectScores),
      badges: JSON.stringify(badges),
      qrVerifiedShare: Math.round(result.qrVerifiedShare * 1000) / 1000,
    },
  });

  return { record, result, previous, trend, badges, explanation: explainScore(result) };
}

export function parseJson<T>(value?: string | null, fallback: T | null = null): T | null {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
