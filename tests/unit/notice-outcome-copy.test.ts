/**
 * Every label the reporter's list and letter can need exists in both languages
 * (#3848). `translateFor` answers a missing key with the key itself or with the
 * English text, so a gap would be sent as a dotted path (#2958).
 */
import { ReportReasonCode, ReportStatus } from '@prisma/client';

import { composeNoticeOutcome, DECIDED_NOTICE_STATUSES } from '@/app-layer/usecases/notice-outcome-body';
import { REPORT_SUBJECT_KINDS } from '@/lib/schemas';

import { readCatalogue } from '../helpers/catalogue';

const at = (o: unknown, path: string) =>
    path.split('.').reduce<unknown>((c, k) => (c as Record<string, unknown> | undefined)?.[k], o);

describe.each(['bg', 'en'] as const)('reporter copy — %s', (locale) => {
    const catalogue = readCatalogue(locale);

    it('names every kind, reason and status', () => {
        const keys = [
            ...REPORT_SUBJECT_KINDS.map((k) => `moderationQueue.subjectKind.${k}`),
            ...Object.values(ReportReasonCode).map((k) => `trustSafety.report.reason.${k}`),
            ...Object.values(ReportStatus).map((k) => `account.safety.reports.status.${k}`),
            ...DECIDED_NOTICE_STATUSES.map((k) => `trustSafety.outcomeMail.outcome.${k}`),
        ];
        expect(keys.length).toBeGreaterThan(18);
        expect(keys.filter((k) => typeof at(catalogue, k) !== 'string')).toEqual([]);
    });

    it('composes a letter with no key and no placeholder left in it', async () => {
        for (const status of DECIDED_NOTICE_STATUSES) {
            const { subject, body } = await composeNoticeOutcome(locale, {
                id: 'cr-1', createdAt: new Date('2026-12-20T10:00:00Z'),
                subjectKind: 'CHANNEL_POST', reasonCode: 'SPAM', status,
            });
            expect(`${subject}\n${body}`).not.toMatch(/\{\w+\}|trustSafety\.|moderationQueue\.|statementOfReasons\./);
            expect(body).toContain('cr-1');
        }
    });
});
