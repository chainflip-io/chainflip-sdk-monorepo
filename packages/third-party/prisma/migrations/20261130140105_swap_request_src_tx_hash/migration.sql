-- AlterTable
ALTER TABLE "ThirdPartySwapRequests" ADD COLUMN     "srcTxHash" TEXT;

-- CreateIndex
CREATE INDEX "ThirdPartySwapRequests_srcTxHash_idx" ON "ThirdPartySwapRequests"("srcTxHash");
