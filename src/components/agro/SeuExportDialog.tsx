'use client';

/**
 * «Файл за СЕУ» (#3540, roadmap step 7; web only): what the upload pack will
 * hold before it is downloaded — how many parcels, and which ДФЗ's rules
 * would refuse, by name — then the zip itself. A refused parcel is left out
 * and named, never repaired: a repair would change the declared area.
 */
import { useTranslations } from 'next-intl';
import { Modal } from '@/components/ui/modal';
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
                            <p className="text-content-muted">{t('projection')}</p>
                            {exported > 0 ? (
                                <a
                                    id="seu-export-download"
                                    href={buildUrl(`/agro/exports/seu${query}`)}
                                    download
                                    className="inline-flex h-7 items-center rounded-md bg-bg-inverted px-3 text-sm font-medium text-content-inverted"
                                >
                                    {t('download')}
                                </a>
                            ) : null}
                        </>
                    )}
                </div>
            </Modal.Body>
        </Modal>
    );
}
