/**
 * P9.10 — the channels k6 scenario refuses a PRODUCTION target (#2944, #1200).
 *
 * `tests/load/channel-feed.js` is a k6 script, so jest cannot import it: it
 * pulls `k6/http`, which exists only inside the k6 runtime. This file lifts
 * the two pieces that decide the refusal — the host extraction and the
 * production pattern — out of the source and EXECUTES them over real URLs.
 * A regex asserted to be present would pass a pattern that matches nothing;
 * running it over `app.agrent.bg` cannot.
 *
 * Both directions matter. A check that refused everything would make the
 * scenario unrunnable on the throwaway VM it exists for, and would read as
 * "safe" in a test that only asked about production — so the allowed cases
 * (localhost, a private address, a look-alike domain) are the control.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const SRC = fs.readFileSync(path.resolve(__dirname, '../../tests/load/channel-feed.js'), 'utf8');

function extract(): { isProduction: (url: string) => boolean } {
    const reSrc = /const PRODUCTION_HOST = (\/.+\/i);/.exec(SRC)?.[1];
    const hostBody = /function hostOf\(baseUrl\) \{([\s\S]*?)\n\}/.exec(SRC)?.[1];
    expect(reSrc).toBeDefined();
    expect(hostBody).toBeDefined();
    // Evaluated in an empty context: the k6 script's OWN literal and body, so
    // the test grades what ships rather than a copy of it.
    const pattern = vm.runInNewContext(`(${reSrc})`) as RegExp;
    const hostOf = vm.runInNewContext(`(function (baseUrl) {${hostBody}})`) as (u: string) => string;
    return { isProduction: (url) => pattern.test(hostOf(url)) };
}

describe('channel-feed.js refuses a production BASE_URL', () => {
    const { isProduction } = extract();

    it.each([
        'https://app.agrent.bg',
        'https://APP.AGRENT.BG:443/api',
        'https://agrent.bg',
        'https://35-187-80-26.sslip.io',
        'http://35.187.80.26:3000',
    ])('%s is REFUSED', (url) => {
        expect(isProduction(url)).toBe(true);
    });

    it.each([
        'http://localhost:3006',
        'http://10.0.0.5:3006',
        'https://notagrent.bg',
        'https://agrent.bg.example.test',
    ])('%s is allowed — the control', (url) => {
        expect(isProduction(url)).toBe(false);
    });

    it('the refusal runs in setup(), BEFORE the login', () => {
        const setup = /export function setup\(\) \{([\s\S]*?)\n\}/.exec(SRC)?.[1] ?? '';
        const refusal = setup.indexOf('isProductionTarget(cfg.baseUrl)');
        const login = setup.indexOf('login(cfg)');
        expect(refusal).toBeGreaterThan(-1);
        expect(login).toBeGreaterThan(refusal);
    });
});
