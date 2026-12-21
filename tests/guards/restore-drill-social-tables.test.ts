/**
 * P11.3 (#1202) — both restore drills count the social tables, and the list
 * they count is still the schema's.
 *
 * `infra/scripts/restore-battery-social.sh` holds SOCIAL_TABLES once and both
 * drills source it. The drills run monthly, so a model renamed or dropped
 * today would surface as a red drill weeks later, far from the PR that caused
 * it. This guard moves that failure onto the PR: every name in the list must
 * be a Prisma model whose table name is the model name (no `@@map`, which the
 * battery's quoted identifiers assume).
 *
 * It also holds the wiring. Each drill must SOURCE the file and CALL the
 * assertion. A list that nothing calls is the "present but never executed"
 * shape this repo keeps finding.
 */
import * as fs from 'fs';
import * as path from 'path';

import { collectSourceFiles } from '../helpers/collect-files';

const ROOT = path.resolve(__dirname, '../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const BATTERY = 'infra/scripts/restore-battery-social.sh';
const DRILLS = ['infra/scripts/restore-test-dump.sh', 'infra/scripts/restore-test-pitr.sh'];
/** The seven the P11.3 brief names. The list may grow, never lose one of these. */
const REQUIRED = [
    'DirectMessage',
    'Conversation',
    'ChannelPost',
    'ChannelMembership',
    'ContentReport',
    'StatementOfReasons',
    'ReferralLead',
];

function socialTables(src: string): string[] {
    const block = /SOCIAL_TABLES=\(([\s\S]*?)\)/.exec(src)?.[1] ?? '';
    return block
        .split('\n')
        .map((l) => l.replace(/#.*/, '').trim())
        .filter(Boolean);
}

/** model name → whether its block carries @@map. */
function prismaModels(): Map<string, boolean> {
    const out = new Map<string, boolean>();
    // The shared collector refuses an empty result, so a schema folder that
    // moved fails here instead of reporting every social table as unknown.
    for (const f of collectSourceFiles({ roots: ['prisma/schema'], extensions: ['.prisma'] })) {
        const src = fs.readFileSync(f, 'utf8');
        for (const m of src.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
            out.set(m[1], /@@map\(/.test(m[2]));
        }
    }
    return out;
}

describe('restore drills count the social tables (P11.3)', () => {
    const tables = socialTables(read(BATTERY));
    const models = prismaModels();

    it('reports its population', () => {
        console.log(`[restore-social-tables] ${tables.length} table(s) asserted by ${DRILLS.length} drill(s); ${models.size} Prisma models`);
        expect(models.size).toBeGreaterThan(50);
    });

    it('carries every table the brief named', () => {
        expect(tables).toEqual(expect.arrayContaining(REQUIRED));
    });

    it.each(REQUIRED)('%s is a Prisma model whose table name is the model name', (t) => {
        expect(models.has(t)).toBe(true);
        expect(models.get(t)).toBe(false);
    });

    it('every listed table is a model, so a rename fails here and not in the drill', () => {
        expect(tables.filter((t) => !models.has(t))).toEqual([]);
    });

    it.each(DRILLS)('%s sources the battery and calls it', (rel) => {
        const src = read(rel).replace(/^\s*#.*$/gm, '');
        expect(src).toMatch(/^\.\s+"\$\(dirname "\$0"\)\/restore-battery-social\.sh"/m);
        expect(src).toMatch(/^assert_social_tables q\s*$/m);
    });

    it('the detector reads the list and ignores comments (positive control)', () => {
        expect(socialTables('SOCIAL_TABLES=(\n  A\n  # B\n  C\n)\n')).toEqual(['A', 'C']);
    });
});
