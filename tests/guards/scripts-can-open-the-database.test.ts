/**
 * A script that makes its client without the driver adapter type-checks and stops
 * before it reaches the database (Prisma 7). Nine did, the ones for encryption
 * keys and a new owner among them, and nobody knew until one was needed (#3924).
 */
import { readFileSync } from 'fs';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectTrackedFiles } from '../helpers/collect-files';

const BARE = /new\s+\w*PrismaClient\s*\(\s*\)/;

it('no script makes a Prisma client without its adapter', () => {
    const files = collectTrackedFiles({ roots: ['scripts', 'prisma'], extensions: ['.ts', '.mts', '.js', '.mjs'], floor: 100 });
    expect(files.filter((file) => BARE.test(blankNonCode(readFileSync(file, 'utf8'))))).toEqual([]);
});

it('CONTROL: the scan sees a bare one and lets a whole one be', () => {
    expect(BARE.test('const prisma = new PrismaClient();')).toBe(true);
    expect(BARE.test('const p = new StagingPrismaClient( );')).toBe(true);
    expect(BARE.test('new PrismaClient({ adapter })')).toBe(false);
});
