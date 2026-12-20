/**
 * Is a vision backend configured for «Предположение на ИИ»? (P10.8)
 *
 * Its own module so a PAGE can ask without importing the reader, which loads
 * the Anthropic SDK. The reader re-exports this, so there is one answer.
 */
import { env } from '@/env';

export function photoHintReaderAvailable(): boolean {
    return Boolean(env.ANTHROPIC_API_KEY);
}
