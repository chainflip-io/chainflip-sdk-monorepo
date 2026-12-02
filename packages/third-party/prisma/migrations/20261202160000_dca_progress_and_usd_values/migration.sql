-- DropIndex
DROP INDEX "ThirdPartySwapRequests_srcTxHash_idx";

-- AlterTable
ALTER TABLE "ThirdPartySwapRequests" ADD COLUMN     "expectedSwapInputAmountUsd" DECIMAL(65,30),
ADD COLUMN     "expectedSwapOutputAmountUsd" DECIMAL(65,30);

-- AlterTable
ALTER TABLE "ThirdPartySwaps" ADD COLUMN     "dcaExecutedChunksCount" INTEGER,
ADD COLUMN     "dcaIntervalBlocks" INTEGER,
ADD COLUMN     "dcaRefundedChunksCount" INTEGER,
ADD COLUMN     "dcaTotalChunks" INTEGER,
ADD COLUMN     "refundAmountUsd" DECIMAL(65,30),
ADD COLUMN     "swapInputAmountUsd" DECIMAL(65,30),
ADD COLUMN     "swapOutputAmountUsd" DECIMAL(65,30);

-- CreateIndex
CREATE UNIQUE INDEX "ThirdPartySwapRequests_srcTxHash_key" ON "ThirdPartySwapRequests"("srcTxHash");

