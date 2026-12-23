import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import { isOperatorOnly } from '@/app-layer/context';
import { auth } from '@/auth';
import { Heading } from '@/components/ui/typography';

import { MyReports } from './MyReports';

/** What a person reported (#3848). */
export default async function AccountSafetyPage() {
    const session = await auth();
    if (!session?.user) redirect('/login?next=/account/safety');
    // `/api/social/**` refuses a machine operator, so every list here would
    // answer an error. The nav does not offer them the section either.
    if (await isOperatorOnly(session.user.id)) redirect('/account/profile');

    const t = await getTranslations('account.safety');

    return (
        <div className="w-full max-w-xl">
            <div className="mb-6">
                <Heading level={2}>{t('title')}</Heading>
            </div>
            <div className="space-y-section">
                <MyReports />
            </div>
        </div>
    );
}
