'use client';

/**
 * «Държавна помощ» — what the state gives back of the premium, at most.
 *
 * Of the calculated premium, or of the one in an offer the farmer already has:
 * the aid follows the premium that is paid, and ours is only a benchmark.
 */
import { useTranslations } from 'next-intl';
import { Explained } from '@/components/ui/explained';
import { FormField } from '@/components/ui/form-field';
import { InlineNotice } from '@/components/ui/inline-notice';
import { Input } from '@/components/ui/input';
import { useAppLocale, useNumberFormat } from '@/lib/i18n/use-number-format';
import { formatCents, parseMoneyToCents, STATE_AID, STATE_AID_FACTS, stateAid, type InsuranceProduct } from '@/lib/insurance';

export function StateAidSection({
    product,
    premiumCents,
    areaDca,
    withFire,
    offerRaw,
    symbol,
    onOffer,
}: {
    product: InsuranceProduct | undefined;
    /** The calculated one, used until an offer is written in. */
    premiumCents: number;
    areaDca: number;
    /** Nothing is given for a policy with fire in it. */
    withFire: boolean;
    offerRaw: string;
    symbol: string;
    onOffer: (raw: string) => void;
}) {
    const t = useTranslations('insurance.stateAid');
    const locale = useAppLocale();
    const { formatDecimal } = useNumberFormat();
    const money = (cents: number) => formatCents(cents, symbol, locale);

    const offered = parseMoneyToCents(offerRaw) || null;
    const unread = offerRaw.trim() !== '' && offered === null;
    const premium = offered ?? premiumCents;
    const aid = product?.aid && !unread ? stateAid(premium, areaDca) : null;

    return (
        <section id="insurance-state-aid" aria-label={t('title')} className="space-y-compact rounded-lg border border-border-subtle p-3">
            <Explained
                title={<span className="text-sm font-medium text-content-emphasis">{t('title')}</span>}
                name={t('title')}
            >
                <dl className="space-y-compact">
                    {STATE_AID_FACTS.map((key) => (
                        <div key={key}>
                            <dt className="font-medium text-content-default">{t(`facts.${key}.title`)}</dt>
                            <dd>{t(`facts.${key}.text`)}</dd>
                        </div>
                    ))}
                </dl>
                <a
                    href={STATE_AID.source}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-2 inline-block py-1 text-content-emphasis underline"
                >
                    {t('document')}
                </a>
            </Explained>
            {!product?.aid ? (
                <p className="text-sm text-content-muted">{t('unclear')}</p>
            ) : withFire ? (
                <InlineNotice variant="warning">{t('withFire')}</InlineNotice>
            ) : (
                <>
                    {aid && (
                        <dl aria-live="polite" className="space-y-tight text-sm">
                            <div className="flex justify-between gap-compact">
                                <dt className="text-content-muted">{t('aid')}</dt>
                                <dd id="insurance-state-aid-amount" className="font-medium tabular-nums text-content-emphasis">
                                    {t('upTo', { amount: money(aid.aidCents) })}
                                </dd>
                            </div>
                            <div className="flex justify-between gap-compact">
                                <dt className="text-content-muted">{t('left')}</dt>
                                <dd id="insurance-state-aid-left" className="tabular-nums text-content-default">
                                    {money(premium - aid.aidCents)}
                                </dd>
                            </div>
                        </dl>
                    )}
                    <FormField label={t('offerLabel')} description={t('offerHint')} error={unread ? t('offerUnread') : undefined}>
                        <Input
                            id="insurance-state-aid-offer"
                            inputMode="decimal"
                            value={offerRaw}
                            placeholder={t('offerPlaceholder')}
                            onChange={(event) => onOffer(event.target.value)}
                        />
                    </FormField>
                    {aid && (
                        <div className="space-y-tight text-xs tabular-nums text-content-muted">
                            <p>
                                {t('byRate', {
                                    percent: formatDecimal(STATE_AID.rateBp / 100),
                                    premium: money(premium),
                                    amount: money(aid.byRateCents),
                                })}
                            </p>
                            <p>
                                {t('byCap', {
                                    cap: money(STATE_AID.capCentsPerHa),
                                    ha: formatDecimal(Math.min(areaDca, STATE_AID.firstDca) / 10),
                                    amount: money(aid.capCents),
                                })}
                            </p>
                            {aid.overFirst && <p>{t('overFirst')}</p>}
                        </div>
                    )}
                </>
            )}
        </section>
    );
}
