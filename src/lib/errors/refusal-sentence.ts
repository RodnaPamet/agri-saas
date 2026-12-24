/**
 * The server's refusal, as a sentence, from an already parsed body.
 *
 * `withApiErrorHandling` answers `{ error: { code, message } }`, an OBJECT
 * under `error`. A few routes still answer a flat `{ error: 'text' }`. A form
 * that reads `body.error` as text works for the second and breaks on the
 * first: it shows `[object Object]`, or puts an object into JSX and takes the
 * page down. That stayed hidden for as long as the only refusals a form met
 * were flat ones.
 *
 * For a multipart upload, where `apiPost` cannot be used. Null means the
 * server gave no words, and the caller supplies its own. Everything else goes
 * through `lib/api-client`, which reads the same envelope.
 */
export function refusalSentence(body: unknown): string | null {
    if (typeof body !== 'object' || body === null) return null;
    const { error, message } = body as { error?: unknown; message?: unknown };
    const nested =
        typeof error === 'object' && error !== null ? (error as { message?: unknown }).message : error;
    for (const text of [nested, message]) {
        if (typeof text === 'string' && text) return text;
    }
    return null;
}
