/**
 * Every API route that sends a person's data to the external AI provider
 * asks for their consent first (owner ruling 2026-12-21; App Store 5.1.2(i)).
 *
 * The gate is `assertAiConsent(ctx.userId)` from `@/lib/legal/ai-consent`,
 * which refuses `403 AI_CONSENT_REQUIRED`. A route that forgets it sends the
 * person's words or photo to Anthropic without the answer they were promised
 * a question about — and nothing else would notice, because the feature works.
 *
 * ## The population is DERIVED, not listed
 *
 * A route is in it when its (non-type) imports reach a module that imports a
 * provider SDK — `@anthropic-ai/sdk` or `openai` — through `src/app-layer`
 * or `src/lib`. The seed is the SDK and NOT `completeWithRouting`: measured
 * 2026-12-21, three of the five person-facing AI routes (invoice scan, photo
 * hint, field briefing) call the SDK directly and never reach the routing
 * layer, so a routing-seeded derivation found two routes out of five.
 *
 * A new AI route is therefore covered the day it exists. An exemption needs a
 * written reason, and the reason must be that the route sends NO person's
 * data — a platform operator's upload, or public text.
 */
import fs from 'fs';
import path from 'path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';

const ROOT = path.resolve(__dirname, '../..');
const SRC = path.join(ROOT, 'src');

const EXEMPT: Record<string, string> = {
    'src/app/api/t/[tenantSlug]/admin/promotions/leaflet-scan/route.ts':
        'Platform-operator console (assertPlatformSupport): a supplier leaflet is read, not a person\'s data.',
    'src/app/api/t/[tenantSlug]/mzh/documents/[id]/key-points/route.ts':
        'Summarises a public МЗХ document, written once onto the row and shared by every reader; nothing of the person is sent. Stays ungated: owner ruling 2026-12-21.',
};

/**
 * A model call costs far more than the 60/min mutation default allows for, so
 * every AI route that takes a POST names its own budget. The options object is
 * read from the end of the file, where `withApiErrorHandling` takes it.
 */
const PRESET_EXEMPT: Record<string, string> = {};
const NAMES_A_PRESET = /rateLimit:\s*\{\s*config:\s*[A-Z][A-Z0-9_]+_LIMIT\b/;
const TAKES_POST = /export\s+(?:const|async function|function)\s+POST\b/;

const rel = (p: string) => path.relative(ROOT, p).split(path.sep).join('/');

function resolveSpec(from: string, spec: string): string | null {
    let base: string;
    if (spec.startsWith('@/')) base = path.join(SRC, spec.slice(2));
    else if (spec.startsWith('.')) base = path.join(path.dirname(from), spec);
    else return null;
    for (const c of [base + '.ts', base + '.tsx', path.join(base, 'index.ts'), base]) {
        if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    }
    return null;
}

const files = collectSourceFiles({
    roots: ['src'],
    exclude: (r) => /\.test\.tsx?$/.test(r),
    // ~2,400 source files on 2026-12-21; far below this is a broken walk.
    floor: 1000,
});
// Comments blanked, strings KEPT: an import specifier is a string literal, and
// a docblock naming `from '@anthropic-ai/sdk'` must not make a module a seed.
const source = new Map(files.map((f) => [f, blankNonCode(fs.readFileSync(f, 'utf8'))]));

const IMPORT_RE = /^(?:import|export)\s+(?!type\b)[^;]*?from\s+'([^']+)'/gms;
const importsOf = new Map<string, string[]>();
for (const f of files) {
    const out: string[] = [];
    for (const m of source.get(f)!.matchAll(IMPORT_RE)) {
        const r = resolveSpec(f, m[1]);
        if (r) out.push(r);
    }
    importsOf.set(f, out);
}

export function isSdkSeed(text: string): boolean {
    return /from\s+'(@anthropic-ai\/sdk|openai)'/.test(text);
}

const SEEDS = new Set(files.filter((f) => isSdkSeed(source.get(f)!)));

function pathToSeed(start: string): string[] | null {
    const prev = new Map<string, string | null>([[start, null]]);
    const queue = [start];
    while (queue.length) {
        const f = queue.shift()!;
        if (SEEDS.has(f)) {
            const chain: string[] = [];
            for (let c: string | null = f; c; c = prev.get(c) ?? null) chain.unshift(rel(c));
            return chain;
        }
        for (const i of importsOf.get(f) ?? []) {
            const r = rel(i);
            if (!r.startsWith('src/app-layer/') && !r.startsWith('src/lib/')) continue;
            if (!prev.has(i)) {
                prev.set(i, f);
                queue.push(i);
            }
        }
    }
    return null;
}

const routes = files.filter((f) => rel(f).startsWith('src/app/api/') && /\/route\.ts$/.test(f));
const aiRoutes = new Map<string, string[]>();
for (const r of routes) {
    const chain = pathToSeed(r);
    if (chain) aiRoutes.set(rel(r), chain);
}

// `assertAiExtraDataConsent` calls `assertAiConsent` first, so it is the
// stricter gate (the field briefing needs both switches, owner ruling
// 2026-12-22) and counts as calling it.
const CONSENT_CALL = /\bassertAi(?:ExtraData)?Consent\(\s*ctx\.userId\s*\)/;

describe('AI routes require the person\'s consent', () => {
    it('reports its denominator', () => {
        console.log(`[ai-consent-routes] seeds=${SEEDS.size} routes=${aiRoutes.size} exempt=${Object.keys(EXEMPT).length}`);
        // Positive control: the six person-facing AI routes must be found, or the derivation has stopped selecting.
        for (const r of [
            'src/app/api/t/[tenantSlug]/assistant/stream/route.ts',
            'src/app/api/t/[tenantSlug]/knowledge/ask/route.ts',
            'src/app/api/t/[tenantSlug]/grain/costs/invoice-scan/route.ts',
            'src/app/api/t/[tenantSlug]/reports/field-briefing/route.ts',
            'src/app/api/t/[tenantSlug]/photo-hint/route.ts',
            'src/app/api/t/[tenantSlug]/locations/[id]/warning-explanation/route.ts',
        ]) {
            expect(aiRoutes.has(r)).toBe(true);
        }
    });

    it('the seed detector selects an SDK import and nothing else', () => {
        expect(isSdkSeed("import Anthropic from '@anthropic-ai/sdk';")).toBe(true);
        expect(isSdkSeed("import OpenAI from 'openai';")).toBe(true);
        expect(isSdkSeed("import { z } from 'zod';")).toBe(false);
    });

    it('the gate detector accepts either gate and nothing looser', () => {
        expect(CONSENT_CALL.test('await assertAiConsent(ctx.userId);')).toBe(true);
        expect(CONSENT_CALL.test('await assertAiExtraDataConsent(ctx.userId);')).toBe(true);
        expect(CONSENT_CALL.test('await assertAiBudget(ctx);')).toBe(false);
        expect(CONSENT_CALL.test('await assertAiConsent(otherId);')).toBe(false);
    });

    it.each([...aiRoutes.keys()].filter((r) => !(r in EXEMPT)))(
        '%s calls assertAiConsent(ctx.userId)',
        (route) => {
            // Strings blanked too: the subject is a CALL, so a comment or a
            // string literal naming the gate must not count as calling it.
            const text = blankNonCode(fs.readFileSync(path.join(ROOT, route), 'utf8'), { strings: true });
            expect({ route, chain: aiRoutes.get(route), gated: CONSENT_CALL.test(text) }).toEqual({
                route,
                chain: aiRoutes.get(route),
                gated: true,
            });
        },
    );

    it('every AI route taking a POST names its own rate limit', () => {
        const posts = [...aiRoutes.keys()].filter((r) => TAKES_POST.test(source.get(path.join(ROOT, r))!));
        console.log(`[ai-route-presets] posts=${posts.length} exempt=${Object.keys(PRESET_EXEMPT).length}`);
        expect(posts.length).toBeGreaterThanOrEqual(5);
        const bare = posts.filter((r) => !NAMES_A_PRESET.test(source.get(path.join(ROOT, r))!));
        // Equality, so an exemption that gained a preset has to be deleted too.
        expect(bare).toEqual(Object.keys(PRESET_EXEMPT));
        expect(NAMES_A_PRESET.test('withApiErrorHandling(h, { rateLimit: { scope: "x" } })')).toBe(false);
    });

    it('every exemption still names an AI route, with a reason', () => {
        for (const [route, reason] of [...Object.entries(EXEMPT), ...Object.entries(PRESET_EXEMPT)]) {
            expect(aiRoutes.has(route)).toBe(true);
            expect(reason.length).toBeGreaterThan(20);
        }
    });
});
