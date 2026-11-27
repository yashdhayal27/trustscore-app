# TrustScore v2 - core processing changes

v1 (last semester) = *OCR.space + regex -> sentiment model -> plain average of reviews*.
v2 changes the **processing itself** in four places, plus product features built on top.

## 1. Trust score engine  (`src/lib/trust-engine.ts`, `src/lib/trust-service.ts`)
| v1 | v2 |
|---|---|
| plain average of all reviews (+20% old score) | **Bayesian normal-normal posterior** with a platform prior: few reviews are shrunk toward the average, many reviews follow the evidence |
| every review counts the same | per-review **credibility weight**: signed-QR > OCR photo > plain confirm; bill amount; text substance; rating/text agreement; bill-fraud score; reviewer's habits (only-1s-or-10s) |
| no fake-review defence | **near-duplicate text** (trigram Jaccard) and **same-day extreme bursts** are flagged and down-weighted to 20% |
| one number | score **± 90% credible interval**, confidence %, effective sample size, rank score (lower bound, used for "Most trusted" sorting) |
| one overall score | **per-aspect scores** (price/quality/behaviour/service) with the same model |
| - | badges (Consistently Reliable, QR Verified Champion, Great Value, Rising Star ...), score explanation lines |

Evaluation (`npm run eval`, synthetic scenarios, v1 -> v2):
* 2 perfect reviews vs 200 reviews avg 9/10: v1 ranks the new shop **above** the established one; v2 ranks it below.
* Review-bomb (8 copy-paste 1/10 reviews in a day): score drop **9.9 -> 3.5** points.
* Fake boost (6 copy-paste 10/10 reviews): inflation **6.0 -> 1.5** points.
* 10 real QR bills (~5/10) mixed with 10 forged high-rated OCR bills: error vs truth **16.7 -> 10.8** points.

## 2. Bill verification  (`bill-signature.ts`, `bill-pdf.ts`, `ocr-pipeline.ts`, `bill-parser.ts`, `bill-fraud.ts`)
* **Signed QR bills (Ed25519).** Generated bills carry a QR containing a signed canonical payload (bill id, number, shop, amount, date, items hash). Scan -> server verifies the signature **and** compares it with the current DB bill, so any later edit (even one rupee) is detected. Public key at `GET /api/bills/public-key` for offline verification. QR drawn natively into the PDF.
* **Own OCR pipeline**: EXIF-rotate -> grayscale -> upscale -> denoise -> normalise -> sharpen (+ thresholded retry) -> **local Tesseract (WASM, offline)** -> OCR.space only as optional fallback.
* **Smarter parser**: GSTIN extraction with OCR-error repair, DD/MM dates, qty x rate = amount line items, total from "grand total" lines.
* **Fraud engine** (noisy-OR score 0..1; >= 0.7 blocks auto-verify): perceptual-hash duplicate *confirmed by parsed fields* (a hash alone confuses two bills printed with the same template - tested), future/stale date, absurd amount, items != total, fuzzy shop-name mismatch, GSTIN checksum (mod-36) / mismatch with the shop's GSTIN, editor traces in metadata, low resolution.
* Two trust levels flow into the score: `QR_SIGNED` (full weight) vs `OCR_UPLOAD` / `CONFIRMED` (reduced).

## 3. NLP  (`src/lib/nlp-lite.ts`, `src/lib/ai-service.ts`)
* **Clause-level aspect-based sentiment**: "cheap but staff was rude" -> price +, behaviour -. Clause polarity from the XLM-R service when it is up (batched), blended with a lexicon; lexicon-only when the service is down.
* **Hinglish / Marathi (romanised)** lexicon with negation, intensifiers, post-negation ("sasta nahi").
* **Rating <-> text mismatch** detection (10/10 stars + angry text) -> review weight reduced.
* **Complaint triage**: category, urgency (HIGH for expired/sick/fraud), suggested reply for the shopkeeper.
* AI-style shop summary (extractive, deterministic).

## 4. Features
Most-trusted/most-reviewed sorting, trust breakdown panel with history chart, badges, shopkeeper smart insights ("price rating dropped 20% this month"), QR scanner (camera/photo/paste/phone-camera link), complaint triage UI, review-reminder emails (`POST /api/reminders`), PWA manifest + service worker.

## Run
```bash
cp .env.example .env            # fill DATABASE_URL etc.
npm install
npx prisma generate
npx prisma db push              # schema changed: new fields on Bill / Review / TrustScore
npm run dev                     # http://localhost:3000
npm run test:core               # 21 assertion tests (engine, signatures, OCR parser, fraud, NLP)
npm run eval                    # baseline vs v2 table
# optional: Python sentiment service (see backend/ai-sentiment-service)
```
MongoDB must run as a **replica set** for Prisma (e.g. MongoDB Atlas free tier).

## Demo script for the guide
1. Shopkeeper: generate a bill -> download PDF -> show the QR.
2. Customer: scan it (camera) -> "verified by digital signature".
3. Shopkeeper edits the amount in DB / customer scans the old QR again -> "bill was changed after QR was printed".
4. Customer uploads a photo of a paper bill -> OCR fields + fraud flags; upload the same photo with another account -> blocked as duplicate.
5. Submit a review "price cheap but staff rude" -> aspects split; give 10/10 with angry text -> mismatch warning.
6. Show shop page: score ± range, confidence, badges, history chart, AI summary; discovery sorted by "Most trusted".
7. `npm run eval` -> the numbers above.

## Known limitations (be upfront in the viva)
* Evaluation is on **synthetic** data; collect real labelled reviews/bills for the final report.
* Local OCR is Tesseract: good on clean printed bills, weaker on handwritten / very faded thermal paper.
* Image "tamper" checks are indicators (metadata, duplicates), not forensic proof.
* Duplicate-hash lookup scans the latest 5000 bills in memory (fine for a college deployment, use an index/BK-tree at scale).
* Signed QR only covers bills generated inside the platform; paper bills still go through OCR.
