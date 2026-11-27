import { NextResponse } from 'next/server';

// Auth is a stateless bearer JWT stored client-side, so logging out only needs the client to drop the token.
// (The old version imported a clearAuthCookie helper that never existed, so this route always failed.)
export async function POST() {
  return NextResponse.json({
    success: true,
    message: 'Logged out successfully',
  });
}
