-- CreateIndex
CREATE INDEX "Delivery_jobId_idx" ON "Delivery"("jobId");

-- Written by hand: the deliveries that have a time to go out, oldest first, for the worker's look for the oldest one.
CREATE INDEX "Delivery_due_by_route" ON "Delivery"("routeId", "number") WHERE "state" = 'waiting' AND "nextTryAt" IS NOT NULL;
