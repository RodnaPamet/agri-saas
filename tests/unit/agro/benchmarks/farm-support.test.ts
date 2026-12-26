/**
 * The support sums on a farm's crops (owner, 2026-12-26), against hand-worked
 * figures: 102,32 €/ha on all of it, 120,72 €/ha on the farm's first 30 ha.
 */
import { farmSupport } from '@/lib/agro/benchmarks/farm-support';
import { BENCHMARKS } from '@/lib/agro/benchmarks/load';

const lines = (s: ReturnType<typeof farmSupport>, commodity: string) =>
    Object.fromEntries((s.crops.find((c) => c.commodity === commodity)?.lines ?? []).map((l) => [l.scheme, l]));

describe('farmSupport', () => {
    it('pays both area rates in full to a farm under 30 ha', () => {
        const s = farmSupport([{ commodity: 'wheat', areaHa: 20 }], 20);
        expect(s).toMatchObject({ currency: 'EUR', amount: 4460.8 });
        const wheat = lines(s, 'wheat');
        expect(wheat.opdu).toMatchObject({ amount: 2046.4, areaDca: 200, perDaEurCents: 1023, converted: false });
        expect(wheat['dp-opdu']).toMatchObject({ amount: 2414.4, areaDca: 200, perDaEurCents: 1207 });
    });

    it('gives the first 30 ha to the farm once, shared by area', () => {
        const s = farmSupport([{ commodity: 'wheat', areaHa: 60 }, { commodity: 'maize', areaHa: 40 }], 100);
        const wheat = lines(s, 'wheat');
        const maize = lines(s, 'maize');
        expect(wheat['dp-opdu']).toMatchObject({ areaDca: 180, amount: 2172.96 });
        expect(maize['dp-opdu']).toMatchObject({ areaDca: 120, amount: 1448.64 });
        // 30 ha × 120,72 €, and not twice that.
        expect(wheat['dp-opdu'].amount + maize['dp-opdu'].amount).toBeCloseTo(3621.6, 2);
        expect(wheat.opdu.amount).toBe(6139.2);
        expect(s.amount).toBeCloseTo(100 * 102.32 + 3621.6, 2);
    });

    it('leaves the redistributive payment out for a holding over 600 ha, by all of its land', () => {
        const crops = [{ commodity: 'wheat', areaHa: 100 }];
        expect(Object.keys(lines(farmSupport(crops, 600), 'wheat'))).toEqual(['opdu', 'dp-opdu']);
        // The other 501 ha are uncropped, and still count towards the size.
        expect(Object.keys(lines(farmSupport(crops, 601), 'wheat'))).toEqual(['opdu']);
    });

    it('adds the coupled rate only to the crops it names, and says it was converted', () => {
        const s = farmSupport([{ commodity: 'peas', areaHa: 10 }, { commodity: 'wheat', areaHa: 10 }], 20);
        expect(lines(s, 'peas').protein).toMatchObject({ converted: true, amount: 1302, areaDca: 100 });
        expect(lines(s, 'wheat').protein).toBeUndefined();
    });

    it('uses the lower rate past the 30th hectare where an order sets one', () => {
        const rate = { ...BENCHMARKS.supportRates.find((r) => r.scheme === 'veg-pepper')!, commodities: ['wheat'] };
        const s = farmSupport([{ commodity: 'wheat', areaHa: 40 }], 40, [rate]);
        expect(s.amount).toBe(55378.4);
    });

    it('has nothing for a crop with no land', () => {
        expect(farmSupport([{ commodity: 'wheat', areaHa: 0 }], 0)).toEqual({ currency: 'EUR', amount: 0, crops: [] });
    });
});
