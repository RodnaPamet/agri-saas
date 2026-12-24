/**
 * A refused upload shows the server's sentence, on every web form that sends
 * a file to a scanned route.
 *
 * A refusal arrives as `{ error: { code, message, requestId } }`, an OBJECT
 * under `error`. These forms read `body.error` as if it were the text: two
 * put the object into JSX, which throws and replaces the page with the error
 * screen, and the others showed `[object Object]`. It was rarely reached while
 * an infected file was stored and answered 201. Now that it is refused, it is
 * the ordinary answer.
 *
 * The body is built from the real refusal by the real wrapper, so a change of
 * envelope fails here instead of agreeing with a hand-written copy of it.
 */
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as React from 'react';
import { SWRConfig } from 'swr';

const mockApiUrl = (p: string) => `/api/t/acme${p}`;
let mockTask: Record<string, unknown> | null = null;

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), refresh: jest.fn(), replace: jest.fn(), back: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme',
    useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => mockApiUrl,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
    useTenantContext: () => ({ permissions: { canRead: true, canWrite: true }, role: 'EDITOR' }),
}));
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string | null) => ({
        data: key === '/tasks/task-1' ? mockTask : undefined,
        error: undefined, isLoading: false, mutate: jest.fn(),
    }),
}));
// Neither is about the upload, and each has its own suite.
jest.mock('@/components/ui/map/FieldOperationPanel', () => ({ FieldOperationPanel: () => null }));
jest.mock('@/components/ui/user-combobox', () => ({ UserCombobox: () => null }));
jest.mock('@/components/EvidenceSubTable', () => ({ EvidenceSubTable: () => null }));

import { PromotionImageField } from '@/app/t/[tenantSlug]/(app)/admin/promotions/PromotionImageField';
import { EvidenceBulkImportModal } from '@/app/t/[tenantSlug]/(app)/evidence/EvidenceBulkImportModal';
import { UploadEvidenceModal } from '@/app/t/[tenantSlug]/(app)/evidence/UploadEvidenceModal';
import { FarmTaskDetailClient } from '@/app/t/[tenantSlug]/(app)/farm-tasks/[taskId]/FarmTaskDetailClient';
import { AttachedEvidencePanel } from '@/components/AttachedEvidencePanel';
import { TooltipProvider } from '@/components/ui/tooltip';
import { toApiErrorResponse } from '@/lib/errors/types';
import { assertNotInfected } from '@/lib/upload/scan-verdict';
import { restoreViewport, setViewport, type Viewport } from './viewport';

function refusal() {
    try {
        assertNotInfected('INFECTED', { component: 'test' });
    } catch (err) {
        return toApiErrorResponse(err, 'req-1');
    }
    throw new Error('the scanner verdict was not refused');
}
const REFUSED = refusal();
const SENTENCE = REFUSED.payload.error.message;

/** What the server answers to an upload. */
let reply: { status: number; body: unknown };
class FakeXhr {
    /** The upload helper hangs its progress handler here. */
    upload = {};
    status = 0;
    responseText = '';
    onload: (() => void) | null = null;
    open() {}
    setRequestHeader() {}
    abort() {}
    send() {
        this.status = reply.status;
        this.responseText = JSON.stringify(reply.body);
        setTimeout(() => this.onload?.(), 0);
    }
}

const realXhr = global.XMLHttpRequest;
const realFetch = global.fetch;
const realBitmap = (global as { createImageBitmap?: unknown }).createImageBitmap;

beforeEach(() => {
    reply = { status: REFUSED.status, body: REFUSED.payload };
    global.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
    // Reads answer "nothing"; an upload over fetch answers the refusal.
    global.fetch = jest.fn(async (_url: string, init?: RequestInit) =>
        (init?.method === 'POST'
            ? { ok: false, status: reply.status, json: async () => reply.body }
            : { ok: true, status: 200, json: async () => [] }) as Response,
    ) as unknown as typeof fetch;
    mockTask = {
        id: 'task-1', key: 'FT-1', title: 'Test', type: 'FIELD_OPERATION', status: 'OPEN', severity: 'MEDIUM',
        createdByUserId: 'u1', createdAt: '2026-03-04T08:00:00.000Z', updatedAt: '2026-03-04T08:00:00.000Z',
        links: [], comments: [],
    };
});
afterEach(() => {
    global.XMLHttpRequest = realXhr;
    global.fetch = realFetch;
    (global as { createImageBitmap?: unknown }).createImageBitmap = realBitmap;
    jest.restoreAllMocks();
    restoreViewport();
});

const wrap = (ui: React.ReactElement) =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}>
                <TooltipProvider>{ui}</TooltipProvider>
            </SWRConfig>
        </QueryClientProvider>,
    );
const el = (selector: string) => {
    const found = document.querySelector(selector);
    if (!found) throw new Error(`${selector} is not on the page`);
    return found;
};
const pick = (selector: string, name: string, type: string) =>
    fireEvent.change(el(selector), { target: { files: [new File(['x'], name, { type })] } });

/** Each form, driven the way a person drives it, up to the refused request. */
const FORMS: Array<{ name: string; error: string; send: () => Promise<void> }> = [
    {
        name: 'the evidence upload window',
        error: '#upload-error',
        send: async () => {
            wrap(<UploadEvidenceModal open setOpen={jest.fn()} tenantSlug="acme" apiUrl={mockApiUrl} />);
            pick('#file-input', 'a.pdf', 'application/pdf');
            await waitFor(() => expect(el('#submit-upload-btn')).toBeEnabled());
            fireEvent.submit(el('#upload-form'));
        },
    },
    {
        name: 'the evidence archive window',
        error: '#bulk-import-error',
        send: async () => {
            wrap(<EvidenceBulkImportModal open setOpen={jest.fn()} tenantSlug="acme" apiUrl={mockApiUrl} />);
            pick('#bulk-import-input', 'a.zip', 'application/zip');
            await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
            fireEvent.submit(el('#bulk-import-form'));
        },
    },
    {
        name: 'the asset evidence panel',
        error: '#asset-evidence-error',
        send: async () => {
            wrap(
                <AttachedEvidencePanel
                    entity="asset" entityId="a1" endpoint="/assets/a1/evidence" canWrite
                    apiUrl={mockApiUrl} tenantHref={(p) => p}
                />,
            );
            fireEvent.click(el('#add-asset-evidence-btn'));
            pick('#asset-evidence-file', 'a.pdf', 'application/pdf');
            fireEvent.submit(el('#asset-evidence-form'));
        },
    },
    {
        name: 'the task evidence tab',
        error: '#task-evidence-error',
        send: async () => {
            wrap(<FarmTaskDetailClient tenantSlug="acme" taskId="task-1" currentUserId="u1" />);
            fireEvent.click(el('#tab-evidence'));
            fireEvent.click(el('#add-evidence-btn'));
            pick('#evidence-file-input', 'a.pdf', 'application/pdf');
            fireEvent.submit(el('#task-evidence-form'));
        },
    },
    {
        name: 'the promotion picture',
        error: '[role="alert"]',
        send: async () => {
            (global as { createImageBitmap?: unknown }).createImageBitmap = async () => ({ width: 8, height: 8, close() {} });
            jest.spyOn(HTMLCanvasElement.prototype, 'getContext')
                .mockReturnValue({ drawImage() {} } as unknown as CanvasRenderingContext2D);
            jest.spyOn(HTMLCanvasElement.prototype, 'toBlob')
                .mockImplementation((cb) => cb(new Blob(['x'], { type: 'image/webp' })));
            wrap(<PromotionImageField promotionId="p1" mediaUrl={null} onChange={jest.fn()} />);
            pick('input[type="file"]', 'a.png', 'image/png');
        },
    },
];

// The windows are a dialog on a desktop and a drawer on a phone, and the
// sentence has to be on both.
const CASES = (['desktop', 'mobile'] as Viewport[]).flatMap((viewport) => FORMS.map((form) => ({ ...form, viewport })));

describe.each(CASES)('$name, $viewport', ({ error, send, viewport }) => {
    beforeEach(() => setViewport(viewport));

    it('says why the scanner refused the file', async () => {
        await send();
        await waitFor(() => expect(document.querySelector(error)).toHaveTextContent(SENTENCE));
        expect(document.body).not.toHaveTextContent('[object Object]');
        // The row of the file itself, in the forms that show one.
        expect(document.body).not.toHaveTextContent('upload failed with status');
    });

    it('control: a flat text refusal is still shown', async () => {
        reply = { status: 400, body: { error: 'Archive is empty' } };
        await send();
        await waitFor(() => expect(document.querySelector(error)).toHaveTextContent('Archive is empty'));
    });
});

it('the sentence under test is the refusal, not an empty string', () => {
    expect(SENTENCE).toMatch(/malware scanner/);
});
