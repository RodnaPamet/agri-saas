/**
 * What a posted sound is, read from its bytes.
 *
 * The caller's Content-Type decides nothing. The list is what Google documents
 * for auto-decoding: MP4/M4A (what an iPhone records), WAV, FLAC, MP3, and Opus
 * in OGG or WEBM. A video is refused although its sound would decode, because
 * nobody dictates a video and the picture would leave the farm with it.
 *
 * `seconds` is what the header says, or null when it carries no length (a
 * recorder that streams, and every MP3 and WEBM here). It is a courtesy, so a
 * long recording is refused before it is sent; the header is written by the
 * caller, so nothing about money rests on it.
 *
 * @module lib/speech/audio-container
 */
export interface SoundInfo {
    container: 'mp4' | 'wav' | 'flac' | 'ogg' | 'webm' | 'mp3';
    mimeType: string;
    seconds: number | null;
}

const length = (units: number, perSecond: number): number | null =>
    units > 0 && perSecond > 0 ? units / perSecond : null;

/** The ISO boxes directly inside `buf`. Stops at the first one that does not fit. */
function boxes(buf: Buffer): { type: string; body: Buffer }[] {
    const out: { type: string; body: Buffer }[] = [];
    let at = 0;
    while (at + 8 <= buf.length) {
        let size = buf.readUInt32BE(at);
        let head = 8;
        if (size === 1) {
            if (at + 16 > buf.length) break;
            size = Number(buf.readBigUInt64BE(at + 8));
            head = 16;
        } else if (size === 0) {
            size = buf.length - at; // "to the end of the file"
        }
        if (size < head || at + size > buf.length) break;
        out.push({ type: buf.toString('latin1', at + 4, at + 8), body: buf.subarray(at + head, at + size) });
        at += size;
    }
    return out;
}

function mp4(buf: Buffer): SoundInfo | null {
    // `moov` is usually LAST: a recorder writes it when it stops.
    const inside = boxes(boxes(buf).find((b) => b.type === 'moov')?.body ?? Buffer.alloc(0));
    const handlers = inside
        .filter((b) => b.type === 'trak')
        .flatMap((t) => boxes(t.body).filter((b) => b.type === 'mdia'))
        .flatMap((m) => boxes(m.body).filter((b) => b.type === 'hdlr'))
        .map((h) => h.body.toString('latin1', 8, 12));
    if (!handlers.includes('soun') || handlers.includes('vide')) return null;

    const head = inside.find((b) => b.type === 'mvhd')?.body;
    let seconds: number | null = null;
    if (head && head[0] === 0 && head.length >= 20) {
        const units = head.readUInt32BE(16);
        seconds = units === 0xffffffff ? null : length(units, head.readUInt32BE(12));
    } else if (head && head[0] === 1 && head.length >= 32) {
        seconds = length(Number(head.readBigUInt64BE(24)), head.readUInt32BE(20));
    }
    return { container: 'mp4', mimeType: 'audio/mp4', seconds };
}

function wav(buf: Buffer): SoundInfo | null {
    let at = 12;
    let bytesPerSecond = 0;
    while (at + 8 <= buf.length) {
        const type = buf.toString('latin1', at, at + 4);
        const size = buf.readUInt32LE(at + 4);
        if (type === 'fmt ' && at + 20 <= buf.length) bytesPerSecond = buf.readUInt32LE(at + 16);
        if (type === 'data') {
            if (!bytesPerSecond) return null;
            // The bytes that ARRIVED. A recorder that streams writes 0 or
            // 0xFFFFFFFF in the size field, and a caller could write anything.
            return {
                container: 'wav',
                mimeType: 'audio/wav',
                seconds: length(buf.length - at - 8, bytesPerSecond),
            };
        }
        at += 8 + size + (size % 2);
    }
    return null;
}

function flac(buf: Buffer): SoundInfo | null {
    if (buf.length < 42 || (buf[4] & 0x7f) !== 0) return null; // STREAMINFO is always first
    const rate = (buf[18] << 12) | (buf[19] << 4) | (buf[20] >> 4);
    const samples = (buf[21] & 0x0f) * 2 ** 32 + buf.readUInt32BE(22);
    return { container: 'flac', mimeType: 'audio/flac', seconds: length(samples, rate) };
}

function ogg(buf: Buffer): SoundInfo | null {
    const head = buf.subarray(0, 128).indexOf('OpusHead', 0, 'latin1');
    if (head < 0 || head + 12 > buf.length) return null;
    const last = buf.lastIndexOf('OggS', buf.length, 'latin1');
    // Opus in OGG always counts at 48 kHz, plus a lead-in that is not played.
    const units = last + 14 <= buf.length ? Number(buf.readBigInt64LE(last + 6)) - buf.readUInt16LE(head + 10) : 0;
    return { container: 'ogg', mimeType: 'audio/ogg', seconds: length(units, 48_000) };
}

function webm(buf: Buffer): SoundInfo | null {
    // The track list is at the front. Only there: two or three letters turn up
    // by chance in a megabyte of sound.
    const front = buf.toString('latin1', 0, 4096);
    if (!front.includes('A_OPUS') || /V_(VP8|VP9|AV1|MPEG|MS|THEORA|UNCOMPRESSED)/.test(front)) return null;
    return { container: 'webm', mimeType: 'audio/webm', seconds: null };
}

function mp3(buf: Buffer): SoundInfo | null {
    let at = 0;
    if (buf.toString('latin1', 0, 3) === 'ID3') {
        // A tag's length is written seven bits to the byte.
        at = 10 + ((buf[6] & 0x7f) << 21) + ((buf[7] & 0x7f) << 14) + ((buf[8] & 0x7f) << 7) + (buf[9] & 0x7f);
    }
    if (at + 4 > buf.length) return null;
    const [sync, kind, rates] = buf.subarray(at, at + 3);
    const isLayer3 = sync === 0xff && (kind & 0xe0) === 0xe0 && (kind & 0x18) !== 0x08 && (kind & 0x06) === 0x02;
    const ratesValid = (rates & 0xf0) !== 0 && (rates & 0xf0) !== 0xf0 && (rates & 0x0c) !== 0x0c;
    return isLayer3 && ratesValid ? { container: 'mp3', mimeType: 'audio/mpeg', seconds: null } : null;
}

/** Null when it is not a sound we accept. */
export function inspectSound(bytes: Uint8Array): SoundInfo | null {
    const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (buf.length < 12) return null;
    const magic = buf.toString('latin1', 0, 4);
    if (buf.toString('latin1', 4, 8) === 'ftyp') return mp4(buf);
    if (magic === 'RIFF' && buf.toString('latin1', 8, 12) === 'WAVE') return wav(buf);
    if (magic === 'fLaC') return flac(buf);
    if (magic === 'OggS') return ogg(buf);
    if (buf.readUInt32BE(0) === 0x1a45dfa3) return webm(buf);
    return mp3(buf);
}
