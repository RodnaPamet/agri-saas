/** The days are given by name (#3904): «петък» came out as the day after it. */
import { todayContext } from '@/app-layer/ai/assistant/prompt';

it('names today and the seven days after it, over the end of a year', () => {
    const said = todayContext('2026-12-09');
    expect(said).toContain('today is сряда 2026-12-09');
    expect(said).toContain('петък 2026-12-11');
    expect(said).toContain('сряда 2026-12-16');
    expect(said).not.toContain('2026-12-17');
    expect(todayContext('2026-12-30')).toContain('петък 2027-01-01');
});
