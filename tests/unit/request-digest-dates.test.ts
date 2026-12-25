/** Two bodies that differ only in a date are two different requests (#3896). */
import { requestDigest } from '@/lib/http/request-digest';

describe('requestDigest and dates', () => {
    it('tells two dates apart', () => {
        expect(requestDigest('k', { from: new Date('2026-01-01') }))
            .not.toBe(requestDigest('k', { from: new Date('2026-01-02') }));
    });

    it('reads a Date and its ISO text as the same request', () => {
        expect(requestDigest('k', { from: new Date('2026-01-01') }))
            .toBe(requestDigest('k', { from: '2026-01-01T00:00:00.000Z' }));
    });
});
