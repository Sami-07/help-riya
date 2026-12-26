-- AlterEnum
ALTER TYPE "TestAppSwitch" ADD VALUE 'rate_limited';

-- AlterTable
ALTER TABLE "App" ADD COLUMN     "testAppWaitSeconds" INTEGER;
