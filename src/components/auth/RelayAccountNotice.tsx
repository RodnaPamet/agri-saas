/**
 * «Вече имате профил в Agrent?» (#3741), for a person whose account was just
 * created by an Apple sign-in with «Hide My Email».
 *
 * That address matches no account, so somebody who already has one is now in a
 * second, empty one. Said on the pages a new account is held at, before it
 * spends a key or accepts anything. A person in a farm is never shown it.
 */
import { getTranslations } from 'next-intl/server';

import { InlineNotice } from '@/components/ui/inline-notice';
import { prisma } from '@/lib/prisma';

export async function RelayAccountNotice({ userId }: { userId: string }) {
    const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { isPrivateRelay: true, _count: { select: { tenantMemberships: true } } },
    });
    if (!user?.isPrivateRelay || user._count.tenantMemberships > 0) return null;

    const t = await getTranslations('relayAccount');
    return (
        <InlineNotice variant="info" title={t('title')} id="relay-account-notice">
            {t('body')}
        </InlineNotice>
    );
}
