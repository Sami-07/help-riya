-- AlterTable
ALTER TABLE "Try" ADD COLUMN     "outageId" UUID;

-- CreateTable
CREATE TABLE "RoutePause" (
    "id" UUID NOT NULL,
    "routeId" UUID NOT NULL,
    "outageId" UUID NOT NULL,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "endedAt" TIMESTAMPTZ(3),
    "checkingStoppedAt" TIMESTAMPTZ(3)[],

    CONSTRAINT "RoutePause_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RoutePause_routeId_startedAt_idx" ON "RoutePause"("routeId", "startedAt");

-- CreateIndex
CREATE INDEX "RoutePause_outageId_idx" ON "RoutePause"("outageId");

-- CreateIndex
CREATE INDEX "Try_outageId_idx" ON "Try"("outageId");

-- AddForeignKey
ALTER TABLE "RoutePause" ADD CONSTRAINT "RoutePause_routeId_fkey" FOREIGN KEY ("routeId") REFERENCES "Route"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RoutePause" ADD CONSTRAINT "RoutePause_outageId_fkey" FOREIGN KEY ("outageId") REFERENCES "Outage"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Try" ADD CONSTRAINT "Try_outageId_fkey" FOREIGN KEY ("outageId") REFERENCES "Outage"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Written by hand: the few tries whose reply is not here yet.
CREATE INDEX "Try_open" ON "Try"("deliveryId") WHERE "outcome" IS NULL;

-- Written by hand: the outages that are there already keep their steps, and a pause that is on now gets its row.
UPDATE "Try" SET "outageId" = delivery."outageId" FROM "Delivery" delivery
WHERE delivery."id" = "Try"."deliveryId" AND delivery."outageId" IS NOT NULL
  AND "Try"."resend" = coalesce(cardinality(delivery."resentAt"), 0)
  AND ("Try"."kind" = 'check' OR "Try"."pausedRoute");
UPDATE "Try" SET "outageId" = run."outageId" FROM "EarlierRun" run
WHERE run."deliveryId" = "Try"."deliveryId" AND run."resend" = "Try"."resend"
  AND ("Try"."kind" = 'check' OR "Try"."pausedRoute");
INSERT INTO "RoutePause" ("id", "routeId", "outageId", "startedAt", "checkingStoppedAt")
SELECT gen_random_uuid(), "id", "outageId", "pausedAt", array_remove(ARRAY["checkingStoppedAt"], NULL) FROM "Route"
WHERE "state" = 'paused' AND "outageId" IS NOT NULL AND "pausedAt" IS NOT NULL;
