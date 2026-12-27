/**
 * Which of the 52 Prisma models belong to a financial year, and how each one is
 * scoped to it. See docs/fy-archive-spec.md for the reasoning behind the classes.
 *
 * Until Phase 0 adds an `fyStart` column, scoping is expressed as a business-date
 * range (`dateField`) or a relation path to the parent that owns the date
 * (`scopeVia`). Both collapse to `where: { fyStart }` once the column exists, so
 * this registry is the only file that has to change then.
 */
import { fyLabelLong, fyLabelShort } from '../lib/istDate.js';

export type ModelClass =
  /** Shared across every FY. Snapshotted into `masters/` for FK resolution. */
  | 'MASTER'
  /** Owns a business date; the FY is derived from it. */
  | 'TXN'
  /** Inherits its parent document's FY - never computes its own. */
  | 'DERIVED'
  /** Ops audit trail. Archived, but excluded from accounting reconciliation. */
  | 'LOG'
  /** Current state or a multi-year entity. Snapshotted whole, never date-sliced. */
  | 'SPANNING'
  /** Already FY-keyed by a label string. */
  | 'COUNTER'
  /** Never archived. */
  | 'EXCLUDED';

export interface ArchiveModel {
  /** Prisma model name (PascalCase). Also the archive entry's base filename. */
  name: string;
  /** PrismaClient delegate key (camelCase). */
  delegate: string;
  cls: ModelClass;
  /**
   * Position in the archive's FK-safe insert order. Written into the filename as
   * a zero-padded prefix so an importer can insert in filename order without
   * knowing the schema. Gaps are deliberate - new models slot in between.
   */
  order: number;
  /** Business-date column, for TXN and LOG models. */
  dateField?: string;
  /**
   * Prisma `where` fragment scoping a DERIVED model through its parent's date.
   * Receives the FY's half-open UTC range.
   */
  scopeVia?: (range: { from: Date; to: Date }) => Record<string, unknown>;
  /** COUNTER models: the FY label column and which label format it stores. */
  counter?: { field: string; format: 'short' | 'long' | 'compact' };
  /**
   * Columns stripped on export. Secrets and credentials that must never leave
   * the building in a file (see spec §2.6).
   */
  omit?: string[];
  /** Why this model is excluded / handled unusually. Surfaces in the docs. */
  note?: string;
}

const between = (range: { from: Date; to: Date }) => ({ gte: range.from, lt: range.to });

// ── Class M: Master ─────────────────────────────────────────────────────────
// No fyStart, ever. Shared across years so party ledgers and the chart of
// accounts stay continuous. Ordered so self-referential and cross-master FKs
// resolve on insert (AccountGroup's tree before Account; Party before the map).
const MASTERS: ArchiveModel[] = [
  { name: 'User', delegate: 'user', cls: 'MASTER', order: 10, omit: ['password', 'mfaSecret'],
    note: 'Password hashes and TOTP secrets never leave the building; mount re-links users by username. mfaSecret is omitted for the same reason as password - exporting it would hand over a working second factor for every enrolled account.' },
  { name: 'Party', delegate: 'party', cls: 'MASTER', order: 20 },
  { name: 'PartyAddress', delegate: 'partyAddress', cls: 'MASTER', order: 22 },
  { name: 'Transport', delegate: 'transport', cls: 'MASTER', order: 25 },
  // After Transport - it is a child of it, cascade-deleted with the agency.
  { name: 'TransportFreightRate', delegate: 'transportFreightRate', cls: 'MASTER', order: 26 },
  { name: 'KnmDriver', delegate: 'knmDriver', cls: 'MASTER', order: 28 },
  { name: 'Broker', delegate: 'broker', cls: 'MASTER', order: 30 },
  { name: 'AccountGroup', delegate: 'accountGroup', cls: 'MASTER', order: 40,
    note: 'Self-referential tree - insert parents before children on mount.' },
  { name: 'Account', delegate: 'account', cls: 'MASTER', order: 50,
    note: 'openingBalance is FY-specific data on a shared master; moves to AccountOpening in Phase 0.' },
  { name: 'FreightRate', delegate: 'freightRate', cls: 'MASTER', order: 60 },
  { name: 'HamaliRate', delegate: 'hamaliRate', cls: 'MASTER', order: 70 },
  { name: 'SubscriptionPlanConfig', delegate: 'subscriptionPlanConfig', cls: 'MASTER', order: 75,
    note: 'generatedThrough is a live cursor, not FY data - it carries forward untouched.' },
  { name: 'SalaryRecurrence', delegate: 'salaryRecurrence', cls: 'MASTER', order: 76,
    note: 'generatedThrough is a live cursor, not FY data - it carries forward untouched.' },
  { name: 'CompanyProfile', delegate: 'companyProfile', cls: 'MASTER', order: 80,
    omit: ['taxproGspId', 'taxproGspSecret', 'taxproGstUser', 'taxproGstPass', 'taxproEwbUser', 'taxproEwbPass'],
    note: 'GSP credentials stripped on export, preserved on the live row.' },
  { name: 'ProductTaxInfo', delegate: 'productTaxInfo', cls: 'MASTER', order: 90 },
  { name: 'TallyLedgerMap', delegate: 'tallyLedgerMap', cls: 'MASTER', order: 100 },
  { name: 'QualityParameter', delegate: 'qualityParameter', cls: 'MASTER', order: 105 },
];

// ── Classes T / D / L / S: the year's own rows ──────────────────────────────
// Insert order follows the FK graph: a row's referents always come first.
const TABLES: ArchiveModel[] = [
  // A deal runs across many months and can straddle a year end (deal in March,
  // fixed the next January), so it is snapshotted whole. Before PurchaseOrder:
  // the lorries point at it.
  { name: 'UnfixedContract', delegate: 'unfixedContract', cls: 'SPANNING', order: 5 },
  // One row per day, read across years (a deadline or a 31-March lookup).
  { name: 'UnfixedMarketRate', delegate: 'unfixedMarketRate', cls: 'SPANNING', order: 6 },
  // Daily market prices kept forever for multi-year trends and forecasts:
  // snapshotted whole, never sliced by FY or cleared at year end.
  { name: 'MarketPrice', delegate: 'marketPrice', cls: 'SPANNING', order: 7 },
  { name: 'MarketPriceEvent', delegate: 'marketPriceEvent', cls: 'SPANNING', order: 7 },
  { name: 'MarketPriceQuote', delegate: 'marketPriceQuote', cls: 'SPANNING', order: 7 },
  { name: 'MarketPriceReminder', delegate: 'marketPriceReminder', cls: 'LOG', order: 7, dateField: 'sentAt' },
  { name: 'PurchaseOrder', delegate: 'purchaseOrder', cls: 'TXN', order: 10, dateField: 'poDate' },
  { name: 'StockIn', delegate: 'stockIn', cls: 'TXN', order: 20, dateField: 'arrivalDate' },

  // Purchase is 1:1 with StockIn and is its accounting face. It has its own
  // operator-settable purchaseDate, but scoping on that would let the seed value
  // and the supplier payable fall into different years.
  { name: 'Purchase', delegate: 'purchase', cls: 'DERIVED', order: 30,
    scopeVia: (r) => ({ stockIn: { arrivalDate: between(r) } }) },
  { name: 'WeightVerification', delegate: 'weightVerification', cls: 'DERIVED', order: 40,
    scopeVia: (r) => ({ purchase: { stockIn: { arrivalDate: between(r) } } }) },

  // Milling is its own event: seed bought in March and milled in April is FY N+1
  // production. The purchaseId FK may therefore point at the previous year - see
  // spec §1.7 mechanism (d).
  { name: 'Processing', delegate: 'processing', cls: 'TXN', order: 50, dateField: 'processDate' },

  // Runs across months and FY ends, like UnfixedContract; before SaleOrder (orders point at it).
  { name: 'SaleContract', delegate: 'saleContract', cls: 'SPANNING', order: 59 },
  { name: 'SaleOrder', delegate: 'saleOrder', cls: 'TXN', order: 60, dateField: 'saleDate' },
  { name: 'SaleDispatch', delegate: 'saleDispatch', cls: 'TXN', order: 70, dateField: 'dispatchDate' },
  { name: 'DeliveryChallan', delegate: 'deliveryChallan', cls: 'TXN', order: 75, dateField: 'challanDate' },
  { name: 'CutBill', delegate: 'cutBill', cls: 'TXN', order: 76, dateField: 'billDate' },
  { name: 'SaleAllocation', delegate: 'saleAllocation', cls: 'DERIVED', order: 80,
    scopeVia: (r) => ({ saleOrder: { saleDate: between(r) } }) },

  { name: 'JournalEntry', delegate: 'journalEntry', cls: 'TXN', order: 90, dateField: 'date' },
  // Belongs to the year it closes; its journal ids are plain strings, no FK.
  { name: 'UnfixedProvision', delegate: 'unfixedProvision', cls: 'TXN', order: 95, dateField: 'fyEnd' },
  { name: 'JournalLine', delegate: 'journalLine', cls: 'DERIVED', order: 100,
    scopeVia: (r) => ({ journalEntry: { date: between(r) } }) },

  { name: 'CreditNote', delegate: 'creditNote', cls: 'TXN', order: 110, dateField: 'noteDate' },
  { name: 'DebitNote', delegate: 'debitNote', cls: 'TXN', order: 120, dateField: 'noteDate' },

  // A drawdown spans years by design - stamping it would hide an open loan from
  // the new year. Snapshotted whole; only its repayments are date-sliced.
  { name: 'BankLoan', delegate: 'bankLoan', cls: 'SPANNING', order: 130 },
  { name: 'PrivateLoan', delegate: 'privateLoan', cls: 'SPANNING', order: 135 },
  { name: 'LoanRepayment', delegate: 'loanRepayment', cls: 'TXN', order: 140, dateField: 'date' },
  { name: 'PrivateLoanRepayment', delegate: 'privateLoanRepayment', cls: 'TXN', order: 145, dateField: 'paymentDate' },

  { name: 'HamaliVerification', delegate: 'hamaliVerification', cls: 'TXN', order: 150, dateField: 'asOfDate' },
  { name: 'HamaliRoundedValue', delegate: 'hamaliRoundedValue', cls: 'SPANNING', order: 155 },
  { name: 'Payment', delegate: 'payment', cls: 'TXN', order: 160, dateField: 'date' },
  { name: 'Receipt', delegate: 'receipt', cls: 'TXN', order: 170, dateField: 'date' },
  { name: 'PartySetOff', delegate: 'partySetOff', cls: 'TXN', order: 175, dateField: 'date' },

  { name: 'DustPurchase', delegate: 'dustPurchase', cls: 'TXN', order: 180, dateField: 'purchaseDate' },
  { name: 'StockTransfer', delegate: 'stockTransfer', cls: 'TXN', order: 190, dateField: 'transferDate' },
  { name: 'ShellTransfer', delegate: 'shellTransfer', cls: 'TXN', order: 200, dateField: 'transferDate' },
  { name: 'HuskTransfer', delegate: 'huskTransfer', cls: 'TXN', order: 210, dateField: 'transferDate' },
  { name: 'ManualHamaliCost', delegate: 'manualHamaliCost', cls: 'TXN', order: 220, dateField: 'date' },
  { name: 'HamaliWorkEntry', delegate: 'hamaliWorkEntry', cls: 'TXN', order: 221, dateField: 'date' },

  { name: 'GunnyBagEntry', delegate: 'gunnyBagEntry', cls: 'TXN', order: 230, dateField: 'date' },
  { name: 'GunnySaleEntry', delegate: 'gunnySaleEntry', cls: 'TXN', order: 240, dateField: 'date' },
  { name: 'OtherIncomeEntry', delegate: 'otherIncomeEntry', cls: 'TXN', order: 250, dateField: 'date' },
  { name: 'ElectricityBill', delegate: 'electricityBill', cls: 'TXN', order: 260, dateField: 'date' },
  { name: 'MaintenanceExpense', delegate: 'maintenanceExpense', cls: 'TXN', order: 270, dateField: 'date' },
  { name: 'MiscExpense', delegate: 'miscExpense', cls: 'TXN', order: 280, dateField: 'date' },
  { name: 'SubscriptionCharge', delegate: 'subscriptionCharge', cls: 'TXN', order: 285, dateField: 'date' },
  { name: 'InterestCharge', delegate: 'interestCharge', cls: 'TXN', order: 290, dateField: 'date' },
  { name: 'TermLoanPrincipal', delegate: 'termLoanPrincipal', cls: 'TXN', order: 300, dateField: 'date' },
  { name: 'Drawing', delegate: 'drawing', cls: 'TXN', order: 310, dateField: 'date' },
  { name: 'StorageMaintenanceExpense', delegate: 'storageMaintenanceExpense', cls: 'TXN', order: 320, dateField: 'date' },
  { name: 'TallyUnmappedVoucher', delegate: 'tallyUnmappedVoucher', cls: 'TXN', order: 330, dateField: 'date' },

  // One mutable row per item/location - a balance, not an event. Captured whole
  // as a point-in-time snapshot; the immutable per-FY close snapshot arrives with
  // FyClosingStock in Phase 3.
  { name: 'SiloInventory', delegate: 'siloInventory', cls: 'SPANNING', order: 340 },

  // The loading calendar's planned lorries. A TXN: the slot owns its own
  // business date (the day it loads), which is what decides its financial year.
  { name: 'DispatchSlot', delegate: 'dispatchSlot', cls: 'TXN', order: 348, dateField: 'date' },

  { name: 'EmailLog', delegate: 'emailLog', cls: 'LOG', order: 350, dateField: 'sentAt' },
  { name: 'WhatsAppLog', delegate: 'whatsAppLog', cls: 'LOG', order: 360, dateField: 'createdAt' },
  { name: 'TransportConfirmation', delegate: 'transportConfirmation', cls: 'LOG', order: 370, dateField: 'createdAt' },
  { name: 'ConsolidatedEwb', delegate: 'consolidatedEwb', cls: 'LOG', order: 372, dateField: 'createdAt' },
  { name: 'WeighbridgeTicket', delegate: 'weighbridgeTicket', cls: 'LOG', order: 373, dateField: 'createdAt' },
  { name: 'InternalWeightRecord', delegate: 'internalWeightRecord', cls: 'LOG', order: 374, dateField: 'createdAt' },
  { name: 'Gstr2bImport', delegate: 'gstr2bImport', cls: 'LOG', order: 375, dateField: 'uploadedAt' },
  { name: 'DriverKataSubmission', delegate: 'driverKataSubmission', cls: 'LOG', order: 376, dateField: 'createdAt' },
  { name: 'Gstr2bEntry', delegate: 'gstr2bEntry', cls: 'DERIVED', order: 377,
    scopeVia: (r) => ({ import: { uploadedAt: between(r) } }) },
  { name: 'PrintJob', delegate: 'printJob', cls: 'LOG', order: 378, dateField: 'createdAt' },
  // Unloading inspection of a lorry: belongs to the year it was opened in.
  { name: 'QualityInspection', delegate: 'qualityInspection', cls: 'TXN', order: 379, dateField: 'createdAt' },
  { name: 'QualityMedia', delegate: 'qualityMedia', cls: 'DERIVED', order: 379,
    scopeVia: (r) => ({ inspection: { createdAt: between(r) } }) },
  { name: 'WishBroadcast', delegate: 'wishBroadcast', cls: 'LOG', order: 380, dateField: 'createdAt' },
];

// ── Class C: FY-keyed counters ──────────────────────────────────────────────
// Carried so a re-mounted year can still reprint documents with correct numbers.
// NB these counters store THREE different label formats - poNumber.computeFY
// yields "25-26", invoice.indianFinancialYear yields "2025-26", and the sale
// order series (saleOrderNumber.computeSaleFy) yields the compact "2526".
const COUNTERS: ArchiveModel[] = [
  { name: 'PoSerialCounter', delegate: 'poSerialCounter', cls: 'COUNTER', order: 10,
    counter: { field: 'fy', format: 'short' } },
  { name: 'NoteSerialCounter', delegate: 'noteSerialCounter', cls: 'COUNTER', order: 20,
    counter: { field: 'fy', format: 'long' } },
  { name: 'ChallanSerialCounter', delegate: 'challanSerialCounter', cls: 'COUNTER', order: 30,
    counter: { field: 'fy', format: 'long' } },
  { name: 'SaleSerialCounter', delegate: 'saleSerialCounter', cls: 'COUNTER', order: 40,
    counter: { field: 'fy', format: 'compact' } },
];

// ── Class X: never archived ─────────────────────────────────────────────────
export const EXCLUDED: ArchiveModel[] = [
  { name: 'Subscription', delegate: 'subscription', cls: 'EXCLUDED', order: 0,
    note: 'Vendor billing, not the client’s books.' },
  { name: 'SubscriptionPayment', delegate: 'subscriptionPayment', cls: 'EXCLUDED', order: 0,
    note: 'Contains Razorpay identifiers; no place in a file handed to a CA.' },
  { name: 'SupportTicket', delegate: 'supportTicket', cls: 'EXCLUDED', order: 0,
    note: 'Bug reports about the software, not the client’s books. Carries screen captures that may show any year’s data, so it belongs to no single FY.' },
  { name: 'SupportTicketAck', delegate: 'supportTicketAck', cls: 'EXCLUDED', order: 0,
    note: 'Who has read which developer reply. Follows SupportTicket out of the archive.' },
  { name: 'UserSession', delegate: 'userSession', cls: 'EXCLUDED', order: 0,
    note: 'Live sign-in state for the device cap. Worthless once exported and it carries IP/user-agent, so it never leaves the building.' },
  { name: 'PartyReminderSchedule', delegate: 'partyReminderSchedule', cls: 'EXCLUDED', order: 0,
    note: 'WhatsApp reminder config / cadence.' },
  { name: 'PrivateLoanReminderSchedule', delegate: 'privateLoanReminderSchedule', cls: 'EXCLUDED', order: 0,
    note: 'WhatsApp reminder config for private loans.' },
  { name: 'UserNote', delegate: 'userNote', cls: 'EXCLUDED', order: 0,
    note: 'Floating workspace sticky notes.' },
  { name: 'MaintenanceConfig', delegate: 'maintenanceConfig', cls: 'EXCLUDED', order: 0,
    note: 'Developer maintenance mode flag and countdown config.' },
  { name: 'GstHubConfig', delegate: 'gstHubConfig', cls: 'EXCLUDED', order: 0,
    note: 'GST Hub settings and the live GST-portal auth token - a credential, never exported.' },
  { name: 'GstApiCall', delegate: 'gstApiCall', cls: 'EXCLUDED', order: 0,
    note: 'TaxPro credit usage log for the GST Hub; vendor metering, not the books.' },
  { name: 'GstSupplierReminder', delegate: 'gstSupplierReminder', cls: 'EXCLUDED', order: 0,
    note: 'WhatsApp chaser history for missing GSTR-2B bills; reminder cadence, like PartyReminderSchedule.' },
  { name: 'GstSupplierHealth', delegate: 'gstSupplierHealth', cls: 'EXCLUDED', order: 0,
    note: 'Cached portal lookup of a supplier’s GST status; re-fetchable, belongs to no FY.' },
  { name: 'GstReturnPull', delegate: 'gstReturnPull', cls: 'EXCLUDED', order: 0,
    note: 'Snapshot of RVP’s own GSTR-1 on the portal for the sales check; re-fetchable from the portal.' },
  { name: 'Gstr3bApproval', delegate: 'gstr3bApproval', cls: 'EXCLUDED', order: 0,
    note: 'Owner sign-off on a month’s prepared GSTR-3B; workflow state - the filed return lives on the portal.' },
  { name: 'Gstr3bTable5Manual', delegate: 'gstr3bTable5Manual', cls: 'EXCLUDED', order: 0,
    note: 'Hand-typed GSTR-3B table 5 values per month (old Tally farmer bills); tiny, kept live with the other 3B workflow rows.' },
  { name: 'GstFilingStatus', delegate: 'gstFilingStatus', cls: 'EXCLUDED', order: 0,
    note: 'Filed/not-filed marks for RVP’s own returns; the filed returns themselves live on the portal.' },
  { name: 'GstNotice', delegate: 'gstNotice', cls: 'EXCLUDED', order: 0,
    note: 'GST notices and replies can run for years past the FY they are about; they stay live, never archived.' },
  { name: 'InwardEwayBill', delegate: 'inwardEwayBill', cls: 'EXCLUDED', order: 0,
    note: 'Cache of suppliers’ inward e-way bills pulled from NIC for lorry autofill at the kata; re-fetchable, not the books.' },
  { name: 'InwardEwbSyncDay', delegate: 'inwardEwbSyncDay', cls: 'EXCLUDED', order: 0,
    note: 'Which days of inward e-way bills were already pulled from NIC; operational state.' },
  { name: 'Gstr2bTag', delegate: 'gstr2bTag', cls: 'EXCLUDED', order: 0,
    note: 'What each non-stock 2B invoice is; keyed by supplier and invoice number so it outlives re-downloads and the FY.' },
  { name: 'GstAlertLog', delegate: 'gstAlertLog', cls: 'EXCLUDED', order: 0,
    note: 'Which GST Hub alarms were already sent; operational state.' },
  { name: 'ApmcPermit', delegate: 'apmcPermit', cls: 'EXCLUDED', order: 0,
    note: 'APMC transit permits and their helper job state; valid for hours, the official copy lives on the market-committee portal.' },
  // Phase 1 identity tables. All of them are credentials or security telemetry
  // rather than the client's books, and every one carries something that must
  // not travel in a file handed to a CA.
  { name: 'PasswordHistory', delegate: 'passwordHistory', cls: 'EXCLUDED', order: 0,
    note: 'Previous password hashes, kept only to stop a password being cycled back to. Exporting them would put a stack of crackable hashes per user into a file that leaves the building.' },
  { name: 'MfaRecoveryCode', delegate: 'mfaRecoveryCode', cls: 'EXCLUDED', order: 0,
    note: 'Hashed single-use MFA recovery codes. A working second factor, so it never leaves the building - same reasoning as User.mfaSecret.' },
  { name: 'PasswordResetToken', delegate: 'passwordResetToken', cls: 'EXCLUDED', order: 0,
    note: 'Short-lived reset tokens. Worthless once expired and dangerous while live.' },
  { name: 'LoginAttempt', delegate: 'loginAttempt', cls: 'EXCLUDED', order: 0,
    note: 'Sign-in telemetry carrying IP and user-agent per attempt. Security audit data with its own retention, deliberately NOT tied to a financial year - archiving a year must not take the login history with it.' },
  { name: 'IpAllowRule', delegate: 'ipAllowRule', cls: 'EXCLUDED', order: 0,
    note: 'Per-role IP allow-list. Deployment configuration, and a map of the office network.' },
  // Phase 2 authorization tables. Configuration and security telemetry, not
  // the client's books.
  { name: 'RolePermission', delegate: 'rolePermission', cls: 'EXCLUDED', order: 0,
    note: 'Which permissions each role holds. Deployment configuration, and a description of exactly where the access-control boundaries are - no place in a file handed to a CA.' },
  { name: 'PermissionDenial', delegate: 'permissionDenial', cls: 'EXCLUDED', order: 0,
    note: 'Failed and would-have-failed permission checks, per user. Security telemetry with its own retention, deliberately NOT tied to a financial year.' },
  { name: 'PendingChange', delegate: 'pendingChange', cls: 'EXCLUDED', order: 0,
    note: 'Changes awaiting a second approver. Workflow state rather than the books, and the proposed values can include a vendor bank account that was never adopted - which has no business travelling in a file handed to a CA.' },
  { name: 'ApprovalLimit', delegate: 'approvalLimit', cls: 'EXCLUDED', order: 0,
    note: 'How much each role may approve. Deployment configuration, and a map of exactly where the signing authority stops.' },
  { name: 'AuditLog', delegate: 'auditLog', cls: 'EXCLUDED', order: 0,
    note: 'The audit trail. Excluded for three separate reasons, any one of which would be enough: it is a hash chain, so exporting a slice of it produces something that cannot be verified; it spans years by design, so no single financial year owns it; and its old/new values carry whatever the audited rows held, including bank accounts and personal data.' },
  { name: 'PeriodLock', delegate: 'periodLock', cls: 'EXCLUDED', order: 0,
    note: 'Which accounting periods are closed, and who reopened one and why. Control state about the books rather than the books themselves, and it has to stay put when a year is archived - otherwise archiving a year would quietly unlock it.' },
  { name: 'MasterChangeLog', delegate: 'masterChangeLog', cls: 'EXCLUDED', order: 0,
    note: 'Field-level history of the masters: who changed a bank account or GSTIN, from what, when and from which IP. Security evidence with its own retention, and it spans years - a party’s history is not bounded by a financial year, so archiving one must not carry it away. It also holds every previous bank account number, which has no place in a file handed to a CA.' },
  { name: 'VehiclePing', delegate: 'vehiclePing', cls: 'EXCLUDED', order: 0,
    note: 'GPS positions pushed by the tracking provider. Operational telemetry, not the books: thousands of rows per lorry-trip, and the dispatch document that matters (SaleDispatch, its kata and its invoice) is archived without them. Has its own pruning retention.' },
  { name: 'RouteLane', delegate: 'routeLane', cls: 'EXCLUDED', order: 0,
    note: 'Road distances and route geometry between the factory and a delivery point, measured once per lane and cached. Reference data about the map, not about a financial year - it is derived from parties’ pins and re-measurable from scratch at any time, so carrying it into an archive would be archiving a cache.' },
  { name: 'VoidInvoiceNumber', delegate: 'voidInvoiceNumber', cls: 'EXCLUDED', order: 0,
    note: 'Invoice numbers cancelled and deliberately never reissued. It must stay in the live database when a year is archived: carrying it away would free those numbers for reuse, which is the one thing the record exists to prevent - the same reasoning as PeriodLock.' },
  { name: 'SecurityAlert', delegate: 'securityAlert', cls: 'EXCLUDED', order: 0,
    note: 'Raised security alerts: failed-login bursts, a broken audit chain, a backup that has stopped running. Operational security evidence with its own life, not the books - it spans years and must stay readable after a financial year is archived, which is exactly when someone asks what was happening at the time.' },
  { name: 'ApproachAlert', delegate: 'approachAlert', cls: 'EXCLUDED', order: 0,
    note: 'Which approach ring has already been announced for an arriving lorry. Derived from VehiclePing and excluded for the same reason, plus one of its own: the row exists to stop a second alert going out, so carrying it into an archive and out of the live database would re-arm every ring it had already fired. What matters about the arrival is the stock-in and its kata, both of which archive without it.' },
];

export const ARCHIVE_MASTERS = MASTERS;
export const ARCHIVE_TABLES = TABLES;
export const ARCHIVE_COUNTERS = COUNTERS;

/** Every model that appears in an archive, in insert order within its folder. */
export const ARCHIVE_MODELS: ArchiveModel[] = [...MASTERS, ...TABLES, ...COUNTERS];

/** Folder an entry lives in, which also decides how it is scoped. */
export function folderOf(m: ArchiveModel): 'masters' | 'tables' | 'counters' {
  if (m.cls === 'MASTER') return 'masters';
  if (m.cls === 'COUNTER') return 'counters';
  return 'tables';
}

/** Archive entry path, e.g. `tables/020_StockIn.ndjson`. */
export function entryPath(m: ArchiveModel): string {
  return `${folderOf(m)}/${String(m.order).padStart(3, '0')}_${m.name}.ndjson`;
}

/**
 * Prisma `where` selecting this model's rows for one financial year.
 * `null` means "no filter" - the whole table is snapshotted (masters, spanning).
 */
export function whereForFy(
  m: ArchiveModel,
  fyStart: number,
  range: { from: Date; to: Date },
): Record<string, unknown> | null {
  switch (m.cls) {
    case 'MASTER':
    case 'SPANNING':
      return null;
    case 'TXN':
    case 'LOG':
      if (!m.dateField) throw new Error(`${m.name}: ${m.cls} model needs a dateField`);
      return { [m.dateField]: between(range) };
    case 'DERIVED':
      if (!m.scopeVia) throw new Error(`${m.name}: DERIVED model needs a scopeVia`);
      return m.scopeVia(range);
    case 'COUNTER': {
      if (!m.counter) throw new Error(`${m.name}: COUNTER model needs a counter spec`);
      const label =
        m.counter.format === 'short' ? fyLabelShort(fyStart)
        : m.counter.format === 'compact' ? fyLabelShort(fyStart).replace('-', '')
        : fyLabelLong(fyStart);
      return { [m.counter.field]: label };
    }
    case 'EXCLUDED':
      throw new Error(`${m.name} is excluded from archives`);
  }
}

/** Drops the columns this model must not export. */
export function stripOmitted(m: ArchiveModel, row: Record<string, unknown>): Record<string, unknown> {
  if (!m.omit?.length) return row;
  const out = { ...row };
  for (const key of m.omit) delete out[key];
  return out;
}
