/** The farm's sprayer, asked once beside the spraying hours it decides (#4120). */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';

import { SprayerSetting } from '@/components/agro/SprayerSetting';

import { readCatalogue } from '../helpers/catalogue';

const apiPut = jest.fn();
jest.mock('@/lib/api-client', () => ({ apiPut: (...args: unknown[]) => apiPut(...args) }));
jest.mock('@/lib/tenant-context-provider', () => ({ useTenantApiUrl: () => (path: string) => `/api/t/acme${path}` }));

const messages = readCatalogue('en');
const COPY = messages.ag.sprayer;
const mount = (reducesDrift: boolean | null, canWrite = true) => {
    const onSaved = jest.fn();
    render(<NextIntlClientProvider locale="en" messages={messages}><SprayerSetting reducesDrift={reducesDrift} canWrite={canWrite} onSaved={onSaved} /></NextIntlClientProvider>);
    return onSaved;
};
beforeEach(() => apiPut.mockReset().mockResolvedValue({}));

it('asks until it is answered, and says that the strict limit holds', async () => {
    const onSaved = mount(null);
    expect(screen.getByText(COPY.unanswered)).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: COPY.yes }));
    expect(apiPut).toHaveBeenCalledWith('/api/t/acme/climate/sprayer', { reducesDrift: true });
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
});

it('an answer is shown, and can be changed', async () => {
    mount(true);
    expect(screen.getByText(COPY.reduces)).toBeVisible();
    expect(screen.queryByText(COPY.question)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: COPY.change }));
    await userEvent.click(screen.getByRole('button', { name: COPY.no }));
    expect(apiPut).toHaveBeenCalledWith('/api/t/acme/climate/sprayer', { reducesDrift: false });
});

it('a failed save is said, and nothing is read again', async () => {
    apiPut.mockRejectedValueOnce(new Error('x'));
    const onSaved = mount(null);
    await userEvent.click(screen.getByRole('button', { name: COPY.no }));
    expect(await screen.findByRole('alert')).toHaveTextContent(COPY.failed);
    expect(onSaved).not.toHaveBeenCalled();
});

it('somebody who may only look sees the limit and no question', () => {
    mount(null, false);
    expect(screen.getByText(COPY.unanswered)).toBeVisible();
    expect(screen.queryByRole('button')).toBeNull();
});
