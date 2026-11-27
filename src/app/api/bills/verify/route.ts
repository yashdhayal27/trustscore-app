import { NextRequest, NextResponse } from 'next/server';
import { getUserFromToken } from '@/lib/auth';
import { db } from '@/lib/db';
import {
  decryptBillFields,
  hashEmailForLookup,
  hashPhoneForLookup,
  valuesMatchEmail,
  valuesMatchPhone,
} from '@/lib/data-protection';

// Bill verification - Customer verifies bill details
// Two modes:
// 1. Customer verifies shopkeeper-generated bill (confirms items)
// 2. Customer uploads bill image and verifies with OCR

export async function POST(request: NextRequest) {
  try {
    const authHeader = request.headers.get('authorization');
    const user = await getUserFromToken(authHeader);

    if (!user) {
      return NextResponse.json(
        { success: false, error: 'Unauthorized' },
        { status: 401 }
      );
    }

    const body = await request.json();
    const { billId, shopId, verified, editedItems, totalAmount } = body;

    if (!billId) {
      return NextResponse.json(
        { success: false, error: 'Bill ID is required' },
        { status: 400 }
      );
    }

    // Get bill
    const bill = await db.bill.findUnique({
      where: { id: billId },
      include: { shop: true },
    });

    if (!bill) {
      return NextResponse.json(
        { success: false, error: 'Bill not found' },
        { status: 404 }
      );
    }

    // Check if bill belongs to this customer (by ID or phone/email)
    const publicBill = decryptBillFields(bill);
    const isOwner = 
      bill.customerId === user.id ||
      (!!user.phone &&
        ((bill.customerPhoneHash && bill.customerPhoneHash === hashPhoneForLookup(user.phone)) ||
          valuesMatchPhone(publicBill.customerPhone, user.phone))) ||
      ((bill.customerEmailHash && bill.customerEmailHash === hashEmailForLookup(user.email)) ||
        valuesMatchEmail(publicBill.customerEmail, user.email));

    if (!isOwner) {
      return NextResponse.json(
        { success: false, error: 'This bill does not belong to you' },
        { status: 403 }
      );
    }

    // If the bill was already verified earlier, treat this as a successful verify
    // so duplicate OCR uploads do not block the customer flow.
    if (bill.status === 'VERIFIED') {
      return NextResponse.json({
        success: true,
        verified: true,
        message: 'This bill was already verified. You can continue to the review step.',
        bill: {
          id: bill.id,
          billNumber: bill.billNumber,
          shopId: bill.shopId,
          shopName: bill.shop.name,
          items: bill.items ? JSON.parse(bill.items) : [],
          totalAmount: bill.totalAmount,
          status: bill.status,
        },
      });
    }

    if (bill.status === 'USED') {
      return NextResponse.json(
        { success: false, error: 'A review has already been submitted for this bill' },
        { status: 400 }
      );
    }

    if (verified && bill.shop.ownerId === user.id) {
      return NextResponse.json(
        { success: false, error: 'Shop owners cannot review their own shop.' },
        { status: 403 }
      );
    }

    if (verified) {
      // Bills flagged by the fraud engine cannot be auto-verified
      if (bill.fraudScore >= 0.7) {
        return NextResponse.json(
          {
            success: false,
            error: 'This bill looks suspicious and cannot be verified automatically. Ask the shop for a QR-signed bill instead.',
            errors: ['Bill failed integrity checks'],
            fraudFlags: bill.fraudFlags ? JSON.parse(bill.fraudFlags) : [],
          },
          { status: 400 }
        );
      }

      // Customer confirmed the bill details.
      // trust level: OCR photo of a paper bill < plain confirmation of a platform bill < signed-QR scan (other route)
      const updateData: Record<string, unknown> = {
        status: 'VERIFIED',
        verifiedAt: new Date(),
        customerId: user.id, // Link to registered user
        verificationMethod: bill.imageUrl ? 'OCR_UPLOAD' : 'CONFIRMED',
      };

      // OCR-uploaded bills can be manually linked to the selected shop during verification.
      if (shopId && typeof shopId === 'string' && shopId !== bill.shopId) {
        const selectedShop = await db.shop.findUnique({
          where: { id: shopId },
        });

        if (!selectedShop) {
          return NextResponse.json(
            { success: false, error: 'Selected shop was not found' },
            { status: 400 }
          );
        }

        updateData.shopId = shopId;
      }

      // If customer edited items, update them
      // Signed platform bills are immutable: customers cannot change items/amount (would break the signature)
      if (!bill.signature && editedItems && Array.isArray(editedItems)) {
        updateData.items = JSON.stringify(editedItems);
        updateData.isEdited = true;
      }

      if (!bill.signature && totalAmount && totalAmount > 0) {
        updateData.totalAmount = totalAmount;
      }

      const updatedBill = await db.bill.update({
        where: { id: billId },
        data: updateData,
      });

      return NextResponse.json({
        success: true,
        verified: true,
        message: 'Bill verified successfully. You can now submit a review.',
        verificationMethod: updateData.verificationMethod,
        bill: {
          id: updatedBill.id,
          billNumber: updatedBill.billNumber,
          shopId: updatedBill.shopId,
          shopName: shopId && shopId !== bill.shopId
            ? (await db.shop.findUnique({ where: { id: updatedBill.shopId }, select: { name: true } }))?.name || bill.shop.name
            : bill.shop.name,
          items: updatedBill.items ? JSON.parse(updatedBill.items) : [],
          totalAmount: updatedBill.totalAmount,
          status: updatedBill.status,
        },
      });
    } else {
      // Customer rejected the bill
      await db.bill.update({
        where: { id: billId },
        data: {
          status: 'REJECTED',
          rejectionReason: 'Customer rejected the bill details',
        },
      });

      return NextResponse.json({
        success: true,
        verified: false,
        message: 'Bill rejected. Please contact the shopkeeper.',
      });
    }
  } catch (error) {
    console.error('Verify bill error:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to verify bill' },
      { status: 500 }
    );
  }
}
