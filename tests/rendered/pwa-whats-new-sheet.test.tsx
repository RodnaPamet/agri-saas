/**
 * «Какво ново» — what a person SEES after an update (P11.5), at both
 * viewports: on a phone the sheet is a bottom drawer, on a desktop a side
 * panel, and both must show the entry and remember the dismissal.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), back: jest.fn(), forward: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/dashboard',
    useSearchParams: () => new URLSearchParams(),
}));

import { PwaIntegration } from '@/components/pwa/PwaIntegration';
import { WhatsNewSheet } from '@/components/pwa/WhatsNewSheet';
import { WHATS_NEW_ENTRIES, whatsNewStorageKey } from '@/lib/pwa/whats-new';
import { restoreViewport, setViewport } from './viewport';

jest.mock('@/components/pwa/AppBadgeSync', () => ({ AppBadgeSync: () => null }));

const LATEST = WHATS_NEW_ENTRIES[0];

afterEach(() => {
    restoreViewport();
    window.localStorage.clear();
});

describe.each(['mobile', 'desktop'] as const)('on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('shows nothing on a first install, and remembers the current version silently', async () => {
        render(<WhatsNewSheet userId="u1" />);
        await waitFor(() => expect(window.localStorage.getItem(whatsNewStorageKey('u1'))).toBe(LATEST.id));
        expect(screen.queryByText("What's new")).not.toBeInTheDocument();
    });

    it('shows the latest entry once after an update, and not again once dismissed', async () => {
        window.localStorage.setItem(whatsNewStorageKey('u1'), '2000-01-01');
        const { unmount } = render(<WhatsNewSheet userId="u1" />);

        expect(await screen.findByText(LATEST.en[0])).toBeInTheDocument();
        await act(async () => {
            fireEvent.click(document.getElementById('whats-new-dismiss')!);
        });
        expect(window.localStorage.getItem(whatsNewStorageKey('u1'))).toBe(LATEST.id);
        unmount();

        render(<WhatsNewSheet userId="u1" />);
        // Give the mount effect its turn, then assert it stayed shut.
        await act(async () => {});
        expect(screen.queryByText(LATEST.en[0])).not.toBeInTheDocument();
    });

    it('CONTROL: the version this person already saw shows nothing', async () => {
        window.localStorage.setItem(whatsNewStorageKey('u1'), LATEST.id);
        render(<WhatsNewSheet userId="u1" />);
        await act(async () => {});
        expect(screen.queryByText(LATEST.en[0])).not.toBeInTheDocument();
    });
});

it('is not shown to a machine operator, whose screens it is not about, nor counted as seen', async () => {
    setViewport('mobile');
    window.localStorage.setItem(whatsNewStorageKey('u1'), '2000-01-01');
    const { unmount } = render(<PwaIntegration userId="u1" operator />);
    await act(async () => {});
    expect(screen.queryByText(LATEST.en[0])).not.toBeInTheDocument();
    expect(window.localStorage.getItem(whatsNewStorageKey('u1'))).toBe('2000-01-01');
    unmount();
    // Control: the same person with another role.
    render(<PwaIntegration userId="u1" operator={false} />);
    expect(await screen.findByText(LATEST.en[0])).toBeInTheDocument();
});
