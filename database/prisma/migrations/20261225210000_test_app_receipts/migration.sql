-- CreateTable
CREATE TABLE "TestAppReceipt" (
    "appId" UUID NOT NULL,
    "eventId" TEXT NOT NULL,
    "timesReceived" INTEGER NOT NULL DEFAULT 1,
    "firstAt" TIMESTAMPTZ(3) NOT NULL,
    "lastAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "TestAppReceipt_pkey" PRIMARY KEY ("appId","eventId")
);

-- AddForeignKey
ALTER TABLE "TestAppReceipt" ADD CONSTRAINT "TestAppReceipt_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
