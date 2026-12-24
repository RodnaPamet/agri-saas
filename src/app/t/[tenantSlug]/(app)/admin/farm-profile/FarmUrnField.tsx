'use client';

/**
 * The farm's УРН: the number a farmer without an ЕИК is verified by (OD76).
 *
 * Unlike the ЕИК it is also an ordinary field of the form, printed in the diary
 * whether or not anybody has checked it. So the form owns the value, and this
 * adds the button that sends it to staff. A number still waiting can be sent
 * again corrected: it has no checksum, so a wrong digit is found only when staff
 * compare it with the document. Once verified it is read-only.
 */
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';

import type { EikVerification } from './FarmEikField';
import { useSubmitFarmNumber } from './use-submit-farm-number';

interface FarmUrnFieldProps {
    urn: string;
    verification: EikVerification;
    onChange: (urn: string) => void;
    onSubmitted: () => void;
    /** Staff have settled the number since this page was loaded. */
    onDecided: () => void;
}

export function FarmUrnField({ urn, verification, onChange, onSubmitted, onDecided }: FarmUrnFieldProps) {
    const t = useTranslations('admin.farmProfile');
    const { submit, busy, error } = useSubmitFarmNumber('urn');
    const open = verification === 'NONE' || verification === 'PENDING';

    async function send() {
        const outcome = await submit(urn);
        if (outcome === 'sent') onSubmitted();
        if (outcome === 'decided') onDecided();
    }

    return (
        <div className="space-y-tight">
            <FormField
                label={t('fields.urn')}
                description={t(verification === 'NONE' ? 'urnField.hint' : `urnField.state.${verification}`)}
                error={(open && error) || undefined}
            >
                <Input
                    inputMode="numeric"
                    autoComplete="off"
                    value={urn}
                    readOnly={verification === 'VERIFIED'}
                    onChange={(e) => onChange(e.target.value)}
                />
            </FormField>
            {open && (
                <Button variant="secondary" onClick={() => void send()} disabled={busy || !urn.trim()} loading={busy}>
                    {busy
                        ? t('urnField.submitting')
                        : t(verification === 'PENDING' ? 'urnField.resubmit' : 'urnField.submit')}
                </Button>
            )}
        </div>
    );
}
