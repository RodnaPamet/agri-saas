/**
 * What one recording, and one spoken answer, may be. In one place because the endpoint, the allowance
 * and the document a phone is built from all state them.
 */
/** 1 MB. A minute of an iPhone's m4a is about half of it. */
export const VOICE_MAX_BYTES = 1024 * 1024;

export const VOICE_MAX_SECONDS = 60;

/**
 * One part of an answer to be read aloud. The service takes 5,000 bytes, which
 * is 2,500 Cyrillic letters; a longer answer is sent in parts, and the first is
 * heard while the next is made.
 */
export const SPEAK_MAX_CHARACTERS = 2_000;

/** `AiUsageEvent.task` for an answer read aloud. */
export const TASK_SPEAK = 'voice-speak';

/** `AiUsageEvent.task` for a recording. */
export const TASK_VOICE = 'voice-transcribe';
