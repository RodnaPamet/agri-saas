/**
 * «Изтеглете данните си» on /account/security.
 *
 * The privacy notice promises a download "from your account settings", and the
 * route exists, but nothing on the web called it. These tests hold the control:
 * it saves the file under the server's name, sends ONE request however fast it
 * is pressed (the route allows 5 an hour), and says what happened when it does
 * not work: a rate limit with the minutes from `Retry-After`, a failed
 * download, a session that has ended. Run at both viewports, because the
 * section has no viewport branch and should read the same on either.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as React from 'react';

jest.mock('next-intl', () => ({
    useLocale: () => 'bg',
    useTranslations: (ns: string) => {
        const t = (key: string, vars?: Record<string, unknown>) =>
            vars ? `${ns}.${key}:${Object.values(vars).join('|')}` : `${ns}.${key}`;
        t.has = () => false;
        return t;
    },
}));

import { ACCOUNT_EXPORT_PATH, DataExportSection } from '@/app/account/security/DataExportSection';
import { SIGN_IN_AGAIN_HREF } from '@/components/account/SoleOwnerFarms';
import { restoreViewport, setViewport } from './viewport';

const X = 'account.security.dataExport';

const fetchMock = jest.fn();
let saved: { name: string; href: string }[] = [];
const createObjectURL = jest.fn(() => 'blob:export');
const revokeObjectURL = jest.fn();
let clickSpy: jest.SpyInstance;

/** A fetch answer: jsdom has no `Response`, so only what the component reads. */
function answer(status: number, headers: Record<string, string> = {}, body: unknown = {}) {
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: (name: string) => lower[name.toLowerCase()] ?? null },
        blob: async () => new Blob(['{"user":{}}'], { type: 'application/json' }),
        json: async () => body,
    } as unknown as Response;
}

describe.each(['mobile', 'desktop'] as const)('the data export at %s width', (viewport) => {
    beforeEach(() => {
        setViewport(viewport);
        fetchMock.mockReset();
        global.fetch = fetchMock as unknown as typeof fetch;
        saved = [];
        createObjectURL.mockClear();
        revokeObjectURL.mockClear();
        Object.assign(URL, { createObjectURL, revokeObjectURL });
        clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
            saved.push({ name: this.download, href: this.href });
        });
    });
    afterEach(() => {
        clickSpy.mockRestore();
        restoreViewport();
    });

    it('offers the notice’s own words and saves the file under the server’s name', async () => {
        fetchMock.mockResolvedValue(
            answer(200, { 'Content-Disposition': 'attachment; filename="agrent-my-data.json"' }),
        );
        render(<DataExportSection />);
        expect(screen.getByRole('heading', { name: 'privacy.exportTitle' })).toBeInTheDocument();
        expect(screen.getByText('privacy.exportBody')).toBeInTheDocument();

        await userEvent.click(screen.getByRole('button', { name: `${X}.action` }));

        expect(await screen.findByRole('status')).toHaveTextContent(`${X}.done`);
        expect(fetchMock).toHaveBeenCalledWith(ACCOUNT_EXPORT_PATH, expect.objectContaining({ cache: 'no-store' }));
        expect(saved).toEqual([{ name: 'agrent-my-data.json', href: 'blob:export' }]);
        expect(revokeObjectURL).toHaveBeenCalledWith('blob:export');
    });

    it('a double press sends one request, and the button says it is working meanwhile', async () => {
        let resolve!: (r: Response) => void;
        fetchMock.mockReturnValue(new Promise<Response>((r) => (resolve = r)));
        render(<DataExportSection />);
        const button = screen.getByRole('button', { name: `${X}.action` });

        await userEvent.dblClick(button);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(screen.getByRole('button', { name: `${X}.busy` })).toBeDisabled();

        await act(async () => resolve(answer(200)));
        // Without the server's name it still saves, under the same fixed name.
        await waitFor(() => expect(saved).toEqual([{ name: 'agrent-my-data.json', href: 'blob:export' }]));
        expect(screen.getByRole('button', { name: `${X}.action` })).toBeEnabled();
    });

    it('a rate limit says when to try again, in minutes from Retry-After, and saves nothing', async () => {
        fetchMock.mockResolvedValue(answer(429, { 'Retry-After': '1500' }));
        render(<DataExportSection />);
        await userEvent.click(screen.getByRole('button', { name: `${X}.action` }));

        expect(await screen.findByRole('status')).toHaveTextContent(`${X}.rateLimited:25`);
        expect(saved).toEqual([]);
        // Control: an unreadable header still names a wait rather than none.
        fetchMock.mockResolvedValue(answer(429));
        await userEvent.click(screen.getByRole('button', { name: `${X}.action` }));
        await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(`${X}.rateLimited:60`));
    });

    it.each([
        ['a server error', () => Promise.resolve(answer(500))],
        ['no network', () => Promise.reject(new TypeError('Failed to fetch'))],
    ])('%s says the download failed, and the button works again', async (_label, reply) => {
        fetchMock.mockImplementation(reply);
        render(<DataExportSection />);
        await userEvent.click(screen.getByRole('button', { name: `${X}.action` }));

        expect(await screen.findByRole('status')).toHaveTextContent(`${X}.failed`);
        expect(saved).toEqual([]);
        expect(screen.getByRole('button', { name: `${X}.action` })).toBeEnabled();
    });

    it('a session that has ended leads to sign-in, back to this page', async () => {
        fetchMock.mockResolvedValue(answer(401));
        render(<DataExportSection />);
        await userEvent.click(screen.getByRole('button', { name: `${X}.action` }));

        expect(await screen.findByRole('status')).toHaveTextContent(`${X}.signedOut`);
        expect(screen.getByRole('link', { name: `${X}.signInAgain` })).toHaveAttribute('href', SIGN_IN_AGAIN_HREF);
        expect(saved).toEqual([]);
    });

    it('a farm owing its code says so and links to that farm’s code page, coming back here', async () => {
        window.history.replaceState({}, '', '/confirm-age');
        fetchMock.mockResolvedValue(
            answer(403, {}, { error: { code: 'MFA_REQUIRED', message: 'x', params: { tenantSlug: 'kod' } } }),
        );
        render(<DataExportSection />);
        await userEvent.click(screen.getByRole('button', { name: `${X}.action` }));

        const link = await screen.findByRole('link', { name: 'account.security.secondFactorOwed.link' });
        expect(link).toHaveAttribute('href', `/t/kod/auth/mfa?next=${encodeURIComponent('/confirm-age#download-data')}`);
        expect(screen.queryByText(`${X}.failed`)).not.toBeInTheDocument();
        expect(saved).toEqual([]);
        // Control: any other 403 is the plain failure.
        fetchMock.mockResolvedValue(answer(403, {}, { error: { code: 'FORBIDDEN' } }));
        await userEvent.click(screen.getByRole('button', { name: `${X}.action` }));
        expect(await screen.findByText(`${X}.failed`)).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'account.security.secondFactorOwed.link' })).not.toBeInTheDocument();
    });
});
