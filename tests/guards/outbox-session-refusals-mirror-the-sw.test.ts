/**
 * Guard: both outbox drains agree on which 403 is about the SESSION.
 *
 * A session refusal parks the item `auth` and stops the pass; any other coded
 * 403 parks that one item `refused` and carries on. The page and
 * `public/sw.js` drain the same queue and the worker cannot import from
 * `src/`, so its list is a copy. A code on one side only means the same write
 * is held by one drain and refused by the other, depending on which ran first.
 *
 * The behaviour of both drains is executed in
 * `tests/unit/offline/outbox-session-refusals.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { isSessionRefusal, SESSION_REFUSAL_CODES } from '@/lib/offline/sync';
import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles, REPO_ROOT } from '../helpers/collect-files';

interface WorkerCopy {
    codes: Set<string>;
    isRefusal: (status: number, code: string | undefined) => boolean;
}

/** The worker's own declarations, evaluated rather than parsed. */
function workerCopy(): WorkerCopy {
    const src = readFileSync(join(REPO_ROOT, 'public/sw.js'), 'utf8');
    const factory = new Function(
        'self',
        `${src}\n;return { codes: SW_SESSION_REFUSAL_CODES, isRefusal: swIsSessionRefusal };`,
    );
    return factory({ addEventListener: () => {}, registration: {}, clients: {} }) as WorkerCopy;
}

describe('the session refusals are one list in both drains', () => {
    const worker = workerCopy();

    it('names the same codes', () => {
        console.log(`[outbox-session-refusals] ${SESSION_REFUSAL_CODES.size} code(s)`);
        expect(SESSION_REFUSAL_CODES.size).toBeGreaterThan(5);
        expect([...worker.codes].sort()).toEqual([...SESSION_REFUSAL_CODES].sort());
    });

    it('decides the same way for every kind of answer', () => {
        const codes = [undefined, 'ROLE_PERMISSION_WITHHELD', 'TREATMENT_EDIT_NOT_PERMITTED', ...SESSION_REFUSAL_CODES];
        for (const status of [400, 401, 403, 404, 422]) {
            for (const code of codes) {
                expect(`${status} ${code}: ${worker.isRefusal(status, code)}`)
                    .toBe(`${status} ${code}: ${isSessionRefusal(status, code)}`);
            }
        }
        // Not two functions that always say the same thing.
        expect(isSessionRefusal(403, undefined)).toBe(true);
        expect(isSessionRefusal(403, 'ROLE_PERMISSION_WITHHELD')).toBe(false);
    });

    it('names only codes the server really sends', () => {
        const server = collectSourceFiles({ roots: ['src'], extensions: ['.ts'], skipDirs: [] })
            .filter((f) => !f.includes('lib/offline/') && !f.includes('openapi') && !f.includes('generated'))
            .map((f) => blankNonCode(readFileSync(f, 'utf8'), { strings: false }))
            .join('\n');
        const unknown = [...SESSION_REFUSAL_CODES].filter((c) => !server.includes(`'${c}'`));
        expect(unknown).toEqual([]);
    });
});
