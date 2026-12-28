-- #3859, OD19 — «Видяно» in direct messages: on by default and symmetric.
--
-- `User.readReceiptsEnabled` is the person's own switch. DEFAULT true is the
-- ruling.
--
-- The two participant columns are the receipt itself. `lastReadAt` cannot be
-- it: that cursor moves on every visit, so showing it would tell the other
-- person when somebody was last here rather than when they read a message.
--   receiptThroughAt  the newest message from the OTHER person that was seen
--   receiptAt         when that happened, by the server's clock
-- They are written only while both people have receipts on, so what was read
-- with the switch off is never disclosed by switching it on later.
--
-- `conversation_participant_select` admits the caller's own row only, and is
-- unchanged: the other person's receipt is read by the server and returned only
-- after both switches, the state and the blocks have been checked.
--
-- Additive: new columns with a default or NULL. No rollback inverse is required.

ALTER TABLE "User" ADD COLUMN "readReceiptsEnabled" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "ConversationParticipant"
    ADD COLUMN "receiptThroughAt" TIMESTAMP(3),
    ADD COLUMN "receiptAt" TIMESTAMP(3);
