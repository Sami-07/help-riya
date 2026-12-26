-- AlterEnum
ALTER TYPE "TestAppSwitch" ADD VALUE 'rate_limited';

-- AlterTable
ALTER TABLE "App" ADD COLUMN     "testAppRefusesUntil" TIMESTAMPTZ(3),
ADD COLUMN     "testAppWaitSeconds" INTEGER;
