/**
 * What a component sees of the assistant's conversations and of its panel
 * (#3903). The rules themselves are in `tests/unit/assistant/store.test.ts`.
 */
import { act, render, screen } from '@testing-library/react';

import { setAssistantOpen, useAssistantMounted, useAssistantPanel } from '@/components/assistant/panel-state';
import { askQuestion, useAssistantTurns } from '@/components/assistant/store';

const realFetch = global.fetch;
beforeEach(() => {
    // The question never leaves, which is an ending like any other.
    global.fetch = (async () => {
        throw new TypeError('Failed to fetch');
    }) as typeof fetch;
});
afterEach(() => {
    global.fetch = realFetch;
});

function Turns({ farm }: { farm: string }) {
    const turns = useAssistantTurns({ userId: 'u1', tenantSlug: farm });
    return <p>{turns.map((t) => `${t.question}: ${t.answer.problem?.kind ?? t.answer.status}`).join(', ') || 'nothing'}</p>;
}

function Panel() {
    useAssistantMounted();
    return null;
}

function Launcher() {
    const { mounted, open } = useAssistantPanel();
    return <p>{`${mounted ? 'there' : 'not there'}, ${open ? 'open' : 'closed'}`}</p>;
}

it('follows its own farm only, and keeps what was said while it was off the page', async () => {
    const { rerender, unmount } = render(<Turns farm="acme" />);
    expect(screen.getByText('nothing')).toBeInTheDocument();
    act(() => void askQuestion({ userId: 'u1', tenantSlug: 'acme' }, 'Едно'));
    expect(screen.getByText('Едно: running')).toBeInTheDocument();
    expect(await screen.findByText('Едно: offline')).toBeInTheDocument();

    rerender(<Turns farm="beta" />);
    expect(screen.getByText('nothing')).toBeInTheDocument();
    unmount();
    render(<Turns farm="acme" />);
    expect(screen.getByText('Едно: offline')).toBeInTheDocument();
});

it('knows whether there is a panel, and an open one is open again when it comes back', () => {
    const { rerender } = render(<><Launcher /><Panel /></>);
    expect(screen.getByText('there, closed')).toBeInTheDocument();
    act(() => setAssistantOpen(true));
    expect(screen.getByText('there, open')).toBeInTheDocument();
    rerender(<Launcher />);
    expect(screen.getByText('not there, open')).toBeInTheDocument();
    rerender(<><Launcher /><Panel /></>);
    expect(screen.getByText('there, open')).toBeInTheDocument();
    act(() => setAssistantOpen(false));
    expect(screen.getByText('there, closed')).toBeInTheDocument();
});
