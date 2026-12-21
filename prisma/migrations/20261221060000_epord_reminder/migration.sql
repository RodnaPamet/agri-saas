-- #3654 — «Напомняне за ЕПОРД», per person.
--
-- A column on `User`, for `channelDigestOptIn`'s reason: one value per person,
-- and the reminder is about a person's tasks across every farm they work in.
-- `DEFAULT true`: the owner ruled the reminder ON; the switch turns it off.
--
-- Additive: a new column with a default. No rollback inverse is required.

ALTER TABLE "User" ADD COLUMN "epordReminderEnabled" BOOLEAN NOT NULL DEFAULT true;
