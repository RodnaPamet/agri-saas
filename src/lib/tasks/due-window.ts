/**
 * The windows a task's due day is filtered by: the list on the website, the
 * route, and the assistant's own reads (#4001).
 *
 * «Днес» and «утре» are the farm's calendar days, whole: a task due this
 * morning is still today's in the afternoon, though it is overdue as well.
 *
 * @module lib/tasks/due-window
 */
import { farmDayRange, farmToday } from '@/lib/calendar-day-key';

export const TASK_DUE = ['overdue', 'today', 'tomorrow', 'next7d'] as const;
export type TaskDue = (typeof TASK_DUE)[number];

const DAY_MS = 86_400_000;

function dayAfter(dayKey: string): string {
    return new Date(Date.parse(`${dayKey}T00:00:00.000Z`) + DAY_MS).toISOString().slice(0, 10);
}

/** The instants of a window, in the names a query takes. */
export function dueWindow(due: TaskDue, now: Date = new Date()): { gte?: Date; lt?: Date; lte?: Date } {
    if (due === 'overdue') return { lt: now };
    if (due === 'next7d') return { gte: now, lte: new Date(now.getTime() + 7 * DAY_MS) };
    const today = farmToday(now);
    const { start, end } = farmDayRange(due === 'today' ? today : dayAfter(today));
    return { gte: start, lt: end };
}

export function isDueIn(due: TaskDue, at: Date, now: Date): boolean {
    const { gte, lt, lte } = dueWindow(due, now);
    return (gte === undefined || at >= gte) && (lt === undefined || at < lt) && (lte === undefined || at <= lte);
}
