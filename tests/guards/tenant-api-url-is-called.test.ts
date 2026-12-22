/**
 * `useTenantApiUrl()` returns a BUILDER FUNCTION — `(path) => "/api/t/{slug}" + path`
 * — and must be CALLED, never interpolated.
 *
 * `` `${apiUrl}/admin/moderation/notices` `` stringifies the function's SOURCE,
 * so the request goes to a URL like "(path)=>`/api/t/x${path}`/admin/…" and
 * never reaches its route. That shipped in all five action calls of the
 * moderation console (decide, restore, suspend, lift, queue a statement): the
 * queue loaded, every button failed. Two rendered tests stayed green because
 * they mocked the hook as returning a STRING, unlike every other suite here.
 *
 * Population derived from the filesystem: every `src/**.tsx|ts` binding a name
 * from `useTenantApiUrl()`. A floor keeps an extraction that stopped matching
 * from passing over nothing.
 */
import * as fs from 'fs';
import * as path from 'path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';

const ROOT = path.resolve(__dirname, '../../src');

const BIND = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*useTenantApiUrl\(\s*\)/g;

/** Every `${name}` or `${ name }` that is NOT a call `${name(`. */
function interpolations(src: string, name: string): number {
    // Every regex metacharacter escaped, backslash included — the name comes
    // from an identifier match today, but the escape must not depend on that.
    const escaped = name.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
    const re = new RegExp(`\\$\\{\\s*${escaped}\\s*\\}`, 'g');
    return (src.match(re) ?? []).length;
}

const bindings: Array<{ file: string; name: string; src: string }> = [];
for (const file of collectSourceFiles({ roots: ['src'], extensions: ['.ts', '.tsx'], floor: 500 })) {
    // Comments blanked, string/template TEXT kept: a docblock quoting the
    // bad form must not count, and the template literal IS the subject.
    const src = blankNonCode(fs.readFileSync(file, 'utf8'));
    for (const m of src.matchAll(BIND)) bindings.push({ file, name: m[1], src });
}

describe('useTenantApiUrl() is called, never interpolated', () => {
    it('finds the population it is about', () => {
        console.log(`[tenant-api-url] ${bindings.length} binding(s) of useTenantApiUrl()`);
        expect(bindings.length).toBeGreaterThan(20);
    });

    it('no binding is interpolated as a string', () => {
        const offenders = bindings
            .filter((b) => interpolations(b.src, b.name) > 0)
            .map((b) => `${path.relative(ROOT, b.file)} (\`\${${b.name}}\`)`);
        expect(offenders).toEqual([]);
    });

    it('the detector sees the defect it exists for — control', () => {
        expect(interpolations('apiPost(`${apiUrl}/admin/x`, {})', 'apiUrl')).toBe(1);
        expect(interpolations('apiPost(`${ apiUrl }/x`)', 'apiUrl')).toBe(1);
        expect(interpolations("apiPost(apiUrl('/admin/x'))", 'apiUrl')).toBe(0);
        expect(interpolations('`${apiUrl(`/x/${id}`)}`', 'apiUrl')).toBe(0);
    });
});
