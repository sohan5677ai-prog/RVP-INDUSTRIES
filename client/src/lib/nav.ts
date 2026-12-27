import {
  ArrowDownToLine, ArrowLeftRight, ArrowUpFromLine, BadgeCheck, BadgeIndianRupee, Banknote,
  Bean, BookOpen, BookUser, Boxes, Calculator, CalendarArrowDown, CalendarCheck, CalendarClock,
  CalendarDays, CalendarRange, ChartNoAxesCombined, ClipboardCheck, ClipboardList, Coins, FileCheck2, FileMinus2,
  FileSignature, FileSpreadsheet, FileText, Gauge, Globe, HandCoins, Handshake, HeartPulse, History,
  Home, Hourglass, KeyRound, Landmark, Layers, LayoutDashboard, LifeBuoy, LineChart, ListChecks, Mail,
  Library, Navigation, NotebookPen, PackageOpen, PartyPopper, Percent, PieChart, QrCode, Receipt,
  ReceiptText, Recycle, Route, Scale, Scissors, ScrollText, Shield, ShieldCheck, ShoppingCart,
  SlidersHorizontal, Stamp, StickyNote, Tag, TrendingDown, TrendingUp, Truck, UserCog, Users, Wallet,
  Warehouse, Weight, Wheat,
} from 'lucide-react';

export type NavItem = {
  to: string;
  /** Same words as the page's own heading. */
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  devOnly?: boolean;
  /** Only these roles see the link. Tidiness, not security: the server decides. */
  roles?: string[];
  /** Other addresses that belong to this item, so it stays highlighted there. */
  also?: string[];
};
export type NavSection = { heading?: string; items: NavItem[] };

const MANAGERS = ['DEVELOPER', 'ADMIN', 'OWNER'];

/** The menu. Every icon is used once, so each one means a single page. */
export const NAV_SECTIONS: NavSection[] = [
  {
    items: [
      { to: '/', label: 'Home', icon: Home },
      { to: '/dashboard', label: 'Dashboard', icon: LayoutDashboard },
    ],
  },
  {
    heading: 'Master data',
    items: [
      { to: '/parties', label: 'Parties', icon: Users },
      { to: '/brokers', label: 'Brokers', icon: Handshake },
      { to: '/transports', label: 'Transports', icon: Truck },
    ],
  },
  {
    heading: 'Purchases',
    items: [
      { to: '/purchase-orders', label: 'Purchase Orders', icon: ClipboardList },
      { to: '/stock-in', label: 'Stock In', icon: PackageOpen },
      { to: '/purchases', label: 'Stock In Detail', icon: ListChecks },
      { to: '/verification', label: 'Verification', icon: BadgeCheck },
      { to: '/quality-inspections', label: 'Quality Inspections', icon: ClipboardCheck },
      { to: '/cut-bills', label: 'Cut Bill', icon: Scissors },
      { to: '/apmc-permits', label: 'APMC Permit', icon: Stamp },
      { to: '/unfixed-contracts', label: 'Unfixed Contracts', icon: Hourglass },
      { to: '/market-prices', label: 'Market Prices', icon: LineChart },
    ],
  },
  {
    heading: 'Stock',
    items: [
      { to: '/stock/overview', label: 'Black Seed Stock', icon: Bean },
      { to: '/stock/pappu', label: 'Pappu Stock', icon: Boxes },
      { to: '/stock/price', label: 'Order Planner', icon: Tag },
      { to: '/pappu-calculator', label: 'Pappu Calculator', icon: Calculator, devOnly: true },
      { to: '/stock/date', label: 'Stock by Date (FIFO)', icon: CalendarArrowDown },
      { to: '/stock/location', label: 'Stock by Location', icon: Warehouse },
      { to: '/stock/state', label: 'Stock by State', icon: Globe },
      { to: '/stock/transfer', label: 'Stock Transfer', icon: ArrowLeftRight },
      { to: '/stock/party', label: 'Purchases by Party', icon: PieChart },
    ],
  },
  {
    heading: 'Sales',
    items: [
      { to: '/sale-orders', label: 'Sale Orders', icon: ShoppingCart },
      { to: '/sale-contracts', label: 'Sale Contracts', icon: FileSignature },
      { to: '/sales/pappu', label: 'Pappu Sales', icon: Coins },
      { to: '/sales/profit-loss', label: 'Pappu Profit & Loss', icon: BadgeIndianRupee },
      { to: '/sales/husk', label: 'Husk', icon: Layers },
      { to: '/sales/tps', label: 'TPS (Brokens) Sales', icon: Wheat },
      { to: '/sales/byproducts', label: 'Tamarind Byproducts', icon: Recycle, also: ['/sales/shell', '/sales/waste'] },
      { to: '/sales/notes', label: 'Credit / Debit Notes', icon: FileMinus2 },
      { to: '/sales/internal-weight', label: 'Internal Weight', icon: Weight },
    ],
  },
  {
    heading: 'Kata & transport',
    items: [
      { to: '/reports/weighbridge', label: 'Weighbridge (Kata)', icon: Gauge },
      { to: '/reports/freight-dues', label: 'Freight Dues', icon: Route },
      { to: '/sales/loading-calendar', label: 'Loading Calendar', icon: CalendarDays },
      { to: '/reports/vehicle-tracking', label: 'Vehicle Tracking', icon: Navigation },
      { to: '/delivery-challans', label: 'Delivery Challans', icon: FileText },
    ],
  },
  {
    heading: 'Dues & payments',
    items: [
      { to: '/transactions/payments', label: 'Payments', icon: ArrowUpFromLine },
      { to: '/transactions/receipts', label: 'Receipts', icon: ArrowDownToLine },
      { to: '/reports/purchase-dues', label: 'Purchase Dues', icon: TrendingDown },
      { to: '/reports/payment-planner', label: 'Payment Planner', icon: CalendarRange },
      { to: '/reports/sale-dues', label: 'Sale Dues', icon: TrendingUp },
      { to: '/sales/dues-today', label: 'Dues on this Day', icon: CalendarClock, also: ['/sales/dues-on-this-day'] },
      { to: '/loans', label: 'Bank Loans', icon: Banknote },
      { to: '/private-loans', label: 'Private Loans', icon: HandCoins },
    ],
  },
  {
    heading: 'Accounts',
    items: [
      { to: '/accounts/party-ledger', label: 'Party Ledger', icon: BookOpen },
      { to: '/accounts/brokerage-ledger', label: 'Brokerage Report', icon: BookUser, also: ['/reports/brokerage-dues'] },
      { to: '/accounts/hamali-ledger', label: 'Hamali Report', icon: ScrollText },
      {
        to: '/reports/expenses',
        label: 'Income & Expenses',
        icon: Receipt,
        also: ['/reports/gunny-bags', '/reports/electricity', '/reports/maintenance', '/reports/drawings', '/reports/interest'],
      },
      { to: '/accounts/chart-of-accounts', label: 'Chart of Accounts', icon: Landmark },
      { to: '/accounts/balance-sheet', label: 'Balance Sheet', icon: Scale },
      { to: '/accounts/profit-loss', label: 'Profit & Loss', icon: ChartNoAxesCombined },
      { to: '/accounts/journal-entries', label: 'General Journal', icon: NotebookPen },
    ],
  },
  {
    heading: 'GST & tax',
    items: [
      { to: '/gst-hub/sales', label: 'GSTR-1', icon: ReceiptText },
      { to: '/gst-hub/gstr2', label: 'GSTR-2A / 2B', icon: FileCheck2 },
      { to: '/gst-hub/3b', label: '3B & Payment', icon: Wallet },
      { to: '/gst-hub/health', label: 'GST Health', icon: HeartPulse },
      { to: '/gst-hub/itc', label: 'ITC Protection', icon: ShieldCheck },
      { to: '/gst-hub/gstr9', label: 'GSTR-9 Draft', icon: FileSpreadsheet },
      { to: '/gst-hub/ledgers', label: 'Portal vs Books', icon: Library },
      { to: '/gst-hub/calendar', label: 'Calendar & Notices', icon: CalendarCheck },
      { to: '/reports/irn-ewb', label: 'IRN & E-Way Bills', icon: QrCode },
      { to: '/reports/taxes', label: 'TDS Report', icon: Percent },
      { to: '/gst-hub/settings', label: 'GST Login & Settings', icon: KeyRound },
    ],
  },
  {
    heading: 'Office & settings',
    items: [
      { to: '/notes-comments', label: 'Notes & Comments', icon: StickyNote },
      { to: '/wishes', label: 'Wishes', icon: PartyPopper },
      { to: '/reports/email-logs', label: 'Email Logs', icon: Mail },
      { to: '/support', label: 'Support Tickets', icon: LifeBuoy },
      // Subscription, archives and maintenance are developer tabs inside Settings.
      { to: '/settings', label: 'Settings', icon: SlidersHorizontal },
      { to: '/users', label: 'Users', icon: UserCog, roles: MANAGERS },
      { to: '/audit-trail', label: 'Audit Trail', icon: History, roles: MANAGERS },
      { to: '/security', label: 'Security', icon: Shield, roles: MANAGERS },
    ],
  },
];

export function isItemVisible(item: NavItem, role?: string): boolean {
  if (item.devOnly && role !== 'DEVELOPER') return false;
  return !item.roles || item.roles.includes(role ?? '');
}

/** The menu item a page belongs to: the longest address that matches it. */
export function findNavItem(pathname: string): { item: NavItem; heading?: string } | null {
  let best: { item: NavItem; heading?: string } | null = null;
  let bestLength = 0;
  for (const { heading, items } of NAV_SECTIONS) {
    for (const item of items) {
      for (const base of [item.to, ...(item.also ?? [])]) {
        const matches = pathname === base || (base !== '/' && pathname.startsWith(`${base}/`));
        if (matches && base.length > bestLength) {
          best = { item, heading };
          bestLength = base.length;
        }
      }
    }
  }
  return best;
}
