-- #3859, OD13 — a member of a verified farm writes directly.
--
-- Such a conversation starts ACCEPTED, so it looks like one the other person
-- agreed to. It is not, and one thing depends on the difference: the opener is
-- shown no «Видяно» until the other person has written (OD19).
--
-- No policy changes. `direct_message_insert` still admits one message in a
-- REQUEST; only the server decides that a conversation is not one.
--
-- Additive: a new column with a default. No rollback inverse is required.

ALTER TABLE "Conversation" ADD COLUMN "openedDirectly" BOOLEAN NOT NULL DEFAULT false;
