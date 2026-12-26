/**
 * Month names follow the viewer's language on the default chart axis and on a
 * screen that used to import the en-GB helper (#3864).
 */
import * as React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { scaleBand, scaleLinear } from '@visx/scale';
import { SWRConfig } from 'swr';
import { setTestLocale, type TestLocale } from '../helpers/bilingual-intl';
import { restoreViewport, setViewport } from './viewport';

jest.mock('next-intl', () =>
    (require('../helpers/bilingual-intl') as typeof import('../helpers/bilingual-intl')).bilingualIntl(),
);
const mockGet = jest.fn();
jest.mock('@/lib/api-client', () => ({ apiGet: (url: string) => mockGet(url), apiDelete: jest.fn() }));

import { AssistantMemoryCard } from '@/app/account/profile/AssistantMemoryCard';
import { ChartContext, ChartTooltipContext } from '@/components/ui/charts/chart-context';
import { XAxis } from '@/components/ui/charts/x-axis';
import { DatePicker } from '@/components/ui/date-picker/date-picker';
import { DateRangePicker } from '@/components/ui/date-picker/date-range-picker';
import { FilterDateRangePanel } from '@/components/ui/filter/filter-date-range-panel';
import { TooltipProvider } from '@/components/ui/tooltip';

beforeEach(() => setViewport('desktop'));
afterEach(() => {
    restoreViewport();
    setTestLocale('en');
});

const DATES = ['2026-04-15', '2026-04-16'].map((d) => new Date(`${d}T00:00:00Z`));

function renderAxis(axis: React.ReactNode) {
    const chart = {
        type: 'bar',
        width: 600,
        height: 200,
        data: DATES.map((date) => ({ date, values: { n: 1 } })),
        series: [],
        startDate: DATES[0],
        endDate: DATES[1],
        xScale: scaleBand<Date>({ domain: DATES, range: [0, 600] }),
        yScale: scaleLinear<number>({ domain: [0, 1], range: [200, 0] }),
        margin: { top: 0, right: 0, bottom: 0, left: 0 },
    } as unknown as React.ContextType<typeof ChartContext>;
    const { container } = render(
        <svg>
            <ChartContext.Provider value={chart}>
                <ChartTooltipContext.Provider
                    value={{ tooltipData: undefined } as unknown as React.ContextType<typeof ChartTooltipContext>}
                >
                    {axis}
                </ChartTooltipContext.Provider>
            </ChartContext.Provider>
        </svg>,
    );
    return container.textContent;
}

it.each<[TestLocale, string]>([
    ['en', '16 Apr'],
    ['bg', '16.04'],
])('the default chart axis in %s', (locale, label) => {
    setTestLocale(locale);
    expect(renderAxis(<XAxis />)).toContain(label);
});

it.each<[TestLocale, string]>([
    ['en', '15 Apr 2026 – 16 Apr 2026'],
    ['bg', '15.04.2026'],
])('a list date filter in %s', (locale, label) => {
    setTestLocale(locale);
    render(
        <FilterDateRangePanel
            filter={{ key: 'due', label: 'x', type: 'dateRange', options: null } as unknown as React.ComponentProps<typeof FilterDateRangePanel>['filter']}
            activeToken="2026-04-15|2026-04-16"
            onApply={jest.fn()}
            onBack={jest.fn()}
        />,
    );
    expect(document.body).toHaveTextContent(label);
});

it('a caller formatting its own ticks still wins', () => {
    setTestLocale('bg');
    expect(renderAxis(<XAxis tickFormat={() => 'own'} />)).toContain('own');
});

it.each<[TestLocale, RegExp]>([
    ['en', /16 Apr 2026/],
    ['bg', /16\.04\.2026/],
])('a remembered point is dated in %s', async (locale, date) => {
    setTestLocale(locale);
    mockGet.mockResolvedValue({
        facts: [{ id: 'f1', text: 'Sows wheat', rememberedAt: '2026-04-16T09:00:00Z' }],
    });
    render(
        <SWRConfig value={{ provider: () => new Map() }}>
            <TooltipProvider>
                <AssistantMemoryCard enabled />
            </TooltipProvider>
        </SWRConfig>,
    );
    await waitFor(() => expect(screen.getByText('Sows wheat')).toBeInTheDocument());
    expect(document.body).toHaveTextContent(date);
});

describe('the calendar', () => {
    // Today, because the pickers open on today's month whatever the value is.
    const now = new Date();
    const day = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
    const ymd = day.toISOString().slice(0, 10);
    const calendars: [string, () => void][] = [
        ['a date field', () => {
            render(<DatePicker id="d" value={day} onChange={jest.fn()} />);
            fireEvent.click(document.getElementById('d')!);
        }],
        ['a range field', () => {
            render(<DateRangePicker id="d" value={{ from: day, to: day }} onChange={jest.fn()} />);
            fireEvent.click(document.getElementById('d')!);
        }],
        ['a list filter', () => {
            render(
                <FilterDateRangePanel
                    filter={{ key: 'due', label: 'x', type: 'dateRange', options: null } as unknown as React.ComponentProps<typeof FilterDateRangePanel>['filter']}
                    activeToken={`${ymd}|${ymd}`}
                    onApply={jest.fn()}
                    onBack={jest.fn()}
                />,
            );
        }],
    ];
    const words: [TestLocale, RegExp, string, RegExp][] = [
        ['en', /^[A-Z][a-z]+ \d{4}$/, 'MoTuWeThFrSaSu', /, selected$/],
        ['bg', /^[а-я]+ \d{4}$/, 'пнвтсрчтптсбнд', /, избрано$/],
    ];

    it.each(calendars.flatMap(([name, open]) => words.map((w) => [name, w[0], open, w] as const)))(
        'of %s in %s',
        (_name, locale, open, [, month, weekdays, selected]) => {
            setTestLocale(locale);
            open();
            expect(screen.getAllByTestId('calendar-heading')[0].textContent).toMatch(month);
            expect(document.querySelector('[data-testid="calendar"] thead')?.textContent).toBe(weekdays);
            // What a screen reader is told about the chosen day.
            const chosen = document.querySelector('[data-testid="calendar"] [aria-selected="true"] button');
            expect(chosen?.getAttribute('aria-label')).toMatch(selected);
        },
    );
});
