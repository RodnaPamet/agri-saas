/**
 * `PATCH …/field-operations/{taskId}/parcels/{lineId}` — when the work was done.
 *
 * A mark made with no signal is sent hours or days later. The time it reached
 * the server used to become the time of the work, which dates the БАБХ diary
 * and decides which harvest the applied lot is linked to. How far the device's
 * clock is believed: `harvest-lineage-corrections.test.ts`.
 */
jest.mock('@/app-layer/context', () => ({
    getTenantCtx: jest.fn().mockResolvedValue({ tenantId: 't1', userId: 'u1' }),
}));
const mockMark = jest.fn().mockResolvedValue({ id: 'line-1' });
jest.mock('@/app-layer/usecases/field-operation', () => ({
    markOperationParcel: (...a: unknown[]) => mockMark(...a),
}));

import { NextRequest } from 'next/server';
import { PATCH } from '@/app/api/t/[tenantSlug]/field-operations/[taskId]/parcels/[lineId]/route';

const send = (body: unknown) =>
    PATCH(
        new NextRequest('http://localhost/api/t/acme/field-operations/task-1/parcels/line-1', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        }),
        { params: Promise.resolve({ tenantSlug: 'acme', taskId: 'task-1', lineId: 'line-1' }) },
    );
const options = () => mockMark.mock.calls[0][6];

beforeEach(() => mockMark.mockClear());

it('passes on the time the device gives, as a claim the usecase checks', async () => {
    const res = await send({ status: 'DONE', occurredAt: '2026-08-03T06:30:00.000Z' });
    expect(res.status).toBe(200);
    // Never `occurredAt`: that is a day a person stated, and it is not bounded.
    expect(options()).toEqual({ claimedAt: new Date('2026-08-03T06:30:00.000Z') });
});

it('leaves the time to the usecase when none is sent, or the line is not done', async () => {
    await send({ status: 'DONE' });
    expect(options()).toBeUndefined();
    mockMark.mockClear();
    await send({ status: 'PENDING', occurredAt: '2026-08-03T06:30:00.000Z' });
    expect(options()).toBeUndefined();
});

it('refuses a time it cannot read', async () => {
    expect((await send({ status: 'DONE', occurredAt: 'yesterday' })).status).toBe(400);
    expect(mockMark).not.toHaveBeenCalled();
});
