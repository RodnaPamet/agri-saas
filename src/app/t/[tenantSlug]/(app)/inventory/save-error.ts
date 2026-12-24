import { isOfflineError } from '@/lib/api-client';
import { refusalMessage } from '@/lib/errors/refusal-message';

/**
 * Why a save failed, in the reader's language.
 *
 * Only a refusal with a code brings its own sentence. Everything else the api
 * client throws is written in English for a developer. `noAnswer` covers what
 * leaves it open whether the write happened (no answer in time, a gateway or
 * server error), so that text must not say «не е записано».
 */
export function saveErrorText(
    err: unknown,
    text: { offline: string; noAnswer: string; failed: string },
): string {
    if (isOfflineError(err)) return text.offline;
    const refused = refusalMessage(err);
    if (refused) return refused;
    const status = (err as { status?: unknown } | null)?.status;
    return typeof status === 'number' && status >= 400 && status < 500 ? text.failed : text.noAnswer;
}
