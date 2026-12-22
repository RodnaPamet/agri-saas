/**
 * An API route that reads the session token itself asks whether it is usable.
 *
 * `token.error` marks a session that must not be used. The Edge refuses it, but
 * `/api/auth/**` is public to the Edge, and `getToken()` hands the token back
 * whatever the flag says. A route that then mints something from it turned a
 * refused session into a working credential.
 */
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';

const ROOT = resolve(__dirname, '../..');

const readsToken = (src: string) => /\bgetToken\(/.test(src);
const asksIfUsable = (src: string) => /\bisUsableSessionToken\(token\)/.test(src);

const apiRoutes = () =>
    collectSourceFiles({ roots: ['src/app/api'], floor: 100 })
        .filter((f) => f.endsWith('route.ts'))
        .map((f) => relative(ROOT, f));

describe('routes that read the session token', () => {
    const population = apiRoutes()
        .map((file) => ({ file, src: blankNonCode(readFileSync(resolve(ROOT, file), 'utf8')) }))
        .filter(({ src }) => readsToken(src));

    it('selects the two that mint a native credential', () => {
        console.log(`[token-readers] ${population.length} route(s) call getToken`);
        expect(population.map((p) => p.file)).toEqual(
            expect.arrayContaining([
                'src/app/api/auth/token/route.ts',
                'src/app/api/auth/native/complete/route.ts',
            ]),
        );
    });

    it('all ask whether the token is usable', () => {
        expect(population.filter(({ src }) => !asksIfUsable(src)).map((p) => p.file)).toEqual([]);
    });

    it('the detector tells the two apart', () => {
        const bad = 'const token = await getToken({ req }); if (!token) return no();';
        expect(readsToken(bad) && !asksIfUsable(bad)).toBe(true);
        expect(asksIfUsable('if (!isUsableSessionToken(token)) return no();')).toBe(true);
    });
});
