import { NextRequest, NextResponse } from 'next/server';
import { getUserFromToken } from '@/lib/auth';
import { db } from '@/lib/db';

type Rev = {
  priceRating: number;
  qualityRating: number;
  behaviorRating: number;
  serviceRating: number;
  createdAt: Date;
  isComplaint: boolean;
  complaintCategory: string | null;
  urgency: string | null;
  suspicious: boolean;
  mismatchFlag: boolean;
  verificationMethod: string | null;
};

const ASPECTS = [
  ['price', 'priceRating'],
  ['quality', 'qualityRating'],
  ['behavior', 'behaviorRating'],
  ['service', 'serviceRating'],
] as const;

function avg(revs: Rev[], key: (typeof ASPECTS)[number][1]) {
  return revs.length ? revs.reduce((s, r) => s + r[key], 0) / revs.length : null;
}

// GET /api/insights - shopkeeper insights: aspect movement 30d vs previous 30d, complaint triage, integrity
export async function GET(request: NextRequest) {
  try {
    const user = await getUserFromToken(request.headers.get('authorization'));
    if (!user || user.role !== 'SHOPKEEPER') {
      return NextResponse.json({ success: false, error: 'Only shopkeepers can view insights' }, { status: 403 });
    }
    const shop = await db.shop.findUnique({ where: { ownerId: user.id }, select: { id: true } });
    if (!shop) return NextResponse.json({ success: false, error: 'Shop not found' }, { status: 404 });

    const now = Date.now();
    const d30 = new Date(now - 30 * 86_400_000);
    const d60 = new Date(now - 60 * 86_400_000);

    const reviews = (await db.review.findMany({
      where: { shopId: shop.id, createdAt: { gte: d60 } },
      select: {
        priceRating: true, qualityRating: true, behaviorRating: true, serviceRating: true, createdAt: true,
        isComplaint: true, complaintCategory: true, urgency: true, suspicious: true, mismatchFlag: true, verificationMethod: true,
      },
    })) as Rev[];

    const recent = reviews.filter((r) => r.createdAt >= d30);
    const previous = reviews.filter((r) => r.createdAt < d30);

    const aspectChanges = ASPECTS.map(([name, key]) => {
      const cur = avg(recent, key);
      const prev = avg(previous, key);
      const pct = cur !== null && prev ? ((cur - prev) / prev) * 100 : null;
      return { aspect: name, current: cur, previous: prev, changePct: pct };
    });

    const messages: string[] = [];
    for (const c of aspectChanges) {
      if (c.changePct === null) continue;
      if (c.changePct <= -10) messages.push(`Your ${c.aspect} rating dropped ${Math.abs(c.changePct).toFixed(0)}% this month (${c.previous!.toFixed(1)} -> ${c.current!.toFixed(1)}).`);
      else if (c.changePct >= 10) messages.push(`Your ${c.aspect} rating improved ${c.changePct.toFixed(0)}% this month.`);
    }

    const complaints = reviews.filter((r) => r.isComplaint);
    const byCategory: Record<string, number> = {};
    complaints.forEach((c) => {
      const k = c.complaintCategory || 'GENERAL';
      byCategory[k] = (byCategory[k] ?? 0) + 1;
    });
    const topCategory = Object.entries(byCategory).sort((a, b) => b[1] - a[1])[0];
    if (topCategory) messages.push(`Most common complaint type: ${topCategory[0].replace(/_/g, ' ').toLowerCase()} (${topCategory[1]}).`);

    const qr = recent.filter((r) => r.verificationMethod === 'QR_SIGNED').length;
    if (recent.length >= 3 && qr / recent.length < 0.5) {
      messages.push('Tip: give customers the QR-signed bill - QR-verified reviews count fully towards your trust score.');
    }

    return NextResponse.json({
      success: true,
      window: { recentReviews: recent.length, previousReviews: previous.length },
      aspectChanges,
      complaints: { total: complaints.length, byCategory, highUrgency: complaints.filter((c) => c.urgency === 'HIGH').length },
      integrity: {
        suspicious: reviews.filter((r) => r.suspicious).length,
        mismatched: reviews.filter((r) => r.mismatchFlag).length,
        qrVerifiedShare: recent.length ? qr / recent.length : 0,
      },
      messages,
    });
  } catch (error) {
    console.error('Insights error:', error);
    return NextResponse.json({ success: false, error: 'Failed to build insights' }, { status: 500 });
  }
}
