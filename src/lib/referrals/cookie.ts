/**
 * The ONE place the `agrent_referral` attribution cookie is written — P10.5.
 *
 * Two writers since 2026-12-21: the landing page's open beacon
 * (`POST /api/public/referrals/open`) and the «Регистрирайте стопанство»
 * redirect (`GET /r/{code}/start`). One helper so the two cannot disagree about
 * its flags or its lifetime. `POST /api/me/farms` is the reader, and it refuses
 * a person's OWN code there (`attributeReferral` → `own_code`) whoever set it.
 */
import type { NextResponse } from 'next/server';

import { env } from '@/env';
import { REFERRAL_COOKIE, REFERRAL_COOKIE_MAX_AGE_SECONDS } from '@/lib/referrals/code';

export function setReferralCookie(response: NextResponse, code: string): void {
    response.cookies.set(REFERRAL_COOKIE, code, {
        httpOnly: true,
        sameSite: 'lax',
        secure: env.NODE_ENV === 'production',
        path: '/',
        maxAge: REFERRAL_COOKIE_MAX_AGE_SECONDS,
    });
}
