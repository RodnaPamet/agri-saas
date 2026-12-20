'use client';

/**
 * «Покани механизатор» — the SECOND kind of invitation on this page (owner
 * ruling 2026-12-20, P10.5 §1a), and the opposite of the first.
 *
 * | | farm-owner invitation (above) | mechanisator invitation (here) |
 * |---|---|---|
 * | grants | nothing | a МЕХАНИЗАТОР membership of THIS farm |
 * | link | one per person, safe to post in a group | one per invitee, single-use, 7 days |
 * | bound to | nobody | the e-mail typed here |
 * | access key | still needed | not needed — the invite IS the grant |
 *
 * It is the EXISTING staff invitation, not a parallel system: `POST
 * /admin/members` with role `MECHANISATOR` mints a `TenantInvite`, which
 * `redeemInvite` burns on first use, refuses for any other e-mail
 * (`INVITE_EMAIL_MISMATCH`) and, for this role only, stamps
 * `accessGrantedAt` (#3463). So the access-key bypass applies to exactly a
 * person redeeming a valid mechanisator invite, and the membership goes
 * through the one allowlisted path `no-auto-join` already knows.
 *
 * Shown only to `admin.members` holders — the route's own permission — and
 * shared with no QR: a QR is for printing and pinning up, which is the
 * opposite of a personal link.
 */
import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';

import { ShareKitPanel } from '@/components/share/ShareKitPanel';
import { buttonVariants } from '@/components/ui/button-variants';
import { Card } from '@/components/ui/card';
import { FormField } from '@/components/ui/form-field';
import { Heading } from '@/components/ui/typography';
import { InlineNotice } from '@/components/ui/inline-notice';
import { Input } from '@/components/ui/input';
import { apiPost } from '@/lib/api-client';
import { shareKitForMessage } from '@/lib/public-profile/share-links';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface CreatedInvite {
    url?: string;
    emailSent?: boolean;
}

export function MechanisatorInvitePanel() {
    const t = useTranslations('referrals.mechanisator');
    const tShare = useTranslations('shareKit');
    const apiUrl = useTenantApiUrl();
    const [email, setEmail] = useState('');
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState(false);
    const [created, setCreated] = useState<{ email: string; url: string; emailSent: boolean } | null>(null);

    const valid = EMAIL_RE.test(email.trim());

    const create = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!valid || busy) return;
        setBusy(true);
        setFailed(false);
        const target = email.trim().toLowerCase();
        try {
            const res = await apiPost<CreatedInvite>(apiUrl('/admin/members'), {
                email: target,
                role: 'MECHANISATOR',
            });
            if (!res.url) throw new Error('no url');
            setCreated({ email: target, url: `${window.location.origin}${res.url}`, emailSent: res.emailSent === true });
            setEmail('');
        } catch {
            setFailed(true);
        } finally {
            setBusy(false);
        }
    };

    const kit = useMemo(() => {
        if (!created) return null;
        const base = shareKitForMessage(t('message', { email: created.email }), created.url);
        // Personal link: nothing to print or pin up.
        return { ...base, qrValue: null };
    }, [created, t]);

    return (
        <Card className="space-y-default p-6" id="invite-mechanisator">
            <Heading level={2}>{t('title')}</Heading>
            <p className="text-content-muted">{t('lead')}</p>
            <InlineNotice variant="info">{t('personal')}</InlineNotice>

            <form onSubmit={create} className="space-y-default">
                <FormField label={t('emailLabel')} description={t('emailHint')} required>
                    <Input
                        id="invite-mechanisator-email"
                        type="email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        autoComplete="off"
                    />
                </FormField>
                <button
                    type="submit"
                    id="invite-mechanisator-create"
                    disabled={!valid || busy}
                    className={`${buttonVariants({ variant: 'secondary' })} min-h-[44px]`}
                >
                    {t('create')}
                </button>
            </form>

            {failed && <InlineNotice variant="warning">{t('failed')}</InlineNotice>}

            {created && kit && (
                <div className="space-y-default" id="invite-mechanisator-created">
                    <p>
                        {created.emailSent
                            ? t('createdEmailed', { email: created.email })
                            : t('createdNotEmailed', { email: created.email })}
                    </p>
                    <ShareKitPanel
                        kit={kit}
                        idPrefix="invite-mechanisator"
                        shareTitle={t('title')}
                        labels={{
                            heading: t('shareHeading'),
                            nativeShare: tShare('native'),
                            viber: tShare('viber'),
                            whatsapp: tShare('whatsapp'),
                            copyLink: tShare('copyLink'),
                            copyText: tShare('copyText'),
                            copied: tShare('copied'),
                            qrTitle: t('title'),
                        }}
                    />
                </div>
            )}
        </Card>
    );
}
