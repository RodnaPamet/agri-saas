/**
 * /suspended — what a suspended account sees instead of a page (#1657).
 *
 * Owner ruling: a suspended person is told so. The alternative on the table was
 * reusing the tenant layout's `notFound()`, which would have said the farm does
 * not exist — a sentence a farmer cannot act on and cannot tell apart from a
 * mistyped URL.
 *
 * Reached by `redirectIfSuspended`, called from `getTenantServerContext` (every
 * tenant page), the `/tenants` picker and the account layout.
 *
 * ## What it says about the reason, and about objecting (#3863)
 *
 * Every suspension queues a statement of reasons (`suspendAccount` and
 * `actOnNotice`), and the statement is what carries the reason. This page says
 * where the reason went and does not repeat it: a second copy here would be an
 * un-versioned channel for the same Art 17 duty.
 *
 * It also says how to object, because the email can be lost, land in spam or go
 * to an old address, and this is the only other thing the person sees. The
 * route comes from `resolveObjectionRoute`, which never invites a reply that
 * nobody would read. An earlier version of this page did exactly that, before
 * statements were queued or had a reply address.
 *
 * ## Two things it deliberately does not do
 *
 * - **It does not offer an appeal button.** Objecting is writing to a person;
 *   there is no form behind a button to press.
 * - **It does not redirect anywhere on its own.** A suspended session is still
 *   a valid session, so sending them to `/login` would sign them straight back
 *   in and bounce them here again. Sign-out is offered, not forced.
 *
 * It is NOT gated on being suspended. Anyone may open it, which keeps it a
 * plain informational page rather than something whose reachability depends on
 * the condition it describes — and an unsuspended person who lands here by a
 * stale link reads a sentence that is simply not about them.
 */
import Link from 'next/link';
import { getTranslations } from 'next-intl/server';

import { auth } from '@/auth';
import { SignOutButton } from '@/components/auth/SignOutButton';
import { buttonVariants } from '@/components/ui/button-variants';
import { Card } from '@/components/ui/card';
import { Heading } from '@/components/ui/typography';
import { getAccountDeletionState } from '@/app-layer/usecases/account-erasure';
import { listFarmsOwingCodeToCancel } from '@/app-layer/usecases/erasure-cancel-codes';
import { resolveObjectionRoute } from '@/app-layer/usecases/statement-body';
import { env } from '@/env';

import { CancelErasure } from './CancelErasure';

export default async function SuspendedPage() {
    const session = await auth();
    const t = await getTranslations('suspended');
    // A self-requested erasure may be stopped while suspended; a moderation
    // closure may not. `cancellable` is the server's own rule.
    const deletion = session?.user ? await getAccountDeletionState(session.user.id) : null;
    // Only when the cancel is on offer: a farm's code is asked for here, and
    // only here, because the farm's own code page is behind the suspension.
    const owing = deletion?.cancellable && session?.user
        ? await listFarmsOwingCodeToCancel({ userId: session.user.id, userSessionId: session.user.userSessionId })
        : [];
    const objection = resolveObjectionRoute();

    return (
        <main className="min-h-screen bg-bg-page flex items-center justify-center p-4">
            <Card elevation="floating" className="max-w-md w-full text-center">
                <div className="text-4xl mb-4">&#x26D4;</div>
                <Heading level={1} className="mb-2">
                    {t('title')}
                </Heading>
                <p className="text-content-muted mb-6">{t('body')}</p>
                <div className="text-content-muted mb-6 space-y-tight text-sm" id="suspended-objection">
                    <p>{t('reasonByEmail')}</p>
                    {objection.via === 'write' ? (
                        <>
                            <p>
                                {t.rich('objectWrite', {
                                    address: objection.address,
                                    mail: (chunks) => (
                                        <a
                                            href={`mailto:${objection.address}`}
                                            className="break-all underline underline-offset-2 hover:text-content-emphasis"
                                        >
                                            {chunks}
                                        </a>
                                    ),
                                })}
                            </p>
                            <p>
                                <Link
                                    href="/dsa-contact"
                                    className="underline underline-offset-2 hover:text-content-emphasis"
                                >
                                    {t('contactPage')}
                                </Link>
                            </p>
                        </>
                    ) : (
                        <p>{objection.via === 'reply' ? t('objectReply') : t('objectNone')}</p>
                    )}
                </div>
                {deletion?.cancellable ? (
                    <CancelErasure
                        erasesAt={deletion.erasesAt}
                        owing={owing.map((f) => ({ slug: f.slug, name: f.name, tenantId: f.tenantId, canPresent: f.canPresent }))}
                        contactEmail={env.PRIVACY_CONTACT_EMAIL ?? null}
                    />
                ) : null}
                {session?.user ? (
                    <SignOutButton className={buttonVariants({ variant: 'secondary' })}>
                        {t('signOut')}
                    </SignOutButton>
                ) : null}
            </Card>
        </main>
    );
}
