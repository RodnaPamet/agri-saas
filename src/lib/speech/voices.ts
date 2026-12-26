/**
 * The voices a farm may choose for the assistant's answers (owner, 2026-12-26):
 * two women's and a man's, all Google Chirp 3 HD in Bulgarian.
 *
 * By our own names, which are what is stored and what an app sends: the
 * company's names stay here, so a voice can be replaced without touching a farm.
 *
 * @module lib/speech/voices
 */
export const AI_VOICE_NAMES = ['sulafat', 'kore', 'charon'] as const;
export type AiVoiceName = (typeof AI_VOICE_NAMES)[number];

export const DEFAULT_AI_VOICE: AiVoiceName = 'sulafat';

export const AI_VOICES: Readonly<Record<AiVoiceName, string>> = {
    sulafat: 'bg-BG-Chirp3-HD-Sulafat',
    kore: 'bg-BG-Chirp3-HD-Kore',
    charon: 'bg-BG-Chirp3-HD-Charon',
};

/** A stored name. One we no longer have reads as the first voice, never as silence. */
export const aiVoiceNamed = (stored: string | null | undefined): AiVoiceName =>
    AI_VOICE_NAMES.find((name) => name === stored) ?? DEFAULT_AI_VOICE;
