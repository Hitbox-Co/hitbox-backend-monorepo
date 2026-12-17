-- DropForeignKey
ALTER TABLE "NfcTag" DROP CONSTRAINT "NfcTag_supplyBatchId_fkey";

-- AddForeignKey
ALTER TABLE "NfcTag" ADD CONSTRAINT "NfcTag_supplyBatchId_fkey" FOREIGN KEY ("supplyBatchId") REFERENCES "SupplyBatch"("id") ON DELETE SET NULL ON UPDATE CASCADE;
