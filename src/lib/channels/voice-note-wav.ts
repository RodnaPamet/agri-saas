/**
 * The one sound file the website sends as a voice note (#3857): two minutes at
 * most of mono speech, 12 000 one-byte µ-law samples a second, in a WAV file.
 *
 * Browsers record WebM, MP4 or Ogg, each its own mixture, and a phone does not
 * play all of them. So the page decodes its own recording and writes THIS from
 * the samples. There is no decoder on the server, the file has nowhere to keep
 * a place or a device name, and an iPhone and every browser play it. Two
 * minutes are 1.44 MB, under the channel's 1.5 MB.
 *
 * The header follows from the number of samples alone, so the server does not
 * parse: it writes the header a file of that size must have, and compares.
 */

/** «max 2:00», the same on the phone and on the website. */
export const VOICE_NOTE_MAX_MS = 120_000;

/** Samples a second. One byte each. */
export const VOICE_WAV_RATE = 12_000;

export const VOICE_WAV_MIME = 'audio/wav';

const HEADER_BYTES = 58;
/** µ-law silence. */
const SILENCE = 0xff;

function header(samples: number): Uint8Array {
    const bytes = new Uint8Array(HEADER_BYTES);
    const view = new DataView(bytes.buffer);
    const text = (at: number, word: string) => {
        for (let i = 0; i < word.length; i++) bytes[at + i] = word.charCodeAt(i);
    };
    text(0, 'RIFF');
    view.setUint32(4, HEADER_BYTES - 8 + samples, true);
    text(8, 'WAVEfmt ');
    view.setUint32(16, 18, true);
    view.setUint16(20, 7, true); // µ-law
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, VOICE_WAV_RATE, true);
    view.setUint32(28, VOICE_WAV_RATE, true); // bytes a second
    view.setUint16(32, 1, true); // bytes a sample
    view.setUint16(34, 8, true); // bits a sample
    // 36: no extra format bytes. A format that is not PCM says how many samples.
    text(38, 'fact');
    view.setUint32(42, 4, true);
    view.setUint32(46, samples, true);
    text(50, 'data');
    view.setUint32(54, samples, true);
    return bytes;
}

/** One sample from -1..1 as G.711 µ-law. */
function muLaw(sample: number): number {
    const value = Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
    const sign = value < 0 ? 0x80 : 0;
    const size = Math.min(Math.abs(value), 32635) + 132;
    // Which power of two it starts with: 7 for the loudest, 0 for the quietest.
    const step = 24 - Math.clz32(size);
    return ~(sign | (step << 4) | ((size >> (step + 3)) & 0x0f)) & 0xff;
}

/** The file for samples taken at `VOICE_WAV_RATE`. What is past the limit is left out. */
export function writeVoiceWav(samples: Float32Array): Uint8Array<ArrayBuffer> {
    const kept = Math.min(samples.length, (VOICE_NOTE_MAX_MS / 1000) * VOICE_WAV_RATE);
    // A WAV part has an even length.
    const written = kept + (kept % 2);
    const bytes = new Uint8Array(HEADER_BYTES + written).fill(SILENCE);
    bytes.set(header(written));
    for (let i = 0; i < kept; i++) bytes[HEADER_BYTES + i] = muLaw(samples[i]);
    return bytes;
}

/**
 * The length of such a file, counted from its samples, or null when the bytes
 * are anything else: another WAV, one with a comment inside, one with bytes
 * after the end.
 */
export function voiceWavDurationMs(bytes: Uint8Array): number | null {
    const samples = bytes.length - HEADER_BYTES;
    if (samples <= 0 || samples % 2 !== 0) return null;
    const expected = header(samples);
    for (let i = 0; i < HEADER_BYTES; i++) if (bytes[i] !== expected[i]) return null;
    return Math.ceil((samples * 1000) / VOICE_WAV_RATE);
}
