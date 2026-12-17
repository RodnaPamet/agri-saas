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
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import { apiPut } from '@/lib/api-client';
import { formatDate } from '@/lib/format-date';

export interface NitrateZoneCoverage {
    status: 'inside' | 'outside' | 'partial' | 'unknown';
    unknownReason: 'no-outline' | 'invalid-outline' | 'no-zone-data' | null;
    nearBoundary: boolean;
    outlineRepaired: boolean;
    insideAreaHa: number | null;
    insideShare: number | null;
    zoneNames: string[];
    designation: { orderRef: string; validUntil: string; expired: boolean } | null;
    declaration: { inZone: boolean; declaredAt: string } | null;
}

const UNKNOWN_KEY = {
    'no-outline': 'unknownNoOutline',
    'invalid-outline': 'unknownInvalidOutline',
    'no-zone-data': 'unknownNoZoneData',
} as const;

export function NitrateZoneCard({ parcelId }: { parcelId: string }) {
    const t = useTranslations('ag.parcelHistory.nitrateZone');
    // The locale's own decimal mark: «1,48 ха» in Bulgarian, never «1.48».
    const format = useFormatter();
    const buildUrl = useTenantApiUrl();
    const path = `/agro/parcels/${parcelId}/nitrate-zone`;
    const { data, error, mutate } = useTenantSWR<NitrateZoneCoverage>(path);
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

    let headline: string | null = null;
    let note: string | null = null;
    if (data) {
        if (data.status === 'inside') {
            headline = t('inside');
            note = t('insideNote');
        } else if (data.status === 'outside') {
            headline = t('outside');
            note = t('outsideNote');
        } else if (data.status === 'partial') {
            headline = t('partial', {
                share: Math.round((data.insideShare ?? 0) * 100),
                ha: format.number(data.insideAreaHa ?? 0, { maximumFractionDigits: 2 }),
            });
            note = t('partialNote');
        } else {
            headline = t(UNKNOWN_KEY[data.unknownReason ?? 'no-outline']);
            note = t('unknownHelp');
        }
    }
    const inZone = data?.status === 'inside' || data?.status === 'partial';

    return (
        <section id="nitrate-zone" className="space-y-default" aria-live="polite">
            <Heading level={2}>{t('title')}</Heading>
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

                        {data.designation ? (
                            <p className="text-xs text-content-subtle">
                                {data.designation.expired
                                    ? t('expired', { date: formatDate(data.designation.validUntil) })
                                    : t('source', {
                                          order: data.designation.orderRef,
                                          date: formatDate(data.designation.validUntil),
                                      })}
                            </p>
                        ) : null}
                    </>
                )}
            </div>
        </section>
    );
}
