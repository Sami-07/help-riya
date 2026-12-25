-- CreateEnum
CREATE TYPE "RestartButton" AS ENUM ('resume', 'try_now');

-- AlterTable
ALTER TABLE "Route" ADD COLUMN     "checkingSince" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "Try" ADD COLUMN     "routeId" UUID;

-- The tries that are there already get their route too.
UPDATE "Try" SET "routeId" = "Delivery"."routeId" FROM "Delivery" WHERE "Delivery"."id" = "Try"."deliveryId";

-- CreateTable
CREATE TABLE "OwnerPause" (
    "id" UUID NOT NULL,
    "appId" UUID NOT NULL,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "endedAt" TIMESTAMPTZ(3),

    CONSTRAINT "OwnerPause_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OwnerRestart" (
    "id" UUID NOT NULL,
    "appId" UUID NOT NULL,
    "button" "RestartButton" NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OwnerRestart_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OwnerPause_appId_startedAt_idx" ON "OwnerPause"("appId", "startedAt");

-- CreateIndex
CREATE INDEX "OwnerRestart_appId_at_idx" ON "OwnerRestart"("appId", "at");

-- CreateIndex
CREATE INDEX "Try_routeId_finishedAt_idx" ON "Try"("routeId", "finishedAt");

-- AddForeignKey
ALTER TABLE "OwnerPause" ADD CONSTRAINT "OwnerPause_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OwnerRestart" ADD CONSTRAINT "OwnerRestart_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Try" ADD CONSTRAINT "Try_routeId_fkey" FOREIGN KEY ("routeId") REFERENCES "Route"("id") ON DELETE SET NULL ON UPDATE CASCADE;
