-- CreateIndex
CREATE INDEX "ThirdPartySwaps_createdAt_id_idx" ON "ThirdPartySwaps"("createdAt", "id");

-- The swap list's address filter is case insensitive, so it matches on lower(). Prisma can't express
-- expression indexes, so these only exist in SQL.
CREATE INDEX IF NOT EXISTS "ThirdPartySwapRequests_srcAddress_lower_idx" ON "ThirdPartySwapRequests"(lower("srcAddress"));
CREATE INDEX IF NOT EXISTS "ThirdPartySwapRequests_destAddress_lower_idx" ON "ThirdPartySwapRequests"(lower("destAddress"));
CREATE INDEX IF NOT EXISTS "ThirdPartySwapRequests_refundAddress_lower_idx" ON "ThirdPartySwapRequests"(lower("refundAddress"));
CREATE INDEX IF NOT EXISTS "ThirdPartySwapRequests_depositAddress_lower_idx" ON "ThirdPartySwapRequests"(lower("depositAddress"));
