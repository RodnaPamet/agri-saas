/**
 * What a clamd reply means, read off a real socket.
 *
 * `scanBuffer` had no test of its own: the suites above it mock the verdict,
 * so how a reply becomes a verdict was never asserted.
 */
import * as net from 'net';

const mockEnv = { AV_SCAN_MODE: 'strict', CLAMAV_HOST: '' };
jest.mock('@/env', () => ({ env: mockEnv }));

import { scanBuffer } from '@/lib/storage/av-scan';

let reply = '';
const server = net.createServer((socket) => {
    socket.on('error', () => undefined);
    // The stream ends with a zero length, which is when clamd answers.
    let seen = Buffer.alloc(0);
    socket.on('data', (d) => {
        seen = Buffer.concat([seen, Buffer.isBuffer(d) ? d : Buffer.from(d)]);
        if (seen.subarray(-4).equals(Buffer.alloc(4))) socket.end(`${reply}\0`);
    });
});

beforeAll(async () => {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    mockEnv.CLAMAV_HOST = `127.0.0.1:${(server.address() as net.AddressInfo).port}`;
});
afterAll(async () => {
    await new Promise((done) => server.close(done));
});

it.each([
    ['stream: OK', 'CLEAN'],
    ['stream: Test.Signature FOUND', 'INFECTED'],
    // A finding is a finding whatever its name is made of.
    ['stream: Test.TOKEN FOUND', 'INFECTED'],
    ['INSTREAM size limit exceeded. ERROR', 'ERROR'],
    ['', 'ERROR'],
])('%p is %s', async (text, status) => {
    reply = text;
    await expect(scanBuffer(Buffer.from('synthetic'))).resolves.toMatchObject({ status });
});
