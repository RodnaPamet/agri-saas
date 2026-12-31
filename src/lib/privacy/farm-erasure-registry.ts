/**
 * What erasing a deleted farm does to every column that names a farm (owner
 * decision 2026-12-23: a deleted farm's data goes for good after 30 days).
 *
 * One record is kept, by his decision of 2026-12-24: the plant-protection
 * diary, for three years. Its ROWS are deleted here like all others; what stays
 * is the document printed from them first (`usecases/farm-diary-archive.ts`).
 *
 * The rule is DELETE. `farm-erasure-registry-complete` derives the population
 * from the Prisma DMMF, so a new model that names a farm fails CI until it is
 * listed here, and an entry that names nothing fails too. A model is listed,
 * rather than swept up by a wildcard, because three questions have no general
 * answer: whether the row is also somebody else's, whether it belongs to a
 * person who still uses the product, and whether deleting it signs them out.
 *
 * The ORDER of deletion is not here. It is read from the database's own
 * foreign keys at run time (`orderForDeletion`), so a new reference cannot
 * leave a hand-written order wrong.
 */

/** Rows deleted outright, by their `tenantId`. */
export const FARM_DELETE_GROUPS: readonly { readonly what: string; readonly models: readonly string[] }[] = [
    {
        what: 'Land, crops and field work: the farm\'s own record of its fields. The rows of the '
            + 'plant-protection diary are among them; the diary itself has been printed and '
            + 'saved in FarmDiaryArchive before any of them goes.',
        models: [
            'Location', 'Parcel', 'ParcelCropSeason', 'ParcelIndexReading', 'ParcelComment',
            'ParcelWeedObservation', 'ParcelSoilAnalysis', 'ParcelNdviMonth', 'OperationParcel', 'LandscapeFeature',
            'LandscapeFeatureScan', 'FarmMarker', 'EpordNotice', 'WeatherObservation', 'DataStream',
            'DataStreamReading', 'AgroSignal', 'CropType', 'CropVariety', 'Season', 'CropPlan',
            'Planting', 'CropYieldForecast', 'LogEntry', 'LogQuantity', 'LogLocation', 'LogEquipment', 'LogEntryFile',
            'LogPlanting', 'TreatmentGroup', 'TreatmentCorrection', 'YieldRecord',
        ],
    },
    {
        what: 'Rent and ownership. Names third parties (lessors, owners, heirs), which is one more '
            + 'reason not to keep them once the farm that dealt with them is gone.',
        models: [
            'ParcelLease', 'LeasePayment', 'LandOwner', 'LandOwnerShare', 'LandOwnerHeir',
            'LandProperty', 'LeaseProperty', 'RentProducePrice', 'OwnerRentPayout', 'Art70Filing',
        ],
    },
    {
        what: 'Stock, money, contracts and machines. The stock ledger and the lot genealogy refuse '
            + 'every other DELETE; the migration opens them to this one.',
        models: [
            'Item', 'InventoryLot', 'LotDocument', 'StockTransaction', 'LotLink', 'Contract', 'GrainDelivery',
            'CostEntry', 'CostEntryAllocationParcel', 'Asset', 'AssetMaintenance', 'AssetKeySequence',
            'MachineTracker', 'MachinePosition', 'MachineWorkedDay', 'MachineAreaState',
            'MachineGeofenceState', 'MachineTelematicsLink', 'WorkedParcel',
        ],
    },
    {
        what: 'Tasks, documents, evidence and the farm\'s own articles. A FileRecord goes only after '
            + 'its stored object has gone; the usecase handles that model itself.',
        models: [
            'Task', 'TaskKeySequence', 'TaskLink', 'TaskComment', 'TaskWatcher', 'TaskTemplate',
            'IdempotentRequest',
            'TaskAsset', 'FileRecord', 'Evidence', 'EvidenceReview', 'FarmDocument',
            'TenantDocumentSettings', 'KnowledgeArticle', 'KnowledgeArticleVersion',
            'KnowledgeAcknowledgement', 'KnowledgeChunk', 'ReminderHistory', 'ComplianceSnapshot',
        ],
    },
    {
        what: 'Who may enter the farm and how. Memberships go with it, the last owner included: a '
            + 'farm that no longer exists needs none. The people keep their accounts.',
        models: [
            'TenantMembership', 'TenantInvite', 'TenantCustomRole', 'TenantApiKey', 'TenantScimToken',
            'TenantIdentityProvider', 'TenantEntraGroupMapping', 'ScimGroup', 'UserIdentityLink',
            'TenantSecuritySettings', 'UserMfaEnrollment',
        ],
    },
    {
        what: 'Settings, identity and the public page. The page itself (`PublicFarmProfile`) carries '
            + 'no farm id and is withdrawn through the brand before the brand is deleted.',
        models: [
            'TenantModuleSettings', 'TenantOnboarding', 'TenantNotificationSettings',
            'UserNotificationPreference', 'UserInterest', 'FarmProfile', 'FarmIdentityClaim', 'FarmClaimRegisterEntry', 'FarmBrand',
        ],
    },
    {
        what: 'Assistant, notifications and usage for this farm. A phone\'s push registration is '
            + 'stored per farm and renewed at every launch, so a person with another farm is '
            + 'registered there; deleting this one signs nobody out.',
        models: [
            'AssistantConversation', 'AssistantTurn', 'AssistantStageTiming', 'AiUsageEvent',
            'Notification', 'NotificationOutbox', 'PushSubscription', 'UsageEvent',
        ],
    },
    {
        what: 'Connections to other services and what came through them.',
        models: [
            'GoogleOAuthState', 'IntegrationConnection', 'IntegrationExecution',
            'IntegrationWebhookEvent', 'IntegrationSyncMapping',
        ],
    },
    {
        what: 'Billing state. No invoice is stored here: invoices exist only at Stripe, which keeps '
            + 'them. A farm with a live subscription is not erased at all until it is cancelled.',
        models: ['BillingAccount', 'BillingEvent'],
    },
    {
        what: 'The farm\'s own hash chain. Each farm has a separate chain, so removing the whole of '
            + 'one leaves no other chain to verify differently; removing part of one is what the '
            + 'trigger still refuses. What remains is one FARM_ERASED entry in the platform chain.',
        models: ['AuditLog'],
    },
];

export const FARM_DELETE_MODELS: readonly string[] = FARM_DELETE_GROUPS.flatMap((g) => g.models);

/**
 *  - `DELETE_OWN`  the farm is named by another column; its rows are deleted.
 *  - `CLEAR`       the row is a person's, or the public's: the farm's id is NULLed.
 *  - `STRIP`       the row is also the counterparty's: contact and free text go,
 *                  the row stays while a counterparty that still exists needs it.
 *  - `REVOKE`      a session this farm opened is ended, and its row kept.
 */
export type FarmColumnAction = 'DELETE_OWN' | 'CLEAR' | 'STRIP' | 'REVOKE';

export interface FarmColumnException {
    readonly model: string;
    readonly column: string;
    readonly action: FarmColumnAction;
    readonly reason: string;
}

/** Every farm-naming column that is not a plain "delete the rows". */
export const FARM_COLUMN_EXCEPTIONS: readonly FarmColumnException[] = [
    {
        model: 'UserSession', column: 'tenantId', action: 'CLEAR',
        reason: 'A session is the PERSON\'s, and it covers every farm they belong to; the column only '
            + 'records where they signed in. Deleting the row would do harm twice: a missing row reads '
            + 'as not revoked, and a phone\'s refresh tokens cascade away with it, which signs them out.',
    },
    {
        model: 'UserSession', column: 'ssoTenantId', action: 'REVOKE',
        reason: 'A session opened by this farm\'s own identity provider lives only while the farm does. '
            + 'It is revoked and the row kept, id included, because a missing row or a cleared origin '
            + 'would turn a session that must end into an ordinary one.',
    },
    {
        model: 'NativeRefreshToken', column: 'tenantId', action: 'CLEAR',
        reason: 'The phone\'s credential for the session above. Deleting it signs a person out of the '
            + 'farms they still have; the token is stored only as a hash and expires by itself.',
    },
    {
        model: 'NativeAuthCode', column: 'tenantId', action: 'CLEAR',
        reason: 'A sign-in code that lives for seconds and hangs from a session that stays. It names '
            + 'the farm for no other purpose than the session does, so it follows the session.',
    },
    {
        model: 'ExchangeListing', column: 'sellerTenantId', action: 'STRIP',
        reason: 'Another farm may have answered it, and its thread hangs from this row with a cascade. '
            + 'Deleted when nobody else is in it; otherwise withdrawn, with the seller\'s name, contact '
            + 'and description cleared. The coordinates are the region\'s centre, not the farm\'s.',
    },
    {
        model: 'ExchangeInquiry', column: 'inquirerTenantId', action: 'STRIP',
        reason: 'The seller received it. The contact is cleared and the row stays on their listing, the '
            + 'way erasing an account treats it; it goes when the seller\'s farm is erased too.',
    },
    {
        model: 'ExchangeThread', column: 'inquirerTenantId', action: 'STRIP',
        reason: 'The seller is the other half of this conversation. It is closed and stays readable to '
            + 'them, pointing at a farm with no name; it goes when the seller\'s farm is erased too.',
    },
    {
        model: 'ExchangeMessage', column: 'senderTenantId', action: 'STRIP',
        reason: 'A message delivered to somebody else is part of their correspondence, the rule account '
            + 'erasure already follows. The body is under the platform key, so it stays readable after '
            + 'the farm\'s key is destroyed, and it goes with its thread.',
    },
    {
        model: 'ExchangeThreadRead', column: 'tenantId', action: 'DELETE_OWN',
        reason: 'How far this farm\'s people had read. The counterparty\'s own rows carry their farm\'s '
            + 'id and are untouched.',
    },
    {
        model: 'ExchangeBlock', column: 'sellerTenantId', action: 'DELETE_OWN',
        reason: 'This farm\'s refusals to deal with a person. With no farm left to protect, all the row '
            + 'would keep is a mark against somebody.',
    },
    {
        model: 'InsuranceLead', column: 'inquirerTenantId', action: 'DELETE_OWN',
        reason: 'The farm\'s own quote request with its contact details. Nobody else holds this row; an '
            + 'insurer who was sent it has their own copy.',
    },
    {
        model: 'PromotionLead', column: 'inquirerTenantId', action: 'DELETE_OWN',
        reason: 'The farm\'s own offer request. Its text is under the FARM\'s key, so it would be '
            + 'unreadable to everybody the moment that key is destroyed.',
    },
    {
        model: 'ChannelPost', column: 'authorTenantId', action: 'CLEAR',
        reason: 'A post is its author\'s, in a public channel other people answered. Only the farm they '
            + 'wrote as is removed, so the post stops naming it. Account erasure does the same.',
    },
    {
        model: 'ConversationParticipant', column: 'farmTenantId', action: 'CLEAR',
        reason: 'A direct conversation is between two people. The farm one of them wrote as is only a '
            + 'label shown to the other, and that label is what goes.',
    },
    {
        model: 'ReferralAttribution', column: 'farmTenantId', action: 'CLEAR',
        reason: 'That an invitation brought a person here is the inviter\'s record. The link to the farm '
            + 'they founded goes; the count the inviter sees stays true.',
    },
];

/** Tables no column ties to a farm, kept on purpose. Recorded, not enforced. */
export const FARM_ERASURE_KEPT_WITHOUT_FARM_COLUMN: Readonly<Record<string, string>> = {
    ContentReport: 'DSA notices and their saved copies, decisions and statements of reasons are a legal '
        + 'record with six years of their own (`dsa-record-retention`).',
    FarmDiaryArchive: 'The plant-protection diary as one encrypted document, kept three years after the '
        + 'farm was deleted and then removed by the same daily job.',
    OrgAuditLog: 'The organisation\'s own chain. It records that a farm existed under it; rewriting one '
        + 'entry breaks every later one.',
    PlatformAuditLog: 'The platform\'s chain, where this erasure itself is recorded by id and counts.',
    ReferralLead: 'A request for a call from somebody who had no farm yet; it goes after its own 180 days.',
};

/** One foreign key between two tables: rows of `child` point at `parent`. */
export interface TableEdge {
    readonly child: string;
    readonly parent: string;
    /** ON DELETE SET NULL: deleting the parent first works, but rewrites the child. */
    readonly soft: boolean;
}

/**
 * Children before parents, for the given tables.
 *
 * A soft edge is honoured too: SET NULL is an UPDATE on the child, which the
 * stock ledger refuses. It gives way only when nothing else can move, which is
 * the one real cycle (an article and its current version). A cycle of hard
 * edges has no order at all, so it throws rather than guess.
 */
export function orderForDeletion(tables: readonly string[], edges: readonly TableEdge[]): string[] {
    const left = new Set([...tables].sort());
    const out: string[] = [];
    while (left.size > 0) {
        const blocked = (t: string, honourSoft: boolean) => edges.some(
            (e) => e.parent === t && e.child !== t && left.has(e.child) && (honourSoft || !e.soft),
        );
        const next = [...left].find((t) => !blocked(t, true)) ?? [...left].find((t) => !blocked(t, false));
        if (!next) throw new Error(`farm erasure: no deletion order for ${[...left].join(', ')}`);
        left.delete(next);
        out.push(next);
    }
    return out;
}
