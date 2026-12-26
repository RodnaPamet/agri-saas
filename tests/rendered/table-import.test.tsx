/** «От таблица»: what the person sees of a table and what is sent (#3899). */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TableRead, TableRow } from '@/app-layer/usecases/table-read';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/tables',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { leaveFile } from '@/lib/assistant/waiting-file';
import { restoreViewport, setViewport } from './viewport';
import messages from '../../messages/en/app.json';
import { TableImportClient } from '@/app/t/[tenantSlug]/(app)/tables/TableImportClient';

const ready = (line: number, over: Partial<TableRow> = {}): TableRow => ({
    line,
    values: { day: '2026-06-05', amount: 10 + line, category: 'FUEL' },
    problems: [],
    hint: null,
    save: { key: `key-${line}`, row: { category: 'FUEL', amount: 10 + line, incurredOn: '2026-06-05' } },
    ...over,
});
const table = (over: Partial<TableRead> = {}): TableRead => ({
    kind: 'costs',
    headings: ['Дата', 'Сума', 'Вид'],
    columns: { day: 0, amount: 1, category: 2 },
    missing: [],
    asks: [],
    dayOrder: null,
    rows: [ready(2), ready(3)],
    leftOut: { totalRows: 0, personalColumns: 0, personalCells: 0 },
    ...over,
});

beforeEach(() => setViewport('desktop'));
afterEach(restoreViewport);

const sent: Array<{ url: string; body: unknown }> = [];
let answers: Array<{ status: number; body: unknown }> = [];

function answer(url: string, init?: RequestInit) {
    const { status, body } = answers.shift()!;
    const read = init?.body instanceof FormData ? JSON.parse(String(init.body.get('choices'))) : JSON.parse(String(init?.body));
    sent.push({ url, body: read });
    return Promise.resolve({
        ok: status < 400, status, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body),
    } as Response);
}

async function open(...next: typeof answers) {
    answers = next;
    render(<TableImportClient tenantSlug="acme" kinds={['stock', 'costs', 'fields']} />);
    const input = document.querySelector('input[type="file"]')!;
    await act(async () => {
        fireEvent.change(input, { target: { files: [new File(['Дата;Сума'], 'разходи.csv', { type: 'text/csv' })] } });
    });
}

const saveButton = () => screen.getByRole('button', { name: /^Save( \d+ rows?)?$/ });
const keys = (body: unknown) => (body as { rows: Array<{ key: string }> }).rows.map((row) => row.key);

beforeEach(() => {
    sent.length = 0;
    global.fetch = jest.fn((url, init) => answer(String(url), init)) as unknown as typeof fetch;
});

describe('«От таблица»', () => {
    it('shows what was understood, and saves the rows that are on', async () => {
        await open(
            { status: 200, body: table({ rows: [ready(2), ready(3, { hint: 'IN_COSTS' }), ready(4, { problems: ['AMOUNT_MISSING'], save: null })] }) },
            { status: 200, body: { rows: [{ key: 'key-2', result: 'saved' }] } },
        );
        expect(await screen.findByText(/To save: 1\. With a problem: 1\./)).toBeInTheDocument();
        expect(screen.getByText('No amount.')).toBeInTheDocument();
        // It is in the costs already: off, until the person says otherwise.
        expect(screen.getByRole('checkbox', { name: 'Save row 3' })).not.toBeChecked();
        expect(screen.queryByRole('checkbox', { name: 'Save row 4' })).toBeNull();

        fireEvent.click(saveButton());
        expect(await screen.findByText(/1 row is saved\./)).toBeInTheDocument();
        expect(sent[1].url).toBe('/api/t/acme/tables/save');
        expect(keys(sent[1].body)).toEqual(['key-2']);
        expect(screen.getByRole('link', { name: 'Open Expenses' })).toHaveAttribute('href', '/t/acme/grain/costs');
    });

    it('reads the same file again when the person answers', async () => {
        await open(
            { status: 200, body: table({ asks: ['DAY_ORDER'], rows: [ready(2, { problems: ['DAY_ORDER_UNCLEAR'], save: null })] }) },
            { status: 200, body: table({ asks: ['DAY_ORDER'], dayOrder: 'DMY' }) },
        );
        fireEvent.click(await screen.findByRole('radio', { name: '5 June (day/month)' }));
        await waitFor(() => expect(saveButton()).toBeEnabled());
        expect(sent.map(({ body }) => body)).toEqual([{}, { dayOrder: 'DMY' }]);
    });

    it('sends the rest again after a lost answer, and never a saved row', async () => {
        const rows = Array.from({ length: 30 }, (_, i) => ready(i + 2));
        await open(
            { status: 200, body: table({ rows }) },
            { status: 200, body: { rows: rows.slice(0, 25).map((row) => ({ key: row.save!.key, result: 'saved' })) } },
            { status: 502, body: {} },
            { status: 200, body: { rows: rows.slice(25).map((row) => ({ key: row.save!.key, result: 'already' })) } },
        );
        fireEvent.click(await screen.findByRole('button', { name: 'Save 30 rows' }));
        expect(await screen.findByText(/Saving stopped/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Save 5 rows' }));
        expect(await screen.findByText(/30 rows are saved\./)).toBeInTheDocument();
        expect(sent.slice(1).map(({ body }) => keys(body).length)).toEqual([25, 5, 5]);
        expect(keys(sent[3].body)).toEqual(keys(sent[2].body));
    });

    it('says why one row was refused, and its columns can no longer be moved', async () => {
        await open(
            { status: 200, body: table({ asks: ['DAY_ORDER'] }) },
            { status: 200, body: { rows: [{ key: 'key-2', result: 'saved' }, { key: 'key-3', result: 'refused', code: 'LOT_CODE_ALREADY_EXISTS' }] } },
        );
        fireEvent.click(await screen.findByRole('button', { name: 'Save 2 rows' }));
        const list = await screen.findByTestId('table-import-rows');
        expect(await within(list).findByText(messages.errors.LOT_CODE_ALREADY_EXISTS)).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: '5 June (day/month)' })).toBeDisabled();
    });

    it('reads the file the assistant left for it', async () => {
        window.history.pushState({}, '', '/t/acme/tables');
        answers = [{ status: 200, body: table() }];
        leaveFile('table', '/t/acme/tables', new File(['Дата;Сума'], 'от асистента.csv', { type: 'text/csv' }));
        render(<TableImportClient tenantSlug="acme" kinds={['costs']} />);
        expect(await screen.findByText('от асистента.csv')).toBeInTheDocument();
        expect(sent.map(({ url }) => url)).toEqual(['/api/t/acme/tables/read']);
    });

    it('gives the server\'s own reason for a file that is no table', async () => {
        await open({ status: 400, body: { error: { code: 'TABLE_NOT_READABLE', message: 'Този файл не е таблица.' } } });
        expect(await screen.findByText('Този файл не е таблица.')).toBeInTheDocument();
    });
});
