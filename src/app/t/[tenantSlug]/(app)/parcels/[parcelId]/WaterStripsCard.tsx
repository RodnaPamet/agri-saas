'use client';

/**
 * «Водни обекти» — the surface water near this parcel and the parcel area
 * within 5, 10 and 50 m of it (roadmap step 2, #3521), worded from the
 * server's answer.
 *
 * Two things it must never do: name a strip width as the one that applies
 * (that waits on the slope, so it says so), and say "no water" without saying
 * what was not checked. It credits OpenStreetMap whenever OSM rows were used,
 * as the ODbL requires.
 */
import { useFormatter, useTranslations } from 'next-intl';
import { Heading } from '@/components/ui/typography';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { RuleLines, useLandRuleLines } from '@/components/agro/land-rule-lines';

export interface WaterStrips {
    status: 'measured' | 'unknown';
    unknownReason: 'no-outline' | 'invalid-outline' | null;
    nearest: Array<{ source: 'kkkr' | 'osm'; kind: string; name: string | null; distanceM: number }>;
    strips: Array<{ metres: number; areaHa: number }>;
    sources: { cadastre: 'checked' | 'not-indexed' | 'no-settlement'; osm: 'checked' | 'not-loaded' };
    osmAttribution: boolean;
}

export function WaterStripsCard({ parcelId }: { parcelId: string }) {
    const t = useTranslations('ag.parcelHistory.waterStrips');
    const format = useFormatter();
    const { data, error } = useTenantSWR<WaterStrips>(`/agro/parcels/${parcelId}/water-strips`);
    // The strip without fertiliser, once the rules are read (#3521, 2026-12-19).
    const rules = useLandRuleLines(parcelId);

    const describe = (n: WaterStrips['nearest'][number]) => {
        const kind = t.has(`kind.${n.kind}`) ? t(`kind.${n.kind}`) : t('kind.other');
        return {
            water: n.name ? t('named', { kind, name: n.name }) : kind,
            source: n.source === 'osm' ? t('sourceOsm') : t('sourceKkkr'),
            distance: n.distanceM < 0.5 ? t('crossing') : t('distanceM', { metres: Math.round(n.distanceM) }),
        };
    };

    return (
        <section id="water-strips" className="space-y-default" aria-live="polite">
            <Heading level={2}>{t('title')}</Heading>
            <div className="space-y-tight rounded-md border border-border-subtle px-3 py-2 text-sm">
                {error && !data ? (
                    <p className="text-content-muted">{t('loadFailed')}</p>
                ) : !data ? (
                    <p className="text-content-subtle">{t('loading')}</p>
                ) : data.status === 'unknown' ? (
                    <>
                        <p className="font-semibold">
                            {data.unknownReason === 'invalid-outline' ? t('unknownInvalidOutline') : t('unknownNoOutline')}
                        </p>
                        <p className="text-content-muted">{t('unknownHelp')}</p>
                    </>
                ) : (
                    <>
                        {data.nearest.length === 0 ? (
                            <p className="font-semibold">{t('none')}</p>
                        ) : (
                            <>
                                <p className="font-semibold">{t('nearest', describe(data.nearest[0]!))}</p>
                                {data.nearest.slice(1, 3).map((n, i) => (
                                    <p key={i}>{t('also', describe(n))}</p>
                                ))}
                                {data.strips.map((s) => (
                                    <p key={s.metres} className="tabular-nums">
                                        {t('strip', { metres: s.metres, ha: format.number(s.areaHa, { maximumFractionDigits: 2 }) })}
                                    </p>
                                ))}
                                {rules?.water.length ? null : <p className="text-content-muted">{t('widthPending')}</p>}
                            </>
                        )}
                        <RuleLines lines={rules?.water ?? []} />
                        {data.sources.cadastre !== 'checked' ? <p className="text-content-muted">{t('cadastreNotChecked')}</p> : null}
                        {data.sources.osm !== 'checked' ? <p className="text-content-muted">{t('osmNotLoaded')}</p> : null}
                        {data.osmAttribution ? <p className="text-xs text-content-subtle">{t('attribution')}</p> : null}
                    </>
                )}
            </div>
        </section>
    );
}
