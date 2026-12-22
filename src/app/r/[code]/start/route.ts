/**
 * GET /r/{code}/start — the referral page's «Регистрирайте стопанство» button.
 *
 * Sets the attribution cookie and sends the browser on to `/start`. It exists
 * because attribution used to depend on the page's beacon SCRIPT having run: a
 * quick tap on a slow connection reached `/start` before the beacon did, and
 * the inviter lost the credit. A link that carries the code needs no script.
 *
 * What it deliberately does NOT do:
 *
 *   · count an open. «Отворили» is counted by the beacon alone, and a tap
 *     after the beacon already ran must not count the same person twice.
 *   · decide whose code it is. Any WELL-FORMED code gets the cookie, exactly as
 *     the beacon does, so the redirect says nothing about which codes are live.
 *     Liveness and the person's OWN code are refused at attribution
 *     (`POST /api/me/farms` → `attributeReferral`), where nobody is watching.
 *
 * A malformed code still goes to `/start`, without a cookie. The `Location`
 * is RELATIVE, so it never depends on which host name the proxy forwarded.
 */
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { normaliseReferralCode } from '@/lib/referrals/code';
import { setReferralCookie } from '@/lib/referrals/cookie';

export const dynamic = 'force-dynamic';

export async function GET(_req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
    const { code: raw } = await params;
    const response = new NextResponse(null, { status: 303, headers: { Location: '/start' } });
    const code = normaliseReferralCode(raw);
    if (code) setReferralCookie(response, code);
    return response;
}
