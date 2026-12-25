-- AlterTable
ALTER TABLE "Route" ADD COLUMN     "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateTable
CREATE TABLE "RouteOff" (
    "id" UUID NOT NULL,
    "routeId" UUID NOT NULL,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "endedAt" TIMESTAMPTZ(3),

    CONSTRAINT "RouteOff_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RouteOff_routeId_startedAt_idx" ON "RouteOff"("routeId", "startedAt");

-- AddForeignKey
ALTER TABLE "RouteOff" ADD CONSTRAINT "RouteOff_routeId_fkey" FOREIGN KEY ("routeId") REFERENCES "Route"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Written by hand: the first 48 bits of a version 7 UUID are the milliseconds at which it was made.
UPDATE "Route" SET "createdAt" =
  to_timestamp(('x' || left(replace("id"::text, '-', ''), 12))::bit(48)::bigint / 1000.0);

-- Written by hand: the last time that each route was turned off. When it was turned on again was not saved, so that time
-- ends at the first event that its app got again.
INSERT INTO "RouteOff" ("id", "routeId", "startedAt", "endedAt")
SELECT gen_random_uuid(), route."id", route."turnedOffAt",
  CASE WHEN route."isOn" THEN coalesce((
    SELECT min(event."receivedAt") FROM "Delivery" delivery JOIN "Event" event ON event."id" = delivery."eventId"
    WHERE delivery."routeId" = route."id" AND event."receivedAt" >= route."turnedOffAt"
  ), CURRENT_TIMESTAMP) END
FROM "Route" route WHERE route."turnedOffAt" IS NOT NULL;
