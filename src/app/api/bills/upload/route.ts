import { NextRequest, NextResponse } from 'next/server';
import { getUserFromToken } from '@/lib/auth';
import { db } from '@/lib/db';
import { decryptJson, decryptShopFields, encryptJson, encryptValue } from '@/lib/data-protection';
import { runBillOcr } from '@/lib/ocr-pipeline';
import { evaluateBillFraud, findDuplicateBill, imageIndicators, perceptualHash } from '@/lib/bill-fraud';
import { normalizeDate } from '@/lib/bill-parser';

export const runtime = 'nodejs';
export const maxDuration = 60;

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export async function POST(request: NextRequest) {
  try {
    const user = await getUserFromToken(request.headers.get('authorization'));
    if (!user) return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });

    const formData = await request.formData();
    const imageFile = formData.get('image') as File | null;
    const shopId = (formData.get('shopId') as string) || '';

    if (!imageFile) return NextResponse.json({ success: false, error: 'Image is required' }, { status: 400 });

    const allowedTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
    const mimeType = imageFile.type || 'image/jpeg';
    if (!allowedTypes.includes(mimeType)) {
      return NextResponse.json({ success: false, error: 'Invalid image type. Use JPEG, PNG, GIF, or WEBP.' }, { status: 400 });
    }
    if (imageFile.size > MAX_IMAGE_BYTES) {
      return NextResponse.json({ success: false, error: 'Image is too large (max 8 MB).' }, { status: 400 });
    }

    const imageBuffer = Buffer.from(await imageFile.arrayBuffer());
    const dataUri = `data:${mimeType};base64,${imageBuffer.toString('base64')}`;

    // 1) OCR (own pipeline: preprocess -> local Tesseract -> OCR.space fallback) + parsing
    let ocr;
    try {
      ocr = await runBillOcr(imageBuffer, mimeType);
    } catch (err) {
      console.error('OCR failed:', err);
      return NextResponse.json(
        { success: false, error: 'Could not read this bill image. Please upload a clearer photo.' },
        { status: 502 }
      );
    }
    const parsed = ocr.parsed;

    // 2) Resolve the shop
    let matchedShop: Awaited<ReturnType<typeof db.shop.findUnique>> = null;
    if (shopId) {
      matchedShop = await db.shop.findUnique({ where: { id: shopId } });
    } else if (parsed.shopNameCandidates.length) {
      for (const candidate of parsed.shopNameCandidates) {
        matchedShop = await db.shop.findFirst({ where: { name: { contains: candidate } } });
        if (matchedShop) break;
      }
    }
    const resolvedShopId = matchedShop?.id || shopId || '';
    if (!resolvedShopId) {
      return NextResponse.json(
        { success: false, error: 'Could not match this bill to a shop. Please select the shop manually.' },
        { status: 400 }
      );
    }
    if (matchedShop?.ownerId === user.id) {
      return NextResponse.json({ success: false, error: 'Shop owners cannot review their own shop.' }, { status: 403 });
    }

    const resolvedBillNumber = parsed.billNumber || `BILL-${Date.now()}`;
    const billDate = (() => {
      const iso = parsed.date ? normalizeDate(parsed.date) ?? parsed.date : undefined;
      const d = iso ? new Date(iso) : null;
      return d && !Number.isNaN(d.getTime()) ? d : new Date();
    })();
    const totalAmount = typeof parsed.totalAmount === 'number' && !Number.isNaN(parsed.totalAmount) ? parsed.totalAmount : 0;

    // 3) Same bill number for this shop? (existing behaviour)
    const existingBill = await db.bill.findFirst({ where: { billNumber: resolvedBillNumber, shopId: resolvedShopId } });
    if (existingBill) {
      return NextResponse.json({
        success: true,
        message: 'This bill was already uploaded earlier.',
        duplicate: true,
        bill: {
          id: existingBill.id,
          billNumber: existingBill.billNumber,
          shopId: existingBill.shopId,
          shopName: matchedShop?.name || parsed.shopName,
          billDate: existingBill.billDate,
          totalAmount: existingBill.totalAmount,
          status: existingBill.status,
          ocrData: decryptJson<Record<string, unknown>>(existingBill.ocrData) || parsed,
        },
        matchedShop: matchedShop ? { id: matchedShop.id, name: matchedShop.name } : null,
      });
    }

    // 4) Fraud checks: perceptual-hash duplicate (confirmed by parsed fields), plausibility, GSTIN, shop name, metadata
    const imageHash = await perceptualHash(imageBuffer);
    const knownBills = await db.bill.findMany({
      where: { imageHash: { not: null } },
      select: { id: true, imageHash: true, billNumber: true, totalAmount: true, billDate: true, customerId: true },
      orderBy: { createdAt: 'desc' },
      take: 5000,
    });
    const duplicateOf = findDuplicateBill(
      imageHash,
      { billNumber: parsed.billNumber, totalAmount: parsed.totalAmount, date: parsed.date },
      knownBills
    );
    if (duplicateOf) {
      const original = knownBills.find((b) => b.id === duplicateOf.id);
      if (original && original.customerId !== user.id) {
        return NextResponse.json(
          { success: false, error: 'This bill image has already been submitted by another account.', code: 'DUPLICATE_IMAGE' },
          { status: 409 }
        );
      }
    }

    const publicShop = matchedShop ? decryptShopFields(matchedShop) : null;
    const fraud = evaluateBillFraud({
      parsed,
      claimedShop: matchedShop ? { name: matchedShop.name, gstNumber: publicShop?.gstNumber ?? matchedShop.gstNumber } : null,
      billDate,
      duplicateOf,
      imageFlags: await imageIndicators(imageBuffer),
    });

    const ocrData = {
      rawText: parsed.rawText,
      billNumber: parsed.billNumber,
      shopName: parsed.shopName,
      date: parsed.date,
      totalAmount: parsed.totalAmount,
      gstin: parsed.gstin,
      items: parsed.itemLines,
      parsedItems: parsed.items,
      engine: ocr.engine,
      ocrConfidence: ocr.confidence,
      parseConfidence: parsed.confidence,
    };

    const bill = await db.bill.create({
      data: {
        billNumber: resolvedBillNumber,
        shopId: resolvedShopId,
        customerId: user.id,
        billDate,
        totalAmount,
        imageUrl: encryptValue(dataUri),
        ocrData: encryptJson(ocrData),
        imageHash,
        verificationMethod: 'OCR_UPLOAD',
        fraudScore: fraud.score,
        fraudFlags: JSON.stringify(fraud.flags),
        status: 'PENDING',
      },
    });

    return NextResponse.json({
      success: true,
      message: fraud.blocked
        ? 'Bill uploaded, but it failed integrity checks and cannot be verified automatically.'
        : 'Bill uploaded successfully',
      bill: {
        id: bill.id,
        billNumber: bill.billNumber,
        shopId: bill.shopId,
        shopName: matchedShop?.name || parsed.shopName,
        billDate: bill.billDate,
        totalAmount: bill.totalAmount,
        status: bill.status,
        ocrData,
      },
      fraud,
      verificationMethod: 'OCR_UPLOAD',
      matchedShop: matchedShop ? { id: matchedShop.id, name: matchedShop.name } : null,
    });
  } catch (error) {
    console.error('Upload bill error:', error);
    return NextResponse.json({ success: false, error: 'Failed to upload bill' }, { status: 500 });
  }
}
