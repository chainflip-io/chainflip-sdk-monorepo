-- CreateEnum
CREATE TYPE "ThirdPartySwapFeeType" AS ENUM ('INGRESS', 'EGRESS', 'SERVICE', 'AFFILIATE', 'LIQUIDITY', 'NETWORK', 'OTHER');

-- AlterTable
ALTER TABLE "ThirdPartySwapRequests" ADD COLUMN     "estimatedDurationSeconds" INTEGER,
ADD COLUMN     "srcTxHash" TEXT;

-- CreateTable
CREATE TABLE "ThirdPartySwapFees" (
    "id" BIGSERIAL NOT NULL,
    "swapId" BIGINT NOT NULL,
    "type" "ThirdPartySwapFeeType" NOT NULL,
    "asset" TEXT NOT NULL,
    "amountWholeUnits" DECIMAL(65,30) NOT NULL,
    "amountUsd" DECIMAL(65,30),
    "amountBps" INTEGER,
    "protocol" TEXT,

    CONSTRAINT "ThirdPartySwapFees_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ThirdPartySwapFees_swapId_idx" ON "ThirdPartySwapFees"("swapId");

-- CreateIndex
CREATE INDEX "ThirdPartySwapRequests_srcTxHash_idx" ON "ThirdPartySwapRequests"("srcTxHash");

-- CreateIndex
CREATE INDEX "ThirdPartySwapRequests_createdAt_idx" ON "ThirdPartySwapRequests"("createdAt");

-- AddForeignKey
ALTER TABLE "ThirdPartySwapFees" ADD CONSTRAINT "ThirdPartySwapFees_swapId_fkey" FOREIGN KEY ("swapId") REFERENCES "ThirdPartySwaps"("id") ON DELETE CASCADE ON UPDATE CASCADE;

