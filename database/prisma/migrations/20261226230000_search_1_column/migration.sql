-- Written by hand, in four migrations, so that events are saved all the time while it runs.
-- The new columns take the table for a moment. If they can't get it within 2 seconds, this stops and has changed nothing.
SET lock_timeout = '2s';

-- AlterTable. Every event that is already there is false, and the worker goes through them. No row is written for that.
ALTER TABLE "Event" ADD COLUMN     "isTextFiled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "isTextReady" BOOLEAN NOT NULL DEFAULT false;

RESET lock_timeout;

-- The schema Supabase keeps its extensions in. Named, so that the index also finds it when the tables are elsewhere.
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;

-- For the next migrations, which use the same connection: Supabase stops a statement after 2 minutes.
SET statement_timeout = 0;
