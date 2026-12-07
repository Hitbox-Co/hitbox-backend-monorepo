export * from './domain/types';
export * from './domain/errors';
export * from './domain/money';
export { evaluate, validate, eligibleLines } from './domain/engine';
export { DiscountRepository } from './repository/discount.repository';
export { DiscountPricingService, couponError } from './service/discount-pricing.service';
export { createDiscountsModule } from './module';
export type { DiscountsModule, DiscountsModuleDeps, DiscountsPermissionGuard } from './module';
export { DISCOUNT_AUDIT_EVENTS } from './constants/discounts.constant';
