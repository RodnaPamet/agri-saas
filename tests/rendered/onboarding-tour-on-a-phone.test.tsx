/**
 * The first-login tour, as driver.js receives it. It was in English on
 * Bulgarian pages, spoke of arrow keys on a phone, and pointed at sidebar
 * items a phone hides.
 */
import * as React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const drive = jest.fn();
const mockDriver = jest.fn((_config: unknown) => ({ drive, destroy: jest.fn(), hasNextStep: () => false }));
jest.mock('driver.js', () => ({ driver: (config: unknown) => mockDriver(config) }));
jest.mock('driver.js/dist/driver.css', () => ({}), { virtual: true });

import { OnboardingTourProvider, useOnboardingTour } from '@/components/ui/OnboardingTour';

interface Config {
    progressText: string;
    nextBtnText: string;
    steps: { element?: Element; popover: { title: string; description: string; side?: string } }[];
}

function Start() {
    const { start } = useOnboardingTour();
    return <button onClick={() => void start()}>start</button>;
}

function touchScreen(touch: boolean) {
    window.matchMedia = ((query: string) => ({
        matches: touch && query.includes('coarse'),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
        onchange: null,
    })) as unknown as typeof window.matchMedia;
}

const original = window.matchMedia;
let rects: jest.SpyInstance;
beforeEach(() => {
    mockDriver.mockClear();
    rects = jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        const shown = !this.closest('[data-hidden]');
        return (shown ? { width: 40, height: 40, left: 10, right: 50 } : { width: 0, height: 0, left: 0, right: 0 }) as DOMRect;
    });
});
afterEach(() => {
    window.matchMedia = original;
    rects.mockRestore();
});

async function start(sidebarHidden: boolean): Promise<Config> {
    render(
        <OnboardingTourProvider userId="u1" autoTriggerOnFirstLogin={false}>
            <aside {...(sidebarHidden ? { 'data-hidden': '' } : {})}>
                <a data-testid="nav-journal">side</a>
                <button data-testid="nav-group-govern">folded</button>
            </aside>
            <nav data-testid="bottom-tab-bar" {...(sidebarHidden ? {} : { 'data-hidden': '' })}>
                <a data-testid="bottom-tab-journal">tab</a>
            </nav>
            <Start />
        </OnboardingTourProvider>,
    );
    await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'start' }));
    });
    await waitFor(() => expect(mockDriver).toHaveBeenCalledTimes(1));
    return mockDriver.mock.calls[0][0] as unknown as Config;
}

it('on a phone points at the bottom tabs and says nothing about keys', async () => {
    touchScreen(true);
    const config = await start(true);
    expect(config.steps.map((s) => s.popover.title)).toEqual(['Welcome to Agrent', 'Journal', 'You’re set']);
    expect(config.steps[1].element).toBe(screen.getByTestId('bottom-tab-journal'));
    expect(config.steps[1].popover.side).toBe('top');
    expect(JSON.stringify(config.steps.map((s) => s.popover))).not.toMatch(/arrow|Ctrl|⌘/);
});

it('on a computer points at the sidebar and keeps the search shortcut', async () => {
    touchScreen(false);
    const config = await start(false);
    expect(config.steps.map((s) => s.popover.title)).toEqual([
        'Welcome to Agrent', 'Journal', 'Map', 'Tasks', 'Inventory', 'Quick search', 'You’re set',
    ]);
    expect(config.steps[1].element).toBe(screen.getByTestId('nav-journal'));
    expect(config.steps[1].popover.side).toBe('right');
    // Its item is not on the page while the group is folded.
    expect(config.steps[2].element).toBe(screen.getByTestId('nav-group-govern'));
});

it('hands driver.js its own counters and translated buttons', async () => {
    touchScreen(false);
    const config = await start(false);
    expect(config.progressText).toBe('{{current}} of {{total}}');
    expect(config.nextBtnText).toBe('Next');
});
