/**
 * The public-profile editor, rendered — P6.6 (#1884).
 *
 * The feature was API-only until this form existed: four endpoints with zero
 * UI callers. So the assertions that matter are the ones a farmer would
 * notice — that the draft they already have appears, that consent cannot be
 * recorded by accident, and that a taken address offers alternatives rather
 * than just refusing.
 *
 * `useTranslations` is mocked to return the KEY, so the expectations below
 * read as keys. That keeps the suite independent of the catalogue's wording,
 * which is being reviewed separately — and means a copy edit cannot break it.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

jest.mock('@/lib/tenant-context-provider', () => {
    const apiUrl = (path: string) => `/api/t/acme${path.startsWith('/') ? path : `/${path}`}`;
    const href = (path: string) => `/t/acme${path}`;
    return {
        useTenantApiUrl: () => apiUrl,
        useTenantHref: () => href,
        useTenantContext: () => ({ tenantName: 'Acme', tenantSlug: 'acme', currencySymbol: 'лв.' }),
    };
});

jest.mock('next-intl', () => {
    // ONE `t`, hoisted to module scope, because the real `useTranslations`
    // returns a `useMemo` and this component lists `t` in the deps of the
    // callback its mount effect runs.
    //
    // A fresh `t` per call makes that callback unstable, the effect re-runs on
    // every render, and the draft is refetched in a loop — which silently
    // consumed the queued mock responses so a later assertion failed with no
    // error visible anywhere. Same reasoning the tenant-context mock above
    // gives for hoisting its url builders.
    const t = (key: string) => key;
    t.has = () => true;
    t.rich = (k: string) => k;
    t.markup = (k: string) => k;
    t.raw = (k: string) => k;
    return { useLocale: () => 'bg', useTranslations: () => t };
});

// The undo toast's commit and Undo are driven by hand (#3802), so a case can
// put another save INSIDE the five-second window without fake timers. The
// rest of the hooks barrel is the real one.
interface UndoConfig {
    action: () => Promise<void> | void;
    undoAction?: () => void;
}
let lastUndo: UndoConfig | null = null;
jest.mock('@/components/ui/hooks', () => ({
    ...jest.requireActual('@/components/ui/hooks'),
    useToastWithUndo: () => (cfg: UndoConfig) => {
        lastUndo = cfg;
    },
}));

import { PublicProfileClient } from '@/app/t/[tenantSlug]/(app)/admin/public-profile/PublicProfileClient';
import { CONSENT_TEXT_VERSION } from '@/lib/public-profile/consent';
import { hasUnsavedChanges } from '@/lib/unsaved/registry';

const BASE = 'https://app.agrent.bg';

const DRAFT = {
    handle: 'pobeda',
    displayName: 'Стопанство Победа',
    tagline: 'Зърно от Добруджа',
    about: 'Семейно стопанство.',
    oblast: 'Добрич',
    crops: ['пшеница', 'слънчоглед'],
    published: false,
    publishedAt: null,
    consentedAt: null,
    consentTextVersion: null,
    indexable: false,
    hideTagline: false,
    hideAbout: false,
    hideOblast: false,
    hideCrops: false,
    // P6.3 (#1812). The server sends URLs, not hashes — the editor holds
    // hashes only to echo back on save. Null here; the media cases below
    // supply their own draft.
    logoUrl: null,
    photoUrls: [],
    // The hashes the editor sends back on save (owner ruling 2026-12-22),
    // and whether a live page is missing its images under an older consent.
    logoMediaHash: null as string | null,
    photoMediaHashes: [] as string[],
    logoWithheld: false,
    removedByModeration: false,
};

function mockFetch(responses: Array<{ ok: boolean; body: unknown; status?: number }>) {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let i = 0;
    global.fetch = jest.fn(async (url: unknown, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        const r = responses[Math.min(i++, responses.length - 1)];
        return {
            ok: r.ok,
            status: r.status ?? (r.ok ? 200 : 400),
            json: async () => r.body,
        } as Response;
    }) as unknown as typeof fetch;
    return calls;
}

afterEach(() => {
    jest.restoreAllMocks();
});

/**
 * The visibility switch, addressed by its own label rather than by position.
 *
 * There are TWO switches on this form — visibility and search indexing — and
 * an index would silently start asserting about the other one the moment the
 * order changes. The consent tick is a `checkbox`, a different role, so it is
 * never confused with either.
 */
const visibilitySwitch = () => screen.findByRole('switch', { name: /visibilityLabel/ });
/** The logo's file input — out of the accessibility tree, so found by id. */
const logoInput = () => document.getElementById('public-profile-logo-input') as HTMLInputElement;

/**
 * The oblast picker (#2068). There is exactly ONE combobox on this form, so
 * the role alone is unambiguous — and the id is asserted so it stays that way:
 * a second combobox landing here would make `getByRole` throw rather than
 * silently start asserting about the other one.
 */
function oblastTrigger(): HTMLElement {
    const el = screen.getByRole('combobox');
    expect(el.id).toBe('public-profile-oblast');
    return el;
}

describe('the public-profile editor', () => {
    it('shows the draft the farm already has', async () => {
        // The reason this form exists: before it, nothing could display what
        // was stored, so an owner would have opened a blank page over their
        // own content.
        mockFetch([{ ok: true, body: DRAFT }]);
        render(<PublicProfileClient baseUrl={BASE} />);

        await waitFor(() => {
            expect(screen.getByDisplayValue('Стопанство Победа')).toBeInTheDocument();
        });
        expect(screen.getByDisplayValue('Зърно от Добруджа')).toBeInTheDocument();
        // The oblast is a PICKER since #2068, not a text box, so it has no
        // display value — the trigger carries the option's bilingual label as
        // its CONTENT. Asserted on textContent rather than on the accessible
        // name: Radix composes that name from the trigger plus
        // `aria-expanded`, so a `name:` query does not match the label.
        expect(oblastTrigger().textContent).toContain('Добрич / Dobrich');
        // Crops are stored as an array and edited as one comma-separated
        // field, so the join is part of what the form has to get right.
        expect(screen.getByDisplayValue('пшеница, слънчоглед')).toBeInTheDocument();
        expect(screen.getByDisplayValue('pobeda')).toBeInTheDocument();
    });

    it('is unsaved only while the text differs from what is stored (#3903)', async () => {
        mockFetch([{ ok: true, body: DRAFT }]);
        render(<PublicProfileClient baseUrl={BASE} />);
        const tagline = await screen.findByDisplayValue('Зърно от Добруджа');
        expect(hasUnsavedChanges()).toBe(false);
        await userEvent.type(tagline, '!');
        expect(hasUnsavedChanges()).toBe(true);
        await userEvent.type(tagline, '{Backspace}');
        expect(hasUnsavedChanges()).toBe(false);
    });

    it('starts with the page private, and does not publish when switched on', async () => {
        // The owner's ruling: visibility is OFF by default and turning it ON
        // raises the consent rather than publishing. Both halves asserted
        // together, because a switch that was off but published on the first
        // click would satisfy neither.
        const calls = mockFetch([{ ok: true, body: DRAFT }]);
        render(<PublicProfileClient baseUrl={BASE} />);

        const visibility = await visibilitySwitch();
        expect(visibility).not.toBeChecked();
        // Nothing is on screen to agree to until it is asked for.
        expect(screen.queryByText('consentBody')).not.toBeInTheDocument();

        await userEvent.click(visibility);

        // The consent text appears...
        expect(await screen.findByText('consentBody')).toBeInTheDocument();
        // ...and NOTHING was published. This is the assertion the ruling is
        // about: the switch asks, it does not act.
        expect(calls.filter((c) => c.url.endsWith('/farm-brand/publication'))).toHaveLength(0);
    });

    it('will not record consent until the box is checked', async () => {
        // The legally meaningful control. Consent records that a person was
        // shown a text and agreed; a confirm button that worked without the
        // checkbox would let that record be created by a stray click.
        mockFetch([{ ok: true, body: DRAFT }]);
        render(<PublicProfileClient baseUrl={BASE} />);

        await userEvent.click(await visibilitySwitch());

        const confirm = await screen.findByRole('button', { name: 'consentConfirm' });
        expect(confirm).toBeDisabled();

        await userEvent.click(screen.getByRole('checkbox'));
        expect(confirm).toBeEnabled();
    });

    it('records the consent BEFORE it publishes', async () => {
        // The order is the safe one on the failure path: consent recorded and
        // publication refused leaves a true statement about what was agreed
        // to and a private page. The reverse would publish first and record
        // afterwards, so a failure between them would leave a public page
        // with no record.
        const calls = mockFetch([
            { ok: true, body: DRAFT },
            { ok: true, body: { consentedAt: '2026-10-15T00:00:00Z', textVersion: 'v1' } },
            { ok: true, body: { handle: 'pobeda', withdrawn: false, removedHandle: null } },
            {
                ok: true,
                body: {
                    ...DRAFT,
                    published: true,
                    publishedAt: '2026-10-15T00:00:00Z',
                    consentedAt: '2026-10-15T00:00:00Z',
                    consentTextVersion: CONSENT_TEXT_VERSION,
                },
            },
        ]);
        render(<PublicProfileClient baseUrl={BASE} />);

        await userEvent.click(await visibilitySwitch());
        await userEvent.click(screen.getByRole('checkbox'));
        await userEvent.click(screen.getByRole('button', { name: 'consentConfirm' }));

        await waitFor(() => {
            expect(calls.some((c) => c.url.endsWith('/farm-brand/publication'))).toBe(true);
        });
        const consentAt = calls.findIndex((c) => c.url.endsWith('/farm-brand/consent'));
        const publishAt = calls.findIndex((c) => c.url.endsWith('/farm-brand/publication'));
        expect(consentAt).toBeGreaterThanOrEqual(0);
        expect(consentAt).toBeLessThan(publishAt);
        // And the recorded version is the one this build rendered, not a
        // hard-coded string that could drift from the text on screen. `v3`
        // since the logo joined the text (2026-12-22) — and the
        // bump is what makes every v1/v2 consent re-ask (see the stale test
        // below).
        expect(String(calls[consentAt].init?.body)).toContain('"v3"');
    });

    it('confirming consent keeps text the owner has typed but not saved (#3802)', async () => {
        const calls = mockFetch([
            { ok: true, body: DRAFT },
            { ok: true, body: { consentedAt: '2026-10-15T00:00:00Z', textVersion: CONSENT_TEXT_VERSION } },
            { ok: true, body: { handle: 'pobeda', withdrawn: false, removedHandle: null } },
            // The re-read still holds the OLD tagline.
            { ok: true, body: { ...DRAFT, published: true, consentTextVersion: CONSENT_TEXT_VERSION } },
        ]);
        render(<PublicProfileClient baseUrl={BASE} />);
        const tagline = await screen.findByDisplayValue('Зърно от Добруджа');
        await userEvent.clear(tagline);
        await userEvent.type(tagline, 'Нов лозунг');

        await userEvent.click(await visibilitySwitch());
        await userEvent.click(screen.getByRole('checkbox'));
        await userEvent.click(screen.getByRole('button', { name: 'consentConfirm' }));

        await waitFor(() => expect(calls).toHaveLength(4));
        await waitFor(() => expect(visibilitySwitch()).resolves.toBeChecked());
        expect(screen.getByDisplayValue('Нов лозунг')).toBeInTheDocument();
    });

    it('cancelling leaves the page private and sends nothing', async () => {
        const calls = mockFetch([{ ok: true, body: DRAFT }]);
        render(<PublicProfileClient baseUrl={BASE} />);

        await userEvent.click(await visibilitySwitch());
        await userEvent.click(await screen.findByRole('button', { name: 'consentCancel' }));

        expect(screen.queryByText('consentBody')).not.toBeInTheDocument();
        expect(await visibilitySwitch()).not.toBeChecked();
        expect(calls).toHaveLength(1); // the initial draft load, and nothing else
    });

    it('never asks for consent to take a page DOWN', async () => {
        // A farm must always be able to withdraw. The usecase makes the same
        // choice — the publication preconditions apply only to `true` — and
        // asking somebody to agree to something in order to STOP publishing
        // would be absurd.
        const published = {
            ...DRAFT,
            published: true,
            publishedAt: '2026-10-15T00:00:00Z',
            consentedAt: '2026-10-15T00:00:00Z',
            consentTextVersion: 'v2',
        };
        const calls = mockFetch([
            { ok: true, body: published },
            { ok: true, body: { handle: null, withdrawn: true, removedHandle: 'pobeda' } },
            { ok: true, body: DRAFT },
        ]);
        render(<PublicProfileClient baseUrl={BASE} />);

        const visibility = await visibilitySwitch();
        await waitFor(() => expect(visibility).toBeChecked());
        await userEvent.click(visibility);

        await waitFor(() => {
            expect(calls.some((c) => c.url.endsWith('/farm-brand/publication'))).toBe(true);
        });
        expect(calls.some((c) => c.url.endsWith('/farm-brand/consent'))).toBe(false);
        expect(screen.queryByText('consentBody')).not.toBeInTheDocument();
    });

    it('publishes straight away when the recorded consent is current', async () => {
        // The control for the two tests above: a farm that already agreed to
        // THIS text is not asked again, or the switch would be a nuisance
        // rather than a safeguard.
        const consented = {
            ...DRAFT,
            consentedAt: '2026-10-15T00:00:00Z',
            consentTextVersion: CONSENT_TEXT_VERSION,
        };
        const calls = mockFetch([
            { ok: true, body: consented },
            { ok: true, body: { handle: 'pobeda', withdrawn: false, removedHandle: null } },
            { ok: true, body: { ...consented, published: true, publishedAt: '2026-10-15T00:00:00Z' } },
        ]);
        render(<PublicProfileClient baseUrl={BASE} />);

        await userEvent.click(await visibilitySwitch());

        await waitFor(() => {
            expect(calls.some((c) => c.url.endsWith('/farm-brand/publication'))).toBe(true);
        });
        expect(screen.queryByText('consentBody')).not.toBeInTheDocument();
    });

    it('re-asks when the text changed since the farm agreed', async () => {
        // What `consentTextVersion` is FOR. A farm that agreed to v0 has not
        // agreed to v1, and a timestamp alone cannot tell the difference — so
        // a stale version must re-ask rather than inherit the older answer.
        const stale = {
            ...DRAFT,
            consentedAt: '2026-10-01T00:00:00Z',
            // v1 — the REAL superseded version, not a synthetic 'v0'. This is
            // the exact state every farm that consented before the owner's
            // review is in, so the test now describes a real population.
            consentTextVersion: 'v1',
        };
        const calls = mockFetch([{ ok: true, body: stale }]);
        render(<PublicProfileClient baseUrl={BASE} />);

        await userEvent.click(await visibilitySwitch());

        expect(await screen.findByText('consentBody')).toBeInTheDocument();
        // Named as stale rather than presented as a first-time agreement.
        expect(screen.getByText('consentStale')).toBeInTheDocument();
        expect(calls.filter((c) => c.url.endsWith('/farm-brand/publication'))).toHaveLength(0);
    });

    it('renders the consent text itself, not a summary of it', async () => {
        // A consent record names a text VERSION, so the text has to be on
        // screen for that record to mean anything.
        mockFetch([{ ok: true, body: DRAFT }]);
        render(<PublicProfileClient baseUrl={BASE} />);
        await userEvent.click(await visibilitySwitch());
        expect(await screen.findByText('consentBody')).toBeInTheDocument();
    });

    it('offers the suggestions when an address is taken', async () => {
        // `FARM_HANDLE_TAKEN` carries derived alternatives. Rendering them as
        // BUTTONS is the point — retyping a suggestion is how an owner ends
        // up with a typo of it.
        const calls = mockFetch([
            { ok: true, body: DRAFT },
            {
                ok: false,
                status: 400,
                // The REAL envelope shape — `ErrorResponse` in the spec.
                // Writing it flat here is what let the client's flat read
                // look correct; this is the shape the route actually sends.
                body: {
                    error: {
                        code: 'FARM_HANDLE_TAKEN',
                        message: 'taken',
                        details: { suggestions: ['pobeda-dobrich', 'zp-pobeda'] },
                    },
                },
            },
            { ok: true, body: { handle: 'pobeda-dobrich', normalised: false, reprojected: false } },
            { ok: true, body: DRAFT },
        ]);
        render(<PublicProfileClient baseUrl={BASE} />);

        await userEvent.click(await screen.findByRole('button', { name: 'addressClaim' }));

        const suggestion = await screen.findByRole('button', { name: 'pobeda-dobrich' });
        expect(screen.getByRole('button', { name: 'zp-pobeda' })).toBeInTheDocument();

        await userEvent.click(suggestion);
        await waitFor(() => {
            expect(
                calls.some(
                    (c) =>
                        c.url.endsWith('/farm-brand/handle') &&
                        String(c.init?.body).includes('pobeda-dobrich'),
                ),
            ).toBe(true);
        });
    });

    it('shows the QR only once the page is published', async () => {
        // A QR for an unpublished page encodes a 404, and it is the one
        // artefact an owner might print before noticing.
        mockFetch([{ ok: true, body: DRAFT }]);
        const { unmount } = render(<PublicProfileClient baseUrl={BASE} />);
        await visibilitySwitch();
        // `qrTitle` — the share kit (#2772) labels its QR from the catalogue
        // (`shareKit.qrTitle`), and this suite's `t` returns the key.
        expect(screen.queryByLabelText('qrTitle')).not.toBeInTheDocument();
        unmount();

        mockFetch([
            { ok: true, body: { ...DRAFT, published: true, publishedAt: '2026-10-15T00:00:00Z' } },
        ]);
        render(<PublicProfileClient baseUrl={BASE} />);
        await waitFor(() => {
            expect(screen.getByLabelText('qrTitle')).toBeInTheDocument();
        });
        // The kit's messengers ride with the QR — the Viber forward
        // `shareKit()` composed had no control using it before #2772.
        expect(screen.getByRole('link', { name: 'viber' }).getAttribute('href')).toMatch(
            /^viber:\/\/forward\?text=/,
        );
        await waitFor(() => {
            expect(screen.getByRole('link', { name: 'whatsapp' })).toBeInTheDocument();
        });
    });

    it('offers the printable A6 card only once the page is public', async () => {
        // #1908: the card shipped in #1910 with nothing linking to it. The
        // link is NOT disabled when unpublished — it is absent, because the
        // share block is gated on the same `published && handle` the route
        // requires. Both halves asserted, because "the link exists" alone
        // would pass for a link that is always there and sometimes 400s.
        mockFetch([{ ok: true, body: DRAFT }]);
        const { unmount } = render(<PublicProfileClient baseUrl={BASE} />);
        await visibilitySwitch();
        expect(screen.queryByRole('link', { name: 'downloadCard' })).not.toBeInTheDocument();
        unmount();

        mockFetch([
            {
                ok: true,
                body: {
                    ...DRAFT,
                    published: true,
                    publishedAt: '2026-10-15T00:00:00Z',
                    consentedAt: '2026-10-15T00:00:00Z',
                    consentTextVersion: 'v2',
                },
            },
        ]);
        render(<PublicProfileClient baseUrl={BASE} />);

        const link = await screen.findByRole('link', { name: 'downloadCard' });
        // The tenant-scoped route, and `download` so the browser takes the
        // `Content-Disposition` filename the route already sends rather than
        // navigating to the PDF.
        expect(link).toHaveAttribute('href', '/api/t/acme/farm-brand/share-card');
        expect(link).toHaveAttribute('download');
    });

    it('offers an eye toggle per field, and saves only the one that changed', async () => {
        // #1815: the toggle is the allowlist's user interface. Four fields are
        // hideable; `handle` and `displayName` are publication preconditions
        // and `indexable` is a crawler decision, so none of them gets one.
        const calls = mockFetch([
            { ok: true, body: DRAFT },
            { ok: true, body: { created: false, reprojected: false } },
            { ok: true, body: { ...DRAFT, hideAbout: true } },
        ]);
        render(<PublicProfileClient baseUrl={BASE} />);

        const toggles = await screen.findAllByRole('switch', { name: 'shownPublicly' });
        expect(toggles).toHaveLength(4);
        // Labelled "shown publicly", so ON means visible — an unhidden draft
        // shows all four ON. A toggle labelled "hidden" would make the safe
        // state the ON state, which reads backwards beside the publish switch.
        for (const t of toggles) expect(t).toBeChecked();

        // The second field is «За стопанството».
        await userEvent.click(toggles[1]);

        await waitFor(() => {
            expect(calls.some((c) => c.url.endsWith('/farm-brand'))).toBe(true);
        });
        const save = calls.find(
            (c) => c.url.endsWith('/farm-brand') && c.init?.method === 'PUT',
        );
        const body = JSON.parse(String(save?.init?.body ?? '{}')) as Record<string, unknown>;
        // ONLY the flag that changed. Sending the whole form would let hiding
        // one field clobber another flag, or the text it hides.
        expect(body).toEqual({ hideAbout: true });
    });

    describe('the live preview', () => {
        it('renders the draft as a visitor would see it', async () => {
            mockFetch([{ ok: true, body: DRAFT }]);
            render(<PublicProfileClient baseUrl={BASE} />);

            // The same markup `/f/[handle]` renders — addressed by the test
            // ids the public page's own guards use, which is what proves it is
            // the shared component rather than a lookalike.
            expect(await screen.findByTestId('public-farm-name')).toHaveTextContent(
                'Стопанство Победа',
            );
            expect(screen.getByTestId('public-farm-tagline')).toHaveTextContent(
                'Зърно от Добруджа',
            );
            expect(screen.getByTestId('public-farm-about')).toBeInTheDocument();
        });

        it('previews the LOGO the page would show, and no gallery — owner ruling 2026-12-22', async () => {
            // The property this shared component exists for, applied to media.
            // A preview that showed the text but not the logo would lie about
            // the page in the direction nobody checks.
            //
            // Through the OWNER's route: the public route answers only for a
            // published hash, so a just-uploaded logo would be a broken box.
            //
            // The draft also holds two photographs stored before the ruling.
            // The page shows none ("Only the logo, no photos for now"), so the
            // preview must not either — a preview showing them would be
            // believed. The gallery's own loading contract is held by
            // `public-farm-body.test.tsx`, which renders that component direct.
            const logoMediaHash = 'a'.repeat(64);
            const photoMediaHashes = ['b'.repeat(64), 'c'.repeat(64)];
            mockFetch([{ ok: true, body: { ...DRAFT, logoMediaHash, photoMediaHashes } }]);
            render(<PublicProfileClient baseUrl={BASE} />);

            const logo = await screen.findByTestId('public-farm-logo');
            const img = logo.querySelector('img');
            expect(img).toHaveAttribute('src', `/api/t/acme/farm-brand/media/${logoMediaHash}`);
            expect(img?.getAttribute('alt') ?? '').not.toBe('');
            expect(img).toHaveAttribute('loading', 'eager');
            expect(img?.getAttribute('fetchpriority') ?? img?.getAttribute('fetchPriority')).toBeFalsy();

            expect(screen.queryByTestId('public-farm-photos')).toBeNull();
        });

        it('renders NO image boxes when the farm has none', async () => {
            // The control for the case above, and the default every farm is
            // in: absent media must render nothing at all rather than an empty
            // placeholder box, which would reserve space on a page that has
            // nothing to put in it.
            mockFetch([{ ok: true, body: DRAFT }]);
            render(<PublicProfileClient baseUrl={BASE} />);

            await screen.findByTestId('public-farm-name');
            expect(screen.queryByTestId('public-farm-logo')).toBeNull();
            expect(screen.queryByTestId('public-farm-photos')).toBeNull();
        });

        it('shows an UNSAVED edit, which is the point of a preview', async () => {
            // A link to the published page could only ever show the saved
            // state. If this showed the saved value too, the preview would be
            // a slower way to open a tab.
            mockFetch([{ ok: true, body: DRAFT }]);
            render(<PublicProfileClient baseUrl={BASE} />);
            await screen.findByTestId('public-farm-name');

            const tagline = screen.getByDisplayValue('Зърно от Добруджа');
            await userEvent.clear(tagline);
            await userEvent.type(tagline, 'Нов лозунг');

            expect(screen.getByTestId('public-farm-tagline')).toHaveTextContent('Нов лозунг');
        });

        it('honours the eye toggles, so it cannot show what a visitor will not', async () => {
            // The preview runs `applyVisibility`, the same function the
            // projection uses. A preview that displayed hidden text would be
            // believed — worse than no preview.
            mockFetch([{ ok: true, body: { ...DRAFT, hideAbout: true, hideCrops: true } }]);
            render(<PublicProfileClient baseUrl={BASE} />);

            await screen.findByTestId('public-farm-name');
            expect(screen.queryByTestId('public-farm-about')).not.toBeInTheDocument();
            expect(screen.queryByTestId('public-farm-crops')).not.toBeInTheDocument();
            // And only those — the tagline is still shown.
            expect(screen.getByTestId('public-farm-tagline')).toBeInTheDocument();
        });
    });

    it.each([
        ['mobile', 390],
        ['desktop', 1280],
    ])('renders at %s width', async (_label, width) => {
        // The roadmap's standing rule. The form is a single column at both,
        // so this is a smoke test that nothing throws under either viewport
        // rather than a layout assertion.
        Object.defineProperty(window, 'innerWidth', { writable: true, value: width });
        window.dispatchEvent(new Event('resize'));
        mockFetch([{ ok: true, body: DRAFT }]);
        render(<PublicProfileClient baseUrl={BASE} />);
        expect(await screen.findByText('heading')).toBeInTheDocument();
    });

    describe('the oblast is one of the 28, not free text (#2068)', () => {
        it('offers a picker rather than a text box', async () => {
            // The defect: free text here while the iOS client wrote one of the
            // 28 names, so two farms in one oblast could hold different values
            // and the unusual spelling vanished from the browse filter.
            mockFetch([{ ok: true, body: DRAFT }]);
            render(<PublicProfileClient baseUrl={BASE} />);

            await waitFor(() => {
                expect(screen.getByDisplayValue('pobeda')).toBeInTheDocument();
            });
            expect(oblastTrigger().textContent).toContain('Добрич / Dobrich');
            // And NOT as a value-carrying control, which is what it was.
            expect(screen.queryByDisplayValue('Добрич')).not.toBeInTheDocument();
        });

        it('shows a stored value outside the 28 instead of blanking it', async () => {
            // Free text was the only way in before this change, so such values
            // exist by construction. Dropping it renders an empty picker over a
            // farm that HAS an oblast, and the next save writes null —
            // destroying data by opening a form.
            mockFetch([{ ok: true, body: { ...DRAFT, oblast: 'Добрич обл.' } }]);
            render(<PublicProfileClient baseUrl={BASE} />);

            // `useTranslations` is mocked to echo the key and drop params, so
            // the unlisted label renders as its key — which is exactly the
            // signal wanted here: the unlisted BRANCH was taken.
            await waitFor(() => {
                expect(screen.getByDisplayValue('pobeda')).toBeInTheDocument();
            });
            expect(oblastTrigger().textContent).toContain('oblastUnlisted');
        });

        it('can be UNSET again — the field is optional', async () => {
            // #2068's second open question: a picker needs a way back to empty
            // rather than trapping a farm in an oblast. The primitive clears by
            // re-selecting the chosen option, which reaches this component as
            // `null`; the one line that has to be right is
            // `setSelected={(o) => setOblast(o?.value ?? '')}`, and an `o.value`
            // there would throw on exactly this gesture.
            mockFetch([{ ok: true, body: DRAFT }]);
            render(<PublicProfileClient baseUrl={BASE} />);
            await waitFor(() => {
                expect(screen.getByDisplayValue('pobeda')).toBeInTheDocument();
            });
            expect(oblastTrigger().textContent).toContain('Добрич / Dobrich');

            const user = userEvent.setup();
            await user.click(oblastTrigger());
            // The already-selected option; clicking it is the clear gesture.
            await user.click(await screen.findByRole('option', { name: /Добрич \/ Dobrich/ }));

            await waitFor(() => {
                expect(oblastTrigger().textContent).not.toContain('Добрич / Dobrich');
            });
            // Back to the placeholder, not to a blank trigger with a stale value.
            expect(oblastTrigger().textContent).toContain('oblastPlaceholder');
        });

        it('CONTROL: a canonical value does NOT take the unlisted branch', async () => {
            // Without this, an `oblastUnlisted` label applied unconditionally
            // would satisfy the case above while mislabelling all 28.
            mockFetch([{ ok: true, body: DRAFT }]);
            render(<PublicProfileClient baseUrl={BASE} />);

            await waitFor(() => {
                expect(screen.getByDisplayValue('pobeda')).toBeInTheDocument();
            });
            expect(oblastTrigger().textContent).not.toContain('oblastUnlisted');
        });
    });

    describe('the logo, and no photographs (owner ruling 2026-12-22)', () => {
        const LOGO = 'a'.repeat(64);
        const P1 = 'b'.repeat(64);

        it('uploads, THEN saves the logo hash — and never sends photographs', async () => {
            const NEW = 'e'.repeat(64);
            const calls = mockFetch([
                // A row holding a photograph stored before the ruling.
                { ok: true, body: { ...DRAFT, photoMediaHashes: [P1] } },
                { ok: true, body: { hash: NEW, mimeType: 'image/png', sizeBytes: 10, fileRecordId: 'f1' } },
                { ok: true, body: { created: false, reprojected: false } },
                { ok: true, body: { ...DRAFT, logoMediaHash: NEW, photoMediaHashes: [P1] } },
            ]);
            render(<PublicProfileClient baseUrl={BASE} />);
            await visibilitySwitch();

            const file = new File(['x'], 'logo.png', { type: 'image/png' });
            await userEvent.upload(logoInput(), file);

            await waitFor(() => {
                expect(calls.filter((c) => c.init?.method === 'PUT')).toHaveLength(1);
            });
            const upload = calls.findIndex((c) => c.url.endsWith('/farm-brand/media'));
            const save = calls.findIndex((c) => c.url.endsWith('/farm-brand') && c.init?.method === 'PUT');
            expect(calls[upload].init?.method).toBe('POST');
            expect(upload).toBeLessThan(save);
            // The logo alone: `photoMediaHashes` omitted, so the server
            // leaves stored ones untouched and has nothing to refuse.
            expect(JSON.parse(String(calls[save].init?.body))).toEqual({ logoMediaHash: NEW });
        });

        it('an upload keeps the text the owner has typed but not saved (#3802)', async () => {
            const NEW = 'e'.repeat(64);
            mockFetch([
                { ok: true, body: DRAFT },
                { ok: true, body: { hash: NEW, mimeType: 'image/png', sizeBytes: 10, fileRecordId: 'f1' } },
                { ok: true, body: { created: false, reprojected: false } },
                // The re-read after the logo save still holds the OLD tagline.
                { ok: true, body: { ...DRAFT, logoMediaHash: NEW } },
            ]);
            render(<PublicProfileClient baseUrl={BASE} />);
            const tagline = await screen.findByDisplayValue('Зърно от Добруджа');
            await userEvent.clear(tagline);
            await userEvent.type(tagline, 'Нов лозунг');

            await userEvent.upload(
                logoInput(),
                new File(['x'], 'logo.png', { type: 'image/png' }),
            );
            await waitFor(() => expect(screen.getByTestId('public-farm-logo')).toBeInTheDocument());
            expect(screen.getByDisplayValue('Нов лозунг')).toBeInTheDocument();
        });

        it('a committed removal keeps the text the owner has typed but not saved (#3802)', async () => {
            const calls = mockFetch([
                { ok: true, body: { ...DRAFT, logoMediaHash: LOGO } },
                { ok: true, body: { created: false, reprojected: false } },
                { ok: true, body: DRAFT },
            ]);
            render(<PublicProfileClient baseUrl={BASE} />);
            const tagline = await screen.findByDisplayValue('Зърно от Добруджа');
            await userEvent.clear(tagline);
            await userEvent.type(tagline, 'Нов лозунг');

            lastUndo = null;
            await userEvent.click(screen.getByRole('button', { name: 'logoRemove' }));
            expect(screen.queryByTestId('public-farm-logo')).toBeNull(); // hidden at once
            await lastUndo!.action(); // the five seconds elapse

            await waitFor(() => {
                expect(calls.some((c) => c.init?.method === 'PUT')).toBe(true);
            });
            const put = calls.find((c) => c.init?.method === 'PUT');
            expect(JSON.parse(String(put?.init?.body))).toEqual({ logoMediaHash: null });
            await waitFor(() => expect(calls).toHaveLength(3));
            expect(screen.getByDisplayValue('Нов лозунг')).toBeInTheDocument();
        });

        it('Undo after ANOTHER save inside the window still restores the logo, and nothing removes it (#3802)', async () => {
            const calls = mockFetch([
                { ok: true, body: { ...DRAFT, logoMediaHash: LOGO } },
                // The form's own save, inside the window, then its reload —
                // the server still has the logo.
                { ok: true, body: { created: false, reprojected: false } },
                { ok: true, body: { ...DRAFT, logoMediaHash: LOGO } },
            ]);
            render(<PublicProfileClient baseUrl={BASE} />);
            await screen.findByTestId('public-farm-logo');

            lastUndo = null;
            await userEvent.click(screen.getByRole('button', { name: 'logoRemove' }));
            expect(screen.queryByTestId('public-farm-logo')).toBeNull();

            await userEvent.click(screen.getByRole('button', { name: 'save' }));
            await waitFor(() => expect(calls).toHaveLength(3));
            // The reload brought the logo back from the server; the pending
            // removal still hides it until the owner decides.
            expect(screen.queryByTestId('public-farm-logo')).toBeNull();

            lastUndo!.undoAction?.();
            expect(await screen.findByTestId('public-farm-logo')).toBeInTheDocument();
            // No request anywhere cleared the logo.
            for (const c of calls) {
                expect(String(c.init?.body ?? '')).not.toContain('"logoMediaHash":null');
            }
        });

        it('a new logo whose SAVE fails does not cancel a pending removal of the old one (#3802)', async () => {
            const NEW = 'e'.repeat(64);
            const calls = mockFetch([
                { ok: true, body: { ...DRAFT, logoMediaHash: LOGO } },
                { ok: true, body: { hash: NEW, mimeType: 'image/png', sizeBytes: 10, fileRecordId: 'f1' } },
                { ok: false, status: 500, body: {} }, // the save of the new logo
                { ok: true, body: { created: false, reprojected: false } }, // the removal
                { ok: true, body: DRAFT },
            ]);
            render(<PublicProfileClient baseUrl={BASE} />);
            await screen.findByTestId('public-farm-logo');

            lastUndo = null;
            await userEvent.click(screen.getByRole('button', { name: 'logoRemove' }));
            await userEvent.upload(logoInput(), new File(['x'], 'logo.png', { type: 'image/png' }));
            await waitFor(() => expect(calls.filter((c) => c.init?.method === 'PUT')).toHaveLength(1));
            await waitFor(() => expect(logoInput()).not.toBeDisabled());

            await lastUndo!.action(); // the window closes
            const puts = calls.filter((c) => c.init?.method === 'PUT').map((c) => JSON.parse(String(c.init?.body)));
            // The old logo is still public, so the removal goes through.
            expect(puts).toEqual([{ logoMediaHash: NEW }, { logoMediaHash: null }]);
        });

        it('a removal committing while a new logo is SAVING never takes the new logo down (#3802)', async () => {
            const NEW = 'e'.repeat(64);
            const calls: Array<{ url: string; init?: RequestInit }> = [];
            let releaseSave: () => void = () => {};
            let serverLogo: string | null = LOGO;
            const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
            global.fetch = jest.fn(async (url: unknown, init?: RequestInit) => {
                calls.push({ url: String(url), init });
                const u = String(url);
                if (u.endsWith('/farm-brand/media')) {
                    return json({ hash: NEW, mimeType: 'image/png', sizeBytes: 10, fileRecordId: 'f1' });
                }
                if (u.endsWith('/farm-brand') && init?.method === 'PUT') {
                    const { logoMediaHash } = JSON.parse(String(init.body)) as { logoMediaHash: string | null };
                    if (logoMediaHash === NEW) await new Promise<void>((r) => { releaseSave = r; });
                    serverLogo = logoMediaHash;
                    return json({ created: false, reprojected: false });
                }
                return json({ ...DRAFT, logoMediaHash: serverLogo });
            }) as unknown as typeof fetch;

            render(<PublicProfileClient baseUrl={BASE} />);
            await screen.findByTestId('public-farm-logo');
            lastUndo = null;
            await userEvent.click(screen.getByRole('button', { name: 'logoRemove' }));
            await userEvent.upload(logoInput(), new File(['x'], 'logo.png', { type: 'image/png' }));
            await waitFor(() => expect(calls.some((c) => c.init?.method === 'PUT')).toBe(true));

            // The window closes while the new logo's PUT is still in flight.
            const committed = lastUndo!.action();
            releaseSave();
            await committed;

            await waitFor(() => expect(logoInput()).not.toBeDisabled());
            expect(serverLogo).toBe(NEW);
            for (const c of calls) {
                expect(String(c.init?.body ?? '')).not.toContain('"logoMediaHash":null');
            }
            expect(await screen.findByTestId('public-farm-logo')).toBeInTheDocument();
            expect(screen.queryByText('logoNone')).toBeNull();
        });

        it('keeps the file input out of the tab order and the accessibility tree, and disables it mid-upload', async () => {
            let release: (v: Response) => void = () => {};
            mockFetch([{ ok: true, body: DRAFT }]);
            render(<PublicProfileClient baseUrl={BASE} />);
            await screen.findByRole('button', { name: 'logoUpload' });
            const input = logoInput();
            expect(input).toHaveAttribute('tabindex', '-1');
            expect(input).toHaveAttribute('aria-hidden', 'true');
            expect(input).not.toBeDisabled();

            // An upload that has not answered yet: the input must refuse a
            // second file until it does.
            global.fetch = jest.fn(() => new Promise<Response>((r) => { release = r; })) as unknown as typeof fetch;
            await userEvent.upload(input, new File(['x'], 'logo.png', { type: 'image/png' }));
            await waitFor(() => expect(logoInput()).toBeDisabled());
            release({ ok: false, status: 500, json: async () => ({}) } as Response);
            await waitFor(() => expect(logoInput()).not.toBeDisabled());
        });

        it('offers no photograph control at all', async () => {
            mockFetch([{ ok: true, body: { ...DRAFT, logoMediaHash: LOGO, photoMediaHashes: [P1] } }]);
            render(<PublicProfileClient baseUrl={BASE} />);
            // The control: the logo control IS there.
            expect(await screen.findByRole('button', { name: 'logoReplace' })).toBeInTheDocument();
            expect(document.getElementById('public-profile-photo-input')).toBeNull();
            expect(screen.queryByText(/photo/i)).toBeNull();
        });

        it('says when a live page is missing its logo, and the action raises the consent text', async () => {
            const live = {
                ...DRAFT,
                published: true,
                publishedAt: '2026-10-15T00:00:00Z',
                consentedAt: '2026-10-15T00:00:00Z',
                consentTextVersion: 'v2',
                logoMediaHash: LOGO,
                logoWithheld: true,
            };
            mockFetch([{ ok: true, body: live }]);
            render(<PublicProfileClient baseUrl={BASE} />);

            expect(await screen.findByText('logoWithheld')).toBeInTheDocument();
            // The preview withholds it too — it shows what a visitor sees.
            expect(screen.queryByTestId('public-farm-logo')).not.toBeInTheDocument();

            await userEvent.click(screen.getByRole('button', { name: 'logoWithheldAction' }));
            expect(await screen.findByText('consentBody')).toBeInTheDocument();
            expect(screen.queryByText('logoWithheld')).not.toBeInTheDocument();
        });

        it('CONTROL: no notice when nothing is withheld', async () => {
            mockFetch([{ ok: true, body: { ...DRAFT, published: true, logoMediaHash: LOGO } }]);
            render(<PublicProfileClient baseUrl={BASE} />);
            expect(await screen.findByTestId('public-farm-logo')).toBeInTheDocument();
            expect(screen.queryByText('logoWithheld')).not.toBeInTheDocument();
        });
    });
});
