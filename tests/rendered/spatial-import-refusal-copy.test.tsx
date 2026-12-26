/**
 * @jest-environment jsdom
 *
 * A spatial-import refusal reads in BULGARIAN (#3318).
 *
 * The modal showed `status.failedReason` for a failed job and
 * `body.error.message` for a refused POST, and its `JobStatus` declared
 * neither `failedCode` nor `failedParams` — which the poll route has returned
 * since #3309. So a Bulgarian farmer read «Spatial file is too large (6.0 MB;
 * shapefile limit is 5.0 MB). Simplify or split the upload.»
 *
 * `tests/unit/spatial/refusal-copy.test.ts` proves the RESOLVER. This proves
 * the modal reaches it — which is the half a resolver test cannot see, and the
 * half that was missing: the fields were on the wire and the type did not
 * declare them.
 *
 * Bulgarian rather than English on purpose: it is the app's default locale and
 * the screen most farmers see, and an English assertion here would pass with
 * the bug present.
 */
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mobileOnly, restoreViewport } from './viewport';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/locations/loc-1',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

// The Bulgarian catalogue with real `{var}` interpolation and a working
// `t.has`, lifted verbatim from `insurance-quote-wizard-bg.test.tsx` — the
// project-wide mock in `tests/rendered/setup.ts` resolves the ENGLISH
// catalogue, and one jest module registry cannot hold two.
jest.mock('next-intl', () => {
    const bg = (require('../helpers/catalogue') as typeof import('../helpers/catalogue')).readCatalogue('bg');
    const get = (path: string): unknown =>
        path.split('.').reduce<unknown>(
            (o, k) => (o == null ? undefined : (o as Record<string, unknown>)[k]),
            bg,
        );
    const format = (msg: string, values: Record<string, unknown>) => {
        let out = msg.replace(
            /\{(\w+),\s*plural,[^]*?other\s*\{([^{}]*)\}\s*\}/g,
            (_m, v, branch) => String(branch).replace(/#/g, String(values[v])),
        );
        return out.replace(/\{(\w+)\}/g, (_m, k) =>
            values[k] != null ? String(values[k]) : `{${k}}`,
        );
    };
    const makeT = (ns?: string) => {
        const full = (k: string) => (ns ? `${ns}.${k}` : k);
        const t = (k: string, values?: Record<string, unknown>) => {
            const msg = get(full(k));
            if (typeof msg !== 'string') return full(k);
            return msg.includes('{') ? format(msg, values ?? {}) : msg;
        };
        t.has = (k: string) => typeof get(full(k)) === 'string';
        t.rich = (k: string) => String(get(full(k)) ?? full(k));
        t.markup = (k: string) => full(k);
        t.raw = (k: string) => get(full(k));
        return t;
    };
    const PassThrough = ({ children }: { children?: unknown }) => children;
    return {
        useTranslations: (ns?: string) => makeT(ns),
        useFormatter: () => ({ number: String, dateTime: String, relativeTime: String }),
        useLocale: () => 'bg',
        useNow: () => new Date(0),
        useTimeZone: () => 'UTC',
        useMessages: () => bg,
        NextIntlClientProvider: PassThrough,
        IntlProvider: PassThrough,
    };
});

jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
    useTenantContext: () => ({ tenantName: 'Acme', tenantSlug: 'acme', currencySymbol: 'лв' }),
    useTenantCurrencySymbol: () => 'лв',
}));

import { SpatialImportModal } from '@/components/ui/map/SpatialImportModal';

const FILE = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'parcels.zip', {
    type: 'application/zip',
});

/**
 * Drive the modal to a refusal and return what it showed.
 *
 * `post` is the POST response; `status` the first poll response. One helper
 * for both paths because the modal renders the same `error` string either way,
 * and the point of the fix is that both go through one resolver.
 */
async function refusalShown(
    post: { ok: boolean; body: unknown },
    status?: { ok: boolean; body: unknown },
): Promise<string> {
    const fetchMock = jest.fn(async (url: string) => {
        const isPoll = /\/spatial-import\/[^/]+$/.test(String(url)) && !String(url).endsWith('spatial-import');
        const chosen = isPoll && status ? status : post;
        return {
            ok: chosen.ok,
            status: chosen.ok ? 200 : 413,
            json: async () => chosen.body,
        } as unknown as Response;
    });
    (global as unknown as { fetch: unknown }).fetch = fetchMock;

    render(
        <SpatialImportModal
            locationId="loc-1"
            open
            setOpen={() => undefined}
            cadastreEnabled={false}
            onImported={() => undefined}
        />,
    );

    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    await userEvent.upload(input, FILE);
    const submit = screen.getByRole('button', { name: /Импорт|Качи|Import/i });
    await userEvent.click(submit);

    /*
     * `POLL_INTERVAL_MS` is 1000 and the poll sleeps BEFORE its first fetch,
     * so waitFor's default 1s window expires while the modal still reads
     * «Импортиране…». The first draft of this helper returned that, and the
     * negated assertions below passed over it — an empty window satisfying a
     * negated assertion, which is why every case here also asserts a POSITIVE
     * substring.
     *
     * So the wait is on the spinner CLEARING, which is the observable that
     * says a refusal arrived rather than that time passed.
     */
    await waitFor(
        () => {
            expect(document.body.textContent ?? '').not.toContain('Импортиране…');
        },
        { timeout: 8000 },
    );
    return (document.body.textContent ?? '').trim();
}

beforeEach(() => {
    /*
     * Said explicitly, because jsdom's `matchMedia` stub answers false to
     * every query and `<Modal>` switches IMPLEMENTATION on that — a sheet on a
     * phone, a dialog on a desktop. Inheriting the default would leave which
     * tree ran unstated, which is what
     * `tests/guards/rendered-viewport-switchers.test.ts` refuses.
     *
     * Mobile, and desktop is genuinely out of scope rather than skipped: what
     * these cases assert is the refusal SENTENCE, which is the same string in
     * either container, so parametrising over both would double the runtime
     * for no new information. A phone is also the farmer's real device.
     */
    mobileOnly('the assertion is the refusal sentence, identical in the sheet and the dialog');
});

afterEach(() => {
    cleanup();
    restoreViewport();
    jest.clearAllMocks();
});

describe('a refused upload reads in Bulgarian (#3318)', () => {
    it('renders the BULGARIAN sentence for a coded POST refusal, with locale-formatted bytes', async () => {
        const text = await refusalShown({
            ok: false,
            body: {
                error: {
                    code: 'SPATIAL_UPLOAD_TOO_LARGE',
                    // The server's own English message, which is what the
                    // modal used to show verbatim.
                    message: 'Spatial file is too large (6.0 MB; shapefile limit is 5.0 MB).',
                    params: { sizeBytes: 6 * 1024 * 1024, limitBytes: 5 * 1024 * 1024, format: 'shapefile' },
                },
            },
        });

        // Cyrillic, from the catalogue.
        expect(text).toMatch(/[А-Яа-я]/);
        // The decimal COMMA — proof the locale reached the formatter, and the
        // reason `params` carry raw integers (#1447).
        expect(text).toContain('6,0 MB');
        expect(text).toContain('5,0 MB');
        // And NOT the server's English sentence.
        expect(text).not.toContain('Spatial file is too large');
    });

    it('falls back to the server message for a code this build does not know', async () => {
        // Forward compatibility: a newer server refusing for a new reason must
        // not render a dotted catalogue path.
        const text = await refusalShown({
            ok: false,
            body: {
                error: {
                    code: 'SPATIAL_SOMETHING_INVENTED_LATER',
                    message: 'A refusal this build has never heard of.',
                    params: null,
                },
            },
        });
        expect(text).toContain('A refusal this build has never heard of.');
        expect(text).not.toContain('ag.map.spatialImport.refusal');
    });

    it('a failed JOB uses failedCode, not the English failedReason', async () => {
        const text = await refusalShown(
            { ok: true, body: { jobId: 'job-1' } },
            {
                ok: true,
                body: {
                    state: 'failed',
                    failedReason: 'Parse timed out after 30 seconds',
                    failedCode: 'SPATIAL_PARSE_TIMEOUT',
                    failedParams: { seconds: 30 },
                },
            },
        );
        expect(text).toMatch(/[А-Яа-я]/);
        expect(text).toContain('30');
        expect(text).not.toContain('Parse timed out');
    });

    it('a job that DIED shows our own sentence, never the raw failedReason', async () => {
        /*
         * No `failedCode` means the job crashed rather than refusing, and the
         * spec says not to show `failedReason` then: it is a server fault's
         * `err.message`, in English, written for a log. Leaking it to a farmer
         * is the defect this case pins.
         */
        const text = await refusalShown(
            { ok: true, body: { jobId: 'job-1' } },
            {
                ok: true,
                body: {
                    state: 'failed',
                    failedReason: 'ECONNREFUSED 10.1.2.3:5432',
                    failedCode: null,
                    failedParams: null,
                },
            },
        );
        // The POSITIVE assertion first. Without it this case passes while the
        // modal is still showing its spinner, because every other assertion
        // here is a negation — the exact shape that let the first draft of
        // this file report three greens over a broken wait.
        expect(text).toContain('Импортът се провали по време на обработка.');
        expect(text).not.toContain('ECONNREFUSED');
        expect(text).not.toContain('10.1.2.3');
    });
});

it('asks before fields are marked as missing, and sends the file again on a yes (#3973)', async () => {
    const sent: Array<FormDataEntryValue | null> = [];
    let polls = 0;
    (global as unknown as { fetch: unknown }).fetch = jest.fn(async (url: string, init?: RequestInit) => {
        if (init?.body instanceof FormData) {
            sent.push(init.body.get('missing'));
            return { ok: true, status: 202, json: async () => ({ jobId: `job-${sent.length}` }) };
        }
        polls += 1;
        const body = polls === 1
            ? { state: 'failed', failedReason: 'english', failedCode: 'SPATIAL_IMPORT_LEAVES_OUT', failedParams: { count: 10, total: 12 } }
            : { state: 'completed', result: { details: { parcelCount: 3 } } };
        return { ok: true, status: 200, json: async () => body };
    });
    const onImported = jest.fn();
    render(<SpatialImportModal locationId="loc-1" open setOpen={() => undefined} cadastreEnabled={false} onImported={onImported} />);
    await userEvent.upload(document.querySelector('input[type="file"]') as HTMLInputElement, FILE);
    await userEvent.click(screen.getByRole('button', { name: /^Импорт/ }));
    const goOn = await screen.findByRole('button', { name: 'Импортирай въпреки това' }, { timeout: 5000 });
    expect(document.body.textContent).toContain('ги няма 10 от 12 парцела');
    expect(onImported).not.toHaveBeenCalled();
    await userEvent.click(goOn);
    await waitFor(() => expect(onImported).toHaveBeenCalledWith(expect.objectContaining({ parcelCount: 3 })), { timeout: 5000 });
    expect(sent).toEqual(['ask', null]);
});
