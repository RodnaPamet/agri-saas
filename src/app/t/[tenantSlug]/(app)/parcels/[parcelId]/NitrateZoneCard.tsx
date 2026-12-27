'use client';

/**
 * Whether this parcel lies in a nitrate vulnerable zone (#3525).
 *
 * The answer is the SERVER's — `GET …/agro/parcels/{id}/nitrate-zone` — and
 * this card only words it, so the web and the phone cannot disagree about one
 * field. Three things it must never do:
 *
 *   - show `outside` as a pass. ДЗЕС applies outside a zone too, so `outside`
 *     is neutral here, never the success colour;
 *   - show `unknown` as outside. It says why it is unknown and offers the
 *     farmer's own statement as the way out;
 *   - show the farmer's statement as if it were computed. It appears only
 *     under `unknown`, worded as what they said.
 */
import { useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Heading } from '@/components/ui/typography';
import { Explained } from '@/components/ui/explained';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { RuleLines, useLandRuleLines } from '@/components/agro/land-rule-lines';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import { apiPut } from '@/lib/api-client';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { nitrateZonePath, nitrateZoneWords, type NitrateZoneCoverage } from '@/components/agro/nitrate-zone';

export type { NitrateZoneCoverage };

export function NitrateZoneCard({ parcelId }: { parcelId: string }) {
    const t = useTranslations('ag.parcelHistory.nitrateZone');
    // The page's own language, long form: «21 октомври 2028 г.» — the
    // Bulgarian strings carry no stop after {date}, because «г.» is one.
    const { formatDateLong } = useDateFormat();
    // The locale's own decimal mark: «1,48 ха» in Bulgarian, never «1.48».
    const format = useFormatter();
    const buildUrl = useTenantApiUrl();
    const path = nitrateZonePath(parcelId);
    const { data, error, mutate } = useTenantSWR<NitrateZoneCoverage>(path);
    // The ceiling and the winter ban, once the rules are read (#3521, 2026-12-19).
    const rules = useLandRuleLines(parcelId);
    const [saving, setSaving] = useState(false);
    const [saveFailed, setSaveFailed] = useState(false);

    const declare = async (inZone: boolean | null) => {
        setSaving(true);
        setSaveFailed(false);
        try {
            const next = await apiPut<NitrateZoneCoverage>(buildUrl(path), { inZone });
            await mutate(next, { revalidate: false });
        } catch {
            setSaveFailed(true);
        } finally {
            setSaving(false);
        }
    };

    const words = data ? nitrateZoneWords(t, (v, digits) => format.number(v, { maximumFractionDigits: digits }), data) : null;
    const headline = words?.headline ?? null;
    const note = words?.note ?? null;
    const inZone = words?.inZone ?? false;
    // Where the border and the rules come from. An expired order is a warning
    // and stays in sight below.
    const sources = [
        data?.designation && !data.designation.expired
            ? t('source', { order: data.designation.orderRef, date: formatDateLong(data.designation.validUntil) })
            : null,
        data && rules?.nitrate.length ? rules.asOf : null,
    ].filter((line) => line !== null);
    const title = <Heading level={2}>{t('title')}</Heading>;

    return (
        <section id="nitrate-zone" className="space-y-default" aria-live="polite">
            {sources.length > 0 ? <Explained title={title} name={t('title')}>{sources.join('\n')}</Explained> : title}
            <div
                className={`space-y-tight rounded-md border px-3 py-2 ${
                    inZone ? 'border-border-emphasis bg-bg-warning' : 'border-border-subtle'
                }`}
            >
                {error && !data ? (
                    <p className="text-sm text-content-muted">{t('loadFailed')}</p>
                ) : !data ? (
                    <p className="text-sm text-content-subtle">{t('loading')}</p>
                ) : (
                    <>
                        <p className={`text-sm font-semibold ${inZone ? 'text-content-warning' : ''}`}>{headline}</p>
                        {note ? <p className="text-sm text-content-muted">{note}</p> : null}
                        {data.nearBoundary ? <p className="text-sm text-content-muted">{t('nearBoundary')}</p> : null}
                        {data.outlineRepaired ? <p className="text-sm text-content-muted">{t('outlineRepaired')}</p> : null}
                        {data.zoneNames.length > 0 ? (
                            <p className="text-xs text-content-subtle">{t('zones', { zones: data.zoneNames.join(', ') })}</p>
                        ) : null}

                        {data.status === 'unknown' ? (
                            <div className="space-y-tight pt-1">
                                {data.declaration ? (
                                    <p className="text-sm">
                                        {data.declaration.inZone ? t('declaredIn') : t('declaredOut')}
                                    </p>
                                ) : null}
                                <div className="flex flex-wrap gap-tight">
                                    <Button
                                        variant={data.declaration?.inZone === true ? 'primary' : 'secondary'}
                                        size="sm"
                                        disabled={saving}
                                        onClick={() => void declare(true)}
                                    >
                                        {t('declareIn')}
                                    </Button>
                                    <Button
                                        variant={data.declaration?.inZone === false ? 'primary' : 'secondary'}
                                        size="sm"
                                        disabled={saving}
                                        onClick={() => void declare(false)}
                                    >
                                        {t('declareOut')}
                                    </Button>
                                    {data.declaration ? (
                                        <Button variant="ghost" size="sm" disabled={saving} onClick={() => void declare(null)}>
                                            {t('declareClear')}
                                        </Button>
                                    ) : null}
                                </div>
                                {saveFailed ? <p className="text-sm text-content-error">{t('saveFailed')}</p> : null}
                            </div>
                        ) : null}

                        <RuleLines lines={rules?.nitrate ?? []} />

                        {data.designation?.expired ? (
                            <p className="text-xs text-content-subtle">
                                {t('expired', { date: formatDateLong(data.designation.validUntil) })}
                            </p>
                        ) : null}
                    </>
                )}
            </div>
        </section>
    );
}
