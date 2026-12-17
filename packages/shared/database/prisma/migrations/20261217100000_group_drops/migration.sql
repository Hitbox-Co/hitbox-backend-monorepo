-- Group drops (boxes): a Drop of kind GROUP is made of other drops (DropGroupItem).
-- Each box sold becomes one order line per part, tagged with the box (OrderLine.group*).
-- See docs/products/group-drops.md. Additive only: every existing drop becomes SINGLE,
-- existing order lines have no box, and existing cart rows get partsKey ''.

-- CreateEnum
CREATE TYPE "DropKind" AS ENUM ('SINGLE', 'GROUP');

-- DropIndex
DROP INDEX "CartItem_userId_productId_variantId_key";

-- AlterTable
ALTER TABLE "OrderLine" ADD COLUMN     "groupDropId" UUID,
ADD COLUMN     "groupKey" UUID,
ADD COLUMN     "groupQuantity" INTEGER;

-- AlterTable
ALTER TABLE "CartItem" ADD COLUMN     "parts" JSONB,
ADD COLUMN     "partsKey" TEXT NOT NULL DEFAULT '';

-- AlterTable
ALTER TABLE "Drop" ADD COLUMN     "kind" "DropKind" NOT NULL DEFAULT 'SINGLE';

-- CreateTable
CREATE TABLE "DropGroupItem" (
    "id" UUID NOT NULL,
    "publicCode" VARCHAR(32),
    "groupId" UUID NOT NULL,
    "childId" UUID NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "position" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DropGroupItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DropGroupItem_publicCode_key" ON "DropGroupItem"("publicCode");

-- CreateIndex
CREATE INDEX "DropGroupItem_childId_idx" ON "DropGroupItem"("childId");

-- CreateIndex
CREATE UNIQUE INDEX "DropGroupItem_groupId_childId_key" ON "DropGroupItem"("groupId", "childId");

-- CreateIndex
CREATE INDEX "OrderLine_groupDropId_idx" ON "OrderLine"("groupDropId");

-- CreateIndex
CREATE UNIQUE INDEX "CartItem_userId_productId_variantId_partsKey_key" ON "CartItem"("userId", "productId", "variantId", "partsKey");

-- AddForeignKey
ALTER TABLE "OrderLine" ADD CONSTRAINT "OrderLine_groupDropId_fkey" FOREIGN KEY ("groupDropId") REFERENCES "Drop"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DropGroupItem" ADD CONSTRAINT "DropGroupItem_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "Drop"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DropGroupItem" ADD CONSTRAINT "DropGroupItem_childId_fkey" FOREIGN KEY ("childId") REFERENCES "Drop"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

