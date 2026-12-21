/**
 * P11.9 — DNS rebinding is refused at CONNECT time.
 *
 * `fetchPublicUrl` checks a name with `assertPublicAddress` (cached five
 * minutes) and used to let `fetch` resolve it AGAIN to connect, so a name that
 * answered public to the check and private to the connection reached the
 * private address. The fix connects through `guardedLookup`, which vets the
 * very answer the socket uses.
 *
 * The resolver is driven by mocking `node:dns`: the PRE-CHECK path
 * (`node:dns/promises`) answers public, the CONNECT path (`node:dns`) answers
 * loopback — exactly the two answers a rebinding name gives. Nothing in the
 * host policy itself is stubbed.
 */
const connectLookup = jest.fn();
jest.mock('node:dns', () => {
    const actual = jest.requireActual('node:dns');
    return { ...actual, lookup: (...a: unknown[]) => connectLookup(...a) };
});
jest.mock('node:dns/promises', () => ({
    lookup: jest.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
}));

import { fetchPublicUrl, BlockedRequestError, guardedLookup } from '@/lib/security/safe-fetch';
import { _resetDnsVerdictCache } from '@/lib/security/webhook-safety';

type Cb = (err: Error | null, addresses: Array<{ address: string; family: number }>) => void;

beforeEach(() => {
    _resetDnsVerdictCache();
    connectLookup.mockReset();
});

describe('a name that rebinds between the check and the connection', () => {
    it('is REFUSED as a policy block, not attempted', async () => {
        connectLookup.mockImplementation((_h: string, _o: unknown, cb: Cb) =>
            cb(null, [{ address: '127.0.0.1', family: 4 }]),
        );
        await expect(fetchPublicUrl('https://rebind.example/x', { timeoutMs: 2000 }))
            .rejects.toBeInstanceOf(BlockedRequestError);
        // The connection resolved through OUR lookup — without that, the
        // refusal above would have to come from somewhere else.
        expect(connectLookup).toHaveBeenCalled();
    });

    it('refuses if ANY connect-time answer is private', (done) => {
        connectLookup.mockImplementation((_h: string, _o: unknown, cb: Cb) =>
            cb(null, [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }]),
        );
        guardedLookup('mixed.example', { all: true }, (err) => {
            expect(err).toBeInstanceOf(BlockedRequestError);
            done();
        });
    });

    it('CONTROL — a public answer is passed through in the shape asked for', (done) => {
        connectLookup.mockImplementation((_h: string, _o: unknown, cb: Cb) =>
            cb(null, [{ address: '93.184.216.34', family: 4 }]),
        );
        guardedLookup('public.example', {}, (err, address, family) => {
            expect(err).toBeNull();
            expect(address).toBe('93.184.216.34');
            expect(family).toBe(4);
            guardedLookup('public.example', { all: true }, (err2, list) => {
                expect(err2).toBeNull();
                expect(list).toEqual([{ address: '93.184.216.34', family: 4 }]);
                done();
            });
        });
    });
});
