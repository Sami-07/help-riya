-- Alone in its file. Empty at first, and an event comes in when it is filed, so a long text holds up neither this nor a
-- save. Without fastupdate = off, now and then one save has to file the index entries of hundreds of others.
CREATE INDEX CONCURRENTLY "Event_bodyText_idx" ON "Event" USING GIN ("bodyText" extensions.gin_trgm_ops) WITH (fastupdate = off) WHERE "isTextFiled";
