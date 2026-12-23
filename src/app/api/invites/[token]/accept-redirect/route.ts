/**
 * /api/invites/:token/accept-redirect
 *
 * POST — redeem the invite and 303 to /invite/accepted, which refreshes the
 *        session and then opens /t/<slug>/dashboard.
 * GET  — 303 to /invite/<token>, where the accept control lives. It does NOT
 *        redeem, since #3347; see the GET's own docblock below.
 *
 * This route was GET-ONLY, and the GET was the live accept path: `/invite/
 * [token]` linked to it, and `/login?callbackUrl=` brought the caller back to
 * it after sign-in. Measured on production before changing it — 12 tenant
 * invites, 7 accepted — so this is the flow that actually redeems, which is
 * why the method split had to come with the page change rather than after it.
 *
 * On failure the caller is redirected to /invite/<token>?error=<CODE>, a
 * closed set the page translates. It carried `err.message` until #3348.
 *
 * Sign-in required. Any tenant (no tenant permission middleware applies).
 */
import { NextRequest, NextResponse } from 'next/server';
import { authWithSuspension } from '@/lib/auth/session-gate';
import { recordSuspendedRefusal } from '@/lib/auth/suspended-refusal-audit';
import { resolvePublicOrigin } from '@/lib/http/request-origin';
import { redeemInvite } from '@/app-layer/usecases/tenant-invites';
import { acceptedInvitePath } from '@/lib/invites/accepted';
import { INVITE_REDEEM_LIMIT } from '@/lib/security/rate-limit';
import { enforceRateLimit, getClientIp, isRateLimitBypassed } from '@/lib/security/rate-limit-middleware';

async function handle(
    req: NextRequest,
    routeArgs: { params: Promise<{ token: string }> },
) {
    if (!isRateLimitBypassed()) {
        const enforcement = await enforceRateLimit(req, {
            scope: 'invite-redeem',
            config: INVITE_REDEEM_LIMIT,
            ip: getClientIp(req),
        });
        if (enforcement.response) return enforcement.response;
    }

    const { token } = await routeArgs.params;
    const origin = resolvePublicOrigin(req);
    // `authWithSuspension` rather than the throwing sibling: this is a bare
    // `GET` a BROWSER navigates to, so a thrown 403 would be rendered as raw
    // JSON. The refusal is a redirect to the surface that already explains
    // invite failures (#1652).
    const { session, suspended } = await authWithSuspension();

    if (!session?.user?.id || !session.user.email) {
        // Not signed in — send back to sign-in with this route as callbackUrl.
        const loginUrl = new URL('/login', origin);
        loginUrl.searchParams.set('callbackUrl', req.nextUrl.pathname);
        return NextResponse.redirect(loginUrl);
    }

    if (suspended) {
        // BEFORE `redeemInvite`, so the invite is not consumed — the owner's
        // ruling is that it stays pending and still works after a lift.
        //
        // A stable CODE in the query, not a sentence: the `catch` below puts
        // `err.message` there and the invite page renders it, which is
        // server-authored English on a ratchet. `?error=ACCOUNT_SUSPENDED`
        // matches what every other gate answers and the page can key its own
        // Bulgarian copy on it.
        // Recorded for platform admins (#1656). `recordSuspendedRefusal`
        // directly rather than through the gate's parameter, because this
        // route refuses by REDIRECTING and so uses the non-throwing door —
        // the recorder is the shared piece, and the gate's parameter is only
        // a convenience for callers that throw.
        await recordSuspendedRefusal(session.user.id, {
            attempted: 'INVITE_ACCEPTANCE',
            surface: 'TENANT',
            token,
        });

        const inviteUrl = new URL(`/invite/${token}`, origin);
        inviteUrl.searchParams.set('error', 'ACCOUNT_SUSPENDED');
        return NextResponse.redirect(inviteUrl);
    }

    try {
        const result = await redeemInvite({
            token,
            userId: session.user.id,
            userEmail: session.user.email,
        });
        return NextResponse.redirect(
            new URL(acceptedInvitePath({ farm: result.slug }), origin),
            303,
        );
    } catch (err) {
        const inviteUrl = new URL(`/invite/${token}`, origin);
        inviteUrl.searchParams.set('error', inviteErrorCode(err));
        return NextResponse.redirect(inviteUrl);
    }
}

/**
 * The codes an invite failure may carry, as a CLOSED set — #3348.
 *
 * The `catch` below put `err.message` into a query parameter the invite page
 * displays: English developer prose, rendered to a farmer whose profile says
 * Bulgarian in four cases out of five, and unbounded text in a URL that lands
 * in browser history and an access log. The suspended branch above already
 * did the right thing with `ACCOUNT_SUSPENDED` — "Code, not prose", as its
 * own comment says — and the catch did not follow.
 *
 * Anything outside this set collapses to `INVITE_REDEMPTION_FAILED`, so the
 * parameter is bounded by construction rather than by what happened to be
 * thrown. The page renders from its own catalogues and falls back to a
 * generic sentence for a code it does not know.
 */
const INVITE_ERROR_CODES = new Set([
    'INVITE_NOT_FOUND',
    'INVITE_REVOKED',
    'INVITE_EXPIRED',
    'INVITE_ALREADY_ACCEPTED',
    'INVITE_EMAIL_MISMATCH',
    'ACCOUNT_SUSPENDED',
]);

/** The thrown refusal's code if it is one we publish, else the catch-all. */
function inviteErrorCode(err: unknown): string {
    const code = (err as { code?: unknown })?.code;
    return typeof code === 'string' && INVITE_ERROR_CODES.has(code)
        ? code
        : 'INVITE_REDEMPTION_FAILED';
}

/**
 * GET DOES NOT REDEEM — #3347, owner ruling 2026-12-05.
 *
 * It did, and both methods called the same handler, so a GET performed a
 * state change: an `OrgMembership` written and the token burnt. The route's
 * docblock explained why the GET existed and the reason was legitimate, which
 * is what kept it: a deliberate trade whose cost was never written down.
 *
 * Redemption needs the invitee's OWN session cookie, so no unfurl bot, link
 * scanner or third party could ever trigger it — that is what kept this
 * hygiene rather than a vulnerability. What remained was the signed-in
 * machine: a browser prefetching or prerendering this URL sends cookies, so
 * the invite burned with nobody clicking, and the person then landed on the
 * error page for an invite they had just successfully accepted. In history
 * and in access logs it reads as an ordinary navigation, so "did they accept,
 * or did their browser?" was unanswerable afterwards.
 *
 * So GET now 303s to the invite page, which already carries an accept
 * control, and POST is the only redeemer. The post-OAuth case still works:
 * the caller lands on the invite page signed in and presses accept — one
 * extra click, and no safe method with a side effect.
 *
 * It is a 303 rather than a 307 on purpose: a 307 would preserve the method,
 * which for a prefetched GET is exactly the navigation being redirected away
 * from.
 */
export async function GET(
    req: NextRequest,
    routeArgs: { params: Promise<{ token: string }> },
) {
    const { token } = await routeArgs.params;
    return NextResponse.redirect(
        new URL(`/invite/${token}`, resolvePublicOrigin(req)),
        303,
    );
}

export async function POST(
    req: NextRequest,
    routeArgs: { params: Promise<{ token: string }> },
) {
    return handle(req, routeArgs);
}
