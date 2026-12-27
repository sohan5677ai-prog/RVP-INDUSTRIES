import { Router } from 'express';
import { asyncHandler } from '../lib/asyncHandler.js';
import { bulkMessageLimiter, messageLimiter } from '../middleware/rateLimit.js';
import { requireRole } from '../middleware/auth.js';
import {
  listWhatsAppLogs,
  listWhatsAppDeliveryFailures,
  listOwnerWhatsAppJobs,
  runOwnerWhatsAppJobNow,
  updateOwnerWhatsAppJobSchedule,
  sendPartyReminder,
  getPartyReminderContext,
  sendPartyPaymentReminder,
  getPartyReminderSchedule,
  upsertPartyReminderSchedule,
  deletePartyReminderSchedule,
  sendPartyLedgerWhatsApp,
  sendBrokerLedgerWhatsApp,
  listTransportConfirmations,
  lookupLorryConfirmation,
  getLorryContactInfo,
  updateTransportConfirmation,
  dismissTransportConfirmation,
  restoreTransportConfirmation,
  sendInboundDriverBriefHandler,
  sendDispatchWhatsApp,
  resendDriverWhatsApp,
  getDuesOnDate,
  sendDueOnDateSingle,
  sendDuesOnDateBulk,
  updatePartyDueTodaySchedule,
  sendLorryPaymentWhatsApp,
  sendSaleOrderConfirmation,
  listDriverKataSubmissions,
  approveDriverKataSubmission,
  rejectDriverKataSubmission,
} from '../controllers/whatsapp.controller.js';

const router = Router();

router.get('/whatsapp/logs', asyncHandler(listWhatsAppLogs));
// What didn't land, for the Settings -> WhatsApp panel.
router.get('/whatsapp/delivery-failures', asyncHandler(listWhatsAppDeliveryFailures));

// Owner daily digests (Settings -> WhatsApp -> Owner Daily Messages): list the
// 5 toggleable jobs with their current on/off state + last-sent time, and let
// a privileged user fire one immediately regardless of the toggle.
const canRunOwnerJobs = requireRole('ADMIN', 'OWNER', 'DEVELOPER');
router.get('/whatsapp/owner-jobs', asyncHandler(listOwnerWhatsAppJobs));
router.post('/whatsapp/owner-jobs/:job/run', canRunOwnerJobs, messageLimiter, asyncHandler(runOwnerWhatsAppJobNow));
router.put('/whatsapp/owner-jobs/:job/schedule', canRunOwnerJobs, asyncHandler(updateOwnerWhatsAppJobSchedule));

// Party & Broker "Dues on this Day" payment reminders (Settings -> Dues on this Day)
router.get('/whatsapp/dues-on-date', asyncHandler(getDuesOnDate));
router.post('/whatsapp/dues-on-date/send-single', messageLimiter, asyncHandler(sendDueOnDateSingle));
router.post('/whatsapp/dues-on-date/send-bulk', bulkMessageLimiter, asyncHandler(sendDuesOnDateBulk));
router.put('/whatsapp/dues-on-date/schedule', canRunOwnerJobs, asyncHandler(updatePartyDueTodaySchedule));

// Pending-loads reminder to a supplier (Party Ledger button). Throttled server-side.
router.post('/whatsapp/parties/:partyId/reminder', messageLimiter, asyncHandler(sendPartyReminder));
// Which of the ledger's reminder buttons apply to this party (pending loads /
// outstanding invoices) - the page hides the ones that don't.
router.get('/whatsapp/parties/:partyId/reminder-context', asyncHandler(getPartyReminderContext));
// Payment reminder → the buyer, the broker(s) on the due invoices, or both.
router.post('/whatsapp/parties/:partyId/payment-reminder', messageLimiter, asyncHandler(sendPartyPaymentReminder));
// Party Ledger "Schedule" option - fully custom recurring payment reminder for
// this one party (time/day/frequency + a stop condition). Fired by the sweep
// in whatsappJobs.ts, not by these routes - these just edit the row.
router.get('/whatsapp/parties/:partyId/reminder-schedule', asyncHandler(getPartyReminderSchedule));
router.put('/whatsapp/parties/:partyId/reminder-schedule', asyncHandler(upsertPartyReminderSchedule));
router.delete('/whatsapp/parties/:partyId/reminder-schedule', asyncHandler(deletePartyReminderSchedule));
router.post('/whatsapp/parties/:partyId/send-ledger', messageLimiter, asyncHandler(sendPartyLedgerWhatsApp));
// Brokerage statement → broker, fired by the "WhatsApp Ledger" button on the
// Brokerage Report detail page.
router.post('/whatsapp/brokers/:brokerId/send-ledger', messageLimiter, asyncHandler(sendBrokerLedgerWhatsApp));

// Lorry booking register, fed by the transporter's inbound WhatsApp messages
// (Freight Dues → Lorry Confirmations).
router.get('/whatsapp/transport-confirmations', asyncHandler(listTransportConfirmations));
// Ahead of the :id routes - "lookup" would otherwise be read as an id.
router.get('/whatsapp/transport-confirmations/lookup', asyncHandler(lookupLorryConfirmation));
router.get('/whatsapp/lorry/contact-info', asyncHandler(getLorryContactInfo));
router.patch('/whatsapp/transport-confirmations/:id', asyncHandler(updateTransportConfirmation));
router.post('/whatsapp/transport-confirmations/:id/dismiss', asyncHandler(dismissTransportConfirmation));
router.post('/whatsapp/transport-confirmations/:id/restore', asyncHandler(restoreTransportConfirmation));
// Factory pin + load + gate/hamali numbers → the driver of an arriving purchase
// lorry. Fires automatically when the transporter's message quotes its
// requirement code; this is the by-hand path for the ones that don't.
router.post('/whatsapp/transport-confirmations/:id/driver-brief', messageLimiter, asyncHandler(sendInboundDriverBriefHandler));

// Invoice + EWB + driver bundle to the broker/buyer, and buyer details to the driver.
router.post('/whatsapp/dispatches/:id/send', messageLimiter, asyncHandler(sendDispatchWhatsApp));
// Re-send just the driver's message (normally fires once, at dispatch creation).
router.post('/whatsapp/dispatches/:id/resend-driver', messageLimiter, asyncHandler(resendDriverWhatsApp));
// Sale order confirmation → buyer. Fires automatically on booking; this route
// is the manual re-send from the Sale Orders list.
router.post('/whatsapp/sale-orders/:id/confirmation', messageLimiter, asyncHandler(sendSaleOrderConfirmation));

// Lorry Payment summary → driver / transporter on WhatsApp.
router.post('/whatsapp/lorry-payment/send-summary', messageLimiter, asyncHandler(sendLorryPaymentWhatsApp));

// Driver kata submissions (buyer weighbridge slips sent via WhatsApp)
router.get('/whatsapp/driver-kata-submissions', asyncHandler(listDriverKataSubmissions));
router.post('/whatsapp/driver-kata-submissions/:id/approve', asyncHandler(approveDriverKataSubmission));
router.post('/whatsapp/driver-kata-submissions/:id/reject', asyncHandler(rejectDriverKataSubmission));

export default router;
