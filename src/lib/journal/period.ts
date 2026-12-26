/**
 * The diary's period in an address: `occurredOn=2026-11-01|2026-11-30`, the
 * shape every date facet of a list has. Whole days on the FARM's clock: the
 * 30th ends at midnight in Bulgaria, not at 02:00 of the 1st.
 */
import { z } from 'zod';

import { farmDayRange } from '@/lib/calendar-day-key';
import { parseDateRangeParam } from '@/lib/validation/query-params';

export interface DiaryPeriod {
    readonly occurredFrom?: string;
    readonly occurredTo?: string;
}

/** Throws on a day that is none, as `parseDateRangeParam` does. */
export function diaryPeriod(token: string | null | undefined): DiaryPeriod {
    const range = parseDateRangeParam(token, 'occurredOn');
    const day = (at: Date) => at.toISOString().slice(0, 10);
    return {
        ...(range?.from ? { occurredFrom: farmDayRange(day(range.from)).start.toISOString() } : {}),
        ...(range?.to ? { occurredTo: new Date(farmDayRange(day(range.to)).end.getTime() - 1).toISOString() } : {}),
    };
}

/** For the page and the route alike. */
export const diaryPeriodField = z
    .string()
    .optional()
    .transform((token, ctx): DiaryPeriod => {
        try {
            return diaryPeriod(token);
        } catch {
            ctx.addIssue({ code: 'custom', message: 'Expected YYYY-MM-DD|YYYY-MM-DD' });
            return z.NEVER;
        }
    });
