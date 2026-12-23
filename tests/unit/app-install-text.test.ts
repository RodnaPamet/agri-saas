/** The tab title and the installed app speak Bulgarian (#3855). */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readCatalogue } from '../helpers/catalogue';

type Meta = { appMeta: { title: string; description: string } };

it('the tab title has text in both languages', () => {
    const en = (readCatalogue('en') as unknown as Meta).appMeta;
    const bg = (readCatalogue('bg') as unknown as Meta).appMeta;
    expect(bg.title).toMatch(/[а-я]/);
    expect(bg.description).toMatch(/[а-я]/);
    expect(en.title).not.toMatch(/[а-я]/);
});

it('the installed app is Bulgarian, the language most farmers read', () => {
    // The manifest is one static file, so it can hold only one language.
    const manifest = JSON.parse(
        fs.readFileSync(path.resolve(__dirname, '../../public/manifest.webmanifest'), 'utf8'),
    ) as { lang: string; name: string; short_name: string; description: string };
    expect(manifest.lang).toBe('bg');
    expect(manifest.short_name).toBe('Agrent');
    expect(manifest.name).toMatch(/[а-я]/);
    expect(manifest.description).toMatch(/[а-я]/);
});
