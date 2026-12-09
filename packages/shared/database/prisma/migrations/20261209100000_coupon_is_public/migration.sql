-- Coupons listed to every buyer in a market (GET /coupons). Existing codes stay private.
ALTER TABLE "Coupon" ADD COLUMN "isPublic" BOOLEAN NOT NULL DEFAULT false;
