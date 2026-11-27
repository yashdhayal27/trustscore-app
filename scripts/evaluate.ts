/**
 * Baseline (v1) vs Trust Engine v2 - robustness evaluation on synthetic scenarios.
 * Run:  npm run eval
 */
import { baselineScore, computeTrust, type EngineReview } from '../src/lib/trust-engine';

const NOW = new Date('2026-10-17T12:00:00Z');
let seed = 42;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const rint = (lo: number, hi: number) => Math.round(lo + rnd() * (hi - lo));
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);

function honest(n: number, mean: number, opts: Partial<EngineReview> = {}): EngineReview[] {
  return Array.from({ length: n }, (_, i) => {
    const r = () => Math.max(1, Math.min(10, Math.round(mean + (rnd() - 0.5) * 3)));
    const avg = mean / 10;
    return {
      customerId: `h${i}${rint(0, 9999)}`,
      priceRating: r(), qualityRating: r(), behaviorRating: r(), serviceRating: r(),
      sentimentScore: (avg - 0.5) * 1.6,
      reviewText: `Honest review number ${i} about shop visit with details ${rint(0, 99999)} and ${rint(0, 99999)} items bought today`,
      createdAt: daysAgo(rint(1, 120)),
      verificationMethod: rnd() < 0.5 ? 'QR_SIGNED' : 'OCR_UPLOAD',
      billAmount: rint(80, 1500),
      billFraudScore: 0.05,
      ...opts,
    };
  });
}

function attack(n: number, rating: number, text: string): EngineReview[] {
  return Array.from({ length: n }, (_, i) => ({
    customerId: `fake${i}`,
    priceRating: rating, qualityRating: rating, behaviorRating: rating, serviceRating: rating,
    sentimentScore: rating >= 9 ? 0.9 : -0.9,
    reviewText: text,
    createdAt: daysAgo(0.1 + i * 0.02),
    verificationMethod: 'OCR_UPLOAD' as const,
    billAmount: 30,
    billFraudScore: 0.35,
  }));
}

const fmt = (x: number) => x.toFixed(1).padStart(5);
const row = (label: string, a: number, b: number) => console.log(`  ${label.padEnd(46)} v1 ${fmt(a)}   v2 ${fmt(b)}`);

console.log('\n=== S1: ranking with few vs many reviews ===');
const newShop = honest(2, 10);
const established = honest(200, 9);
const s1 = { newShop: computeTrust(newShop, { now: NOW }), est: computeTrust(established, { now: NOW }) };
row('2 perfect reviews (new shop)', baselineScore(newShop), s1.newShop.rankScore);
row('200 reviews avg 9/10 (established shop)', baselineScore(established), s1.est.rankScore);
console.log(`  -> v1 ranks the 2-review shop ${baselineScore(newShop) > baselineScore(established) ? 'ABOVE' : 'below'} the established one; v2 ranks it ${s1.newShop.rankScore > s1.est.rankScore ? 'ABOVE' : 'below'}.`);

console.log('\n=== S2: review-bomb attack (8 copy-paste 1/10 reviews in one day) on a good shop ===');
const good = honest(40, 8.5);
const bomb = attack(8, 1, 'Worst shop ever rude staff never go here cheaters');
const before1 = baselineScore(good), after1 = baselineScore([...good, ...bomb]);
const before2 = computeTrust(good, { now: NOW }).score, after2r = computeTrust([...good, ...bomb], { now: NOW });
row('score before attack', before1, before2);
row('score after attack', after1, after2r.score);
console.log(`  -> v1 drop ${(before1 - after1).toFixed(1)} pts | v2 drop ${(before2 - after2r.score).toFixed(1)} pts | flagged suspicious: ${after2r.suspiciousCount}`);

console.log('\n=== S3: fake boost (6 copy-paste 10/10 reviews in 24h) on a mediocre shop ===');
const meh = honest(30, 5.5);
const boost = attack(6, 10, 'Amazing shop best prices friendly owner highly recommended must visit everyone');
const b1 = baselineScore(meh), a1 = baselineScore([...meh, ...boost]);
const b2 = computeTrust(meh, { now: NOW }).score, a2r = computeTrust([...meh, ...boost], { now: NOW });
row('score before boost', b1, b2);
row('score after boost', a1, a2r.score);
console.log(`  -> v1 inflated by ${(a1 - b1).toFixed(1)} pts | v2 inflated by ${(a2r.score - b2).toFixed(1)} pts | flagged: ${a2r.suspiciousCount}`);

console.log('\n=== S4: forged OCR bills vs real signed-QR bills (shop is really ~5/10) ===');
const realQr = honest(10, 5, { verificationMethod: 'QR_SIGNED' as const });
const forged = honest(10, 10, { verificationMethod: 'OCR_UPLOAD' as const, billFraudScore: 0.6, billAmount: 25 });
const mixed = [...realQr, ...forged];
const truth = computeTrust(realQr, { now: NOW }).score;
const m2 = computeTrust(mixed, { now: NOW }).score;
row('score of mixed pool (truth from QR bills ~' + truth.toFixed(0) + ')', baselineScore(mixed), m2);
console.log(`  -> error vs truth: v1 ${(baselineScore(mixed) - truth).toFixed(1)} pts | v2 ${(m2 - truth).toFixed(1)} pts`);
console.log('');
