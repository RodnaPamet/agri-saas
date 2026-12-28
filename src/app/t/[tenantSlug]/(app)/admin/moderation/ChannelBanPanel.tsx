'use client';

/**
 * The author's place in the channel, on a notice about a channel post (#3785).
 *
 * Shows a ban in force and lifts it, or adds one to a notice already acted on:
 * a notice is decided once, so «remove the post AND ban its author» is a
 * decision followed by this. On an undecided notice the ban is one of the
 * outcomes of the decision form, so nothing is offered here.
 *
 * Both acts need a written reason. It is the text of the statement the author
 * receives, and it is also why neither has an undo window: a recorded decision
 * is not something to discard five seconds later.
 */
import { useLocale, useTranslations } from 'next-intl';
import * as React from 'react';

import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { InlineNotice } from '@/components/ui/inline-notice';
import { Textarea } from '@/components/ui/textarea';
import { apiDelete, apiPost } from '@/lib/api-client';

import { refusalReason } from './refusal-reason';

export interface ChannelBanWire {
    channelNameBg: string;
    channelNameEn: string;
    banned: boolean;
    banActionId: string | null;
}

export function ChannelBanPanel({
    apiUrl,
    noticeId,
    noticeStatus,
    ban,
    onChanged,
}: {
    /** `useTenantApiUrl()`'s builder: a FUNCTION, never interpolated as a string. */
    apiUrl: (path: string) => string;
    noticeId: string;
    noticeStatus: string;
    ban: ChannelBanWire;
    onChanged: () => unknown;
}) {
    const t = useTranslations('moderationQueue');
    const locale = useLocale();
    const [open, setOpen] = React.useState(false);
    const [rationale, setRationale] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);

    const channel = locale === 'bg' ? ban.channelNameBg : ban.channelNameEn;
    const canAct = ban.banned ? ban.banActionId !== null : noticeStatus === 'ACTIONED';
    if (!ban.banned && !canAct) return null;

    async function submit() {
        setBusy(true);
        setError(null);
        const path = apiUrl('/admin/moderation/channel-bans');
        try {
            if (ban.banned) {
                await apiDelete(path, {
                    body: JSON.stringify({ actionId: ban.banActionId, rationale: rationale.trim() }),
                    headers: { 'content-type': 'application/json' },
                });
            } else {
                await apiPost(path, { reportId: noticeId, rationale: rationale.trim() });
            }
            // The refreshed notice says what happened: the ban is there, or gone.
            setOpen(false);
            setRationale('');
            await onChanged();
        } catch (err) {
            setError(refusalReason(err) ?? t('channelBan.failed'));
        } finally {
            setBusy(false);
        }
    }

    return (
        <div className="space-y-tight">
            {ban.banned ? (
                <InlineNotice variant="warning">{t('channelBan.inForce', { channel })}</InlineNotice>
            ) : null}
            {!canAct ? null : open ? (
                <div className="space-y-default">
                    <FormField
                        label={t('rationaleLabel')}
                        hint={t(ban.banned ? 'channelBan.liftHint' : 'channelBan.banHint')}
                        required
                    >
                        <Textarea
                            value={rationale}
                            onChange={(e) => setRationale(e.target.value)}
                            rows={3}
                        />
                    </FormField>
                    {error ? <InlineNotice variant="error">{error}</InlineNotice> : null}
                    <div className="flex gap-tight">
                        <Button
                            variant={ban.banned ? 'primary' : 'destructive'}
                            disabled={busy || rationale.trim().length === 0}
                            onClick={submit}
                        >
                            {t(ban.banned ? 'channelBan.submitLift' : 'channelBan.submitBan')}
                        </Button>
                        <Button
                            variant="ghost"
                            onClick={() => {
                                setOpen(false);
                                setRationale('');
                                setError(null);
                            }}
                        >
                            {t('cancel')}
                        </Button>
                    </div>
                </div>
            ) : (
                <Button variant="secondary" onClick={() => setOpen(true)}>
                    {ban.banned ? t('channelBan.lift') : t('channelBan.ban', { channel })}
                </Button>
            )}
        </div>
    );
}
