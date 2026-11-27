/**
 * Bill OCR pipeline (own processing, no mandatory external API)
 *
 *   image -> auto-rotate (EXIF) -> grayscale -> upscale small photos -> contrast normalise
 *         -> denoise (median) -> sharpen -> [optional adaptive-like threshold]
 *         -> Tesseract (local, WASM)  --(if too little text / fails)--> OCR.space API fallback
 *         -> bill-parser (structured fields)
 *
 * OCR_ENGINE = auto (default: local, then OCR.space if OCR_SPACE_API_KEY is set)
 *            | local | space
 */

import path from 'path';
import sharp from 'sharp';
import { parseBillText, type ParsedBill } from './bill-parser';

export interface OcrResult {
  text: string;
  engine: 'local-tesseract' | 'ocr.space';
  confidence: number; // 0..100 as reported by the engine (best effort)
  preprocessed: boolean;
  parsed: ParsedBill;
}

// ------------------------------------------------------------------
// Preprocessing
// ------------------------------------------------------------------

/** Returns up to two variants: a normal clean-up and a hard-thresholded version for faint thermal prints. */
export async function preprocessForOcr(image: Buffer): Promise<{ standard: Buffer; binary: Buffer }> {
  const base = sharp(image).rotate().grayscale();
  const meta = await sharp(image).rotate().metadata();
  const width = meta.width ?? 1000;
  const targetWidth = width < 1200 ? 1600 : Math.min(width, 2400); // OCR works best ~300 DPI

  const standard = await base
    .clone()
    .resize({ width: targetWidth, withoutEnlargement: false })
    .median(2)
    .normalise()
    .sharpen({ sigma: 1.2 })
    .png()
    .toBuffer();

  // Thresholded copy: use local mean as threshold so uneven lighting does not wreck the page.
  const { data, info } = await sharp(standard).raw().toBuffer({ resolveWithObject: true });
  let sum = 0;
  for (let i = 0; i < data.length; i += 1) sum += data[i];
  const mean = sum / data.length;
  const threshold = Math.max(90, Math.min(200, mean * 0.85));
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i += 1) out[i] = data[i] > threshold ? 255 : 0;
  const binary = await sharp(out, { raw: { width: info.width, height: info.height, channels: 1 } }).png().toBuffer();

  return { standard, binary };
}

// ------------------------------------------------------------------
// Local Tesseract
// ------------------------------------------------------------------

type TesseractWorker = {
  recognize: (img: Buffer) => Promise<{ data: { text: string; confidence: number } }>;
  terminate: () => Promise<unknown>;
};

let workerPromise: Promise<TesseractWorker> | null = null;

function getLangPath(): string {
  if (process.env.TESSERACT_LANG_PATH) return process.env.TESSERACT_LANG_PATH;
  return path.join(process.cwd(), 'node_modules', '@tesseract.js-data', 'eng', '4.0.0_best_int');
}

async function getWorker(): Promise<TesseractWorker> {
  if (!workerPromise) {
    workerPromise = (async () => {
      // dynamic import keeps tesseract.js out of the client bundle and lets the app boot without it
      const { createWorker } = await import('tesseract.js');
      const worker = await createWorker('eng', 1, {
        langPath: getLangPath(),
        gzip: true,
        cachePath: path.join(process.cwd(), '.tesseract-cache'),
      });
      return worker as unknown as TesseractWorker;
    })().catch((err) => {
      workerPromise = null;
      throw err;
    });
  }
  return workerPromise;
}

export async function ocrLocal(image: Buffer): Promise<{ text: string; confidence: number; preprocessed: boolean }> {
  const { standard, binary } = await preprocessForOcr(image);
  const worker = await getWorker();

  const a = await worker.recognize(standard);
  let best = { text: a.data.text, confidence: a.data.confidence };

  // If the first pass is weak, try the thresholded copy and keep the better one.
  if (best.confidence < 70 || best.text.replace(/\s/g, '').length < 40) {
    const b = await worker.recognize(binary);
    if (b.data.confidence > best.confidence) best = { text: b.data.text, confidence: b.data.confidence };
  }
  return { ...best, preprocessed: true };
}

// ------------------------------------------------------------------
// OCR.space fallback
// ------------------------------------------------------------------

export async function ocrSpace(image: Buffer, mimeType: string, apiKey: string): Promise<{ text: string; confidence: number }> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(image)], { type: mimeType }), 'bill-image');
  form.append('language', 'eng');
  form.append('isOverlayRequired', 'false');
  form.append('isTable', 'true');
  form.append('OCREngine', '2');

  const res = await fetch('https://api.ocr.space/parse/image', { method: 'POST', headers: { apikey: apiKey }, body: form });
  const json = await res.json();
  if (!res.ok || json.IsErroredOnProcessing) {
    const msg = json?.ErrorMessage?.join?.(', ') || json?.ErrorMessage || json?.ErrorDetails || 'OCR.space failed';
    throw new Error(String(msg));
  }
  const text = (json.ParsedResults || []).map((r: { ParsedText?: string }) => r.ParsedText || '').join('\n').trim();
  return { text, confidence: 70 };
}

// ------------------------------------------------------------------
// Orchestrator
// ------------------------------------------------------------------

export async function runBillOcr(image: Buffer, mimeType: string): Promise<OcrResult> {
  const mode = (process.env.OCR_ENGINE || 'auto').toLowerCase();
  const apiKey = process.env.OCR_SPACE_API_KEY;

  const finish = (text: string, engine: OcrResult['engine'], confidence: number, pre: boolean): OcrResult => ({
    text,
    engine,
    confidence,
    preprocessed: pre,
    parsed: parseBillText(text),
  });

  if (mode === 'space') {
    if (!apiKey) throw new Error('OCR_ENGINE=space but OCR_SPACE_API_KEY is not set.');
    const r = await ocrSpace(image, mimeType, apiKey);
    return finish(r.text, 'ocr.space', r.confidence, false);
  }

  try {
    const local = await ocrLocal(image);
    const enoughText = local.text.replace(/\s/g, '').length >= 25;
    if (enoughText || mode === 'local' || !apiKey) return finish(local.text, 'local-tesseract', local.confidence, true);
  } catch (err) {
    if (mode === 'local' || !apiKey) throw err;
    console.warn('Local OCR failed, falling back to OCR.space:', err);
  }

  const r = await ocrSpace(image, mimeType, apiKey!);
  return finish(r.text, 'ocr.space', r.confidence, false);
}
