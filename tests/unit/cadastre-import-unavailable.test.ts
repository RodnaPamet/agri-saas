/**
 * #3334 — which failures to resolve a settlement mean "КАИС does not have
 * it" (`notFound`) and which mean "it could not be read this time"
 * (`unavailable`). Only a complete walk or a complete folder map can say
 * the first; every refusal, timeout or half-built map says the second.
 */
import { isSettlementAbsent } from '@/app-layer/jobs/cadastre-import';
import { CadastreOpenDataError } from '@/lib/cadastre/opendata-client';

describe('isSettlementAbsent', () => {
    it('a complete walk or map without the settlement: not published', () => {
        expect(isSettlementAbsent(new CadastreOpenDataError('not there', 'not_found'))).toBe(true);
    });

    it.each(['rate_limited', 'map_pending', 'http', 'protocol', 'no_archive', 'too_large', 'walk_budget'] as const)(
        '%s is a failure to read, never "not found"',
        (code) => {
            expect(isSettlementAbsent(new CadastreOpenDataError('portal says no', code))).toBe(false);
        },
    );

    it('a timeout or any other error is a failure to read', () => {
        expect(isSettlementAbsent(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBe(false);
        expect(isSettlementAbsent('nonsense')).toBe(false);
    });
});
