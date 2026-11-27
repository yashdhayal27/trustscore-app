import { NextRequest, NextResponse } from 'next/server';
import { createOrUpdateUserWithOTP } from '@/lib/auth';
import { sendOtpEmail } from '@/lib/email';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { email, phone, name } = body;

    if (!email) {
      return NextResponse.json(
        { success: false, error: 'Email is required' },
        { status: 400 }
      );
    }

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return NextResponse.json(
        { success: false, error: 'Invalid email format' },
        { status: 400 }
      );
    }

    // Create or update user with OTP
    const { user, otp } = await createOrUpdateUserWithOTP(email, phone, name);

    try {
      await sendOtpEmail(email, otp, name);
    } catch (mailError) {
      // In production a mail failure is fatal. In development we keep going: the OTP is returned below + logged.
      if (process.env.NODE_ENV === 'production') throw mailError;
      console.warn('Could not send OTP email (continuing in dev mode):', mailError);
    }

    console.log(`\n==================== [DEV OTP] ${email}  ->  ${otp} ====================\n`);

    return NextResponse.json({
      success: true,
      message: 'OTP sent successfully',
      ...(process.env.NODE_ENV !== 'production' && { otp }),
      userId: user.id,
    });
  } catch (error) {
    console.error('Send OTP error:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to send OTP' },
      { status: 500 }
    );
  }
}
