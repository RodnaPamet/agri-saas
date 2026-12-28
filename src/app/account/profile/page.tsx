import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import { listOwnNotificationPreferences } from '@/app-layer/usecases/notification-preference';
import { auth } from '@/auth';
import { env } from '@/env';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { prisma } from '@/lib/prisma';
import { Heading } from '@/components/ui/typography';

import { AvatarUploadField } from './AvatarUploadField';
import { NameEditField } from './NameEditField';
import { FeedbackPrefsCard } from './FeedbackPrefsCard';
import { AssistantMemoryCard } from './AssistantMemoryCard';
import { AssistantConversationsCard } from './AssistantConversationsCard';
import { ChannelDigestCard } from './ChannelDigestCard';
import { NotificationPreferencesCard } from './NotificationPreferencesCard';
import { PushAlertsCard } from './PushAlertsCard';
import { ReadReceiptsCard } from './ReadReceiptsCard';
import { AiConsentCard } from './AiConsentCard';
import { VoiceConsentCard } from './VoiceConsentCard';
import { AI_CONSENT_SELECT, aiConsentState } from '@/lib/legal/ai-consent';
import { readVoiceConsent, voiceConsentState } from '@/lib/legal/voice-consent';

/**
 * Account → Profile. Avatar roadmap P3 — the first home for the
 * avatar-image upload flow. A focused, standalone page in the same
 * shape as `/account/security`.
 */
export default async function AccountProfilePage() {
    const session = await auth();
    if (!session?.user) redirect('/login?next=/account/profile');

    const t = await getTranslations('account.profile');
    /*
     * Resolved on the SERVER and passed down — P5.3's rule. There is no
     * client-side flags hook in this codebase, and adding one would be a
     * second source of truth for a kill switch. Per PERSON, because the flag
     * resolves cohorts per user.
     */
    const memoryEnabled = await isFeatureEnabled('assistant.memory', session.user.id);
    /*
     * #2941 — the digest card is gated on `social.channels`, NOT on a flag of
     * its own. The digest is about channel activity, so a switch offered while
     * channels are off would promise a recap of a surface the person cannot
     * reach; and a separate flag could leave the control dark while the
     * feature needing it was live, which is P9.3's entry-point argument for
     * gating `PUT /api/social/profile` the same way.
     */
    const channelsEnabled = await isFeatureEnabled('social.channels', session.user.id);
    const digestOptIn = channelsEnabled
        ? ((await prisma.user.findUnique({
              where: { id: session.user.id },
              select: { channelDigestOptIn: true },
          }))?.channelDigestOptIn ?? false)
        : false;

    // Shown only to somebody who has direct messages; the route agrees.
    const readReceipts = (await isFeatureEnabled('social.direct-messages', session.user.id))
        ? await prisma.user.findUnique({
              where: { id: session.user.id },
              select: { readReceiptsEnabled: true },
          })
        : null;

    // One row per farm, so it doubles as the list the push card needs.
    const preferences = await listOwnNotificationPreferences(session.user.id);

    /*
     * The AI consent control (owner ruling 2026-12-21). Always rendered: the
     * consent gates every AI feature for this person, so the way to withdraw
     * it must exist whichever flags are on. A consent given under an older
     * text version reads as "not given", matching the server gate.
     */
    const aiConsentRow = await prisma.user.findUnique({
        where: { id: session.user.id },
        select: AI_CONSENT_SELECT,
    });
    const aiState = aiConsentState(aiConsentRow);
    // Shown while the voice exists for this person, and always to one who agreed.
    const voiceState = voiceConsentState(await readVoiceConsent(session.user.id));
    const voiceShown = voiceState.consentedAt !== null || (await isFeatureEnabled('assistant.voice', session.user.id));

    return (
        <div className="w-full max-w-md">
            {/* P2.7: the full-screen centred wrapper and its background
                effects moved out when this page gained a shell. The shell
                owns the <h1> for the area, so the section heading steps down
                to level 2 rather than competing with it. */}
            <div className="mb-6">
                <Heading level={2}>{t('pageTitle')}</Heading>
            </div>

                <AvatarUploadField
                    name={session.user.name ?? null}
                    email={session.user.email ?? null}
                    initialImage={session.user.image ?? null}
                />

                <NameEditField initialName={session.user.name ?? null} />

                <FeedbackPrefsCard />

                <AssistantMemoryCard enabled={memoryEnabled} />

                {/* The EXCHANGES half, below the conclusions drawn from them —
                    one screen, two controls, because deleting a conversation
                    and forgetting a point are different acts. */}
                <AssistantConversationsCard enabled={memoryEnabled} />

                <PushAlertsCard
                    farms={preferences.map((f) => ({ id: f.farmId, name: f.farmName }))}
                    vapidPublicKey={env.VAPID_PUBLIC_KEY ?? null}
                />
                <NotificationPreferencesCard initial={preferences} />

                {/* Renders NOTHING when channels are off, rather than a
                    disabled switch — P5.3's rule: a disabled control
                    advertises a feature that does not exist. */}
                {channelsEnabled && <ChannelDigestCard initialOptIn={digestOptIn} />}

                {readReceipts && <ReadReceiptsCard initialEnabled={readReceipts.readReceiptsEnabled} />}

                <AiConsentCard
                    initialConsentedAt={aiState.consentedAt}
                    initialExtraConsentedAt={aiState.extraData.consentedAt}
                    provider={aiState.provider}
                    currentVersion={aiState.currentVersion}
                />
                {voiceShown && (
                    <VoiceConsentCard initialConsentedAt={voiceState.consentedAt} currentVersion={voiceState.currentVersion} />
                )}

                {/* The way to the deletion screen, so a person looking for it
                    where their name and photo live can find it (owner decision
                    2026-12-22). It lives on «Сигурност» beside the devices it
                    signs out. */}
                <Link
                    href="/account/security#delete-account"
                    className="block text-xs text-content-muted underline underline-offset-2 hover:text-content-emphasis"
                >
                    {t('deleteAccountLink')}
                </Link>

        </div>
    );
}
