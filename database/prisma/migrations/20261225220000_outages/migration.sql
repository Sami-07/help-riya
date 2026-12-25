-- CreateTable
CREATE TABLE "Outage" (
    "id" UUID NOT NULL,
    "appId" UUID NOT NULL,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "pausedAt" TIMESTAMPTZ(3) NOT NULL,
    "endedAt" TIMESTAMPTZ(3),

    CONSTRAINT "Outage_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "Route" ADD COLUMN     "firstFailedAt" TIMESTAMPTZ(3),
ADD COLUMN     "outageId" UUID;

-- AlterTable
ALTER TABLE "Delivery" ADD COLUMN     "outageId" UUID;

-- AlterTable
ALTER TABLE "Try" ADD COLUMN     "pausedRoute" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "Outage_appId_idx" ON "Outage"("appId");

-- Written by hand: at most one open outage per app.
CREATE UNIQUE INDEX "Outage_one_open_per_app" ON "Outage"("appId") WHERE "endedAt" IS NULL;

-- CreateIndex
CREATE INDEX "Delivery_outageId_state_idx" ON "Delivery"("outageId", "state");

-- AddForeignKey
ALTER TABLE "Outage" ADD CONSTRAINT "Outage_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Route" ADD CONSTRAINT "Route_outageId_fkey" FOREIGN KEY ("outageId") REFERENCES "Outage"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Delivery" ADD CONSTRAINT "Delivery_outageId_fkey" FOREIGN KEY ("outageId") REFERENCES "Outage"("id") ON DELETE SET NULL ON UPDATE CASCADE;
