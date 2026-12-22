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
import {
    BACKUP_DUMP_RETENTION_DAYS,
    BACKUP_DUMP_SOFT_DELETE_DAYS,
    BACKUP_LONGEST_COPY_DAYS,
    BACKUP_PITR_WINDOW_MAX_DAYS,
    BACKUP_WAL_SOFT_DELETE_DAYS,
} from '@/lib/privacy/backup-retention';
import { PERSONAL_DATA_REGISTRY } from '@/lib/privacy/personal-data-registry';
import { blankNonCode } from '../helpers/blank-non-code';

const ROOT = path.resolve(__dirname, '../..');
const en = (readCatalogue('en') as unknown as Record<string, Record<string, string>>).privacy;
const bg = (readCatalogue('bg') as unknown as Record<string, Record<string, string>>).privacy;
// Comments blanked (#1774): a docblock naming a key or a storage call must not
// count as the code doing it. Strings are kept, because the keys are strings.
const page = blankNonCode(fs.readFileSync(path.join(ROOT, 'src/app/privacy/page.tsx'), 'utf8'));

const KEYS = [
    'socialTitle', 'socialDm', 'socialDmOperator', 'socialChannels', 'socialProfile', 'socialReferrals',
    'moderationTitle', 'moderationNotices', 'moderationDecisions', 'moderationRetention',
    'backupsTitle', 'backupsBody', 'backupsErasure',
    'deletePosts', 'deleteSoleOwner', 'deleteActivityLog',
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
        // At erasure their API keys and document copying stop, and a sole
        // owner's public farm page comes down.
        expect(en.deleteSoleOwner).toMatch(/API keys[\s\S]*Google Drive or SharePoint[\s\S]*only owner[\s\S]*public page/);
        expect(bg.deleteSoleOwner).toMatch(/API ключовете[\s\S]*Google Drive или SharePoint[\s\S]*единственият собственик[\s\S]*публичната му страница/);
        // The activity log keeps invitation addresses.
        expect(en.deleteActivityLog).toMatch(/invitation/);
        expect(bg.deleteActivityLog).toMatch(/покана/);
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

    it('a direct message shows the PUBLISHED name and the farm, never the account name (owner ruling 2026-12-22)', () => {
        expect(en.socialDm).toMatch(/published/i);
        expect(en.socialDm).toMatch(/only your farm/i);
        expect(en.socialDm).toMatch(/never see the name on your account/i);
        expect(bg.socialDm).toMatch(/публикували/i);
        expect(bg.socialDm).toMatch(/само стопанството/i);
        expect(bg.socialDm).toMatch(/никога не вижда името във Вашия акаунт/i);
    });

    it('a report copies TEXT only: photos and voice notes are not captured, and the notice says so', () => {
        // The capture names an attachment by type and size and never reads or
        // stores the file. If it ever does, this fails and the two sentences
        // below must change with it.
        const capture = blankNonCode(fs.readFileSync(path.join(ROOT, 'src/app-layer/usecases/trust-safety.ts'), 'utf8'));
        expect(capture).not.toMatch(/attachmentKey|getObject|readFile|storage\./);
        expect(capture).toMatch(/attachmentMime: true/);
        expect(en.moderationNotices).toMatch(/only text is copied/i);
        expect(en.socialDmOperator).toMatch(/voice note in it is not copied/i);
        expect(bg.moderationNotices).toMatch(/копира се само текст/i);
        expect(bg.socialDmOperator).toMatch(/гласово съобщение в него не се копира/i);
    });

    it('trust & safety records: the period is the job\'s constant, and the notice names what is held past it', () => {
        // OD34: six years, enforced by `dsa-record-retention`. The number is a
        // parameter so the notice cannot disagree with the job.
        for (const cat of [en, bg]) {
            expect(cat.moderationRetention).toContain('{dsaYears}');
            expect(cat.moderationRetention).not.toMatch(/\b6\b|six|шест/i);
        }
        expect(page).toContain("import { DSA_RECORD_RETENTION_YEARS } from '@/app-layer/jobs/dsa-record-retention'");
        expect(page).toContain('dsaYears: DSA_RECORD_RETENTION_YEARS');
        // What the job keeps past the period (undecided, undelivered, in force).
        expect(en.moderationRetention).toMatch(/not yet decided/);
        expect(en.moderationRetention).toMatch(/not yet delivered/);
        expect(en.moderationRetention).toMatch(/still in effect/);
        expect(bg.moderationRetention).toMatch(/още няма решение/);
        expect(bg.moderationRetention).toMatch(/още не е доставено/);
        expect(bg.moderationRetention).toMatch(/още действа/);
    });

    it('backups: how far back we can RESTORE and how long a copy can EXIST are separate parameters', () => {
        for (const cat of [en, bg]) {
            expect(cat.backupsBody).toContain('{backupDays}');
            expect(cat.backupsBody).toContain('{restoreDays}');
            // A dump is not gone at 30 days: the bucket keeps it recoverable.
            expect(cat.backupsBody).toContain('{backupSoftDays}');
            expect(cat.backupsErasure).toContain('{backupMaxDays}');
        }
        expect(page).toContain('backupDays: BACKUP_DUMP_RETENTION_DAYS');
        expect(page).toContain('restoreDays: BACKUP_PITR_WINDOW_MAX_DAYS');
        expect(page).toContain('backupSoftDays: BACKUP_DUMP_SOFT_DELETE_DAYS');
        expect(page).toContain('backupMaxDays: BACKUP_LONGEST_COPY_DAYS');
        // A deleted archive object is still recoverable; the notice must not
        // read as though expiry ends the copy.
        expect(en.backupsErasure).toMatch(/already been deleted but that the storage keeps recoverable/i);
        expect(bg.backupsErasure).toMatch(/вече са изтрити, но хранилището ги пази възстановими/i);
    });

    it('backups: the promise to re-apply deletions after a restore is in the notice AND in the restore procedure', () => {
        expect(en.backupsErasure).toMatch(/delete again everything that was deleted after the moment we restore to/i);
        expect(bg.backupsErasure).toMatch(/изтриваме повторно всичко, което е било изтрито след момента/i);
        // The runbook step that makes this true is held by
        // `backup-restore-reapply-deletions` (PR #3751).
        // After a total loss of the server the list is gone, and the notice
        // must say so (owner ruling 2026-12-22, OD69).
        expect(en.backupsErasure).toMatch(/total loss of the server/i);
        expect(en.backupsErasure).toMatch(/up to a day/i);
        expect(bg.backupsErasure).toMatch(/пълна загуба на сървъра/i);
        expect(bg.backupsErasure).toMatch(/до един ден/i);
    });

    it('each backup constant agrees with the configuration that enforces it', () => {
        const script = fs.readFileSync(path.join(ROOT, 'deploy/backup/agrent-db-backup'), 'utf8');
        expect(script).toContain(`${BACKUP_DUMP_RETENTION_DAYS}-day lifecycle`);
        const pgbr = fs.readFileSync(path.join(ROOT, 'deploy/postgres/pgbackrest.conf'), 'utf8');
        expect(pgbr).toMatch(/^repo1-retention-full=2$/m);
        expect(pgbr).toContain(`recovery window of 7 to ${BACKUP_PITR_WINDOW_MAX_DAYS} days`);
        expect(pgbr).toContain(`further\n# ${BACKUP_WAL_SOFT_DELETE_DAYS} days`);
        // The longest period is the longer of the two paths, each with its
        // bucket's soft-delete; neither may be dropped from the derivation.
        expect(BACKUP_LONGEST_COPY_DAYS).toBe(Math.max(
            BACKUP_PITR_WINDOW_MAX_DAYS + BACKUP_WAL_SOFT_DELETE_DAYS,
            BACKUP_DUMP_RETENTION_DAYS + BACKUP_DUMP_SOFT_DELETE_DAYS,
        ));
        // The runbook (PR #3751) records both bucket soft-deletes as read
        // from GCP; nothing in the repo enforces them.
        expect(BACKUP_DUMP_SOFT_DELETE_DAYS).toBe(7);
        expect(BACKUP_WAL_SOFT_DELETE_DAYS).toBe(30);
    });
});
