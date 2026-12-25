-- AlterTable
ALTER TABLE "Route" ADD COLUMN     "pauseEndedAt" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "WaitedRun" (
    "deliveryId" UUID NOT NULL,
    "resend" INTEGER NOT NULL,
    "outageId" UUID NOT NULL,
    "state" "DeliveryState" NOT NULL,
    "finishedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "WaitedRun_pkey" PRIMARY KEY ("deliveryId","resend")
);

-- CreateIndex
CREATE INDEX "WaitedRun_outageId_idx" ON "WaitedRun"("outageId");

-- AddForeignKey
ALTER TABLE "WaitedRun" ADD CONSTRAINT "WaitedRun_deliveryId_fkey" FOREIGN KEY ("deliveryId") REFERENCES "Delivery"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaitedRun" ADD CONSTRAINT "WaitedRun_outageId_fkey" FOREIGN KEY ("outageId") REFERENCES "Outage"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
