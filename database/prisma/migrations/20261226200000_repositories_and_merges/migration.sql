-- CreateTable
CREATE TABLE "Repository" (
    "id" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "githubId" BIGINT,
    "fullName" TEXT NOT NULL,
    "namedAt" TIMESTAMPTZ(3) NOT NULL,
    "mainBranch" TEXT NOT NULL,
    "firstSeenAt" TIMESTAMPTZ(3) NOT NULL,
    "firstPushAt" TIMESTAMPTZ(3),

    CONSTRAINT "Repository_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Merge" (
    "id" UUID NOT NULL,
    "repositoryId" UUID NOT NULL,
    "eventId" UUID NOT NULL,
    "githubDeliveryId" TEXT,
    "author" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Merge_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Repository_accountId_githubId_key" ON "Repository"("accountId", "githubId");

-- CreateIndex
CREATE UNIQUE INDEX "Repository_accountId_fullName_key" ON "Repository"("accountId", "fullName");

-- CreateIndex
CREATE UNIQUE INDEX "Merge_eventId_key" ON "Merge"("eventId");

-- CreateIndex
CREATE INDEX "Merge_repositoryId_receivedAt_idx" ON "Merge"("repositoryId", "receivedAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "Merge_repositoryId_githubDeliveryId_key" ON "Merge"("repositoryId", "githubDeliveryId");

-- AddForeignKey
ALTER TABLE "Repository" ADD CONSTRAINT "Repository_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Merge" ADD CONSTRAINT "Merge_repositoryId_fkey" FOREIGN KEY ("repositoryId") REFERENCES "Repository"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Merge" ADD CONSTRAINT "Merge_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Last, by hand: a save takes "Event" before "App", and one that runs meanwhile must not wait for us while we wait for it.
-- AlterTable
ALTER TABLE "App" ADD COLUMN     "repositoryId" UUID;

-- AddForeignKey
ALTER TABLE "App" ADD CONSTRAINT "App_repositoryId_fkey" FOREIGN KEY ("repositoryId") REFERENCES "Repository"("id") ON DELETE SET NULL ON UPDATE CASCADE;
