/** What a link to a block's map turns on (#3903). */
import { MAP_LAYERS, readMapAddress } from '@/lib/agro/map-address';
import { VEGETATION_INDICES } from '@/lib/agro/vegetation-indices';

const today = new Date('2026-12-27T00:00:00.000Z');
const read = (query: string) => readMapAddress(new URLSearchParams(query), today);

it('has every satellite index the map has', () => {
    expect(VEGETATION_INDICES.map((i) => i.id).filter((id) => !(MAP_LAYERS as readonly string[]).includes(id))).toEqual([]);
});

it('reads a layer, and a day only with a satellite one', () => {
    expect(read('layer=ndvi&day=2026-06-14')).toEqual({ layer: 'ndvi', day: new Date('2026-06-14T00:00:00.000Z') });
    expect(read('layer=ndvi&day=2026-12-27').day).toEqual(today);
    expect(read('layer=soil&day=2026-06-14')).toEqual({ layer: 'soil', day: null });
    expect(read('day=2026-06-14')).toEqual({ layer: null, day: null });
});

it.each(['layer=NDVI', 'layer=', 'layer=__proto__'])('«%s» is no layer', (query) => {
    expect(read(query).layer).toBeNull();
});

it.each(['2026-02-31', '2026-6-1', 'yesterday', '2026-12-28'])('«%s» is no day it can show', (day) => {
    expect(read(`layer=evi&day=${day}`).day).toBeNull();
});
