SET statement_timeout = 0;

-- Only a build that was stopped leaves an index here, and no read uses it. Events wait a moment at most while it goes.
SET lock_timeout = '200ms';
DROP INDEX IF EXISTS "Delivery_routeId_receivedAt_state_idx";
SET lock_timeout = 0;

-- "Concurrently" lets events be saved while it is built.
CREATE INDEX CONCURRENTLY "Delivery_routeId_receivedAt_state_idx" ON "Delivery"("routeId", "receivedAt", "state");
