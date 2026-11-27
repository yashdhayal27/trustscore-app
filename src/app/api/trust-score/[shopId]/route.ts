import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { computeTrust, explainScore } from '@/lib/trust-engine';
import { loadEngineReviews, parseJson, recalculateShopTrust } from '@/lib/trust-service';

// GET /api/trust-score/:shopId - latest score, credible interval, aspects, badges, history
export async function GET(_request: NextRequest, { params }: { params: Promise<{ shopId: string }> }) {
  try {
    const { shopId } = await params;

    const trustScore = await db.trustScore.findFirst({ where: { shopId }, orderBy: { calculatedAt: 'desc' } });

    const history = await db.trustScore.findMany({
      where: { shopId },
      orderBy: { calculatedAt: 'desc' },
      take: 60,
    });
    history.reverse();

    const sentimentBreakdown = await db.review.groupBy({ by: ['sentimentLabel'], where: { shopId }, _count: true });

    // text-level aspect sentiment (-1..1) averaged over reviews
    const reviews = await db.review.findMany({ where: { shopId }, select: { aspects: true } });
    const aspectAverages: Record<string, number[]> = {};
    reviews.forEach((review) => {
      const aspects = parseJson<Record<string, number>>(review.aspects, {}) ?? {};
      Object.entries(aspects).forEach(([key, value]) => {
        (aspectAverages[key] ??= []).push(value);
      });
    });
    const aspectAnalysis = Object.fromEntries(
      Object.entries(aspectAverages).map(([key, values]) => [key, values.reduce((a, b) => a + b, 0) / values.length])
    );

    // explanation lines ("why is the score what it is")
    const { engineReviews } = await loadEngineReviews(shopId);
    const fresh = computeTrust(engineReviews);

    return NextResponse.json({
      success: true,
      trustScore: trustScore
        ? {
            ...trustScore,
            aspectScores: parseJson(trustScore.aspectScores, null),
            badges: parseJson<string[]>(trustScore.badges, []),
          }
        : { score: 65, weightedScore: 65, totalReviews: 0, trend: 'stable', confidence: 0, badges: [] },
      history: history.map((h) => ({
        id: h.id,
        score: h.score,
        lowerBound: h.lowerBound,
        upperBound: h.upperBound,
        totalReviews: h.totalReviews,
        calculatedAt: h.calculatedAt,
      })),
      sentimentBreakdown: sentimentBreakdown.reduce(
        (acc, item) => {
          acc[item.sentimentLabel] = item._count;
          return acc;
        },
        {} as Record<string, number>
      ),
      aspectAnalysis,
      explanation: explainScore(fresh),
    });
  } catch (error) {
    console.error('Get trust score error:', error);
    return NextResponse.json({ success: false, error: 'Failed to get trust score' }, { status: 500 });
  }
}

// POST /api/trust-score/:shopId - force recalculation
export async function POST(_request: NextRequest, { params }: { params: Promise<{ shopId: string }> }) {
  try {
    const { shopId } = await params;
    const { record, result, previous } = await recalculateShopTrust(shopId);
    return NextResponse.json({
      success: true,
      trustScore: record,
      previousScore: previous?.score ?? null,
      change: previous ? record.score - previous.score : null,
      lowerBound: result.lowerBound,
      upperBound: result.upperBound,
    });
  } catch (error) {
    console.error('Recalculate trust score error:', error);
    return NextResponse.json({ success: false, error: 'Failed to recalculate trust score' }, { status: 500 });
  }
}
