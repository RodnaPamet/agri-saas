-- #4120: whether the farm's sprayer reduces drift, which decides the wind the law
-- allows. Null is «not answered», read as no. Additive.
ALTER TABLE "TenantModuleSettings" ADD COLUMN "sprayerReducesDrift" BOOLEAN;
