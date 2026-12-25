-- Alone in its file. Without fastupdate = off, now and then one save has to file the index entries of hundreds of others.
CREATE INDEX CONCURRENTLY "Event_bodyText_idx" ON "Event" USING GIN ("bodyText" extensions.gin_trgm_ops) WITH (fastupdate = off);
