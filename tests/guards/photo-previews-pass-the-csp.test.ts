/**
 * A photo preview is a `data:` picture, never a `blob:` one.
 *
 * The content security policy allows pictures from the app itself, `data:` and
 * `https:`. A preview made with `URL.createObjectURL` is a `blob:` address, so
 * the browser refuses it: the person sees a broken picture, while jsdom, which
 * applies no policy, passes. The journal's just-taken photo and the shared
 * photo were both broken that way. `createObjectURL` stays right for a file to
 * DOWNLOAD, so the rule is about a file that makes one and also draws a picture.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

import { buildCspHeader } from '@/lib/security/csp';

const ROOT = path.resolve(__dirname, '../..');

function drawsABlob(source: string): boolean {
    return /URL\.createObjectURL\(/.test(source) && /<(?:img|Image|picture)\b/.test(source);
}

const makers = execFileSync('git', ['grep', '-l', 'URL.createObjectURL(', '--', 'src/*.ts', 'src/*.tsx'], {
    cwd: ROOT, encoding: 'utf8',
}).split('\n').filter(Boolean);

it('the policy still refuses blob: pictures, which is what makes the rule true', () => {
    const imgSrc = /img-src[^;]*/.exec(buildCspHeader('nonce', false))?.[0] ?? '';
    expect(imgSrc).toContain('data:');
    expect(imgSrc).not.toContain('blob:');
});

it('tells a drawn blob from a download', () => {
    expect(drawsABlob('const u = URL.createObjectURL(f); return <img src={u} />;')).toBe(true);
    expect(drawsABlob('a.href = URL.createObjectURL(f); a.click();')).toBe(false);
});

it('no file that makes a blob: address draws a picture', () => {
    expect(makers.length).toBeGreaterThan(0);
    const offenders = makers.filter((f) => drawsABlob(fs.readFileSync(path.join(ROOT, f), 'utf8')));
    expect(offenders).toEqual([]);
});
