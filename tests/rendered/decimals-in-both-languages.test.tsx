/**
 * A decimal follows the reader's language on «Климат», on the soil card, in a
 * file's size and on a donut's percentage. These wrote it with `toFixed`, which
 * prints a point for everybody: a Bulgarian read "2.5" and "1.5 MB".
 */
import * as React from 'react';
import { fireEvent, render } from '@testing-library/react';
import { setTestLocale, type TestLocale } from '../helpers/bilingual-intl';
import { restoreViewport, setViewport } from './viewport';

jest.mock('next-intl', () =>
    (require('../helpers/bilingual-intl') as typeof import('../helpers/bilingual-intl')).bilingualIntl(),
);
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/climate',
    useSearchParams: () => new URLSearchParams(),
}));
// jsdom has no layout, so the chart draws no axis; the tick text is what matters.
jest.mock('@/components/ui/charts', () => ({
    TimeSeriesChart: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    Areas: () => null,
    XAxis: () => null,
    YAxis: ({ tickFormat }: { tickFormat?: (v: number) => string }) => (
        <span data-testid="tick">{tickFormat ? tickFormat(7.5) : '7.5'}</span>
    ),
}));

import { ClimateClient } from '@/app/t/[tenantSlug]/(app)/climate/ClimateClient';
import { EvidenceAddForm } from '@/components/EvidenceAddForm';
import { SoilProfileCard } from '@/components/soil/SoilProfileCard';
import DonutChart from '@/components/ui/DonutChart';
import { FileDropzone } from '@/components/ui/FileDropzone';
import { TooltipProvider } from '@/components/ui/tooltip';
import { TenantProvider } from '@/lib/tenant-context-provider';

function show(locale: TestLocale, node: React.ReactNode) {
    setTestLocale(locale);
    return render(
        <TenantProvider
            value={{ tenantSlug: 'acme', tenantName: 'Acme' } as unknown as React.ComponentProps<typeof TenantProvider>['value']}
        >
            <TooltipProvider>{node}</TooltipProvider>
        </TenantProvider>,
    );
}

beforeEach(() => setViewport('desktop'));
afterEach(() => {
    restoreViewport();
    setTestLocale('en');
});

const LANGUAGES: [TestLocale, (point: string) => string][] = [
    ['en', (s) => s],
    ['bg', (s) => s.replace(/\./g, ',')],
];

/** 1.5 MB, without allocating it. */
function bigFile(): File {
    const file = new File(['x'], 'plan.pdf', { type: 'application/pdf' });
    Object.defineProperty(file, 'size', { value: 1.5 * 1024 * 1024 });
    return file;
}

describe.each(LANGUAGES)('in %s', (locale, written) => {
    it('«Климат»: the rain and the chart axis', () => {
        const day = {
            date: '2026-07-01', tempMaxC: 31, tempMinC: 17, tempMeanC: 24,
            precipMm: 2.5, windMaxKmh: 12, humidityMean: 55,
        };
        const { getByTestId, getByText } = show(
            locale,
            <ClimateClient
                tenantSlug="acme"
                locations={[{ id: 'l1', name: 'Block 1' }] as React.ComponentProps<typeof ClimateClient>['locations']}
                selectedLocationId="l1"
                climate={{
                    locationName: 'Block 1', current: day, daily: [day], sprayWindow: null, source: 'open-meteo', hasForecast: false,
                } as unknown as React.ComponentProps<typeof ClimateClient>['climate']}
                meteobotStationUrl={null}
                canConfigure={false}
                canWrite={false}
            />,
        );
        expect(getByText(written('2.5'))).toBeInTheDocument();
        expect(getByText('24')).toBeInTheDocument();
        expect(getByTestId('tick')).toHaveTextContent(written('7.5'));
    });

    it('the soil card', () => {
        const { container } = show(
            locale,
            <SoilProfileCard
                profile={{
                    textureClass: null, sandPct: 20, siltPct: 50, clayPct: 30, phH2o: 6.8, socGkg: 14.25, bulkDensity: 1.31,
                    depth: '0-5cm', provider: 'soilgrids', fetchedAt: '2026-07-01T00:00:00Z',
                }}
            />,
        );
        const text = container.textContent ?? '';
        for (const n of ['6.8', '14.3', '1.31']) expect(text).toContain(written(n));
        expect(text).toContain('20 / 50 / 30');
    });

    it('the size of a chosen file', () => {
        const noop = () => {};
        const { container } = show(
            locale,
            <EvidenceAddForm
                ids={{ trigger: 'a', form: 'b', title: 'c', file: 'd', url: 'e', note: 'f', error: 'g', submit: 'h' }}
                canWrite show onToggleShow={noop} file={bigFile()} onFileChange={noop} fileInputRef={{ current: null }}
                title="" onTitleChange={noop} url="" onUrlChange={noop} note="" onNoteChange={noop}
                onSubmit={noop} error="" uploading={false} saving={false}
            />,
        );
        expect(container.textContent).toContain(written('plan.pdf (1.5 MB)').replace('plan,pdf', 'plan.pdf'));
    });

    it('the size of a dropped file', () => {
        const { container } = show(locale, <FileDropzone onUpload={async () => {}} />);
        fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [bigFile()] } });
        expect(container.textContent).toContain(written('1.5 MB'));
    });

    it("a donut slice's percentage", () => {
        const { container } = show(
            locale,
            <DonutChart segments={[{ label: 'A', value: 1, color: '#111' }, { label: 'B', value: 7, color: '#222' }]} />,
        );
        const titles = [...container.querySelectorAll('title')].map((n) => n.textContent);
        expect(titles).toContain(written('A: 1 (12.5%)'));
    });
});
