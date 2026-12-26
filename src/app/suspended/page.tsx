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
 * ## Three things it deliberately does not do
 *
 * - **It does not name a reason, and it does not say one was emailed.** Why an
 *   account was suspended is a moderation decision, and Art 17 delivers it as a
 *   statement of reasons — so repeating a summary here would be a second,
 *   un-versioned channel for the same obligation.
 *
 *   This page shipped for a few minutes with a third line reading «Изпратихме
 *   причината на имейла Ви… отговорете на него» — *we sent the reason to your
 *   email; reply to it if this is a mistake*. **Both halves were false**, and
 *   agrent-ios caught it before it merged:
 *
 *   - **A suspension queues no statement.** `queueStatement` has exactly one
 *     caller, `POST /api/admin/moderation/statements`. `actOnNotice` suspends
 *     inside its own transaction and does not call it, and
 *     `POST /api/admin/moderation/suspensions` does not either — so in the
 *     ordinary case nothing was sent. The sentence was past tense and
 *     unconditional, so it was wrong in every one of those cases.
 *   - **Replies go to a no-reply mailbox.** `statement-dispatch` calls
 *     `sendEmail({ to, subject, text })` with no `replyTo`, and the sender
 *     defaults to `noreply@agrent.bg`.
 *
 *   A page that promises an email the code does not send is #1655's shape — a
 *   notice promising a freeze the code did not implement — and this one was
 *   mine. Tracked separately; until the statement and its redress route are
 *   real, this page says less rather than more.
 * - **It does not offer an appeal button.** There is no appeal surface yet. A
 *   control that does nothing is worse than its absence on the one page a
 *   person reads when they have just lost access.
 * - **It does not redirect anywhere on its own.** A suspended session is still
 *   a valid session, so sending them to `/login` would sign them straight back
 *   in and bounce them here again. Sign-out is offered, not forced.
 *
 * It is NOT gated on being suspended. Anyone may open it, which keeps it a
 * plain informational page rather than something whose reachability depends on
 * the condition it describes — and an unsuspended person who lands here by a
 * stale link reads a sentence that is simply not about them.
 */
import { getTranslations } from 'next-intl/server';

import { auth } from '@/auth';
import { SignOutButton } from '@/components/auth/SignOutButton';
import { buttonVariants } from '@/components/ui/button-variants';
import { Card } from '@/components/ui/card';
import { Heading } from '@/components/ui/typography';
import { getAccountDeletionState } from '@/app-layer/usecases/account-erasure';
import { listFarmsOwingCodeToCancel } from '@/app-layer/usecases/erasure-cancel-codes';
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

    return (
        <main className="min-h-screen bg-bg-page flex items-center justify-center p-4">
            <Card elevation="floating" className="max-w-md w-full text-center">
                <div className="text-4xl mb-4">&#x26D4;</div>
                <Heading level={1} className="mb-2">
                    {t('title')}
                </Heading>
                <p className="text-content-muted mb-6">{t('body')}</p>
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
