import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { getUserFromToken } from '@/lib/auth';
import { decryptUserFields } from '@/lib/data-protection';
import { sendReviewReminderEmail } from '@/lib/email';

// POST /api/reminders - emails customers whose bill was verified >24h ago but who have not reviewed yet.
// Call it from a cron job with header  x-cron-secret: $CRON_SECRET   (or as an ADMIN user).
export async function POST(request: NextRequest) {
  try {
    const secret = process.env.CRON_SECRET;
    const cronOk = !!secret && request.headers.get('x-cron-secret') === secret;
    if (!cronOk) {
      const user = await getUserFromToken(request.headers.get('authorization'));
      if (!user || user.role !== 'ADMIN') {
        return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
      }
    }

    const cutoff = new Date(Date.now() - 24 * 3600 * 1000);
    const bills = await db.bill.findMany({
      where: {
        status: 'VERIFIED',
        verifiedAt: { lte: cutoff },
        reminderSentAt: null,
        customerId: { not: null },
      },
      include: { shop: { select: { name: true } }, customer: true },
      take: 50,
    });

    let sent = 0;
    let skipped = 0;
    for (const bill of bills) {
      if (!bill.customer) continue;
      const customer = decryptUserFields(bill.customer);
      try {
        const res = await sendReviewReminderEmail(customer.email, bill.shop.name, customer.name);
        if (res.delivered) {
          sent += 1;
          await db.bill.update({ where: { id: bill.id }, data: { reminderSentAt: new Date() } });
        } else skipped += 1;
      } catch (err) {
        console.error('Reminder failed for bill', bill.id, err);
        skipped += 1;
      }
    }
    return NextResponse.json({ success: true, candidates: bills.length, sent, skipped });
  } catch (error) {
    console.error('Reminders error:', error);
    return NextResponse.json({ success: false, error: 'Failed to send reminders' }, { status: 500 });
  }
}
