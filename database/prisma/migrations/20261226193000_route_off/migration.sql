-- AlterTable
ALTER TABLE "Route" ADD COLUMN     "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateTable
CREATE TABLE "RouteOff" (
    "id" UUID NOT NULL,
    "routeId" UUID NOT NULL,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "endedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "RouteOff_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RouteOff_routeId_endedAt_idx" ON "RouteOff"("routeId", "endedAt");

-- AddForeignKey
ALTER TABLE "RouteOff" ADD CONSTRAINT "RouteOff_routeId_fkey" FOREIGN KEY ("routeId") REFERENCES "Route"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Written by hand: the first 48 bits of a version 7 UUID are the milliseconds at which it was made.
UPDATE "Route" SET "createdAt" =
  to_timestamp(('x' || left(replace("id"::text, '-', ''), 12))::bit(48)::bigint / 1000.0);
