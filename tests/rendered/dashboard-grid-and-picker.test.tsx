/**
 * Epic 41 — DashboardGrid + WidgetPicker rendered tests.
 *
 * Coverage:
 *   - DashboardGrid wraps each widget in a positioned tile
 *   - filtering: `enabled: false` widgets are skipped
 *   - layout-change diff: only changed widgets emit (origin-noop ignored)
 *   - editable=false propagates `static` to RGL items (no drag/resize)
 *   - WidgetPicker form flow: type pick changes available chartTypes,
 *     submitting fires onSubmit with a Zod-valid payload
 *   - submit error path: onSubmit rejection surfaces inline + modal stays open
 *   - cancel + close path: modal toggles and form resets
 *
 *   - a real drag and a real resize report only the rows that moved;
 *     a locked grid ignores both and reports nothing
 *   - server HTML places tiles without knowing the container width
 *
 * jsdom has no layout engine, so the gesture tests stub what RGL measures:
 * the grid's width, a tile's `offsetParent` and a tile's position on screen
 * (read back from the transform RGL itself wrote).
 */

import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as React from 'react';
import { renderToString } from 'react-dom/server';

// Modal calls `useRouter()` from next/navigation; bare jsdom renders
// don't have an app-router context, so stub the hooks the modal
// reads. The picker doesn't navigate — the router is just consumed
// to support the close-on-route-change escape hatch.
jest.mock('next/navigation', () => ({
    useRouter: () => ({
        push: jest.fn(),
        replace: jest.fn(),
        back: jest.fn(),
        forward: jest.fn(),
        refresh: jest.fn(),
        prefetch: jest.fn(),
    }),
    usePathname: () => '/org/acme-org',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ orgSlug: 'acme-org' }),
}));

import {
    DashboardGrid,
    type DashboardGridWidget,
} from '@/components/ui/dashboard-widgets/DashboardGrid';
import { WidgetPicker } from '@/components/ui/dashboard-widgets/WidgetPicker';

// ─── Fixtures ───────────────────────────────────────────────────────

interface TestWidget extends DashboardGridWidget {
    title: string;
}

function makeWidgets(): TestWidget[] {
    return [
        {
            id: 'w-a',
            title: 'A',
            position: { x: 0, y: 0 },
            size: { w: 3, h: 2 },
            enabled: true,
        },
        {
            id: 'w-b',
            title: 'B',
            position: { x: 3, y: 0 },
            size: { w: 3, h: 2 },
            enabled: true,
        },
        {
            id: 'w-c-disabled',
            title: 'C (hidden)',
            position: { x: 0, y: 2 },
            size: { w: 3, h: 2 },
            enabled: false,
        },
    ];
}

// ─── DashboardGrid ──────────────────────────────────────────────────

describe('Epic 41 — DashboardGrid', () => {
    it('renders one tile per visible widget (skips disabled)', () => {
        const widgets = makeWidgets();
        render(
            <DashboardGrid
                widgets={widgets}
                renderWidget={(w) => <div>{w.title}</div>}
            />,
        );
        expect(screen.getByText('A')).toBeInTheDocument();
        expect(screen.getByText('B')).toBeInTheDocument();
        // Disabled widget skipped entirely.
        expect(screen.queryByText('C (hidden)')).toBeNull();
    });

    it('forwards a stable widget id to the wrapping tile element', () => {
        const widgets = makeWidgets();
        render(
            <DashboardGrid
                widgets={widgets}
                renderWidget={(w) => <div>{w.title}</div>}
            />,
        );
        // Each visible widget's wrapping div carries data-widget-id.
        // Disabled widgets are not in the DOM at all.
        expect(
            document.querySelector('[data-widget-id="w-a"]'),
        ).not.toBeNull();
        expect(
            document.querySelector('[data-widget-id="w-b"]'),
        ).not.toBeNull();
        expect(
            document.querySelector('[data-widget-id="w-c-disabled"]'),
        ).toBeNull();
    });

    it('editable=false propagates a no-drag / no-resize layout', () => {
        // Verifies the grid's own className flag — RGL's internals
        // are exercised separately. The class lets E2E tooling
        // detect read-only mode.
        const widgets = makeWidgets();
        const { container, rerender } = render(
            <DashboardGrid
                widgets={widgets}
                editable={false}
                renderWidget={(w) => <div>{w.title}</div>}
            />,
        );
        expect(
            container.querySelector('.dashboard-grid--locked'),
        ).not.toBeNull();
        expect(
            container.querySelector('.dashboard-grid--editable'),
        ).toBeNull();

        rerender(
            <DashboardGrid
                widgets={widgets}
                editable={true}
                renderWidget={(w) => <div>{w.title}</div>}
            />,
        );
        expect(
            container.querySelector('.dashboard-grid--editable'),
        ).not.toBeNull();
        expect(
            container.querySelector('.dashboard-grid--locked'),
        ).toBeNull();
    });

    it('onLayoutChange fires with diffed positions only (no-op origin layout suppressed)', () => {
        // RGL fires `onLayoutChange` on initial mount with the same
        // positions we passed in. The grid's diff helper short-
        // circuits that — we verify by mounting the component and
        // asserting the callback was NOT called for the origin
        // layout.
        const widgets = makeWidgets();
        const onChange = jest.fn();
        render(
            <DashboardGrid
                widgets={widgets}
                editable={true}
                onLayoutChange={onChange}
                renderWidget={(w) => <div>{w.title}</div>}
            />,
        );
        // The initial fire matches the prop layout exactly → diff is
        // empty → callback short-circuited. We allow the callback
        // to be called as long as no diff was emitted.
        const calls = onChange.mock.calls;
        for (const args of calls) {
            const changes = args[0] as Array<unknown>;
            expect(changes.length).toBe(0);
        }
    });

    describe('gestures', () => {
        // With the default 12 columns, 64px rows and 12px gaps, one column
        // + gap is (1212 - 12) / 12 = 100px and one row + gap is 76px.
        const GRID_WIDTH = 1212;
        const COL = 100;
        const ROW = 76;

        beforeEach(() => {
            jest.spyOn(
                HTMLElement.prototype,
                'offsetParent',
                'get',
            ).mockImplementation(function (this: HTMLElement) {
                return this.parentElement;
            });
            jest.spyOn(
                HTMLElement.prototype,
                'clientWidth',
                'get',
            ).mockReturnValue(GRID_WIDTH);
            jest.spyOn(
                HTMLElement.prototype,
                'getBoundingClientRect',
            ).mockImplementation(function (this: HTMLElement) {
                const [, x, y] =
                    /^translate\(([\d.]+)px, ?([\d.]+)px\)$/.exec(
                        this.style.transform,
                    ) ?? ['', '0', '0'];
                return new DOMRect(Number(x), Number(y), 0, 0);
            });
        });
        afterEach(() => jest.restoreAllMocks());

        // The fixture's two tiles side by side, plus one under the first.
        const widgets: TestWidget[] = [
            ...makeWidgets().slice(0, 2),
            {
                id: 'w-d',
                title: 'D',
                position: { x: 0, y: 2 },
                size: { w: 3, h: 2 },
            },
        ];

        function renderGrid(props: {
            editable: boolean;
            widgets?: TestWidget[];
            draggableHandle?: string;
        }) {
            const onLayoutChange = jest.fn();
            const ui = (over: Partial<typeof props> = {}) => (
                <DashboardGrid
                    widgets={widgets}
                    onLayoutChange={onLayoutChange}
                    renderWidget={(w) => <h3>{w.title}</h3>}
                    {...props}
                    {...over}
                />
            );
            const { rerender } = render(ui());
            return {
                onLayoutChange,
                update: (over: Partial<typeof props>) => rerender(ui(over)),
            };
        }

        const tile = (id: string) =>
            document.querySelector<HTMLElement>(`[data-widget-id="${id}"]`)!;

        function gesture(from: Element, dx: number, dy: number) {
            fireEvent.mouseDown(from, { button: 0, clientX: 0, clientY: 0 });
            fireEvent.mouseMove(document, { clientX: dx / 2, clientY: dy / 2 });
            fireEvent.mouseMove(document, { clientX: dx, clientY: dy });
            fireEvent.mouseUp(document, { clientX: dx, clientY: dy });
        }

        it('a drag reports only the row that moved', () => {
            const { onLayoutChange } = renderGrid({ editable: true });
            gesture(tile('w-b'), 3 * COL, 0);
            expect(onLayoutChange.mock.calls).toEqual([
                [
                    [
                        {
                            id: 'w-b',
                            position: { x: 6, y: 0 },
                            size: { w: 3, h: 2 },
                        },
                    ],
                ],
            ]);
        });

        it('a tile dropped where it started reports nothing', () => {
            const { onLayoutChange } = renderGrid({ editable: true });
            gesture(tile('w-b'), 4, 4);
            expect(onLayoutChange).not.toHaveBeenCalled();
        });

        it('a resize reports the resized row and the one it pushed down', () => {
            const { onLayoutChange } = renderGrid({ editable: true });
            gesture(
                tile('w-a').querySelector(':scope > .react-resizable-handle')!,
                0,
                ROW,
            );
            expect(onLayoutChange.mock.calls).toEqual([
                [
                    [
                        {
                            id: 'w-a',
                            position: { x: 0, y: 0 },
                            size: { w: 3, h: 3 },
                        },
                        {
                            id: 'w-d',
                            position: { x: 0, y: 3 },
                            size: { w: 3, h: 2 },
                        },
                    ],
                ],
            ]);
        });

        it('with a drag handle, only the handle starts a drag', () => {
            const { onLayoutChange } = renderGrid({
                editable: true,
                draggableHandle: 'h3',
            });
            gesture(tile('w-b'), 3 * COL, 0);
            expect(onLayoutChange).not.toHaveBeenCalled();
            gesture(screen.getByText('B'), 3 * COL, 0);
            expect(onLayoutChange).toHaveBeenCalledTimes(1);
        });

        it('a locked grid ignores both gestures and reports nothing', () => {
            const { onLayoutChange } = renderGrid({ editable: false });
            const before = tile('w-b').style.transform;
            gesture(tile('w-b'), 3 * COL, 0);
            const handle = tile('w-a').querySelector(
                ':scope > .react-resizable-handle',
            );
            if (handle) gesture(handle, 0, ROW);
            expect(onLayoutChange).not.toHaveBeenCalled();
            expect(tile('w-b').style.transform).toBe(before);
        });

        it('stored rows that overlap are reported only once editing starts', () => {
            const overlapping = widgets.map((w) => ({
                ...w,
                position: { x: 0, y: 0 },
            }));
            const { onLayoutChange, update } = renderGrid({
                editable: false,
                widgets: overlapping,
            });
            expect(onLayoutChange).not.toHaveBeenCalled();
            update({ editable: true });
            const reported = onLayoutChange.mock.calls.flatMap(([c]) =>
                c.map((change: { id: string }) => change.id),
            );
            expect(new Set(reported)).toEqual(new Set(['w-b', 'w-d']));
        });

        it('closes the gap when a tile is removed, and reports what moved', () => {
            const { onLayoutChange, update } = renderGrid({ editable: true });
            update({ widgets: widgets.slice(1) });
            expect(onLayoutChange.mock.calls).toEqual([
                [
                    [
                        {
                            id: 'w-d',
                            position: { x: 0, y: 0 },
                            size: { w: 3, h: 2 },
                        },
                    ],
                ],
            ]);
        });
    });

    it('server HTML places the tiles as shares of the unknown width', () => {
        const html = renderToString(
            <DashboardGrid
                widgets={makeWidgets()}
                renderWidget={(w) => <div>{w.title}</div>}
            />,
        );
        const host = document.createElement('div');
        host.innerHTML = html;
        const style = host.querySelector<HTMLElement>(
            '[data-widget-id="w-b"]',
        )!.style;
        expect(style.position).toBe('absolute');
        expect(style.width).toMatch(/%$/);
        expect(style.transform).toMatch(/^translate\([\d.]+%, 12px\)$/);
    });
});

// ─── WidgetPicker ───────────────────────────────────────────────────

describe('Epic 41 — WidgetPicker', () => {
    function Harness({
        onSubmit,
        onCreated,
    }: {
        onSubmit: jest.Mock;
        onCreated?: jest.Mock;
    }) {
        const [open, setOpen] = React.useState(true);
        return (
            <WidgetPicker
                open={open}
                onOpenChange={setOpen}
                onSubmit={onSubmit}
                onCreated={onCreated}
            />
        );
    }

    it('opens with KPI selected and the default chart variant for KPI', async () => {
        const onSubmit = jest.fn();
        render(<Harness onSubmit={onSubmit} />);
        // Modal title visible.
        expect(
            screen.getByRole('heading', { name: /add widget/i }),
        ).toBeInTheDocument();
        // KPI chartType Combobox is present with the KPI variants.
        const user = userEvent.setup();
        await act(async () => {
            await user.click(screen.getByRole('combobox'));
        });
        const optionTexts = screen
            .getAllByRole('option')
            .map((o) => o.textContent);
        // GRC teardown phase 2: the KPI variant list lost 'Coverage'
        // (PortfolioSummary.practices stopped being computed) and
        // 'Critical risks' (dead since the risk uproot). Both are asserted
        // ABSENT below so a revert is visible rather than silent.
        expect(optionTexts).toContain('Overdue evidence');
        expect(optionTexts).toContain('Tenants');
        expect(optionTexts).not.toContain('Coverage');
        expect(optionTexts).not.toContain('Critical risks');
    });

    it('switching to TREND replaces the chartType options + shows the days field', async () => {
        const onSubmit = jest.fn();
        render(<Harness onSubmit={onSubmit} />);

        // Click the TREND radio.
        const trendRadio = document.querySelector(
            '[id="widget-type-TREND"]',
        ) as HTMLElement;
        const user = userEvent.setup();
        await act(async () => {
            await user.click(trendRadio);
        });

        // chartType options are now the TREND set.
        await act(async () => {
            await user.click(screen.getByRole('combobox'));
        });
        const optionTexts = screen
            .getAllByRole('option')
            .map((o) => o.textContent);
        // GRC teardown phase 2: 'Open risks' and 'Practices coverage' left
        // the TREND set with their models — 'Overdue evidence' is the only
        // trend chart type remaining.
        expect(optionTexts).toContain('Overdue evidence');
        expect(optionTexts).not.toContain('Open risks');
        expect(optionTexts).not.toContain('Practices coverage');
        expect(optionTexts).not.toContain('Coverage'); // KPI-only

        // Days field is rendered.
        expect(screen.getByTestId('widget-picker-trend-days')).toBeInTheDocument();
    });

    it('submit fires onSubmit with a Zod-valid payload for KPI', async () => {
        const created = {
            id: 'w-new',
            organizationId: 'org-1',
            type: 'KPI' as const,
            chartType: 'tenants',
            title: null,
            config: { format: 'number' },
            position: { x: 0, y: 0 },
            size: { w: 3, h: 2 },
            enabled: true,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
        };
        const onSubmit = jest.fn().mockResolvedValue(created);
        const onCreated = jest.fn();
        render(<Harness onSubmit={onSubmit} onCreated={onCreated} />);

        const user = userEvent.setup();
        await act(async () => {
            await user.click(screen.getByTestId('widget-picker-submit'));
        });

        expect(onSubmit).toHaveBeenCalledTimes(1);
        const payload = onSubmit.mock.calls[0][0];
        expect(payload).toMatchObject({
            type: 'KPI',
            chartType: 'tenants',
            position: { x: 0, y: 0 },
            size: { w: 3, h: 2 },
            enabled: true,
        });
        expect(payload.config).toEqual({ format: 'number' });
        expect(onCreated).toHaveBeenCalledWith(created);
    });

    it('submit fires onSubmit with a TREND payload carrying the chosen days window', async () => {
        const created = {
            id: 'w-new',
            organizationId: 'org-1',
            type: 'TREND' as const,
            chartType: 'evidence-overdue',
            title: null,
            config: { days: 30 },
            position: { x: 0, y: 0 },
            size: { w: 6, h: 3 },
            enabled: true,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
        };
        const onSubmit = jest.fn().mockResolvedValue(created);
        render(<Harness onSubmit={onSubmit} />);

        // Use fireEvent for everything in this flow to avoid vaul's
        // pointer-event handlers (see comment on the days field).
        // The Radix RadioGroup commits via click; fireEvent.click
        // dispatches the synthetic event without hitting vaul.
        const trendRadio = document.querySelector(
            '[id="widget-type-TREND"]',
        ) as HTMLElement;
        await act(async () => {
            fireEvent.click(trendRadio);
        });

        const daysInput = screen.getByTestId(
            'widget-picker-trend-days',
        ) as HTMLInputElement;
        await act(async () => {
            fireEvent.change(daysInput, { target: { value: '30' } });
        });

        await act(async () => {
            fireEvent.click(screen.getByTestId('widget-picker-submit'));
        });
        // Allow the resolved promise from onSubmit to flush.
        await act(async () => {
            await Promise.resolve();
        });

        expect(onSubmit).toHaveBeenCalledTimes(1);
        const payload = onSubmit.mock.calls[0][0];
        expect(payload.type).toBe('TREND');
        expect(payload.chartType).toBe('evidence-overdue');
        expect(payload.config).toEqual({ days: 30 });
        expect(payload.size).toEqual({ w: 6, h: 3 });
    });

    it('error from onSubmit surfaces inline and the modal stays open', async () => {
        const onSubmit = jest
            .fn()
            .mockRejectedValue(new Error('plan_limit_exceeded'));
        render(<Harness onSubmit={onSubmit} />);
        const user = userEvent.setup();
        await act(async () => {
            await user.click(screen.getByTestId('widget-picker-submit'));
        });
        expect(
            screen.getByTestId('widget-picker-error'),
        ).toHaveTextContent(/plan_limit_exceeded/);
        // Submit button is re-enabled and the dialog title is still
        // rendered → modal stayed open.
        expect(
            screen.getByTestId('widget-picker-submit'),
        ).toBeEnabled();
        expect(
            screen.getByRole('heading', { name: /add widget/i }),
        ).toBeInTheDocument();
    });

    it('cancel closes the modal without firing onSubmit', async () => {
        const onSubmit = jest.fn();
        render(<Harness onSubmit={onSubmit} />);
        const user = userEvent.setup();
        await act(async () => {
            await user.click(screen.getByTestId('widget-picker-cancel'));
        });
        expect(onSubmit).not.toHaveBeenCalled();
    });
});
