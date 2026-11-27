/** Assertion tests for the pure-logic core. Run: npm run test:core */
import assert from 'node:assert/strict';
import { computeTrust, detectSuspiciousReviews, reviewCredibility, computeBadges, computeTrend, calculateTrustScoreParams, type EngineReview } from '../src/lib/trust-engine';
import { signBill, verifyToken, comparePayloadToBill, extractToken, buildQrUrl } from '../src/lib/bill-signature';
import { parseBillText, repairGstin, normalizeDate } from '../src/lib/bill-parser';
import { isValidGstin, gstinCheckChar, hammingDistance, nameSimilarity, evaluateBillFraud, findDuplicateBill } from '../src/lib/bill-fraud';
import { analyzeAspects, lexiconPolarity, detectRatingTextMismatch, triageComplaint } from '../src/lib/nlp-lite';

let passed = 0;
const test = (name: string, fn: () => void | Promise<void>) => queue.push({ name, fn });
const queue: Array<{ name: string; fn: () => void | Promise<void> }> = [];
const NOW = new Date('2026-10-17T12:00:00Z');
const rev = (o: Partial<EngineReview> = {}): EngineReview => ({
  priceRating: 8, qualityRating: 8, behaviorRating: 8, serviceRating: 8, sentimentScore: 0.5,
  reviewText: 'good shop with fair prices and helpful staff', createdAt: new Date('2026-10-10'), verificationMethod: 'QR_SIGNED', billAmount: 500, ...o,
});

// ---- trust engine
test('no reviews => prior, zero confidence', () => { const r = computeTrust([], { now: NOW }); assert.equal(r.confidence, 0); assert.equal(r.score, 65); });
test('few reviews are shrunk toward the prior', () => { const r = computeTrust([rev({ priceRating: 10, qualityRating: 10, behaviorRating: 10, serviceRating: 10, sentimentScore: 1 })], { now: NOW }); assert.ok(r.score < r.rawAverage && r.score > 65); });
test('more evidence => higher confidence, narrower interval', () => {
  const a = computeTrust(Array.from({ length: 3 }, (_, i) => rev({ customerId: 'a' + i, reviewText: 'unique words ' + i + ' alpha beta gamma delta' + i })), { now: NOW });
  const b = computeTrust(Array.from({ length: 60 }, (_, i) => rev({ customerId: 'b' + i, reviewText: 'different text number ' + i + ' with ' + (i * 7) + ' things' })), { now: NOW });
  assert.ok(b.confidence > a.confidence); assert.ok(b.upperBound - b.lowerBound < a.upperBound - a.lowerBound);
});
test('QR-signed review weighs more than forged-looking OCR review', () => {
  assert.ok(reviewCredibility(rev()).weight > reviewCredibility(rev({ verificationMethod: 'OCR_UPLOAD', billFraudScore: 0.6 })).weight);
});
test('copy-paste reviews from different customers are flagged', () => {
  const t = 'Amazing shop best prices friendly owner highly recommended must visit everyone';
  const f = detectSuspiciousReviews([rev({ customerId: 'x', reviewText: t }), rev({ customerId: 'y', reviewText: t }), rev({ customerId: 'z', reviewText: 'something else entirely different here today' })]);
  assert.deepEqual([...f].sort(), [0, 1]);
});
test('same-day extreme burst flagged', () => {
  const rs = Array.from({ length: 5 }, (_, i) => rev({ customerId: 'u' + i, priceRating: 1, qualityRating: 1, behaviorRating: 1, serviceRating: 1, createdAt: new Date(NOW.getTime() - i * 3600e3), reviewText: 'u' + i + ' wrote unique text number ' + i * 31 }));
  assert.ok(detectSuspiciousReviews(rs).size >= 4);
});
test('time decay: old bad reviews matter less', () => {
  const oldBad = Array.from({ length: 10 }, (_, i) => rev({ customerId: 'o' + i, priceRating: 2, qualityRating: 2, behaviorRating: 2, serviceRating: 2, sentimentScore: -0.6, createdAt: new Date('2025-01-01'), reviewText: 'old complaint ' + i + ' ' + i * 13 }));
  const newGood = Array.from({ length: 10 }, (_, i) => rev({ customerId: 'n' + i, priceRating: 9, qualityRating: 9, behaviorRating: 9, serviceRating: 9, sentimentScore: 0.8, reviewText: 'new praise ' + i + ' ' + i * 17 }));
  assert.ok(computeTrust([...oldBad, ...newGood], { now: NOW }).score > 70);
});
test('aspect scores reflect per-aspect ratings', () => {
  const r = computeTrust(Array.from({ length: 8 }, (_, i) => rev({ customerId: 'c' + i, priceRating: 3, serviceRating: 10, reviewText: 'r ' + i + ' text ' + i * 11 + ' words ' + i * 5 })), { now: NOW });
  assert.ok(r.aspectScores.service > r.aspectScores.price + 20);
});
test('badges & trend & legacy helper', () => {
  assert.equal(computeTrend(80, 70), 'up'); assert.equal(computeTrend(70, 71), 'stable');
  const r = computeTrust(Array.from({ length: 12 }, (_, i) => rev({ customerId: 'd' + i, priceRating: 9, qualityRating: 9, behaviorRating: 9, serviceRating: 9, sentimentScore: 0.8, reviewText: 'great ' + i + ' ' + i * 19 + ' stuff ' + i * 3 })), { now: NOW });
  assert.ok(computeBadges({ result: r, trend: 'up' }).includes('QR Verified Champion'));
  assert.ok(calculateTrustScoreParams([{ sentimentScore: 0.5 }]).totalReviews === 1);
});

// ---- signatures
test('signed bill verifies; edits and forgeries are detected', () => {
  const bill = { id: 'b1', billNumber: 'N1', shopId: 's1', totalAmount: 100, billDate: new Date('2026-10-01'), items: '[{"name":"a","quantity":1,"price":100}]' };
  const s = signBill(bill); const v = verifyToken(extractToken(buildQrUrl(s.token)));
  assert.ok(v.ok); assert.ok(v.ok && comparePayloadToBill(v.payload, bill).matches);
  assert.equal(comparePayloadToBill((v as any).payload, { ...bill, totalAmount: 101 }).matches, false);
  const [p, sig] = s.token.split('.'); const forged = JSON.parse(Buffer.from(p, 'base64url').toString()); forged.a = '1.00';
  assert.equal(verifyToken(Buffer.from(JSON.stringify(forged)).toString('base64url') + '.' + sig).ok, false);
});

// ---- parser / fraud
test('parser reads a typical bill', () => {
  const p = parseBillText('SHARMA KIRANA STORE\nGSTIN: 27AAPFU0939F1ZV\nBill No: INV-2045\nDate: 14/10/2026\nRice 5kg 1 x 300.00 300.00\nToor Dal 1kg 2 x 150.00 300.00\nGrand Total: Rs 600.00');
  assert.equal(p.billNumber, 'INV-2045'); assert.equal(p.totalAmount, 600); assert.equal(p.items.length, 2); assert.equal(p.date?.slice(0, 10), '2026-10-14'); assert.equal(p.gstin, '27AAPFU0939F1ZV');
});
test('DD/MM dates are read the Indian way', () => assert.equal(normalizeDate('03/04/2026')?.slice(0, 10), '2026-04-03'));
test('GSTIN checksum + OCR repair', () => {
  assert.ok(isValidGstin('27AAPFU0939F1ZV')); assert.ok(!isValidGstin('27AAPFU0939F1ZX'));
  assert.equal(repairGstin('27AAPFU@939F1ZV'), '27AAPFU0939F1ZV'); assert.equal(gstinCheckChar('27AAPFU0939F1Z'), 'V');
});
test('shop name fuzzy match', () => { assert.ok(nameSimilarity('SHARMA KIRANA STORE', 'Sharma Kirana') > 0.8); assert.ok(nameSimilarity('Big Bazaar', 'Sharma Kirana') < 0.4); });
test('duplicate bill needs hash AND field agreement', () => {
  const h = 'a'.repeat(64); const near = 'a'.repeat(60) + 'ffff'; // 8 bits apart
  assert.equal(hammingDistance(h, near), 8);
  assert.ok(findDuplicateBill(h, { billNumber: 'X1' }, [{ id: '1', imageHash: near, billNumber: 'x1' }]));
  assert.equal(findDuplicateBill(h, { billNumber: 'X2', totalAmount: 5 }, [{ id: '1', imageHash: near, billNumber: 'X1', totalAmount: 9 }]), null);
});
test('fraud engine blocks clearly fake bills, passes clean ones', () => {
  const clean = evaluateBillFraud({ parsed: { billNumber: 'A1', shopNameCandidates: ['Sharma Kirana'], date: '2026-10-14T00:00:00Z', totalAmount: 300, items: [] }, claimedShop: { name: 'Sharma Kirana' }, billDate: new Date('2026-10-14'), now: NOW });
  assert.equal(clean.blocked, false);
  const bad = evaluateBillFraud({ parsed: { billNumber: 'A1', shopNameCandidates: ['Other'], totalAmount: 900000, items: [] }, claimedShop: { name: 'Sharma Kirana' }, billDate: new Date('2027-01-01'), duplicateOf: { id: 'x', distance: 1 }, now: NOW });
  assert.equal(bad.blocked, true);
});

// ---- NLP
test('ABSA splits opposing aspects', async () => {
  const r = await analyzeAspects('Prices are cheap but the staff was very rude');
  assert.ok((r.aspects.price ?? 0) > 0); assert.ok((r.aspects.behavior ?? 0) < 0);
});
test('Hinglish sentiment', async () => {
  assert.ok(lexiconPolarity('bahut badhiya dukan').polarity > 0.3); assert.ok(lexiconPolarity('ekdum bakwas service').polarity < -0.3);
  const r = await analyzeAspects('maal accha hai lekin daam bahut mehenga hai'); assert.ok((r.aspects.quality ?? 0) > 0 && (r.aspects.price ?? 0) < 0);
});
test('negation', () => assert.ok(lexiconPolarity('not good').polarity < 0));
test('mismatch: 10/10 stars + angry text', async () => {
  const a = await analyzeAspects('staff was rude and service was terrible');
  assert.ok(detectRatingTextMismatch({ priceRating: 10, qualityRating: 10, behaviorRating: 10, serviceRating: 10, textPolarity: -0.8, aspects: a.aspects }).mismatch);
  assert.equal(detectRatingTextMismatch({ priceRating: 2, qualityRating: 2, behaviorRating: 2, serviceRating: 2, textPolarity: -0.8, aspects: a.aspects }).mismatch, false);
});
test('triage: expired milk => HIGH urgency', () => { const t = triageComplaint('the milk was expired and my kid fell sick', -0.7); assert.equal(t.urgency, 'HIGH'); assert.ok(t.suggestedReply.length > 20); });

(async () => {
  for (const t of queue) {
    try { await t.fn(); passed += 1; console.log('  ok   ' + t.name); }
    catch (e) { console.log('  FAIL ' + t.name + '\n       ' + (e as Error).message.split('\n')[0]); process.exitCode = 1; }
  }
  console.log(`\n${passed}/${queue.length} passed`);
})();
