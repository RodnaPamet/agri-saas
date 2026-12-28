-- agrent-ios#915: a conversation begun by a machine operator. Additive, with a
-- default, so the previous image keeps working and needs no inverse script.
ALTER TABLE "AssistantConversation" ADD COLUMN "operatorScope" BOOLEAN NOT NULL DEFAULT false;
