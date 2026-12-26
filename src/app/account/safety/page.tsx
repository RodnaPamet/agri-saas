import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import { isOperatorOnly } from '@/app-layer/context';
import { auth } from '@/auth';
import { Heading } from '@/components/ui/typography';
import { isFeatureEnabled } from '@/lib/feature-flags';

import { BlockedPeople } from './BlockedPeople';
import { MyReports } from './MyReports';

/** What a person reported (#3848) and whom they blocked (#3849). */
export default async function AccountSafetyPage() {
    const session = await auth();
    if (!session?.user) redirect('/login?next=/account/safety');
    // `/api/social/**` refuses a machine operator, so every list here would
    // answer an error. The nav does not offer them the section either.
    if (await isOperatorOnly(session.user.id)) redirect('/account/profile');

    const t = await getTranslations('account.safety');
    // The routes answer 404 while it is off, so the list is not offered.
    const blocksEnabled = await isFeatureEnabled('social.person-blocks', session.user.id);

    return (
        <div className="w-full max-w-xl">
            <div className="mb-6">
                <Heading level={2}>{t('title')}</Heading>
            </div>
            <div className="space-y-section">
                <MyReports />
                {blocksEnabled ? <BlockedPeople /> : null}
            </div>
        </div>
    );
}
