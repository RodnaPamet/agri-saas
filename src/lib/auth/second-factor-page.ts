/**
 * A server-rendered farm page asks for the farm's second factor itself
 * (#3798), so a page is never weaker than the API.
 *
 * The Edge holds farm pages from the cookie's claims, and the API resolvers
 * hold every route from the session `auth()` recomputes on that very request.
 * A server component rendered past the Edge read no second-factor answer at
 * all, so whatever the cookie said, its farm data rendered. This asks the
 * same question as `getTenantCtx` (`assertSecondFactorPresented`), from the
 * same session, and redirects to the farm's code page instead of throwing,
 * because a page needs somewhere to go.
 *
 * The code steps themselves are let through (`isMfaAllowedPath`), or the code
 * page would redirect to itself.
 */
import { redirect } from 'next/navigation';

import { auth } from '@/auth';
import { isMfaAllowedPath } from '@/lib/auth/guard';
import { servedPathname } from '@/lib/auth/session-holds';

export async function redirectIfSecondFactorOwed(tenant: { id: string; slug: string }): Promise<void> {
    const session = await auth();
    const user = session?.user;
    if (!user) return; // the page's own unauthenticated branch answers

    const owed =
        user.mfaPendingTenantIds?.includes(tenant.id) === true ||
        // Over a truncated membership list the per-farm list may not name
        // this farm; hold on the session-wide flag, as the API does.
        (user.membershipsTruncated === true && user.mfaPending === true);
    if (!owed) return;

    const path = await servedPathname();
    if (path !== null && isMfaAllowedPath(path)) return;

    const code = `/t/${encodeURIComponent(tenant.slug)}/auth/mfa`;
    redirect(path ? `${code}?next=${encodeURIComponent(path)}` : code);
}
