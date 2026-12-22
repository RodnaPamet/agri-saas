/**
 * @jest-environment jsdom
 *
 * `/r/{code}` follows `auth.open-registration` (owner ruling 2026-12-21).
 *
 * Closed (today): a key is needed, staff will call, the call-back form is the
 * way forward and `/start` is a small "already have a key?" link.
 * Open (after the national launch): `/start` is the primary action and the
 * call-back form stays as the secondary one. The flag is read per request, so
 * the last case renders closed → open → closed in one process, which is what a
 * launch followed by a rollback looks like from this page.
 *
 * Real English copy from the catalogue: a key-echo mock would pass while the
 * wrong SENTENCE is shown, which is the defect this page can have.
 */
import * as React from 'react';
import { render, screen, cleanup } from '@testing-library/react';

import { setViewport, restoreViewport } from './viewport';

const flags = new Map<string, boolean>();
const flagCalls: Array<[string, string | null]> = [];
jest.mock('@/lib/feature-flags', () => ({
    isFeatureEnabled: async (key: string, userId: string | null) => {
        flagCalls.push([key, userId]);
        return flags.get(key) ?? false;
    },
}));

jest.mock('@/app-layer/usecases/referrals', () => ({
    resolveLiveReferral: async (code: string) => (code === 'live01' ? { code, userId: 'u-inviter' } : null),
    readInviterPublicName: async () => 'Иван',
}));

jest.mock('next/navigation', () => ({
    notFound: () => {
        throw new Error('NEXT_NOT_FOUND');
    },
}));

jest.mock('next-intl/server', () => {
    const en = (require('../helpers/catalogue') as typeof import('../helpers/catalogue')).readCatalogue('en');
    return {
        getTranslations: async (ns: string) => {
            const dict = ns
                .split('.')
                .reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], en) as Record<string, string>;
            return (key: string, vals?: Record<string, string>) => {
                let s = dict?.[key] ?? `${ns}.${key}`;
                for (const [k, v] of Object.entries(vals ?? {})) s = s.replace(`{${k}}`, v);
                return s;
            };
        },
    };
});

import ReferralLandingPage from '@/app/r/[code]/page';

const EN = (
    (require('../helpers/catalogue') as typeof import('../helpers/catalogue')).readCatalogue('en') as unknown as {
        referrals: { landing: Record<string, string> };
    }
).referrals.landing;

async function renderPage(code = 'live01') {
    cleanup();
    render(await ReferralLandingPage({ params: Promise.resolve({ code }) }));
}

beforeEach(() => {
    // The open beacon fires on mount; it is not what this suite is about.
    (globalThis as { fetch?: unknown }).fetch = jest.fn(async () => ({ ok: true }));
    flags.clear();
    flagCalls.length = 0;
    flags.set('social.farm-registration', true);
});
afterEach(restoreViewport);

describe.each(['mobile', 'desktop'] as const)('on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('registration CLOSED: a key is needed, staff will call, /start is the small "have a key" link', async () => {
        await renderPage();

        expect(screen.getByText(EN.staffWillCall)).toBeInTheDocument();
        expect(screen.queryByText(EN.openBody)).toBeNull();
        expect(screen.queryByText(EN.callBackInstead)).toBeNull();
        const start = screen.getByRole('link', { name: EN.haveKey });
        expect(start).toHaveAttribute('href', '/r/live01/start');
        expect(screen.queryByRole('link', { name: EN.register })).toBeNull();
        expect(document.getElementById('referral-lead-form')).not.toBeNull();
    });

    it('registration OPEN: /start leads, the call-back form stays as the secondary option', async () => {
        flags.set('auth.open-registration', true);
        await renderPage();

        const start = screen.getByRole('link', { name: EN.register });
        expect(start).toHaveAttribute('href', '/r/live01/start');
        expect(screen.getByText(EN.openBody)).toBeInTheDocument();
        expect(screen.getByText(EN.callBackInstead)).toBeInTheDocument();
        // The page no longer says a key is needed…
        expect(screen.queryByText(EN.staffWillCall)).toBeNull();
        expect(screen.queryByRole('link', { name: EN.haveKey })).toBeNull();
        // …and the call-back form is still there, AFTER the primary action.
        const form = document.getElementById('referral-lead-form');
        expect(form).not.toBeNull();
        expect(start.compareDocumentPosition(form!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        // Both flags are deployment statements, read with no user.
        expect(flagCalls).toEqual(
            expect.arrayContaining([
                ['auth.open-registration', null],
                ['social.farm-registration', null],
            ]),
        );
    });
});

it('open registration without farm registration does not offer a primary button into a 404', async () => {
    flags.set('auth.open-registration', true);
    flags.set('social.farm-registration', false);
    await renderPage();

    expect(screen.getByText(EN.staffWillCall)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: EN.register })).toBeNull();
    expect(screen.queryByRole('link', { name: EN.haveKey })).toBeNull();
});

it('reads the flag on EVERY request, so a rollback restores the closed page', async () => {
    await renderPage();
    expect(screen.getByText(EN.staffWillCall)).toBeInTheDocument();

    flags.set('auth.open-registration', true); // launch
    await renderPage();
    expect(screen.getByRole('link', { name: EN.register })).toBeInTheDocument();

    flags.set('auth.open-registration', false); // rollback
    await renderPage();
    expect(screen.getByText(EN.staffWillCall)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: EN.register })).toBeNull();
});

it('a dead code is still a 404 whatever the flag says', async () => {
    flags.set('auth.open-registration', true);
    await expect(ReferralLandingPage({ params: Promise.resolve({ code: 'dead' }) })).rejects.toThrow('NEXT_NOT_FOUND');
});
