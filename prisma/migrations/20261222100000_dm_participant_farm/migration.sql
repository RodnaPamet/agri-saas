-- DM sender identity (owner ruling 2026-12-22): the farm each participant
-- speaks AS in a conversation. Additive and nullable — every existing row
-- reads NULL, which renders the person's published name alone (or the neutral
-- label), and is filled once by that person's own next send.
--
-- No index: the column is read only through the participant rows of a page's
-- conversations, which `ConversationParticipant @@unique([conversationId,
-- userId])` already serves. No FK, like `ChannelPost.authorTenantId`: a farm
-- that is later deleted must not take somebody's conversation with it.
ALTER TABLE "ConversationParticipant" ADD COLUMN "farmTenantId" TEXT;
