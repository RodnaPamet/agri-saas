-- The registered names of companies, from the Търговски регистър's open data
-- (OD21, #3862), and the one found for each waiting ЕИК claim. Additive.
--
-- The first is bypass-only: read on the privileged path, written by an operator
-- command. The second belongs to the claim's farm, like the claim.
CREATE TABLE "RegisteredCompany" (
    "eik"       TEXT NOT NULL,
    "name"      TEXT NOT NULL,
    "legalForm" TEXT NOT NULL,
    "status"    TEXT,
    "asOf"      DATE NOT NULL,

    CONSTRAINT "RegisteredCompany_pkey" PRIMARY KEY ("eik"),
    CONSTRAINT "RegisteredCompany_eik_nine_digits" CHECK ("eik" ~ '^[0-9]{9}$'),
    -- A sole trader, and partnerships named after their partners. The importer
    -- keeps a list of what may enter; this is the last line behind it.
    CONSTRAINT "RegisteredCompany_no_person_named_forms" CHECK ("legalForm" NOT IN ('ET', 'SD', 'KD', 'KDA'))
);

CREATE TABLE "FarmClaimRegisterEntry" (
    "id"       TEXT NOT NULL,
    "claimId"  TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "eikHash"  TEXT NOT NULL,
    "name"     TEXT NOT NULL,
    "closed"   BOOLEAN NOT NULL,
    "asOf"     DATE NOT NULL,

    CONSTRAINT "FarmClaimRegisterEntry_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "FarmClaimRegisterEntry_claimId_fkey" FOREIGN KEY ("claimId")
        REFERENCES "FarmIdentityClaim"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "FarmClaimRegisterEntry_claimId_key" ON "FarmClaimRegisterEntry"("claimId");
CREATE INDEX "FarmClaimRegisterEntry_tenantId_idx" ON "FarmClaimRegisterEntry"("tenantId");

ALTER TABLE "RegisteredCompany" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RegisteredCompany" FORCE  ROW LEVEL SECURITY;
CREATE POLICY superuser_bypass ON "RegisteredCompany"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "FarmClaimRegisterEntry" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FarmClaimRegisterEntry" FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "FarmClaimRegisterEntry"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "FarmClaimRegisterEntry"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "FarmClaimRegisterEntry"
    USING (current_setting('role') != 'app_user');
