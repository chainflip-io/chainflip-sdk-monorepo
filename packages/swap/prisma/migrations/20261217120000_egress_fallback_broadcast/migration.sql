-- AlterTable
ALTER TABLE "public"."Egress" ADD COLUMN     "fallbackBroadcastId" BIGINT;

-- AddForeignKey
ALTER TABLE "public"."Egress" ADD CONSTRAINT "Egress_fallbackBroadcastId_fkey" FOREIGN KEY ("fallbackBroadcastId") REFERENCES "public"."Broadcast"("id") ON DELETE SET NULL ON UPDATE CASCADE;
