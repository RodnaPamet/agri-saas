/**
 * The watched МЗХ series and their names (#3308).
 *
 * The farmers' feed promises a Bulgarian `seriesLabel` and "never a raw slug
 * if a name exists". The names live in the catalogue, so the promise is only
 * as good as the catalogue's coverage of the series discovery can record —
 * which these hold against the REGISTRY, not against a list restated here.
 */
import { MZH_LISTINGS, MZH_SERIES, NEWS_SERIES, isMzhHost } from '@/lib/sources/mzh-listings';
import { mzhSeriesKey, mzhSeriesLabel } from '@/lib/sources/mzh-series-label';
import { readCatalogue } from '../../helpers/catalogue';

type Names = Record<string, string>;
const names = (locale: string): Names =>
    ((readCatalogue(locale) as unknown as { mzhDiscovery: { series: Names } }).mzhDiscovery.series);

describe('MZH_SERIES — derived from the registry', () => {
    it('is every PDF listing’s key plus every news series, once each, and never `news`', () => {
        // Control: the derivation reads both tables, so a series in either
        // shows up here without anyone restating it.
        for (const l of MZH_LISTINGS.filter((x) => x.kind === 'pdf')) expect(MZH_SERIES).toContain(l.key);
        for (const s of NEWS_SERIES) expect(MZH_SERIES).toContain(s.series);
        expect(new Set(MZH_SERIES).size).toBe(MZH_SERIES.length);
        // `news` is a LISTING; nothing is ever filed under it.
        expect(MZH_SERIES).not.toContain('news');
        console.log(`[mzh-series] ${MZH_SERIES.length} series: ${MZH_SERIES.join(', ')}`);
        expect(MZH_SERIES.length).toBeGreaterThanOrEqual(5);
    });
});

describe('every series has a name, in both catalogues', () => {
    it.each(MZH_SERIES.map((s) => [s]))('%s', (series) => {
        const bg = names('bg')[series];
        const en = names('en')[series];
        expect(bg).toEqual(expect.any(String));
        expect(en).toEqual(expect.any(String));
        // A Bulgarian name, not the English one pasted in.
        expect(bg).toMatch(/[А-Яа-я]/);
        expect(bg).not.toBe(en);
    });

    it('no catalogue name is left over for a series the registry no longer has', () => {
        // The other direction: a name nothing can be filed under is dead copy
        // that reads as coverage.
        expect(Object.keys(names('bg')).sort()).toEqual([...MZH_SERIES].sort());
    });
});

describe('mzhSeriesLabel', () => {
    it('is Bulgarian by default — the feed’s contract', async () => {
        await expect(mzhSeriesLabel('coupled-support')).resolves.toBe('Обвързано подпомагане');
        await expect(mzhSeriesLabel('technology-card')).resolves.toBe('Технологична карта');
    });

    it('answers in another locale when asked', async () => {
        await expect(mzhSeriesLabel('technology-card', 'en')).resolves.toBe('Technology card');
    });

    it('a series with no entry is its SLUG, never the dotted key the translator returns on a miss', async () => {
        // Injected because, with both catalogues complete, no message-file state
        // reaches this branch: the translator falls back bg → en first.
        const missing = jest.fn(async (_locale: string, key: string) => key);
        await expect(mzhSeriesLabel('brand-new', 'bg', missing)).resolves.toBe('brand-new');
        expect(missing).toHaveBeenCalledWith('bg', mzhSeriesKey('brand-new'));
        expect(mzhSeriesKey('brand-new')).toBe('mzhDiscovery.series.brand-new');
    });
});

describe('isMzhHost — one host rule for the parser and the feed', () => {
    it.each([
        ['www.mzh.government.bg', true],
        ['mzh.government.bg', true],
        ['evil.mzh.government.bg.example', false],
        ['mzh-government.bg', false],
        ['', false],
    ])('%s → %s', (host, ok) => {
        expect(isMzhHost(host)).toBe(ok);
    });
});
