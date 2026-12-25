-- Written by hand: only the failures, so that a page finds out quickly that an app had none for a day.
-- Supabase stops a statement after 2 minutes, and with many tries this can take longer.
SET statement_timeout = 0;

-- Only a build that was stopped leaves an index here, and no read uses it. Tries wait a moment at most while it goes.
SET lock_timeout = '200ms';
DROP INDEX IF EXISTS "Try_failed";
SET lock_timeout = 0;

-- "Concurrently" lets tries be saved while it is built.
CREATE INDEX CONCURRENTLY "Try_failed" ON "Try"("routeId", "finishedAt") WHERE "outcome" = 'failure';
