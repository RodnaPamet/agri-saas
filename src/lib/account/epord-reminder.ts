/**
 * The caller's own «Напомняне за ЕПОРД» (#3654; owner, 2026-12-21): whether a
 * planned spraying entering ЕПОРД's 3–15 day window notifies this person.
 *
 * An `/api/account/` setting for `channel-digest`'s reason: the column is on
 * `User`, and the answer must not depend on which farm happens to be open.
 * The phone's «Не питай повече» and the «Профил» switch write it.
 */
import { prisma } from '@/lib/prisma';
import { z } from 'zod';

/** `{ enabled: boolean }`, the key REQUIRED — a misspelling must not read as "off". */
export const EpordReminderSchema = z.object({
    enabled: z.boolean(),
});

export async function updateOwnEpordReminder(userId: string, enabled: boolean): Promise<{ enabled: boolean }> {
    const row = await prisma.user.update({
        where: { id: userId },
        data: { epordReminderEnabled: enabled },
        select: { epordReminderEnabled: true },
    });
    return { enabled: row.epordReminderEnabled };
}
