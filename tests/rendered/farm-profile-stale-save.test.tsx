/**
 * The farm profile is saved against the version it was filled from (#3896).
 *
 * The server refuses a save of a version that has moved on, but only when it is
 * told which version that was. Without it the last person to press «Запази»
 * erases what the other one wrote, and neither is told.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as React from 'react';

jest.mock('next-intl', () => {
    const t = Object.assign((key: string) => key, { has: () => false });
    return { useTranslations: () => t, useLocale: () => 'bg' };
});

jest.mock('next/navigation', () => ({
    usePathname: () => '/t/acme/admin/farm-profile',
    useRouter: () => ({ push: jest.fn(), prefetch: jest.fn() }),
    useSearchParams: () => new URLSearchParams(),
}));

jest.mock('@/lib/tenant-context-provider', () => {
    const apiUrl = (p: string) => `/api/t/acme${p}`;
    return {
        useTenantApiUrl: () => apiUrl,
        useTenantHref: () => (p: string) => `/t/acme${p}`,
    };
});

import { mobileOnly } from './viewport';

import { hasUnsavedChanges } from '@/lib/unsaved/registry';
import AdminFarmProfilePage from '@/app/t/[tenantSlug]/(app)/admin/farm-profile/page';

type Answer = { status: number; body: object };
const PROFILE = { producerName: 'Синтетично стопанство', address: '', sizeHa: null, grainProduced: [] };

describe('saving the farm profile', () => {
    mobileOnly('the version sent and the text kept do not depend on the width');

    const realFetch = global.fetch;
    let versionsSent: (string | undefined)[];

    async function open(read: Answer, saves: Answer[]) {
        versionsSent = [];
        global.fetch = jest.fn(async (_url: unknown, init?: RequestInit) => {
            const isSave = init?.method === 'PUT';
            if (isSave) versionsSent.push((init?.headers as Record<string, string>)['If-Match']);
            const answer = isSave ? saves.shift()! : read;
            return { ok: answer.status < 400, status: answer.status, json: async () => answer.body };
        }) as unknown as typeof fetch;
        render(<AdminFarmProfilePage />);
        await screen.findByLabelText('fields.address');
    }
    const save = () => userEvent.click(screen.getByRole('button', { name: 'save' }));

    afterEach(() => {
        global.fetch = realFetch;
    });

    it('names the version it read, then the one its own save made', async () => {
        await open({ status: 200, body: { ...PROFILE, version: 4 } }, [
            { status: 200, body: { ...PROFILE, version: 5 } },
            { status: 200, body: { ...PROFILE, version: 6 } },
        ]);
        await save();
        await screen.findByText('saved');
        await save();
        await waitFor(() => expect(versionsSent).toEqual(['4', '5']));
    });

    it('says the data changed, and keeps what was typed', async () => {
        await open({ status: 200, body: { ...PROFILE, version: 4 } }, [
            { status: 409, body: { error: { code: 'STALE_DATA', message: 'Данните бяха променени от друг.' } } },
        ]);
        await userEvent.type(screen.getByLabelText('fields.address'), 'Плевен');
        await save();
        expect(await screen.findByText('Данните бяха променени от друг.')).toBeInTheDocument();
        expect(screen.getByLabelText('fields.address')).toHaveValue('Плевен');
    });

    it('is unsaved from the first change until it is saved (#3903)', async () => {
        await open({ status: 200, body: { ...PROFILE, version: 4 } }, [
            { status: 200, body: { ...PROFILE, address: 'Плевен', version: 5 } },
        ]);
        expect(hasUnsavedChanges()).toBe(false);
        await userEvent.type(screen.getByLabelText('fields.address'), 'Плевен');
        expect(hasUnsavedChanges()).toBe(true);
        await save();
        await screen.findByText('saved');
        expect(hasUnsavedChanges()).toBe(false);
        // The ЕИК is sent by its own button, so it counts on its own.
        await userEvent.type(screen.getByLabelText('fields.eik'), '1');
        expect(hasUnsavedChanges()).toBe(true);
    });

    it('a form that never loaded cannot replace a stored profile', async () => {
        await open({ status: 500, body: {} }, [{ status: 409, body: { error: { code: 'STALE_DATA', message: 'x' } } }]);
        await save();
        // 0 means «there was none»: the server refuses it when there is one.
        await waitFor(() => expect(versionsSent).toEqual(['0']));
    });
});
