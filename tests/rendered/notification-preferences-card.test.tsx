/**
 * @jest-environment jsdom
 *
 * #3860 — how each farm tells you. The choice is optimistic, so what matters
 * is that it goes BACK when it was not stored, and that quick changes are
 * stored in the order they were made.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import { readCatalogue } from '../helpers/catalogue';

const apiPut = jest.fn();
jest.mock('@/lib/api-client', () => ({ apiPut: (...a: unknown[]) => apiPut(...a) }));
const toastError = jest.fn();
jest.mock('@/components/ui/hooks', () => ({
    ...(jest.requireActual('@/components/ui/hooks') as object),
    useToast: () => ({ error: toastError }),
}));

import { NotificationPreferencesCard } from '@/app/account/profile/NotificationPreferencesCard';

const en = readCatalogue('en') as unknown as { account: { notificationPreferences: Record<string, string> } };
const copy = en.account.notificationPreferences;
const URL = '/api/account/notification-preferences';
const farm = (id: string, delivery: string) => ({ farmId: id, farmName: `Farm ${id}`, farmSlug: id, delivery });

const show = (farms: ReturnType<typeof farm>[]) =>
    render(
        <NextIntlClientProvider locale="en" messages={en as never}>
            <NotificationPreferencesCard initial={farms as never} />
        </NextIntlClientProvider>,
    );
const group = (id: string) => within(screen.getByRole('radiogroup', { name: new RegExp(`Farm ${id}`) }));
const picked = (id: string) => group(id).getByRole('radio', { checked: true }).textContent;

beforeEach(() => {
    apiPut.mockReset().mockResolvedValue({});
    toastError.mockReset();
});

it('shows each farm’s stored choice, and stores a change for that farm only', async () => {
    show([farm('a', 'IMMEDIATE'), farm('b', 'DISABLED')]);
    expect([picked('a'), picked('b')]).toEqual([copy.immediate, copy.off]);

    fireEvent.click(group('a').getByRole('radio', { name: copy.daily }));
    expect([picked('a'), picked('b')]).toEqual([copy.daily, copy.off]);
    await waitFor(() => expect(apiPut.mock.calls).toEqual([[URL, { farmId: 'a', delivery: 'DAILY_DIGEST' }]]));
});

it('goes back to the last stored choice when a change is not stored', async () => {
    show([farm('a', 'IMMEDIATE')]);
    fireEvent.click(group('a').getByRole('radio', { name: copy.daily }));
    await waitFor(() => expect(apiPut).toHaveBeenCalledTimes(1));

    apiPut.mockRejectedValue(new Error('offline'));
    fireEvent.click(group('a').getByRole('radio', { name: copy.off }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(copy.saveFailed));
    expect(picked('a')).toBe(copy.daily);
});

it('stores quick changes one after another, so the last one wins', async () => {
    let release = () => {};
    apiPut.mockImplementationOnce(() => new Promise<void>((done) => { release = done; }));
    show([farm('a', 'IMMEDIATE')]);
    fireEvent.click(group('a').getByRole('radio', { name: copy.daily }));
    fireEvent.click(group('a').getByRole('radio', { name: copy.off }));
    await waitFor(() => expect(apiPut).toHaveBeenCalledTimes(1));

    release();
    await waitFor(() => expect(apiPut).toHaveBeenLastCalledWith(URL, { farmId: 'a', delivery: 'DISABLED' }));
    expect(picked('a')).toBe(copy.off);
});

it('explains the rule for messages only when several farms can disagree', () => {
    const { unmount } = show([farm('a', 'IMMEDIATE')]);
    expect(screen.queryByText(copy.severalFarms)).toBeNull();
    unmount();
    show([farm('a', 'IMMEDIATE'), farm('b', 'IMMEDIATE')]);
    expect(screen.getByText(copy.severalFarms)).toBeInTheDocument();
});

it('is not there for a person with no farm', () => {
    expect(show([]).container).toBeEmptyDOMElement();
});
