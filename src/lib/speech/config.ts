/**
 * The speech service's credentials: one optional variable, the whole
 * service-account key as Google hands it out. The project is read from the key,
 * so the two can never disagree.
 *
 * @module lib/speech/config
 */
import { z } from 'zod';

import { env } from '@/env';

const KeySchema = z.object({
    // Goes into the request URL, so its shape is Google's own rule and not "any text".
    project_id: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
    client_email: z.string().min(3),
    private_key: z.string().min(1),
    private_key_id: z.string().optional(),
});

export type SpeechCredentials = z.infer<typeof KeySchema>;

/** Null when unset or unusable. Never says why with the value in hand. */
export function speechCredentials(): SpeechCredentials | null {
    const raw = env.SPEECH_GOOGLE_SERVICE_ACCOUNT_KEY;
    if (!raw) return null;
    try {
        const parsed = KeySchema.safeParse(JSON.parse(raw));
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
}

export function speechConfigured(): boolean {
    return speechCredentials() !== null;
}
