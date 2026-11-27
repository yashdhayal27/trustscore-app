import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { summarizeShop, type Aspect } from '@/lib/nlp-lite';
import { DEFAULT_PRIOR_MEAN } from '@/lib/trust-engine';
import { parseJson } from '@/lib/trust-service';

// GET /api/shops/:id/insights - AI summary + aspect strengths/weaknesses (public)
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const shop = await db.shop.findUnique({ where: { id }, select: { id: true, name: true } });
    if (!shop) return NextResponse.json({ success: false, error: 'Shop not found' }, { status: 404 });

    const [latest, reviews] = await Promise.all([
      db.trustScore.findFirst({ where: { shopId: id }, orderBy: { calculatedAt: 'desc' } }),
      db.review.findMany({
        where: { shopId: id, suspicious: false },
        select: { reviewText: true, sentimentScore: true },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
    ]);

    const aspectScores = (parseJson<Record<Aspect, number>>(latest?.aspectScores, null) ?? {
      price: DEFAULT_PRIOR_MEAN,
      quality: DEFAULT_PRIOR_MEAN,
      behavior: DEFAULT_PRIOR_MEAN,
      service: DEFAULT_PRIOR_MEAN,
    }) as Record<Aspect, number>;

    const summary = summarizeShop({
      shopName: shop.name,
      totalReviews: latest?.totalReviews ?? 0,
      aspectScores,
      reviewTexts: reviews.map((r) => ({ text: r.reviewText, polarity: r.sentimentScore })),
      trend: (latest?.trend as 'up' | 'down' | 'stable') ?? 'stable',
    });

    const ranked = (Object.entries(aspectScores) as Array<[Aspect, number]>).sort((a, b) => b[1] - a[1]);
    return NextResponse.json({
      success: true,
      summary,
      aspectScores,
      strengths: ranked.filter(([, v]) => v >= 75).map(([k]) => k),
      weaknesses: ranked.filter(([, v]) => v < 60).map(([k]) => k),
      badges: parseJson<string[]>(latest?.badges, []) ?? [],
    });
  } catch (error) {
    console.error('Shop insights error:', error);
    return NextResponse.json({ success: false, error: 'Failed to build insights' }, { status: 500 });
  }
}
