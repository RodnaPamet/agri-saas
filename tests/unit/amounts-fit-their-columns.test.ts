/**
 * An amount the API accepts must fit the column it is written to. A wider one
 * is refused by the database, which reaches the person as a 500 rather than as
 * a 400 naming the field.
 *
 * Each limit is read from the Prisma schema, so widening or narrowing a column
 * moves the expectation with it.
 */
import type { ZodType } from 'zod';
import { readPrismaSchema } from '../helpers/prisma-schema';
import {
    BlendLotsSchema, CreateBinSchema, CreateContractSchema, CreateCostEntrySchema, CreateGrainDeliverySchema,
    CreateYieldRecordSchema, UpdateBinSchema, UpdateContractSchema, UpdateCostEntrySchema, UpdateYieldRecordSchema,
} from '@/app-layer/schemas/grain.schemas';
import { AdjustSchema, CreateLotSchema, ReceiveSchema } from '@/app-layer/schemas/inventory.schemas';
import {
    CreateAssetMaintenanceSchema, CreateAssetSchema, CreateLogEntrySchema, UpdateAssetSchema, UpdateLogEntrySchema,
} from '@/lib/schemas';

const SCHEMA = readPrismaSchema();

/** The largest whole number `Model.column` holds. */
function columnMax(ref: string): number {
    const [model, column] = ref.split('.');
    const body = new RegExp(`^model ${model} \\{([\\s\\S]*?)^\\}`, 'm').exec(SCHEMA)?.[1] ?? '';
    const m = new RegExp(`^\\s*${column}\\s+Decimal\\??.*@db\\.Decimal\\((\\d+), (\\d+)\\)`, 'm').exec(body);
    if (!m) throw new Error(`${ref} is not a DECIMAL column`);
    return 10 ** (Number(m[1]) - Number(m[2])) - 1;
}

const cost = { category: 'FUEL', amount: 1, currency: 'EUR', incurredOn: '2026-08-01' };
const log = { type: 'HARVEST', title: 'Опис' };
const CASES: Array<[string, ZodType, (n: number) => unknown, string]> = [
    ['contract volume', CreateContractSchema, (n) => ({ counterparty: 'X', volumeTonnes: n }), 'Contract.volumeTonnes'],
    ['contract price', CreateContractSchema, (n) => ({ counterparty: 'X', pricePerTonne: n }), 'Contract.pricePerTonne'],
    ['contract volume, edited', UpdateContractSchema, (n) => ({ volumeTonnes: n }), 'Contract.volumeTonnes'],
    ['contract price, edited', UpdateContractSchema, (n) => ({ pricePerTonne: n }), 'Contract.pricePerTonne'],
    ['delivery', CreateGrainDeliverySchema, (n) => ({ contractId: 'c', deliveredAt: '2026-08-01', tonnes: n }), 'GrainDelivery.tonnes'],
    ['yield', CreateYieldRecordSchema, (n) => ({ commodity: 'wheat', grossTonnes: n }), 'YieldRecord.grossTonnes'],
    ['yield, edited', UpdateYieldRecordSchema, (n) => ({ grossTonnes: n }), 'YieldRecord.grossTonnes'],
    ['bin capacity', CreateBinSchema, (n) => ({ name: 'B', capacityTonnes: n }), 'Location.capacityTonnes'],
    ['bin capacity, edited', UpdateBinSchema, (n) => ({ capacityTonnes: n }), 'Location.capacityTonnes'],
    ['blend', BlendLotsSchema, (n) => ({ sourceLots: [{ lotId: 'l', quantity: n }], outputItemId: 'i' }), 'InventoryLot.quantityOnHand'],
    ['cost', CreateCostEntrySchema, (n) => ({ ...cost, amount: n }), 'CostEntry.amount'],
    ['cost, edited', UpdateCostEntrySchema, (n) => ({ amount: n }), 'CostEntry.amount'],
    ['cost per decare', CreateCostEntrySchema, (n) => ({ ...cost, amountPerDca: n }), 'CostEntry.amountPerDca'],
    ['pay per person', CreateCostEntrySchema, (n) => ({ ...cost, payrollAnnualPerPerson: n }), 'CostEntry.payrollAnnualPerPerson'],
    ['opening stock', CreateLotSchema, (n) => ({ itemId: 'i', lotCode: 'L', initialQuantity: n }), 'InventoryLot.quantityOnHand'],
    ['unit cost', CreateLotSchema, (n) => ({ itemId: 'i', lotCode: 'L', unitCostAmount: n }), 'InventoryLot.unitCostAmount'],
    ['receipt', ReceiveSchema, (n) => ({ quantity: n }), 'StockTransaction.quantityDelta'],
    ['adjustment up', AdjustSchema, (n) => ({ delta: n, reason: 'x' }), 'StockTransaction.quantityDelta'],
    ['adjustment down', AdjustSchema, (n) => ({ delta: -n, reason: 'x' }), 'StockTransaction.quantityDelta'],
    ['machine price', CreateAssetSchema, (n) => ({ name: 'M', type: 'TRACTOR', purchaseCost: n }), 'Asset.purchaseCost'],
    ['machine price, edited', UpdateAssetSchema, (n) => ({ purchaseCost: n }), 'Asset.purchaseCost'],
    ['repair cost', CreateAssetMaintenanceSchema, (n) => ({ kind: 'REPAIR', cost: n }), 'AssetMaintenance.cost'],
    ['repair meter', CreateAssetMaintenanceSchema, (n) => ({ kind: 'REPAIR', meterAtService: n }), 'AssetMaintenance.meterAtService'],
    ['next service meter', CreateAssetMaintenanceSchema, (n) => ({ kind: 'REPAIR', nextDueMeter: n }), 'AssetMaintenance.nextDueMeter'],
    ['journal cost', CreateLogEntrySchema, (n) => ({ ...log, costAmount: n }), 'LogEntry.costAmount'],
    ['journal cost, edited', UpdateLogEntrySchema, (n) => ({ costAmount: n }), 'LogEntry.costAmount'],
    ['journal quantity', CreateLogEntrySchema, (n) => ({ ...log, quantities: [{ measure: 'WEIGHT', value: n, unitId: 'u' }] }), 'LogQuantity.value'],
    ['harvested stock', CreateLogEntrySchema, (n) => ({ ...log, harvest: { itemId: 'i', quantity: n } }), 'InventoryLot.quantityOnHand'],
];

it.each(CASES)('%s: the column maximum is accepted and one more is refused', (_name, schema, body, ref) => {
    const max = columnMax(ref);
    const fits = schema.safeParse(body(max));
    expect(fits.error?.issues ?? []).toEqual([]);
    expect(schema.safeParse(body(max + 1)).success).toBe(false);
});
