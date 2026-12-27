/** «Днес» and «утре» are the farm's days, not the server's (#4001). */
import { dueWindow, isDueIn } from '@/lib/tasks/due-window';

/** Half past midnight on 10 December in Sofia, still the 9th in UTC. */
const NIGHT = new Date('2026-12-09T22:30:00.000Z');

it('is the whole day of the farm', () => {
    expect(dueWindow('today', NIGHT)).toEqual({ gte: new Date('2026-12-09T22:00:00.000Z'), lt: new Date('2026-12-10T22:00:00.000Z') });
    expect(dueWindow('tomorrow', NIGHT)).toEqual({ gte: new Date('2026-12-10T22:00:00.000Z'), lt: new Date('2026-12-11T22:00:00.000Z') });
});

it('a task due this morning is today\'s in the afternoon, and overdue too', () => {
    const now = new Date('2026-12-10T14:00:00.000Z'), morning = new Date('2026-12-10T07:00:00.000Z');
    expect(isDueIn('today', morning, now)).toBe(true);
    expect(isDueIn('overdue', morning, now)).toBe(true);
    expect(isDueIn('tomorrow', morning, now)).toBe(false);
    expect(isDueIn('next7d', morning, now)).toBe(false);
});

it.each([
    ['the clocks go forward', '2027-03-27T12:00:00.000Z', 23],
    ['the clocks go back', '2027-10-30T12:00:00.000Z', 25],
])('tomorrow is as long as it is when %s', (_what, now, hours) => {
    const { gte, lt } = dueWindow('tomorrow', new Date(now));
    expect((lt!.getTime() - gte!.getTime()) / 3_600_000).toBe(hours);
});

it('ends a month and a year', () => {
    expect(dueWindow('tomorrow', new Date('2026-12-31T12:00:00.000Z')).gte).toEqual(new Date('2026-12-31T22:00:00.000Z'));
});
