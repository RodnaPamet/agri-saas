import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import { auth } from '@/auth';
import { DELETION_GRACE_DAYS, getAccountDeletionState } from '@/app-layer/usecases/account-erasure';
import { appleLinkState } from '@/app-layer/usecases/apple-link';
import { passwordAccountsClosed } from '@/lib/auth/password-accounts';
import { accountHasPassword } from '@/lib/auth/password-management';
import { Heading } from '@/components/ui/typography';

import { ChangePasswordForm } from './ChangePasswordForm';
import { DataExportSection } from './DataExportSection';
import { DeleteAccountSection } from './DeleteAccountSection';
import { DeviceList } from './DeviceList';
import { PasskeyList } from './PasskeyList';
import { SignInMethodList } from './SignInMethodList';

export default async function AccountSecurityPage() {
    const session = await auth();
    if (!session?.user) redirect('/login?next=/account/security');

    const t = await getTranslations('account.security');
    // Read here rather than fetched by the section, so a person who signs back
    // in during the 30 days sees the pending state and its cancel on first
    // paint rather than the start button for a moment.
    const [deletion, apple] = await Promise.all([
        getAccountDeletionState(session.user.id),
        appleLinkState(session.user.id),
    ]);

    // Where passwords are closed (OD71), only somebody who has one may change it.
    const offersPassword = !passwordAccountsClosed() || (await accountHasPassword(session.user.id));

    return (
        <div className="w-full max-w-xl">
            {/* P2.7: wrapper, background effects and the standalone shield
                lockup moved out when this page gained a shell. The shell owns
                the area <h1>; this steps down to level 2. */}
            <div className="mb-6">
                <Heading level={2}>{t('title')}</Heading>
            </div>

            <div className="space-y-section">
                {offersPassword && <ChangePasswordForm />}
                {/* Google and Apple on this account (#3741): the way out of a
                    second, empty account. First of the ways in, because it is
                    what a person is sent here for. */}
                <SignInMethodList graceDays={DELETION_GRACE_DAYS} />
                {/* «Моите устройства» (#3271). Mounted here rather than left to
                    the native client: the only remedy a person had was «sign
                    out everywhere», and a capability nothing mounts is
                    unreachable. */}
                {/* «Passkey» (#3478): add one here, then sign in with it on
                    the web or the phone. */}
                <PasskeyList />
                <DeviceList />
                {/* «Изтеглете данните си»: the privacy notice promised a
                    download "from your account settings" and nothing on the
                    web called the export. Above deletion, so it is offered
                    first. */}
                <DataExportSection />
                {/* «Изтриване на профила» (owner decision 2026-12-22). The
                    privacy notice said this was possible "from the settings"
                    while the web had no such screen. */}
                <DeleteAccountSection
                    graceDays={DELETION_GRACE_DAYS}
                    initialDeletion={deletion}
                    appleConfirm={apple.canEndOnWeb}
                />
            </div>
        </div>
    );
}
