/**
 * What a posted sound IS, decided by its bytes (#3901).
 */
import { inspectSound } from '@/lib/speech/audio-container';
import { flac, m4a, mp3, oggOpus, wav, webm } from '../../helpers/speech-sound';

describe('inspectSound', () => {
    it.each([
        ['m4a', m4a(12), { container: 'mp4', mimeType: 'audio/mp4', seconds: 12 }],
        // Android writes the generic brand; the track list says it is sound.
        ['mp4 with a generic brand', m4a(5, { brand: 'mp42' }), { container: 'mp4', mimeType: 'audio/mp4', seconds: 5 }],
        ['wav', wav(3), { container: 'wav', mimeType: 'audio/wav', seconds: 3 }],
        ['flac', flac(7), { container: 'flac', mimeType: 'audio/flac', seconds: 7 }],
        ['ogg opus', oggOpus(9), { container: 'ogg', mimeType: 'audio/ogg', seconds: 9 }],
        ['webm opus', webm(), { container: 'webm', mimeType: 'audio/webm', seconds: null }],
        ['mp3', mp3(), { container: 'mp3', mimeType: 'audio/mpeg', seconds: null }],
    ])('recognises %s', (_name, bytes, expected) => {
        expect(inspectSound(bytes)).toEqual(expected);
    });

    it('reports no length when the header does not carry one', () => {
        // A streamed MP4 (a browser recorder) writes 0 there.
        expect(inspectSound(m4a(0))?.seconds).toBeNull();
    });

    it('measures a WAV by the bytes that arrived, not by what its header claims', () => {
        expect(inspectSound(wav(10, { declared: 4 }))?.seconds).toBe(10);
        expect(inspectSound(wav(10, { declared: 0xffffffff }))?.seconds).toBe(10);
    });

    it.each([
        ['nothing', Buffer.alloc(0)],
        ['three bytes', Buffer.from([0xff, 0xfb, 0x50])],
        ['a JPEG', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100)])],
        ['a web page', Buffer.from('<!doctype html><script>1</script>'.repeat(4))],
        ['a video', m4a(5, { handlers: ['vide', 'soun'] })],
        ['an MP4 with no sound track', m4a(5, { handlers: [] })],
        ['a WEBM video', webm('V_VP9 A_OPUS')],
        ['raw AAC frames, which Google does not list', Buffer.concat([Buffer.from([0xff, 0xf1, 0x50, 0x80]), Buffer.alloc(60)])],
        ['a RIFF file that is not WAVE', Buffer.from(`RIFF\0\0\0\0AVI ${'\0'.repeat(80)}`, 'latin1')],
        ['a box that claims to be longer than the file', Buffer.concat([m4a(5).subarray(0, 40), Buffer.alloc(8, 0xff)])],
    ])('refuses %s', (_name, bytes) => {
        expect(inspectSound(bytes)).toBeNull();
    });
});
