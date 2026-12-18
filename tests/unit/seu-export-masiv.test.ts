/**
 * The масив a parcel's СЕУ record carries (#3540), from its cadastral id or
 * its name — the forms the owner's parcels use: «20688.80», «15655-19».
 */
import { masivOf } from '@/app-layer/usecases/seu-export';

describe('masivOf', () => {
    it('reads it from a name or a cadastral id', () => {
        expect(masivOf(null, '20688.80')).toBe('80');
        expect(masivOf(null, '15655-19')).toBe('19');
        expect(masivOf('20688.13.7', 'North block')).toBe('13');
    });

    it('prefers the cadastral id, and leaves a name that names nothing empty', () => {
        expect(masivOf('20688.13.7', '15655-19')).toBe('13');
        expect(masivOf(null, 'North block')).toBeNull();
        expect(masivOf(null, '2068.80')).toBeNull();
    });
});
