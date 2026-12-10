import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import { auth } from '@/auth';
import { Heading } from '@/components/ui/typography';

import { ChangePasswordForm } from './ChangePasswordForm';
import { DeviceList } from './DeviceList';
import { PasskeyList } from './PasskeyList';

export default async function AccountSecurityPage() {
    const session = await auth();
    if (!session?.user) redirect('/login?next=/account/security');

    const t = await getTranslations('account.security');

    return (
        <div className="w-full max-w-xl">
            {/* P2.7: wrapper, background effects and the standalone shield
                lockup moved out when this page gained a shell. The shell owns
                the area <h1>; this steps down to level 2. */}
            <div className="mb-6">
                <Heading level={2}>{t('title')}</Heading>
            </div>

            <div className="space-y-section">
                <ChangePasswordForm />
                {/* «Моите устройства» (#3271). Mounted here rather than left to
                    the native client: the only remedy a person had was «sign
                    out everywhere», and a capability nothing mounts is
                    unreachable. */}
                {/* «Passkey» (#3478): add one here, then sign in with it on
                    the web or the phone. */}
                <PasskeyList />
                <DeviceList />
            </div>
        </div>
    );
}
