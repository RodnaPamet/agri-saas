'use client';

/**
 * «Наклон на улица» on «Карта» (#3597; owner 2026-12-18): search a street
 * anywhere in the world and see how steep it is along its length, in % and
 * in degrees, with the steepest stretch drawn on the map.
 *
 * The search runs on submit, never per keystroke — the street search is
 * OpenStreetMap's Nominatim, whose usage policy forbids search-as-you-type.
 */
import { useState } from 'react';
import dynamic from 'next/dynamic';
import { useLocale, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Heading } from '@/components/ui/typography';
import { Explained } from '@/components/ui/explained';
import { Modal } from '@/components/ui/modal';
import { useNumberFormat } from '@/lib/i18n/use-number-format';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';

const MapCanvas = dynamic(() => import('@/components/ui/map/MapCanvas').then((m) => m.MapCanvas), { ssr: false });

type LonLat = [number, number];

export interface StreetSearchResponse {
    streets: Array<{ osmId: string; name: string; place: string; center: LonLat }>;
    attribution: string;
}

interface Grade {
    percent: number;
    degrees: number;
}

export type StreetSlopeResponse = {
    osmId: string;
    name: string;
    place: string;
    lines: LonLat[][];
    stretchM: number;
} & (
    | {
          available: true;
          lengthM: number;
          startElevationM: number;
          endElevationM: number;
          climbM: number;
          descentM: number;
          overall: Grade & { uphillFromStart: boolean };
          steepest: Grade & { fromM: number; toM: number; line: LonLat[] };
      }
    | { available: false; reason: 'no-elevation' }
);

function boundsOf(lines: LonLat[][]): [number, number, number, number] {
    let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
    for (const l of lines) for (const [x, y] of l) {
        w = Math.min(w, x); e = Math.max(e, x);
        s = Math.min(s, y); n = Math.max(n, y);
    }
    return [w, s, e, n];
}

const isBusy = (err: unknown) => (err as { code?: string } | undefined)?.code === 'GEOCODER_BUSY';

export function StreetSlopeCard() {
    const t = useTranslations('ag.streetSlope');
    const locale = useLocale() === 'en' ? 'en' : 'bg';
    const { formatDecimal } = useNumberFormat();
    const num = (v: number) => formatDecimal(v, 1);
    const [draft, setDraft] = useState('');
    const [query, setQuery] = useState<string | null>(null);
    const [osmId, setOsmId] = useState<string | null>(null);

    const search = useTenantSWR<StreetSearchResponse>(
        query ? `/terrain/streets?q=${encodeURIComponent(query)}&lang=${locale}` : null,
    );
    const slope = useTenantSWR<StreetSlopeResponse>(osmId ? `/terrain/streets/${osmId}/slope?lang=${locale}` : null);
    const streets = search.data?.streets ?? [];
    const s = slope.data;

    return (
        <section id="street-slope" className="space-y-default rounded-lg border border-border-default p-4">
            <Explained title={<Heading level={2}>{t('title')}</Heading>} name={t('title')}>
                {t('description')}
            </Explained>
            <form
                className="flex flex-wrap items-center gap-compact"
                onSubmit={(e) => {
                    e.preventDefault();
                    const q = draft.trim();
                    if (q.length >= 3) {
                        setQuery(q);
                        setOsmId(null);
                    }
                }}
            >
                <Input
                    id="street-slope-query"
                    aria-label={t('placeholder')}
                    placeholder={t('placeholder')}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    className="min-w-0 flex-1"
                />
                <Button id="street-slope-search" type="submit" variant="primary" size="sm" disabled={draft.trim().length < 3} loading={search.isLoading}>
                    {t('search')}
                </Button>
            </form>

            {query && search.error ? (
                <p className="text-sm text-content-error">{t(isBusy(search.error) ? 'busy' : 'failed')}</p>
            ) : query && search.data && streets.length === 0 ? (
                <p className="text-sm text-content-muted">{t('nothingFound')}</p>
            ) : streets.length > 0 && !osmId ? (
                <div className="space-y-tight">
                    <p className="text-sm font-medium">{t('pick')}</p>
                    <ul className="space-y-tight">
                        {streets.map((st) => (
                            <li key={st.osmId}>
                                <button
                                    type="button"
                                    className="w-full rounded-md border border-border-subtle px-3 py-2 text-left text-sm hover:border-border-emphasis"
                                    onClick={() => setOsmId(st.osmId)}
                                >
                                    <span className="font-medium">{st.name}</span>
                                    <span className="block text-xs text-content-muted">{st.place}</span>
                                </button>
                            </li>
                        ))}
                    </ul>
                </div>
            ) : null}

            {osmId && slope.error ? (
                <p className="text-sm text-content-error">{t(isBusy(slope.error) ? 'busy' : 'failed')}</p>
            ) : osmId && !s ? (
                <p className="text-sm text-content-subtle">{t('reading')}</p>
            ) : s ? (
                <div className="space-y-default">
                    <div>
                        <p className="font-medium">{s.name}</p>
                        <p className="text-xs text-content-muted">{s.place}</p>
                    </div>
                    <div className="h-60 overflow-hidden rounded-md">
                        <MapCanvas
                            parcels={[]}
                            bounds={boundsOf(s.lines)}
                            routeOverlay={{ lines: s.lines, highlight: s.available ? s.steepest.line : null }}
                        />
                    </div>
                    {s.available ? (
                        <dl className="grid gap-tight text-sm">
                            <div>
                                <dt className="text-content-muted">{t('overallLabel')}</dt>
                                <dd className="text-lg font-semibold">
                                    {t('grade', { pct: num(s.overall.percent), deg: num(s.overall.degrees) })}
                                </dd>
                                <dd className="text-xs text-content-muted">
                                    {t('fromTo', { start: num(s.startElevationM), end: num(s.endElevationM) })}
                                </dd>
                            </div>
                            <div>
                                <dt className="text-content-muted">{t('steepestLabel', { m: num(s.stretchM) })}</dt>
                                <dd className="text-lg font-semibold">
                                    {t('grade', { pct: num(s.steepest.percent), deg: num(s.steepest.degrees) })}
                                </dd>
                            </div>
                            <div>
                                <dd>{t('lengthLine', { len: num(s.lengthM), climb: num(s.climbM), descent: num(s.descentM) })}</dd>
                            </div>
                        </dl>
                    ) : (
                        <p className="text-sm text-content-muted">{t('elevationMissing')}</p>
                    )}
                    <p className="text-xs text-content-muted">{t('approximate')}</p>
                    <div className="flex flex-wrap items-center gap-compact text-xs text-content-subtle">
                        <span>{t('credit')}</span>
                        <a
                            href={`https://www.openstreetmap.org/${s.osmId.startsWith('R') ? 'relation' : 'way'}/${s.osmId.slice(1)}`}
                            target="_blank"
                            rel="noreferrer"
                            className="underline"
                        >
                            {t('openOsm')}
                        </a>
                        <button type="button" className="underline" onClick={() => setOsmId(null)}>
                            {t('another')}
                        </button>
                    </div>
                </div>
            ) : null}
        </section>
    );
}

/** The card in a dialog, opened from «Карта»'s header. Mounted only while open. */
export function StreetSlopeDialog({ open, setOpen }: { open: boolean; setOpen: (open: boolean) => void }) {
    const t = useTranslations('ag.streetSlope');
    if (!open) return null;
    return (
        <Modal showModal={open} setShowModal={(v) => setOpen(typeof v === 'function' ? v(open) : v)} size="lg" isDirty={false}>
            <Modal.Header title={t('title')} />
            <Modal.Body>
                <StreetSlopeCard />
            </Modal.Body>
        </Modal>
    );
}
