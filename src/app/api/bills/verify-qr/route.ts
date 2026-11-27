import { NextRequest, NextResponse } from 'next/server';
import { getUserFromToken } from '@/lib/auth';
import { db } from '@/lib/db';
import { comparePayloadToBill, extractToken, verifyToken } from '@/lib/bill-signature';

async function checkToken(rawToken: string) {
  const token = extractToken(rawToken);
  const check = verifyToken(token);
  if (!check.ok) {
    return {
      ok: false as const,
      status: 400,
      code: check.reason,
      message:
        check.reason === 'BAD_SIGNATURE'
          ? 'This QR code has been tampered with or was not issued by TrustScore.'
          : 'This is not a valid TrustScore bill QR code.',
    };
  }

  const bill = await db.bill.findUnique({ where: { id: check.payload.id }, include: { shop: { select: { id: true, name: true } } } });
  if (!bill) return { ok: false as const, status: 404, code: 'NOT_FOUND', message: 'Bill not found.' };

  const match = comparePayloadToBill(check.payload, {
    id: bill.id,
    billNumber: bill.billNumber,
    shopId: bill.shopId,
    totalAmount: bill.totalAmount,
    billDate: bill.billDate,
    items: bill.items,
  });
  if (!match.matches) {
    return {
      ok: false as const,
      status: 409,
      code: 'BILL_CHANGED',
      message: `The bill was changed after this QR was printed (${match.differences.join(', ')}). Ask the shop for a fresh bill.`,
    };
  }
  return { ok: true as const, bill, payload: check.payload };
}

// Public check: is this QR genuine? (no login, no side effects)
export async function GET(request: NextRequest) {
  try {
    const token = new URL(request.url).searchParams.get('token') || '';
    if (!token) return NextResponse.json({ success: false, error: 'token is required' }, { status: 400 });
    const r = await checkToken(token);
    if (!r.ok) return NextResponse.json({ success: false, valid: false, code: r.code, error: r.message }, { status: r.status });
    return NextResponse.json({
      success: true,
      valid: true,
      bill: {
        billNumber: r.bill.billNumber,
        shopName: r.bill.shop.name,
        totalAmount: r.bill.totalAmount,
        billDate: r.bill.billDate,
        status: r.bill.status,
      },
    });
  } catch (error) {
    console.error('QR check error:', error);
    return NextResponse.json({ success: false, error: 'Failed to check QR' }, { status: 500 });
  }
}

// Customer scans the QR => the bill is cryptographically verified and linked to them.
export async function POST(request: NextRequest) {
  try {
    const user = await getUserFromToken(request.headers.get('authorization'));
    if (!user) return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });

    const { token } = await request.json();
    if (!token || typeof token !== 'string') {
      return NextResponse.json({ success: false, error: 'QR token is required' }, { status: 400 });
    }

    const r = await checkToken(token);
    if (!r.ok) return NextResponse.json({ success: false, code: r.code, error: r.message }, { status: r.status });
    const { bill } = r;

    if (bill.status === 'USED') {
      return NextResponse.json({ success: false, error: 'A review has already been submitted for this bill.' }, { status: 400 });
    }
    if (bill.status === 'REJECTED') {
      return NextResponse.json({ success: false, error: 'This bill was rejected and cannot be verified.' }, { status: 400 });
    }
    // A bill already claimed by a different account cannot be claimed again.
    if (bill.customerId && bill.customerId !== user.id) {
      return NextResponse.json({ success: false, error: 'This bill has already been claimed by another customer.' }, { status: 403 });
    }
    if (bill.shop && (await db.shop.findFirst({ where: { id: bill.shopId, ownerId: user.id } }))) {
      return NextResponse.json({ success: false, error: 'Shop owners cannot review their own shop.' }, { status: 403 });
    }

    const updated = await db.bill.update({
      where: { id: bill.id },
      data: {
        status: 'VERIFIED',
        verifiedAt: new Date(),
        customerId: user.id,
        verificationMethod: 'QR_SIGNED',
        fraudScore: 0,
        fraudFlags: null,
      },
    });

    return NextResponse.json({
      success: true,
      verified: true,
      verificationMethod: 'QR_SIGNED',
      message: 'Bill verified by digital signature. You can now submit your review.',
      bill: {
        id: updated.id,
        billNumber: updated.billNumber,
        shopId: updated.shopId,
        shopName: bill.shop.name,
        items: updated.items ? JSON.parse(updated.items) : [],
        totalAmount: updated.totalAmount,
        billDate: updated.billDate,
        status: updated.status,
      },
    });
  } catch (error) {
    console.error('QR verify error:', error);
    return NextResponse.json({ success: false, error: 'Failed to verify QR' }, { status: 500 });
  }
}
