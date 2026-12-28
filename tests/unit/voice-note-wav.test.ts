/**
 * The voice note the website writes and the server recognises (#3857).
 */
import { VOICE_NOTE_MAX_MS, VOICE_WAV_RATE, voiceWavDurationMs, writeVoiceWav } from '@/lib/channels/voice-note-wav';

/** G.711 µ-law back to -1..1, from the standard rather than from our writer. */
function heard(byte: number): number {
    const u = ~byte & 0xff;
    const size = (((u & 0x0f) << 3) + 132) * 2 ** ((u >> 4) & 7) - 132;
    return (u & 0x80 ? -size : size) / 32767;
}
const HEAD = 58;

it('what is written is what was said, loud and quiet', () => {
    for (const loud of [1, 0.3, 0.01]) {
        const said = Float32Array.from({ length: 1200 }, (_, i) => loud * Math.sin(i / 7));
        const file = writeVoiceWav(said);
        said.forEach((s, i) => {
            expect(Math.abs(heard(file[HEAD + i]) - s)).toBeLessThan(0.0002 + Math.abs(s) * 0.04);
        });
    }
});

it('the known values of the code: silence and both ends', () => {
    const file = writeVoiceWav(Float32Array.from([0, 1, -1, 5, -5, 0]));
    expect([...file.subarray(HEAD)]).toEqual([0xff, 0x80, 0x00, 0x80, 0x00, 0xff]);
});

it('counts its own length, and cuts at two minutes', () => {
    expect(voiceWavDurationMs(writeVoiceWav(new Float32Array(VOICE_WAV_RATE)))).toBe(1000);
    const long = writeVoiceWav(new Float32Array((VOICE_NOTE_MAX_MS / 1000 + 3) * VOICE_WAV_RATE));
    expect(voiceWavDurationMs(long)).toBe(VOICE_NOTE_MAX_MS);
    // An odd number of samples is padded with silence.
    const odd = writeVoiceWav(new Float32Array(3).fill(0.5));
    expect(odd.length).toBe(HEAD + 4);
    expect(odd[HEAD + 3]).toBe(0xff);
    expect(voiceWavDurationMs(odd)).toBe(1);
});

it('nothing else is taken for one: no byte of the header may differ', () => {
    const file = writeVoiceWav(new Float32Array(100));
    expect(voiceWavDurationMs(file)).not.toBeNull();
    for (let i = 0; i < HEAD; i++) {
        const changed = file.slice();
        changed[i] ^= 1;
        expect({ i, took: voiceWavDurationMs(changed) }).toEqual({ i, took: null });
    }
    expect(voiceWavDurationMs(file.subarray(0, HEAD))).toBeNull();
    expect(voiceWavDurationMs(file.subarray(0, -2))).toBeNull();
    expect(voiceWavDurationMs(Uint8Array.from([...file, 0, 0]))).toBeNull();
    expect(voiceWavDurationMs(new Uint8Array(0))).toBeNull();
});
