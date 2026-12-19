/** @jest-environment jsdom */
/**
 * The download fanfare (owner, 2026-12-19): inflect's «all evidence is
 * current» rain, on the first PDF or zip of the day only — no toast.
 */
import * as React from 'react';
import { act, render } from '@testing-library/react';

const toastSuccessMock = jest.fn();
jest.mock('sonner', () => ({ toast: { success: (...a: unknown[]) => toastSuccessMock(...a) } }));

import { __setConfettiForTest } from '@/components/ui/hooks/use-celebration';
import { useDownloadFanfare } from '@/components/ui/hooks';
import { DOWNLOAD_FANFARE, MILESTONES, claimDownloadFanfare, localDay } from '@/lib/celebrations';

function Harness({ onReady }: { onReady: (f: () => void) => void }) {
    const fanfare = useDownloadFanfare();
    React.useEffect(() => onReady(fanfare), [fanfare, onReady]);
    return null;
}

async function flush(ms = 0) {
    await act(async () => {
        await new Promise((r) => setTimeout(r, ms));
    });
}

beforeEach(() => {
    window.localStorage.clear();
    toastSuccessMock.mockClear();
});

describe('the download fanfare', () => {
    it('is the evidence-all-current preset', () => {
        expect(DOWNLOAD_FANFARE.preset).toBe(MILESTONES['evidence-all-current'].preset);
        expect(DOWNLOAD_FANFARE.message).toBeUndefined();
    });

    it('is claimed once per local day', () => {
        const morning = new Date(2026, 11, 19, 8, 0);
        expect(claimDownloadFanfare(morning)).toBe(true);
        expect(claimDownloadFanfare(new Date(2026, 11, 19, 22, 0))).toBe(false);
        expect(claimDownloadFanfare(new Date(2026, 11, 20, 0, 5))).toBe(true);
        expect(localDay(morning)).toBe('2026-12-19');
    });

    it('plays the rain on the first download, nothing on the second, no toast', async () => {
        const calls: unknown[] = [];
        __setConfettiForTest((o) => {
            calls.push(o);
            return Promise.resolve(null);
        });
        let fanfare!: () => void;
        render(<Harness onReady={(f) => (fanfare = f)} />);
        await act(async () => fanfare());
        await flush(1200);
        // The rain: three soft bursts along the top.
        expect(calls.length).toBe(3);
        await act(async () => fanfare());
        await flush(1200);
        expect(calls.length).toBe(3);
        expect(toastSuccessMock).not.toHaveBeenCalled();
    });
});
