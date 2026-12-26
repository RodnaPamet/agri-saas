'use client';

/**
 * The "please contact me" form on the referral welcome page (P10.5 §1b, owner
 * ruling 2026-12-20). A farm-owner invitation does not let anybody in; it asks
 * for a name and a phone number so that somebody on staff can call — about an
 * access key while registration is closed, or simply to help once it is open
 * (then this form is the secondary option, owner ruling 2026-12-21).
 *
 * The labels arrive as STRINGS from the server page rather than through
 * `useTranslations`, the share-kit rule: this page is anonymous and a public
 * root page, so it carries no client message bundle it does not need.
 *
 * Consent is a checkbox the person ticks, never a pre-ticked one and never
 * implied by submitting — the request body carries `consent: true` only
 * because the box is checked, and the server refuses anything else.
 */
import Link from 'next/link';
import * as React from 'react';

import { buttonVariants } from '@/components/ui/button-variants';
import { Checkbox } from '@/components/ui/checkbox';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';

export interface ReferralLeadFormLabels {
    name: string;
    phone: string;
    email: string;
    consent: string;
    privacyLink: string;
    submit: string;
    submitting: string;
    thanks: string;
    failed: string;
}

export function ReferralLeadForm({ code, labels }: { code: string; labels: ReferralLeadFormLabels }) {
    const [name, setName] = React.useState('');
    const [phone, setPhone] = React.useState('');
    const [email, setEmail] = React.useState('');
    const [consent, setConsent] = React.useState(false);
    const [state, setState] = React.useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');

    const ready = consent && name.trim().length > 0 && phone.trim().length >= 6 && state !== 'sending';

    const submit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!ready) return;
        setState('sending');
        try {
            const res = await fetch('/api/public/referrals/lead', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    code,
                    contactName: name.trim(),
                    contactPhone: phone.trim(),
                    contactEmail: email.trim() || null,
                    consent: true,
                }),
            });
            setState(res.ok ? 'sent' : 'failed');
        } catch {
            setState('failed');
        }
    };

    if (state === 'sent') {
        return (
            <p role="status" id="referral-lead-thanks" className="font-medium">
                {labels.thanks}
            </p>
        );
    }

    return (
        <form onSubmit={submit} className="space-y-default" id="referral-lead-form">
            <FormField label={labels.name} required>
                <Input
                    id="referral-lead-name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    maxLength={120}
                    autoComplete="name"
                />
            </FormField>
            <FormField label={labels.phone} required>
                <Input
                    id="referral-lead-phone"
                    type="tel"
                    inputMode="tel"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    maxLength={32}
                    autoComplete="tel"
                />
            </FormField>
            <FormField label={labels.email}>
                <Input
                    id="referral-lead-email"
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    maxLength={254}
                    autoComplete="email"
                />
            </FormField>
            <label className="flex items-start gap-tight text-sm">
                <Checkbox
                    id="referral-lead-consent"
                    checked={consent}
                    onCheckedChange={(v) => setConsent(v === true)}
                />
                <span>{labels.consent}</span>
            </label>
            <Link href="/privacy" className="block text-sm underline underline-offset-2" id="referral-lead-privacy">
                {labels.privacyLink}
            </Link>
            {state === 'failed' ? (
                <p role="alert" className="text-sm text-content-error">
                    {labels.failed}
                </p>
            ) : null}
            <button
                type="submit"
                id="referral-lead-submit"
                disabled={!ready}
                className={`${buttonVariants({ variant: 'primary' })} min-h-[44px] w-full`}
            >
                {state === 'sending' ? labels.submitting : labels.submit}
            </button>
        </form>
    );
}
