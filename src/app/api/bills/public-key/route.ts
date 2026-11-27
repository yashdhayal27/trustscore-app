import { NextResponse } from 'next/server';
import { getPublicKeyPem } from '@/lib/bill-signature';

// Public Ed25519 key: anyone can independently verify a bill QR token offline with it.
export async function GET() {
  return NextResponse.json({ success: true, algorithm: 'Ed25519', publicKeyPem: getPublicKeyPem() });
}
