'use client';

/**
 * The year's sprayings as a file a computer reads (#4141, owner 1 January 2027):
 * what Regulation (EU) 2023/564 asks for beside the diary, which is a PDF. What is
 * missing is said before the file is taken, and never stops it.
 */
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { InlineNotice } from '@/components/ui/inline-notice';
import { Modal } from '@/components/ui/modal';
import { ToggleGroup } from '@/components/ui/toggle-group';
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

interface SprayRecordsSummary {
    year: number;
    records: number;
    incomplete: Array<{ day: string; productName: string; field: string | null; missing: string[] }>;
}

const SHOWN = 8;

/** In January the year to put in order is the one that ended: the file is due by its 31st. */
export function yearsToOffer(now: Date): { years: number[]; first: number } {
    const [year, month] = dayKeyInTz(now, FARM_TIME_ZONE).split('-').map(Number);
    return { years: [year, year - 1, year - 2], first: month === 1 ? year - 1 : year };
}

export function SprayRecordsDialog({ onClose }: { onClose: () => void }) {
    const t = useTranslations('journal.sprayRecords');
    const { formatDate } = useDateFormat();
    const apiUrl = useTenantApiUrl();
    const [{ years, first }] = useState(() => yearsToOffer(new Date()));
    const [year, setYear] = useState(first);
    const { data, error } = useTenantSWR<SprayRecordsSummary>(`/reports/spray-records?year=${year}`);
    const summary = data?.year === year ? data : undefined;
    const more = (summary?.incomplete.length ?? 0) - SHOWN;

    return (
        <Modal
            showModal
            setShowModal={(next) => {
                if (!(typeof next === 'function' ? next(true) : next)) onClose();
            }}
            size="md"
            title={t('title')}
        >
            <Modal.Header title={t('title')} description={t('description')} />
            <Modal.Body>
                <div className="space-y-default">
                    <ToggleGroup
                        ariaLabel={t('year')}
                        options={years.map((y) => ({ value: String(y), label: String(y) }))}
                        selected={String(year)}
                        selectAction={(value) => setYear(Number(value))}
                    />
                    {error ? <p role="alert" className="text-sm text-content-error">{t('failed')}</p> : null}
                    {!summary && !error ? <p className="text-sm text-content-muted">{t('counting')}</p> : null}
                    {summary ? (
                        <p className="text-sm text-content-default" data-testid="spray-records-count">
                            {summary.records === 0 ? t('none') : t('count', { count: summary.records })}
                        </p>
                    ) : null}
                    {summary && summary.incomplete.length > 0 ? (
                        <InlineNotice variant="warning">
                            <p>{t('incomplete', { count: summary.incomplete.length })}</p>
                            <ul className="mt-2 list-disc space-y-1 pl-4">
                                {summary.incomplete.slice(0, SHOWN).map((r, i) => (
                                    <li key={`${r.day}-${i}`}>
                                        {[formatDate(r.day), r.productName, r.field].filter(Boolean).join(', ')}
                                        {': '}
                                        {r.missing.map((what) => t(`missing.${what}`)).join(', ')}
                                    </li>
                                ))}
                            </ul>
                            {more > 0 ? <p className="mt-2">{t('more', { count: more })}</p> : null}
                        </InlineNotice>
                    ) : null}
                    {summary && summary.records > 0 ? <p className="text-sm text-content-muted">{t('startTime')}</p> : null}
                </div>
            </Modal.Body>
            <Modal.Footer>
                <Button type="button" variant="secondary" onClick={onClose}>{t('close')}</Button>
                <Button
                    type="button"
                    variant="primary"
                    id="spray-records-download"
                    disabled={!summary || summary.records === 0}
                    onClick={() => window.location.assign(apiUrl(`/reports/spray-records?year=${year}&format=csv`))}
                >
                    {t('download')}
                </Button>
            </Modal.Footer>
        </Modal>
    );
}
