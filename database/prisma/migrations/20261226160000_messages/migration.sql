-- CreateEnum
CREATE TYPE "MessageKind" AS ENUM ('failing', 'still_failing', 'stopped_trying', 'working_again', 'stuck_events', 'paused_by_owner');

-- CreateEnum
CREATE TYPE "MessageOutcome" AS ENUM ('emailed', 'no_real_inbox', 'limit_reached', 'refused');

-- AlterTable
ALTER TABLE "App" ADD COLUMN     "toldOfStuckAt" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "Delivery" ADD COLUMN     "toldAt" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "Outage" ADD COLUMN     "failingSince" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "waitsFrom" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "Message" (
    "id" TEXT NOT NULL,
    "accountId" UUID NOT NULL,
    "appId" UUID NOT NULL,
    "outageId" UUID,
    "kind" "MessageKind" NOT NULL,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL,
    "askedAt" TIMESTAMPTZ(3),
    "outcome" "MessageOutcome",
    "resendId" TEXT,
    "refusal" TEXT,

    CONSTRAINT "Message_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Message_accountId_createdAt_idx" ON "Message"("accountId", "createdAt");

-- CreateIndex
CREATE INDEX "Message_appId_idx" ON "Message"("appId");

-- CreateIndex
CREATE INDEX "Message_outageId_idx" ON "Message"("outageId");

-- CreateIndex
CREATE INDEX "Message_outcome_idx" ON "Message"("outcome");

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_outageId_fkey" FOREIGN KEY ("outageId") REFERENCES "Outage"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Written by hand: the stuck deliveries that no message has told about yet.
CREATE INDEX "Delivery_stuck_not_told" ON "Delivery"("appId") WHERE "state" = 'stuck' AND ("toldAt" IS NULL OR "toldAt" < "finishedAt");

-- The outages that are there already get their wait too.
UPDATE "Outage" SET "waitsFrom" = "pausedAt", "failingSince" = "startedAt";

-- Clerk's test addresses, which no email reaches.
UPDATE "Account" SET "hasRealInbox" = false WHERE "email" LIKE '%+clerk\_test@%';
