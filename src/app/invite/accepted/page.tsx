/**
 * /invite/accepted — the step between accepting an invitation and opening what
 * it joined. See `@/lib/invites/accepted` for why there is one.
 *
 * It redeems nothing and reads no session, so opening it twice, or by hand, is
 * harmless: the destination checks access itself.
 */
import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import { acceptedInviteDestination } from '@/lib/invites/accepted';
import { Heading } from '@/components/ui/typography';

import { OpenAccepted } from './OpenAccepted';

interface AcceptedPageProps {
    searchParams: Promise<{ farm?: string | string[]; org?: string | string[] }>;
}

export default async function InviteAcceptedPage({ searchParams }: AcceptedPageProps) {
    const destination = acceptedInviteDestination(await searchParams);
    // The picker reads the database, so it lists a farm the cookie does not.
    if (!destination) redirect('/tenants');

    const t = await getTranslations('invite');
    return (
        <main className="min-h-screen bg-bg-default flex items-center justify-center p-4">
            <div className="max-w-md w-full bg-bg-default rounded-lg border border-border-subtle p-8 text-center">
                <Heading level={1} className="mb-2">
                    {t('acceptedTitle')}
                </Heading>
                <OpenAccepted
                    destination={destination}
                    labels={{
                        opening: t('acceptedOpening'),
                        failed: t('acceptedFailed'),
                        retry: t('acceptedRetry'),
                    }}
                />
            </div>
        </main>
    );
}
