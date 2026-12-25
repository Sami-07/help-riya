-- CreateEnum
CREATE TYPE "SampleEvent" AS ENUM ('payment_succeeded', 'checkout_completed', 'refund_created', 'order_created', 'order_updated', 'order_cancelled', 'code_merged', 'code_pushed');

-- AlterTable
ALTER TABLE "Event" ADD COLUMN     "testBatchId" UUID;

-- CreateTable
CREATE TABLE "TestBatch" (
    "id" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "senderId" UUID NOT NULL,
    "sample" "SampleEvent" NOT NULL,
    "askedFor" INTEGER NOT NULL,
    "accepted" INTEGER,
    "refused" INTEGER,
    "tookMs" INTEGER,
    "sentAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "TestBatch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Event_testBatchId_idx" ON "Event"("testBatchId");

-- CreateIndex
CREATE INDEX "TestBatch_accountId_sentAt_idx" ON "TestBatch"("accountId", "sentAt");

-- AddForeignKey
ALTER TABLE "Event" ADD CONSTRAINT "Event_testBatchId_fkey" FOREIGN KEY ("testBatchId") REFERENCES "TestBatch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TestBatch" ADD CONSTRAINT "TestBatch_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TestBatch" ADD CONSTRAINT "TestBatch_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "Sender"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

