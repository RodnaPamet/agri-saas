/**
 * ADR 0003 — the bottom-bar trial's layout switch.
 *
 * Two properties. A successful choice REFRESHES the route, because the bar is
 * resolved by the server layout and a client-only state change would leave
 * the old bar on screen. And a failed write REVERTS the radio, because a
 * control that stays on «Центрове» while the column says USAGE tells the
 * person they are testing a layout they are not.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as React from 'react';

jest.mock('next-intl', () => ({
    useTranslations: () => (key: string) => key,
    useLocale: () => 'bg',
}));

const refresh = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const apiPut = jest.fn();
jest.mock('@/lib/api-client', () => ({
    apiGet: jest.fn(),
    apiPut: (...a: unknown[]) => apiPut(...a),
    apiPost: jest.fn(),
    apiDelete: jest.fn(),
    apiPatch: jest.fn(),
}));

const toastError = jest.fn();
jest.mock('@/components/ui/hooks', () => ({
    ...(jest.requireActual('@/components/ui/hooks') as object),
    useToast: () => ({ error: (...a: unknown[]) => toastError(...a), success: jest.fn(), info: jest.fn(), warning: jest.fn() }),
}));

import { NavTrialCard } from '@/components/nav/NavTrialCard';

beforeEach(() => {
    apiPut.mockReset();
    refresh.mockReset();
    toastError.mockReset();
});

const radio = (value: 'USAGE' | 'HUBS') =>
    screen.getAllByRole('radio').find((r) => r.getAttribute('value') === value)!;

it('saves the chosen layout and refreshes so the server redraws the bar', async () => {
    apiPut.mockResolvedValue({ layout: 'HUBS' });
    render(<NavTrialCard initialLayout="USAGE" />);
    expect(radio('USAGE')).toHaveAttribute('aria-checked', 'true');

    await userEvent.click(radio('HUBS'));

    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(apiPut).toHaveBeenCalledWith('/api/account/nav-trial', { layout: 'HUBS' });
    expect(radio('HUBS')).toHaveAttribute('aria-checked', 'true');
});

it('reverts and says so when the write fails', async () => {
    apiPut.mockRejectedValue(new Error('offline'));
    render(<NavTrialCard initialLayout="USAGE" />);

    await userEvent.click(radio('HUBS'));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('saveFailed'));
    expect(radio('USAGE')).toHaveAttribute('aria-checked', 'true');
    expect(refresh).not.toHaveBeenCalled();
});
