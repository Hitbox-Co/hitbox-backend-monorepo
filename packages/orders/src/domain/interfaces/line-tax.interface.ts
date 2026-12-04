/**
 * What orders needs from the tax module to freeze each line's tax onto the order.
 *
 * Orders defines the port and bootstrap connects it to the tax module's quoter,
 * so orders never imports tax. It is the same arithmetic the invoice uses (rate
 * lookup, then the tax-inclusive split), which is why an invoice built from these
 * snapshots matches what the buyer was quoted.
 */
export interface LineTaxInput {
    productId: string;
    /** One unit's sticker price, tax included. */
    unitPrice: string;
    quantity: number;
}

export interface LineTaxSnapshot {
    /** Null when no rate is configured for the jurisdiction (nothing is split out). */
    taxType: 'GST' | 'SALES_TAX' | 'EXEMPT' | null;
    /** Percent, e.g. "18.000". */
    taxRate: string;
    /** The tax inside the line's whole price (`unitPrice × quantity`). */
    taxAmount: string;
    hsnCode: string | null;
    /** The TaxConfiguration row that supplied the rate, for the audit trail. */
    configurationId: string | null;
}

export interface ILineTaxQuoter {
    /**
     * One snapshot per input line, same order. `countryCode: null` uses the
     * currency's fallback country (INR → IN, otherwise US).
     */
    quoteLines(input: {
        countryCode: string | null;
        stateCode: string | null;
        currency: string;
        lines: LineTaxInput[];
    }): Promise<LineTaxSnapshot[]>;
}
