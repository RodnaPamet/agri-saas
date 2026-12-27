'use client';

/**
 * «Файлове за СЕУ и GPS» (#3540, roadmap step 7; web only): what the СЕУ
 * upload pack will hold before it is downloaded — how many parcels, and which
 * ДФЗ's rules would refuse, by name — then the zip itself. A refused parcel
 * is left out and named, never repaired: a repair would change the declared
 * area. Below it, the GPS-terminal pack (target 2; owner 2026-12-19: generic
 * shapefiles): boundaries and one AB line per parcel.
 */
import { useTranslations } from 'next-intl';
import { useDownloadFanfare } from '@/components/ui/hooks';
import { Modal } from '@/components/ui/modal';
import { Heading } from '@/components/ui/typography';
import { Explained } from '@/components/ui/explained';
import { MAX_TERMINAL_PACK_PARCELS } from '@/lib/spatial/limits';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

export interface SeuPreview {
    parcels: number;
    records: number;
    rejected: Array<{ parcelId: string; name: string; reason: 'invalid-geometry' | 'too-many-points'; detail: string | null }>;
}

const REASON_KEY = {
    'invalid-geometry': 'reasonInvalid',
    'too-many-points': 'reasonTooManyPoints',
} as const;

interface Props {
    open: boolean;
    setOpen: (open: boolean) => void;
    /** One block; null for every parcel on the farm. */
    locationId: string | null;
}

/** Mounted only while open, so a closed dialog reads nothing. */
export function SeuExportDialog(props: Props) {
    return props.open ? <SeuExportDialogOpen {...props} /> : null;
}

function SeuExportDialogOpen({ open, setOpen, locationId }: Props) {
    const t = useTranslations('ag.seuExport');
    // The first download of the day plays the fanfare (owner, 2026-12-19).
    const fanfare = useDownloadFanfare();
    const buildUrl = useTenantApiUrl();
    const query = locationId ? `?locationId=${encodeURIComponent(locationId)}` : '';
    const { data, error } = useTenantSWR<SeuPreview>(`/agro/exports/seu/preview${query}`);
    const exported = data ? data.parcels - data.rejected.length : 0;

    return (
        <Modal showModal={open} setShowModal={(v) => setOpen(typeof v === 'function' ? v(open) : v)} size="md">
            <Modal.Header title={t('title')} description={t(locationId ? 'description' : 'descriptionFarm')} />
            <Modal.Body>
                <div id="seu-export" className="space-y-default text-sm">
                    {error && !data ? (
                        <p className="text-content-error">{t('loadFailed')}</p>
                    ) : !data ? (
                        <p className="text-content-subtle">{t('loading')}</p>
                    ) : data.parcels === 0 ? (
                        <p className="text-content-muted">{t(locationId ? 'empty' : 'emptyFarm')}</p>
                    ) : (
                        <>
                            <p>{t('summary', { exported, total: data.parcels })}</p>
                            {data.rejected.length > 0 ? (
                                <div className="space-y-tight">
                                    <p className="font-medium text-content-warning">{t('rejectedTitle')}</p>
                                    <ul className="list-disc space-y-tight pl-5">
                                        {data.rejected.map((r) => (
                                            <li key={r.parcelId}>
                                                {t(REASON_KEY[r.reason], { name: r.name, points: r.detail ?? '' })}
                                            </li>
                                        ))}
                                    </ul>
                                </div>
                            ) : null}
                            <section aria-labelledby="seu-export-seu" className="space-y-tight">
                                <Heading level={3} id="seu-export-seu" className="text-sm">{t('seuHeading')}</Heading>
                                <p className="text-content-muted">{t('projection')}</p>
                                {exported > 0 ? (
                                    <a
                                        id="seu-export-download"
                                        href={buildUrl(`/agro/exports/seu${query}`)}
                                        download
                                        onClick={fanfare}
                                        className="inline-flex h-7 items-center rounded-md bg-bg-inverted px-3 text-sm font-medium text-content-inverted"
                                    >
                                        {t('download')}
                                    </a>
                                ) : null}
                            </section>
                            {/* The terminal pack leaves out only an INVALID outline; a
                                large one is fine for a terminal. */}
                            {data.parcels - data.rejected.filter((r) => r.reason === 'invalid-geometry').length > 0 ? (
                                <section aria-labelledby="seu-export-gps" className="space-y-tight">
                                    <Explained
                                        title={<Heading level={3} id="seu-export-gps" className="text-sm">{t('gpsHeading')}</Heading>}
                                        name={t('gpsHeading')}
                                    >
                                        {t('gpsDescription')}
                                    </Explained>
                                    {data.parcels > MAX_TERMINAL_PACK_PARCELS ? (
                                        // The server refuses it, and a download link has nowhere to show why.
                                        <p id="terminal-export-too-many" className="text-content-warning">
                                            {t('gpsTooMany', { max: MAX_TERMINAL_PACK_PARCELS, count: data.parcels })}
                                        </p>
                                    ) : null}
                                    {/* In sight, never behind an «ⓘ»: a driver who trusts the file to stop
                                        the boom sprays the water (#4021). */}
                                    <p id="terminal-export-not-automatic" className="text-content-warning">{t('gpsNotAutomatic')}</p>
                                    {data.parcels > MAX_TERMINAL_PACK_PARCELS ? null : (
                                        <a
                                            id="terminal-export-download"
                                            href={buildUrl(`/agro/exports/terminal${query}`)}
                                            download
                                            onClick={fanfare}
                                            className="inline-flex h-7 items-center rounded-md border border-border-default px-3 text-sm font-medium"
                                        >
                                            {t('gpsDownload')}
                                        </a>
                                    )}
                                </section>
                            ) : null}
                        </>
                    )}
                </div>
            </Modal.Body>
        </Modal>
    );
}
