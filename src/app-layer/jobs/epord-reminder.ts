/**
 * «Нужно ли е уведомление в ЕПОРД?» — the notification half (#3654; owner,
 * 2026-12-21, agrent-ios #822).
 *
 * ЕПОРД takes a beekeepers' notice 3 to 15 days BEFORE a spraying, so a
 * planned spraying asks the question once its due day is in that window. The
 * phone asks it on the task's page; this tells the people who do not have the
 * page open — the task's assignee and the farm's OWNER/ADMIN members — once
 * per task, in the bell and as a push that opens the task, where the phone's
 * «Подготви уведомление» is prefilled from it.
 *
 * ## What counts as a planned spraying
 *
 * A task whose field operation is SPRAY, OR whose catalogue type is
 * PEST_CONTROL — the task library's «Пръскане» (#3656) creates the second
 * shape and never the first, and it is now the commonest way a spraying is
 * planned. Not finished, not cancelled, not a diary container, with a due day.
 *
 * ## Once per task per person
 *
 * `Notification.dedupeKey` is unique, so `epord-reminder:{task}:{person}`
 * makes the daily run idempotent with no stamp column: a task inside the
 * window for twelve days notifies on the first of them and never again. The
 * type is `TASK_DUE` — it IS a task's date coming up, and the phone's
 * «Известия» already renders that type — so no client needs a release.
 *
 * ## Skipped
 *
 * A person who turned «Напомняне за ЕПОРД» off (`User.epordReminderEnabled`).
 * A farm that already prepared a notice starting on the task's day — the
 * question has been answered. The day is the match, not the parcels: a notice
 * stores its parcels inside per-block JSON and a task links its own, and a
 * second spraying on the same day of the same farm is the rare case where an
 * unasked question costs less than a repeated one.
 *
 * ## The push names the task KEY, never its title
 *
 * #1999's rule: an APNs payload is read by Apple, and a task title is the
 * farmer's prose. The bell row is the farm's own data and carries the title.
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { logger } from '@/lib/observability/logger';
import { TERMINAL_WORK_ITEM_STATUSES } from '../domain/work-item-status';
import { MS_PER_DAY, daysUntilDue, startOfUtcDay } from '../notifications/task-due';
import { loadActiveRecipients } from '../notifications/active-recipients';
import { publishFreshNotifications } from '../notifications/publish-fresh';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { translateFor } from '@/lib/i18n/server-messages';
import { EXCLUDE_DIARY_CONTAINERS } from '@/lib/operations/diary-container';
import { dayKeyInTz } from '@/lib/calendar-day-key';
import { enqueue } from './queue';
import { RELATED_READ_CAP, scanPerFarm, warnIfReadCapped } from './per-farm-scan';

/** ЕПОРД's window, in whole Sofia days before the spraying. */
export const EPORD_WINDOW = { from: 3, to: 15 } as const;
export const EPORD_TZ = 'Europe/Sofia';
/** Sprayings read per FARM per run, so one farm cannot use up the others'. */
const FARM_SCAN_CAP = 500;
/** The library's «Пръскане» is typed PEST_CONTROL (#3656). */
const SPRAYING_FARM_TASK_TYPE = 'PEST_CONTROL';

export interface EpordReminderOptions {
    /** When provided, scope every query to this single tenant. */
    tenantId?: string;
    /** Override "now" — test-only seam. */
    now?: Date;
}

export interface EpordReminderResult {
    /** Open spraying tasks pulled inside the widened horizon. */
    scanned: number;
    /** Tasks whose Sofia due day is 3–15 days ahead. */
    inWindow: number;
    /** Tasks skipped because the farm already prepared a notice for that day. */
    skippedNoticed: number;
    /** Bell notifications written (a push follows each). */
    created: number;
    /** Recipients already told about that task. */
    skippedDuplicate: number;
}

export function buildEpordReminderDedupeKey(taskId: string, userId: string): string {
    return `epord-reminder:${taskId}:${userId}`;
}

/** A Sofia day key `YYYY-MM-DD` as `DD.MM.YYYY`. */
function displayDay(dayKey: string): string {
    const [y, m, d] = dayKey.split('-');
    return `${d}.${m}.${y}`;
}

export async function processEpordReminders(
    db: PrismaClient,
    options: EpordReminderOptions = {},
): Promise<EpordReminderResult> {
    const now = options.now ?? new Date();
    const { tenantId } = options;

    // A UTC range one day wider than the window on each side; the Sofia-day
    // count below is the precise filter.
    const utcMidnight = startOfUtcDay(now);
    const horizonStart = new Date(utcMidnight.getTime() + (EPORD_WINDOW.from - 1) * MS_PER_DAY);
    const horizonEnd = new Date(utcMidnight.getTime() + (EPORD_WINDOW.to + 2) * MS_PER_DAY);

    const where: Prisma.TaskWhereInput = {
        deletedAt: null,
        status: { notIn: [...TERMINAL_WORK_ITEM_STATUSES] },
        dueAt: { gte: horizonStart, lt: horizonEnd },
        OR: [
            { operationType: 'SPRAY' },
            { metadataJson: { path: ['farmTaskType'], equals: SPRAYING_FARM_TASK_TYPE } },
        ],
        ...EXCLUDE_DIARY_CONTAINERS,
    };
    if (tenantId) where.tenantId = tenantId;

    const tasks = await scanPerFarm({
        job: 'epord-reminder',
        tenantId,
        cap: FARM_SCAN_CAP,
        listFarms: async () => {
            const farms = await db.task.groupBy({ by: ['tenantId'], where });
            return farms;
        },
        readFarm: (farmId, take) => db.task.findMany({
            where: { ...where, tenantId: farmId },
            select: {
                id: true,
                tenantId: true,
                title: true,
                key: true,
                dueAt: true,
                assigneeUserId: true,
                // The assignee's language and switch on the query that already
                // runs — `task-due`'s reason: a separate read of the tenantless
                // `User` table cannot carry the `if (tenantId)` gate
                // `job-scope-audit` requires of every job read.
                assignee: { select: { uiLanguage: true, epordReminderEnabled: true } },
                tenant: { select: { slug: true } },
            },
            orderBy: { dueAt: 'asc' },
            take,
        }),
    });

    const due = tasks.filter((t) => {
        if (!t.dueAt) return false;
        const days = daysUntilDue(t.dueAt, now, EPORD_TZ);
        return days >= EPORD_WINDOW.from && days <= EPORD_WINDOW.to;
    });

    const result: EpordReminderResult = {
        scanned: tasks.length,
        inWindow: due.length,
        skippedNoticed: 0,
        created: 0,
        skippedDuplicate: 0,
    };
    if (due.length === 0) {
        logger.info('epord-reminder.reading', { component: 'epord-reminder', ...result });
        return result;
    }

    const tenantIds = [...new Set(due.map((t) => t.tenantId))];

    // The notices already prepared, by farm and Sofia day.
    const noticeWhere: Prisma.EpordNoticeWhereInput = { tenantId: { in: tenantIds }, startAt: { gte: horizonStart, lt: horizonEnd } };
    if (tenantId) noticeWhere.tenantId = tenantId;
    const notices = await db.epordNotice.findMany({
        where: noticeWhere,
        select: { tenantId: true, startAt: true },
        take: RELATED_READ_CAP,
    });
    warnIfReadCapped('epord-reminder', 'notices', notices.length);
    const noticed = new Set(notices.map((n) => `${n.tenantId}:${dayKeyInTz(n.startAt, EPORD_TZ)}`));

    // Each farm's OWNER/ADMIN members, with their language and their switch.
    const memberWhere: Prisma.TenantMembershipWhereInput = {
        tenantId: { in: tenantIds },
        status: 'ACTIVE',
        role: { in: ['OWNER', 'ADMIN'] },
        // An erased sole owner keeps an ACTIVE membership.
        user: { pseudonymisedAt: null },
    };
    if (tenantId) memberWhere.tenantId = tenantId;
    const admins = await db.tenantMembership.findMany({
        where: memberWhere,
        select: { tenantId: true, userId: true, user: { select: { uiLanguage: true, epordReminderEnabled: true } } },
        take: RELATED_READ_CAP,
    });
    warnIfReadCapped('epord-reminder', 'recipients', admins.length);

    // A task keeps its assignee when that person leaves the farm; only an
    // ACTIVE member is still told about its work.
    const activeAssignees = await loadActiveRecipients(
        db,
        due.map((t) => ({ tenantId: t.tenantId, userId: t.assigneeUserId })),
    );

    type Person = { uiLanguage: string | null; epordReminderEnabled: boolean };
    const person = new Map<string, Person>();
    for (const a of admins) if (a.user) person.set(a.userId, a.user);
    for (const t of due) if (t.assigneeUserId && t.assignee) person.set(t.assigneeUserId, t.assignee);

    const fresh: { tenantId: string; userId: string; dedupeKey: string }[] = [];
    for (const task of due) {
        const dayKey = dayKeyInTz(task.dueAt as Date, EPORD_TZ);
        if (noticed.has(`${task.tenantId}:${dayKey}`)) {
            result.skippedNoticed += 1;
            continue;
        }
        const recipients = new Set<string>(
            admins.filter((a) => a.tenantId === task.tenantId).map((a) => a.userId),
        );
        if (task.assigneeUserId && activeAssignees.get(task.tenantId, task.assigneeUserId)) {
            recipients.add(task.assigneeUserId);
        }

        for (const userId of recipients) {
            const who = person.get(userId);
            if (!who || !who.epordReminderEnabled) continue;
            const locale = resolveRecipientLocale(who.uiLanguage);
            const label = task.key ? `${task.key} „${task.title}“` : `„${task.title}“`;
            const dedupeKey = buildEpordReminderDedupeKey(task.id, userId);
            const link = `/t/${task.tenant.slug}/farm-tasks/${task.id}`;
            const title = await translateFor(locale, 'notifications.epordReminder.title');
            const written = await db.notification.createMany({
                data: [{
                    tenantId: task.tenantId,
                    userId,
                    type: 'TASK_DUE',
                    title,
                    message: await translateFor(locale, 'notifications.epordReminder.body', {
                        label,
                        date: displayDay(dayKey),
                    }),
                    linkUrl: link,
                    dedupeKey,
                }],
                skipDuplicates: true,
            });
            if (written.count === 0) {
                result.skippedDuplicate += 1;
                continue;
            }
            result.created += 1;
            fresh.push({ tenantId: task.tenantId, userId, dedupeKey });
            // The KEY only, or the title alone (#1999).
            const pushBody = task.key
                ? await translateFor(locale, 'notifications.epordReminder.pushBody', { key: task.key })
                : '';
            await enqueue('push-send', {
                tenantId: task.tenantId,
                recipientUserId: userId,
                title,
                body: pushBody,
                link,
                collapseKey: `epord-reminder-${task.id}`,
            });
        }
    }

    if (fresh.length > 0) await publishFreshNotifications(db, 'notify.epord-reminder', fresh);

    logger.info('epord-reminder.reading', { component: 'epord-reminder', ...result });
    return result;
}
