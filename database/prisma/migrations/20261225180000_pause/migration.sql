-- CreateEnum
CREATE TYPE "RouteState" AS ENUM ('sending', 'paused');

-- AlterTable
ALTER TABLE "Route" ADD COLUMN     "checkingStoppedAt" TIMESTAMPTZ(3),
ADD COLUMN     "failuresInARow" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "jobId" UUID,
ADD COLUMN     "lastCheckedNumber" INTEGER,
ADD COLUMN     "pauseNumber" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "pausedAt" TIMESTAMPTZ(3),
ADD COLUMN     "state" "RouteState" NOT NULL DEFAULT 'sending';

-- CreateIndex
CREATE INDEX "Delivery_routeId_state_number_idx" ON "Delivery"("routeId", "state", "number");
