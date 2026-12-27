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
        const s = farmSupport([{ commodity: 'wheat', parcelsHa: [20] }], 20);
        expect(s).toMatchObject({ currency: 'EUR', amount: 4460.8 });
        const wheat = lines(s, 'wheat');
        expect(wheat.opdu).toMatchObject({ amount: 2046.4, areaDca: 200, perDaEurCents: 1023, converted: false });
        expect(wheat['dp-opdu']).toMatchObject({ amount: 2414.4, areaDca: 200, perDaEurCents: 1207 });
    });

    it('gives the first 30 ha to the farm once, shared by area', () => {
        const s = farmSupport([{ commodity: 'wheat', parcelsHa: [60] }, { commodity: 'maize', parcelsHa: [40] }], 100);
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
        const crops = [{ commodity: 'wheat', parcelsHa: [100] }];
        expect(Object.keys(lines(farmSupport(crops, 600), 'wheat'))).toEqual(['opdu', 'dp-opdu']);
        // The other 501 ha are uncropped, and still count towards the size.
        expect(Object.keys(lines(farmSupport(crops, 601), 'wheat'))).toEqual(['opdu']);
    });

    it('adds the coupled rate only to the crops it names', () => {
        const s = farmSupport([{ commodity: 'peas', parcelsHa: [10] }, { commodity: 'wheat', parcelsHa: [10] }], 20);
        expect(lines(s, 'peas').protein).toMatchObject({ converted: false, campaign: 2025, amount: 1319, areaDca: 100 });
        expect(lines(s, 'wheat').protein).toBeUndefined();
    });

    it('uses the lower rate past the 30th hectare where an order sets one', () => {
        const rate = { ...BENCHMARKS.supportRates.find((r) => r.scheme === 'veg-pepper')!, commodities: ['wheat'] };
        const s = farmSupport([{ commodity: 'wheat', parcelsHa: [40] }], 40, [rate]);
        expect(s.amount).toBe(55378.4);
    });

    it('has nothing for a crop with no land', () => {
        expect(farmSupport([{ commodity: 'wheat', parcelsHa: [0] }], 0)).toEqual({ currency: 'EUR', amount: 0, crops: [] });
    });

    // The order of May 2026: 131,90 € per hectare for Campaign 2025.
    it('pays 13 190 euro for 100 ha of soybeans', () => {
        const s = farmSupport([{ commodity: 'soybean', parcelsHa: [60, 40] }], 100);
        expect(lines(s, 'soybean').protein).toMatchObject({ amount: 13190, perDaEurCents: 1319, shared: false });
    });

    it('leaves out parcels under 0,1 ha, and says how much', () => {
        const s = farmSupport([{ commodity: 'peas', parcelsHa: [1, 0.09, 0.1] }], 1.19);
        for (const scheme of ['opdu', 'dp-opdu', 'protein']) {
            expect(lines(s, 'peas')[scheme]).toMatchObject({ areaDca: 11, smallParcelsDca: 0.9, shared: false });
        }
        expect(lines(s, 'peas').protein.amount).toBe(145.09);
    });

    it('needs 0,5 ha of protein crops, all of them together', () => {
        const wheat = { commodity: 'wheat', parcelsHa: [10] };
        const alone = farmSupport([wheat, { commodity: 'peas', parcelsHa: [0.3] }], 10.3);
        expect(Object.keys(lines(alone, 'peas'))).toEqual(['opdu', 'dp-opdu']);
        const both = farmSupport(
            [wheat, { commodity: 'peas', parcelsHa: [0.3] }, { commodity: 'soybean', parcelsHa: [0.2] }],
            10.5,
        );
        expect(lines(both, 'peas').protein).toMatchObject({ amount: 39.57, areaDca: 3 });
        expect(lines(both, 'soybean').protein).toMatchObject({ amount: 26.38, areaDca: 2 });
    });

    it('has nothing for a farm under 0,5 ha', () => {
        expect(farmSupport([{ commodity: 'wheat', parcelsHa: [0.4] }], 0.4).crops).toEqual([]);
        // The rest of the farm lies fallow, and counts towards its size.
        expect(Object.keys(lines(farmSupport([{ commodity: 'wheat', parcelsHa: [0.4] }], 5), 'wheat'))).toEqual(['opdu', 'dp-opdu']);
    });

    it('marks a share of the first 30 ha, and not a small parcel, as shared', () => {
        const s = farmSupport([{ commodity: 'wheat', parcelsHa: [60] }, { commodity: 'maize', parcelsHa: [40] }], 100);
        expect(lines(s, 'wheat')['dp-opdu']).toMatchObject({ shared: true, smallParcelsDca: 0 });
        expect(lines(s, 'wheat').opdu.shared).toBe(false);
    });
});
