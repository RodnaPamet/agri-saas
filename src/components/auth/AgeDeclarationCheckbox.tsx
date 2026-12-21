'use client';

import { useTranslations } from 'next-intl';

import { Checkbox } from '@/components/ui/checkbox';

export interface AgeDeclarationCheckboxProps {
    checked: boolean;
    onChange: (checked: boolean) => void;
    /** Distinct per mount — two controls must not share an id. */
    id?: string;
    disabled?: boolean;
}

/**
 * The one 18+ declaration control (OD33, owner ruling 2026-12-21).
 *
 * Three places ask it — the registration wizard, `/accept-terms` (a provider
 * sign-in's first question) and `/confirm-age` (an account that predates the
 * declaration) — and they must ask it in the same words, for the reason
 * `TermsConsentCheckbox` gives: a declaration worded differently in two
 * places is two different statements recorded in one column. So the copy is
 * ONE key, `common.ageDeclarationLabel` («Потвърждавам, че съм навършил 18
 * години»), and this is its only renderer.
 *
 * A SEPARATE control from the terms consent, never folded into its sentence:
 * agreeing to a document and stating a fact about yourself are two acts, and
 * a reader ticking one box should not be making both without seeing it.
 *
 * No date of birth: the ruling asks for the declaration, and a birth date is
 * personal data held for the life of the account to answer a question this
 * box already answers.
 */
export function AgeDeclarationCheckbox({
    checked,
    onChange,
    id = 'age-declaration',
    disabled,
}: AgeDeclarationCheckboxProps) {
    const t = useTranslations('common');

    return (
        <div className="flex items-start gap-tight">
            <Checkbox
                id={id}
                checked={checked}
                disabled={disabled}
                onCheckedChange={(v) => onChange(v === true)}
            />
            <label htmlFor={id} className="text-sm text-content-muted">
                {t('ageDeclarationLabel')}
            </label>
        </div>
    );
}
