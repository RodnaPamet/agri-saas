/**
 * #3798 — the 404 page offers sign-out to a signed-in person.
 *
 * The Edge sends a person page to the code page of the first farm whose
 * second factor the cookie says is owed. If that farm was renamed or left
 * after the cookie was written, the code page answers 404, and the page's only
 * way on, «Return to Dashboard», goes through the Edge to the same 404. Until
 * the cookie is re-minted, sign-out is the way out, so this page must offer it.
 * An anonymous visitor gets no sign-out button, because they have nothing to
 * sign out of.
 */
import * as React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';

const authMock = jest.fn();
jest.mock('@/auth', () => ({ auth: () => authMock() }));
const signOutAndPurge = jest.fn(async () => undefined);
jest.mock('@/lib/auth/sign-out', () => ({ signOutAndPurge: (...a: unknown[]) => signOutAndPurge(...(a as [])) }));

jest.mock('next-intl/server', () => {
    const en = (require('../helpers/catalogue') as typeof import('../helpers/catalogue')).readCatalogue('en');
    return {
        getTranslations: async (ns: string) => {
            const dict = (en as unknown as Record<string, Record<string, string>>)[ns] ?? {};
            return (key: string) => dict[key] ?? `${ns}.${key}`;
        },
    };
});

import NotFound from '@/app/not-found';

const EN = (
    (require('../helpers/catalogue') as typeof import('../helpers/catalogue')).readCatalogue('en') as unknown as Record<
        string,
        Record<string, string>
    >
).notFound;

beforeEach(() => {
    authMock.mockReset();
    signOutAndPurge.mockClear();
});

it('signed in: the page offers sign-out beside the way back', async () => {
    authMock.mockResolvedValue({ user: { id: 'u-1' } });
    render(await NotFound());

    expect(screen.getByRole('link', { name: EN.returnToDashboard })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: EN.signOut }));
    // The house sign-out, which also purges the device's cached farm data.
    expect(signOutAndPurge).toHaveBeenCalledWith({ callbackUrl: '/login' });
});

it('anonymous: no sign-out button', async () => {
    authMock.mockResolvedValue(null);
    render(await NotFound());

    expect(screen.getByRole('link', { name: EN.returnToDashboard })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: EN.signOut })).toBeNull();
});
