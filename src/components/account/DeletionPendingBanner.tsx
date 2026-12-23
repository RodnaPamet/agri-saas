import Link from 'next/link';

import { InlineNotice } from '@/components/ui/inline-notice';

/**
 * A small line in the farm and account layouts while the person's deletion is
 * pending (coordinator review of #3792). Signing back in during the 30 days is
 * how somebody changes their mind, and the screen that cancels is on
 * «Сигурност» — so every signed-in page says where it is, rather than leaving
 * them to remember.
 *
 * Takes its copy as strings, resolved by the server layout, so it pulls no
 * translation runtime of its own.
 */
export function DeletionPendingBanner({ message, linkLabel }: { message: string; linkLabel: string }) {
    return (
        <InlineNotice variant="warning" icon={null} className="mb-4">
            <span>{message} </span>
            <Link href="/account/security#delete-account" className="underline underline-offset-2">
                {linkLabel}
            </Link>
        </InlineNotice>
    );
}
