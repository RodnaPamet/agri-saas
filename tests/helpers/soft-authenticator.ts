/**
 * A software passkey for tests (#3478): a P-256 key and just enough CBOR to
 * produce the WebAuthn responses a phone or browser would, so the passkey
 * suites exercise SimpleWebAuthn's REAL verification rather than a mock of
 * it. Nothing here is used outside tests.
 *
 * The CBOR encoder covers what an attestation object and a COSE key need —
 * small ints, negative ints, byte strings, text and maps — and nothing more.
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'crypto';

const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const sha256 = (b: Uint8Array): Buffer => createHash('sha256').update(b).digest();

function head(major: number, n: number): Buffer {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]);
    throw new Error('cbor: value too large for this encoder');
}

type Cbor = number | string | Uint8Array | Map<Cbor, Cbor>;

function cbor(v: Cbor): Buffer {
    if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
    if (typeof v === 'string') {
        const b = Buffer.from(v, 'utf8');
        return Buffer.concat([head(3, b.length), b]);
    }
    if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), Buffer.from(v)]);
    const parts: Buffer[] = [head(5, v.size)];
    for (const [k, val] of v) parts.push(cbor(k), cbor(val));
    return Buffer.concat(parts);
}

/** Flags: UP 0x01, UV 0x04, AT 0x40. */
export const FLAG_UP = 0x01;
export const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

export interface SoftPasskey {
    credentialId: Buffer;
    privateKey: KeyObject;
    cosePublicKey: Buffer;
    counter: number;
}

export function newSoftPasskey(): SoftPasskey {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    const cose = new Map<Cbor, Cbor>([
        [1, 2], // kty: EC2
        [3, -7], // alg: ES256
        [-1, 1], // crv: P-256
        [-2, Buffer.from(jwk.x, 'base64url')],
        [-3, Buffer.from(jwk.y, 'base64url')],
    ]);
    return { credentialId: randomBytes(16), privateKey, cosePublicKey: cbor(cose), counter: 0 };
}

function authData(rpID: string, flags: number, counter: number, attested?: SoftPasskey): Buffer {
    const parts: Buffer[] = [sha256(Buffer.from(rpID)), Buffer.from([flags]), Buffer.alloc(4)];
    parts[2]!.writeUInt32BE(counter);
    if (attested) {
        const len = Buffer.alloc(2);
        len.writeUInt16BE(attested.credentialId.length);
        parts.push(Buffer.alloc(16), len, attested.credentialId, attested.cosePublicKey);
    }
    return Buffer.concat(parts);
}

function clientData(type: string, challenge: string, origin: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
}

/** What `navigator.credentials.create` would return, as RegistrationResponseJSON. */
export function softRegistration(
    key: SoftPasskey,
    opts: { challenge: string; rpID: string; origin: string; flags?: number },
) {
    const flags = (opts.flags ?? FLAG_UP | FLAG_UV) | FLAG_AT;
    const attestationObject = cbor(
        new Map<Cbor, Cbor>([
            ['fmt', 'none'],
            ['attStmt', new Map()],
            ['authData', authData(opts.rpID, flags, key.counter, key)],
        ]),
    );
    const id = b64url(key.credentialId);
    return {
        id,
        rawId: id,
        type: 'public-key' as const,
        response: {
            clientDataJSON: b64url(clientData('webauthn.create', opts.challenge, opts.origin)),
            attestationObject: b64url(attestationObject),
            transports: ['internal'],
        },
        clientExtensionResults: {},
    };
}

/** What `navigator.credentials.get` would return, as AuthenticationResponseJSON. */
export function softAssertion(
    key: SoftPasskey,
    opts: { challenge: string; rpID: string; origin: string; flags?: number; userHandle?: string },
) {
    const data = authData(opts.rpID, opts.flags ?? FLAG_UP | FLAG_UV, key.counter);
    const client = clientData('webauthn.get', opts.challenge, opts.origin);
    const signature = sign('sha256', Buffer.concat([data, sha256(client)]), key.privateKey);
    const id = b64url(key.credentialId);
    return {
        id,
        rawId: id,
        type: 'public-key' as const,
        response: {
            clientDataJSON: b64url(client),
            authenticatorData: b64url(data),
            signature: b64url(signature),
            ...(opts.userHandle ? { userHandle: b64url(Buffer.from(opts.userHandle)) } : {}),
        },
        clientExtensionResults: {},
    };
}
