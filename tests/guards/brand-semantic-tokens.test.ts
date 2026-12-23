/**
 * Structural guard — the semantic `brand` color tokens must exist.
 *
 * ~30 components reference named utilities `bg-brand-emphasis`,
 * `border-brand-emphasis`, `bg-brand-subtle`, `text-brand-default`,
 * etc. (radio dot, checkbox fill, switch, progress bars, date-picker
 * selected day, filter selected state, charts). Those only paint if
 * `theme.colors.brand` defines `default` / `emphasis` / `muted` /
 * `subtle` keys mapped to the `--brand-*` CSS vars. For a long time
 * those keys were ABSENT (brand was a numeric 50–950 scale only), so
 * every named usage resolved to nothing and rendered colorless — most
 * visibly, a selected radio "filled" with a transparent dot.
 *
 * This guard fails if any of the four semantic keys is removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const CONFIG = fs.readFileSync(
    path.resolve(__dirname, '../../tailwind.config.js'),
    'utf8',
);

// Isolate the `brand: { ... }` color block so we don't match a
// stray `emphasis:` from another token (content/border also have one).
const brandBlock = CONFIG.match(/brand:\s*\{[\s\S]*?\}/)?.[0] ?? '';

describe('brand semantic color tokens', () => {
    it('the brand color block was found', () => {
        expect(brandBlock).toContain('brand:');
    });

    it.each([
        ['default', '--brand-default'],
        ['emphasis', '--brand-emphasis'],
        ['muted', '--brand-muted'],
        ['subtle', '--brand-subtle'],
    ])('brand.%s maps to var(%s)', (key, cssVar) => {
        const re = new RegExp(`${key}:\\s*'var\\(${cssVar}\\)'`);
        expect(brandBlock).toMatch(re);
    });
});

/**
 * A class that names a scale with no shade paints nothing (#3864).
 *
 * `text-brand` has no `DEFAULT` key behind it, so Tailwind emits no rule: five
 * links on the rent and cadastre cards were plain body text. A link colour is
 * `text-content-link`; a brand colour names its shade.
 */
const BARE_BRAND = /(?<![\w-])(?:text|bg|border|ring|fill|stroke|from|to|via)-brand(?![\w-])/;

function sources(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return sources(full);
        return /\.(tsx?|css)$/.test(entry.name) ? [full] : [];
    });
}

describe('no class names the brand scale without a shade', () => {
    it('the detector tells a bare class from a shaded one', () => {
        for (const bad of ['text-brand', 'hover:text-brand underline', 'border-brand/40']) {
            expect(bad).toMatch(BARE_BRAND);
        }
        for (const good of ['text-brand-default', 'bg-brand-subtle', 'var(--icon-brand)', 'no-text-brand']) {
            expect(good).not.toMatch(BARE_BRAND);
        }
    });

    it('the brand scale has no DEFAULT, so a bare class emits nothing', () => {
        expect(brandBlock).not.toMatch(/DEFAULT\s*:/);
    });

    it('nothing under src uses one', () => {
        const files = sources(path.resolve(__dirname, '../../src'));
        expect(files.length).toBeGreaterThan(1000);
        const offenders = files.filter((f) => BARE_BRAND.test(fs.readFileSync(f, 'utf8')));
        expect(offenders).toEqual([]);
    });
});
