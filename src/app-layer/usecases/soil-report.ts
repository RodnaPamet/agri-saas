/**
 * A laboratory's report into filled «Почвен анализ» forms, one for each sample
 * (#4012). Nothing is stored: not the paper, and not an analysis. The person
 * chooses the sample of their parcel, compares it with the paper and saves it
 * through `POST …/soil-analyses`.
 *
 * A figure that cannot be kept as it is, for want of its unit or outside what a
 * field can have, is left out and NAMED, never adjusted.
 *
 * @module app-layer/usecases/soil-report
 */
import { randomUUID } from 'crypto';

import { isPhoto, mediaOfAttachedFile, readyForReading } from '@/app-layer/ai/attached-file';
import { withAiBudget } from '@/app-layer/ai/budget-reservation';
import { estimateCostMicros } from '@/app-layer/ai/cost';
import {
    readSoilReport,
    soilReportReaderAvailable,
    type SoilReportRead,
    type SoilReportSample,
} from '@/app-layer/ai/soil-report-reader';
import { recordAiUsage } from '@/app-layer/ai/usage';
import { assertCanWrite } from '@/app-layer/policies/common';
import type { RequestContext } from '@/app-layer/types';
import {
    SOIL_LABORATORY_LENGTH, SOIL_MAX_DEPTH_CM, SOIL_VALUES, SOIL_VALUE_NAMES, type SoilAnalysis, type SoilValueName,
} from '@/lib/agriculture/soil-analysis';
import { DAY_KEY_PATTERN, farmToday } from '@/lib/calendar-day-key';
import { codedClientError } from '@/lib/errors/types';
import { sanitizePlainText } from '@/lib/security/sanitize';

export const SOIL_REPORT_MAX_PAGES = 5;
export const SOIL_REPORT_MAX_SAMPLES = 30;
const MAX_DIMENSION = 2048;
const TOKENS_PER_PHOTO = 2_000;
const TOKENS_PER_PAGE = 3_000;
const ANSWER_TOKENS = 4_096;

/** The form's own fields. The day may be missing: then the person says it. */
export type SoilReportDraft = Omit<SoilAnalysis, 'id' | 'sampledOn' | 'notes'> & { sampledOn: string | null };

export interface SoilReportResult {
    samples: {
        /** What the report calls it, to choose by. */
        place: string | null;
        analysis: SoilReportDraft;
        /** Printed in the report, and left for the person to look at. */
        leftOut: SoilValueName[];
    }[];
    /** Samples in the report beyond the ones here. */
    more: number;
}

const words = (text: string | null, longest: number) => sanitizePlainText(text ?? '').trim().slice(0, longest) || null;

function dayOf(said: string | null): string | null {
    if (said === null || !DAY_KEY_PATTERN.test(said)) return null;
    const at = new Date(`${said}T00:00:00.000Z`);
    if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== said) return null;
    return said <= farmToday() ? said : null;
}

function filled(sample: SoilReportSample, report: SoilReportRead): SoilReportResult['samples'][number] | null {
    const leftOut: SoilValueName[] = [];
    const hasUnit: Partial<Record<SoilValueName, boolean>> = {
        mineralNitrogen: sample.mineralNitrogenIsMgPerKg,
        phosphorus: sample.phosphorusUnit !== null,
        potassium: sample.potassiumUnit !== null,
    };
    const figures = {} as Record<SoilValueName, number | null>;
    for (const name of SOIL_VALUE_NAMES) {
        const value = sample[name];
        const { min, max, decimals } = SOIL_VALUES[name];
        const keeps = value !== null && value >= min && value <= max && hasUnit[name] !== false;
        figures[name] = keeps ? Number(value.toFixed(decimals)) : null;
        if (value !== null && !keeps) leftOut.push(name);
    }
    if (leftOut.length === 0 && Object.values(figures).every((value) => value === null)) return null;
    const { depthFromCm: from, depthToCm: to } = sample;
    const depth = from !== null && to !== null && from >= 0 && from < to && to <= SOIL_MAX_DEPTH_CM;
    return {
        place: words(sample.place, 200),
        analysis: {
            sampledOn: dayOf(report.sampledOn),
            laboratory: words(report.laboratory, SOIL_LABORATORY_LENGTH),
            depthFromCm: depth ? from : null,
            depthToCm: depth ? to : null,
            ...figures,
            phosphorusUnit: figures.phosphorus === null ? null : sample.phosphorusUnit,
            potassiumUnit: figures.potassium === null ? null : sample.potassiumUnit,
        },
        leftOut,
    };
}

/** Exported for its test: this is where a figure is kept or left out. */
export function filledAnalyses(report: SoilReportRead): SoilReportResult {
    const samples = report.samples.map((sample) => filled(sample, report)).filter((s) => s !== null);
    return { samples: samples.slice(0, SOIL_REPORT_MAX_SAMPLES), more: Math.max(0, samples.length - SOIL_REPORT_MAX_SAMPLES) };
}

const notRecognised = () =>
    codedClientError(422, 'SOIL_REPORT_NOT_RECOGNISED', 'No soil values could be read from this. Try a clearer photo of the whole page.');

export async function scanSoilReport(ctx: RequestContext, bytes: Buffer): Promise<SoilReportResult> {
    assertCanWrite(ctx);
    if (!soilReportReaderAvailable()) {
        throw codedClientError(503, 'SOIL_REPORT_UNAVAILABLE', 'Reading soil reports is not configured on this installation.');
    }
    const mimeType = mediaOfAttachedFile(bytes);
    const ready = await readyForReading(bytes, mimeType, {
        component: 'soil-report',
        subjectId: ctx.tenantId,
        maxPages: SOIL_REPORT_MAX_PAGES,
        maxDimension: MAX_DIMENSION,
    });
    if (ready === null) {
        throw codedClientError(413, 'SOIL_REPORT_TOO_MANY_PAGES', `That PDF has more than ${SOIL_REPORT_MAX_PAGES} pages.`, {
            limitPages: SOIL_REPORT_MAX_PAGES,
        });
    }
    const estimate = (isPhoto(mimeType) ? TOKENS_PER_PHOTO : ready.pages * TOKENS_PER_PAGE) + ANSWER_TOKENS;
    const read = await withAiBudget(ctx, estimate, async () => {
        const outcome = await readSoilReport({ bytes: ready.bytes, mimeType });
        await recordAiUsage(ctx, {
            task: 'soil-report',
            model: outcome.usage.model,
            backend: 'claude',
            promptTokens: outcome.usage.promptTokens,
            completionTokens: outcome.usage.completionTokens,
            totalTokens: outcome.usage.totalTokens,
            costMicros: estimateCostMicros(outcome.usage.model, outcome.usage),
            cacheHit: false,
            // Random: a hash would let the ledger recognise a paper nobody kept.
            promptHash: randomUUID(),
        });
        return outcome.read;
    });
    if (read === null || !read.isSoilReport) throw notRecognised();
    const result = filledAnalyses(read);
    if (result.samples.length === 0) throw notRecognised();
    return result;
}
