-- Erasing a deleted farm (owner decision 2026-12-23): its records go for good
-- 30 days after `Tenant.deletedAt`. Additive: new nullable columns, one enum
-- value, two CHECKs no existing row can break, and a narrower refusal in four
-- existing trigger functions. The previous image runs unchanged on this
-- schema, so there is no inverse script in deploy/rollback.

-- ── 1. Progress and result, on the farm's own row ────────────────────
ALTER TABLE "Tenant"
    ADD COLUMN "erasureStartedAt"     TIMESTAMP(3),
    ADD COLUMN "erasedAt"             TIMESTAMP(3),
    ADD COLUMN "erasureAttempts"      INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "erasureLastAttemptAt" TIMESTAMP(3),
    ADD COLUMN "erasureBlockedReason" TEXT;

-- An erasure runs in many short transactions, so between the first and the
-- last the farm is part-way gone. Restoring it then would hand people a farm
-- with holes in it; the database refuses to clear `deletedAt` once it began.
ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_erasure_requires_deletion"
    CHECK (("erasureStartedAt" IS NULL AND "erasedAt" IS NULL) OR "deletedAt" IS NOT NULL);

-- An erased farm holds no key, and cannot be given a new one: the lazy key
-- backfill (`ensureTenantDek`) would otherwise mint one on the first request
-- that names this farm.
ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_erased_has_no_key"
    CHECK ("erasedAt" IS NULL OR ("encryptedDek" IS NULL AND "previousEncryptedDek" IS NULL));

ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'FARM_ERASED';

-- ── 2. The one exception to four refusals ────────────────────────────
-- Three tables refuse every DELETE (the audit log, the stock ledger, the lot
-- genealogy) and one refuses to lose a farm's last owner. All four protect a
-- farm that EXISTS. The exception is as narrow as it can be stated: a
-- transaction that names this farm, for a farm deleted at least 30 days ago
-- whose erasure has begun, and never for the request role. UPDATE stays
-- refused for everybody. The 30 days are a floor held here as well as in
-- `FARM_RETENTION_DAYS`, so a mistake in the code cannot shorten them.
CREATE OR REPLACE FUNCTION farm_erasure_permits(farm_id TEXT)
RETURNS BOOLEAN AS $$
    SELECT farm_id IS NOT NULL
       AND current_setting('app.farm_erasure_tenant_id', true) = farm_id
       AND current_setting('role', true) IS DISTINCT FROM 'app_user'
       AND EXISTS (
           SELECT 1 FROM "Tenant" t
            WHERE t."id" = farm_id
              AND t."erasureStartedAt" IS NOT NULL
              AND t."deletedAt" <= (now() AT TIME ZONE 'UTC') - INTERVAL '30 days'
       );
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION audit_log_immutable_guard()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF farm_erasure_permits(OLD."tenantId") THEN
            RETURN OLD;
        END IF;
    END IF;
    RAISE EXCEPTION
        'IMMUTABLE_AUDIT_LOG: % operations on "AuditLog" are forbidden. '
        'Audit log entries are append-only and cannot be modified or removed.',
        TG_OP
    USING ERRCODE = 'restrict_violation';
    RETURN NULL; -- never reached
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION stock_transaction_immutable_guard()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF farm_erasure_permits(OLD."tenantId") THEN
            RETURN OLD;
        END IF;
    END IF;
    RAISE EXCEPTION
        'IMMUTABLE_STOCK_LEDGER: % operations on "StockTransaction" are forbidden. '
        'The stock ledger is append-only; post a reversing/ADJUSTMENT entry instead.',
        TG_OP
    USING ERRCODE = 'restrict_violation';
    RETURN NULL; -- never reached
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION lot_link_immutable_guard()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF farm_erasure_permits(OLD."tenantId") THEN
            RETURN OLD;
        END IF;
    END IF;
    RAISE EXCEPTION
        'IMMUTABLE_LOT_GENEALOGY: % operations on "LotLink" are forbidden. '
        'Lot genealogy edges are append-only provenance records.',
        TG_OP
    USING ERRCODE = 'restrict_violation';
    RETURN NULL; -- never reached
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION check_not_last_owner()
RETURNS TRIGGER AS $$
DECLARE
    owner_count INT;
    affected_tenant TEXT;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        -- Care only about OWNER being demoted or deactivated.
        IF OLD.role = 'OWNER' AND OLD.status = 'ACTIVE'
           AND (NEW.role != 'OWNER' OR NEW.status != 'ACTIVE') THEN
            affected_tenant := OLD."tenantId";
        ELSE
            RETURN NEW;
        END IF;
    ELSIF TG_OP = 'DELETE' THEN
        IF OLD.role = 'OWNER' AND OLD.status = 'ACTIVE' THEN
            -- A farm being erased needs no owner.
            IF farm_erasure_permits(OLD."tenantId") THEN
                RETURN OLD;
            END IF;
            affected_tenant := OLD."tenantId";
        ELSE
            RETURN OLD;
        END IF;
    END IF;

    SELECT COUNT(*) INTO owner_count
    FROM "TenantMembership"
    WHERE "tenantId" = affected_tenant
      AND "role" = 'OWNER'
      AND "status" = 'ACTIVE'
      AND "id" != OLD."id";

    IF owner_count < 1 THEN
        RAISE EXCEPTION 'LAST_OWNER_GUARD: tenant % would have zero active OWNERs', affected_tenant
            USING ERRCODE = 'P0001';
    END IF;

    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$ LANGUAGE plpgsql;
