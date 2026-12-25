/**
 * Synthetic sound containers for the dictation tests: valid headers around
 * zeros. No recording of anybody is in this repository, and none may be.
 */
function box(type: string, ...parts: Buffer[]): Buffer {
    const body = Buffer.concat(parts);
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + body.length, 0);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, body]);
}

function mvhd(seconds: number): Buffer {
    const b = Buffer.alloc(100);
    b.writeUInt32BE(1000, 12);
    b.writeUInt32BE(Math.round(seconds * 1000), 16);
    return box('mvhd', b);
}

function trak(handler: string): Buffer {
    const h = Buffer.alloc(24);
    h.write(handler, 8, 'latin1');
    return box('trak', box('mdia', box('hdlr', h)));
}

/** What an iPhone records: `M4A ` brand, the sound first, `moov` at the END. */
export function m4a(seconds: number, opts: { brand?: string; handlers?: string[]; pad?: number } = {}): Buffer {
    const { brand = 'M4A ', handlers = ['soun'], pad = 64 } = opts;
    return Buffer.concat([
        box('ftyp', Buffer.from(`${brand}\0\0\0\0${brand}`, 'latin1')),
        box('mdat', Buffer.alloc(pad)),
        box('moov', mvhd(seconds), ...handlers.map(trak)),
    ]);
}

/** 16-bit mono PCM. `declared` overrides the header's own length field. */
export function wav(seconds: number, opts: { rate?: number; declared?: number } = {}): Buffer {
    const rate = opts.rate ?? 8000;
    const data = Buffer.alloc(Math.round(seconds * rate * 2));
    const h = Buffer.alloc(44);
    h.write('RIFF', 0, 'latin1');
    h.writeUInt32LE(36 + data.length, 4);
    h.write('WAVEfmt ', 8, 'latin1');
    h.writeUInt32LE(16, 16);
    h.writeUInt16LE(1, 20);
    h.writeUInt16LE(1, 22);
    h.writeUInt32LE(rate, 24);
    h.writeUInt32LE(rate * 2, 28);
    h.writeUInt16LE(2, 32);
    h.writeUInt16LE(16, 34);
    h.write('data', 36, 'latin1');
    h.writeUInt32LE(opts.declared ?? data.length, 40);
    return Buffer.concat([h, data]);
}

export function flac(seconds: number): Buffer {
    const b = Buffer.alloc(64);
    b.write('fLaC', 0, 'latin1');
    b.writeUInt32BE(34, 4); // STREAMINFO, 34 bytes
    const rate = 16000;
    b[18] = rate >> 12;
    b[19] = (rate >> 4) & 0xff;
    b[20] = (rate & 0xf) << 4;
    b.writeUInt32BE(Math.round(seconds * rate), 22);
    return b;
}

function oggPage(granule: number, body: Buffer): Buffer {
    const h = Buffer.alloc(28);
    h.write('OggS', 0, 'latin1');
    h.writeBigInt64LE(BigInt(granule), 6);
    h[26] = 1;
    h[27] = body.length;
    return Buffer.concat([h, body]);
}

export function oggOpus(seconds: number): Buffer {
    const head = Buffer.alloc(19);
    head.write('OpusHead', 0, 'latin1');
    return Buffer.concat([oggPage(0, head), oggPage(Math.round(seconds * 48000), Buffer.alloc(40))]);
}

export function webm(codec = 'A_OPUS'): Buffer {
    return Buffer.concat([
        Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84]),
        Buffer.from(`webm..${codec}`, 'latin1'),
        Buffer.alloc(40),
    ]);
}

/** One MPEG-1 layer III frame header (64 kbit/s, 44.1 kHz) and zeros. */
export function mp3(bytes = 2000): Buffer {
    const b = Buffer.alloc(bytes);
    b.set([0xff, 0xfb, 0x50, 0xc0], 0);
    return b;
}
