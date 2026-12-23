-- The certificate columns the ДНЕВНИК printed for a line with no journal
-- entry, saved by account erasure only. Additive and nullable: the previous
-- image never reads or writes it.
ALTER TABLE "OperationParcel" ADD COLUMN "certificatesJson" JSONB;
