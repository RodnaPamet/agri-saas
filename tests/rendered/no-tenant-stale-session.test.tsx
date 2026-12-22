/**
 * @jest-environment jsdom
 *
 * `/no-tenant` renders the message that matches the person (#1738).
 *
 * The decision is unit-tested exhaustively in
 * `tests/unit/no-tenant-tells-the-truth.test.ts` — this asserts the DOM shows
 * the arm the decision picked, which is a different claim and the one a user
 * actually experiences.
 *
 * Real English copy, resolved from `messages/en.json`: a key-echo mock would
 * let the page render `noTenant.staleBody` and pass, while the wrong SENTENCE
 * is precisely the defect. `tests/rendered/setup.ts` does this project-wide for
 * `next-intl`, but this page imports `getTranslations` from
 * `next-intl/server`, which that setup does not cover — hence the local mock.
 *
 * Prisma is mocked rather than the helper, so the real
 * `accessGrantingTenantSlugs` + `slugsTheTokenDoesNotKnow` run and the test
 * covers the whole path from rows to sentence.
 */
import * as React from 'react';
import { render, screen } from '@testing-library/react';

import { setViewport } from './viewport';

const findMany = jest.fn();
const gatedFarms = jest.fn();
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        tenantMembership: { findMany: (args: unknown) => findMany(args) },
        tenantIdentityProvider: { findMany: (args: unknown) => gatedFarms(args) },
    },
}));

const authMock = jest.fn();
jest.mock('@/auth', () => ({
    auth: () => authMock(),
}));

// `social.farm-registration` decides whether the page offers `/start`. OFF by
// default here, so every pre-existing case keeps asserting the copy it was
// written about; the P3.6 block below turns it on.
const flagOn = jest.fn(async (_key: string, _userId: string | null) => false);
jest.mock('@/lib/feature-flags', () => ({
    isFeatureEnabled: (key: string, userId: string | null) => flagOn(key, userId),
}));

jest.mock('next-intl/server', () => {
    const en = (require('../helpers/catalogue') as typeof import('../helpers/catalogue')).readCatalogue('en');
    return {
        getTranslations: async (ns: string) => {
            const dict = (en as unknown as Record<string, Record<string, string>>)[ns] ?? {};
            const t = (key: string) => dict[key] ?? `${ns}.${key}`;
            // `t.rich` is used for `signedInAs`; the page only needs the text.
            (t as unknown as { rich: unknown }).rich = (
                key: string,
                vals: Record<string, unknown>,
            ) => (dict[key] ?? key).replace(/<b>|<\/b>/g, '').replace('{email}', String(vals.email));
            return t;
        },
    };
});

import NoTenantPage from '@/app/no-tenant/page';

const EN = (require('../helpers/catalogue') as typeof import('../helpers/catalogue')).readCatalogue('en').noTenant as Record<string, string>;

function signedInAs(id = 'u-1', memberships: Array<{ slug: string }> = []) {
    authMock.mockResolvedValue({
        user: { id, email: 'farmer@example.test', memberships },
    });
}

/** Rows shaped as `accessGrantingTenantSlugs` selects them. */
function dbGrants(...slugs: string[]) {
    findMany.mockResolvedValue(slugs.map((slug) => membership(slug)));
}

const membership = (slug: string, deniedAt: Date | null = null) => ({
    tenantId: `t-${slug}`,
    role: 'EDITOR',
    entraGateDeniedAt: deniedAt,
    tenant: { slug },
});

beforeEach(() => {
    authMock.mockReset();
    findMany.mockReset();
    gatedFarms.mockReset();
    gatedFarms.mockResolvedValue([]);
    flagOn.mockReset();
    flagOn.mockImplementation(async () => false);
    setViewport('mobile');
});

async function renderPage() {
    render(await NoTenantPage());
}

describe.each(['mobile', 'desktop'] as const)('on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('a farm creator is told their SESSION is stale, not to find an admin', async () => {
        // #1738 as hit on production: the OWNER membership exists, the token
        // predates it.
        signedInAs('u-1', []);
        dbGrants('agrent-platform-83605c04');

        await renderPage();

        expect(screen.getByTestId('no-tenant-body')).toHaveTextContent(EN.staleBody);
        expect(screen.getByText(EN.staleTitle)).toBeInTheDocument();
        // The sentence that sent the owner of a farm looking for an
        // administrator who does not exist.
        expect(screen.getByTestId('no-tenant-body')).not.toHaveTextContent(/admin/i);
    });

    it('someone with no farm at all still gets the original advice', async () => {
        // The control, and the reason the old copy stays: for this person
        // "ask your admin" is correct and "sign in again" would be a loop.
        signedInAs('u-2', []);
        dbGrants();

        await renderPage();

        expect(screen.getByTestId('no-tenant-body')).toHaveTextContent(EN.body);
        expect(screen.getByText(EN.title)).toBeInTheDocument();
        expect(screen.getByTestId('no-tenant-body')).toHaveTextContent(/admin/i);
    });

    it('the two arms render DIFFERENT text — the discriminator', async () => {
        // Asserted as a difference as well as two values. If the page rendered
        // one message for both inputs, each case above could still be made to
        // pass by a copy edit that collapsed them.
        signedInAs('u-3', []);
        dbGrants('alpha');
        await renderPage();
        const stale = screen.getByTestId('no-tenant-body').textContent;

        screen.getByTestId('no-tenant-body').remove();
        signedInAs('u-3', []);
        dbGrants();
        await renderPage();
        const plain = screen.getByTestId('no-tenant-body').textContent;

        expect(stale).not.toBe(plain);
    });
});

describe('it does not invent a diagnosis', () => {
    it('a token that already knows every farm gets the ORIGINAL message', async () => {
        // Reached by navigating here directly with a good session. Telling
        // this person their session is stale would be a diagnosis of a
        // problem they do not have.
        signedInAs('u-4', [{ slug: 'alpha' }]);
        dbGrants('alpha');

        await renderPage();

        expect(screen.getByTestId('no-tenant-body')).toHaveTextContent(EN.body);
    });

    it('the cross_tenant case — token has the old farms, not the new one', async () => {
        // The page's SECOND caller. `cross_tenant` redirects here too
        // (`src/middleware.ts`), and it was getting the same wrong advice.
        signedInAs('u-5', [{ slug: 'alpha' }, { slug: 'beta' }]);
        dbGrants('alpha', 'beta', 'gamma');

        await renderPage();

        expect(screen.getByTestId('no-tenant-body')).toHaveTextContent(EN.staleBody);
    });

    it('keeps the account link and the sign-out control on both arms', async () => {
        // P2.7 put the account link here because a membership-less user could
        // not otherwise reach their own settings, and sign-out is the remedy
        // the stale copy now tells them to use. A branch that dropped either
        // would strand the person the branch was added for.
        for (const grants of [['alpha'], []]) {
            signedInAs('u-6', []);
            dbGrants(...grants);
            const { unmount } = render(await NoTenantPage());
            expect(screen.getByTestId('no-tenant-account-link')).toBeInTheDocument();
            expect(screen.getByRole('button', { name: EN.signOut })).toBeInTheDocument();
            unmount();
        }
    });
});

describe('P3.6 — a person with no farm can create one (no dead end)', () => {
    function registrationOpen(open: boolean) {
        flagOn.mockImplementation(async (key: string) => key === 'social.farm-registration' && open);
    }

    it.each(['mobile', 'desktop'] as const)('offers «create your farm» → /start on %s', async (viewport) => {
        setViewport(viewport);
        registrationOpen(true);
        signedInAs('u-7', []);
        dbGrants();

        await renderPage();

        const link = screen.getByRole('link', { name: EN.createFarm });
        expect(link).toHaveAttribute('href', '/start');
        expect(screen.getByTestId('no-tenant-body')).toHaveTextContent(EN.bodyCreate);
        // The person was told to find an administrator; now they are told
        // they can register, and only asked for an invite if they work on
        // someone else's farm.
        expect(screen.getByTestId('no-tenant-body')).not.toHaveTextContent(EN.body);
        // Asked about the GLOBAL capability, exactly as `/start` asks it.
        expect(flagOn).toHaveBeenCalledWith('social.farm-registration', null);
    });

    it('does NOT offer it while farm registration is off — /start would 404', async () => {
        registrationOpen(false);
        signedInAs('u-8', []);
        dbGrants();

        await renderPage();

        expect(screen.queryByRole('link', { name: EN.createFarm })).not.toBeInTheDocument();
        expect(screen.getByTestId('no-tenant-body')).toHaveTextContent(EN.body);
    });

    it('does NOT offer it on the stale arm — that person already has a farm', async () => {
        registrationOpen(true);
        signedInAs('u-9', []);
        dbGrants('alpha');

        await renderPage();

        expect(screen.queryByRole('link', { name: EN.createFarm })).not.toBeInTheDocument();
        expect(screen.getByTestId('no-tenant-body')).toHaveTextContent(EN.staleBody);
        expect(screen.queryByText(EN.otherAccountHint)).not.toBeInTheDocument();
    });

    it('tells a person who may be in the wrong account how to get back to theirs', async () => {
        // Sign in with Apple's «Hide My Email» mints a private-relay address
        // matching no existing account — the case hit on production 2026-12-20.
        registrationOpen(true);
        signedInAs('u-10', []);
        dbGrants();

        await renderPage();

        expect(screen.getByText(EN.otherAccountHint)).toBeInTheDocument();
    });
});

describe.each(['mobile', 'desktop'] as const)('a member held out by an Entra group gate, on %s', (viewport) => {
    const ID = '11111111-1111-4111-8111-111111111111';
    /** `alpha` refused this person at their last Microsoft sign-in. */
    function held(gateOn: boolean, ...open: string[]) {
        signedInAs('u-11', open.map((slug) => ({ slug })));
        findMany.mockResolvedValue([membership('alpha', new Date()), ...open.map((s) => membership(s))]);
        gatedFarms.mockResolvedValue([{ tenantId: 't-alpha', configJson: { aadTenantId: ID, clientId: ID, enforceGroupGate: gateOn } }]);
    }
    beforeEach(() => {
        setViewport(viewport);
        flagOn.mockImplementation(async () => true);
    });

    it.each([[[]], [['beta']]])('is told about the group, not a stale session (other farms: %j)', async (open) => {
        held(true, ...(open as string[]));
        await renderPage();
        expect(screen.getByTestId('no-tenant-body')).toHaveTextContent(EN.heldBody);
        expect(screen.getByText(EN.heldTitle)).toBeInTheDocument();
        // They have a farm; registering another is not the way in.
        expect(screen.queryByRole('link', { name: EN.createFarm })).not.toBeInTheDocument();
    });

    it('is told to sign in again once the farm switches the gate off', async () => {
        held(false);
        await renderPage();
        expect(screen.getByTestId('no-tenant-body')).toHaveTextContent(EN.staleBody);
    });
});
