'use client';

/**
 * «От таблица» (#3899): choose a file, see what was understood of it, put
 * right what was not, and save the rows that are switched on.
 */
import { useEffect, useMemo } from 'react';
import { useTranslations } from 'next-intl';
import { ListPageShell } from '@/components/layout/ListPageShell';
import { PageHeader } from '@/components/layout/PageHeader';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { FileUpload } from '@/components/ui/file-upload';
import { InlineNotice } from '@/components/ui/inline-notice';
import { ProgressBar } from '@/components/ui/progress-bar';
import { createColumns, DataTable } from '@/components/ui/table';
import type { TableRow } from '@/app-layer/usecases/table-read';
import { takeFile, WAITING_FILE_EVENT } from '@/lib/assistant/waiting-file';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { useNumberFormat } from '@/lib/i18n/use-number-format';
import { TABLE_FIELDS, type TableKind } from '@/lib/tables/columns';
import { TableChoices } from './TableChoices';
import { isDone, useTableImport } from './use-table-import';

const MAX_MB = 5;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PLACES: Record<TableKind, string> = { stock: '/inventory', costs: '/grain/costs', fields: '/locations' };

export function TableImportClient({ tenantSlug, kinds }: { tenantSlug: string; kinds: TableKind[] }) {
    const t = useTranslations('tables');
    const refusals = useTranslations('errors');
    const { formatDate } = useDateFormat();
    const { formatDecimal } = useNumberFormat();
    const text = useMemo(() => ({ unsaved: t('saveFailed'), unread: t('readFailed') }), [t]);
    const table = useTableImport(tenantSlug, text);
    const { table: read, results, off, busy, waiting, choose } = table;

    // A file from the assistant's paperclip. Never over a table being saved.
    const saving = busy === 'saving';
    useEffect(() => {
        if (saving) return;
        const take = () => {
            const given = takeFile('table');
            if (given) choose(given);
        };
        take();
        window.addEventListener(WAITING_FILE_EVENT, take);
        return () => window.removeEventListener(WAITING_FILE_EVENT, take);
    }, [choose, saving]);
    const saved = [...results.values()].filter(isDone).length;
    const withProblems = read?.rows.filter((row) => row.problems.length > 0).length ?? 0;
    // Once a row is in the books, reading the table another way would record it again.
    const locked = busy === 'saving' || results.size > 0;

    const columns = useMemo(() => {
        if (!read) return [];
        const shown = Object.keys(TABLE_FIELDS[read.kind]).filter(
            (field) => field in read.columns || read.rows.some((row) => row.values[field] !== undefined),
        );
        const value = (row: TableRow, field: string) => {
            const said = row.values[field];
            if (said === undefined) return '';
            if (typeof said === 'number') return formatDecimal(said, 4);
            if (DAY.test(said)) return formatDate(said);
            if (field === 'category' && t.has(`categories.${said}`)) return t(`categories.${said}`);
            return field === 'unit' && t.has(`units.${said}`) ? t(`units.${said}`) : said;
        };
        return createColumns<TableRow>([
            {
                id: 'on',
                header: t('save'),
                enableSorting: false,
                cell: ({ row: { original: row } }) =>
                    row.save && !isDone(results.get(row.save.key)) ? (
                        <Checkbox
                            checked={!off.has(row.line)}
                            disabled={busy !== null}
                            onCheckedChange={() => table.toggle(row.line)}
                            aria-label={t('rowSwitch', { line: row.line })}
                        />
                    ) : null,
                meta: { mobileCard: { slot: 'actions' } },
            },
            {
                accessorKey: 'line',
                header: t('line'),
                cell: ({ row }) => <span className="text-sm tabular-nums text-content-muted">{row.original.line}</span>,
                meta: { mobileCard: { slot: 'title' } },
            },
            {
                id: 'state',
                header: t('state'),
                enableSorting: false,
                cell: ({ row: { original: row } }) => {
                    const result = row.save ? results.get(row.save.key) : undefined;
                    if (result?.result === 'refused') {
                        return <span className="text-sm text-content-error">{result.code && refusals.has(result.code) ? refusals(result.code) : t('refused')}</span>;
                    }
                    if (result) return <span className="text-sm text-content-success">{t(`results.${result.result}`)}</span>;
                    if (row.problems.length > 0) {
                        return <span className="text-sm text-content-error">{row.problems.map((problem) => t(`problems.${problem}`)).join(' ')}</span>;
                    }
                    return <span className="text-sm text-content-muted">{row.hint ? t(`hints.${row.hint}`) : t('ready')}</span>;
                },
                meta: { mobileCard: { slot: 'meta', label: t('state') } },
            },
            ...shown.map((field) => ({
                id: field,
                header: t(`fields.${field}`),
                enableSorting: false,
                cell: ({ row }: { row: { original: TableRow } }) => <span className="text-sm">{value(row.original, field)}</span>,
                meta: { mobileCard: { slot: 'meta' as const, label: t(`fields.${field}`) } },
            })),
        ]);
    }, [read, results, off, busy, table, t, refusals, formatDate, formatDecimal]);

    const chooser = (
        <FileUpload
            accept="any"
            variant="plain"
            className="h-32 rounded-lg border border-border-subtle"
            content={t('chooseFile')}
            accessibilityLabel={t('chooseFile')}
            maxFileSizeMB={MAX_MB}
            onChange={({ file }: { file: File }) => table.choose(file)}
        />
    );

    return (
        <ListPageShell className="animate-fadeIn gap-section">
            <ListPageShell.Header className="space-y-default">
                <PageHeader
                    breadcrumbs={[{ label: t('breadcrumbDashboard'), href: `/t/${tenantSlug}/dashboard` }, { label: t('title') }]}
                    back={{ smart: true }}
                    title={t('title')}
                    description={t('description')}
                    actions={read && (
                        <Button
                            variant="primary"
                            id="save-table-btn"
                            loading={busy === 'saving'}
                            disabled={waiting.length === 0 || busy !== null}
                            onClick={() => void table.save()}
                        >
                            {t('saveRows', { count: waiting.length })}
                        </Button>
                    )}
                />
                <Card as="section" density="compact" className="space-y-default">
                    {table.error && <InlineNotice variant="error">{table.error}</InlineNotice>}
                    {!read && chooser}
                    {!read && <p className="text-sm text-content-muted">{busy === 'reading' ? t('reading') : t('chooseHint')}</p>}
                    {read && (
                        <>
                            <div className="flex flex-wrap items-center justify-between gap-tight">
                                <p className="min-w-0 break-words text-sm font-semibold">{table.file?.name}</p>
                                <p role="status" className="text-sm text-content-muted">
                                    {busy === 'reading'
                                        ? t('reading')
                                        : t('summary', { rows: read.rows.length, ready: waiting.length, problems: withProblems, saved })}
                                </p>
                            </div>
                            {busy === 'saving' && <ProgressBar value={saved} max={saved + waiting.length} aria-label={t('saving')} />}
                            <TableChoices read={read} kinds={kinds} category={table.choices.category} disabled={locked || busy !== null} onChange={table.change} />
                            <LeftOut of={read.leftOut} />
                            {saved > 0 && waiting.length === 0 && (
                                <InlineNotice variant="success">
                                    {t('done', { count: saved })}{' '}
                                    <a className="underline" href={`/t/${tenantSlug}${PLACES[read.kind]}`}>{t(`open.${read.kind}`)}</a>
                                </InlineNotice>
                            )}
                            <details>
                                <summary className="cursor-pointer text-sm text-content-muted">{t('anotherFile')}</summary>
                                <div className="pt-2">{busy === null && chooser}</div>
                            </details>
                        </>
                    )}
                </Card>
            </ListPageShell.Header>
            <ListPageShell.Body>
                {read && (
                    <DataTable
                        fillBody
                        selectionEnabled={false}
                        mobileFallback="card"
                        data-testid="table-import-rows"
                        data={read.rows}
                        columns={columns}
                        getRowId={(row) => String(row.line)}
                    />
                )}
            </ListPageShell.Body>
        </ListPageShell>
    );
}

/** What of the file is in none of the rows, so nobody looks for it. */
function LeftOut({ of }: { of: { totalRows: number; personalColumns: number; personalCells: number } }) {
    const t = useTranslations('tables.leftOut');
    if (of.totalRows + of.personalColumns + of.personalCells === 0) return null;
    return (
        <InlineNotice variant="info">
            {[
                of.totalRows > 0 && t('totals', { count: of.totalRows }),
                of.personalColumns + of.personalCells > 0 && t('personal'),
            ].filter(Boolean).join(' ')}
        </InlineNotice>
    );
}
