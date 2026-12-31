/** @jest-environment jsdom */
/**
 * SmartDefaultsBanner — the spray-window reasons MUST be translated at the UI
 * layer (regression: they used to render the server-generated English
 * `reasons[]` verbatim, so the Bulgarian app showed English subtitles). This
 * pins that the banner renders `reasonCodes` through `t(...)`, never the raw
 * English `reasons`.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { restoreViewport, setViewport } from './viewport';

// Deterministic translator: echoes `spray:<key>` + interpolated params so the
// test can assert the translation path is used (and the raw English is NOT).
jest.mock('next-intl', () => ({
    // P2.1c — `useLocale` is part of this module and these mocks did not
    // provide it, so the first component to call it threw
    // "useLocale is not a function". The mock was incomplete relative to the
    // module, not wrong about this suite: `useDateFormat()` needs the active
    // locale, and a partial barrel mock turns a new dependency into a crash
    // across every suite that stubs it.
    useLocale: () => 'en',
    useTranslations: () => (key: string, params?: Record<string, unknown>) =>
        params && Object.keys(params).length
            ? `spray:${key}(${Object.entries(params).map(([k, v]) => `${k}=${v}`).join(',')})`
            : `spray:${key}`,
}));

// P2.1c — stub the HOOK, not the module behind it. This mocked
// `@/lib/format-date` with a single `formatDate`, and the component now reaches
// it through `useDateFormat()`, so the partial mock threw
// "createDateFormatters is not a function". Stubbing what the component
// actually depends on is both smaller and accurate; a partial barrel mock
// turns any new export on that module into a crash here.
jest.mock('@/lib/i18n/use-date-format', () => ({
    useDateFormat: () => ({ formatDate: () => '2026-07-14' }),
}));

const mockEnsure = jest.fn();
const mockApiPost = jest.fn();
let mockCanAsk = true;
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (path: string) => `/api/t/ferma${path}`,
    usePermissions: () => ({ knowledge: { view: mockCanAsk } }),
}));
jest.mock('@/components/ai/ai-consent', () => ({
    useAiConsentGate: () => ({ ensure: mockEnsure, dialog: null }),
}));
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiPost: (...args: unknown[]) => mockApiPost(...args),
}));

import type { LocationSmartDefaults, SmartDiseaseRisk, SmartSprayWindow } from '@/app-layer/usecases/smart-defaults';
import { ApiClientError } from '@/lib/api-client';
import { SmartDefaultsBanner } from '@/app/t/[tenantSlug]/(app)/locations/[locationId]/SmartDefaultsBanner';

beforeEach(() => setViewport('desktop'));
afterEach(() => restoreViewport());

describe('SmartDefaultsBanner spray reasons i18n', () => {
    it('renders reasonCodes through the translator, not the raw English reasons', () => {
        render(
            <SmartDefaultsBanner
                locationId="loc1"
                data={{
                    repeatLast: null,
                    byParcel: {},
                    defaultUnitId: null,
                    nextPlanting: null,
                    sprayWindow: {
                        status: 'CAUTION',
                        obsDate: '2026-07-14T00:00:00.000Z',
                        // English strings that must NOT appear in the DOM:
                        reasons: ['Wind 18.4 km/h — drift caution above 15 km/h'],
                        reasonCodes: [{ code: 'windCaution', params: { wind: 18.4, limit: 15 } }],
                        windows: [],
                    },
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                } as any}
            />,
        );
        // Status + title use their own keys; the reason goes through t('sprayReason.windCaution').
        expect(screen.getByText(/spray:sprayReason\.windCaution\(wind=18\.4,limit=15\)/)).toBeInTheDocument();
        // The raw English reason string must never be rendered.
        expect(screen.queryByText(/drift caution above 15 km\/h/)).not.toBeInTheDocument();
    });

    it('renders the actual suitable time window(s) as HH:00–HH:00', () => {
        render(
            <SmartDefaultsBanner
                locationId="loc1"
                data={{
                    repeatLast: null,
                    byParcel: {},
                    defaultUnitId: null,
                    nextPlanting: null,
                    sprayWindow: {
                        status: 'GOOD',
                        obsDate: '2026-07-14T00:00:00.000Z',
                        reasons: [],
                        reasonCodes: [],
                        windows: [
                            { startHour: 6, endHour: 10 },
                            { startHour: 16, endHour: 19 },
                        ],
                    },
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                } as any}
            />,
        );
        // Each window is formatted HH:00 and passed to t('sprayWindowRange').
        expect(screen.getByText(/spray:bestSprayWindow/)).toBeInTheDocument();
        expect(
            screen.getByText(/spray:sprayWindowRange\(from=06:00,to=10:00\).*spray:sprayWindowRange\(from=16:00,to=19:00\)/),
        ).toBeInTheDocument();
    });

    it('renders the "no window today" line when windows is empty', () => {
        render(
            <SmartDefaultsBanner
                locationId="loc1"
                data={{
                    repeatLast: null,
                    byParcel: {},
                    defaultUnitId: null,
                    nextPlanting: null,
                    sprayWindow: {
                        status: 'UNSUITABLE',
                        obsDate: '2026-07-14T00:00:00.000Z',
                        reasons: [],
                        reasonCodes: [],
                        windows: [],
                    },
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                } as any}
            />,
        );
        expect(screen.getByText(/spray:sprayNoWindowToday/)).toBeInTheDocument();
        expect(screen.queryByText(/spray:bestSprayWindow/)).not.toBeInTheDocument();
    });

    it('renders nothing when there is no spray window and no planting', () => {
        const { container } = render(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            <SmartDefaultsBanner locationId="loc1" data={{ sprayWindow: null, nextPlanting: null } as any} />,
        );
        expect(container).toBeEmptyDOMElement();
    });
});

describe('SmartDefaultsBanner — «Обясни» (#3773)', () => {
    const spray = (status: SmartSprayWindow['status']): SmartSprayWindow => ({
        status,
        obsDate: '2026-07-14T00:00:00.000Z',
        reasons: [],
        reasonCodes: [],
        windows: [],
        sprayerReducesDrift: null,
    });
    const disease = (level: SmartDiseaseRisk['level']): SmartDiseaseRisk => ({
        level,
        reasonCodes: [{ code: 'consecutiveWarmWetDays', params: { days: 4 } }],
    });
    const none: LocationSmartDefaults = {
        repeatLast: null, byParcel: {}, defaultUnitId: null, nextPlanting: null, sprayWindow: null, diseaseRisk: null,
    };
    const show = (data: Partial<LocationSmartDefaults>) =>
        render(<SmartDefaultsBanner locationId="loc1" data={{ ...none, ...data }} />);

    beforeEach(() => {
        mockCanAsk = true;
        mockEnsure.mockReset().mockResolvedValue(true);
        mockApiPost.mockReset().mockResolvedValue({
            kind: 'DISEASE_RISK',
            explanation: 'Четири топли и мокри дни подред.',
            factors: ['4 мм дъжд'],
            confidence: 'medium',
        });
    });

    it('offers it on a warning only', () => {
        const { unmount } = show({ sprayWindow: spray('CAUTION'), diseaseRisk: disease('MODERATE') });
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
        expect(screen.queryByText('spray:diseaseRiskToday')).not.toBeInTheDocument();
        unmount();

        show({ sprayWindow: spray('UNSUITABLE'), diseaseRisk: disease('HIGH') });
        expect(screen.getAllByRole('button')).toHaveLength(2);
        expect(screen.getByText('spray:diseaseReason.consecutiveWarmWetDays(days=4)')).toBeInTheDocument();
    });

    it('is not offered to somebody the server would refuse', () => {
        mockCanAsk = false;
        show({ diseaseRisk: disease('HIGH') });
        expect(screen.getByText('spray:diseaseHigh')).toBeInTheDocument();
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });

    it('sends the kind of warning and shows the answer', async () => {
        show({ diseaseRisk: disease('HIGH') });
        await userEvent.click(screen.getByRole('button'));
        expect(await screen.findByText('Четири топли и мокри дни подред.')).toBeInTheDocument();
        expect(screen.getByText('4 мм дъжд')).toBeInTheDocument();
        expect(mockApiPost).toHaveBeenCalledWith(
            '/api/t/ferma/locations/loc1/warning-explanation',
            { kind: 'DISEASE_RISK' },
            undefined,
            { signal: expect.any(Object) },
        );
    });

    it('sends nothing when the person does not agree to AI', async () => {
        mockEnsure.mockResolvedValue(false);
        show({ diseaseRisk: disease('HIGH') });
        await userEvent.click(screen.getByRole('button'));
        await waitFor(() => expect(mockEnsure).toHaveBeenCalled());
        expect(mockApiPost).not.toHaveBeenCalled();
    });

    it('shows the server\'s own words when it refuses', async () => {
        mockApiPost.mockRejectedValue(
            // A refusal from our server carries its code; only that kind keeps its
            // own (translated) words — a codeless failure is said from the catalogue.
            Object.assign(Object.create(ApiClientError.prototype), {
                message: 'Месечният бюджет е изчерпан.',
                code: 'AI_BUDGET_EXHAUSTED',
                status: 403,
            }),
        );
        show({ diseaseRisk: disease('HIGH') });
        await userEvent.click(screen.getByRole('button'));
        expect(await screen.findByText('Месечният бюджет е изчерпан.')).toBeInTheDocument();
        expect(screen.getByRole('button')).toBeEnabled();
    });
});
