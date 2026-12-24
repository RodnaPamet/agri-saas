/**
 * The `Idempotency-Key` header must reach the usecase on every route that
 * records money or stock. It is a trailing optional argument, so a route that
 * stops passing it still typechecks.
 */
import { NextRequest } from 'next/server';

const calls: Record<string, jest.Mock> = {
    recordLeasePayment: jest.fn(), createGrainDelivery: jest.fn(), createContract: jest.fn(),
    blendLots: jest.fn(), createLot: jest.fn(), receiveStock: jest.fn(), adjustStock: jest.fn(), receiveDelivery: jest.fn(),
};
const stub = (...names: string[]) =>
    Object.fromEntries(names.map((n) => [n, (...a: unknown[]) => calls[n](...a)]));

jest.mock('@/app-layer/context', () => ({
    getTenantCtx: async () => ({ tenantId: 't-1', userId: 'u-1', permissions: {} }),
}));
jest.mock('@/app-layer/usecases/modules', () => ({ assertModuleEnabled: jest.fn() }));
jest.mock('@/app-layer/usecases/lease-payment', () => stub('recordLeasePayment'));
jest.mock('@/app-layer/usecases/grain-delivery', () => stub('createGrainDelivery'));
jest.mock('@/app-layer/usecases/contract', () => stub('createContract'));
jest.mock('@/app-layer/usecases/grain-blend', () => stub('blendLots'));
jest.mock('@/app-layer/usecases/stock-receipt', () => stub('receiveDelivery'));
jest.mock('@/app-layer/usecases/inventory', () => stub('createLot', 'receiveStock', 'adjustStock'));

import { POST as payment } from '@/app/api/t/[tenantSlug]/leases/[leaseId]/payments/route';
import { POST as delivery } from '@/app/api/t/[tenantSlug]/grain/contracts/[contractId]/deliveries/route';
import { POST as contract } from '@/app/api/t/[tenantSlug]/grain/contracts/route';
import { POST as blend } from '@/app/api/t/[tenantSlug]/grain/blend/route';
import { POST as lot } from '@/app/api/t/[tenantSlug]/inventory/lots/route';
import { POST as receipt } from '@/app/api/t/[tenantSlug]/inventory/receipts/route';
import { POST as receive } from '@/app/api/t/[tenantSlug]/inventory/lots/[lotId]/receive/route';
import { POST as adjust } from '@/app/api/t/[tenantSlug]/inventory/lots/[lotId]/adjust/route';

type Handler = (req: NextRequest, args: never) => Promise<Response>;
const ROUTES: Array<[string, Handler, Record<string, string>, unknown]> = [
    ['recordLeasePayment', payment as Handler, { leaseId: 'l-1' }, { seasonYear: 2026, amountPaid: 5 }],
    ['createGrainDelivery', delivery as Handler, { contractId: 'c-1' }, { contractId: 'c-1', tonnes: 5, deliveredAt: '2026-08-01T00:00:00.000Z' }],
    ['createContract', contract as Handler, {}, { counterparty: 'Синт Купувач' }],
    ['blendLots', blend as Handler, {}, { sourceLots: [{ lotId: 'a', quantity: 1 }], outputItemId: 'i-1' }],
    ['createLot', lot as Handler, {}, { itemId: 'i-1', lotCode: 'L-1' }],
    ['receiveDelivery', receipt as Handler, {}, { itemId: 'i-1', quantity: 5 }],
    ['receiveStock', receive as Handler, { lotId: 'l-1' }, { quantity: 5 }],
    ['adjustStock', adjust as Handler, { lotId: 'l-1' }, { delta: -5, reason: 'Опис' }],
];

const send = (handler: Handler, params: Record<string, string>, body: unknown, key?: string) =>
    handler(
        new NextRequest('http://localhost/api/t/farm/x', {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...(key === undefined ? {} : { 'Idempotency-Key': key }) },
            body: JSON.stringify(body),
        }),
        { params: Promise.resolve({ tenantSlug: 'farm', ...params }) } as never,
    );

beforeEach(() => {
    for (const fn of Object.values(calls)) fn.mockReset().mockResolvedValue({ id: 'x' });
});

describe.each(ROUTES)('%s', (name, handler, params, body) => {
    it('is given the key, and null when there is none', async () => {
        expect((await send(handler, params, body, 'key-1')).status).toBeLessThan(300);
        expect(calls[name].mock.calls[0].at(-1)).toBe('key-1');
        expect((await send(handler, params, body)).status).toBeLessThan(300);
        expect(calls[name].mock.calls[1].at(-1)).toBeNull();
    });

    it('is not reached with a key that is not usable', async () => {
        const res = await send(handler, params, body, 'x'.repeat(129));
        expect(res.status).toBe(400);
        expect(calls[name]).not.toHaveBeenCalled();
    });
});
