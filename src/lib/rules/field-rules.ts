/**
 * What follows for a field from what is recorded of it (#4041). One rule for the
 * waiting period, asked of today, of a planned harvest and of one that was done.
 */
import { addDays, UNKNOWN_FOR_DAYS } from '@/lib/agriculture/waiting-period';

import { v, type Rule } from './engine';

const day = (value: string | number) => String(value);

/**
 * Given: `asked(day)`, `spray(id, parcel, day)`, `period(spray, days)`,
 * `noPeriod(spray)`, `planned(task, parcel, day)`, `harvested(lot, parcel, day)`,
 * `blended(from, into)`, `notInRegister(spray, finding)`.
 */
export const FIELD_RULES: readonly Rule[] = [
    // A day somebody asks about: today's, a plan's, a harvest's.
    { then: { is: 'asked', of: [v('day')] }, when: [{ is: 'planned', of: [v('task'), v('parcel'), v('day')] }] },
    { then: { is: 'asked', of: [v('day')] }, when: [{ is: 'harvested', of: [v('lot'), v('parcel'), v('day')] }] },
    {
        then: { is: 'waits', of: [v('parcel'), v('day'), v('spray')] },
        when: [{ is: 'asked', of: [v('day')] }, { is: 'spray', of: [v('spray'), v('parcel'), v('on')] }, { is: 'period', of: [v('spray'), v('days')] }],
        where: ({ day: asked, on, days }) => day(on!) <= day(asked!) && day(asked!) < addDays(day(on!), Number(days)),
    },
    {
        then: { is: 'unsure', of: [v('parcel'), v('day'), v('spray')] },
        when: [{ is: 'asked', of: [v('day')] }, { is: 'spray', of: [v('spray'), v('parcel'), v('on')] }, { is: 'noPeriod', of: [v('spray')] }],
        where: ({ day: asked, on }) => day(on!) <= day(asked!) && day(asked!) < addDays(day(on!), UNKNOWN_FOR_DAYS),
    },
    {
        then: { is: 'planTooEarly', of: [v('task'), v('parcel'), v('spray')] },
        when: [{ is: 'planned', of: [v('task'), v('parcel'), v('day')] }, { is: 'waits', of: [v('parcel'), v('day'), v('spray')] }],
    },
    {
        // Of the grain itself: which harvest it is from goes along.
        then: { is: 'holds', of: [v('lot'), v('spray'), v('lot')] },
        when: [{ is: 'harvested', of: [v('lot'), v('parcel'), v('day')] }, { is: 'waits', of: [v('parcel'), v('day'), v('spray')] }],
    },
    // And whatever it was blended into, however far.
    {
        then: { is: 'holds', of: [v('into'), v('spray'), v('from')] },
        when: [{ is: 'holds', of: [v('lot'), v('spray'), v('from')] }, { is: 'blended', of: [v('lot'), v('into')] }],
    },
    // The same of grain nobody can say it of: a spray with no period recorded.
    {
        then: { is: 'mayHold', of: [v('lot'), v('spray'), v('lot')] },
        when: [{ is: 'harvested', of: [v('lot'), v('parcel'), v('day')] }, { is: 'unsure', of: [v('parcel'), v('day'), v('spray')] }],
    },
    {
        then: { is: 'mayHold', of: [v('into'), v('spray'), v('from')] },
        when: [{ is: 'mayHold', of: [v('lot'), v('spray'), v('from')] }, { is: 'blended', of: [v('lot'), v('into')] }],
    },
];
