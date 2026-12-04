/**
 * What this module needs to know about an order to invoice it.
 *
 * The consumer defines the port (architecture doc §6): tax states the shape,
 * orders provides an adapter, bootstrap connects them. Tax never reads the
 * `Order` table, and orders knows nothing about invoicing.
 *
 * Note what is NOT here: nothing about royalties, COGS, or what the artist
 * earns. An invoice is between HitBox and the *buyer*; the artist's side of the
 * transaction is the finance module's ledger and reaches this module only as a
 * filing (Form 16A / 1099-NEC) against an already-executed payout.
 */
/** One line of the order, as it should be printed on the invoice. */
export interface InvoiceableOrderLine {
    productId: string;
    /** The unit's id when the line is a single unit; null for several (an invoice line has one). */
    skuId: string | null;
    /** Printed as the line description. */
    productName: string;
    quantity: number;
    /** Per-unit price **including** tax, in the order's currency. */
    unitPrice: string;
    /**
     * The tax frozen onto the line when the order was placed. When present the
     * invoice uses it as is and never looks the rate up again, so a later change to
     * a tax rule cannot alter an invoice for an order already placed. Null/absent:
     * the rate is resolved when the invoice is issued.
     */
    tax?: {
        taxType: 'GST' | 'SALES_TAX' | 'EXEMPT';
        /** Percent, e.g. "18.000". */
        taxRate: string;
        hsnCode: string | null;
        /** The TaxConfiguration row it came from, for the audit trail. */
        configurationId: string | null;
    } | null;
    /**
     * Shipping charged for this line (on top of `quantity × unitPrice`), `"0.00"` for
     * none. Printed as its own invoice line; shipping carries no tax here.
     */
    shippingAmount?: string;
}

export interface InvoiceableOrder {
    orderId: string;
    buyerId: string;
    organizationId: string | null;
    productId: string;
    skuId: string | null;
    /** Printed as the line description. Snapshotted onto the invoice line. */
    productName: string;
    quantity: number;
    /** Per-unit price **including** tax (what the buyer was charged), in `currency`. */
    unitPrice: string;
    /** quantity × unitPrice, including tax: the amount charged. For a multi-line order, the sum of all lines. */
    amount: string;
    /**
     * Every line of the order, in order. When present (and not empty) the invoice
     * is built from these and the single-item fields above are ignored; absent, the
     * invoice has one line from `productId`/`quantity`/`unitPrice`, as before.
     */
    lines?: InvoiceableOrderLine[];
    currency: string;
    /** PAID / SHIPPED / DELIVERED etc. Only settled orders may be invoiced. */
    status: string;
    placedAt: Date;

    /** Buyer identity as printed on the document. */
    customerName: string;
    customerEmail: string;
    /** Billing address, already flattened to printable lines. Null if none. */
    billingAddress: {
        lines: string[];
        city: string;
        state: string | null;
        postalCode: string;
        countryCode: string;
    } | null;
}

export interface IInvoiceableOrderSource {
    /** Null when the order does not exist. */
    findById(orderId: string): Promise<InvoiceableOrder | null>;
}
