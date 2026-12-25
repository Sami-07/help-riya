-- AlterTable. Every event that is already there is false, and the worker goes through them.
ALTER TABLE "Event" ADD COLUMN "isTextFiled" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX "Event_text_not_filed" ON "Event"("id") WHERE NOT "isTextFiled";

-- The schema Supabase keeps its extensions in. Named, so that the index also finds it when the tables are elsewhere.
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;

-- CreateIndex. Without fastupdate = off, now and then one save has to file the index entries of hundreds of others.
CREATE INDEX "Event_bodyText_idx" ON "Event" USING GIN ("bodyText" extensions.gin_trgm_ops) WITH (fastupdate = off);

-- CreateIndex. A normal index refuses to save an ID of more than 2,704 bytes, and a sender may send one.
CREATE INDEX "Event_senderEventId_idx" ON "Event" USING HASH ("senderEventId");
