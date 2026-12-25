-- CreateTable
CREATE TABLE "ResendQuestion" (
    "id" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "askedAt" TIMESTAMPTZ(3) NOT NULL,
    "deliveryIds" UUID[],

    CONSTRAINT "ResendQuestion_pkey" PRIMARY KEY ("id")
);

-- AddForeignKey
ALTER TABLE "ResendQuestion" ADD CONSTRAINT "ResendQuestion_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
