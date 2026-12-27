import type { QualityAdjustmentRow } from './calc';

export type Role = 'ADMIN' | 'USER' | 'OWNER' | 'DEVELOPER';
export type PartyType = 'SUPPLIER' | 'BUYER' | 'BOTH' | 'HAMALI_TEAM';

export interface User {
  id: string;
  name: string;
  username: string;
  role: Role;
  createdAt?: string;
  /** Where password resets and new-device alerts go. Null on older accounts. */
  email?: string | null;
  /** Set when an admin set the password; the app forces a change before use. */
  mustChangePassword?: boolean;
  mfaEnrolled?: boolean;
  /** True for a privileged role that has not set up two-factor yet. */
  mfaEnrolmentRequired?: boolean;
  mfaLocked?: boolean;
}

export interface PartyAddress {
  id?: string;
  partyId?: string;
  label: string; // e.g. "Head Office", "Surat Warehouse", "Factory Unit 2"
  address: string;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  gstin?: string | null;
  destination?: string | null;
  phone?: string | null;
  phone2?: string | null;
  locationLink?: string | null;
  isDefault?: boolean;
}

export interface Party {
  id: string;
  name: string;
  nickname?: string | null;
  type: PartyType;
  phone: string | null;
  phone2?: string | null;
  email?: string | null;
  address: string | null;
  // Town/city - printed as the "Ship To" place on the E-Way Bill (not the state).
  city?: string | null;
  state: string | null;
  pincode?: string | null;
  gstin: string | null;
  destination: string | null;
  locationLink?: string | null;
  // Buyers only: whether their shipments travel on a Surya Road Lines lorry
  // receipt (GC note). Off unless switched on for that buyer.
  lorryReceiptEnabled?: boolean;
  // Language this party's WhatsApp messages are sent in. Falls back to the
  // English template when that language's copy isn't approved yet.
  waLanguage?: WaLanguage;
  // Settings -> Wishes targeting only. Null/undefined = not tagged.
  religion?: WishCategory | null;
  openingBalance?: string | number;
  openingBalanceType?: BalanceType | null;
  bankAccountNumber: string | null;
  bankIfsc: string | null;
  bankName: string | null;
  commodities: Commodity[];
  addresses?: PartyAddress[];
  createdAt: string;
}

export type WaLanguage = 'EN' | 'TE' | 'TA' | 'KN' | 'HI';

/** Label for each WhatsApp language, in the language itself. */
export const WA_LANGUAGE_LABELS: Record<WaLanguage, string> = {
  EN: 'English',
  TE: 'తెలుగు (Telugu)',
  TA: 'தமிழ் (Tamil)',
  KN: 'ಕನ್ನಡ (Kannada)',
  HI: 'हिंदी (Hindi)',
};

export type WishCategory = 'HINDU' | 'MUSLIM' | 'CHRISTIAN' | 'OTHER';

export const WISH_CATEGORY_LABELS: Record<WishCategory, string> = {
  HINDU: 'Hindu',
  MUSLIM: 'Muslim',
  CHRISTIAN: 'Christian',
  OTHER: 'Other',
};

/** A manually-maintained KNM lorry driver, kept for the Wishes broadcast. */
export interface KnmDriver {
  id: string;
  name: string;
  phone: string;
  religion?: WishCategory | null;
  active: boolean;
}

export interface WishRecipient {
  group: 'PARTY' | 'BROKER' | 'TRANSPORT' | 'DRIVER' | 'OWNER';
  id: string;
  name: string;
  phone: string;
  waLanguage: WaLanguage;
}

export interface WishRecipientBreakdown {
  partiesTotal: number;
  partiesWithPhone: number;
  partiesMissingPhone: number;
  brokersTotal: number;
  brokersWithPhone: number;
  brokersMissingPhone: number;
  brokersCount: number;
  transportsTotal: number;
  transportsWithPhone: number;
  transportsMissingPhone: number;
  transportsCount: number;
  driversCount: number;
  ownersCount: number;
}

export interface WishRecipientPreview {
  count: number;
  breakdown: WishRecipientBreakdown;
  recipients: WishRecipient[];
}

export interface WishBroadcast {
  id: string;
  occasion: string;
  category: WishCategory | null;
  includeParties: boolean;
  includeBrokers: boolean;
  includeTransports: boolean;
  includeDrivers: boolean;
  includeOwners: boolean;
  messageText: string;
  imageUrl: string | null;
  recipientCount: number;
  sentCount: number;
  failedCount: number;
  skippedCount: number;
  sentByName: string | null;
  createdAt: string;
}

export type Commodity = 'BLACK_SEED' | 'PAPPU' | 'HUSK' | 'TAMARIND_SHELL' | 'TAMARIND_WASTE' | 'TPS_BROKENS' | 'PRECLEANER_DUST' | 'NALLA_POKKULU' | 'NALLA_CHINTAPANDU' | 'PLASTIC_BAGS';

export interface Broker {
  id: string;
  name: string;
  phone: string | null;
  email?: string | null;
  /** Language the broker's payment-reminder copy is sent in. */
  waLanguage?: WaLanguage;
  /** Settings -> Wishes targeting only. Null/undefined = not tagged. */
  religion?: WishCategory | null;
  /** Flat brokerage credited per dispatched sale order under this broker. */
  brokerageAmount: string;
}

/**
 * The agreed rate card for one lorry to one destination: a lump sum for a full
 * lorry, a lump sum for a 30 t one, and a per-tonne figure for a part load.
 */
export interface TransportFreightRate {
  id: string;
  transportId: string;
  destination: string;
  /** Lump sum for a full (35 t) lorry. */
  flatAmount: string | number;
  /** Lump sum for a 30 t lorry, where the agency quotes one. */
  amount30?: string | number | null;
  /** Rupees per tonne for a part load under 30 t, where one is agreed. */
  perTonneBelow30?: string | number | null;
  /** The lorry size the top rate was agreed for. Recorded, never divided into. */
  forTonnageKg: number | null;
}

export interface Transport {
  id: string;
  name: string;
  code?: string | null;
  phone?: string | null;
  phone2?: string | null;
  email?: string | null;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  gstin?: string | null;
  contactPerson?: string | null;
  /** The person behind phone2 - an agency's second contact, e.g. its owner. */
  contactPerson2?: string | null;
  defaultRetention: string | number;
  /**
   * Mandatory lorry association fee per trip, in rupees. Above zero it is
   * deducted on every dispatch of this agency and cannot be removed.
   */
  associationFeePerTrip?: string | number;
  /** Agreed flat trip rates: a lump sum per lorry per destination. */
  freightRates?: TransportFreightRate[];
  /**
   * Single-owner fleet: every lorry under this agency belongs to one person who
   * is paid directly, so freight receipts are addressed to `phone` (the owner)
   * rather than the driver, and the agency keeps its own running ledger.
   */
  payToOwner?: boolean;
  notes?: string | null;
  /** Settings -> Wishes targeting only. Null/undefined = not tagged. */
  religion?: WishCategory | null;
  active: boolean;
  createdAt: string;
  updatedAt?: string;
  _count?: {
    saleDispatches?: number;
  };
}

export type POStatus = 'PENDING' | 'ARRIVED' | 'COMPLETED' | 'CANCELLED';

export interface WeightVerification {
  id: string;
  purchaseId: string;
  billingWeightKg: number;
  partyKataKg: number;
  rvpKataKg: number;
  referenceKg: number;
  diffKg: number;
  exempt: boolean;
  finalWeightKg: number;
  pricePerKg: string;
  /** Tax basis snapshotted from the stock-in; null = billed at the PO price. */
  billingRatePerKg?: string | null;
  totalAmount: string;
  selfVehicleHamali?: string;
  selfVehicleKata?: string;
  billAddables?: BillAddable[] | null;
  qualityAdjustments?: QualityAdjustmentRow[] | null;
  createdAt: string;
}

export interface BillAddable {
  label: string;
  amount: number;
}

export interface FreightCostItem {
  label: string;
  amount: number;
}

export interface Purchase {
  id: string;
  stockInId: string;
  netWeightKg: number;
  hamaliRate: string;
  hamaliCharge: string;
  kataFee: string;

  freightCharge?: string;
  customHamali?: string | number | null;
  customKata?: string | number | null;
  customRetention?: string | number | null;
  freightAdditions?: FreightCostItem[] | null;
  freightDeductions?: FreightCostItem[] | null;
  discountType?: DiscountType | null;
  discountValue?: string;
  purchaseDate?: string;
  createdAt: string;
  verification?: WeightVerification | null;
}

export interface StockTransfer {
  id: string;
  fromLocation: string;
  toLocation: string;
  weightKg: number;
  lorryNumber: string | null;
  transportCharge: string;
  loadingHamali: string;
  unloadingHamali: string;

  hamaliMargin: string;
  interestCharge: string;
  interestDays: number;
  interestRatePct: string;
  seedCostMoved: string;
  movedValue: string;
  transferDate: string;
  createdAt: string;
}

export type LoanStatus = 'OPEN' | 'CLOSED';

export interface LoanRepayment {
  id: string;
  loanId: string;
  amount: string; // principal portion
  interest: string; // interest portion (settles the 20280 accrual)
  date: string;
  reference: string | null;
  createdAt: string;
}

export interface BankLoan {
  id: string;
  name: string | null;
  personName: string | null;
  loanRef: string | null;
  bankName: string | null;
  location?: string | null;
  principal: string;
  drawdownDate: string;
  interestRatePct: string;
  status: LoanStatus;
  closedDate: string | null;
  notes: string | null;
  createdAt: string;
  repayments: LoanRepayment[];
  // Server-computed
  repaidAmount: number;
  interestPaid: number;
  outstanding: number;
  accruedInterestToDate: number;
}

export interface LoanSummary {
  rate: number;
  totalOutstanding: number;
  totalAccruedInterest: number;
  interestCapitalised: number;
  interestPaidToBank: number;
  interestAccruedOutstanding: number;
  earliestOpenLoanDate: string | null;
}

export interface LoansResponse {
  loans: BankLoan[];
  summary: LoanSummary;
}

export type PrivateLoanStatus = 'OPEN' | 'CLOSED';
export type InterestPeriod = 'ANNUAL' | 'MONTHLY';

export interface PrivateLoanRepayment {
  id: string;
  loanId: string;
  amount: string; // principal portion
  interest: string; // interest portion (booked to Interest Income)
  date: string;
  reference: string | null;
  createdAt: string;
}

export interface PrivateLoanReminderSchedule {
  id: string;
  loanId: string;
  enabled: boolean;
  hour: number;
  minute: number;
  frequency: 'DAILY' | 'WEEKLY' | 'INTERVAL';
  daysOfWeek: number[];
  intervalDays: number | null;
  stopCondition: 'UNTIL_PAID' | 'UNTIL_DATE' | 'AFTER_COUNT' | 'MANUAL';
  endDate: string | null;
  maxSends: number | null;
  sendsCount: number;
  lastSentAt: string | null;
  lastSentKey: string | null;
  stoppedReason: 'PAID' | 'DATE_REACHED' | 'COUNT_REACHED' | null;
  createdAt: string;
  updatedAt: string;
}

export interface PrivateLoan {
  id: string;
  borrowerName: string;
  phone: string | null;
  phone2: string | null;
  principal: string;
  startDate: string;
  interestRatePct: string; // always ANNUAL - see interestPeriod for display unit
  interestPeriod: InterestPeriod;
  status: PrivateLoanStatus;
  closedDate: string | null;
  notes: string | null;
  waLanguage: WaLanguage;
  createdAt: string;
  repayments: PrivateLoanRepayment[];
  reminderSchedule?: PrivateLoanReminderSchedule | null;
  // Server-computed
  repaidAmount: number;
  interestReceived: number;
  outstanding: number;
  accruedInterestToDate: number;
}

export interface PrivateLoanSummary {
  totalOutstanding: number;
  totalAccruedInterest: number;
  totalInterestReceived: number;
}

export interface PrivateLoansResponse {
  loans: PrivateLoan[];
  summary: PrivateLoanSummary;
}

export interface ShellTransfer {
  id: string;
  fromLocation: string;
  toLocation: string;
  weightKg: number;
  lorryNumber: string | null;
  hamaliCharge: string;
  transportCharge: string;
  totalCost: string;
  transferDate: string;
  createdAt: string;
}

export interface HuskTransfer {
  id: string;
  fromLocation: string;
  toLocation: string;
  weightKg: number;
  lorryNumber: string | null;
  hamaliCharge: string;
  transportCharge: string;
  totalCost: string;
  transferDate: string;
  createdAt: string;
  soldKg?: number;
  remainingKg?: number;
}

export interface DustPurchase {
  id: string;
  partyId: string;
  party: { id: string; name: string } | null;
  purchaseDate: string;
  weightKg: number;
  pricePerKg: string;
  amount: string;
  lorryNumber: string | null;
  invoiceNumber: string | null;
  createdAt: string;
}

export interface StockIn {
  id: string;
  purchaseOrderId: string;
  arrivalDate: string;
  lorryNumber: string;
  invoiceNumber: string;
  rvpFirstWeightKg: number;
  rvpSecondWeightKg: number;
  rvpKataKg: number;
  // Net typed straight in (spot/URP, no tare weighment): rvpFirstWeightKg = net.
  directNet?: boolean;
  billingWeightKg: number;
  // Rate the party actually invoiced, when it differs from the PO price (they
  // billed their base price against a delivery-priced PO). Drives the GST base
  // only - the payable stays on the PO price. Null/absent = billed at PO price.
  billingRatePerKg?: string | null;
  partyKataKg: number;
  invoiceFileUrl: string;
  loadingLocation: 'RVP' | 'PGR COLD' | 'Murugan' | 'KNM Multi';
  freightCharge: string;
  selfVehicle: boolean;
  ewbNumber?: string | null;
  ewbDate?: string | null;
  ewbValidUpto?: string | null;
  ewbStatus?: string | null;
  ewbCancelledDate?: string | null;
  ewbDistance?: number | null;
  ewbTransMode?: string | null;
  ewbVehicleType?: string | null;
  ewbTransDocNo?: string | null;
  ewbTransDocDate?: string | null;
  weighbridgeTicketId?: string | null;
  weighbridgeTicket?: WeighbridgeTicket | null;
  createdAt: string;
  purchase?: Purchase | null;
  purchaseOrder?: (PurchaseOrder & { party?: Party }) | null;
}

export interface PurchaseOrder {
  id: string;
  poNumber: string;
  poDate: string;
  partyId: string;
  party?: Party;
  pricePerKg: string;
  priceType?: 'BASE' | 'DELIVERY';
  plannedLocation?: 'RVP' | 'STOCK';
  hasGst?: boolean;
  gstAmount?: string;
  tonnageKg: number;
  lorryCount?: number | null;
  poGroupId?: string | null;
  status: POStatus;
  createdBy: string;
  createdAt: string;
  stockIn?: StockIn | null;
  stockIns?: { id: string }[] | null;
  poSeriesKey?: string | null;
  poSerial?: number | null;
  poFy?: string | null;
  /** Why a CANCELLED PO was closed; null = voided by hand. */
  closedReason?: 'ORDER_FILLED' | 'ORDER_CLOSED' | null;
  /** Whole-order totals; only with ?withOrder=true, null on single-lorry orders. */
  order?: {
    orderedKg: number;
    arrivedKg: number;
    balanceKg: number;
    arrivedLorries: number;
    openSlots: number;
    estimatedLorries: number;
    state: 'OPEN' | 'ASK' | 'FILLED' | 'CLOSED';
  } | null;
}

/** What the ERP did to the rest of an order after one of its lorries was weighed. */
export interface OrderUpdate {
  orderedKg: number;
  arrivedKg: number;
  balanceKg: number;
  openSlots: number;
  closed: number;
  reopened: number;
  added: number;
  askClose: boolean;
  purchaseOrderId: string;
}

// Order-level: PENDING → PARTIAL (some dispatched) → DISPATCHED (fully).
// Dispatch-level: DISPATCHED → DELIVERED.
export type SaleStatus = 'PENDING' | 'PARTIAL' | 'DISPATCHED' | 'DELIVERED';
export type SaleProduct = 'PAPPU' | 'HUSK' | 'WASTE' | 'TPS' | 'SHELL' | 'PRECLEANER_DUST' | 'NALLA_POKKULU' | 'NALLA_CHINTAPANDU';

// A single physical dispatch (one lorry) shipped against a SaleOrder.
export interface SaleDispatch {
  id: string;
  saleOrderId: string;
  saleOrder?: SaleOrder;
  dispatchDate: string;
  weightKg: number; // actual dispatched weight, per RVP kata (kg)
  gstAmount: string;
  freightCharge: string;
  status: SaleStatus; // DISPATCHED | DELIVERED
  vehicleNumber: string | null;
  driverName?: string | null;
  driverPhone?: string | null;
  kataFileUrl?: string | null;
  transportId?: string | null;
  transport?: Transport | null;
  transportProvider?: string | null; // 'SURYA' | 'KNM' | 'OTHER' or transport name
  customRetention?: string | number | null;
  customHamali?: string | number | null;
  customKata?: string | number | null;
  freightAdditions?: FreightCostItem[] | null;
  freightDeductions?: FreightCostItem[] | null;
  /** Agency (on-account) payment this trip was ticked off against - shows as Paid. */
  agencyPaymentId?: string | null;
  // XS Pappu: kg of this shipment served from yield surplus above the assumed
  // 60% out-turn. Draws no black seed and carries no seed cost. A quantity, not
  // a flag - one lorry can be part-backed and part-surplus.
  excessOutKg?: number | null;
  excessOutNote?: string | null;
  // Byproducts only: this shipment sold out of transferred stock rather than
  // straight off the factory. Pure reporting tag, no cost effect.
  fromTransfer?: boolean;
  transferWeightKg?: number | null;
  transferLocation?: string | null;
  receivedDate?: string | null;
  deliveredDate?: string | null;
  buyerKataKg?: number | null;
  internalWeightKg?: number | null;
  shortageKg?: number | null;
  creditNoteAmount?: string | number | null;
  tdsAmount?: string | number | null;
  buyerKataFileUrl?: string | null;
  invoiceNumber: string | null;
  invoiceSeq?: number | null;
  invoiceFy?: string | null;
  invoiceDate?: string | null;
  // Surya Road Lines lorry receipt (GC note) printed at dispatch.
  lrNumber?: string | null;
  lrDate?: string | null;
  lrBags?: number | null;
  lrKgPerBag?: number | null;
  createdAt: string;
  // Buyer receipts linked to this shipment (embedded by the sales list so the
  // page can show it as Paid once cleared).
  receipts?: Receipt[];
  // Credit notes linked to this shipment.
  creditNotes?: CreditNote[];
  // Email delivery logs linked to this shipment
  emailLogs?: EmailLog[];

  // E-Invoice (IRN) details
  irn?: string | null;
  irnAckNo?: string | null;
  irnAckDate?: string | null;
  irnSignedQr?: string | null;
  irnStatus?: string | null;
  irnCancelledDate?: string | null;

  // E-Way Bill details
  ewbNumber?: string | null;
  ewbDate?: string | null;
  ewbValidUpto?: string | null;
  ewbStatus?: string | null;
  ewbCancelledDate?: string | null;
  ewbDistance?: number | null;
  ewbTransMode?: string | null;
  ewbVehicleType?: string | null;
  ewbTransDocNo?: string | null;
  ewbTransDocDate?: string | null;
}

export interface SaleOrder {
  id: string;
  // Our own order number, RVP-<NICK>/<NN>/<FY> (e.g. RVP-SOH/05/2627), allocated
  // at booking. Null on orders booked before the scheme existed.
  orderNumber?: string | null;
  saleDate: string;
  product: SaleProduct;
  buyerId: string;
  buyer?: Party;
  // Set on the monthly order a fixed-price sale (husk) contract books.
  saleContractId?: string | null;
  contractMonth?: string | null;
  saleContract?: { id: string; contractNo: string } | null;
  brokerId: string | null;
  broker?: Broker | null;
  tonnageKg: number; // total weight ORDERED, per RVP kata (kg)
  ratePerKg: string;
  gstAmount: string;
  gstExempt: boolean;
  brokerageRatePerKg: string;
  destination: string | null;
  freightCharge: string;
  // BASE = sold ex-works on the buyer's lorry (no freight of ours); DELIVERY =
  // the rate is landed at their place and we bear the freight.
  priceType: 'BASE' | 'DELIVERY';
  status: SaleStatus;
  marginOverride: boolean;
  dueDays?: number | null;
  reminderDate?: string | null;
  poNumber?: string | null;
  poDate?: string | null;
  buyerAddressId?: string | null;
  buyerAddress?: string | null;
  buyerCity?: string | null;
  buyerState?: string | null;
  buyerPincode?: string | null;
  buyerGstin?: string | null;
  buyerPhone?: string | null;
  buyerPhone2?: string | null;
  buyerLocationLink?: string | null;
  // Set once the order is finished with tonnage still unshipped on paper -
  // either the final lorry landed within the Settings tolerance (24.87 t on a
  // 25 t husk booking) or the user short-closed it. tonnageKg is never rewritten.
  closedAt?: string | null;
  closeReason?: string | null;
  // Kg counted against the booking that went on another order's lorry
  // (already inside dispatchedKg). 0 on almost every order.
  qtyAdjustKg?: number;
  qtyAdjustNote?: string | null;
  // Dispatches (shipments) + server-computed fulfilment fields.
  dispatches?: SaleDispatch[];
  dispatchedKg?: number;
  // Still to ship. Always 0 on a closed order - the balance is not coming.
  remainingKg?: number;
  // The unshipped gap on a closed order (0 while it is still open).
  shortKg?: number;
  createdAt: string;
}

export type NoteStatus = 'ISSUED' | 'CANCELLED';

interface NoteBase {
  id: string;
  noteNumber: string;
  noteSeq: number;
  noteFy: string;
  noteDate: string;
  partyId: string;
  party?: Party;
  saleDispatchId?: string | null;
  saleDispatch?: SaleDispatch | null;
  reason: string;
  quantity?: string | null;
  rate?: string | null;
  taxableValue: string;
  gstRate: string;
  gstAmount: string;
  totalAmount: string;
  status: NoteStatus;
  createdAt: string;
  irn?: string | null;
  irnAckNo?: string | null;
  irnAckDate?: string | null;
  irnSignedQr?: string | null;
  irnStatus?: 'GENERATED' | 'CANCELLED' | null;
  irnCancelledDate?: string | null;
}

export type CreditNote = NoteBase;
export type DebitNote = NoteBase;

// A shortage already posted to the party ledger (dispatch or receipt level) with
// no formal CreditNote raised yet - surfaced on the Credit/Debit Notes page so it
// can be turned into an actual document.
export interface PendingCreditNote {
  saleDispatchId: string;
  invoiceNumber: string | null;
  date: string;
  partyId: string;
  partyName: string;
  shortageKg: number | null;
  /** shortageKg was back-derived from the amount (no buyer kata slip on the dispatch). */
  shortageKgDerived?: boolean;
  taxableValue: number;
  gstRate: number;
  gstAmount: number;
  totalAmount: number;
  /** Shortage already deducted on the party ledger; differs from totalAmount only
   *  when the stored figure was keyed in wrong (typically GST applied twice). */
  ledgerAmount?: number;
  source: 'DISPATCH' | 'RECEIPT';
}

export type EmailDocumentType = 'INVOICE' | 'EWB' | 'CREDIT_NOTE' | 'DEBIT_NOTE';
export type EmailStatus = 'SENT' | 'FAILED' | 'DELIVERED' | 'OPENED' | 'CLICKED' | 'BOUNCED' | 'COMPLAINED';

export interface EmailLog {
  id: string;
  partyId: string;
  party?: Party;
  documentType: EmailDocumentType;
  saleDispatchId?: string | null;
  creditNoteId?: string | null;
  debitNoteId?: string | null;
  referenceLabel: string;
  recipientEmail: string;
  subject: string;
  resendMessageId?: string | null;
  status: EmailStatus;
  errorMessage?: string | null;
  deliveredAt?: string | null;
  openedAt?: string | null;
  clickedAt?: string | null;
  bouncedAt?: string | null;
  sentAt: string;
}

export interface EmailLogStats {
  total: number;
  sent: number;
  delivered: number;
  opened: number;
  failed: number;
  bounced: number;
}

/**
 * A lorry the transporter booked over WhatsApp, parsed off the message and held
 * in the register until a dispatch goes out on that lorry number.
 */
export type LorryConfirmationStatus = 'WAITING' | 'USED' | 'DISMISSED' | 'DRAFT' | 'CONFIRMED';

export interface LorryConfirmation {
  id: string;
  fromPhone: string;
  rawText: string;
  messageDate: string | null;
  fromPlace: string | null;
  toPlace: string | null;
  tonnageKg: number | null;
  lorryNumber: string | null;
  driverName: string | null;
  driverPhone: string | null;
  freightAmount: string | number | null;
  status: LorryConfirmationStatus;
  saleDispatchId: string | null;
  createdAt: string;
  /** The agency behind this booking, resolved by the lookup endpoint. */
  transportId?: string | null;
  transportName?: string | null;
  // The shipment this booking went out on, embedded by the list endpoint.
  dispatch?: {
    id: string;
    dispatchDate: string;
    invoiceNumber: string | null;
    buyer: string | null;
    destination: string | null;
  } | null;
  // --- Inbound (purchase) lorries -------------------------------------------
  direction?: 'INBOUND' | 'OUTBOUND';
  /** DDMON-NN, quoted back by the transporter on the first line. */
  requirementCode?: string | null;
  purchaseOrderId?: string | null;
  /** When the driver was sent the factory pin and gate numbers. */
  driverBriefSentAt?: string | null;
  driverLanguage?: 'EN' | 'TE' | 'TA' | 'KN' | 'HI' | null;
  /** The purchase requirement this booking came in against. */
  requirement?: {
    id: string;
    poNumber: string | null;
    supplier: string | null;
    tonnageKg: number;
  } | null;
}

export interface CompanyProfile {
  id: string;
  name: string;
  legalName?: string | null;
  tradeName?: string | null;
  address: string | null;
  gstin: string | null;
  stateName: string | null;
  stateCode: string | null;
  pincode?: string | null;
  contact: string | null;
  companyBccEmail?: string | null;
  // E-Way Bill "Dispatch From" block (Settings → Invoice Setup).
  dispatchFromPlace?: string | null;
  dispatchFromAddress1?: string | null;
  dispatchFromAddress2?: string | null;
  dispatchFromPincode?: string | null;
  bankAccountName: string | null;
  bankName: string | null;
  bankAccountNumber: string | null;
  bankBranchIfsc: string | null;
  invoicePrefix: string;
  nextInvoiceSeq?: number | null;
  nextUrsInvoiceSeq?: number | null;
  currentNextRvpSeq?: number;
  currentNextUrsSeq?: number;
  maxExistingRvpSeq?: number;
  maxExistingUrsSeq?: number;
  /** Invoice numbers raised and then withdrawn - kept nil, never reissued. */
  voidedInvoiceNumbers?: VoidedInvoiceNumber[];
  currentFy?: string;
  companyVehicles?: string | null;
  /** Who an arriving driver rings at the gate - sent in the inbound driver brief. */
  driverContactName?: string | null;
  driverContactPhone?: string | null;
  // Approach rings for arriving purchase lorries, in km from the factory.
  // The first messages the team, the second raises the kata ticket.
  inboundApproachRingKm?: number;
  inboundGateRingKm?: number;
  inboundApproachAlertsEnabled?: boolean;
  ownerWhatsappNumber?: string | null;
  // JSON string: [{ name, phone }] - up to 3 internal-alert recipients.
  alertRecipients?: string | null;
  whatsappTestMode?: boolean;
  whatsappTestNumber?: string | null;
  // Self mode: when ON, every message to an external recipient (parties, brokers,
  // drivers, hamali, transporters) is redirected to the owner number; owner /
  // internal alerts still reach their real recipients. Toggled from the top bar.
  whatsappSelfMode?: boolean;
  // Owner daily digest on/off toggles (Settings -> WhatsApp -> Owner Daily Messages).
  ownerDuesDigestEnabled?: boolean;
  ownerDueTodayDigestEnabled?: boolean;
  ownerBusinessSnapshotEnabled?: boolean;
  ownerWeeklySummaryEnabled?: boolean;
  ownerDispatchReminderEnabled?: boolean;
  partyDueTodayReminderEnabled?: boolean;
  partyDueTodayReminderCron?: string;
  partyDueTodayReminderTarget?: 'PARTY' | 'BROKER' | 'BOTH';
  freightRetentionPerTrip?: string | number;
  // How far under the booked tonnage a final lorry may land and still close the
  // sale order (% of ordered weight). Pappu is bagged and lands close; husk and
  // the other loose byproducts vary far more, so they get their own figure.
  saleCloseTolerancePct?: string | number;
  saleCloseToleranceByproductPct?: string | number;
  // Days a PO may sit PENDING before the arrival-reminder popup nags. 0 = off.
  poReminderDays?: string | number;
  openingItc?: string | number;
  invoiceLayout?: string | null;

  // TaxPro GSP Config
  taxproGspId?: string | null;
  taxproGspSecret?: string | null;
  taxproGstUser?: string | null;
  taxproGstPass?: string | null;
  taxproEwbUser?: string | null;
  taxproEwbPass?: string | null;
  taxproSandbox?: boolean;
  signatureHeight?: number | null;
  stampSize?: number | null;
}

export interface ProductTaxInfo {
  id: string;
  product: SaleProduct;
  hsn: string | null;
  hsnExempt: string | null;
  description: string | null;
  gstRate: number | string | null; // GST % (Prisma Decimal serializes as string)
}

export type AccountType = 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE';
export type DiscountType = 'WEIGHT' | 'PRICE' | 'AMOUNT';

export interface Account {
  id: string;
  code: string;
  name: string;
  type: AccountType;
  debits: number;
  credits: number;
  balance: number;
}

export interface JournalEntry {
  id: string;
  date: string;
  reference: string | null;
  description: string;
  createdAt: string;
  lines: JournalLine[];
}

export interface JournalLine {
  id: string;
  journalEntryId: string;
  accountId: string;
  account?: Account;
  debit: string;
  credit: string;
  costCenter: string | null;
}

// ── Tally-style grouped chart of accounts ──
export type GroupNature = 'ASSETS' | 'LIABILITIES' | 'INCOME' | 'EXPENSES';
export type StatementType = 'BALANCE_SHEET' | 'PROFIT_LOSS';

export interface LedgerNode {
  id: string;
  code: string;
  name: string;
  type: AccountType;
  openingBalance: number;
  debits: number;
  credits: number;
  closing: number; // signed: +Dr / −Cr
}

export interface GroupNode {
  id: string;
  name: string;
  nature: GroupNature;
  statement: StatementType;
  sortOrder: number;
  ledgers: LedgerNode[];
  children: GroupNode[];
  subtotal: number; // signed
}

// ── Balance Sheet / Profit & Loss report payloads (display amounts: normal-positive) ──
export interface ReportLedger {
  code: string;
  name: string;
  amount: number;
}
export interface ReportGroup {
  name: string;
  amount: number;
  code?: string;
  ledgers?: ReportLedger[];
  children?: ReportGroup[];
}
export interface BalanceSheet {
  asOf: string;
  liabilities: ReportGroup[];
  assets: ReportGroup[];
  totals: { liabilities: number; assets: number; difference: number; balanced: boolean };
  profitAndLoss: { totalIncome: number; totalExpenses: number; netProfit: number };
}
/** Headline P&L KPIs for one period (server `kpisOf`). Null % = no revenue. */
export interface ProfitLossKpis {
  revenue: number;
  pappuRevenue: number;
  pappuProfit: number;
  byproductIncome: number;
  otherIncome: number;
  overheads: number;
  huskPoolNet: number;
  unfixedAdjustment: number;
  netProfit: number;
  netMarginPct: number | null;
  pappuMarginPct: number | null;
  overheadPct: number | null;
  pappuTonnes: number;
  profitPerTonne: number | null;
  lockedOrders: number;
}

export type ProfitLossSeriesPoint = ProfitLossKpis & {
  label: string;
  from: string;
  to: string;
  /** Overheads per husk-expense key for the bucket (zero lines omitted). */
  overheadsByLedger: Record<string, number>;
  pappuSeedCost: number;
  pappuFreight: number;
  pappuSeedKg: number;
  /** Storage-loan interest capitalised / paid, plus the overhead interest lines. */
  interest: { capitalised: number; paidToBank: number; unabsorbed: number; cc: number; termLoan: number };
  /** Average confirmed market quote (₹/kg) over the bucket; null = no quotes. */
  marketBlackSeed: number | null;
  marketWhitePappu: number | null;
};

/** One locked Pappu order in a P&L window (GET /reports/profit-loss/orders). */
export interface ProfitLossOrder {
  orderId: string;
  orderNumber: string | null;
  buyer: string;
  destination: string;
  saleDate: string;
  lockedAt: string;
  kg: number;
  revenue: number;
  seedCost: number;
  freight: number;
  margin: number;
  marginPct: number;
  marginPerKg: number;
  excessOutKg: number;
}

export interface ProfitLossSeries {
  granularity: 'week' | 'month';
  points: ProfitLossSeriesPoint[];
  /** Comparison-period buckets aligned by index (when `compare` was sent). */
  previous: ProfitLossSeriesPoint[] | null;
  /** Husk-expense key -> display label. */
  ledgerNames: Record<string, string>;
}

/** Response of GET /reports/profit-loss (ranged, with optional comparison). */
export interface ProfitLossReport extends ProfitLoss {
  from: string | null;
  to: string | null;
  kpis: ProfitLossKpis;
  comparison: {
    mode: 'prev' | 'yoy';
    from: string;
    to: string;
    summary: ProfitLoss;
    kpis: ProfitLossKpis;
  } | null;
}

export interface ProfitLoss {
  period: string;
  pappu: {
    revenue?: number;
    seedCost?: number;
    freight?: number;
    kg?: number;
    profitLoss: number;
    estimatedProfit?: number;
    lockedProfit?: number;
    orders: number;
    lockedOrders?: number;
  };
  huskPool: {
    byproductIncome: number;
    byproducts: { product: string; amount: number }[];
    otherIncomeTotal: number;
    incomeLines: { code: string; name: string; amount: number }[];
    overheadExpenses: number;
    overheadLedgers: { code: string; name: string; amount: number }[];
    net: number;
    isDeficit: boolean;
  };
  /** Price differences booked when unfixed-price contracts were fixed (GST excluded). */
  unfixedAdjustments?: {
    total: number;
    lines: { id: string; contractNo: string; partyName: string; fixDate: string | null; finalRate: number; amount: number }[];
  };
  totals: {
    netProfit: number;
    estimatedNetProfit?: number;
    lockedNetProfit?: number;
    isProfit: boolean;
    isLockedProfit?: boolean;
  };
}

export interface OtherIncomeEntry {
  id: string;
  date: string;
  label: string;
  amount: string;
  note: string | null;
  createdAt: string;
}

export interface FreightRate {
  id: string;
  destination: string;
  ratePerTonne: string;
  updatedAt: string;
}

export interface HamaliRate {
  id: string;
  key: string;
  label: string;
  ratePerTonne: string; // Total ₹/tonne
  lorryPerTonne: string; // collected from the driver (off freight)
  marginPerTonne: string; // company P/L benefit
  isCustom: boolean;
  sortOrder: number;
  updatedAt: string;
}

export interface SiloInventory {
  id: string;
  itemType: string;
  location: string;
  weightKg: number;
  totalValue: string;
  updatedAt: string;
}

export type PaymentType =
  | 'SUPPLIER'
  | 'TRANSPORTER'
  | 'TRANSPORTER_INWARD'
  | 'TRANSPORTER_OUTWARD'
  | 'BROKER'
  | 'TRANSPORT'
  | 'OTHER'
  | 'DIESEL'
  | 'ELECTRICITY'
  | 'HAMALI'
  | 'MAINTENANCE'
  | 'DRAWINGS'
  | 'GUNNY_BAGS';

export interface Payment {
  id: string;
  date: string;
  amount: string;
  type: PaymentType;
  partyId: string | null;
  purchaseId?: string | null;
  party?: Party | null;
  brokerId: string | null;
  broker?: Broker | null;
  lorryNumber?: string | null;
  // Set when the freight payment went to a transport agency as a whole rather
  // than to one lorry - how single-owner fleets are settled. The agency's
  // ledger picks the payment up by this, not by a lorry number.
  transportId?: string | null;
  payee?: string | null;
  reference?: string | null;
  description?: string | null;
  hamaliVerificationId?: string | null;
  // Set when this row is the payment side of a party set-off - the bill was
  // knocked off against a sale invoice, no cash left the bank.
  setOffId?: string | null;
}

export interface OutstandingBalance {
  partyId: string;
  partyName: string;
  balance: number; // positive = they owe us, negative = we owe them
}

export interface BankAccount {
  id: string;
  bankName: string;
  accountNumber: string;
  ifscCode: string;
  branch?: string;
  holderName: string;
  balance: number;
}

export type ManualHamaliType =
  | 'BAG_CUTTING_NORMAL'
  | 'BAG_CUTTING_DISTANCE'
  | 'PAPPU_NET'
  | 'TPS_BROKENS_PACKING'
  | 'TAMARIND_BYPRODUCTS_PACKING'
  | 'TAMARIND_PRECLEANER'
  | 'PRECLEANER_DUST'
  | 'PAPPU_TRANSFER'
  | 'TARBAL_FEE'
  | 'MISC'
  | 'PAID'
  | 'ADVANCE';

export interface ManualHamaliCost {
  id: string;
  date: string;
  type: ManualHamaliType;
  bags: number | null;
  ratePerBag: string | null;
  weightKg: number | null;
  ratePerTonne: string | null;
  toLocation: string | null;
  lorryNumber: string | null;
  amount: string;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
}

// A reconciliation checkpoint on the Hamali Report: crew dues verified with the
// crew through `asOfDate`. Verify-only - no money movement.
export interface HamaliVerification {
  id: string;
  asOfDate: string;
  periodStart: string | null;
  crewTotal: string;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
  // Crew-settlement payments booked against this squared-off period.
  payments?: { id: string; amount: string; date: string; reference: string | null }[];
}

export type ReceiptType =
  | 'BUYER'
  | 'GUNNY_BAGS_SALE'
  | 'SCRAP_SALE'
  | 'HAMALI_INCOME'
  | 'INTEREST_INCOME'
  | 'OTHER_INCOME'
  | 'OTHER';

export interface Receipt {
  id: string;
  date: string;
  amount: string;
  tdsAmount: string | null;
  shortageAmount: string | null;
  type: ReceiptType;
  partyId: string | null;
  saleDispatchId?: string | null;
  party?: Party | null;
  payer: string | null;
  reference: string | null;
  description: string | null;
  journalEntryId: string | null;
  createdAt: string;
  // Set when this row is the collection side of a party set-off - the invoice
  // was knocked off against a purchase bill, no cash was received.
  setOffId?: string | null;
}

// --- Party set-off (contra) -------------------------------------------------

/** One open purchase bill offered to the set-off dialog. */
export interface SetOffOpenPurchase {
  kind: 'GRAIN' | 'DUST';
  id: string;
  date: string;
  invoiceNumber: string | null;
  lorryNumber: string | null;
  totalAmount: number;
  outstanding: number;
}

/** One open sale invoice offered to the set-off dialog. */
export interface SetOffOpenSale {
  saleDispatchId: string;
  date: string;
  invoiceNumber: string | null;
  vehicleNumber: string | null;
  product: string;
  totalAmount: number;
  outstanding: number;
}

export interface SetOffOpenItems {
  party: { id: string; name: string };
  purchases: SetOffOpenPurchase[];
  sales: SetOffOpenSale[];
  totals: { payable: number; receivable: number };
}

/** A purchase bill this set-off cleared (the payment-side leg). */
export interface SetOffPurchaseLeg {
  legId: string;
  kind: 'GRAIN' | 'DUST';
  id: string | null;
  amount: string;
  invoiceNumber: string | null;
  lorryNumber: string | null;
}

/** A sale invoice this set-off cleared (the collection-side leg). */
export interface SetOffSaleLeg {
  legId: string;
  saleDispatchId: string | null;
  amount: string;
  invoiceNumber: string | null;
  vehicleNumber: string | null;
  product: string | null;
}

/** One recorded knock-off, with both sides spelled out. */
export interface SetOff {
  id: string;
  date: string;
  amount: string;
  note: string | null;
  party: { id: string; name: string };
  journalEntryId: string | null;
  createdAt: string;
  purchases: SetOffPurchaseLeg[];
  sales: SetOffSaleLeg[];
}

// --- Party Ledger -----------------------------------------------------------

export type LedgerKind = 'PURCHASE' | 'SALE' | 'PAYMENT' | 'RECEIPT' | 'CREDIT_NOTE' | 'TDS' | 'SHORTAGE' | 'SET_OFF';
export type BalanceType = 'DR' | 'CR';
export type BunkerPlace = 'A' | 'B';

export interface PartyLedgerSummary {
  openingBalance?: number;
  openingBalanceType?: BalanceType;
  totalDebit: number;
  totalCredit: number;
  balance: number; // absolute value
  balanceType: BalanceType;
  purchaseTotal: number;
  saleTotal: number;
  paidTotal: number;
  receivedTotal: number;
  /** Knocked off against this party's own bills - settled without cash moving. */
  setOffTotal: number;
  totalBusiness: number;
  transactionCount: number;
  pendingCount: number;
  lastTxnDate: string | null;
}

export type PartyLedgerRow = Party & PartyLedgerSummary;

export interface PartyLedgerTxn {
  id: string;
  date: string;
  kind: LedgerKind;
  particulars: string;
  invoiceNumber: string | null;
  vehicleNumber: string | null;
  reference: string | null;
  utr: string | null;
  transferredDate: string | null;
  weightKg: number | null;
  ratePerKg: number | null;
  product: string | null;
  debit: number;
  credit: number;
  status: string;
  runningBalance: number;
}

export interface PartyLedgerDetail {
  party: Party;
  summary: PartyLedgerSummary;
  transactions: PartyLedgerTxn[];
}

// --- GST report -------------------------------------------------------------

export interface GstSalesLine {
  id: string;
  date: string;
  invoiceNumber: string | null;
  partyName: string;
  gstin: string | null;
  stateName: string | null;
  product: string;
  weightKg: number;
  taxableValue: number;
  gstRate: number;
  gstAmount: number;
  igst: number;
  cgst: number;
  sgst: number;
  invoiceTotal: number;
}

export interface GstNoteLine {
  id: string;
  date: string;
  noteNumber: string;
  partyName: string;
  gstin: string | null;
  reason: string;
  taxableValue: number;
  gstRate: number;
  gstAmount: number;
  igst: number;
  cgst: number;
  sgst: number;
  total: number;
}

export interface GstPurchaseLine {
  id: string;
  date: string;
  invoiceNumber: string;
  poNumber: string | null;
  partyName: string;
  gstin: string | null;
  stateName: string | null;
  weightKg: number;
  taxableValue: number;
  gstRate: number;
  gstAmount: number;
  igst: number;
  cgst: number;
  sgst: number;
  invoiceTotal: number;
  /** Supplementary invoice for a fixed unfixed-price contract's price difference. */
  supplementary?: boolean;
  /** A Cut Bill (farmer / URP purchase invoice raised from the Cut Bill page). */
  cutBill?: boolean;
}

export interface GstReport {
  period: { from: string; to: string; fy: string };
  company: { name: string; gstin: string | null; stateName: string | null; stateCode: string | null } | null;
  output: {
    sales: GstSalesLine[];
    creditNotes: GstNoteLine[];
    debitNotes: GstNoteLine[];
    taxableTotal: number;
    igstTotal: number;
    cgstTotal: number;
    sgstTotal: number;
    gstTotal: number;
    cnGstTotal: number;
    dnGstTotal: number;
    netOutputTax: number;
  };
  input: {
    purchases: GstPurchaseLine[];
    openingItc: number;
    taxableTotal: number;
    igstTotal: number;
    cgstTotal: number;
    sgstTotal: number;
    gstTotal: number;
    totalItcAvailable: number;
    /** Cut Bills on nil-rated farmer produce: GSTR-3B table 5. */
    nilRated?: {
      lines: { id: string; date: string; invoiceNumber: string; partyName: string; stateName: string | null; weightKg: number; ratePerKg: number; value: number; interState: boolean }[];
      interState: number;
      intraState: number;
      total: number;
    };
  };
  summary: {
    outputTax: number;
    creditNoteTax: number;
    debitNoteTax: number;
    netOutputTax: number;
    openingItc: number;
    currentInputTaxCredit: number;
    inputTaxCredit: number;
    netPayable: number;
  };
}

// --- TDS report -------------------------------------------------------------

export interface TdsEntry {
  id: string;
  date: string;
  deductorName: string;
  gstin: string | null;
  pan: string | null;
  invoiceNumber: string | null;
  section: string;
  saleValue: number;
  tdsRate: number;
  tdsAmount: number;
  source: 'RECEIPT' | 'DISPATCH';
}

export interface TdsDeductorSummary {
  deductorName: string;
  gstin: string | null;
  pan: string | null;
  entryCount: number;
  saleValue: number;
  tdsAmount: number;
}

export interface TdsReport {
  period: { from: string; to: string; fy: string };
  entries: TdsEntry[];
  byDeductor: TdsDeductorSummary[];
  summary: {
    totalSaleValue: number;
    totalTds: number;
    entryCount: number;
    deductorCount: number;
  };
}

// --- Notes, Comments & Reminders --------------------------------------------

export type UserNoteCategory = 'NOTE' | 'REMINDER' | 'TODO' | 'COMMENT';
export type UserNotePriority = 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
export type UserNoteStatus = 'PENDING' | 'COMPLETED';

export interface UserNote {
  id: string;
  title: string | null;
  content: string;
  category: UserNoteCategory;
  priority: UserNotePriority;
  isReminder: boolean;
  reminderDate: string | null;
  status: UserNoteStatus;
  color: string | null;
  pinned: boolean;
  pagePath: string | null;
  pageLabel: string | null;
  userId: string | null;
  userName: string;
  userRole: string;
  completedAt: string | null;
  completedById: string | null;
  completedByName: string | null;
  createdAt: string;
  updatedAt: string;
}

// --- Dues on this Day (Party & Broker Payment Reminders) -------------------

export interface DueOnDateInvoice {
  dispatchId: string;
  invoiceNumber: string;
  buyerId: string;
  buyerName: string;
  buyerPhone: string | null;
  buyerPhone2?: string | null;
  buyerWaLanguage?: WaLanguage;
  brokerId: string | null;
  brokerName: string | null;
  brokerPhone: string | null;
  brokerWaLanguage?: WaLanguage;
  product: SaleProduct;
  vehicleNumber: string | null;
  billAmount: number;
  outstanding: number;
  dueDate: string;
  billDate: string;
  overdue: boolean;
  inTransit: boolean;
  dueDays: number;
  partiallyPaid: boolean;
  lastSentAt: string | null;
  lastSentStatus: string | null;
}

export interface DuesOnDateResponse {
  date: string;
  invoices: DueOnDateInvoice[];
  stats: {
    totalInvoices: number;
    totalAmount: number;
    buyersCount: number;
    brokersCount: number;
    sentTodayCount: number;
  };
  schedule: {
    enabled: boolean;
    cron: string;
    schedule: string;
    target: 'PARTY' | 'BROKER' | 'BOTH';
    lastSentAt: string | null;
  };
}

export interface MaintenanceStatus {
  enabled: boolean;
  isUnderMaintenance: boolean;
  title: string;
  message: string;
  startedAt: string | null;
  endsAt: string | null;
  secondsLeft: number;
  durationMinutes: number;
  contactInfo: string | null;
  updatedAt: string;
  updatedByName?: string | null;
}

export interface MaintenanceConfig {
  id: number;
  enabled: boolean;
  title: string;
  message: string;
  startedAt: string;
  endsAt: string | null;
  durationMinutes: number;
  scope: string;
  contactInfo: string | null;
  updatedById: string | null;
  updatedByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WeighbridgeTicket {
  id: string;
  ticketNo: number;
  vehicleNumber: string;
  vehicleType: 'LORRY' | 'TRACTOR' | 'AUTO' | 'TANKER' | 'OTHER' | string;
  tripType: 'FIRST' | 'SECOND' | 'SINGLE' | string;
  partyName: string | null;
  partyMobile: string | null;
  material: string | null;
  loadType: 'LOAD' | 'EMPTY' | string;
  billType: 'CASH' | 'CREDIT' | string;
  amount: number;
  firstWeightKg: number | null;
  secondWeightKg: number | null;
  netWeightKg: number | null;
  firstWeighedAt: string | null;
  secondWeighedAt: string | null;
  status: 'PENDING_SECOND' | 'COMPLETED' | 'CANCELLED' | string;
  operatorName: string | null;
  remarks: string | null;
  cam1PhotoUrl?: string | null;
  cam2PhotoUrl?: string | null;
  secondCam1PhotoUrl?: string | null;
  secondCam2PhotoUrl?: string | null;
  paymentStatus: 'PENDING' | 'PAID' | 'CREDIT' | 'NOT_REQUIRED' | string;
  paidAmount: number;
  paidAt: string | null;
  paymentVerifiedBy: string | null;
  paymentReference: string | null;
  slipWhatsappSentAt: string | null;
  secondWeightReminderSentAt: string | null;
  isStorageTransfer: boolean;
  storageLocation: string | null;
  transferDirection: 'STORAGE_TO_RVP' | 'RVP_TO_STORAGE' | string | null;
  /** Target net set on the first weight; the recorded second weight hits it. */
  targetNetKg?: number | null;
  /** Real scale reading / real net when a target was applied. */
  actualSecondWeightKg?: number | null;
  actualNetWeightKg?: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface InternalWeightRecord {
  id: string;
  vehicleNumber: string;
  partyName?: string | null;
  partyId?: string | null;
  weightKg: number;
  material: string;
  weighedAt: string;
  used: boolean;
  usedAt?: string | null;
  saleDispatchId?: string | null;
  createdAt: string;
}

// ---------------------------------------------------------------- loading calendar --

export type DispatchSlotStatus = 'PLANNED' | 'REQUESTED' | 'CONFIRMED' | 'LOADED' | 'CANCELLED';

/** One planned lorry on the loading calendar (one slot = one lorry = one order). */
export interface DispatchSlot {
  id: string;
  code: string;
  date: string;
  dateKey: string;
  seq: number;
  vehicleClassKg: number;
  plannedKg: number;
  loadingPoint: string;
  saleOrderId: string;
  transportId: string | null;
  transport: { id: string; name: string; phone: string | null; phone2: string | null } | null;
  status: DispatchSlotStatus;
  lorryNumber: string | null;
  driverName: string | null;
  driverPhone: string | null;
  notes: string | null;
  requestedAt: string | null;
  confirmedAt: string | null;
  saleDispatchId: string | null;
  saleOrder: {
    id: string;
    product: string;
    buyerId: string;
    buyerName: string;
    destination: string | null;
    tonnageKg: number;
    dispatchedKg: number;
    remainingKg: number;
    reminderDate: string | null;
  };
}

/** An order with tonnage still to ship, split shipped / planned / unplanned. */
export interface DispatchBacklogOrder {
  id: string;
  saleDate: string;
  product: string;
  buyerId: string;
  buyerName: string;
  destination: string | null;
  reminderDate: string | null;
  tonnageKg: number;
  dispatchedKg: number;
  remainingKg: number;
  plannedKg: number;
  unplannedKg: number;
}

export interface DispatchIndentPreview {
  transport: { id: string; name: string; phone: string | null; phone2: string | null };
  date: string;
  revision: boolean;
  slotCount: number;
  totalKg: number;
  message: string;
}

export interface VoidedInvoiceNumber {
  invoiceNumber: string;
  invoiceSeries: string;
  invoiceSeq: number;
  invoiceDate?: string | null;
  buyerName?: string | null;
  reason?: string | null;
  voidedAt: string;
}

/** Stock → Pappu Stock: a mill → storage transfer (it is also its ₹270/t hamali charge). */
export interface PappuStockTransfer {
  id: string;
  date: string;
  toLocation: string;
  lorryNumber: string | null;
  /** 50 kg bags; null on transfers recorded in kg before Dec 2026. */
  bags: number | null;
  weightKg: number;
  ratePerTonne: string | null;
  hamaliAmount: string;
  note: string | null;
  soldKg: number;
  remainingKg: number;
  createdAt: string;
}

/** A Pappu sale lorry lifted (fully or partly) out of a storage. */
export interface PappuStockSale {
  id: string;
  saleOrderId: string;
  dispatchDate: string;
  invoiceNumber: string | null;
  vehicleNumber: string | null;
  buyerName: string;
  location: string;
  fromStorageKg: number;
  totalWeightKg: number;
  status: string;
}

export interface PappuStockResponse {
  transfers: PappuStockTransfer[];
  sales: PappuStockSale[];
}
