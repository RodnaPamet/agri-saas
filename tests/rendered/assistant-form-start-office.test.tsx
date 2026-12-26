/**
 * The farm's papers open filled from what the assistant prepared (#3891):
 * leases, land owners and properties, blocks, products, the farm's details,
 * invitations, certificates, documents, articles, ЕПОРД notices, payments of
 * rent, diary entries and the farm's public page.
 *
 * Each page keeps its form in its own way, so each is checked on its own: the
 * said values are there with the line that says who filled them, what was not
 * said stays as it was, and nothing is saved by opening.
 */
import * as React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { toast } from 'sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { writeFormStart } from '@/lib/assistant/form-start';
import { saidAsHtml } from '@/lib/assistant/said-as-html';
import { readCatalogue } from '../helpers/catalogue';
import { restoreViewport, setViewport } from './viewport';

const mockRouter = {
    push: jest.fn(),
    replace: jest.fn(),
    back: jest.fn(),
    forward: jest.fn(),
    refresh: jest.fn(),
    prefetch: jest.fn(),
};
// sanitize-html is ESM and jest cannot parse it; the diary page reaches it.
jest.mock('@/lib/security/sanitize', () => ({
    sanitizePlainText: (v: string) => v,
    sanitizeRichTextHtml: (v: string) => v,
}));

const mockParams: Record<string, string> = { tenantSlug: 'acme' };
jest.mock('next/navigation', () => ({
    useRouter: () => mockRouter,
    usePathname: () => window.location.pathname,
    useSearchParams: () => new URLSearchParams(),
    useParams: () => mockParams,
}));

jest.mock('@/lib/tenant-context-provider', () => {
    const apiUrl = (p: string) => `/api/t/acme${p}`;
    const href = (p: string) => `/t/acme${p}`;
    const context = {
        tenantName: 'Acme Farms',
        tenantSlug: 'acme',
        currencySymbol: '€',
        permissions: { canWrite: true, canAdmin: true },
        availableModules: [],
        isPlatformTenant: false,
    };
    return {
        useTenantApiUrl: () => apiUrl,
        useTenantHref: () => href,
        useTenantContext: () => context,
        usePermissions: () => ({ reports: { export: false } }),
    };
});

import AdminMembersPage from '@/app/t/[tenantSlug]/(app)/admin/members/page';
import AdminFarmProfilePage from '@/app/t/[tenantSlug]/(app)/admin/farm-profile/page';
import { EvidenceClient } from '@/app/t/[tenantSlug]/(app)/evidence/EvidenceClient';
import { InventoryClient } from '@/app/t/[tenantSlug]/(app)/inventory/InventoryClient';
import { EpordClient } from '@/app/t/[tenantSlug]/(app)/journal/epord/EpordClient';
import { NewArticleModal } from '@/app/t/[tenantSlug]/(app)/knowledge/NewArticleModal';
import JournalDetailPage from '@/app/t/[tenantSlug]/(app)/journal/[id]/page';
import { PublicProfileClient } from '@/app/t/[tenantSlug]/(app)/admin/public-profile/PublicProfileClient';
import { LocationsClient } from '@/app/t/[tenantSlug]/(app)/locations/LocationsClient';
import { OwnersClient } from '@/app/t/[tenantSlug]/(app)/rent/owners/OwnersClient';
import { RentClient } from '@/app/t/[tenantSlug]/(app)/rent/RentClient';

const EN = readCatalogue('en');
const NOTICE = 'filled-by-assistant';

const LEASE = {
    id: 'lease-1',
    parcelId: 'parcel-1',
    lessorName: 'Наемодател Едно',
    lessorEik: null,
    kind: 'ARENDA',
    rentAmount: '45',
    rentUnit: '€/дка',
    startDate: '2025-10-01T00:00:00.000Z',
    endDate: '2030-09-30T00:00:00.000Z',
    documentRef: 'акт 12',
    notes: null,
    paidPerPerson: false,
    parcel: { id: 'parcel-1', name: 'Нива 1', areaHa: '10', location: { id: 'block-1', name: 'Горен блок' } },
};
const OWNER = {
    id: 'owner-1',
    fullName: 'Собственик Едно',
    address: 'с. Примерно',
    phone: null,
    notes: null,
    deceasedAt: null,
    possibleDuplicateOf: [],
    shares: [],
    heirs: [],
    heirOf: [],
};
const ROLL = {
    totalLeasedDca: 0,
    totals: [],
    activeLeaseCount: 0,
    lessorCount: 0,
    seasonYear: 2025,
    truncated: false,
    leaseCap: 1000,
    byLessor: [],
    expiringSoon: [],
};
const PARCEL_OPTIONS = {
    parcels: [
        { id: 'parcel-1', name: 'Нива 1', locationId: 'block-1', locationName: 'Горен блок' },
        { id: 'parcel-7', name: 'Нива 7', locationId: 'block-1', locationName: 'Горен блок' },
    ],
};

/** What each address answers; anything else is an empty list. */
let answers: Record<string, unknown> = {};
/** Set to make the reads of one address fail. */
let failing: string | null = null;
const originalFetch = global.fetch;

const writes = () =>
    (global.fetch as jest.Mock).mock.calls
        .map(([url, init]) => ({
            url: String(url),
            method: (init as RequestInit | undefined)?.method ?? 'GET',
            body: (init as RequestInit | undefined)?.body,
        }))
        .filter((request) => request.method !== 'GET');

function open(path: string, page: React.ReactElement, draft: Record<string, unknown>) {
    window.history.replaceState({}, '', `/t/acme${path}`);
    writeFormStart('acme', { web: path, ...draft } as Parameters<typeof writeFormStart>[1]);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    return render(
        <QueryClientProvider client={client}>
            <TooltipProvider>{page}</TooltipProvider>
        </QueryClientProvider>,
    );
}

const field = (id: string) => {
    const found = document.getElementById(id);
    if (!(found instanceof HTMLInputElement || found instanceof HTMLTextAreaElement)) {
        throw new Error(`No field #${id} on the page`);
    }
    return found;
};
const form = (id: string) => document.getElementById(id) as HTMLElement;

const rent = (canWrite = true) => <RentClient tenantSlug="acme" permissions={{ canWrite }} />;

beforeEach(() => {
    setViewport('desktop');
    window.sessionStorage.clear();
    failing = null;
    answers = {
        '/leases': { leases: [LEASE] },
        '/leases/parcel-options': PARCEL_OPTIONS,
        '/reports/rent-roll': ROLL,
        '/arenda/owners': { owners: [OWNER] },
        '/arenda/properties': { properties: [] },
        '/inventory/lots': { items: [], pageInfo: { nextCursor: null, hasNextPage: false } },
        '/units': [{ id: 'unit-l', key: 'litre', name: 'Литър', symbol: 'л', measure: 'VOLUME' }],
    };
    global.fetch = jest.fn(async (url: RequestInfo | URL) => {
        const path = String(url).split('?')[0].replace('/api/t/acme', '');
        const ok = path !== failing;
        return { ok, status: ok ? 200 : 500, json: async () => answers[path] ?? [] };
    }) as unknown as typeof fetch;
});

afterEach(() => {
    global.fetch = originalFetch;
    restoreViewport();
    jest.restoreAllMocks();
    window.history.replaceState({}, '', '/');
});

describe('a lease', () => {
    it('opens new, with its field chosen', async () => {
        open('/rent', rent(), {
            form: 'lease',
            chosenParcel: { id: 'parcel-7', label: 'Нива 7' },
            lessorName: 'Наемодател Две',
            rentAmount: 50,
        });

        expect(await screen.findByTestId(NOTICE)).toHaveTextContent(EN.common.filledByAssistant);
        expect(field('lease-lessor-input')).toHaveValue('Наемодател Две');
        expect(field('lease-rent-input').value).toBe('50');
        await waitFor(() => expect(form('lease-form')).toHaveTextContent('Нива 7'));
        expect(writes()).toEqual([]);
    });

    it('changes only the rent that was said, and saves the rest as it was', async () => {
        const user = userEvent.setup();
        open('/rent', rent(), {
            form: 'lease',
            record: { id: 'lease-1', label: 'Нива 1' },
            rentAmount: 55,
        });

        await screen.findByTestId(NOTICE);
        expect(field('lease-lessor-input')).toHaveValue('Наемодател Едно');
        expect(field('lease-rent-input').value).toBe('55');

        await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: EN.common.save }));
        await waitFor(() => expect(writes()).toHaveLength(1));
        const [{ url, method, body }] = writes();
        expect(`${method} ${url}`).toBe('PATCH /api/t/acme/leases/lease-1');
        const sent = JSON.parse(String(body)) as Record<string, unknown>;
        expect(sent).toMatchObject({ lessorName: 'Наемодател Едно', documentRef: 'акт 12' });
        expect(Number(sent.rentAmount)).toBe(55);
        expect(String(sent.startDate)).toContain('2025-10-01');
        expect(String(sent.endDate)).toContain('2030-09-30');
    });

    it('opens nothing for someone who may not write', async () => {
        open('/rent', rent(false), { form: 'lease', lessorName: 'Наемодател Две' });
        await screen.findAllByText('Нива 1');
        expect(form('lease-form')).toBeNull();
    });
});

describe('a payment of rent', () => {
    it('opens its lease with the payment written, and records it only when added', async () => {
        const user = userEvent.setup();
        answers['/leases/lease-1/payments'] = { payments: [] };
        open('/rent', rent(), {
            form: 'rent_payment',
            chosenLease: { id: 'lease-1', label: 'Наемодател Едно' },
            seasonYear: 2025,
            amountPaid: 450,
        });

        expect(await screen.findByTestId(NOTICE)).toBeInTheDocument();
        await waitFor(() => expect(field('lease-payment-amount')).toHaveValue('450'));
        expect(field('lease-payment-season')).toHaveValue('2025');
        expect(field('lease-lessor-input')).toHaveValue('Наемодател Едно');
        expect(writes()).toEqual([]);

        await user.click(form('add-lease-payment-btn'));
        await waitFor(() => expect(writes()).toHaveLength(1));
        const [{ url, method, body }] = writes();
        expect(`${method} ${url}`).toBe('POST /api/t/acme/leases/lease-1/payments');
        expect(JSON.parse(String(body))).toEqual({ seasonYear: 2025, amountPaid: 450, unit: '€/дка' });
        await waitFor(() => expect(screen.queryByTestId(NOTICE)).toBeNull());
    });
});

describe('the land register', () => {
    it('opens a new person, with the day they died kept as it was said', async () => {
        const user = userEvent.setup();
        open('/rent/owners', <OwnersClient canWrite />, {
            form: 'land_owner',
            fullName: 'Собственик Две',
            deceasedAt: '2024-03-05',
        });

        await screen.findByTestId(NOTICE);
        expect(field('land-owner-name')).toHaveValue('Собственик Две');
        await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: EN.common.save }));
        await waitFor(() => expect(writes()).toHaveLength(1));
        expect(JSON.parse(String(writes()[0].body))).toMatchObject({
            fullName: 'Собственик Две',
            deceasedAt: '2024-03-05',
        });
    });

    it('corrects a person who is in the register', async () => {
        open('/rent/owners', <OwnersClient canWrite />, {
            form: 'land_owner',
            record: { id: 'owner-1', label: 'Собственик Едно' },
            phone: '0000 000 000',
        });

        await screen.findByTestId(NOTICE);
        expect(field('land-owner-name')).toHaveValue('Собственик Едно');
        expect(field('land-owner-address')).toHaveValue('с. Примерно');
        expect(field('land-owner-phone')).toHaveValue('0000 000 000');
    });

    it('opens a new property', async () => {
        open('/rent/owners', <OwnersClient canWrite />, {
            form: 'land_property',
            cadastralId: '00000.1.2',
            areaDca: 12.5,
            chosenParcel: { id: 'parcel-7', label: 'Нива 7' },
        });

        await screen.findByTestId(NOTICE);
        expect(field('land-property-ki')).toHaveValue('00000.1.2');
        expect(field('land-property-area').value).toBe('12.5');
        await waitFor(() => expect(form('land-property-form')).toHaveTextContent('Нива 7'));
        expect(writes()).toEqual([]);
    });
});

it('opens a new block by its name, and forgets the name when it is cancelled', async () => {
    const user = userEvent.setup();
    open('/locations', <LocationsClient tenantSlug="acme" />, { form: 'block', name: 'Долен блок' });

    await screen.findByTestId(NOTICE);
    const name = () => within(form('new-location-form')).getByRole('textbox');
    expect(name()).toHaveValue('Долен блок');
    expect(writes()).toEqual([]);

    await user.click(within(form('new-location-form')).getByRole('button', { name: EN.common.cancel }));
    await waitFor(() => expect(form('new-location-form')).toBeNull());
    await user.click(screen.getAllByRole('button', { name: EN.locations.newLocation })[0]);
    await waitFor(() => expect(form('new-location-form')).not.toBeNull());
    expect(name()).toHaveValue('');
    expect(screen.queryByTestId(NOTICE)).toBeNull();
});

it('opens a new product with its unit and its warning level', async () => {
    open('/inventory', <InventoryClient tenantSlug="acme" />, {
        form: 'product',
        name: 'Препарат Едно',
        category: 'FERTILIZER',
        chosenUnit: { id: 'unit-l', label: 'л' },
        reorderLevel: 20,
    });

    await screen.findByTestId(NOTICE);
    const product = within(form('new-product-form'));
    expect(product.getByDisplayValue('Препарат Едно')).toBeInTheDocument();
    expect(product.getByDisplayValue('20')).toBeInTheDocument();
    await waitFor(() => expect(form('new-product-form')).toHaveTextContent('Литър'));
    expect(writes()).toEqual([]);
});

describe("the farm's details", () => {
    const SAVED = {
        producerName: 'Примерна ферма',
        urn: '000000',
        address: 'Стар адрес',
        sizeHa: 100,
        grainProduced: ['пшеница'],
    };

    it('takes what was said over the saved details, and sends the rest with it', async () => {
        const user = userEvent.setup();
        answers['/admin/farm-profile'] = SAVED;
        open('/admin/farm-profile', <AdminFarmProfilePage />, {
            form: 'farm_details',
            address: 'Нов адрес',
            sizeDca: 1250,
        });

        await screen.findByTestId(NOTICE);
        // Said in decares, kept in hectares.
        expect(screen.getByDisplayValue('125')).toBeInTheDocument();
        expect(screen.getByDisplayValue('Нов адрес')).toBeInTheDocument();
        expect(screen.queryByDisplayValue('Стар адрес')).toBeNull();

        await user.click(document.getElementById('farm-profile-save-btn') as HTMLElement);
        await waitFor(() => expect(writes()).toHaveLength(1));
        expect(JSON.parse(String(writes()[0].body))).toMatchObject({
            producerName: 'Примерна ферма',
            address: 'Нов адрес',
            sizeHa: 125,
            grainProduced: ['пшеница'],
        });
    });

    it('fills nothing while the saved details could not be read', async () => {
        // Saving sends the whole form: over an empty one it would erase the farm.
        failing = '/admin/farm-profile';
        open('/admin/farm-profile', <AdminFarmProfilePage />, { form: 'farm_details', address: 'Нов адрес' });

        await waitFor(() => expect(document.getElementById('farm-profile-save-btn')).not.toBeNull());
        expect(screen.queryByDisplayValue('Нов адрес')).toBeNull();
        expect(screen.queryByTestId(NOTICE)).toBeNull();
    });
});

describe('the people of the farm', () => {
    const MEMBER = {
        id: 'membership-1',
        userId: 'user-9',
        role: 'EDITOR',
        status: 'ACTIVE',
        createdAt: '2026-01-10T00:00:00.000Z',
        user: { id: 'user-9', name: 'Член Едно', email: 'member@example.com' },
        applicatorCertNo: 'СТАР-1',
        agronomistName: 'Агроном Едно',
        agronomistCertNo: null,
    };
    beforeEach(() => {
        answers['/admin/members'] = [MEMBER];
    });

    it('opens an invitation with its address and role, and sends nothing', async () => {
        open('/admin/members', <AdminMembersPage />, {
            form: 'member_invite',
            email: 'new@example.com',
            role: 'MECHANISATOR',
        });

        await screen.findByTestId(NOTICE);
        expect(field('invite-email-input')).toHaveValue('new@example.com');
        expect(document.getElementById('invite-role-select')).toHaveTextContent(EN.authEnums.role.MECHANISATOR);
        expect(writes()).toEqual([]);
    });

    it('puts a said certificate over the saved one and keeps the rest', async () => {
        open('/admin/members', <AdminMembersPage />, {
            form: 'member_certificates',
            chosenMember: { id: 'user-9', label: 'Едно' },
            applicatorCertNo: 'НОВ-2',
        });

        await screen.findByTestId(NOTICE);
        expect(field('cert-applicator-input')).toHaveValue('НОВ-2');
        expect(field('cert-agronomist-name-input')).toHaveValue('Агроном Едно');
        expect(writes()).toEqual([]);
    });

    it('says so when the person is no longer in the farm', async () => {
        const refused = jest.spyOn(toast, 'error').mockReturnValue('toast');
        answers['/admin/members'] = [{ ...MEMBER, status: 'REMOVED' }];
        open('/admin/members', <AdminMembersPage />, {
            form: 'member_certificates',
            chosenMember: { id: 'user-9', label: 'Едно' },
            applicatorCertNo: 'НОВ-2',
        });

        await waitFor(() => expect(refused).toHaveBeenCalled());
        expect(refused.mock.calls[0][0]).toBe(EN.common.startRecordMissing);
        expect(document.getElementById('cert-applicator-input')).toBeNull();
    });
});

describe('a document', () => {
    const DOCUMENT = {
        id: 'evidence-1',
        title: 'Протокол стар',
        content: 'Старо описание',
        type: 'FILE',
        status: 'DRAFT',
        ownerUserId: null,
        practice: null,
        folder: 'Протоколи',
        retentionUntil: '2027-01-31T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z',
    };
    const page = (
        <EvidenceClient
            initialEvidence={[]}
            tenantSlug="acme"
            permissions={{ canRead: true, canWrite: true, canAdmin: true, canAudit: false, canExport: true }}
            translations={{} as React.ComponentProps<typeof EvidenceClient>['translations']}
        />
    );

    it('opens with only the said change in it, and saves the rest as it was', async () => {
        const user = userEvent.setup();
        // Not in the loaded list: read on its own.
        answers['/evidence/evidence-1'] = DOCUMENT;
        open('/evidence', page, {
            form: 'evidence',
            record: { id: 'evidence-1', label: 'протокола' },
            title: 'Протокол нов',
        });

        await screen.findByTestId(NOTICE);
        expect(field('edit-evidence-title-input')).toHaveValue('Протокол нов');
        expect(field('edit-evidence-description')).toHaveValue('Старо описание');
        expect(writes()).toEqual([]);

        await user.click(document.getElementById('edit-evidence-submit-btn') as HTMLElement);
        await waitFor(() => expect(writes()).toHaveLength(1));
        const [{ url, method, body }] = writes();
        expect(`${method} ${url}`).toBe('PUT /api/t/acme/evidence/evidence-1');
        expect(JSON.parse(String(body))).toMatchObject({ title: 'Протокол нов', content: 'Старо описание' });
        await waitFor(() => expect(document.getElementById('edit-evidence-title-input')).toBeNull());
    });

    it('sends a new keeping date, because it differs from the saved one', async () => {
        const user = userEvent.setup();
        answers['/evidence/evidence-1'] = DOCUMENT;
        open('/evidence', page, {
            form: 'evidence',
            record: { id: 'evidence-1', label: 'протокола' },
            retentionUntil: '2030-12-31',
        });

        await screen.findByTestId(NOTICE);
        await user.click(document.getElementById('edit-evidence-submit-btn') as HTMLElement);
        await waitFor(() => expect(writes()).toHaveLength(2));
        expect(String(writes()[1].url)).toContain('/evidence/evidence-1/retention');
        expect(String(writes()[1].body)).toContain('2030-12-31');
    });
});

describe('an article', () => {
    it('opens with what was said', async () => {
        open('/knowledge', <NewArticleModal trigger={<button type="button">New</button>} />, {
            form: 'article',
            title: 'Плевели в пшеницата',
            summary: 'Какво видяхме',
            content: 'Първи ред',
        });

        await screen.findByTestId(NOTICE);
        expect(field('article-title-input')).toHaveValue('Плевели в пшеницата');
        expect(field('article-summary-input')).toHaveValue('Какво видяхме');
        expect(writes()).toEqual([]);
    });

    it('keeps what was said as text, never as markup', () => {
        expect(saidAsHtml('Едно <b>две</b>\nтри\n\nчетири')).toBe(
            '<p>Едно &lt;b&gt;две&lt;/b&gt;<br>три</p><p>четири</p>',
        );
    });

    it('leaves the text empty when none was said', () => {
        expect(saidAsHtml('  ')).toBe('');
    });
});

describe("a beekeepers' notice", () => {
    const page = (canWrite: boolean) => <EpordClient initialNotices={[]} canWrite={canWrite} />;
    const SAID = { form: 'epord', sprayDay: '2027-05-04', fromHour: 5, toHour: 9, productName: 'Синтпрод', dosePerDka: 7.5 };

    it('opens with the spraying, and leaves the parcels to the person', async () => {
        open('/journal/epord', page(true), SAID);

        await screen.findByTestId(NOTICE);
        expect(field('epord-product-0')).toHaveValue('Синтпрод');
        expect(field('epord-dose-0').value).toBe('7.5');
        expect(document.getElementById('epord-from')).toHaveTextContent('05:00');
        expect(document.getElementById('epord-to')).toHaveTextContent('09:00');
        expect(document.getElementById('epord-submit')).toBeDisabled();
        expect(writes()).toEqual([]);
    });

    it('opens nothing for someone who may not write', async () => {
        open('/journal/epord', page(false), SAID);
        await waitFor(() => expect(document.body).toHaveTextContent(EN.journal.epord.title));
        expect(screen.queryByTestId(NOTICE)).toBeNull();
    });
});

describe('a diary entry', () => {
    const ENTRY = {
        id: 'entry-1',
        version: 3,
        type: 'OBSERVATION',
        status: 'DONE',
        title: 'Оглед на пшеницата',
        notes: '<p>Старо</p>',
        occurredAt: '2026-12-10T08:00:00.000Z',
        createdAt: '2026-12-10T08:00:00.000Z',
        updatedAt: '2026-12-10T08:00:00.000Z',
        costAmount: 12,
    };
    /** Each case its own entry: the page keeps what it has read before. */
    const correct = (entry: { id: string }) => {
        mockParams.id = entry.id;
        answers[`/journal/${entry.id}`] = entry;
        return open(`/journal/${entry.id}`, <JournalDetailPage />, {
            form: 'diary_entry',
            record: { id: entry.id, label: 'Оглед' },
            title: 'Оглед на ечемика',
        });
    };

    it('changes the title that was said and keeps the rest', async () => {
        const user = userEvent.setup();
        correct(ENTRY);

        await screen.findByTestId(NOTICE);
        const dialog = screen.getByRole('dialog');
        expect(within(dialog).getByDisplayValue('Оглед на ечемика')).toBeInTheDocument();
        expect(within(dialog).getByDisplayValue('12')).toBeInTheDocument();
        expect(writes()).toEqual([]);
        await user.click(within(dialog).getByRole('button', { name: EN.journal.entryModal.saveEntry }));
        await waitFor(() => expect(writes()).toHaveLength(1));
        const [{ url, method, body }] = writes();
        expect(`${method} ${url}`).toBe('PATCH /api/t/acme/journal/entry-1');
        expect(JSON.parse(String(body))).toMatchObject({
            title: 'Оглед на ечемика', type: 'OBSERVATION', status: 'DONE', notes: '<p>Старо</p>', costAmount: 12,
            occurredAt: '2026-12-10T08:00:00.000Z',
        });
    });

    it('opens nothing for somebody the server does not let change it', async () => {
        correct({ ...ENTRY, id: 'entry-2', mayEdit: false } as typeof ENTRY);
        await screen.findAllByText('Оглед на пшеницата');
        expect(screen.queryByTestId(NOTICE)).toBeNull();
    });
});

describe('the public page', () => {
    it('lays the said words over the saved ones, and publishes nothing', async () => {
        answers['/farm-brand'] = {
            handle: null, displayName: 'Ферма Тест', tagline: 'Старо', about: 'За нас', oblast: 'Русе', crops: ['пшеница'],
            published: false, publishedAt: null, consentedAt: null, consentTextVersion: null, logoMediaHash: null, photoUrls: [],
        };
        open('/admin/public-profile', <PublicProfileClient baseUrl="https://example.com" />, {
            form: 'public_page', tagline: 'Зърно от Дунава', crops: 'пшеница, ечемик',
        });

        await screen.findByTestId(NOTICE);
        expect(screen.getByDisplayValue('Зърно от Дунава')).toBeInTheDocument();
        expect(screen.getByDisplayValue('пшеница, ечемик')).toBeInTheDocument();
        expect(screen.getByDisplayValue('Ферма Тест')).toBeInTheDocument();
        expect(screen.queryByDisplayValue('Старо')).toBeNull();
        expect(writes()).toEqual([]);
    });
});
