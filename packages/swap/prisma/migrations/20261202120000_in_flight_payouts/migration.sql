-- AlterTable
ALTER TABLE "public"."Egress" ADD COLUMN     "inFlightPayoutId" INTEGER,
ADD COLUMN     "inFlightPayoutRecordedAt" TIMESTAMP(3),
ADD COLUMN     "inFlightPayoutRecordedBlockIndex" TEXT;

-- AlterTable
ALTER TABLE "public"."FailedSwap" ADD COLUMN     "inFlightPayoutId" INTEGER,
ADD COLUMN     "inFlightPayoutRecordedAt" TIMESTAMP(3),
ADD COLUMN     "inFlightPayoutRecordedBlockIndex" TEXT;
