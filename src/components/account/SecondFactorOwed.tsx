'use client';

/**
 * A farm's second factor is owed, so an account route answered
 * `403 MFA_REQUIRED` — and where to go to clear it.
 *
 * The account routes are person-scoped, and the Edge holds a person path while
 * ANY farm owes its code (`src/middleware.ts` §4). So the export, the farms
 * check, the deletion request and its cancel all refuse until the person enters
 * the code on that farm's page, and the refusal names the farm in
 * `params.tenantSlug`. Reading it as a plain failure («Опитайте отново») left a
 * person retrying a request that could not succeed — on the hold pages, while
 * trying to stop a deletion.
 *
 * The code page (`/t/{slug}/auth/mfa`) is on every hold's allowlist through
 * `isMfaAllowedPath`, at the Edge and in `assertNoSessionHold`, so a session
 * held for terms, the age declaration or an access key can reach it; its
 * `next` brings the person back to the page they were on.
 */
import { useTranslations } from 'next-intl';

/**
 * The owing farm's slug when `res` is an `MFA_REQUIRED` refusal; `null` when
 * it is one that names no farm; `undefined` when it is something else. Reads
 * the body only of a 403.
 */
export async function secondFactorOwedBy(res: Response): Promise<string | null | undefined> {
    if (res.status !== 403) return undefined;
    try {
        const body = (await res.json()) as { error?: { code?: unknown; params?: { tenantSlug?: unknown } } };
        if (body?.error?.code !== 'MFA_REQUIRED') return undefined;
        const slug = body.error.params?.tenantSlug;
        return typeof slug === 'string' && slug ? slug : null;
    } catch {
        return undefined;
    }
}

/**
 * Where the person is now, to come back to after the code — at `anchor` (the
 * section that asked) unless the URL already carries a fragment.
 */
export function currentPagePath(anchor = ''): string {
    if (typeof window === 'undefined') return `/account/security${anchor}`;
    const { pathname, search, hash } = window.location;
    return `${pathname}${search}${hash || anchor}`;
}

/**
 * The farm's code page, coming back to `next`. `next` goes through
 * `sanitizeRedirectPath` on that page, and a same-site path with a query or a
 * fragment survives it.
 */
export function codePageHref(tenantSlug: string, next: string = currentPagePath()): string {
    return `/t/${encodeURIComponent(tenantSlug)}/auth/mfa?next=${encodeURIComponent(next)}`;
}

/** The refusal as the person reads it, with the way to the code page when the farm is known. */
/** `farm` is the owing farm's slug, or null when the refusal named none. */
export function SecondFactorOwedNotice({ farm, anchor }: { farm: string | null; anchor: string }) {
    const t = useTranslations('account.security.secondFactorOwed');
    return (
        <p role="status" className="text-xs text-content-error">
            {t('body')}{' '}
            {farm ? (
                <a href={codePageHref(farm, currentPagePath(anchor))} className="underline underline-offset-2">
                    {t('link')}
                </a>
            ) : null}
        </p>
    );
}
