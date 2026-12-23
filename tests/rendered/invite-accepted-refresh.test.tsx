/** The accepted-invitation step refreshes the session first, then opens the farm. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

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
    // A connection that never answers must end in the retry, not in «opening».
    expect(init.signal).toBeInstanceOf(AbortSignal);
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
