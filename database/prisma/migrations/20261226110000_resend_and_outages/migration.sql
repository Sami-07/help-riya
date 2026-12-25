-- AlterTable
ALTER TABLE "Route" ADD COLUMN     "pauseEndedAt" TIMESTAMPTZ(3);

-- For a pause that is over already its end is not known.
UPDATE "Route" SET "pauseEndedAt" = now() WHERE "heldUpTo" IS NOT NULL;

-- CreateTable
CREATE TABLE "EarlierRun" (
    "deliveryId" UUID NOT NULL,
    "resend" INTEGER NOT NULL,
    "outageId" UUID,
    "state" "DeliveryState" NOT NULL,
    "finishedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "EarlierRun_pkey" PRIMARY KEY ("deliveryId","resend")
);

-- CreateIndex
CREATE INDEX "EarlierRun_outageId_idx" ON "EarlierRun"("outageId");

-- AddForeignKey
ALTER TABLE "EarlierRun" ADD CONSTRAINT "EarlierRun_deliveryId_fkey" FOREIGN KEY ("deliveryId") REFERENCES "Delivery"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EarlierRun" ADD CONSTRAINT "EarlierRun_outageId_fkey" FOREIGN KEY ("outageId") REFERENCES "Outage"("id") ON DELETE SET NULL ON UPDATE CASCADE;
