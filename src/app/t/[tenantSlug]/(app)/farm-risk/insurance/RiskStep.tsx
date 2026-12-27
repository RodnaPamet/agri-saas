'use client';

/**
 * Step 2: against what, and how much the farm carries itself.
 *
 * Only what this crop can be insured against is here. A risk that goes only
 * with others ticks them, and says so. A day that has passed is shown and not
 * refused: the request goes to a person, who answers for the next harvest.
 */
import { useTranslations } from 'next-intl';
import { Checkbox } from '@/components/ui/checkbox';
import { Explained } from '@/components/ui/explained';
import { Label } from '@/components/ui/label';
import { ToggleGroup } from '@/components/ui/toggle-group';
import { farmToday } from '@/lib/calendar-day-key';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import {
    DEDUCTIBLES,
    lastDayFor,
    type CoverRule,
    type DeductiblePct,
    type InsuranceCoverKey,
    type InsuranceSeason,
} from '@/lib/insurance';

export function RiskStep({
    rules,
    season,
    covers,
    deductiblePct,
    onCover,
    onDeductible,
}: {
    rules: readonly CoverRule[];
    season: InsuranceSeason;
    covers: readonly InsuranceCoverKey[];
    deductiblePct: DeductiblePct;
    onCover: (key: InsuranceCoverKey) => void;
    onDeductible: (pct: DeductiblePct) => void;
}) {
    const t = useTranslations('ag.risk.quote');
    const ti = useTranslations('insurance');
    const { formatDate } = useDateFormat();
    const today = farmToday();

    const when = (rule: CoverRule): { text: string; passed: boolean } => {
        const day = lastDayFor(rules, rule.key, season, today);
        if (day === null) return { text: t('lastDayHarvest'), passed: false };
        const passed = day < today;
        return { text: t(passed ? 'lastDayPassed' : 'lastDay', { date: formatDate(day) }), passed };
    };

    return (
        <div className="space-y-default">
            <ul className="space-y-tight" aria-label={t('coversLabel')}>
                <Risk id="hail" name={ti('covers.hail.name')} text={ti('covers.hail.blurb')} checked always={t('alwaysIncluded')} />
                {rules.map((rule) => {
                    const { text, passed } = when(rule);
                    return (
                        <Risk
                            key={rule.key}
                            id={rule.key}
                            name={ti(`covers.${rule.key}.name`)}
                            text={ti(`covers.${rule.key}.blurb`)}
                            checked={covers.includes(rule.key)}
                            onToggle={() => onCover(rule.key)}
                            together={
                                rule.includes.length > 0
                                    ? t('togetherWith', {
                                          names: rule.includes.map((key) => ti(`covers.${key}.name`)).join(', '),
                                      })
                                    : undefined
                            }
                            when={text}
                            passed={passed}
                        />
                    );
                })}
            </ul>
            <p className="text-sm text-content-default">{t('deadlineNote')}</p>
            <div id="insurance-quote-deductible" className="space-y-tight">
                <Explained
                    title={<span className="text-sm text-content-default">{t('deductibleLabel')}</span>}
                    name={t('deductibleLabel')}
                >
                    {ti('facts.deductible.text')}
                </Explained>
                <ToggleGroup
                    ariaLabel={t('deductibleLabel')}
                    options={DEDUCTIBLES.map((pct) => ({
                        value: String(pct),
                        label: ti(`deductibles.p${pct}.name`),
                        id: `insurance-quote-deductible-${pct}`,
                    }))}
                    selected={String(deductiblePct)}
                    selectAction={(v) => onDeductible(Number(v) as DeductiblePct)}
                />
                <p className="text-xs text-content-muted">{ti(`deductibles.p${deductiblePct}.text`)}</p>
            </div>
        </div>
    );
}

function Risk({
    id,
    name,
    text,
    checked,
    always,
    onToggle,
    together,
    when,
    passed,
}: {
    id: InsuranceCoverKey | 'hail';
    name: string;
    text: string;
    checked: boolean;
    /** Said beside the name of the one that cannot be taken out. */
    always?: string;
    onToggle?: () => void;
    together?: string;
    when?: string;
    passed?: boolean;
}) {
    const inputId = `insurance-quote-cover-${id}`;
    const notesId = `${inputId}-notes`;
    return (
        <li className="flex items-start gap-compact rounded-lg border border-border-subtle p-3">
            <Checkbox
                id={inputId}
                checked={checked}
                disabled={!onToggle}
                onCheckedChange={onToggle}
                aria-describedby={notesId}
                className="mt-0.5"
            />
            <div className="min-w-0 flex-1">
                <Explained
                    title={
                        <Label htmlFor={inputId} className="cursor-pointer text-sm font-medium text-content-emphasis">
                            {name}
                        </Label>
                    }
                    name={name}
                >
                    {text}
                </Explained>
                <div id={notesId} className="text-xs text-content-muted">
                    {always ? <p>{always}</p> : null}
                    {together ? <p>{together}</p> : null}
                    {when ? <p className={passed ? 'text-content-warning' : undefined}>{when}</p> : null}
                </div>
            </div>
        </li>
    );
}
