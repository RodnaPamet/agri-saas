/** «Почвен анализ» in a parcel's history (#4012). The report is invented. */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { setTestLocale } from '../helpers/bilingual-intl';

jest.mock('next-intl', () =>
    (require('../helpers/bilingual-intl') as typeof import('../helpers/bilingual-intl')).bilingualIntl(),
);
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }), usePathname: () => '/', useSearchParams: () => new URLSearchParams() }));
let mockCanWrite = true;
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (path: string) => `/api/t/acme${path}`,
    useTenantContext: () => ({ permissions: { canWrite: mockCanWrite } }),
}));
const mockApi = { post: jest.fn(), patch: jest.fn(), remove: jest.fn() };
jest.mock('@/lib/api-client', () => ({
    apiPost: (...a: unknown[]) => mockApi.post(...a),
    apiPatch: (...a: unknown[]) => mockApi.patch(...a),
    apiDelete: (...a: unknown[]) => mockApi.remove(...a),
    ApiClientError: class extends Error {},
    readRefusal: async (res: { status: number; json: () => Promise<{ error: object }> }) => ({ ...(await res.json()).error, status: res.status }),
}));

const mockEnsure = jest.fn();
jest.mock('@/components/ai/ai-consent', () => ({ useAiConsentGate: () => ({ ensure: mockEnsure, dialog: null }) }));

import { setViewport } from './viewport';
import { SoilAnalyses } from '@/app/t/[tenantSlug]/(app)/parcels/[parcelId]/SoilAnalyses';
import type { SoilAnalysis } from '@/lib/agriculture/soil-analysis';
import { leaveFile } from '@/lib/assistant/waiting-file';

const REPORT: SoilAnalysis = {
    id: 's1', sampledOn: '2026-09-14', laboratory: 'Тестова лаборатория', depthFromCm: 0, depthToCm: 30,
    phWater: null, phKcl: 5.6, humusPct: 2.35, mineralNitrogen: null, totalNitrogenPct: 0.145,
    phosphorus: 8.4, phosphorusUnit: 'P2O5_MG_100G', potassium: 270, potassiumUnit: 'K_MG_KG', notes: null,
};
const changed = jest.fn();
const show = (analyses: SoilAnalysis[] = [REPORT]) => {
    render(<SoilAnalyses parcelId="p1" analyses={analyses} older={null} onChanged={changed} />);
    fireEvent.click(screen.getByRole('button', { name: /Почвен анализ/ }));
};
const field = (label: string) => screen.getByLabelText(new RegExp(`^${label}`));

describe.each(['desktop', 'mobile'] as const)('on %s', (device) => {
    afterAll(() => setTestLocale('en'));
    beforeEach(() => {
        setTestLocale('bg');
        setViewport(device);
        mockCanWrite = true;
        jest.clearAllMocks();
        for (const call of Object.values(mockApi)) call.mockResolvedValue({ id: 's1' });
        mockEnsure.mockResolvedValue(true);
    });

    it('is folded, and then gives each figure with the unit of its report and nothing for the rest', () => {
        render(<SoilAnalyses parcelId="p1" analyses={[REPORT]} older={null} onChanged={changed} />);
        const title = screen.getByRole('button', { name: /Почвен анализ/ });
        expect(title).toHaveAttribute('aria-expanded', 'false');
        fireEvent.click(title);

        const figures = Object.fromEntries(
            [...document.querySelectorAll('dl > div')].map((row) => [row.querySelector('dt')!.textContent, row.querySelector('dd')!.textContent]),
        );
        expect(figures).toEqual({
            'pH в KCl': '5,6', 'Хумус, %': '2,35', 'Общ азот, %': '0,145',
            'Фосфор (P₂O₅, mg/100 g)': '8,4', 'Калий (K, mg/kg)': '270',
        });
        expect(screen.getByText(/Тестова лаборатория · 0–30 см/)).toBeInTheDocument();
    });

    it('sends what was typed, with a decimal comma, and leaves out what was not measured', async () => {
        show([]);
        expect(screen.getByText('Няма записан почвен анализ.')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Добави анализ' }));
        fireEvent.change(field('pH в KCl'), { target: { value: '5,6' } });
        // Nothing is sent without the day of the sample.
        expect(screen.getByRole('button', { name: 'Запази' })).toBeDisabled();
        // The 1st of the month before: never the chosen day, never in the future.
        const user = userEvent.setup();
        await user.click(screen.getByRole('button', { name: /Дата на пробата/ }));
        await user.click(await screen.findByTestId('calendar-prev-month'));
        await user.click(screen.getAllByRole('button').find((b) => b.textContent?.trim() === '1')!);
        fireEvent.click(screen.getByRole('button', { name: 'Запази' }));

        await waitFor(() => expect(changed).toHaveBeenCalled());
        const [url, body, , options] = mockApi.post.mock.calls[0];
        expect(url).toBe('/api/t/acme/agro/parcels/p1/soil-analyses');
        expect(body).toMatchObject({ phKcl: 5.6, phWater: null, humusPct: null, phosphorus: null, phosphorusUnit: null, laboratory: null });
        expect(body.sampledOn).toMatch(/^\d{4}-\d{2}-01$/);
        expect(options.headers['Idempotency-Key']).toBeTruthy();
    });

    it('a correction starts from the record and keeps what was not touched', async () => {
        show();
        fireEvent.click(screen.getByRole('button', { name: 'Коригирай' }));
        expect(field('Хумус, %')).toHaveValue('2,35');
        fireEvent.change(field('Хумус, %'), { target: { value: '2,4' } });
        fireEvent.click(screen.getByRole('button', { name: 'Запази' }));
        await waitFor(() => expect(changed).toHaveBeenCalled());
        const { id: _id, ...kept } = REPORT;
        expect(mockApi.patch).toHaveBeenCalledWith('/api/t/acme/agro/parcels/p1/soil-analyses/s1', { ...kept, humusPct: 2.4 });
    });

    it('asks for the unit, and does not send a number that would be misread', () => {
        show([{ ...REPORT, phosphorusUnit: null }]);
        fireEvent.click(screen.getByRole('button', { name: 'Коригирай' }));
        expect(screen.getByText(/Изберете мярката, както е в протокола/)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Запази' })).toBeDisabled();
    });

    it('is removed only after the question, and a reader sees no buttons', async () => {
        show();
        fireEvent.click(screen.getByRole('button', { name: 'Изтрий' }));
        expect(mockApi.remove).not.toHaveBeenCalled();
        fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Изтрий' }));
        await waitFor(() => expect(mockApi.remove).toHaveBeenCalledWith('/api/t/acme/agro/parcels/p1/soil-analyses/s1'));
    });

    it('somebody who may not write reads it and changes nothing', () => {
        mockCanWrite = false;
        show();
        expect(screen.getByText('pH в KCl')).toBeInTheDocument();
        for (const name of ['Добави анализ', 'Коригирай', 'Изтрий']) expect(screen.queryByRole('button', { name })).toBeNull();
    });

    describe('read from the paper', () => {
        const PAPER = new File(['x'], 'report.pdf', { type: 'application/pdf' });
        const { id: _id, notes: _notes, ...analysis } = REPORT;
        const answers = (body: object, ok = true) => {
            const sent = jest.fn().mockResolvedValue({ ok, status: ok ? 200 : 422, json: async () => body, headers: new Headers() });
            global.fetch = sent as unknown as typeof fetch;
            return sent;
        };
        const give = async () => {
            show([]);
            fireEvent.click(screen.getByRole('button', { name: 'Добави анализ' }));
            await userEvent.setup().upload(document.querySelector('input[type=file]') as HTMLInputElement, PAPER);
        };

        it('fills the form for the person to check, and saves nothing', async () => {
            const sent = answers({ samples: [{ place: 'Проба 1', analysis, leftOut: [] }], more: 0 });
            await give();
            await waitFor(() => expect(field('pH в KCl')).toHaveValue('5,6'));
            expect(sent.mock.calls[0][0]).toBe('/api/t/acme/agro/soil-report-scan');
            expect(screen.getByText(/Сравнете ги с него/)).toBeInTheDocument();
            expect(mockApi.post).not.toHaveBeenCalled();
            fireEvent.click(screen.getByRole('button', { name: 'Запази' }));
            await waitFor(() => expect(mockApi.post.mock.calls[0][1]).toEqual({ ...analysis, notes: null }));
        });

        it('asks which sample is this parcel\'s, and says what it left out', async () => {
            answers({
                samples: [
                    { place: 'Горно поле', analysis: { ...analysis, phKcl: 7.1 }, leftOut: [] },
                    { place: null, analysis: { ...analysis, potassium: null, potassiumUnit: null, sampledOn: null }, leftOut: ['potassium'] },
                ],
                more: 0,
            });
            await give();
            const second = await screen.findByRole('button', { name: 'Проба 2' });
            expect(field('pH в KCl')).toHaveValue('');
            fireEvent.click(second);
            expect(field('pH в KCl')).toHaveValue('5,6');
            expect(screen.getByText(/Не попълних: Калий/)).toBeInTheDocument();
            // The report did not say the day, so the person must.
            expect(screen.getByRole('button', { name: 'Запази' })).toBeDisabled();
        });

        it('a report attached in the conversation is read as soon as its parcel is opened, once', async () => {
            const sent = answers({ samples: [{ place: null, analysis, leftOut: [] }], more: 0 });
            leaveFile('soil', window.location.pathname, PAPER);
            render(<SoilAnalyses parcelId="p1" analyses={[]} older={null} onChanged={changed} />);
            await waitFor(() => expect(field('pH в KCl')).toHaveValue('5,6'));
            expect(sent).toHaveBeenCalledTimes(1);
            expect((sent.mock.calls[0][1].body as FormData).get('file')).toBeInstanceOf(File);
            // Put away, and a new one is empty again.
            fireEvent.click(screen.getByRole('button', { name: 'Отказ' }));
            fireEvent.click(screen.getByRole('button', { name: /Почвен анализ/ }));
            fireEvent.click(screen.getByRole('button', { name: 'Добави анализ' }));
            expect(field('pH в KCl')).toHaveValue('');
            expect(sent).toHaveBeenCalledTimes(1);
        });

        it('sends nothing before the agreement, and says so when it cannot be read', async () => {
            mockEnsure.mockResolvedValue(false);
            const sent = answers({ error: { code: 'SOIL_REPORT_NOT_RECOGNISED', message: 'Не намерих резултати.' } }, false);
            await give();
            expect(sent).not.toHaveBeenCalled();
            mockEnsure.mockResolvedValue(true);
            await userEvent.setup().upload(document.querySelector('input[type=file]') as HTMLInputElement, PAPER);
            expect(await screen.findByText(/Не намерих резултати/)).toBeInTheDocument();
        });
    });
});
