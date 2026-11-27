import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { getUserFromToken } from '@/lib/auth';
import { UserRole } from '@prisma/client';
import { recalculateShopTrust } from '@/lib/trust-service';

// POST /api/trust-score/calculate - Recalculate trust score
export async function POST(request: NextRequest) {
  try {
    const user = await getUserFromToken(request.headers.get('authorization'));

    if (!user) {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
    }

    const body = await request.json();
    const { shopId } = body;

    if (!shopId) {
      return NextResponse.json(
        { error: 'Shop ID is required' },
        { status: 400 }
      );
    }

    // Check if shop exists
    const shop = await db.shop.findUnique({
      where: { id: shopId },
    });

    if (!shop) {
      return NextResponse.json(
        { error: 'Shop not found' },
        { status: 404 }
      );
    }

    // Check authorization (shop owner or admin)
    const isShopOwner = shop.ownerId === user.id;
    const isAdmin = user.role === UserRole.ADMIN;

    if (!isShopOwner && !isAdmin) {
      return NextResponse.json(
        { error: 'You are not authorized to recalculate trust score for this shop' },
        { status: 403 }
      );
    }

    // Recalculate with the Bayesian credibility-weighted engine
    const { record: newTrustScore, result, previous: previousTrustScore, trend } = await recalculateShopTrust(shopId);

    // Create alert for low trust score (only once we have real evidence, not on the prior)
    if (newTrustScore.score < 40 && result.totalReviews >= 3 && isShopOwner) {
      await db.alert.create({
        data: {
          shopId,
          userId: user.id,
          type: 'LOW_TRUST_SCORE',
          title: 'Low Trust Score Alert',
          message: `Your shop's trust score is ${newTrustScore.score.toFixed(0)} (range ${result.lowerBound.toFixed(0)}-${result.upperBound.toFixed(0)}). Consider addressing customer complaints to improve your score.`,
        },
      });
    }

    return NextResponse.json({
      success: true,
      message: 'Trust score recalculated successfully',
      trustScore: {
        id: newTrustScore.id,
        score: newTrustScore.score,
        totalReviews: newTrustScore.totalReviews,
        positiveCount: newTrustScore.positiveCount,
        neutralCount: newTrustScore.neutralCount,
        negativeCount: newTrustScore.negativeCount,
        weightedScore: newTrustScore.weightedScore,
        trend,
        confidence: result.confidence,
        lowerBound: result.lowerBound,
        upperBound: result.upperBound,
        calculatedAt: newTrustScore.calculatedAt,
      },
      previousScore: previousTrustScore?.score ?? null,
      change: previousTrustScore ? newTrustScore.score - previousTrustScore.score : null,
    });
  } catch (error) {
    console.error('Calculate trust score error:', error);
    return NextResponse.json(
      { error: 'Failed to calculate trust score' },
      { status: 500 }
    );
  }
}
