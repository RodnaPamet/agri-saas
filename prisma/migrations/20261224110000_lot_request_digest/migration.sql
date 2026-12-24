-- What a lot's `Idempotency-Key` was first sent WITH: a digest of the request,
-- beside the key it belongs to. A re-send of the same body is answered with the
-- first result; the same key on a different body is refused instead of being
-- answered as if that delivery had been recorded.
--
-- Additive: nullable, no default, no backfill. Lots recorded before it carry no
-- digest, and the previous image simply never sets it.

ALTER TABLE "InventoryLot" ADD COLUMN "requestDigest" TEXT;
