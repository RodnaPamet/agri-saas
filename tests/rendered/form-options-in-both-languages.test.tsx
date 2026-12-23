/**
 * The task form, the machine forms and the billing log offer words in the
 * viewer's language (#3855).
 */
import * as React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AddTaskLinkSchema } from '@/lib/schemas';
import { FARM_TASK_TYPES } from '@/lib/agriculture/farm-task-types';
import { message, setTestLocale, type TestLocale } from '../helpers/bilingual-intl';
import { restoreViewport, setViewport } from './viewport';

jest.mock('next-intl', () =>
    (require('../helpers/bilingual-intl') as typeof import('../helpers/bilingual-intl')).bilingualIntl(),
);
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (path: string) => `/api/t/acme${path}`,
    useTenantContext: () => ({ tenantSlug: 'acme', permissions: { canWrite: true } }),
    useTenantHref: () => (path: string) => `/t/acme${path}`,
}));
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: () => ({ data: [], error: undefined, isLoading: false, mutate: jest.fn() }),
}));
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/assets',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { NewTaskFields } from '@/components/tasks/_form/NewTaskFields';
import { NewAssetFields } from '@/app/t/[tenantSlug]/(app)/assets/_form/NewAssetFields';
import { EditAssetFields } from '@/app/t/[tenantSlug]/(app)/assets/_form/EditAssetFields';
import { BillingEventLog } from '@/app/t/[tenantSlug]/(app)/admin/billing/BillingEventLog';

beforeEach(() => {
    setViewport('desktop');
    global.fetch = jest.fn(() =>
        Promise.resolve({ ok: true, json: () => Promise.resolve([]) }),
    ) as unknown as typeof fetch;
});
afterEach(() => {
    restoreViewport();
    setTestLocale('en');
});

function show(locale: TestLocale, node: React.ReactNode) {
    setTestLocale(locale);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <TooltipProvider>{node}</TooltipProvider>
        </QueryClientProvider>,
    );
}

/** Sorted: the combobox moves the selected choice to the top of its list. */
async function optionsOf(id: string): Promise<string[]> {
    const user = userEvent.setup();
    await user.click(document.getElementById(id)!);
    const found = (await screen.findAllByRole('option')).map((o) => o.textContent ?? '').sort();
    await user.keyboard('{Escape}');
    return found;
}

/** One double for three form hooks, so it is typed to fit whichever prop asks. */
function form(fields: Record<string, unknown>, over: Record<string, unknown> = {}): never {
    return {
        fields,
        setField: jest.fn(),
        touchField: jest.fn(),
        fieldError: () => undefined,
        pendingLinks: [],
        linkEntityType: 'ASSET',
        linkEntityId: '',
        setLinkEntityType: jest.fn(),
        setLinkEntityId: jest.fn(),
        addPendingLink: jest.fn(),
        removePendingLink: jest.fn(),
        validationMessage: '',
        submitting: false,
        error: null,
        canSubmit: true,
        submit: jest.fn(),
        isDirty: false,
        ...over,
    } as never;
}

const TASK = {
    title: '', description: '', type: 'TASK', severity: 'MEDIUM', priority: 'P2', dueAt: '', assigneeUserId: '',
};
const ASSET = {
    name: '', type: 'TRACTOR', status: 'IN_MAINTENANCE', criticality: 'HIGH', ownerUserId: '', location: '',
    manufacturer: '', model: '', serialNumber: '', year: undefined, purchaseDate: '', purchaseCost: undefined,
};

describe('the task form', () => {
    it.each<[TestLocale, Record<string, string[]>]>([
        ['en', {
            'task-type-select': ['Task', 'Improvement'],
            'task-severity-select': ['Info', 'Low', 'Medium', 'High', 'Critical'],
            'task-priority-select': ['Urgent', 'High', 'Normal', 'Low'],
        }],
        ['bg', {
            'task-type-select': ['Задача', 'Подобрение'],
            'task-severity-select': ['Информация', 'Ниска', 'Средна', 'Висока', 'Критична'],
            'task-priority-select': ['Спешен', 'Висок', 'Нормален', 'Нисък'],
        }],
    ])('offers its choices in %s', async (locale, expected) => {
        show(locale, <NewTaskFields form={form(TASK)} tenantSlug="acme" />);
        for (const [id, words] of Object.entries(expected)) {
            expect(await optionsOf(id)).toEqual([...words].sort());
        }
    });

    it('names a linked block in Bulgarian, not by its enum value', async () => {
        show(
            'bg',
            <NewTaskFields
                form={form(TASK, { pendingLinks: [{ entityType: 'LOCATION', entityId: 'loc1' }] })}
                tenantSlug="acme"
            />,
        );
        expect(document.getElementById('pending-links-list')).toHaveTextContent('Блок');
        expect(await optionsOf('link-entity-type')).toContain('Парцел');
    });
});

describe('the machine forms', () => {
    const labels = { name: 'n', type: 't', owner: 'o', location: 'l' };
    const words: Record<TestLocale, { criticality: string[]; status: string[] }> = {
        en: { criticality: ['Low', 'Medium', 'High'], status: ['Active', 'In maintenance', 'Retired'] },
        bg: { criticality: ['Ниска', 'Средна', 'Висока'], status: ['Активен', 'В поддръжка', 'Изведен от употреба'] },
    };

    it.each<TestLocale>(['en', 'bg'])('create, in %s', async (locale) => {
        show(locale, <NewAssetFields form={form(ASSET)} labels={labels} tenantSlug="acme" />);
        expect(document.getElementById('asset-status-select')).toHaveTextContent(words[locale].status[1]);
        expect(await optionsOf('asset-criticality-select')).toEqual([...words[locale].criticality].sort());
        expect(await optionsOf('asset-status-select')).toEqual([...words[locale].status].sort());
    });

    it.each<TestLocale>(['en', 'bg'])('edit shows the saved choices, in %s', (locale) => {
        show(locale, <EditAssetFields form={form(ASSET)} tenantSlug="acme" />);
        expect(document.body).toHaveTextContent(words[locale].status[1]);
        expect(document.body).toHaveTextContent(words[locale].criticality[2]);
    });
});

it.each<[TestLocale, string[]]>([
    ['en', ['Event', 'Time', 'Payment failed']],
    ['bg', ['Събитие', 'Дата и час', 'Неуспешно плащане']],
])('the billing log in %s', (locale, words) => {
    show(
        locale,
        <BillingEventLog
            events={[
                { id: '1', type: 'invoice.payment_failed', stripeEventId: 'evt_1', createdAt: '2026-04-16T08:00:00Z' },
                { id: '2', type: 'customer.created', stripeEventId: 'evt_2', createdAt: '2026-04-16T08:00:00Z' },
            ]}
        />,
    );
    for (const word of words) expect(document.body).toHaveTextContent(word);
    // An event we have no words for keeps Stripe's own name.
    expect(document.body).toHaveTextContent('customer.created');
});

describe('every offered value has a word in both languages', () => {
    const cases = [
        ...AddTaskLinkSchema.shape.entityType.options.map((v) => `taskEnums.entityType.${v}`),
        ...FARM_TASK_TYPES.map((ty) => `taskEnums.farmTaskType.${ty.key}`),
    ];
    it.each(cases)('%s', (key) => {
        expect(message('en', key)).toBeTruthy();
        expect(message('bg', key)).toMatch(/[а-я]/i);
    });
});
