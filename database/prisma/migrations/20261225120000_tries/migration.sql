-- CreateEnum
CREATE TYPE "TryKind" AS ENUM ('normal', 'check');

-- CreateEnum
CREATE TYPE "TryOutcome" AS ENUM ('success', 'failure', 'no_reply_recorded');

-- CreateTable
CREATE TABLE "Try" (
    "id" UUID NOT NULL,
    "deliveryId" UUID NOT NULL,
    "kind" "TryKind" NOT NULL,
    "resend" INTEGER NOT NULL,
    "pauseNumber" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "finishedAt" TIMESTAMPTZ(3),
    "outcome" "TryOutcome",
    "replyCode" INTEGER,
    "reason" TEXT,
    "replyText" TEXT,

    CONSTRAINT "Try_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Try_deliveryId_idx" ON "Try"("deliveryId");

-- AddForeignKey
ALTER TABLE "Try" ADD CONSTRAINT "Try_deliveryId_fkey" FOREIGN KEY ("deliveryId") REFERENCES "Delivery"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

