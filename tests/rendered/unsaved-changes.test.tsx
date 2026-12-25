/**
 * Whether something on the screen would be lost by leaving it (#3903).
 *
 * Only knowing it is tested here, because nothing asks the person yet. The
 * windows are the real `<Modal>`, on a phone (a drawer) and a computer (a
 * dialog), because its two surfaces are drawn by different code.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as React from 'react';

jest.mock('next-intl', () => {
    const t = Object.assign((key: string) => key, { has: () => false });
    return { useTranslations: () => t, useLocale: () => 'bg' };
});
jest.mock('next/navigation', () => ({
    useRouter: () => ({ back: jest.fn(), push: jest.fn() }),
    usePathname: () => '/',
    useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantHref: () => (path: string) => path,
    useTenantApiUrl: () => (path: string) => path,
    useTenantContext: () => ({ tenantSlug: 'acme' }),
}));

import { EditAssetModal } from '@/app/t/[tenantSlug]/(app)/assets/EditAssetModal';
import { NewAssetModal } from '@/app/t/[tenantSlug]/(app)/assets/NewAssetModal';
import { DeliveriesSheet } from '@/app/t/[tenantSlug]/(app)/grain/contracts/DeliveriesSheet';
import type { ContractRow } from '@/app/t/[tenantSlug]/(app)/grain/contracts/ContractsClient';
import { MessageComposer } from '@/components/chat/message-composer';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useUnsavedChanges } from '@/components/ui/hooks';
import { Modal } from '@/components/ui/modal';
import { TooltipProvider } from '@/components/ui/tooltip';
import { hasUnsavedChanges, holdUnsaved, subscribeUnsaved } from '@/lib/unsaved/registry';

import { restoreViewport, setViewport, type Viewport } from './viewport';

// Every test ends with nothing held, or it would answer for the next one.
afterEach(() => {
    cleanup();
    expect(hasUnsavedChanges()).toBe(false);
});

describe('the registry', () => {
    it('stays unsaved until the last of two holders lets go', () => {
        const first = holdUnsaved();
        const second = holdUnsaved();
        first();
        first(); // twice is once: it must not give back the other's
        expect(hasUnsavedChanges()).toBe(true);
        second();
        expect(hasUnsavedChanges()).toBe(false);
    });

    it('tells a subscriber, until it leaves', () => {
        const seen: boolean[] = [];
        const leave = subscribeUnsaved(() => seen.push(hasUnsavedChanges()));
        holdUnsaved()();
        leave();
        holdUnsaved()();
        expect(seen).toEqual([true, false]);
    });
});

describe('useUnsavedChanges', () => {
    function Form({ dirty }: { dirty: boolean }) {
        useUnsavedChanges(dirty);
        return null;
    }

    it('follows the form, and lets go when it leaves the page', () => {
        const { rerender, unmount } = render(<Form dirty={false} />);
        expect(hasUnsavedChanges()).toBe(false);
        rerender(<Form dirty />);
        expect(hasUnsavedChanges()).toBe(true);
        rerender(<Form dirty={false} />);
        expect(hasUnsavedChanges()).toBe(false);
        rerender(<Form dirty />);
        unmount();
        expect(hasUnsavedChanges()).toBe(false);
    });
});

const VIEWPORTS: Viewport[] = ['mobile', 'desktop'];

describe.each(VIEWPORTS)('an open window (%s)', (viewport) => {
    beforeEach(() => setViewport(viewport));
    afterEach(restoreViewport);

    // Drawn by a component, as most real forms are.
    const Fields = () => <input aria-label="name" />;
    const FormWindow = ({ open = true, isDirty }: { open?: boolean; isDirty?: boolean }) => (
        <TooltipProvider>
            <Modal showModal={open} setShowModal={() => {}} title="Form" isDirty={isDirty}>
                <Modal.Body><Fields /></Modal.Body>
            </Modal>
        </TooltipProvider>
    );
    const windowWith = (children: React.ReactNode) => (
        <TooltipProvider>
            <Modal showModal setShowModal={() => {}} title="Window">
                <Modal.Body>{children}</Modal.Body>
            </Modal>
        </TooltipProvider>
    );

    it('counts when it is a form that says nothing about itself', () => {
        const { unmount } = render(<FormWindow />);
        expect(hasUnsavedChanges()).toBe(true);
        unmount();
        expect(hasUnsavedChanges()).toBe(false);
    });

    it('does what the form says when it says something', () => {
        const { rerender } = render(<FormWindow isDirty={false} />);
        expect(hasUnsavedChanges()).toBe(false);
        rerender(<FormWindow isDirty />);
        expect(hasUnsavedChanges()).toBe(true);
    });

    it('does not count while it is closed', () => {
        const { rerender } = render(<FormWindow open={false} />);
        expect(hasUnsavedChanges()).toBe(false);
        rerender(<FormWindow />);
        expect(hasUnsavedChanges()).toBe(true);
        rerender(<FormWindow open={false} />);
        expect(hasUnsavedChanges()).toBe(false);
    });

    it.each([
        ['text and buttons', <button key="b" type="button">OK</button>],
        ['a value to copy', <input key="i" aria-label="link" readOnly value="x" />],
        ['only a file button', <input key="f" aria-label="photo" type="file" />],
    ])('does not count with %s', (_what, children) => {
        render(windowWith(children));
        expect(screen.getByRole('dialog')).toBeInTheDocument();
        expect(hasUnsavedChanges()).toBe(false);
    });

    it('does not count a confirmation', () => {
        render(
            <ConfirmDialog
                showModal
                setShowModal={() => {}}
                title="Delete?"
                description={<input aria-label="typed" />}
                onConfirm={() => {}}
            />,
        );
        expect(screen.getByRole('dialog')).toBeInTheDocument();
        expect(hasUnsavedChanges()).toBe(false);
    });

    it('notices a form that appears after loading, and one that was sent', async () => {
        const { rerender } = render(windowWith('Loading'));
        expect(hasUnsavedChanges()).toBe(false);
        rerender(windowWith(<Fields />));
        await waitFor(() => expect(hasUnsavedChanges()).toBe(true));
        rerender(windowWith('Sent'));
        await waitFor(() => expect(hasUnsavedChanges()).toBe(false));
    });
});

describe('the message box', () => {
    const composer = (props: Partial<React.ComponentProps<typeof MessageComposer>> = {}) => (
        <TooltipProvider>
            <MessageComposer onSend={() => {}} placeholder="Write" sendLabel="Send" {...props} />
        </TooltipProvider>
    );
    const type = (value: string) =>
        fireEvent.change(screen.getByRole('textbox', { name: 'Write' }), { target: { value } });
    const send = () => fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    const photo = (ready: boolean) => ({ button: null, preview: null, ready });

    it('counts text that is not sent, and not spaces', () => {
        render(composer());
        type('  ');
        expect(hasUnsavedChanges()).toBe(false);
        type('Good day');
        expect(hasUnsavedChanges()).toBe(true);
        send();
        expect(hasUnsavedChanges()).toBe(false);
    });

    it('still counts text that could not be sent', async () => {
        render(composer({ onSend: async () => false }));
        type('Good day');
        await act(async () => send());
        expect(hasUnsavedChanges()).toBe(true);
    });

    it('counts a photo without words', () => {
        const { rerender } = render(composer({ photo: photo(true) }));
        expect(hasUnsavedChanges()).toBe(true);
        rerender(composer({ photo: photo(false) }));
        expect(hasUnsavedChanges()).toBe(false);
    });

    it('does not count text left in a box that is closed', () => {
        const { rerender } = render(composer());
        type('Good day');
        rerender(composer({ disabledReason: 'Closed' }));
        expect(hasUnsavedChanges()).toBe(false);
    });
});

describe('the deliveries of a contract', () => {
    const realFetch = global.fetch;
    beforeEach(() => {
        global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ rows: [] }) })) as unknown as typeof fetch;
    });
    afterEach(() => {
        global.fetch = realFetch;
    });

    it('count a delivery that is not recorded, only while the sheet is open', async () => {
        const client = new QueryClient();
        const sheet = (open: boolean) => (
            <QueryClientProvider client={client}>
                <TooltipProvider>
                    <DeliveriesSheet
                        open={open}
                        onOpenChange={() => {}}
                        contract={{ id: 'c1', counterparty: 'Synthetic buyer' } as ContractRow}
                        tenantSlug="acme"
                        canWrite
                    />
                </TooltipProvider>
            </QueryClientProvider>
        );
        const { rerender } = render(sheet(true));
        await screen.findByText('emptyTitle');
        expect(hasUnsavedChanges()).toBe(false);
        fireEvent.change(screen.getByLabelText(/tonnesLabel/), { target: { value: '12' } });
        expect(hasUnsavedChanges()).toBe(true);
        rerender(sheet(false));
        expect(hasUnsavedChanges()).toBe(false);
    });
});

describe('a machine the assistant filled in', () => {
    const INITIAL = {} as React.ComponentProps<typeof EditAssetModal>['initial'];
    const LABELS = {} as React.ComponentProps<typeof NewAssetModal>['labels'];
    const START = { name: 'Synthetic tractor' };
    const added = (starting?: typeof START) => (
        <NewAssetModal open setOpen={() => {}} tenantSlug="acme" starting={starting} labels={LABELS} />
    );
    const corrected = (starting?: typeof START) => (
        <EditAssetModal open setOpen={() => {}} assetId="a1" initial={INITIAL} starting={starting} onSaved={() => {}} />
    );

    it.each([['added', added], ['corrected', corrected]])('is unsaved when it is %s', (_how, modal) => {
        const show = (starting?: typeof START) =>
            render(
                <QueryClientProvider client={new QueryClient()}>
                    <TooltipProvider>{modal(starting)}</TooltipProvider>
                </QueryClientProvider>,
            );
        // Opened by hand and not touched, it says so itself.
        const byHand = show();
        expect(hasUnsavedChanges()).toBe(false);
        byHand.unmount();
        show(START);
        expect(hasUnsavedChanges()).toBe(true);
    });
});
