'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';

import { COMPOSER_MAX_LENGTH } from '@/components/chat/message-composer';
import { usePhotoAttach } from '@/components/chat/use-photo-attach';
import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { FormField } from '@/components/ui/form-field';
import { useUnsavedChanges } from '@/components/ui/hooks';
import { Textarea } from '@/components/ui/textarea';
import { useTenantHref } from '@/lib/tenant-context-provider';

import { useChannelSend } from '../channels/channel-posting';

export interface ShareChannel {
    readonly id: string;
    readonly nameBg: string;
    readonly nameEn: string;
    readonly joined: boolean;
    readonly banned: boolean;
}

/**
 * A share as a CHANNEL POST (#3685).
 *
 * A channel is read by everybody in the product, so this is never one tap: the
 * person picks the channel, sees and edits what will be posted, and confirms a
 * question that names the channel. The post itself goes through the feed's own
 * `useChannelSend`, so a photo takes the scanned media route and a refusal says
 * what it says there. On a refusal the words and the photo stay on the screen.
 */
export function ChannelDestination({
    channels,
    tenantSlug,
    file,
    text,
    disabled,
    open,
    setOpen,
    onPosted,
}: {
    /** The channels this person may write in; empty only if they were lost while the form was open. */
    channels: readonly ShareChannel[];
    /** The farm the post is made as: the one the share landed in. */
    tenantSlug: string;
    file: File | null;
    text: string;
    disabled: boolean;
    open: boolean;
    setOpen: (next: boolean) => void;
    onPosted: () => void;
}) {
    const t = useTranslations('pwa.share');
    const locale = useLocale();
    const router = useRouter();
    const href = useTenantHref();
    const fieldId = useId();
    const [channelId, setChannelId] = useState<string | null>(null);
    const [body, setBody] = useState(text);
    const [confirming, setConfirming] = useState(false);
    const [posted, setPosted] = useState(false);

    const options = channels.map((c) => ({ value: c.id, label: locale === 'bg' ? c.nameBg : c.nameEn }));
    const chosen = options.find((o) => o.value === channelId) ?? null;
    const channelPath = `/api/social/channels/${encodeURIComponent(channelId ?? '')}`;

    // Somebody who went elsewhere meanwhile is not pulled back to the channel.
    const here = useRef(false);
    useEffect(() => {
        here.current = true;
        return () => {
            here.current = false;
        };
    }, []);

    // The question stays on screen, and pressable, while it closes. The words
    // stay too, so a second press after the answer would be a second post.
    const sent = useRef(false);
    const sending = useChannelSend(`${channelPath}/posts`, () => {
        sent.current = true;
        setPosted(true);
        onPosted();
        if (here.current) router.push(href(`/channels/${channelId}`));
    });
    const photo = usePhotoAttach({ sending: sending.pending || posted });
    useUnsavedChanges(open && !posted);

    const words = body.trim();
    const tooLong = words.length > COMPOSER_MAX_LENGTH;
    const ready =
        chosen !== null
        && (words !== '' || photo.file !== null)
        && !tooLong
        && !photo.preparing
        && !photo.refused; // the photo is left out by the person, never by us

    if (!open) {
        return (
            <section className="space-y-tight">
                <p className="text-sm text-content-muted">{t('channelIntro')}</p>
                <Button
                    variant="secondary"
                    onClick={() => {
                        setOpen(true);
                        if (file) void photo.take(file);
                    }}
                    disabled={disabled}
                    id="share-channel"
                >
                    {t('toChannel')}
                </Button>
            </section>
        );
    }

    return (
        <section className="space-y-default" id="share-channel-form">
            <FormField label={t('channelLabel')} required>
                <Combobox
                    id={`${fieldId}-channel`}
                    options={options}
                    selected={chosen}
                    setSelected={(o) => setChannelId(o?.value ?? null)}
                    placeholder={t('channelPlaceholder')}
                    searchPlaceholder={t('channelSearch')}
                    disabled={sending.pending || posted}
                    matchTriggerWidth
                />
            </FormField>
            <FormField
                label={t('channelText')}
                error={tooLong ? t('channelTextTooLong', { max: COMPOSER_MAX_LENGTH }) : undefined}
            >
                <Textarea
                    id={`${fieldId}-text`}
                    rows={5}
                    value={body}
                    onChange={(e) => setBody(e.target.value)}
                    disabled={sending.pending || posted}
                />
            </FormField>
            {photo.preview}
            {photo.refused && (
                <Button variant="secondary" onClick={photo.clear} id="share-channel-without-photo">
                    {t('channelWithoutPhoto')}
                </Button>
            )}
            {sending.error && (
                <p role="alert" className="text-sm text-content-error">
                    {sending.error}
                </p>
            )}
            <div className="flex flex-wrap gap-tight">
                <Button
                    variant="primary"
                    onClick={() => setConfirming(true)}
                    loading={sending.pending}
                    disabled={!ready || sending.pending || posted}
                    id="share-channel-post"
                >
                    {t('channelPost')}
                </Button>
                <Button
                    variant="ghost"
                    onClick={() => {
                        photo.clear();
                        setOpen(false);
                    }}
                    disabled={sending.pending || posted}
                    id="share-channel-back"
                >
                    {t('channelBack')}
                </Button>
            </div>
            <ConfirmDialog
                // The channel can be lost while the question is open (left or closed elsewhere).
                showModal={confirming && chosen !== null}
                setShowModal={setConfirming}
                tone="warning"
                title={t('channelConfirmTitle', { channel: chosen?.label ?? '' })}
                description={t('channelConfirmBody')}
                confirmLabel={t('channelPost')}
                onConfirm={() => {
                    if (sent.current) return;
                    void sending.send(
                        { body: words, tenantSlug },
                        photo.file ? { path: `${channelPath}/media`, file: photo.file, voiceMs: null, fail: photo.fail } : undefined,
                    );
                }}
            />
        </section>
    );
}
