/**
 * A 403 for lack of AI consent makes the NEXT press ask, on every web surface
 * that sends to the AI provider (#3819).
 *
 * The page remembers an agreement. When the person then withdraws elsewhere,
 * the server refuses — and until #3819 four surfaces went on trusting the
 * memo, so pressing again was refused again until the page was reloaded.
 *
 * `fetch` is the only thing faked: the refusal has to travel through the real
 * API client, because that is where the memo is cleared.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { SWRConfig } from 'swr';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), back: jest.fn(), forward: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/dashboard',
    useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantContext: () => ({ tenantSlug: 'acme' }),
    usePermissions: () => ({ knowledge: { view: true } }),
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
}));
jest.mock('@/lib/telemetry/usage-client', () => ({ recordUsageEvent: jest.fn() }));
jest.mock('@/lib/pwa/share-stash', () => ({
    readSharedPhoto: jest.fn(async () => ({
        file: new File([new Uint8Array([0xff, 0xd8, 0xff])], 'leaf.jpg', { type: 'image/jpeg' }),
        sharedAt: 1,
    })),
    discardSharedPhoto: jest.fn().mockResolvedValue(undefined),
}));

import { FieldBriefingCard } from '@/app/t/[tenantSlug]/(app)/dashboard/FieldBriefingCard';
import { KnowledgeAskModal } from '@/app/t/[tenantSlug]/(app)/knowledge/KnowledgeAskModal';
import { useWarningExplanation } from '@/app/t/[tenantSlug]/(app)/locations/[locationId]/useWarningExplanation';
import { ShareClient } from '@/app/t/[tenantSlug]/(app)/share/ShareClient';
import { PhotoHintDialog } from '@/components/ag/photo-hint-dialog';
import { AI_CONSENT_TEXT_VERSION, AI_CONSENT_URL, useAiConsentGate } from '@/components/ai/ai-consent';
import { hasAgreedToAiThisPage, forgetAiConsentThisPage } from '@/lib/ai/ai-consent-memo';
import messages from '../../messages/en/app.json';
import { restoreViewport, setViewport } from './viewport';

const REFUSAL = 'Agree to AI features first.';

/** The server: whether the person has agreed, and what an AI request answers. */
let agreed = true;
let refusalCode = 'AI_CONSENT_REQUIRED';
const aiCalls: string[] = [];
let consentReads = 0;

const json = (status: number, body: unknown) => ({
    ok: status < 400,
    status,
    headers: new Headers(),
    json: async () => body,
});
const consentState = () => ({
    consentedAt: agreed ? '2026-12-22T08:00:00Z' : null,
    version: agreed ? AI_CONSENT_TEXT_VERSION : null,
    currentVersion: AI_CONSENT_TEXT_VERSION,
    provider: 'Anthropic',
    required: !agreed,
    extraData: { enabled: false, consentedAt: null, version: null },
});

beforeEach(() => {
    agreed = true;
    refusalCode = 'AI_CONSENT_REQUIRED';
    aiCalls.length = 0;
    consentReads = 0;
    forgetAiConsentThisPage();
    (global as { fetch?: unknown }).fetch = jest.fn(async (url: string, init?: RequestInit) => {
        if (url === AI_CONSENT_URL) {
            if (init?.method === 'POST') agreed = true;
            else consentReads += 1;
            return json(200, consentState());
        }
        aiCalls.push(url);
        return json(403, { error: { code: refusalCode, message: REFUSAL } });
    });
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = () => 'blob:preview';
    (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = () => undefined;
});
afterEach(() => {
    restoreViewport();
    (global as { fetch?: unknown }).fetch = undefined;
});

/** An earlier feature on the same page, which sets the memo. */
function EarlierFeature() {
    const { ensure } = useAiConsentGate();
    return (
        <button type="button" onClick={() => void ensure()}>
            earlier
        </button>
    );
}
function Explain() {
    const { button, result } = useWarningExplanation('loc1');
    return (
        <>
            {button('SPRAY_WINDOW', 'Bad day')}
            {result({ SPRAY_WINDOW: 'Bad day' })}
        </>
    );
}

const click = async (el: HTMLElement) => {
    await act(async () => {
        fireEvent.click(el);
    });
};
const question = () => screen.queryByText(messages.aiConsent.dialog.save);

interface Surface {
    readonly ui: React.ReactElement;
    /** Bring the surface to where one press sends. */
    readonly open?: () => Promise<void>;
    readonly press: () => Promise<void>;
}

const SURFACES: Record<string, Surface> = {
    'the knowledge-base question': {
        ui: <KnowledgeAskModal trigger={<button type="button">open ask</button>} />,
        open: async () => {
            await click(screen.getByText('open ask'));
            fireEvent.change(await screen.findByLabelText(messages.knowledge.ask.queryLabel), {
                target: { value: 'When do I sow wheat?' },
            });
        },
        press: async () => click(screen.getByText(messages.knowledge.ask.submit).closest('button')!),
    },
    'the photo hint': {
        ui: <PhotoHintDialog tenantSlug="acme" available />,
        open: async () => {
            await click(screen.getByRole('button', { name: messages.photoHint.trigger }));
            await screen.findByRole('button', { name: messages.photoHint.takePhoto });
        },
        press: async () => {
            await act(async () => {
                fireEvent.change(document.getElementById('photo-hint-picker')!, {
                    target: { files: [new File(['x'], 'a.jpg', { type: 'image/jpeg' })] },
                });
            });
        },
    },
    'the share landing': {
        ui: <ShareClient tenantSlug="acme" photoHint={{ available: true }} arrival={null} />,
        open: async () => {
            await screen.findByRole('button', { name: messages.pwa.share.askHint });
        },
        press: async () => click(screen.getByRole('button', { name: messages.pwa.share.askHint })),
    },
    '«Explain» beside a warning': {
        ui: <Explain />,
        press: async () =>
            click(screen.getByRole('button', { name: messages.locations.smart.explainLabel.replace('{warning}', 'Bad day') })),
    },
};

describe.each(['mobile', 'desktop'] as const)('on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it.each(Object.entries(SURFACES))('%s: refused, then pressed again, asks the question', async (_name, surface) => {
        render(
            <>
                <EarlierFeature />
                {surface.ui}
            </>,
        );
        await click(screen.getByText('earlier'));
        expect(hasAgreedToAiThisPage()).toBe(true);
        await surface.open?.();

        // Withdrawn on another device. The first press trusts the memo and the
        // server refuses it, in its own words.
        agreed = false;
        await surface.press();
        expect(await screen.findByText(REFUSAL)).toBeInTheDocument();
        expect(aiCalls).toHaveLength(1);
        expect(question()).toBeNull();

        await surface.press();
        await waitFor(() => expect(question()).toBeInTheDocument());
        // Asked INSTEAD of sending.
        expect(aiCalls).toHaveLength(1);

        // And agreeing sends what the person pressed for, with no third press.
        await click(screen.getByRole('switch', { name: messages.aiConsent.dialog.aiSwitch }));
        await click(question()!.closest('button')!);
        await waitFor(() => expect(aiCalls).toHaveLength(2));
        expect(question()).toBeNull();
    });

    it('the field briefing: its refusal arrives through the same client, and «enable» asks', async () => {
        render(
            <>
                <EarlierFeature />
                <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}>
                    <Late />
                </SWRConfig>
            </>,
        );
        await click(screen.getByText('earlier'));
        expect(hasAgreedToAiThisPage()).toBe(true);
        agreed = false;
        await click(screen.getByText('show briefing'));
        await click(await screen.findByText(messages.aiConsent.prompt.enable));
        await waitFor(() => expect(question()).toBeInTheDocument());
    });

    it('the second switch being off clears the memo too', async () => {
        refusalCode = 'AI_EXTRA_DATA_CONSENT_REQUIRED';
        render(
            <>
                <EarlierFeature />
                <Explain />
            </>,
        );
        await click(screen.getByText('earlier'));
        await SURFACES['«Explain» beside a warning']!.press();
        expect(await screen.findByText(REFUSAL)).toBeInTheDocument();
        expect(hasAgreedToAiThisPage()).toBe(false);
    });

    it('CONTROL: any other refusal keeps the memo, so nobody is asked twice', async () => {
        refusalCode = 'AI_BUDGET_EXCEEDED';
        render(
            <>
                <EarlierFeature />
                <Explain />
            </>,
        );
        await click(screen.getByText('earlier'));
        const press = SURFACES['«Explain» beside a warning']!.press;
        await press();
        expect(await screen.findByText(REFUSAL)).toBeInTheDocument();
        await press();
        expect(aiCalls).toHaveLength(2);
        expect(consentReads).toBe(1);
        expect(question()).toBeNull();
    });
});

/** Mounts the card on demand, so its read happens after the memo is set. */
function Late() {
    const [shown, setShown] = useState(false);
    return shown ? (
        <FieldBriefingCard />
    ) : (
        <button type="button" onClick={() => setShown(true)}>
            show briefing
        </button>
    );
}
