import { lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import Layout from '@/components/Layout';
import ProtectedRoute from '@/components/ProtectedRoute';
import SubscriptionBoundary from '@/components/SubscriptionBoundary';
import MaintenanceBoundary from '@/components/MaintenanceBoundary';
import PasswordChangeBoundary from '@/components/PasswordChangeBoundary';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { registerPreload } from '@/lib/preload';
import { ShortcutProvider } from '@/lib/shortcuts/ShortcutContext';
import { ScaleProvider } from '@/lib/scaleContext';
import { BrandMark } from '@/components/BrandLogo';

function lazyWithPreload(paths: string | string[], importFn: () => Promise<any>) {
  const safeImportFn = async () => {
    try {
      const component = await importFn();
      const primaryKey = Array.isArray(paths) ? paths[0] : paths;
      sessionStorage.removeItem(`chunk_retry_${primaryKey}`);
      return component;
    } catch (err: any) {
      const isChunkError =
        err?.message?.includes('Failed to fetch dynamically imported module') ||
        err?.message?.includes('Importing a module script failed') ||
        err?.name === 'ChunkLoadError' ||
        err?.toString()?.includes('dynamically imported module');

      if (isChunkError) {
        const primaryKey = Array.isArray(paths) ? paths[0] : paths;
        const sessionKey = `chunk_retry_${primaryKey}`;
        if (!sessionStorage.getItem(sessionKey)) {
          sessionStorage.setItem(sessionKey, 'true');
          window.location.reload();
          return new Promise(() => {}); // Prevent rendering while page reloads
        }
      }
      throw err;
    }
  };

  if (Array.isArray(paths)) {
    paths.forEach((p) => registerPreload(p, safeImportFn));
  } else {
    registerPreload(paths, safeImportFn);
  }
  return lazy(safeImportFn);
}

const Login = lazyWithPreload('/login', () => import('@/pages/Login'));
const KataCabin = lazyWithPreload('/kata-cabin', () => import('@/pages/KataCabin'));
const QualityInspect = lazy(() => import('@/pages/QualityInspect'));
const QualityReport = lazy(() => import('@/pages/QualityReport'));
const HamaliApprove = lazy(() => import('@/pages/HamaliApprove'));
const QualityBay = lazy(() => import('@/pages/QualityBay'));
const QualityInspections = lazyWithPreload('/quality-inspections', () => import('@/pages/QualityInspections'));
const ForgotPassword = lazyWithPreload('/forgot-password', () => import('@/pages/ForgotPassword'));
const ResetPassword = lazyWithPreload('/reset-password', () => import('@/pages/ResetPassword'));
const Home = lazyWithPreload('/', () => import('@/pages/Home'));
const Dashboard = lazyWithPreload('/dashboard', () => import('@/pages/Dashboard'));
const Parties = lazyWithPreload('/parties', () => import('@/pages/Parties'));
const Brokers = lazyWithPreload('/brokers', () => import('@/pages/Brokers'));
const Transports = lazyWithPreload('/transports', () => import('@/pages/Transports'));
const PurchaseOrders = lazyWithPreload('/purchase-orders', () => import('@/pages/PurchaseOrders'));
const StockIn = lazyWithPreload('/stock-in', () => import('@/pages/StockIn'));
const Purchases = lazyWithPreload('/purchases', () => import('@/pages/Purchases'));
const Verification = lazyWithPreload('/verification', () => import('@/pages/Verification'));

const PappuCalculator = lazyWithPreload('/pappu-calculator', () => import('@/pages/PappuCalculator'));
const StockLocation = lazyWithPreload('/stock/location', () => import('@/pages/StockLocation'));
const StockTransfer = lazyWithPreload('/stock/transfer', () => import('@/pages/StockTransfer'));
const PappuStock = lazyWithPreload('/stock/pappu', () => import('@/pages/PappuStock'));
const BlackSeedStock = lazyWithPreload('/stock/overview', () => import('@/pages/BlackSeedStock'));
const StockByDate = lazyWithPreload('/stock/date', () => import('@/pages/StockByDate'));
const StockByParty = lazyWithPreload('/stock/party', () => import('@/pages/StockByParty'));
const StockByPrice = lazyWithPreload('/stock/price', () => import('@/pages/StockByPrice'));
const BankLoans = lazyWithPreload('/loans', () => import('@/pages/BankLoans'));
const PrivateLoans = lazyWithPreload('/private-loans', () => import('@/pages/PrivateLoans'));
const UnfixedContracts = lazyWithPreload('/unfixed-contracts', () => import('@/pages/UnfixedContracts'));
const MarketPrices = lazyWithPreload('/market-prices', () => import('@/pages/MarketPrices'));
const StockByState = lazyWithPreload('/stock/state', () => import('@/pages/StockByState'));
const SaleOrders = lazyWithPreload('/sale-orders', () => import('@/pages/SaleOrders'));
const SaleContracts = lazyWithPreload('/sale-contracts', () => import('@/pages/SaleContracts'));
const LoadingCalendar = lazyWithPreload('/sales/loading-calendar', () => import('@/pages/LoadingCalendar'));
const InvoiceView = lazyWithPreload('/sale-dispatches/:id/invoice', () => import('@/pages/InvoiceView'));
const EWayBillView = lazyWithPreload('/sale-dispatches/:id/ewaybill', () => import('@/pages/EWayBillView'));
const EInvoiceView = lazyWithPreload('/sale-dispatches/:id/einvoice-print', () => import('@/pages/EInvoiceView'));
const LorryReceiptView = lazyWithPreload('/sale-dispatches/:id/lorry-receipt', () => import('@/pages/LorryReceiptView'));
const SalesProduct = lazyWithPreload(
  ['/sales/pappu', '/sales/tps'],
  () => import('@/pages/SalesProduct')
);
const Husk = lazyWithPreload('/sales/husk', () => import('@/pages/Husk'));
const CreditDebitNotes = lazyWithPreload('/sales/notes', () => import('@/pages/CreditDebitNotes'));
const DeliveryChallans = lazyWithPreload('/delivery-challans', () => import('@/pages/DeliveryChallans'));
const CutBills = lazyWithPreload('/cut-bills', () => import('@/pages/CutBills'));
const ApmcPermits = lazyWithPreload('/apmc-permits', () => import('@/pages/ApmcPermits'));
const DeliveryChallanView = lazyWithPreload('/delivery-challans/:id/print', () => import('@/pages/DeliveryChallanView'));
const ByproductSales = lazyWithPreload(
  ['/sales/byproducts', '/sales/shell', '/sales/waste'],
  () => import('@/pages/ByproductSales')
);
const PappuProfitLoss = lazyWithPreload('/sales/profit-loss', () => import('@/pages/PappuProfitLoss'));
const InternalWeight = lazyWithPreload('/sales/internal-weight', () => import('@/pages/InternalWeight'));
const DuesOnThisDay = lazyWithPreload(
  ['/sales/dues-today', '/sales/dues-on-this-day'],
  () => import('@/pages/DuesOnThisDay')
);
const PurchaseStatement = lazyWithPreload('/purchases/:purchaseId/statement', () => import('@/pages/PurchaseStatement'));
const PartyLedger = lazyWithPreload('/accounts/party-ledger', () => import('@/pages/PartyLedger'));
const HamaliLedger = lazyWithPreload('/accounts/hamali-ledger', () => import('@/pages/HamaliLedger'));
const BrokerageLedger = lazyWithPreload('/accounts/brokerage-ledger', () => import('@/pages/BrokerageLedger'));
const Ledgers = lazyWithPreload('/accounts/chart-of-accounts', () => import('@/pages/Ledgers'));
const BalanceSheet = lazyWithPreload('/accounts/balance-sheet', () => import('@/pages/BalanceSheet'));
const ProfitLoss = lazyWithPreload('/accounts/profit-loss', () => import('@/pages/ProfitLoss'));
const JournalEntries = lazyWithPreload('/accounts/journal-entries', () => import('@/pages/JournalEntries'));
const Settings = lazyWithPreload('/settings', () => import('@/pages/Settings'));
const Wishes = lazyWithPreload('/wishes', () => import('@/pages/Wishes'));
const SupportTickets = lazyWithPreload('/support', () => import('@/pages/SupportTickets'));
const NotesComments = lazyWithPreload(
  ['/notes-comments', '/settings/notes-comments'],
  () => import('@/pages/NotesComments')
);
const IrnEwbReport = lazyWithPreload('/reports/irn-ewb', () => import('@/pages/Reports/IrnEwbReport'));
const EmailLogs = lazyWithPreload('/reports/email-logs', () => import('@/pages/Reports/EmailLogs'));
const Taxes = lazyWithPreload('/reports/taxes', () => import('@/pages/Reports/Taxes'));
const GstHub = lazyWithPreload('/gst-hub', () => import('@/pages/GstHub/GstHub'));
const WeighbridgeScreen = lazyWithPreload('/reports/weighbridge', () => import('@/pages/Reports/WeighbridgeScreen'));
const VehicleTracking = lazyWithPreload('/reports/vehicle-tracking', () => import('@/pages/Reports/VehicleTracking'));
const Payments = lazyWithPreload('/transactions/payments', () => import('@/pages/Payments'));
const Receipts = lazyWithPreload('/transactions/receipts', () => import('@/pages/Receipts'));
const SaleDues = lazyWithPreload('/reports/sale-dues', () => import('@/pages/SaleDues'));
const PurchaseDues = lazyWithPreload('/reports/purchase-dues', () => import('@/pages/PurchaseDues'));
const PaymentPlanner = lazyWithPreload('/reports/payment-planner', () => import('@/pages/PaymentPlanner'));
const BrokerageDues = lazyWithPreload('/reports/brokerage-dues', () => import('@/pages/BrokerageDues'));
const FreightDues = lazyWithPreload('/reports/freight-dues', () => import('@/pages/FreightDues'));
const GunnyBags = lazyWithPreload('/reports/gunny-bags', () => import('@/pages/GunnyBags'));
const Electricity = lazyWithPreload('/reports/electricity', () => import('@/pages/Electricity'));
const Maintenance = lazyWithPreload('/reports/maintenance', () => import('@/pages/Maintenance'));
const Drawings = lazyWithPreload('/reports/drawings', () => import('@/pages/Drawings'));
const Interest = lazyWithPreload('/reports/interest', () => import('@/pages/Interest'));
const Expenses = lazyWithPreload('/reports/expenses', () => import('@/pages/Expenses'));
const Users = lazyWithPreload('/users', () => import('@/pages/Users'));
const AuditTrail = lazyWithPreload('/audit-trail', () => import('@/pages/AuditTrail'));
const Security = lazyWithPreload('/security', () => import('@/pages/Security'));

function Fallback() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-[#1b1510] text-[#c8bba6]">
      <div className="flex flex-col items-center space-y-5">
        <BrandMark className="h-12 w-12 animate-pulse" />
        <div className="flex flex-col items-center space-y-2.5">
          <p className="text-xs uppercase tracking-[0.2em] text-[#c8bba6]/60">RVP Industries</p>
          <div className="h-[3px] w-28 overflow-hidden rounded-full bg-[#c8bba6]/10">
            <div className="h-full w-1/3 rounded-full bg-gradient-to-r from-transparent via-amber-400 to-transparent animate-[sweep_1.4s_ease-in-out_infinite]" />
          </div>
        </div>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <BrowserRouter>
        <ShortcutProvider>
          <ScaleProvider>
            <Suspense fallback={<Fallback />}>
              <Routes>
                <Route path="/login" element={<Login />} />
                <Route path="/forgot-password" element={<ForgotPassword />} />
                <Route path="/reset-password" element={<ResetPassword />} />
                <Route path="/kata-cabin" element={<KataCabin />} />
                <Route path="/hamali-approve/:token" element={<HamaliApprove />} />
                <Route path="/qc/bay/:key" element={<QualityBay />} />
                <Route path="/qc/:token" element={<QualityInspect />} />
                <Route path="/qr/:token" element={<QualityReport />} />
                <Route element={<ProtectedRoute />}>
                  <Route element={<PasswordChangeBoundary />}>
                  <Route element={<MaintenanceBoundary />}>
                    <Route element={<SubscriptionBoundary />}>
                      <Route path="/sale-dispatches/:id/invoice" element={<InvoiceView />} />
                      <Route path="/sale-dispatches/:id/ewaybill" element={<EWayBillView />} />
                      <Route path="/sale-dispatches/:id/einvoice-print" element={<EInvoiceView />} />
                      <Route path="/sale-dispatches/:id/lorry-receipt" element={<LorryReceiptView />} />
                      <Route element={<Layout />}>
                        <Route path="/" element={<Home />} />
                        <Route path="/dashboard" element={<Dashboard />} />
                        <Route path="/parties" element={<Parties />} />
                        <Route path="/brokers" element={<Brokers />} />
                        <Route path="/transports" element={<Transports />} />
                        <Route path="/purchase-orders" element={<PurchaseOrders />} />
                        <Route path="/stock-in" element={<StockIn />} />
                        <Route path="/purchases" element={<Purchases />} />
                        <Route path="/verification" element={<Verification />} />
                        <Route path="/purchases/:purchaseId/statement" element={<PurchaseStatement />} />

                        <Route path="/pappu-calculator" element={<PappuCalculator />} />
                        <Route path="/stock/overview" element={<BlackSeedStock />} />
                        <Route path="/stock/location" element={<StockLocation />} />
                        <Route path="/stock/transfer" element={<StockTransfer />} />
                        <Route path="/stock/pappu" element={<PappuStock />} />
                        <Route path="/stock/date" element={<StockByDate />} />
                        <Route path="/stock/party" element={<StockByParty />} />
                        <Route path="/stock/price" element={<StockByPrice />} />
                        <Route path="/stock-by-price" element={<Navigate to="/stock/price" replace />} />
                        <Route path="/stock/state" element={<StockByState />} />
                        <Route path="/loans" element={<BankLoans />} />
                        <Route path="/private-loans" element={<PrivateLoans />} />
                        <Route path="/unfixed-contracts" element={<UnfixedContracts />} />
                        <Route path="/market-prices" element={<MarketPrices />} />
                        <Route path="/quality-inspections" element={<QualityInspections />} />
                        <Route path="/sale-orders" element={<SaleOrders />} />
                        <Route path="/sale-contracts" element={<SaleContracts />} />
                        <Route path="/sales/loading-calendar" element={<LoadingCalendar />} />
                        <Route path="/sales/pappu" element={<SalesProduct product="PAPPU" />} />
                        <Route path="/sales/husk" element={<Husk />} />
                        <Route path="/sales/notes" element={<CreditDebitNotes />} />
                        <Route path="/delivery-challans" element={<DeliveryChallans />} />
                        <Route path="/cut-bills" element={<CutBills />} />
                        <Route path="/apmc-permits" element={<ApmcPermits />} />
                        <Route path="/delivery-challans/:id/print" element={<DeliveryChallanView />} />
                        <Route path="/sales/tps" element={<SalesProduct product="TPS" />} />
                        <Route path="/sales/byproducts" element={<ByproductSales />} />
                        <Route path="/sales/shell" element={<ByproductSales />} />
                        <Route path="/sales/waste" element={<ByproductSales />} />
                        <Route path="/sales/profit-loss" element={<PappuProfitLoss />} />
                        <Route path="/sales/internal-weight" element={<InternalWeight />} />
                        <Route path="/sales/dues-today" element={<DuesOnThisDay />} />
                        <Route path="/sales/dues-on-this-day" element={<DuesOnThisDay />} />
                        <Route path="/accounts/party-ledger" element={<PartyLedger />} />
                        <Route path="/accounts/hamali-ledger" element={<HamaliLedger />} />
                        <Route path="/accounts/surya-road-transport" element={<Navigate to="/reports/freight-dues?tab=transport" replace />} />
                        <Route path="/accounts/brokerage-ledger" element={<BrokerageLedger />} />
                        <Route path="/accounts/chart-of-accounts" element={<Ledgers />} />
                        <Route path="/accounts/balance-sheet" element={<BalanceSheet />} />
                        <Route path="/accounts/profit-loss" element={<ProfitLoss />} />
                        <Route path="/accounts/journal-entries" element={<JournalEntries />} />
                        <Route path="/transactions/payments" element={<Payments />} />
                        <Route path="/transactions/receipts" element={<Receipts />} />
                        <Route path="/reports/sale-dues" element={<SaleDues />} />
                        <Route path="/reports/purchase-dues" element={<PurchaseDues />} />
                        <Route path="/reports/payment-planner" element={<PaymentPlanner />} />
                        <Route path="/reports/brokerage-dues" element={<BrokerageDues />} />
                        <Route path="/reports/freight-dues" element={<FreightDues />} />
                        <Route path="/reports/gunny-bags" element={<GunnyBags />} />
                        <Route path="/reports/electricity" element={<Electricity />} />
                        <Route path="/reports/maintenance" element={<Maintenance />} />
                        <Route path="/reports/drawings" element={<Drawings />} />
                        <Route path="/reports/interest" element={<Interest />} />
                        <Route path="/reports/expenses" element={<Expenses />} />
                        <Route path="/reports/irn-ewb" element={<IrnEwbReport />} />
                        <Route path="/reports/email-logs" element={<EmailLogs />} />
                        <Route path="/reports/taxes" element={<Taxes />} />
                        <Route path="/gst-hub" element={<GstHub />} />
                        <Route path="/gst-hub/:tab" element={<GstHub />} />
                        <Route path="/reports/gst" element={<Navigate to="/gst-hub/3b?view=summary" replace />} />
                        <Route path="/reports/gstr2b" element={<Navigate to="/gst-hub/gstr2?view=bills" replace />} />
                        <Route path="/gstr2b" element={<Navigate to="/gst-hub/gstr2?view=bills" replace />} />
                        <Route path="/reports/tds" element={<Navigate to="/reports/taxes" replace />} />
                        <Route path="/reports/weighbridge" element={<WeighbridgeScreen />} />
                        <Route path="/reports/vehicle-tracking" element={<VehicleTracking />} />
                        <Route path="/weighbridge" element={<Navigate to="/reports/weighbridge" replace />} />
                        <Route path="/settings" element={<Settings />} />
                        <Route path="/settings/due-today" element={<Navigate to="/sales/dues-today" replace />} />
                        <Route path="/settings/dues-today" element={<Navigate to="/sales/dues-today" replace />} />
                        <Route path="/dues-today" element={<Navigate to="/sales/dues-today" replace />} />
                        <Route path="/sales/due-today" element={<Navigate to="/sales/dues-today" replace />} />
                        <Route path="/wishes" element={<Wishes />} />
                        <Route path="/support" element={<SupportTickets />} />
                        <Route path="/notes-comments" element={<NotesComments />} />
                        <Route path="/settings/notes-comments" element={<Navigate to="/notes-comments" replace />} />
                        <Route path="/users" element={<Users />} />
                        <Route path="/audit-trail" element={<AuditTrail />} />
                        <Route path="/security" element={<Security />} />
                        <Route path="/subscription" element={<Navigate to="/settings?tab=subscription" replace />} />
                        <Route path="/archives" element={<Navigate to="/settings?tab=archives" replace />} />
                        <Route path="/maintenance" element={<Navigate to="/settings?tab=maintenance" replace />} />
                      </Route>
                    </Route>
                  </Route>
                  </Route>
                </Route>
              </Routes>
            </Suspense>
          </ScaleProvider>
        </ShortcutProvider>
      </BrowserRouter>
    </ErrorBoundary>
  );
}
