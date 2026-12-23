/**
 * The evidence byte routes honour the two flags a custom role can switch off.
 *
 * `requirePermission` and the error wrapper are REAL; the context and the
 * usecase are doubles, so "was the usecase reached" is a direct reading of
 * whether the gate stopped the request.
 */
const getTenantCtx = jest.fn();
jest.mock('@/app-layer/context', () => ({
    ...jest.requireActual('@/app-layer/context'),
    getTenantCtx: (...a: unknown[]) => getTenantCtx(...a),
}));
const downloadEvidenceFile = jest.fn();
const uploadEvidenceFile = jest.fn();
jest.mock('@/app-layer/usecases/evidence', () => ({
    downloadEvidenceFile: (...a: unknown[]) => downloadEvidenceFile(...a),
    uploadEvidenceFile: (...a: unknown[]) => uploadEvidenceFile(...a),
}));
jest.mock('@/lib/audit', () => ({
    ...jest.requireActual('@/lib/audit'),
    appendAuditEntry: jest.fn().mockResolvedValue(undefined),
}));

import { Readable } from 'node:stream';
import { NextRequest } from 'next/server';
import { getPermissionsForRole } from '@/lib/permissions';
import { computePermissions } from '@/lib/tenant-context';
import { GET } from '@/app/api/t/[tenantSlug]/evidence/files/[fileId]/download/route';
import { POST } from '@/app/api/t/[tenantSlug]/evidence/uploads/route';

const BASE = 'https://app.example.test/api/t/acme/evidence';

function editorWith(evidence: Partial<{ upload: boolean; download: boolean }>) {
    const app = getPermissionsForRole('EDITOR');
    return {
        requestId: 'r', userId: 'u1', tenantId: 't1', role: 'EDITOR',
        permissions: computePermissions('EDITOR'),
        appPermissions: { ...app, evidence: { ...app.evidence, ...evidence } },
    };
}

const download = () =>
    GET(new NextRequest(`${BASE}/files/f1/download`), {
        params: Promise.resolve({ tenantSlug: 'acme', fileId: 'f1' }),
    });

function upload() {
    const form = new FormData();
    form.set('file', new File(['x'], 'a.txt', { type: 'text/plain' }));
    return POST(
        new NextRequest(`${BASE}/uploads`, {
            method: 'POST', body: form, headers: { 'content-length': '200' },
        }),
        { params: Promise.resolve({ tenantSlug: 'acme' }) },
    );
}

beforeEach(() => {
    jest.clearAllMocks();
    downloadEvidenceFile.mockImplementation(async () => ({
        mode: 'stream', stream: Readable.from([Buffer.from('x')]),
        originalName: 'a.txt', mimeType: 'text/plain', sizeBytes: 1, sha256: 's',
    }));
    uploadEvidenceFile.mockResolvedValue({ id: 'e1' });
});

it('an EDITOR downloads and uploads', async () => {
    getTenantCtx.mockResolvedValue(editorWith({}));
    expect((await download()).status).toBe(200);
    expect((await upload()).status).toBe(201);
    expect(downloadEvidenceFile).toHaveBeenCalledWith(expect.anything(), 'f1');
});

it('a role with evidence.download off is refused before the file is looked up', async () => {
    getTenantCtx.mockResolvedValue(editorWith({ download: false }));
    expect((await download()).status).toBe(403);
    expect(downloadEvidenceFile).not.toHaveBeenCalled();
});

it('a role with evidence.upload off is refused before the file is read', async () => {
    getTenantCtx.mockResolvedValue(editorWith({ upload: false }));
    expect((await upload()).status).toBe(403);
    expect(uploadEvidenceFile).not.toHaveBeenCalled();
});
