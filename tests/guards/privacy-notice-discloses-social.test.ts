/**
 * The privacy notice describes the social features, moderation and backups
 * (owner ruling 2026-12-21: before national registration opens).
 *
 * Like `privacy-notice-matches-erasure`, this cannot judge prose. It holds the
 * load-bearing facts — the ones whose absence would let a reader believe
 * something false — in BOTH locales, and that the page renders the keys.
 */
import * as fs from 'fs';
import * as path from 'path';
import { readCatalogue } from '../helpers/catalogue';
import { BACKUP_DUMP_RETENTION_DAYS } from '@/lib/privacy/backup-retention';
import { PERSONAL_DATA_REGISTRY } from '@/lib/privacy/personal-data-registry';

const ROOT = path.resolve(__dirname, '../..');
const en = (readCatalogue('en') as unknown as Record<string, Record<string, string>>).privacy;
const bg = (readCatalogue('bg') as unknown as Record<string, Record<string, string>>).privacy;
const page = fs.readFileSync(path.join(ROOT, 'src/app/privacy/page.tsx'), 'utf8');

const KEYS = [
    'socialTitle', 'socialDm', 'socialDmOperator', 'socialChannels', 'socialProfile', 'socialReferrals',
    'moderationTitle', 'moderationNotices', 'moderationDecisions',
    'backupsTitle', 'backupsBody', 'backupsErasure',
    'deletePosts',
] as const;

describe('the sections exist and are rendered', () => {
    it.each(KEYS)('%s exists in both locales, and the Bulgarian is Bulgarian', (key) => {
        expect(typeof en[key]).toBe('string');
        expect(typeof bg[key]).toBe('string');
        expect(bg[key]).toMatch(/[Ѐ-ӿ]/);
        expect(bg[key]).not.toBe(en[key]);
    });

    it('the page renders every body key and the three section keys', () => {
        for (const section of ['social', 'moderation', 'backups']) {
            expect(page).toMatch(new RegExp(`key:\\s*'${section}'`));
        }
        for (const key of KEYS.filter((k) => !k.endsWith('Title'))) {
            expect(page).toContain(`'${key}'`);
        }
    });
});

describe('the load-bearing facts', () => {
    it('OD6: direct messages are not end-to-end encrypted, and the operator can read them', () => {
        expect(en.socialDmOperator).toMatch(/not end to end/i);
        expect(en.socialDmOperator).toMatch(/able to read/i);
        expect(bg.socialDmOperator).toMatch(/не от край до край/i);
        expect(bg.socialDmOperator).toMatch(/може да ги прочете/i);
    });

    it('a channel post is visible beyond the channel members', () => {
        expect(en.socialChannels).toMatch(/every signed-in user/i);
        expect(bg.socialChannels).toMatch(/всеки влязъл потребител/i);
    });

    it('channel posts survive erasure readable, which the registry says', () => {
        const post = PERSONAL_DATA_REGISTRY.find((e) => e.model === 'ChannelPost');
        expect(post?.action).toBe('PSEUDONYMISE_COLUMN');
        expect(en.deletePosts).toMatch(/remains readable/i);
        expect(bg.deletePosts).toMatch(/остава четим/i);
    });

    it('a public farm page needs consent, and indexing is a separate opt-in', () => {
        expect(en.socialProfile).toMatch(/consent/i);
        expect(en.socialProfile).toMatch(/logo/i);
        expect(en.socialProfile).toMatch(/indexing/i);
        expect(bg.socialProfile).toMatch(/съгласие/i);
        expect(bg.socialProfile).toMatch(/лого/i);
        expect(bg.socialProfile).toMatch(/индексиране/i);
    });

    it('moderation names the statement of reasons', () => {
        expect(en.moderationDecisions).toMatch(/statement of reasons/i);
        expect(bg.moderationDecisions).toMatch(/изложение на мотивите/i);
    });

    it('backups: the dump retention is a parameter, and erasure reaching the copies is disclosed', () => {
        expect(en.backupsBody).toContain('{backupDays}');
        expect(bg.backupsBody).toContain('{backupDays}');
        expect(page).toContain('backupDays: BACKUP_DUMP_RETENTION_DAYS');
        expect(en.backupsErasure).toMatch(/remain in these copies/i);
        expect(bg.backupsErasure).toMatch(/останат в тези копия/i);
    });

    it('the constant agrees with the backup script’s statement of the bucket lifecycle', () => {
        const script = fs.readFileSync(path.join(ROOT, 'deploy/backup/agrent-db-backup'), 'utf8');
        expect(script).toContain(`${BACKUP_DUMP_RETENTION_DAYS}-day lifecycle`);
    });
});
