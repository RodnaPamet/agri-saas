/** The accepted-invitation step refreshes the session first, then opens the farm. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const getCsrfToken = jest.fn();
jest.mock('next-auth/react', () => ({ getCsrfToken: () => getCsrfToken() }));

import { OpenAccepted } from '@/app/invite/accepted/OpenAccepted';

const labels = { opening: 'opening', failed: 'failed', retry: 'retry' };
const navigate = jest.fn();
const fetchMock = jest.fn();
const show = () => render(<OpenAccepted destination="/t/farm/dashboard" labels={labels} navigate={navigate} />);

beforeEach(() => {
    jest.resetAllMocks();
    getCsrfToken.mockResolvedValue('csrf');
    global.fetch = fetchMock as unknown as typeof fetch;
});

it('opens the farm only once the refresh has finished', async () => {
    let finish!: (r: { ok: boolean }) => void;
    fetchMock.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    show();

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/auth/session');
    expect(init).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/json' } });
    expect(JSON.parse(init.body)).toEqual({ csrfToken: 'csrf', data: {} });
    expect(navigate).not.toHaveBeenCalled();

    finish({ ok: true });
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/t/farm/dashboard'));
    expect(navigate).toHaveBeenCalledTimes(1);
});

it.each([
    ['a refused refresh', () => fetchMock.mockResolvedValueOnce({ ok: false })],
    ['no connection', () => fetchMock.mockRejectedValueOnce(new Error('offline'))],
    ['no CSRF token', () => getCsrfToken.mockResolvedValueOnce(undefined)],
])('%s says so and offers another try', async (_name, fail) => {
    fail();
    show();
    expect(await screen.findByText('failed')).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();

    fetchMock.mockResolvedValue({ ok: true });
    fireEvent.click(screen.getByRole('button', { name: 'retry' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/t/farm/dashboard'));
});

it.each([
    ['the first request', () => getCsrfToken.mockReturnValue(new Promise(() => {})), 0],
    ['the refresh itself', () => fetchMock.mockReturnValue(new Promise(() => {})), 1],
])('%s never answering ends in another try', async (_name, stall, posts) => {
    jest.useFakeTimers();
    try {
        stall();
        show();
        await act(async () => { await jest.advanceTimersByTimeAsync(19_000); });
        expect(screen.getByText('opening')).toBeInTheDocument();

        await act(async () => { await jest.advanceTimersByTimeAsync(2_000); });
        expect(screen.getByRole('button', { name: 'retry' })).toBeInTheDocument();
        expect(navigate).not.toHaveBeenCalled();
        expect(fetchMock).toHaveBeenCalledTimes(posts);
    } finally {
        jest.useRealTimers();
    }
});

it('a first request that answers after the limit starts nothing', async () => {
    jest.useFakeTimers();
    try {
        let answer!: (token: string) => void;
        getCsrfToken.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
        show();
        await act(async () => { await jest.advanceTimersByTimeAsync(21_000); });
        await act(async () => { answer('csrf'); });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(navigate).not.toHaveBeenCalled();
    } finally {
        jest.useRealTimers();
    }
});
