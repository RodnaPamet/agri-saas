-- Which signed-in session registered a phone for push, so ending that session
-- also stops its notifications. Additive and nullable: existing rows keep NULL
-- and keep receiving until the phone next registers, which it does on launch.
ALTER TABLE "PushSubscription" ADD COLUMN "userSessionId" TEXT;
