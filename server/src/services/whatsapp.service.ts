import { MILL_LOCATION } from '../lib/millLocation.js';
import { WHATSAPP_TIMEOUT_MS, whatsappErrorMessage } from '../lib/fetchTimeout.js';
import type { WaLanguage } from '@prisma/client';
export type { WaLanguage };
import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { mintFileUrl, SHARED_FILE_TTL_SECONDS } from '../lib/fileAccessToken.js';
import { weighbridgeSlipToken } from '../lib/weighbridgeSlipToken.js';
import { istCalendar, istParts } from '../lib/istDate.js';
import { coordLabel, coordUrl, mapsUrlFor, resolveLatLngFromMapsLink } from '../lib/mapsLink.js';
import { FACTORY } from '../lib/gpsPlaces.js';

/**
 * WhatsApp notifications via Fast2SMS (Meta Cloud API BSP), sharing the KNM
 * Multi ERP business number. Every send - success, failure or skip - is
 * recorded in WhatsAppLog so the UI can show delivery state and offer resends.
 *
 * Design rules:
 *  - NEVER throw from a notify helper: a WhatsApp hiccup must not fail the
 *    business action (PO create, payment, stock-in, dispatch) that triggered it.
 *  - Fire-and-forget: callers invoke `void whatsappService.notifyX(...)` after
 *    their transaction commits.
 *  - WHATSAPP_TEST_MODE reroutes every message to WHATSAPP_TEST_NUMBER so the
 *    whole pipeline can be exercised without messaging real parties.
 *
 * Env:
 *  - FAST2SMS_API_KEY          Fast2SMS Dev API key (Authorization header)
 *  - FAST2SMS_PHONE_NUMBER_ID  Fast2SMS phone-number id; optional for the simple
 *                              GET send (omit to use the account's connected
 *                              number) but REQUIRED for location-header templates,
 *                              which go over the separate Meta-format POST
 *                              endpoint. Do NOT put a Meta phone-number-id here -
 *                              Fast2SMS rejects it.
 *  - WHATSAPP_ENABLED          'true' to send at all (default off)
 *  - WHATSAPP_TEST_MODE        anything but 'false' reroutes to the test number
 *  - WHATSAPP_TEST_NUMBER      where test-mode messages land (owner's phone)
 *  - FAST2SMS_TMPL_<KEY>       numeric Fast2SMS message_id per approved template
 *                              (used by the simple GET send). This is the ENGLISH
 *                              copy - see FAST2SMS_TMPL_<KEY>_<LANG> below.
 *  - FAST2SMS_TMPL_<KEY>_<LANG> the same template's message_id in TE/TA/KN/HI.
 *                              Meta approves one template per language, each with
 *                              its own id; the ERP picks by the party's
 *                              Party.waLanguage and falls back to English when the
 *                              language copy is not configured (or not yet approved).
 *  - FAST2SMS_TMPL_NAME_<KEY>  the template's approved NAME (e.g. driver_industries),
 *                              needed only for templates sent via the Meta-format
 *                              POST endpoint (location headers can't use a numeric
 *                              message_id - Meta's template API wants the name)
 */

const FAST2SMS_URL = 'https://www.fast2sms.com/dev/whatsapp';

/** Template keys - each maps to an approved template's Fast2SMS message_id. */
export type WaTemplateKey =
  | 'PO_CREATED' // rvp_po_created: party, po number(s), lorries, price/kg
  | 'STOCKIN_CONFIRMED' // rvp_stockin_confirmed: party, lorry, party invoice number, date
  | 'VERIFICATION_STATEMENT' // rvp_verification_statement (document header): party, lorry, net weight, amount
  | 'PAYMENT_SENT' // rvp_payment_sent (image header): party, amount, date, reference
  // rvp_payment_sent_text (no header - used when no screenshot): party, amount, date, reference.
  // Its approved BODY must not mention a screenshot: this is the template that goes
  // out precisely when there is no attachment. It also must not share PAYMENT_SENT's
  // message_id - see the guard in notifyPaymentSent.
  | 'PAYMENT_SENT_TEXT'
  // rvp_lorry_payment (11 vars): date, lorry, destination, gross freight, kata, hamali, other deductions, net payable, amount paid, ref, balance.
  | 'LORRY_PAYMENT'
  | 'LORRY_PAYMENT_TEXT'
  | 'RECEIPT_RECEIVED' // rvp_receipt_received: payer, amount, date, reference - Receipt has no screenshot field, text-only
  | 'DISPATCH_PARTY' // rvp_dispatch_party (document header): buyer, invoice, lorry, qty, driver, phone - self-taken orders (no broker)
  | 'DISPATCH_PARTY_BROKER' // rvp_dispatch_party_broker (document header): buyer, invoice, lorry, qty, driver, phone, broker - buyer copy when a broker exists
  | 'DISPATCH_BROKER' // rvp_dispatch_broker (document header): broker, buyer, invoice, lorry, qty, driver, phone - broker copy
  | 'DISPATCH_DRIVER' // driver_industries (LOCATION header - name-addressed POST): driver, lorry, party, destination, load, party phone, maps link
  // inbound_driver_brief (LOCATION header - name-addressed POST, same mechanics
  // as DISPATCH_DRIVER): lorry, load, loading place, unloading point, factory
  // contact, hamali contact, maps link. The mirror of DISPATCH_DRIVER pointed
  // the other way - sent to the driver of a PURCHASE lorry as soon as the
  // transporter books it, so he has the factory pin and the two numbers he will
  // need at the gate before he starts. No driver-name slot: the transporter's
  // message carries a phone, not a name.
  | 'INBOUND_DRIVER_BRIEF'
  // lorry_coming (Utility, en, no header, 7 vars: lorry, supplier/buyer, load,
  // distance, ETA, driver phone, requirement code). Sent to the internal alert
  // list when a booked lorry crosses the approach ring - ten km out by default,
  // which is the warning the office and the weighbridge need.
  //
  // Note the STATIC labels in the body: it reads "Distance: {{4}} km away", so
  // that slot carries the bare number, the same trap SALE_ORDER_CONFIRMED
  // documents. The "Supplier:" label is static too, and {{2}} now also carries
  // a BUYER when the arrival is an empty lorry coming in to load - the template
  // is approved copy and cannot be re-worded per kind, so the label reads a
  // little oddly on those. Changing it means a fresh Meta submission.
  | 'INBOUND_APPROACH_OFFICE'
  // inbound_hamali_ready (Utility, hi, no header, 4 vars: lorry, load,
  // supplier, driver phone). The same crossing, told to the unloading team, who
  // need the fifteen minutes rather than the detail. Sent at the APPROACH ring,
  // not the gate ring: three km is four minutes, which is no use to a team that
  // has to assemble.
  | 'INBOUND_APPROACH_HAMALI'
  | 'REMINDER' // rvp_reminder: party, pending lorries, per-PO breakdown
  | 'PAYMENT_REMINDER' // payment_reminder: recipient, outstanding amount, comma-separated invoice list
  // rvp_party_ledger (document header - statement PDF): name, period, total debits,
  // total credits, closing bal. Reused as-is for the Brokerage Report's "WhatsApp
  // Ledger" send too (sendBrokerLedgerStatement) - a broker's account behaves
  // exactly like a supplier's (brokerage credited = Credit, payment made = Debit),
  // so there was no need to submit a separate rvp_broker_ledger template for
  // Meta to approve. relatedType still records 'BROKER_LEDGER' on those log rows
  // so WhatsAppLog can tell the two sends apart even though they share a template.
  | 'PARTY_LEDGER'
  // rvp_private_loan_statement (approved in EN/TE/HI, 2026-08-21 — see
  // docs/whatsapp-private-loan-statement-template.md): borrower,
  // outstanding principal, rate %, as-on date, accrued interest, total
  // payable.
  | 'PRIVATE_LOAN_STATEMENT'
  | 'OWNER_DISPATCH_REMINDER' // rvp_owner_dispatch: buyer, order, dispatch-by date, order ref
  | 'OWNER_WEEKLY_SUMMARY' // rvp_owner_weekly: date range + 3 black-seed lorry counts + 4 figures each for pappu and husk
  | 'OWNER_DUES_DIGEST' // rvp_owner_dues (document header - full outstanding-dues PDF): date, total receivable, overdue, top pending
  | 'OWNER_DUE_TODAY_DIGEST' // due_today: date, total due today, bill count, itemised list - see docs/whatsapp-owner-due-today-template.md
  | 'OWNER_BUSINESS_SNAPSHOT' // rvpdaily: date, total receivable, overdue receivable, total payable, overdue invoices pending, net profit (see docs/whatsapp-owner-business-snapshot-template.md)
  | 'SUPPORT_TICKET' // rvp_support_ticket (image header - the screen capture): reporter, page, note, time
  // rvp_support_ticket_text (no header) - same four variables, used when the
  // browser couldn't capture the screen. Like PAYMENT_SENT_TEXT, its approved
  // body must NOT mention an attached screenshot, and it must not share
  // SUPPORT_TICKET's message_id (see the guard in notifySupportTicket).
  | 'SUPPORT_TICKET_TEXT'
  // rvp_wishes / rvp_rema (image header - the Gemini-generated occasion graphic): recipient
  // name, occasion message body. One generic template covers every occasion
  // (festival, Independence Day, etc.) - the varying part is the two variables,
  // not the template itself. See docs/whatsapp-wishes-template.md.
  // Approved under name `rvp_rema` on +917207146094 with Fast2SMS message_id 31089.
  | 'WISHES'
  // rvp_buyer_kata_alert (image header - buyer weighbridge slip): lorry, buyer, product, dispatched wt, kata wt, shortage
  | 'BUYER_KATA_ALERT'
  | 'BUYER_KATA_ALERT_TEXT'
  | 'WEIGHBRIDGE_SECOND_REMINDER' // driver/hamali: role, vehicle, ticket, first weight/time
  | 'WEIGHBRIDGE_PAID_SLIP' // signed PDF: driver, ticket, vehicle, net weight, amount
  | 'DRIVER_UNLOADED_KATA' // driver_unloaded_signed_kata (image header): driver, lorry, location, gross, tare, net, shortage
  | 'DRIVER_SECOND_REMINDER' // 2nd_weight_remainder (Telugu): driver, lorry, location
  | 'HAMALI_SECOND_REMINDER' // hamali_remainder (Hindi): hamali incharge, lorry
  | 'INTERNAL_KATA_ALERT' // rvp_kata_alert (Utility, image header): vehicle, date, time, party, commodity, net weight
  | 'INBOUND_MESSAGE' // inbound_erp_alert (Utility, en, 3 vars: customer, time, query details)
  // rvp_market_price_reminder (Utility, en, no header, 3 vars: date, missing
  // commodities, reminder no.). Until its message_id is set, the reminder goes
  // out on INBOUND_MESSAGE instead. See docs/whatsapp-market-price-template.md.
  | 'MARKET_PRICE_REMINDER'
  // Black-seed quality inspection (docs/whatsapp-quality-inspection-templates.md).
  // All but the video end in a dynamic URL button; its value goes LAST in
  // variables_values (Fast2SMS order: header, body, then button variables).
  | 'QC_UPLOAD_LINK' // rvp_qc_upload_link: lorry, PO; button = inspector token
  | 'QC_OWNER_REVIEW' // qc_owner_check (image): lorry, party, neatness, holes/damage, dust, grade, score, damaged; button = inspection id
  | 'QC_OWNER_VIDEO' // quality_pics_inspection (video): party, lorry, PO, date - owner's review copy of each unloading video
  | 'QC_REPORT_PHOTO' // qc_doc_party (document PDF): party, lorry, PO, date, grade, score, damaged, deduction, remarks; button = report token
  | 'QC_REPORT_VIDEO' // qc_video_party (video): party, lorry, PO, date
  // saleorder_directmsg (Utility, en, no header, 7 vars: buyer, order date, order
  // no, quantity MT, rate /KG, dispatch date, reference). The buyer's copy of a
  // sale order the moment it is booked. Note the template's STATIC labels - the
  // body already reads "Quantity: {{4}} MT" and "Rate: {{5}} /KG", so those two
  // slots carry the bare number: putting "25.00 MT" in {{4}} would print
  // "25.00 MT MT".
  | 'SALE_ORDER_CONFIRMED'
  // transport_sent (Utility, en, no header, 3 vars: transporter, loading date,
  // vehicles line). The day's vehicle requirement from the Loading Calendar.
  // The third slot carries the WHOLE fleet on one line - Meta drops a variable
  // containing a newline - so it is pipe-separated, not a block.
  | 'VEHICLE_INDENT'
  // rvp_unfixed_fixed (Utility, no header, 7 vars - PENDING Meta approval, see
  // docs/whatsapp-unfixed-contract-templates.md): party, contract no, fixed
  // rate, quantity MT, total value, paid so far, balance payable.
  | 'UNFIXED_PRICE_FIXED'
  // rvp_unfixed_deadline (Utility, no header, 5 vars - PENDING Meta approval):
  // party, contract no, deadline date, days left, quantity MT.
  | 'UNFIXED_DEADLINE_REMINDER'
  // rvp_sale_contract_month (Utility, no header, 7 vars - PENDING Meta approval,
  // see docs/whatsapp-sale-contract-templates.md): buyer, contract no, product,
  // month, quantity to lift this month MT, lifted so far MT, contract balance MT.
  | 'SALE_CONTRACT_MONTHLY'
  // rvp_unfixed_booked (Utility, DOCUMENT header - the contract PDF, 8 vars - PENDING Meta approval, see
  // docs/whatsapp-unfixed-contract-templates.md): party, contract no, deal date,
  // quantity MT, base rate, price basis, advance limit, fix deadline.
  | 'UNFIXED_CONTRACT_BOOKED'
  // rvp_sale_contract_booked (Utility, DOCUMENT header - the contract PDF, 10 vars - PENDING Meta
  // approval, see docs/whatsapp-sale-contract-templates.md): buyer, contract no,
  // deal date, product, total MT, monthly MT, start month, rate, price basis,
  // payment terms.
  | 'SALE_CONTRACT_BOOKED'
  // rvp_transport_code_sheet (Utility, DOCUMENT header - the code sheet PDF,
  // 4 vars): transporter, period, lorries, total MT.
  | 'TRANSPORT_CODE_SHEET'
  // e_invoice (Utility, DOCUMENT header - the note PDF, 9 vars): party, "Credit
  // Note"/"Debit Note", note no, date, against invoice, reason, taxable, GST, total.
  | 'GST_NOTE'
  // gst_itc_reminder (Utility, en, no header, 5 vars: supplier, bill count,
  // bill list, GST involved, RVP GSTIN) - GST Hub chaser to a supplier whose
  // invoices are missing from RVP's GSTR-2B. See docs/whatsapp-gst-hub-templates.md.
  // Pending Meta approval: until FAST2SMS_TMPL_GST_ITC_REMINDER is set the
  // send is SKIPPED and the Hub offers the manual WhatsApp button instead.
  | 'GST_ITC_REMINDER'
  // rvp_cut_bill (Utility, en, DOCUMENT header - the cut bill PDF, with the
  // inward E-Way Bill appended when one is active, 8 vars: farmer, invoice no,
  // date, weight kg, rate /kg, amount, vehicle, EWB no). Sent to the party and
  // driver phones on the Cut Bill form. See docs/whatsapp-cut-bill-template.md.
  | 'CUT_BILL'
  // hamali_work_done_report (Utility, en, no header, 4 vars: work date(s),
  // entered by, entry count, one-line summary) - owner nudge when the hamali
  // crew submits daily work. Dynamic Approve button -> /hamali-approve/<token>.
  // See docs/whatsapp-hamali-work-template.md.
  | 'HAMALI_WORK_UPDATE'
  // rvp_apmc_permit (Utility, en, DOCUMENT header - the permit PDF, 5 vars:
  // driver/transporter, vehicle, permit no, loading town, valid until). See
  // docs/whatsapp-apmc-permit-template.md. Pending Meta approval: until
  // FAST2SMS_TMPL_APMC_PERMIT is set the send is logged SKIPPED.
  | 'APMC_PERMIT';

const DEFAULT_TEMPLATE_IDS: Partial<Record<WaTemplateKey, string>> = {
  // Contract, code-sheet and GST-note templates, submitted 2026-11-30 on the
  // shared KNM number (+917207146094) - PENDING Meta approval; until then the
  // provider refuses the send and it is logged FAILED, nothing else breaks.
  // Wording in docs/whatsapp-fast2sms-submission-sheet.md.
  SALE_CONTRACT_BOOKED: '49003', // sales_contract
  UNFIXED_CONTRACT_BOOKED: '49005', // unfix_contract2
  SALE_CONTRACT_MONTHLY: '49007', // sale_contract_monthly
  TRANSPORT_CODE_SHEET: '49008', // rvp_transport_code_sheet
  GST_NOTE: '49010', // e_invoice
  // cut_bill (document header), submitted 2026-12-12 on the shared KNM number -
  // PENDING Meta approval. Keep FAST2SMS_TMPL_CUT_BILL blank on Render.
  CUT_BILL: '52470',
  HAMALI_WORK_UPDATE: '52226', // hamali_work_done_report, approved by Meta
  // Black-seed quality inspection, submitted 2026-12-04 on the shared KNM
  // number (+917207146094) - PENDING Meta approval. Panel names differ from the
  // drafted rvp_qc_* (the id is what the code sends on); leave the
  // FAST2SMS_TMPL_QC_* env vars blank on Render so these defaults apply.
  // See docs/whatsapp-quality-inspection-templates.md.
  QC_OWNER_REVIEW: '50174', // qc_owner_check (image): owner photo card + ratings
  QC_OWNER_VIDEO: '50169', // quality_pics_inspection (video): owner's video copy
  QC_REPORT_PHOTO: '50176', // qc_doc_party (document): party PDF report
  QC_REPORT_VIDEO: '50177', // qc_video_party (video): party video
  DISPATCH_PARTY: '26405',
  DISPATCH_PARTY_BROKER: '26406',
  DISPATCH_BROKER: '26407',
  // DISPATCH_DRIVER is absent on purpose. driver_industries (message_id 28540,
  // approved 2026-08-12) carries a LOCATION header, and a location header can
  // only be filled over the Meta-format POST send, which addresses templates by
  // NAME - see DEFAULT_TEMPLATE_NAMES below and notifyDispatchDriver. An id here
  // would send the body with no header and fail the whole message on Meta's
  // parameter-count check, so FAST2SMS_TMPL_DISPATCH_DRIVER is inert by design.
  // payment_reminder + rvp_owner_dispatch, approved together on the shared KNM
  // number (+917207146094). OWNER_DISPATCH_REMINDER previously carried
  // '1618894512932537' - a *Meta* template id, not a Fast2SMS message_id (those
  // are 5-digit, like these) - and every daily reminder 400'd with "Template ID
  // (message_id) is invalid or not approved". Keep this column Fast2SMS-only.
  PAYMENT_REMINDER: '26195',
  OWNER_DISPATCH_REMINDER: '26196',
  // rvp_owner_dues (4 vars) + rvp_owner_weekly (12 vars), approved 2026-08-11.
  // These two were the last owner templates logging SKIPPED for want of an id.
  OWNER_DUES_DIGEST: '28387',
  OWNER_WEEKLY_SUMMARY: '28393',
  // due_today (the "bills due today" digest - see
  // docs/whatsapp-owner-due-today-template.md), approved 2026-08-15 on the
  // shared KNM number. Submitted under the name "due_today" rather than the
  // drafted "rvp_owner_due_today".
  OWNER_DUE_TODAY_DIGEST: '28801',
  // rvpdaily (the business snapshot - see docs/whatsapp-owner-business-snapshot-template.md),
  // approved 2026-08-15 on the shared KNM number. Submitted under the name
  // "rvpdaily" rather than the drafted "rvp_owner_snapshot" - the id is what
  // the code sends on, so the approved NAME only matters for reading the
  // Fast2SMS panel.
  OWNER_BUSINESS_SNAPSHOT: '28806',
  // rvp_support_ticket (image header) + rvp_support_ticket_text (no header),
  // approved 2026-08-11. See the guard in notifySupportTicket - these two must
  // never collapse to the same id.
  SUPPORT_TICKET: '28539',
  SUPPORT_TICKET_TEXT: '28541',
  // rvp_private_loan_statement (6 vars), approved 2026-08-21 on the shared
  // KNM number (+917207146094). Fast2SMS message_id 28933 (Meta template ID
  // 1061557026326427). Telugu (28935) and Hindi (28936) wired in
  // LANGUAGE_TEMPLATE_IDS below.
  PRIVATE_LOAN_STATEMENT: '28933',
  WISHES: '31089',
  // payment_sent_text (Utility template, 4 vars: recipient, amount, date, ref), approved on
  // the shared KNM number (+917207146094). Fast2SMS message_id 26191 (Meta template ID 1698096171478475).
  PAYMENT_SENT_TEXT: '26191',
  // lorry_english (Utility template, 11 vars), created on the shared KNM
  // number (+917207146094). Fast2SMS message_id 31369 (Meta template ID
  // 1081272931051099). See docs/whatsapp-lorry-payment-template.md.
  LORRY_PAYMENT: '31369',
  LORRY_PAYMENT_TEXT: '31369',
  // rvp_buyer_kata_alert (Utility template, 6 vars, image header), approved on the shared KNM
  // number (+917207146094). Fast2SMS message_id 31798 (Meta template ID 1510273787797520).
  BUYER_KATA_ALERT: '31798',
  BUYER_KATA_ALERT_TEXT: '31798',
  //
  // rvp_party_ledger, approved on the shared KNM number. This id was only ever
  // set as the Render env var FAST2SMS_TMPL_PARTY_LEDGER (sync: false, no repo
  // fallback) - and at some point that var got set to Fast2SMS's "Template ID"
  // (1722162119088482, the Meta-side identifier shown in the panel) instead of
  // its "Message ID" (28223, what `message_id` on the send API actually wants),
  // same mixup as the OWNER_DISPATCH_REMINDER incident above. Every ledger send
  // 400'd with "Template ID (message_id) is invalid or not approved" until this
  // was baked in. Keep the Render var correct too - env still wins over this
  // default when both are set.
  PARTY_LEDGER: '28223',
  // Delivery completed — signed kata slip (IMAGE header, 7 vars: driver, lorry, location, gross, tare, net, shortage)
  DRIVER_UNLOADED_KATA: '33504',
  // 2nd weight reminder to driver (Telugu template 2nd_weight_remainder, 3 vars: driver, lorry, location)
  DRIVER_SECOND_REMINDER: '33509',
  // 2nd weight reminder to hamali (Hindi template hamali_remainder, 2 vars: hamali in-charge, lorry)
  HAMALI_SECOND_REMINDER: '33510',
  // Inbound message forward to internal team members (Utility template inbound_erp_alert, 3 vars: customer, time, query details).
  // Approved under name `inbound_erp_alert` on +917207146094 with Fast2SMS message_id 33710 (Meta template ID 1637095604616926).
  INBOUND_MESSAGE: '33710',
  // Internal weighbridge Kata alert to internal members (Utility template rvp_kata_alert, IMAGE header, 6 vars: vehicle, date, time, party, commodity, net weight).
  // Created on +917207146094 with Fast2SMS message_id 33711 (Meta template ID 1094782289801137).
  INTERNAL_KATA_ALERT: '33711',
  // Sale order confirmation to the buyer (Utility template saleorder_directmsg,
  // no header, 7 vars). Approved on the shared KNM number (+917207146094) with
  // Fast2SMS message_id 41342 (Meta template ID 967869945935351). As with
  // PARTY_LEDGER above: 41342 is the Message ID the send API wants - never put
  // the 15-digit Meta "Template ID" here or every send 400s.
  SALE_ORDER_CONFIRMED: '41342',
  // Vehicle requirement -> transporter (Utility template transport_sent, no
  // header, 3 vars). Approved on the shared KNM number (+917207146094) with
  // Fast2SMS message_id 43900 (Meta template ID 2042323199808316). 43900 is the
  // Message ID the send API wants - never the 15-digit Meta "Template ID".
  VEHICLE_INDENT: '43900',
  // Approach alert to the internal team (Utility template lorry_coming, no
  // header, 7 vars). Approved on the shared KNM number (+917207146094) with
  // Fast2SMS message_id 45276 (Meta template ID 23144919...). As with
  // PARTY_LEDGER and VEHICLE_INDENT above: 45276 is the Message ID the send API
  // wants - never the 15-digit Meta "Template ID", or every send 400s with
  // "Template ID (message_id) is invalid or not approved".
  INBOUND_APPROACH_OFFICE: '45276',
};

/**
 * Non-English message_ids, keyed language → template → id. Every entry here is a
 * SEPARATE approved template on Fast2SMS carrying the same variable slots in the
 * same order as its English twin, so only the id changes at send time.
 *
 * Filled in as Meta approves each translated copy (see
 * docs/whatsapp-multilingual-templates.md for the submitted wording). Anything
 * missing falls back to English rather than skipping the send.
 *
 * The ids run in one near-consecutive block per template, so a transposed digit
 * silently sends a Tamil supplier the Telugu copy - both are valid, approved
 * ids, and nothing errors. `whatsappLanguage.test.ts` pins each one.
 */
const LANGUAGE_TEMPLATE_IDS: Partial<Record<Exclude<WaLanguage, 'EN'>, Partial<Record<WaTemplateKey, string>>>> = {
  // po_* approved 2026-08-11; stockin_* approved 2026-08-12; private loan statements approved 2026-08-21;
  // lorry_* (EN 31369, TE 31377, HI 31378, TA 31379) created 2026-09-04 on +917207146094.
  // driver_unloaded_signed_kata_* (EN 33504, TE 33505, HI 33506, KN 33507, TA 33508);
  // 2nd_weight_remainder (TE 33509); hamali_remainder (HI 33510) created 2026-09-18.
  TE: { PO_CREATED: '28599', STOCKIN_CONFIRMED: '28595', PRIVATE_LOAN_STATEMENT: '28935', LORRY_PAYMENT: '31377', LORRY_PAYMENT_TEXT: '31377', DRIVER_UNLOADED_KATA: '33505', DRIVER_SECOND_REMINDER: '33509' },
  TA: { PO_CREATED: '28598', STOCKIN_CONFIRMED: '28594', LORRY_PAYMENT: '31379', LORRY_PAYMENT_TEXT: '31379', DRIVER_UNLOADED_KATA: '33508' },
  KN: { PO_CREATED: '28597', STOCKIN_CONFIRMED: '28593', DRIVER_UNLOADED_KATA: '33507' },
  HI: { PO_CREATED: '28596', STOCKIN_CONFIRMED: '28592', PRIVATE_LOAN_STATEMENT: '28936', LORRY_PAYMENT: '31378', LORRY_PAYMENT_TEXT: '31378', DRIVER_UNLOADED_KATA: '33506', HAMALI_SECOND_REMINDER: '33510' },
};

/**
 * The message_id to send `key` on, in `language`.
 *
 * Resolution order, first hit wins:
 *   1. FAST2SMS_TMPL_<KEY>_<LANG>   env override for the language copy
 *   2. LANGUAGE_TEMPLATE_IDS        checked-in id for the language copy
 *   3. FAST2SMS_TMPL_<KEY>          env override for English
 *   4. DEFAULT_TEMPLATE_IDS         checked-in English id
 *
 * The fall-through to English is deliberate: a party marked Tamil must still get
 * their PO confirmation on the day the Tamil template is still in review.
 */
export function templateId(key: WaTemplateKey, language: WaLanguage = 'EN'): string | undefined {
  if (language !== 'EN') {
    const localised =
      process.env[`FAST2SMS_TMPL_${key}_${language}`]?.trim() || LANGUAGE_TEMPLATE_IDS[language]?.[key];
    if (localised) return localised;
  }
  return process.env[`FAST2SMS_TMPL_${key}`]?.trim() || DEFAULT_TEMPLATE_IDS[key] || undefined;
}

/** Which language a send actually went out in, after the English fall-back above. */
export function resolvedLanguage(key: WaTemplateKey, language: WaLanguage = 'EN'): WaLanguage {
  if (language === 'EN') return 'EN';
  const localised =
    process.env[`FAST2SMS_TMPL_${key}_${language}`]?.trim() || LANGUAGE_TEMPLATE_IDS[language]?.[key];
  return localised ? language : 'EN';
}

/**
 * One saleable product's line in the weekly summary. `orders`/`orderedMt` are
 * the week's intake; `dispatchedMt` is what physically left during the week
 * (against any order, new or old); `pendingMt` is the LIVE undelivered balance
 * across every open order - the standing commitment to buyers, not just the
 * unshipped part of this week's intake.
 */
export interface ProductWeekStats {
  orders: number;
  orderedMt: string;
  dispatchedMt: string;
  pendingMt: string;
}

export interface OwnerWeeklyStats {
  seed: { orderedLorries: number; arrivedLorries: number; pendingLorries: number };
  pappu: ProductWeekStats;
  husk: ProductWeekStats;
}

// Templates sent over the Meta-format POST endpoint (location headers) are
// addressed by their approved NAME, not the numeric message_id above. The name
// must match the Fast2SMS panel exactly, and the template must be approved under
// the number FAST2SMS_PHONE_NUMBER_ID points at - a name approved on another of
// the account's numbers 404s with "Template not found." Run the
// /check-driver-template diagnostic (whatsappJobs.ts) when that happens.
const DEFAULT_TEMPLATE_NAMES: Partial<Record<WaTemplateKey, string>> = {
  OWNER_DISPATCH_REMINDER: 'owner_dispatch_reminder',
  DISPATCH_DRIVER: 'driver_industries',
  INBOUND_DRIVER_BRIEF: 'inbound_driver_brief',
  WISHES: 'rvp_rema',
  BUYER_KATA_ALERT: 'rvp_buyer_kata_alert',
  BUYER_KATA_ALERT_TEXT: 'rvp_buyer_kata_alert_text',
  DRIVER_UNLOADED_KATA: 'driver_unloaded_signed_kata',
  DRIVER_SECOND_REMINDER: '2nd_weight_remainder',
  HAMALI_SECOND_REMINDER: 'hamali_remainder',
  INBOUND_MESSAGE: 'inbound_erp_alert',
  INTERNAL_KATA_ALERT: 'rvp_kata_alert',
};

function templateName(key: WaTemplateKey, language?: WaLanguage | null): string | undefined {
  // Meta approves one template per language, each under its own NAME. The
  // language copy is tried first and English is the fallback, so a template
  // whose Hindi copy is still in review keeps sending in English rather than
  // skipping - the same rule the numeric message_id lookup follows.
  if (language && language !== 'EN') {
    const localised = process.env[`FAST2SMS_TMPL_NAME_${key}_${language}`]?.trim();
    if (localised) return localised;
  }
  return process.env[`FAST2SMS_TMPL_NAME_${key}`]?.trim() || DEFAULT_TEMPLATE_NAMES[key] || undefined;
}

/**
 * The ONE number the deferred-dispatch reminder goes to (Reddy).
 *
 * Deliberately not the Settings alert list, which every other internal alert
 * fans out to. This reminder repeats daily for as long as an order sits
 * undispatched - with the whole list that is 3 billed conversations per order
 * per day, and the open husk backlog alone makes it 21 a day. One recipient
 * keeps it useful instead of spam. Override with WHATSAPP_DISPATCH_REMINDER_NUMBER
 * to redirect it without a deploy.
 */
const DISPATCH_REMINDER_NUMBER = process.env.WHATSAPP_DISPATCH_REMINDER_NUMBER?.trim() || '9440416639';

/**
 * Dedicated WhatsApp number for KNM Transport (Reddy).
 * Lorry payment messages for KNM Transport must go to Reddy, not individual drivers.
 */
export const KNM_TRANSPORT_WHATSAPP_NUMBER = process.env.KNM_TRANSPORT_WHATSAPP_NUMBER?.trim() || '9440416639';

export function resolveKnmTransportRecipient(): string {
  return normalizeWhatsAppNumber(KNM_TRANSPORT_WHATSAPP_NUMBER) || '919440416639';
}

/**
 * Normalise an Indian phone number to the 12-digit "91XXXXXXXXXX" form
 * Fast2SMS expects. Returns null when the input can't be a valid mobile.
 */
export function normalizeWhatsAppNumber(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let digits = raw.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  if (digits.length === 10) digits = `91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return digits;
  return null;
}

/** dd-MMM-yyyy, e.g. "17-Jul-2026" - unambiguous for Indian recipients. */
function fmtDate(d: Date): string {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const { day, month, year } = istCalendar(d);
  return `${String(day).padStart(2, '0')}-${months[month - 1]}-${year}`;
}

/** dd-MMM-yyyy hh:mm AM/PM, e.g. "20-Sep-2026 02:15 PM" in IST. */
export function fmtDateTime(d: Date): string {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const { day, month, year, hour, minute, ampm } = istParts(d);
  return `${String(day).padStart(2, '0')}-${months[Number(month) - 1]}-${year} ${hour}:${minute} ${ampm}`;
}

/** Indian-grouped amount, e.g. 450000 → "4,50,000". */
function fmtInr(amount: number): string {
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(Math.round(amount));
}

export interface LorryPaymentDetails {
  date: Date | string;
  lorryNumber: string;
  destination?: string | null;
  grossFreight: number;
  kata: number;
  hamali: number;
  otherDeductions: number;
  netPayable: number;
  amountPaid: number;
  reference?: string | null;
  balance: number;
  screenshotUrl?: string | null;
  isKnm?: boolean;
}

export function formatLorryPaymentText(details: LorryPaymentDetails, lang: WaLanguage = 'EN'): string {
  const dateObj = details.date instanceof Date ? details.date : new Date(details.date);
  const dtStr = isNaN(dateObj.getTime()) ? String(details.date) : fmtDate(dateObj);
  const lorry = details.lorryNumber?.trim() || '-';
  const dest = details.destination?.trim() || '-';
  const gross = fmtInr(details.grossFreight || 0);
  const kata = fmtInr(details.kata || 0);
  const hamali = fmtInr(details.hamali || 0);
  const other = fmtInr(details.otherDeductions || 0);
  const net = fmtInr(details.netPayable || 0);
  const paid = fmtInr(details.amountPaid || 0);
  const ref = details.reference?.trim() || 'Cash/Bank';
  const bal = fmtInr(details.balance || 0);

  switch (lang) {
    case 'TE':
      return [
        `*లారీ రవాణా చెల్లింపు రశీదు* 🚛`,
        `*RVP INDUSTRIES, PUNGANUR*`,
        ``,
        `📅 *తేదీ:* ${dtStr}`,
        `🚛 *లారీ నంబర్:* ${lorry}`,
        `📍 *చేరుకునే స్థలం (రూట్):* ${dest}`,
        ``,
        `━━━━━━━━━━━━━━━━━━━━`,
        `💰 *మొత్తం లారీ కిరాయి (Gross Freight):* ₹${gross}`,
        `⚖️ *కాటా ఖర్చు (Kata):* −₹${kata}`,
        `📦 *హమాలీ ఖర్చు (Hamali):* −₹${hamali}`,
        `📋 *ఇతర ఖర్చులు / తగ్గింపులు:* −₹${other}`,
        `━━━━━━━━━━━━━━━━━━━━`,
        `💵 *నికర కిరాయి (Net Payable):* ₹${net}`,
        `✅ *చెల్లించిన మొత్తం:* ₹${paid}`,
        `📌 *మిగిలిన బ్యాలెన్స్:* ₹${bal}`,
        `━━━━━━━━━━━━━━━━━━━━`,
        ``,
        `మీ రవాణా సేవలకు ధన్యవాదాలు.`,
        `*RVP INDUSTRIES*`,
      ].join('\n');

    case 'HI':
      return [
        `*लॉरी भाड़ा भुगतान रसीद* 🚛`,
        `*RVP INDUSTRIES, PUNGANUR*`,
        ``,
        `📅 *दिनांक:* ${dtStr}`,
        `🚛 *लॉरी नंबर:* ${lorry}`,
        `📍 *गंतव्य (रूट):* ${dest}`,
        ``,
        `━━━━━━━━━━━━━━━━━━━━`,
        `💰 *कुल लॉरी भाड़ा (Gross Freight):* ₹${gross}`,
        `⚖️ *कांटा खर्च (Kata):* −₹${kata}`,
        `📦 *हमाली खर्च (Hamali):* −₹${hamali}`,
        `📋 *अन्य खर्च / कटौती:* −₹${other}`,
        `━━━━━━━━━━━━━━━━━━━━`,
        `💵 *शुद्ध देय भाड़ा (Net Payable):* ₹${net}`,
        `✅ *भुगतान की गई राशि:* ₹${paid}`,
        `📌 *शेष बकाया (Balance):* ₹${bal}`,
        `━━━━━━━━━━━━━━━━━━━━`,
        ``,
        `आपकी परिवहन सेवा के लिए धन्यवाद।`,
        `*RVP INDUSTRIES*`,
      ].join('\n');

    case 'TA':
      return [
        `*லாரி வாடகை கட்டண ரசீது* 🚛`,
        `*RVP INDUSTRIES, PUNGANUR*`,
        ``,
        `📅 *தேதி:* ${dtStr}`,
        `🚛 *லாரி எண்:* ${lorry}`,
        `📍 *சேருமிடம் (வழித்தடம்):* ${dest}`,
        ``,
        `━━━━━━━━━━━━━━━━━━━━`,
        `💰 *மொத்த லாரி வாடகை (Gross Freight):* ₹${gross}`,
        `⚖️ *எடை மேடை கட்டணம் (Kata):* −₹${kata}`,
        `📦 *சுமை கூலி (Hamali):* −₹${hamali}`,
        `📋 *இதர பிடித்தங்கள் / செலவுகள்:* −₹${other}`,
        `━━━━━━━━━━━━━━━━━━━━`,
        `💵 *நிகர வாடகை (Net Payable):* ₹${net}`,
        `✅ *செலுத்திய தொகை:* ₹${paid}`,
        `📌 *மீதமுள்ள நிலுவைத் தொகை (Balance):* ₹${bal}`,
        `━━━━━━━━━━━━━━━━━━━━`,
        ``,
        `உங்கள் போக்குவரத்து சேவைக்கு நன்றி.`,
        `*RVP INDUSTRIES*`,
      ].join('\n');

    case 'EN':
    default:
      return [
        `*LORRY FREIGHT PAYMENT RECEIPT* 🚛`,
        `*RVP INDUSTRIES, PUNGANUR*`,
        ``,
        `📅 *Date:* ${dtStr}`,
        `🚛 *Lorry No:* ${lorry}`,
        `📍 *Destination:* ${dest}`,
        ``,
        `━━━━━━━━━━━━━━━━━━━━`,
        `💰 *Gross Freight:* ₹${gross}`,
        `⚖️ *Kata Fee:* −₹${kata}`,
        `📦 *Hamali Charges:* −₹${hamali}`,
        `📋 *Other Deductions/Expenses:* −₹${other}`,
        `━━━━━━━━━━━━━━━━━━━━`,
        `💵 *Net Freight Payable:* ₹${net}`,
        `✅ *Amount Paid:* ₹${paid}`,
        `📌 *Remaining Balance:* ₹${bal}`,
        `━━━━━━━━━━━━━━━━━━━━`,
        ``,
        `Thank you for your transport service.`,
        `*RVP INDUSTRIES*`,
      ].join('\n');
  }
}

export function formatLorryPaymentVariables(details: LorryPaymentDetails): string[] {
  const dateObj = details.date instanceof Date ? details.date : new Date(details.date);
  const dtStr = isNaN(dateObj.getTime()) ? String(details.date) : fmtDate(dateObj);
  return [
    dtStr,
    details.lorryNumber?.trim() || '-',
    details.destination?.trim() || '-',
    fmtInr(details.grossFreight || 0),
    fmtInr(details.kata || 0),
    fmtInr(details.hamali || 0),
    fmtInr(details.otherDeductions || 0),
    fmtInr(details.netPayable || 0),
    fmtInr(details.amountPaid || 0),
    fmtInr(details.balance || 0),
  ];
}

/** Weight in tonnes with the kg in brackets, e.g. 12340 → "12.34 MT (12,340 kg)". */
function fmtWeight(kg: number): string {
  const mt = (kg / 1000).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${mt} MT (${fmtInr(kg)} kg)`;
}

/**
 * Owner/admin mobile for internal alerts: the number set in Company Settings,
 * falling back to WHATSAPP_TEST_NUMBER so the owner flows still have a target
 * before the field is filled in. Never throws.
 */
/**
 * Resolve the effective test-mode + test-number. The UI toggle stored on the
 * CompanyProfile is authoritative; the WHATSAPP_TEST_MODE / WHATSAPP_TEST_NUMBER
 * env vars are only a fallback for when the row can't be read. Never throws.
 */
export async function resolveWhatsAppMode(): Promise<{
  testMode: boolean;
  testNumber: string | null;
  selfMode: boolean;
  ownerNumber: string | null;
}> {
  const envTestMode = process.env.WHATSAPP_TEST_MODE !== 'false'; // safety default: ON
  const envTestNumber = process.env.WHATSAPP_TEST_NUMBER?.trim() || null;
  try {
    const p = await prisma.companyProfile.findUnique({
      where: { id: 'default' },
      select: { whatsappTestMode: true, whatsappTestNumber: true, whatsappSelfMode: true, ownerWhatsappNumber: true },
    });
    return {
      testMode: p?.whatsappTestMode ?? envTestMode,
      testNumber: p?.whatsappTestNumber?.trim() || envTestNumber || p?.ownerWhatsappNumber?.trim() || null,
      selfMode: p?.whatsappSelfMode ?? false,
      // The owner's own phone - where self-mode redirects every external message.
      // Same precedence as the test-number fallback so a blank owner field still
      // lands somewhere the owner watches.
      ownerNumber: p?.ownerWhatsappNumber?.trim() || p?.whatsappTestNumber?.trim() || envTestNumber || null,
    };
  } catch {
    return { testMode: envTestMode, testNumber: envTestNumber, selfMode: false, ownerNumber: envTestNumber };
  }
}

/**
 * Templates that are addressed to the OWNER / internal alert members, never to
 * an external recipient (party, broker, driver, hamali team, transporter). In
 * self-mode these pass straight through to their real recipients; every other
 * template (and any freeform session reply, which carries no template key) is
 * treated as external and redirected to the owner number. Kept as an allowlist
 * on purpose: an unknown or newly-added template defaults to "external", which
 * is the safe side - it gets held to the owner rather than leaking to a party.
 */
const OWNER_INTERNAL_TEMPLATES: ReadonlySet<WaTemplateKey> = new Set<WaTemplateKey>([
  'OWNER_DISPATCH_REMINDER',
  'OWNER_WEEKLY_SUMMARY',
  'OWNER_DUES_DIGEST',
  'OWNER_DUE_TODAY_DIGEST',
  'OWNER_BUSINESS_SNAPSHOT',
  'SUPPORT_TICKET',
  'SUPPORT_TICKET_TEXT',
  'INTERNAL_KATA_ALERT',
  'QC_OWNER_REVIEW',
  'QC_OWNER_VIDEO',
  'HAMALI_WORK_UPDATE',
  'INBOUND_MESSAGE', // internal "a customer just messaged / market-price reminder" alert
  'MARKET_PRICE_REMINDER', // goes to the internal members to enter the day's prices
]);

/**
 * The number a message should actually be sent to, after test-mode and
 * self-mode are applied. Test mode wins (everything -> single test number).
 * Self mode redirects only EXTERNAL messages to the owner; owner/internal
 * templates keep their real recipient. `templateKey` is null for freeform
 * session replies, which are always external.
 */
function resolveSendTarget(opts: {
  testMode: boolean;
  testNumber: string | null;
  selfMode: boolean;
  ownerNumber: string | null;
  templateKey: WaTemplateKey | null;
  realNumber: string | null;
}): string | null {
  if (opts.testMode) return normalizeWhatsAppNumber(opts.testNumber);
  const isOwnerInternal = opts.templateKey ? OWNER_INTERNAL_TEMPLATES.has(opts.templateKey) : false;
  if (opts.selfMode && !isOwnerInternal) return normalizeWhatsAppNumber(opts.ownerNumber);
  return opts.realNumber;
}

export async function resolveOwnerNumber(): Promise<string | null> {
  try {
    const profile = await prisma.companyProfile.findUnique({
      where: { id: 'default' },
      select: { ownerWhatsappNumber: true },
    });
    return profile?.ownerWhatsappNumber?.trim() || process.env.WHATSAPP_TEST_NUMBER?.trim() || null;
  } catch {
    return process.env.WHATSAPP_TEST_NUMBER?.trim() || null;
  }
}

/**
 * Same list as resolveAlertRecipients, but with the name kept alongside the
 * number - the Wishes broadcast fans out to "Owners" and wants a name to put
 * in the message, not just a raw number. Falls back to a bare "Owner" label
 * when alertRecipients is empty and only ownerWhatsappNumber is set. Never throws.
 */
export async function resolveOwnerRecipients(): Promise<Array<{ name: string; phone: string }>> {
  const out: Array<{ name: string; phone: string }> = [];
  const push = (name: string | null | undefined, raw: string | null | undefined) => {
    const n = normalizeWhatsAppNumber(raw);
    if (n && !out.some((r) => r.phone === n)) out.push({ name: name?.trim() || 'Owner', phone: n });
  };
  try {
    const profile = await prisma.companyProfile.findUnique({
      where: { id: 'default' },
      select: { alertRecipients: true, ownerWhatsappNumber: true },
    });
    if (profile?.alertRecipients) {
      try {
        const parsed = JSON.parse(profile.alertRecipients) as Array<{ name?: string; phone?: string }>;
        if (Array.isArray(parsed)) for (const r of parsed) push(r?.name, r?.phone);
      } catch {
        /* malformed JSON - fall through to fallbacks */
      }
    }
    if (out.length === 0) push('Owner', profile?.ownerWhatsappNumber);
  } catch {
    /* DB unreachable - env fallback below */
  }
  if (out.length === 0) push('Owner', process.env.WHATSAPP_TEST_NUMBER);
  return out;
}

/**
 * The internal-alert distribution list (dispatch reminders, weekly summary,
 * daily dues digest). Set as up to 3 name+number members in Settings and stored
 * as a JSON string on CompanyProfile.alertRecipients. Falls back to the single
 * ownerWhatsappNumber, then WHATSAPP_TEST_NUMBER, when the list is empty. Returns
 * de-duplicated, valid Indian mobiles only. Never throws.
 */
export async function resolveAlertRecipients(): Promise<string[]> {
  const numbers: string[] = [];
  const push = (raw: string | null | undefined) => {
    const n = normalizeWhatsAppNumber(raw);
    if (n && !numbers.includes(n)) numbers.push(n);
  };
  try {
    const profile = await prisma.companyProfile.findUnique({
      where: { id: 'default' },
      select: { alertRecipients: true, ownerWhatsappNumber: true },
    });
    if (profile?.alertRecipients) {
      try {
        const parsed = JSON.parse(profile.alertRecipients) as Array<{ name?: string; phone?: string }>;
        if (Array.isArray(parsed)) for (const r of parsed) push(r?.phone);
      } catch {
        /* malformed JSON - fall through to fallbacks */
      }
    }
    if (numbers.length === 0) push(profile?.ownerWhatsappNumber);
  } catch {
    /* DB unreachable - env fallback below */
  }
  if (numbers.length === 0) push(process.env.WHATSAPP_TEST_NUMBER);
  return numbers;
}

/**
 * The single phone that in-app support tickets go to - the developer's, not the
 * owners'. Support reports are a bug queue, not business news: fanning them out
 * to the alert list put a screenshot of somebody's own mis-click on every
 * owner's phone and billed a conversation per copy. Override with
 * SUPPORT_WHATSAPP_NUMBER if the person on call changes.
 */
export const DEFAULT_SUPPORT_NUMBER = '8019965187';

export function resolveSupportRecipient(): string | null {
  return normalizeWhatsAppNumber(process.env.SUPPORT_WHATSAPP_NUMBER?.trim() || DEFAULT_SUPPORT_NUMBER);
}

/**
 * Resolves Shabari's phone number for WhatsApp receipts (Lorry Payment Receipts).
 * Per company requirement, WhatsApp receipts must ONLY go to the driver and Shabari (no one else).
 * Matches a member whose name includes 'shab' (e.g. Shabari or Shabri) from alertRecipients,
 * falling back to ownerWhatsappNumber (9902953300).
 */
export async function resolveShabariRecipient(): Promise<string | null> {
  try {
    const profile = await prisma.companyProfile.findUnique({
      where: { id: 'default' },
      select: { alertRecipients: true, ownerWhatsappNumber: true },
    });
    if (profile?.alertRecipients) {
      try {
        const parsed = JSON.parse(profile.alertRecipients) as Array<{ name?: string; phone?: string }>;
        if (Array.isArray(parsed)) {
          const match = parsed.find((r) => r?.name && /shab/i.test(r.name.trim()));
          if (match?.phone) {
            const n = normalizeWhatsAppNumber(match.phone);
            if (n) return n;
          }
        }
      } catch {
        /* malformed JSON */
      }
    }
    if (profile?.ownerWhatsappNumber) {
      const n = normalizeWhatsAppNumber(profile.ownerWhatsappNumber);
      if (n) return n;
    }
  } catch {
    /* DB unreachable */
  }
  return normalizeWhatsAppNumber(process.env.SHABARI_WHATSAPP_NUMBER || '9902953300');
}

/**
 * Who gets an *internal copy* of a message that just went to a party: the same
 * alert members as above, minus anyone already on the outgoing message (a member
 * whose number is also the party's shouldn't be told twice).
 *
 * `alreadyMessaged` is the raw phone list the party copy went to.
 *
 * In test mode every send is rerouted to the single test number, so N members
 * would land as N identical messages on top of the party's own rerouted copy -
 * one is enough to prove the copy fired, and each extra costs a billed
 * conversation. Never throws.
 */
export async function resolveInternalCopyRecipients(
  alreadyMessaged: Array<string | null | undefined> = []
): Promise<string[]> {
  const sentTo = alreadyMessaged.map(normalizeWhatsAppNumber).filter(Boolean) as string[];
  const targets = (await resolveAlertRecipients()).filter((n) => !sentTo.includes(n));
  const { testMode, selfMode } = await resolveWhatsAppMode();
  // Test mode reroutes every copy to the one test number; self mode redirects
  // the party template (so this fan-out too) to the owner. Either way N members
  // would land as N identical copies - one is enough to prove the copy fired.
  return testMode || selfMode ? targets.slice(0, 1) : targets;
}

/** Variable values are pipe-joined on the wire - strip pipes (the delimiter) from each while preserving newlines, and strip any leaked internal IDs. */
function cleanVar(v: string | number | null | undefined): string {
  const s = (v ?? '')
    .toString()
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\|+/g, ' ')
    .replace(/\s*\[[a-zA-Z0-9_\-]{10,}\]\s*/g, ' ')
    .trim();
  return s || '-';
}

interface SendArgs {
  templateKey: WaTemplateKey;
  to: string | string[] | null | undefined; // raw phone(s), normalised inside
  // Recipient's preferred language (Party.waLanguage / Broker.waLanguage).
  // Defaults to English; falls back to English when that language's copy of the
  // template isn't approved yet. Owner/internal-only templates leave it unset.
  language?: WaLanguage | null;
  variables: Array<string | number | null | undefined>;
  mediaUrl?: string; // required by templates with a media header
  documentFilename?: string; // PDF display name
  relatedType?: string;
  relatedId?: string;
}

async function log(args: SendArgs, status: 'SENT' | 'FAILED' | 'SKIPPED', extra: { phone?: string | null; error?: string; providerId?: string }) {
  try {
    await prisma.whatsAppLog.create({
      data: {
        direction: 'OUTBOUND',
        phone: extra.phone ?? null,
        template: args.templateKey,
        // The language actually used, not the one asked for - a party set to
        // Kannada whose template isn't approved yet logs EN, which is what landed.
        language: resolvedLanguage(args.templateKey, args.language ?? 'EN'),
        body: args.variables.map(cleanVar).join(' | '),
        mediaUrl: args.mediaUrl ?? null,
        relatedType: args.relatedType ?? null,
        relatedId: args.relatedId ?? null,
        status,
        errorMessage: extra.error ?? null,
        providerId: extra.providerId ?? null,
      },
    });
  } catch (e) {
    logger.error('[whatsapp] failed to write WhatsAppLog', e);
  }
}

/**
 * Send one approved template. Never throws - the outcome (SENT/FAILED/SKIPPED)
 * is recorded in WhatsAppLog and mirrored in the return value.
 * Supports passing a single phone number or array of phone numbers (e.g. party phone 1 & 2).
 */
export async function sendWhatsAppTemplate(args: SendArgs): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  const apiKey = process.env.FAST2SMS_API_KEY;
  const phoneNumberId = process.env.FAST2SMS_PHONE_NUMBER_ID;
  const enabled = process.env.WHATSAPP_ENABLED === 'true';
  // Test mode + test number come from the Settings toggle (DB), env as fallback.
  // Self mode redirects external templates to the owner (see resolveSendTarget).
  const { testMode, testNumber, selfMode, ownerNumber } = await resolveWhatsAppMode();
  const redirectedBySelfMode =
    !testMode && selfMode && !OWNER_INTERNAL_TEMPLATES.has(args.templateKey);

  if (!enabled) {
    await log(args, 'SKIPPED', { error: 'WHATSAPP_ENABLED is not true' });
    return { ok: false, skipped: true, error: 'WhatsApp sending is disabled (WHATSAPP_ENABLED)' };
  }
  if (!apiKey) {
    await log(args, 'SKIPPED', { error: 'FAST2SMS_API_KEY not configured' });
    return { ok: false, skipped: true, error: 'Fast2SMS API key is not configured' };
  }
  const messageId = templateId(args.templateKey, args.language ?? 'EN');
  if (!messageId) {
    await log(args, 'SKIPPED', { error: `FAST2SMS_TMPL_${args.templateKey} is not configured` });
    return { ok: false, skipped: true, error: `Template id for ${args.templateKey} is not configured` };
  }

  const rawList = (Array.isArray(args.to) ? args.to : [args.to]).filter(Boolean);
  const targets: Array<{ realNumber: string | null; targetNumber: string | null }> = [];

  for (const raw of rawList) {
    const realNumber = normalizeWhatsAppNumber(raw);
    const targetNumber = resolveSendTarget({
      testMode, testNumber, selfMode, ownerNumber, templateKey: args.templateKey, realNumber,
    });
    if (realNumber || targetNumber) {
      targets.push({ realNumber, targetNumber });
    }
  }

  if (targets.length === 0) {
    const error = testMode
      ? 'WHATSAPP_TEST_NUMBER is missing/invalid (test mode is on)'
      : redirectedBySelfMode
      ? 'Owner WhatsApp number is missing/invalid (self mode is on)'
      : `Recipient phone "${Array.isArray(args.to) ? args.to.join(', ') : args.to ?? ''}" is missing or not a valid Indian mobile`;
    await log(args, 'FAILED', { phone: null, error });
    return { ok: false, error };
  }

  const results: Array<{ ok: boolean; skipped?: boolean; error?: string }> = [];

  for (const { realNumber, targetNumber } of targets) {
    const target = targetNumber;
    if (!target) {
      const error = testMode
        ? 'WHATSAPP_TEST_NUMBER is missing/invalid (test mode is on)'
        : redirectedBySelfMode
        ? 'Owner WhatsApp number is missing/invalid (self mode is on)'
        : `Recipient phone "${realNumber ?? ''}" is missing or not a valid Indian mobile`;
      await log(args, 'FAILED', { phone: realNumber, error });
      results.push({ ok: false, error });
      continue;
    }

    const params = new URLSearchParams({
      message_id: messageId,
      numbers: target,
    });
    // phone_number_id is optional on Fast2SMS: when omitted it uses the number
    // connected to the account. Only send it when explicitly configured (a wrong
    // value - e.g. a Meta phone-number-id - is rejected with "not connected").
    if (phoneNumberId) params.set('phone_number_id', phoneNumberId);
    const variablesValues = args.variables.map(cleanVar).join('|');
    if (variablesValues) params.set('variables_values', variablesValues);
    if (args.mediaUrl) {
      // The provider fetches this URL server-to-server with no credentials, so
      // a stored file has to go out as a signed link rather than a public
      // bucket URL. Minted here - the one point where a media URL is handed to
      // the provider - so every caller is covered without each one
      // remembering. A longer life than an in-app link, because the recipient
      // may open the message hours or days later; still finite, which is the
      // whole point. Anything that is not one of our stored files
      // (mintFileUrl returns null) is passed through untouched.
      const shared = mintFileUrl(args.mediaUrl, SHARED_FILE_TTL_SECONDS);
      params.set('media_url', shared?.url ?? args.mediaUrl);
    }
    if (args.documentFilename) params.set('document_filename', args.documentFilename);

    try {
      const res = await fetch(`${FAST2SMS_URL}?${params.toString()}`, {
        headers: { Authorization: apiKey },
        signal: AbortSignal.timeout(WHATSAPP_TIMEOUT_MS),
      });
      const text = await res.text();
      if (!res.ok) {
        await log(args, 'FAILED', { phone: target, error: `HTTP ${res.status}: ${text.slice(0, 500)}` });
        results.push({ ok: false, error: `Fast2SMS error ${res.status}` });
        continue;
      }
      // Response may be JSON ({return: true, request_id}) or plain text - keep whatever id we can find.
      let providerId: string | undefined;
      try {
        const parsed = JSON.parse(text);
        providerId = parsed.request_id ?? parsed.message_id ?? undefined;
        if (parsed.return === false) {
          await log(args, 'FAILED', { phone: target, error: text.slice(0, 500) });
          results.push({ ok: false, error: parsed.message ?? 'Fast2SMS rejected the message' });
          continue;
        }
      } catch {
        /* plain-text success body */
      }
      await log(args, 'SENT', { phone: target, providerId });
      logger.info(`[whatsapp] ${args.templateKey} sent to ${target}${testMode ? ' (test mode)' : redirectedBySelfMode ? ' (self mode -> owner)' : ''}`);
      results.push({ ok: true });
    } catch (err) {
      const msg = whatsappErrorMessage(err);
      await log(args, 'FAILED', { phone: target, error: msg });
      logger.error(`[whatsapp] ${args.templateKey} send failed: ${msg}`);
      results.push({ ok: false, error: msg });
    }
  }

  const anyOk = results.some((r) => r.ok);
  return anyOk ? { ok: true } : { ok: false, error: results.find((r) => r.error)?.error ?? 'Send failed' };
}

export function sendDriverSecondWeightReminder(args: {
  to: string;
  driverName?: string | null;
  vehicleNumber: string;
  location?: string | null;
  ticketId?: string;
}) {
  return sendWhatsAppTemplate({
    templateKey: 'DRIVER_SECOND_REMINDER',
    to: args.to,
    language: 'TE',
    variables: [
      args.driverName?.trim() || 'డ్రైవర్ గారు',
      args.vehicleNumber,
      args.location?.trim() || 'RVP ప్లాంట్',
    ],
    relatedType: 'DRIVER_SECOND_REMINDER',
    relatedId: args.ticketId,
  });
}

export function sendHamaliSecondWeightReminder(args: {
  to: string;
  hamaliName?: string | null;
  vehicleNumber: string;
  ticketId?: string;
}) {
  return sendWhatsAppTemplate({
    templateKey: 'HAMALI_SECOND_REMINDER',
    to: args.to,
    language: 'HI',
    variables: [
      args.hamaliName?.trim() || 'हमाली टीम',
      args.vehicleNumber,
    ],
    relatedType: 'HAMALI_SECOND_REMINDER',
    relatedId: args.ticketId,
  });
}

export function sendWeighbridgeSecondWeightReminder(args: {
  to: string;
  recipientLabel: string;
  ticketId: string;
  ticketNo: number;
  vehicleNumber: string;
  firstWeightKg: number;
  firstWeighedAt: Date | null;
  location?: string | null;
}) {
  const isDriver = args.recipientLabel.toLowerCase().includes('driver');
  if (isDriver) {
    return sendDriverSecondWeightReminder({
      to: args.to,
      driverName: args.recipientLabel === 'Driver' ? 'డ్రైవర్ గారు' : args.recipientLabel,
      vehicleNumber: args.vehicleNumber,
      location: args.location || 'RVP ప్లాంట్',
      ticketId: args.ticketId,
    });
  }

  return sendHamaliSecondWeightReminder({
    to: args.to,
    hamaliName: args.recipientLabel,
    vehicleNumber: args.vehicleNumber,
    ticketId: args.ticketId,
  });
}

export function sendWeighbridgeDriverUnloadedSlip(args: {
  to: string;
  driverName?: string | null;
  ticketId: string;
  ticketNo: number;
  vehicleNumber: string;
  location?: string | null;
  firstWeightKg?: number | null;
  secondWeightKg?: number | null;
  netWeightKg?: number | null;
  imageUrl?: string | null;
  language?: WaLanguage;
}) {
  const driverName = args.driverName?.trim() || 'Driver ji';
  const gross = args.firstWeightKg != null ? `${args.firstWeightKg.toLocaleString('en-IN')} kg` : '-';
  const tare = args.secondWeightKg != null ? `${args.secondWeightKg.toLocaleString('en-IN')} kg` : '-';
  const net = args.netWeightKg != null ? `${args.netWeightKg.toLocaleString('en-IN')} kg` : '-';
  const location = args.location?.trim() || MILL_LOCATION;
  const lang = args.language || 'TE'; // Default to Telugu for local drivers

  return sendWhatsAppTemplate({
    templateKey: 'DRIVER_UNLOADED_KATA',
    to: args.to,
    language: lang,
    mediaUrl: args.imageUrl || undefined,
    variables: [
      driverName,
      args.vehicleNumber,
      location,
      gross,
      tare,
      net,
      '0 kg (Nil)',
    ],
    relatedType: 'DRIVER_UNLOADED_KATA',
    relatedId: args.ticketId,
  });
}

/** Our own site, not GitHub: a raw GitHub link dies once the repository is private. */
export const DEFAULT_KATA_SLIP_IMAGE_URL = 'https://www.rvpindustries.co.in/kata-ganesha.jpg';

export function sendWeighbridgePaidSlip(args: {
  to: string;
  driverName: string;
  ticketId: string;
  ticketNo: number;
  vehicleNumber: string;
  netWeightKg: number;
  amount: number;
  slipUrl: string;
  firstWeightKg?: number | null;
  secondWeightKg?: number | null;
  location?: string | null;
  imageUrl?: string | null;
  language?: WaLanguage;
}) {
  const fmtTicketNo = String(args.ticketNo).padStart(2, '0');
  const lang = args.language || 'TE';

  // Ensure image URL is an actual image URL (not a .pdf, which Meta rejects for IMAGE header)
  let photoUrl: string | undefined = undefined;
  if (args.imageUrl && typeof args.imageUrl === 'string' && !args.imageUrl.toLowerCase().endsWith('.pdf') && !args.imageUrl.includes('.pdf?')) {
    if (args.imageUrl.startsWith('http://') || args.imageUrl.startsWith('https://')) {
      photoUrl = args.imageUrl;
    } else {
      const apiBase = (process.env.PUBLIC_API_BASE_URL || 'https://rvp-server.onrender.com/api').replace(/\/$/, '');
      const hostBase = apiBase.replace(/\/api\/?$/, '');
      photoUrl = args.imageUrl.startsWith('/api/') ? `${hostBase}${args.imageUrl}` : `${apiBase}/${args.imageUrl.replace(/^\//, '')}`;
    }
  }

  // Fallback to default Kata image if no camera snapshot exists so Meta IMAGE header is valid
  if (!photoUrl) {
    photoUrl = DEFAULT_KATA_SLIP_IMAGE_URL;
  }

  return sendWeighbridgeDriverUnloadedSlip({
    to: args.to,
    driverName: args.driverName,
    ticketId: args.ticketId,
    ticketNo: args.ticketNo,
    vehicleNumber: args.vehicleNumber,
    location: args.location || MILL_LOCATION,
    firstWeightKg: args.firstWeightKg,
    secondWeightKg: args.secondWeightKg,
    netWeightKg: args.netWeightKg,
    imageUrl: photoUrl,
    language: lang,
  }).then(async (res) => {
    if (res.ok) return res;

    // Fallback: If template was not delivered or rejected by provider, send a session WhatsApp text with slip details
    logger.warn(`[whatsapp] DRIVER_UNLOADED_KATA template send was not delivered for ticket #${args.ticketNo}, sending session text fallback`);
    const feeText = args.amount > 0 ? `Kata Charge: ₹${args.amount.toLocaleString('en-IN')}` : 'Free / KNM Vehicle';
    const text = `⚖️ *RVP Industries — Weighbridge Slip #${fmtTicketNo}*\nVehicle: *${args.vehicleNumber}*\nNet Weight: *${args.netWeightKg.toLocaleString('en-IN')} kg*\n${feeText}\nLocation: *${args.location || MILL_LOCATION}*\n\n📄 Download Official Signed Kata Slip:\n${args.slipUrl}\n\n— *RVP Industries*`;
    return sendSessionTextMessage({
      to: args.to,
      text,
      imageUrl: photoUrl,
      relatedType: 'WEIGHBRIDGE_PAID_SLIP',
      relatedId: args.ticketId,
    });
  });
}

interface LocationSendArgs {
  templateKey: WaTemplateKey;
  to: string | null | undefined;
  /**
   * The two caption lines under the pin. BOTH are mandatory on a location
   * header, whatever the general location-message docs say about them being
   * optional - Meta rejects the send with "(#100) Parameter '<field>' is
   * mandatory for component parameter type 'location'". It reports one missing
   * field at a time, so dropping both looks like only `name` is required until
   * you supply it and the next rejection names `address`.
   *
   * Mind what goes in them. Tapping the card hands the map app these STRINGS to
   * look up rather than the coordinates it was sent, so a street address comes
   * back as a list of candidates instead of the gate.
   */
  location: { lat: number; lng: number; name: string; address: string };
  variables: Array<string | number | null | undefined>;
  /** Language copy to send, when one is approved. Falls back to English. */
  language?: WaLanguage | null;
  relatedType?: string;
  relatedId?: string;
}

/**
 * Send an approved template whose header is a WhatsApp Location component.
 * Fast2SMS's simple `variables_values` GET send has no way to populate a
 * Location header - Meta only accepts it through the raw Cloud-API-shaped POST
 * endpoint, addressed by the template's NAME (not the numeric message_id) -
 * hence the separate function.
 *
 * Used by DISPATCH_DRIVER (driver_industries), the one template with a Location
 * header. Meta rejects the send outright if the header parameter is missing, so
 * callers must have real coordinates before reaching here.
 * Never throws - same SENT/FAILED/SKIPPED contract as sendWhatsAppTemplate.
 */
export async function sendLocationWhatsAppTemplate(
  args: LocationSendArgs,
): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  // Logged in the same shape as the simple send so WhatsAppLog rows read alike.
  const logArgs: SendArgs = {
    templateKey: args.templateKey,
    to: args.to,
    variables: args.variables,
    relatedType: args.relatedType,
    relatedId: args.relatedId,
  };

  const apiKey = process.env.FAST2SMS_API_KEY;
  const phoneNumberId = process.env.FAST2SMS_PHONE_NUMBER_ID;
  const enabled = process.env.WHATSAPP_ENABLED === 'true';
  const { testMode, testNumber, selfMode, ownerNumber } = await resolveWhatsAppMode();
  const redirectedBySelfMode =
    !testMode && selfMode && !OWNER_INTERNAL_TEMPLATES.has(args.templateKey);

  if (!enabled) {
    await log(logArgs, 'SKIPPED', { error: 'WHATSAPP_ENABLED is not true' });
    return { ok: false, skipped: true, error: 'WhatsApp sending is disabled (WHATSAPP_ENABLED)' };
  }
  if (!apiKey) {
    await log(logArgs, 'SKIPPED', { error: 'FAST2SMS_API_KEY not configured' });
    return { ok: false, skipped: true, error: 'Fast2SMS API key is not configured' };
  }
  if (!phoneNumberId) {
    await log(logArgs, 'SKIPPED', { error: 'FAST2SMS_PHONE_NUMBER_ID not configured - required for location-header templates' });
    return { ok: false, skipped: true, error: 'FAST2SMS_PHONE_NUMBER_ID is not configured (required for location templates)' };
  }
  const localisedName = !!args.language && args.language !== 'EN'
    && !!process.env[`FAST2SMS_TMPL_NAME_${args.templateKey}_${args.language}`]?.trim();
  const name = templateName(args.templateKey, args.language);
  if (!name) {
    await log(logArgs, 'SKIPPED', { error: `FAST2SMS_TMPL_NAME_${args.templateKey} is not configured` });
    return { ok: false, skipped: true, error: `Template name for ${args.templateKey} is not configured` };
  }

  const realNumber = normalizeWhatsAppNumber(args.to);
  const targetNumber = resolveSendTarget({
    testMode, testNumber, selfMode, ownerNumber, templateKey: args.templateKey, realNumber,
  });
  if (!targetNumber) {
    const error = testMode
      ? 'WHATSAPP_TEST_NUMBER is missing/invalid (test mode is on)'
      : redirectedBySelfMode
      ? 'Owner WhatsApp number is missing/invalid (self mode is on)'
      : `Recipient phone "${args.to ?? ''}" is missing or not a valid Indian mobile`;
    await log(logArgs, 'FAILED', { phone: realNumber, error });
    return { ok: false, error };
  }

  const body = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: targetNumber,
    type: 'template',
    template: {
      name,
      // Meta matches the template by name AND language code, so a Hindi copy
      // sent with 'en' is "template not found" rather than an English message.
      // Only claim a non-English code when a name for that language was
      // actually resolved above - otherwise the fallback is the English copy.
      language: { code: localisedName ? args.language!.toLowerCase() : 'en' },
      components: [
        {
          type: 'header',
          parameters: [
            {
              type: 'location',
              location: {
                latitude: args.location.lat,
                longitude: args.location.lng,
                name: cleanVar(args.location.name),
                address: cleanVar(args.location.address),
              },
            },
          ],
        },
        {
          type: 'body',
          parameters: args.variables.map((v) => ({ type: 'text', text: cleanVar(v) })),
        },
      ],
    },
  };

  try {
    const res = await fetch(`${FAST2SMS_URL}/v24.0/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(WHATSAPP_TIMEOUT_MS),
    });
    const text = await res.text();
    let providerId: string | undefined;
    try {
      const parsed = JSON.parse(text);
      providerId = parsed.messages?.[0]?.id ?? parsed.request_id ?? undefined;
      if (!res.ok || parsed.error || parsed.status === false) {
        // Meta passthrough errors nest under `error.message`; Fast2SMS's own
        // rejections (e.g. "Template not found.") are a flat {status, message}.
        const error = parsed.error?.message ?? parsed.message ?? `Fast2SMS error ${res.status}`;
        await log(logArgs, 'FAILED', { phone: targetNumber, error: text.slice(0, 500) });
        return { ok: false, error };
      }
    } catch {
      if (!res.ok) {
        await log(logArgs, 'FAILED', { phone: targetNumber, error: `HTTP ${res.status}: ${text.slice(0, 500)}` });
        return { ok: false, error: `Fast2SMS error ${res.status}` };
      }
      /* plain-text success body */
    }
    await log(logArgs, 'SENT', { phone: targetNumber, providerId });
    logger.info(`[whatsapp] ${args.templateKey} (location) sent to ${targetNumber}${testMode ? ' (test mode)' : redirectedBySelfMode ? ' (self mode -> owner)' : ''}`);
    return { ok: true };
  } catch (err) {
    const msg = whatsappErrorMessage(err);
    await log(logArgs, 'FAILED', { phone: targetNumber, error: msg });
    logger.error(`[whatsapp] ${args.templateKey} (location) send failed: ${msg}`);
    return { ok: false, error: msg };
  }
}

// ---------------------------------------------------------------------------
// Trigger helpers - one per business event. All fire-and-forget safe.
// ---------------------------------------------------------------------------

/**
 * Send an internal-alert template to every configured alert recipient (1..3
 * members from Settings, else the owner/test fallback). Returns a single
 * aggregate result: ok if at least one recipient was reached. Never throws.
 */
async function fanOutToAlertRecipients(
  send: (to: string) => Promise<{ ok: boolean; skipped?: boolean; error?: string }>
): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  const recipients = await resolveAlertRecipients();
  if (recipients.length === 0) return { ok: false, skipped: true, error: 'No alert recipients configured' };
  const results = await Promise.all(recipients.map((to) => send(to)));
  const anyOk = results.some((r) => r.ok);
  return anyOk ? { ok: true } : { ok: false, error: results.find((r) => r.error)?.error };
}

/** A prepared message minus its recipient - the party and the office get the identical body. */
type MessageBody = Omit<SendArgs, 'to'>;

/**
 * Send a party message and give the office its own copy of it.
 *
 * The internal members configured in Settings ("Dispatch & alert recipients")
 * receive the very same approved template with the very same media and
 * variables the party got - deliberately a carbon copy rather than a re-worded
 * alert, so the office sees exactly what landed on the party's phone.
 *
 * The one thing the internal copy does NOT mirror is the language: it always
 * goes out in English. The office reads English; a Tamil supplier's confirmation
 * relayed in Tamil is a copy nobody in the office can check. The figures, media
 * and variable values are identical either way.
 *
 * The returned result is the *party* leg only: the internal copies are a record,
 * never a reason to report the business message as failed. Never throws.
 */
async function sendToPartyAndInternal(
  message: MessageBody,
  partyPhones: Array<string | null | undefined>
): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  const to = partyPhones.filter(Boolean) as string[];
  // No real phone to message (e.g. a broker/expense/Hamali payment with nothing
  // on file) - skip the party leg cleanly instead of logging a FAILED row for a
  // send that was never attempted. The internal copy still always fires below.
  const result = to.length > 0
    ? await sendWhatsAppTemplate({ ...message, to })
    : { ok: false, skipped: true, error: 'No party phone on file' };
  const internal = await resolveInternalCopyRecipients(to);
  await Promise.all(internal.map((number) => sendWhatsAppTemplate({ ...message, to: number, language: 'EN' })));
  return result;
}

/**
 * A messageable counterparty. `waLanguage` is optional so a caller that doesn't
 * select it (or a broker/payee that has none) simply gets English - never a
 * missing-field crash on a fire-and-forget notify.
 */
type WaRecipient = {
  name: string;
  phone: string | null;
  phone2?: string | null;
  waLanguage?: WaLanguage | null;
};

export const whatsappService = {
  send: sendWhatsAppTemplate,
  notifyInboundMessageToMembers: (...args: Parameters<typeof notifyInboundMessageToMembers>) =>
    notifyInboundMessageToMembers(...args),

  /**
   * PO created → party. One order may split into several per-lorry POs
   * (poGroupId); send a single message covering the group.
   *
   * `tonnageKg` is set only when the order was booked against a weight the party
   * themselves quoted, and the operator ticked "Send tonnage in message". The
   * approved template's third slot sits after the static label "Lorries:", so the
   * weight goes in brackets *after* the count - "2 (50,000 KGS)" - which keeps the
   * label truthful. Never replace the count with the weight: the party would read
   * "Lorries: 50,000 KGS".
   */
  async notifyPoCreated(
    pos: Array<{ id: string; poNumber: string | null }>,
    party: WaRecipient,
    pricePerKg: number,
    tonnageKg?: number | null
  ) {
    if (pos.length === 0) return;
    const first = pos[0].poNumber ?? '';
    const last = pos[pos.length - 1].poNumber ?? '';
    const poLabel = pos.length === 1 ? first : `${first} to ${last}`;
    const lorryLabel =
      tonnageKg && tonnageKg > 0 ? `${pos.length} (${fmtInr(tonnageKg)} KGS)` : String(pos.length);
    await sendToPartyAndInternal(
      {
        templateKey: 'PO_CREATED',
        language: party.waLanguage,
        variables: [party.name, poLabel, lorryLabel, pricePerKg],
        relatedType: 'PO',
        relatedId: pos[0].id,
      },
      [party.phone, party.phone2]
    );
  },

  /**
   * Sale order booked → buyer gets the order confirmation (saleorder_directmsg).
   *
   * Slot notes, because three of the seven are not columns on SaleOrder:
   *  - Order No: our own order number, RVP-<NICK>/<NN>/<FY> (e.g. RVP-SOH/05/2627),
   *    allocated when the order is booked - see lib/saleOrderNumber.ts. Orders
   *    booked before that existed have none, and fall back to the buyer's own po
   *    number, then to a dash. Never synthesise one from the row id: a number
   *    the buyer quotes back has to be findable in the ERP.
   *  - Dispatch Date: reminderDate is the date the goods are due out. Advance
   *    orders often have none, so say "To be advised" rather than send a dash
   *    against a date label.
   *  - Reference: the broker who brought the order, or "Direct" for our own.
   *    Per the house rule, a broker literally named "RVP" IS our own order.
   *
   * Quantity and Rate carry bare numbers - see the template-key comment.
   */
  async notifySaleOrderConfirmed(
    order: {
      id: string;
      saleDate: Date;
      tonnageKg: number;
      ratePerKg: number | string | { toString(): string };
      orderNumber?: string | null;
      poNumber?: string | null;
      reminderDate?: Date | null;
    },
    buyer: WaRecipient,
    broker?: { name: string | null } | null
  ) {
    const orderNo = order.orderNumber?.trim() || order.poNumber?.trim() || '-';
    const qtyMt = (order.tonnageKg / 1000).toLocaleString('en-IN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    const rate = Number(order.ratePerKg).toLocaleString('en-IN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    const dispatchDate = order.reminderDate ? fmtDate(order.reminderDate) : 'To be advised';
    const brokerName = broker?.name?.trim();
    const reference = brokerName && brokerName.toUpperCase() !== 'RVP' ? brokerName : 'Direct';
    return sendToPartyAndInternal(
      {
        templateKey: 'SALE_ORDER_CONFIRMED',
        language: buyer.waLanguage,
        variables: [
          buyer.name,
          fmtDate(order.saleDate),
          orderNo,
          qtyMt,
          rate,
          dispatchDate,
          reference,
        ],
        relatedType: 'SALE_ORDER',
        relatedId: order.id,
      },
      [buyer.phone, buyer.phone2]
    );
  },

  /**
   * The loading calendar's day indent -> transporter (transport_sent).
   *
   * The three variables are built in dispatchSlot.service.buildIndentVariables
   * and passed straight through, so what leaves the server is what the office
   * previewed. A failure here is not fatal: the Loading Calendar falls back to
   * opening wa.me with the same message pre-filled, which is how this went out
   * before the template was approved.
   */
  async notifyVehicleIndent(
    transport: WaRecipient,
    variables: { transportName: string; dateLabel: string; vehiclesLine: string },
    relatedId?: string
  ) {
    return sendToPartyAndInternal(
      {
        templateKey: 'VEHICLE_INDENT',
        language: transport.waLanguage,
        variables: [variables.transportName, variables.dateLabel, variables.vehiclesLine],
        relatedType: 'DISPATCH_INDENT',
        relatedId,
      },
      [transport.phone, transport.phone2]
    );
  },

  /**
   * Lorry stocked in → party. The template's third slot is the party's OWN
   * invoice number (as typed at stock-in), not our PO number - fall back to the
   * PO number only when the arrival was recorded without one.
   */
  async notifyStockIn(
    stockIn: { id: string; lorryNumber: string; arrivalDate: Date; invoiceNumber?: string | null },
    po: { poNumber: string | null },
    party: WaRecipient
  ) {
    const invoiceLabel = stockIn.invoiceNumber?.trim() || po.poNumber || '-';
    await sendToPartyAndInternal(
      {
        templateKey: 'STOCKIN_CONFIRMED',
        language: party.waLanguage,
        variables: [party.name, stockIn.lorryNumber, invoiceLabel, fmtDate(stockIn.arrivalDate)],
        relatedType: 'STOCKIN',
        relatedId: stockIn.id,
      },
      [party.phone, party.phone2]
    );
  },

  /**
   * Payment recorded → party. Uses the image-header template with the screenshot
   * when one was uploaded; otherwise falls back to a text-only template so the
   * message still goes out (the image-header template can't send without media).
   *
   * If a no-screenshot payment still reaches the party saying a screenshot is
   * attached, the branch below is not the cause - check the two ids. When both
   * FAST2SMS_TMPL_* vars carry the same message_id, every payment sends on the
   * image template's approved copy; that misconfiguration is warned about here.
   * If the ids differ, the wrong wording is baked into rvp_payment_sent_text's
   * own approved body and has to be corrected in the Fast2SMS panel.
   */
  async notifyPaymentSent(
    payment: { id: string; amount: number; date: Date; reference: string | null; screenshotUrl: string | null },
    party: WaRecipient,
    options?: { isLorryPayment?: boolean; isKnm?: boolean }
  ) {
    const hasImage = !!payment.screenshotUrl;
    const lang = party.waLanguage ?? 'EN';
    if (!hasImage && templateId('PAYMENT_SENT_TEXT', lang) && templateId('PAYMENT_SENT_TEXT', lang) === templateId('PAYMENT_SENT', lang)) {
      logger.error(
        `[whatsapp] the PAYMENT_SENT_TEXT and PAYMENT_SENT ${lang} templates hold the same message_id ` +
          `(${templateId('PAYMENT_SENT', lang)}) - this payment has no screenshot but will send on the image template's copy`
      );
    }

    const message: MessageBody = {
      templateKey: hasImage ? 'PAYMENT_SENT' : 'PAYMENT_SENT_TEXT',
      language: party.waLanguage,
      variables: [party.name, fmtInr(payment.amount), fmtDate(payment.date), payment.reference ?? '-'],
      mediaUrl: payment.screenshotUrl ?? undefined,
      relatedType: 'PAYMENT',
      relatedId: payment.id,
    };

    const isLorry =
      options?.isLorryPayment ??
      Boolean(
        /lorry/i.test(party.name) ||
        /freight payment/i.test(party.name) ||
        /knm transport/i.test(party.name)
      );

    if (isLorry) {
      // For lorry payments: message goes to counterparty (driver, or Reddy 9440416639 for KNM Transport).
      // Shabari gets an internal copy ONLY. No other internal alert recipients get spammed.
      const targetPhones = [party.phone, party.phone2].filter(Boolean) as string[];
      const result = targetPhones.length > 0
        ? await sendWhatsAppTemplate({ ...message, to: targetPhones })
        : { ok: false, skipped: true, error: 'No recipient phone on file' };

      const shabari = await resolveShabariRecipient();
      const sentTo = targetPhones.map(normalizeWhatsAppNumber).filter(Boolean);
      if (shabari && !sentTo.includes(shabari)) {
        await sendWhatsAppTemplate({ ...message, to: shabari, language: 'EN' });
      }
      return result;
    }

    await sendToPartyAndInternal(
      message,
      [party.phone, party.phone2]
    );
  },

  /**
   * Lorry Freight payment recorded → transporter / driver + Shabari copy only.
   * Sends the dedicated 11-variable multilingual Lorry Payment summary template.
   * Per business requirement, WhatsApp receipts must ONLY go to the driver and Shabari, no one else.
   * For KNM Transport, receipts go to Reddy (9440416639), not drivers.
   */
  async notifyLorryPaymentSent(
    payment: { id: string; amount: number; date: Date; reference: string | null; screenshotUrl: string | null },
    lorryDetails: LorryPaymentDetails,
    recipient: WaRecipient
  ) {
    const isKnm = lorryDetails.isKnm || /knm/i.test(recipient.name) || /knm/i.test(lorryDetails.destination || '');
    const hasImage = !!payment.screenshotUrl;
    const message = {
      templateKey: (hasImage ? 'LORRY_PAYMENT' : 'LORRY_PAYMENT_TEXT') as WaTemplateKey,
      language: recipient.waLanguage,
      variables: formatLorryPaymentVariables(lorryDetails),
      mediaUrl: payment.screenshotUrl ?? undefined,
      relatedType: 'PAYMENT' as const,
      relatedId: payment.id,
    };
    const targetPhones = isKnm
      ? [resolveKnmTransportRecipient()]
      : ([recipient.phone, recipient.phone2].filter(Boolean) as string[]);

    const result = targetPhones.length > 0
      ? await sendWhatsAppTemplate({ ...message, to: targetPhones })
      : { ok: false, skipped: true, error: 'No driver/recipient phone on file' };

    // Copy Shabari ONLY - no one else needed
    const shabari = await resolveShabariRecipient();
    const sentTo = targetPhones.map(normalizeWhatsAppNumber).filter(Boolean);
    if (shabari && !sentTo.includes(shabari)) {
      await sendWhatsAppTemplate({ ...message, to: shabari, language: 'EN' });
    }
    return result;
  },

  /**
   * Direct send of Lorry Payment summary (receipt) via WhatsApp API to driver's phone
   * (or Reddy 9440416639 for KNM Transport), with copy delivered ONLY to Shabari.
   */
  async sendLorryPaymentSummary(
    details: LorryPaymentDetails,
    targetPhone: string,
    language: WaLanguage = 'EN',
    screenshotUrl?: string | null
  ) {
    const isKnm = details.isKnm;
    const effectiveTarget = (isKnm && (!targetPhone || targetPhone.includes('9440416639')))
      ? resolveKnmTransportRecipient()
      : targetPhone;

    const hasImage = !!screenshotUrl;
    const message = {
      templateKey: (hasImage ? 'LORRY_PAYMENT' : 'LORRY_PAYMENT_TEXT') as WaTemplateKey,
      language,
      variables: formatLorryPaymentVariables(details),
      mediaUrl: screenshotUrl ?? undefined,
      relatedType: 'PAYMENT' as const,
    };
    const result = await sendWhatsAppTemplate({
      ...message,
      to: effectiveTarget,
    });

    // Copy Shabari ONLY - no one else needed
    const shabari = await resolveShabariRecipient();
    const cleanTarget = normalizeWhatsAppNumber(effectiveTarget);
    if (shabari && shabari !== cleanTarget) {
      await sendWhatsAppTemplate({ ...message, to: shabari, language: 'EN' });
    }
    return result;
  },

  /**
   * Receipt recorded (money received) → payer, when we have one on file, plus
   * the internal copy. Unlike Payment, Receipt has no screenshot field, so
   * there's only ever the text template.
   */
  async notifyReceiptReceived(receipt: { id: string; amount: number; date: Date; reference: string | null }, payer: WaRecipient) {
    await sendToPartyAndInternal(
      {
        templateKey: 'RECEIPT_RECEIVED',
        language: payer.waLanguage,
        variables: [payer.name, fmtInr(receipt.amount), fmtDate(receipt.date), receipt.reference ?? '-'],
        relatedType: 'RECEIPT',
        relatedId: receipt.id,
      },
      [payer.phone, payer.phone2]
    );
  },

  /**
   * Lorry unloaded & weight-verified → supplier gets the "unloaded" confirmation
   * with their account statement attached as a PDF (document header).
   */
  async notifyVerificationStatement(
    party: WaRecipient & { id?: string },
    details: { lorryNumber: string; netWeightKg: number; amount: number },
    statementPdfUrl: string | undefined,
    statementFilename: string | undefined,
    relatedId: string
  ) {
    await sendToPartyAndInternal(
      {
        templateKey: 'VERIFICATION_STATEMENT',
        language: party.waLanguage,
        variables: [party.name, details.lorryNumber, fmtWeight(details.netWeightKg), fmtInr(details.amount)],
        mediaUrl: statementPdfUrl,
        documentFilename: statementFilename,
        relatedType: 'VERIFICATION',
        relatedId,
      },
      [party.phone, party.phone2]
    );
  },

  /**
   * Dispatch → driver, in the seven slots of the approved driver_industries
   * template: driver, lorry, buyer, destination, load, buyer's phone, maps link.
   * Returns null when no driver phone was captured.
   *
   * driver_industries carries a LOCATION HEADER - the pin card above the text -
   * so it goes over the Meta-format POST send addressed by template NAME, not
   * the numeric message_id GET send every other template uses. Meta requires the
   * header's latitude/longitude on every send: there is no way to send this
   * template without a pin, and no id-based fallback, because the plain-text
   * driver template it replaced was deleted.
   *
   * Hence the hard requirement below. Coordinates come from the buyer's saved
   * location (see resolveLatLngFromMapsLink) - a maps link that spells them out,
   * a short link whose redirect does, or plain "lat,lng" typed into the field.
   * A buyer whose link resolves to nothing is SKIPPED with that spelled out,
   * rather than sent a message with a pin invented from their city: a driver
   * following a wrong pin is worse off than one who got no message at all.
   *
   * Destination is still spelled out in {{4}} rather than left to the pin, and
   * a link still goes in {{7}} - shortened to `?q=lat,lng` from whatever was
   * pasted into the party form: the pin card is easy to scroll past, and a
   * driver who has the text can read the town name out to someone.
   *
   * The name is the one slot that can't fall back to "-": it opens the greeting,
   * and "Namaste - " reads as a broken message rather than a missing field.
   */
  async notifyDispatchDriver(
    dispatch: {
      id: string;
      vehicleNumber: string | null;
      driverName: string | null;
      driverPhone: string | null;
      weightKg: number | null;
    },
    buyer: { name: string; phone: string | null; phone2?: string | null; locationLink: string | null; address?: string | null; city?: string | null },
    order: { destination: string | null; product: string },
  ) {
    if (!dispatch.driverPhone) return null; // no driver captured - nothing to send
    const destination = order.destination?.trim() || buyer.city?.trim() || '-';
    const load =
      dispatch.weightKg != null ? `${order.product} - ${fmtWeight(dispatch.weightKg)}` : order.product;
    const coords = await resolveLatLngFromMapsLink(buyer.locationLink);
    // Point of contact for driver is Phone 2, falling back to Phone 1 if Phone 2 is not set.
    const buyerContact = buyer.phone2?.trim() || buyer.phone?.trim() || '-';
    const variables = [
      dispatch.driverName?.trim() || 'Driver ji',
      dispatch.vehicleNumber ?? '-',
      buyer.name,
      destination,
      load,
      buyerContact,
      // Once the coordinates are known, {{7}} is rebuilt as a short `?q=lat,lng`
      // link rather than echoing what is stored: a copied Google Maps place URL
      // runs 300-odd characters and wrapped over eight lines in the driver's
      // message, pushing the lorry and load details out of his first screen.
      (coords ? coordUrl(coords) : mapsUrlFor(buyer.locationLink)) ?? '-',
    ];

    if (!coords) {
      const error = buyer.locationLink?.trim()
        ? `Could not read coordinates from ${buyer.name}'s saved maps link - the driver template needs a pin. ` +
          `Open the pin in Google Maps, copy the "lat, lng" numbers and paste those into the party's location field.`
        : `${buyer.name} has no maps location on file - the driver template needs a pin to send.`;
      await log(
        {
          templateKey: 'DISPATCH_DRIVER',
          to: dispatch.driverPhone,
          variables,
          relatedType: 'DISPATCH',
          relatedId: dispatch.id,
        },
        'SKIPPED',
        { phone: normalizeWhatsAppNumber(dispatch.driverPhone), error },
      );
      logger.warn(`[whatsapp] DISPATCH_DRIVER skipped for dispatch ${dispatch.id}: ${error}`);
      return { ok: false, skipped: true, error };
    }

    return sendLocationWhatsAppTemplate({
      templateKey: 'DISPATCH_DRIVER',
      to: dispatch.driverPhone,
      // Both caption lines are mandatory, so the choice is only what goes in
      // them. The street address is the one that has to go: tapping the pin
      // hands the caption to the map app to look up, and "Unit - 6, Plot
      // No.294/10, G.I.D.C, Pandesar…" is exactly the kind of string that comes
      // back as a list of candidates rather than the buyer's gate. The
      // coordinates take its place - a lookup of "21.132513, 72.832685"
      // resolves to that one point - while the buyer's name keeps the card
      // readable.
      location: { lat: coords.lat, lng: coords.lng, name: buyer.name, address: coordLabel(coords) },
      variables,
      relatedType: 'DISPATCH',
      relatedId: dispatch.id,
    });
  },

  /**
   * Booking → the driver of an INBOUND (purchase) lorry.
   *
   * The mirror of notifyDispatchDriver, pointed the other way. An outbound
   * driver is sent the buyer's pin; an inbound driver is sent ours, as soon as
   * the transporter's booking message is filed - so he has the gate location and
   * the two numbers he will actually need (the yard contact, and the hamali team
   * who will unload him) before he leaves the loading point rather than when he
   * is circling Punganur asking for directions.
   *
   * Seven slots: lorry, load, loading place, unloading point, factory contact,
   * hamali contact, maps link. There is no driver-name slot on purpose - the
   * transporter sends a phone, not a name, so a greeting built on one would be
   * "Namaste - " on most messages.
   *
   * Same LOCATION-header mechanics as DISPATCH_DRIVER: name-addressed POST,
   * FAST2SMS_PHONE_NUMBER_ID required, a pin mandatory on every send. The pin
   * here never fails to resolve - it is the FACTORY constant, not a party's
   * pasted link - so there is no skip path for a missing location.
   *
   * CALLERS MUST GATE THIS ON A MATCHED REQUIREMENT CODE. The message carries
   * the factory pin and the hamali team's mobile; the inbound parser that feeds
   * it is the one with a history of reading digits out of media URLs and filing
   * bookings that never happened. A code that matched a live purchase order is
   * what makes the recipient a driver we asked for rather than a stranger.
   *
   * Never throws, like every notify helper here.
   */
  async notifyInboundDriverBrief(args: {
    bookingId: string;
    driverPhone: string | null;
    lorryNumber: string | null;
    /** Product and tonnage as the booking has them. */
    load: string;
    /** Where he loads, in the transporter's own words ("Sahada-MH"). */
    fromPlace: string | null;
    language?: WaLanguage | null;
  }) {
    if (!args.driverPhone) return { ok: false, skipped: true, error: 'No driver phone on the booking' };

    const [company, hamali] = await Promise.all([
      prisma.companyProfile.findFirst({
        select: { name: true, driverContactName: true, driverContactPhone: true, contact: true, dispatchFromPlace: true },
      }),
      prisma.party.findFirst({ where: { type: 'HAMALI_TEAM' }, select: { name: true, phone: true, phone2: true } }),
    ]);

    // The yard number, not the invoice footer's. `contact` is the accounts line
    // and is only reached for when nothing better is configured - a driver with
    // a wrong number still rings someone at RVP, which beats "-".
    const factoryContact = company?.driverContactPhone?.trim()
      ? `${company.driverContactName?.trim() || company.name || 'RVP'} ${company.driverContactPhone.trim()}`
      : company?.contact?.trim() || '-';
    const hamaliPhone = hamali?.phone?.trim() || hamali?.phone2?.trim() || null;
    const hamaliContact = hamaliPhone ? `${hamali?.name || 'Hamali Team'} ${hamaliPhone}` : '-';

    return sendLocationWhatsAppTemplate({
      templateKey: 'INBOUND_DRIVER_BRIEF',
      to: args.driverPhone,
      // Coordinates in the caption rather than the street address, for the same
      // reason as the buyer card: tapping it hands the map app these strings to
      // look up, and a mill on a village road comes back as a list of guesses.
      location: {
        lat: FACTORY.latitude,
        lng: FACTORY.longitude,
        name: company?.name || FACTORY.name,
        address: coordLabel({ lat: FACTORY.latitude, lng: FACTORY.longitude }),
      },
      variables: [
        args.lorryNumber ?? '-',
        args.load,
        args.fromPlace?.trim() || '-',
        `${company?.name || FACTORY.name}, ${company?.dispatchFromPlace?.trim() || 'Punganur'}`,
        factoryContact,
        hamaliContact,
        coordUrl({ lat: FACTORY.latitude, lng: FACTORY.longitude }),
      ],
      // Inbound lanes are mostly MH/GJ, so Hindi is the sensible default rather
      // than English. Falls back to the English copy until the Hindi one is
      // approved - see templateName.
      language: args.language ?? 'HI',
      relatedType: 'INBOUND_BOOKING',
      relatedId: args.bookingId,
    });
  },

  /**
   * Invoice + EWB + driver details → the buyer (party). Fired from the explicit
   * "Send via WhatsApp" action once the invoice/EWB exist. When the order came
   * through a broker, `brokerName` is set and a broker-reference template is used
   * so the buyer sees whose broking it was; self-taken orders omit that line.
   */
  async sendDispatchToParty(args: {
    dispatchId: string;
    buyerName: string;
    orderRef: string;
    vehicleNumber: string | null;
    quantityKg: number | null;
    driverName: string | null;
    driverPhone: string | null;
    brokerName?: string | null; // set → include the "Through Broker" line
    documentUrl?: string; // combined Tax Invoice + EWB PDF
    documentFilename?: string;
    toPhone: string | string[] | null;
  }) {
    const base = [
      args.buyerName,
      args.orderRef,
      args.vehicleNumber ?? '-',
      args.quantityKg != null ? fmtWeight(args.quantityKg) : '-',
      args.driverName ?? '-',
      args.driverPhone ?? '-',
    ];
    const hasBroker = !!args.brokerName;
    return sendWhatsAppTemplate({
      templateKey: hasBroker ? 'DISPATCH_PARTY_BROKER' : 'DISPATCH_PARTY',
      to: args.toPhone,
      variables: hasBroker ? [...base, args.brokerName] : base,
      mediaUrl: args.documentUrl,
      documentFilename: args.documentFilename,
      relatedType: 'DISPATCH',
      relatedId: args.dispatchId,
    });
  },

  /**
   * Invoice + EWB + driver details → the broker, greeting them and naming the
   * buyer so they know whose order it is. Only sent when the order has a real
   * broker. Called from the explicit "Send via WhatsApp" action.
   */
  async sendDispatchBundle(args: {
    dispatchId: string;
    recipientName: string; // broker name
    buyerName: string;
    orderRef: string;
    vehicleNumber: string | null;
    quantityKg: number | null;
    driverName: string | null;
    driverPhone: string | null;
    documentUrl?: string; // combined Tax Invoice + EWB PDF
    documentFilename?: string;
    toPhone: string | null;
  }) {
    return sendWhatsAppTemplate({
      templateKey: 'DISPATCH_BROKER',
      to: args.toPhone,
      variables: [
        args.recipientName,
        args.buyerName,
        args.orderRef,
        args.vehicleNumber ?? '-',
        args.quantityKg != null ? fmtWeight(args.quantityKg) : '-',
        args.driverName ?? '-',
        args.driverPhone ?? '-',
      ],
      mediaUrl: args.documentUrl,
      documentFilename: args.documentFilename,
      relatedType: 'DISPATCH',
      relatedId: args.dispatchId,
    });
  },

  /**
   * Pending-loads reminder → party (manual button on the Party Ledger). The
   * office gets its own copy: someone pressing "Remind" from the ledger is
   * chasing a supplier on the firm's behalf, and the owners want the same
   * message on their phone rather than having to open the log to see it went.
   */
  async sendReminder(party: WaRecipient & { id: string }, pendingLorries: number, poLabel: string) {
    return sendToPartyAndInternal(
      {
        templateKey: 'REMINDER',
        language: party.waLanguage,
        variables: [party.name, pendingLorries, poLabel],
        relatedType: 'REMINDER',
        relatedId: party.id,
      },
      [party.phone, party.phone2]
    );
  },

  /**
   * Payment reminder → whoever is being chased. `recipientName` fills the
   * template's greeting, so a broker copy can read "Ravi (for ABC Traders)" and
   * still carry only the invoices that broker stands behind.
   *
   * relatedId is always the BUYER's party id, whoever the copy went to: the daily
   * job throttles off `lastSentAt('PAYMENT_REMINDER', buyerId)`, so a reminder
   * sent by hand from the ledger correctly stops the cron re-nagging for 48h.
   */
  async sendPaymentReminder(args: {
    recipientName: string;
    phones: Array<string | null | undefined>;
    outstanding: number;
    /** Comma-separated, one variable - Meta forbids newlines inside a parameter. */
    invoiceListText: string;
    buyerId: string;
    /** The RECIPIENT's language - the broker's own when this is the broker copy, not the buyer's. */
    language?: WaLanguage | null;
    /**
     * Copy the office on this reminder. Opt-in, and set only by the Party Ledger
     * button: the nightly dues job would otherwise bill an internal conversation
     * per overdue buyer per member, every night, on top of the single
     * OWNER_DUES_DIGEST that already tells the owners the same thing.
     */
    internalCopy?: boolean;
  }) {
    const message: MessageBody = {
      templateKey: 'PAYMENT_REMINDER',
      language: args.language,
      variables: [args.recipientName, fmtInr(args.outstanding), args.invoiceListText],
      relatedType: 'PAYMENT_REMINDER',
      relatedId: args.buyerId,
    };
    return args.internalCopy
      ? sendToPartyAndInternal(message, args.phones)
      : sendWhatsAppTemplate({ ...message, to: args.phones.filter(Boolean) as string[] });
  },

  /**
   * Private-loan statement → borrower. Manual "Send Statement" button on the
   * Private Loans page. Always copies the office, same as a payment reminder,
   * so there's a record of exactly what figure the borrower was told.
   */
  async sendPrivateLoanStatement(args: {
    borrowerName: string;
    phones: Array<string | null | undefined>;
    outstanding: number;
    /** Pre-formatted, e.g. "12% p.a." or "1% p.m." - already in the loan's language, see formatRateLabel in privateLoan.controller.ts. */
    rateLabel: string;
    accruedInterest: number;
    loanId: string;
    language?: WaLanguage | null;
  }) {
    const totalPayable = Math.round((args.outstanding + args.accruedInterest) * 100) / 100;
    return sendToPartyAndInternal(
      {
        templateKey: 'PRIVATE_LOAN_STATEMENT',
        language: args.language,
        variables: [
          args.borrowerName,
          fmtInr(args.outstanding),
          args.rateLabel,
          fmtDate(new Date()),
          fmtInr(args.accruedInterest),
          fmtInr(totalPayable),
        ],
        relatedType: 'PRIVATE_LOAN',
        relatedId: args.loanId,
      },
      args.phones
    );
  },

  /**
   * Booking confirmation to the supplier when an unfixed-price contract is
   * created (and from the "Send confirmation" button). Rate and quantity are
   * bare numbers - the body carries "Rs … per kg" and "MT". The basis and the
   * advance limit are short phrases; Meta drops a variable with a newline.
   */
  async sendUnfixedContractBooked(args: {
    /** The contract PDF - the template's DOCUMENT header, so it is mandatory. */
    document: { url: string; filename: string };
    partyName: string;
    phones: Array<string | null | undefined>;
    contractNo: string;
    dealDate: Date;
    agreedQtyKg: number;
    baseRate: number;
    priceType: 'BASE' | 'DELIVERY';
    advancePct: number;
    advanceAmount: number | null;
    fixDeadline: Date;
    contractId: string;
    language?: WaLanguage | null;
  }) {
    const basis = args.priceType === 'BASE' ? 'ex your premises, freight ours' : 'delivered at our mill';
    const advance =
      args.advanceAmount != null && args.advanceAmount > 0
        ? `Rs ${fmtInr(args.advanceAmount)} in all`
        : `${args.advancePct}% of the value at the base rate`;
    return sendToPartyAndInternal(
      {
        templateKey: 'UNFIXED_CONTRACT_BOOKED',
        mediaUrl: args.document.url,
        documentFilename: args.document.filename,
        language: args.language,
        variables: [
          args.partyName,
          args.contractNo,
          fmtDate(args.dealDate),
          (args.agreedQtyKg / 1000).toFixed(3),
          String(args.baseRate),
          basis,
          advance,
          fmtDate(args.fixDeadline),
        ],
        relatedType: 'UNFIXED_CONTRACT',
        relatedId: args.contractId,
      },
      args.phones
    );
  },

  /** Booking confirmation to the buyer when a fixed-price sale contract is created. */
  async sendSaleContractBooked(args: {
    /** The contract PDF - the template's DOCUMENT header, so it is mandatory. */
    document: { url: string; filename: string };
    buyerName: string;
    phones: Array<string | null | undefined>;
    contractNo: string;
    dealDate: Date;
    product: string;
    totalQtyKg: number;
    monthlyQtyKg: number;
    startMonthLabel: string;
    ratePerKg: number;
    priceType: 'BASE' | 'DELIVERY';
    gstExempt: boolean;
    dueDays: number | null;
    contractId: string;
    language?: WaLanguage | null;
  }) {
    const basis = `${args.priceType === 'BASE' ? 'ex-factory, your lorry' : 'delivered, freight included'}, ${
      args.gstExempt ? 'no GST' : 'GST extra'
    }`;
    const payment = args.dueDays && args.dueDays > 0 ? `within ${args.dueDays} days of each invoice` : 'on receipt of each invoice';
    return sendToPartyAndInternal(
      {
        templateKey: 'SALE_CONTRACT_BOOKED',
        mediaUrl: args.document.url,
        documentFilename: args.document.filename,
        language: args.language,
        variables: [
          args.buyerName,
          args.contractNo,
          fmtDate(args.dealDate),
          args.product,
          (args.totalQtyKg / 1000).toFixed(3),
          (args.monthlyQtyKg / 1000).toFixed(3),
          args.startMonthLabel,
          args.ratePerKg.toFixed(2),
          basis,
          payment,
        ],
        relatedType: 'SALE_CONTRACT',
        relatedId: args.contractId,
      },
      args.phones
    );
  },

  /** Loading code sheet (PDF) → transporter; both agency numbers get it. */
  async sendTransportCodeSheet(args: {
    transporterName: string;
    phones: Array<string | null | undefined>;
    rangeLabel: string;
    lorries: number;
    totalKg: number;
    transportId: string;
    document: { url: string; filename: string };
  }) {
    const t = args.totalKg / 1000;
    return sendToPartyAndInternal(
      {
        templateKey: 'TRANSPORT_CODE_SHEET',
        variables: [
          args.transporterName,
          args.rangeLabel,
          String(args.lorries),
          Number.isInteger(t) ? String(t) : t.toFixed(2),
        ],
        mediaUrl: args.document.url,
        documentFilename: args.document.filename,
        relatedType: 'TRANSPORT',
        relatedId: args.transportId,
      },
      args.phones
    );
  },

  /** E-invoiced credit / debit note (PDF) → party. */
  async sendGstNote(args: {
    partyName: string;
    phones: Array<string | null | undefined>;
    kind: 'CREDIT' | 'DEBIT';
    noteNumber: string;
    noteDate: Date;
    againstInvoice: string | null;
    reason: string;
    taxableValue: number;
    gstAmount: number;
    totalAmount: number;
    noteId: string;
    language?: WaLanguage | null;
    document: { url: string; filename: string };
  }) {
    const amt = (n: number) => n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return sendToPartyAndInternal(
      {
        templateKey: 'GST_NOTE',
        language: args.language,
        variables: [
          args.partyName,
          args.kind === 'CREDIT' ? 'Credit Note' : 'Debit Note',
          args.noteNumber,
          fmtDate(args.noteDate),
          args.againstInvoice?.trim() || 'General adjustment',
          args.reason.replace(/\s+/g, ' ').trim() || '-',
          amt(args.taxableValue),
          amt(args.gstAmount),
          amt(args.totalAmount),
        ],
        mediaUrl: args.document.url,
        documentFilename: args.document.filename,
        relatedType: args.kind === 'CREDIT' ? 'CREDIT_NOTE' : 'DEBIT_NOTE',
        relatedId: args.noteId,
      },
      args.phones
    );
  },

  /** Cut Bill (farmer purchase invoice, + inward EWB when raised) PDF → the phone on the bill. */
  async sendCutBill(args: {
    farmerName: string;
    phones: Array<string | null | undefined>;
    billNumber: string;
    billDate: Date;
    weightKg: number;
    ratePerKg: number;
    totalValue: number;
    vehicleNumber: string | null;
    ewbNumber: string | null;
    billId: string;
    document: { url: string; filename: string };
  }) {
    const amt = (n: number) => n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return sendToPartyAndInternal(
      {
        templateKey: 'CUT_BILL',
        variables: [
          args.farmerName,
          args.billNumber,
          fmtDate(args.billDate),
          fmtInr(args.weightKg),
          amt(args.ratePerKg),
          amt(args.totalValue),
          args.vehicleNumber?.trim() || '-',
          args.ewbNumber?.trim() || 'Not raised yet',
        ],
        mediaUrl: args.document.url,
        documentFilename: args.document.filename,
        relatedType: 'CUT_BILL',
        relatedId: args.billId,
      },
      args.phones
    );
  },

  /** APMC permit PDF → the driver / transporter carrying the load. */
  async sendApmcPermit(args: {
    name: string;
    phones: Array<string | null | undefined>;
    vehicleNumber: string;
    permitNo: string;
    fromTown: string;
    validUntil: string;
    permitId: string;
    document: { url: string; filename: string };
  }) {
    return sendToPartyAndInternal(
      {
        templateKey: 'APMC_PERMIT',
        variables: [args.name, args.vehicleNumber, args.permitNo, args.fromTown, args.validUntil],
        mediaUrl: args.document.url,
        documentFilename: args.document.filename,
        relatedType: 'APMC_PERMIT',
        relatedId: args.permitId,
      },
      args.phones
    );
  },

  /** Statement to the party when an unfixed-price contract's rate is fixed. */
  async sendUnfixedPriceFixed(args: {
    partyName: string;
    phones: Array<string | null | undefined>;
    contractNo: string;
    finalRate: number;
    netKg: number;
    totalValue: number;
    paid: number;
    balance: number;
    contractId: string;
    language?: WaLanguage | null;
  }) {
    return sendToPartyAndInternal(
      {
        templateKey: 'UNFIXED_PRICE_FIXED',
        language: args.language,
        variables: [
          args.partyName,
          args.contractNo,
          String(args.finalRate),
          (args.netKg / 1000).toFixed(3),
          fmtInr(args.totalValue),
          fmtInr(args.paid),
          fmtInr(args.balance),
        ],
        relatedType: 'UNFIXED_CONTRACT',
        relatedId: args.contractId,
      },
      args.phones
    );
  },

  /** Reminder to the party that an unfixed contract's price-fix deadline is near. */
  async sendUnfixedDeadlineReminder(args: {
    partyName: string;
    phones: Array<string | null | undefined>;
    contractNo: string;
    deadline: Date;
    daysLeft: number;
    netKg: number;
    contractId: string;
    language?: WaLanguage | null;
  }) {
    return sendToPartyAndInternal(
      {
        templateKey: 'UNFIXED_DEADLINE_REMINDER',
        language: args.language,
        variables: [
          args.partyName,
          args.contractNo,
          fmtDate(args.deadline),
          String(args.daysLeft),
          (args.netKg / 1000).toFixed(3),
        ],
        relatedType: 'UNFIXED_CONTRACT',
        relatedId: args.contractId,
      },
      args.phones
    );
  },

  /** Month-start note to a contract buyer: this month's quantity (carry-forward included). */
  async sendSaleContractMonthly(args: {
    buyerName: string;
    phones: Array<string | null | undefined>;
    contractNo: string;
    product: string;
    monthLabel: string;
    dueThisMonthKg: number;
    liftedKg: number;
    balanceKg: number;
    contractId: string;
    language?: WaLanguage | null;
  }) {
    return sendToPartyAndInternal(
      {
        templateKey: 'SALE_CONTRACT_MONTHLY',
        language: args.language,
        variables: [
          args.buyerName,
          args.contractNo,
          args.product,
          args.monthLabel,
          (args.dueThisMonthKg / 1000).toFixed(3),
          (args.liftedKg / 1000).toFixed(3),
          (args.balanceKg / 1000).toFixed(3),
        ],
        relatedType: 'SALE_CONTRACT',
        relatedId: args.contractId,
      },
      args.phones
    );
  },

  /**
   * Sales-dues reminder → buyer. `invoiceListText` is the pre-formatted list of
   * overdue invoices (e.g. "RVP/12 (₹1,20,000) · RVP/15 (₹80,000)"). Fired by the
   * daily job and by the manual "Remind" button on the ledger.
   */
  async sendSalesDuesReminder(buyer: WaRecipient & { id: string }, outstanding: number, invoiceListText: string) {
    return this.sendPaymentReminder({
      recipientName: buyer.name,
      phones: [buyer.phone, buyer.phone2],
      outstanding,
      invoiceListText,
      buyerId: buyer.id,
      language: buyer.waLanguage,
    });
  },

  /**
   * Account statement → party, fired by the "WhatsApp Ledger" button on the party
   * ledger: the full statement rides along as a PDF document header, so the body
   * carries only the five-figure summary. `to` is passed in rather than read off
   * the party because the dialog lets the sender type a one-off number.
   *
   * The document is mandatory - the approved template has a document header, and
   * Meta rejects the send outright if the media is missing. Opening balance and
   * the transaction rows live in the PDF, deliberately not in the body: template
   * variables cannot contain newlines.
   *
   * The office is copied on the same statement PDF, so the owners hold a record
   * of exactly which figures went out to which party on which day.
   */
  async sendPartyLedgerStatement(
    party: { id: string; name: string },
    to: string | string[] | null | undefined,
    statement: {
      period: string;
      totalDebit: string;
      totalCredit: string;
      closing: string;
    },
    document: { url: string; filename: string },
  ) {
    return sendToPartyAndInternal(
      {
        templateKey: 'PARTY_LEDGER',
        variables: [
          party.name,
          statement.period,
          statement.totalDebit,
          statement.totalCredit,
          statement.closing,
        ],
        mediaUrl: document.url,
        documentFilename: document.filename,
        relatedType: 'PARTY_LEDGER',
        relatedId: party.id,
      },
      Array.isArray(to) ? to : [to]
    );
  },

  /**
   * Brokerage statement → broker, fired by the "WhatsApp Ledger" button on the
   * Brokerage Report detail page: the full statement (every dispatch's
   * brokerage credit and every payment made) rides along as a PDF document
   * header. Deliberately reuses the PARTY_LEDGER template rather than a
   * separate broker one - a broker's account posts exactly like a supplier's
   * (brokerage = Credit, payment = Debit), so `totalPaid` fills the same
   * "Total Debits" slot a supplier's payments would, and `totalBrokerage`
   * fills "Total Credits" the same slot that supplier's purchases would. `to`
   * is passed in rather than read off the broker so the dialog can let the
   * sender type a one-off number, and the office is copied the same way.
   */
  async sendBrokerLedgerStatement(
    broker: { id: string; name: string; waLanguage?: WaLanguage | null },
    to: string | string[] | null | undefined,
    statement: {
      period: string;
      totalBrokerage: string;
      totalPaid: string;
      closing: string;
    },
    document: { url: string; filename: string },
  ) {
    return sendToPartyAndInternal(
      {
        templateKey: 'PARTY_LEDGER',
        language: broker.waLanguage,
        variables: [
          broker.name,
          statement.period,
          statement.totalPaid,
          statement.totalBrokerage,
          statement.closing,
        ],
        mediaUrl: document.url,
        documentFilename: document.filename,
        relatedType: 'BROKER_LEDGER',
        relatedId: broker.id,
      },
      Array.isArray(to) ? to : [to]
    );
  },

  /**
   * Owner alert: an advance sale order's dispatch date has arrived but it is not
   * yet dispatched. Goes to ONE person, NOT the buyer and NOT the whole alert
   * list - see DISPATCH_REMINDER_NUMBER.
   */
  async notifyOwnerDispatch(order: { id: string; buyerName: string; orderSummary: string; dispatchBy: Date; ref: string }) {
    return sendWhatsAppTemplate({
      templateKey: 'OWNER_DISPATCH_REMINDER',
      to: DISPATCH_REMINDER_NUMBER,
      variables: [order.buyerName, order.orderSummary, fmtDate(order.dispatchBy), order.ref],
      relatedType: 'OWNER_DISPATCH_REMINDER',
      relatedId: order.id,
    });
  },

  /**
   * Owner weekly business summary. Twelve variables, in template order: the date
   * range, three black-seed lorry counts, then four figures each for pappu and
   * husk. Tonnages arrive pre-formatted to 2dp as plain MT numbers - the unit
   * lives in the approved template text, not in the value, so re-wording the
   * message never needs a code change.
   */
  async sendOwnerWeeklySummary(range: string, stats: OwnerWeeklyStats, weekKey: string) {
    return fanOutToAlertRecipients((to) =>
      sendWhatsAppTemplate({
        templateKey: 'OWNER_WEEKLY_SUMMARY',
        to,
        variables: [
          range,
          stats.seed.orderedLorries,
          stats.seed.arrivedLorries,
          stats.seed.pendingLorries,
          stats.pappu.orders,
          stats.pappu.orderedMt,
          stats.pappu.dispatchedMt,
          stats.pappu.pendingMt,
          stats.husk.orders,
          stats.husk.orderedMt,
          stats.husk.dispatchedMt,
          stats.husk.pendingMt,
        ],
        relatedType: 'OWNER_WEEKLY_SUMMARY',
        relatedId: weekKey,
      })
    );
  },

  /**
   * Owner daily outstanding-sales-dues digest. `document`, when supplied, rides
   * along as the template's document header - the full buyer-grouped aging PDF
   * (see `renderSalesDuesReportPdf`), so the body's four figures point to a
   * complete list rather than just the top overdue names. Optional so the
   * digest still sends (text-only, as before) if the PDF couldn't be built or
   * the approved template doesn't carry a document header yet.
   */
  async sendOwnerDuesDigest(
    totals: { asOn: Date; totalReceivable: number; overdue: number; topPending: string },
    dayKey: string,
    document?: { url: string; filename: string },
  ) {
    return fanOutToAlertRecipients((to) =>
      sendWhatsAppTemplate({
        templateKey: 'OWNER_DUES_DIGEST',
        to,
        variables: [fmtDate(totals.asOn), fmtInr(totals.totalReceivable), fmtInr(totals.overdue), totals.topPending],
        mediaUrl: document?.url,
        documentFilename: document?.filename,
        relatedType: 'OWNER_DUES_DIGEST',
        relatedId: dayKey,
      })
    );
  },

  /**
   * Owner "bills due today" digest, 06:00 IST. Unlike sendOwnerDuesDigest (which
   * always fires with a summary, even "No overdue dues 🎉"), the caller
   * (`runOwnerDueTodayDigest` in whatsappJobs.ts) skips calling this entirely
   * when nothing is due today - so on a day with no dues, no message goes out
   * at all, by design.
   */
  async sendOwnerDueTodayDigest(totals: { asOn: Date; totalDueToday: number; count: number; listText: string }, dayKey: string) {
    return fanOutToAlertRecipients((to) =>
      sendWhatsAppTemplate({
        templateKey: 'OWNER_DUE_TODAY_DIGEST',
        to,
        variables: [fmtDate(totals.asOn), fmtInr(totals.totalDueToday), String(totals.count), totals.listText],
        relatedType: 'OWNER_DUE_TODAY_DIGEST',
        relatedId: dayKey,
      })
    );
  },

  /**
   * Owner daily business snapshot, 06:00 IST. The one-glance "how are we
   * doing" message: total receivable (everything, due or not), the overdue
   * slice of it, total payable, how many sale invoices are overdue and still
   * uncleared, and net profit to date. Data-only body (no greeting, no
   * sign-off) - an earlier draft with a greeting + closing encouragement got
   * auto-classified as Marketing by Meta instead of Utility.
   */
  async sendOwnerBusinessSnapshot(
    totals: {
      asOn: Date;
      totalReceivable: number;
      overdueReceivable: number;
      totalPayable: number;
      pendingInvoices: number;
      netProfit: number;
    },
    dayKey: string
  ) {
    return fanOutToAlertRecipients((to) =>
      sendWhatsAppTemplate({
        templateKey: 'OWNER_BUSINESS_SNAPSHOT',
        to,
        variables: [
          fmtDate(totals.asOn),
          fmtInr(totals.totalReceivable),
          fmtInr(totals.overdueReceivable),
          fmtInr(totals.totalPayable),
          String(totals.pendingInvoices),
          fmtInr(totals.netProfit),
        ],
        relatedType: 'OWNER_BUSINESS_SNAPSHOT',
        relatedId: dayKey,
      })
    );
  },

  /**
   * In-app support request → the alert recipients. The screen capture rides as
   * the image header when the browser managed to take one; otherwise the
   * text-only twin goes out so a report is never lost over a failed capture.
   *
   * Unlike every other helper here this one RETURNS its result to the caller
   * rather than being fired and forgotten: the reporter is standing at the
   * dialog waiting to be told their issue was received, and "sent" vs "saved
   * but not sent" is the difference between them walking away and them calling
   * you anyway. The ticket row is written first regardless, so a WhatsApp
   * outage still leaves the evidence on the /support page.
   */
  async notifySupportTicket(ticket: {
    id: string;
    userName: string;
    userRole: string;
    pageLabel: string;
    pagePath: string;
    note: string;
    screenshotUrl: string | null;
    createdAt: Date;
  }) {
    const hasImage = !!ticket.screenshotUrl;
    if (!hasImage && templateId('SUPPORT_TICKET_TEXT') && templateId('SUPPORT_TICKET_TEXT') === templateId('SUPPORT_TICKET')) {
      logger.error(
        '[whatsapp] FAST2SMS_TMPL_SUPPORT_TICKET_TEXT and FAST2SMS_TMPL_SUPPORT_TICKET hold the same message_id ' +
          `(${templateId('SUPPORT_TICKET')}) - this ticket has no screenshot but will send on the image template's copy`
      );
    }
    // Page reads as "Purchase Orders (/purchases/orders)" so the exact route is
    // there to reproduce from, not just the friendly label.
    const page = ticket.pageLabel === ticket.pagePath ? ticket.pagePath : `${ticket.pageLabel} (${ticket.pagePath})`;
    // "11-Aug-2026 04:35 PM" - IST, because Render's clock is UTC.
    const t = istParts(ticket.createdAt);
    const when = `${fmtDate(ticket.createdAt)} ${t.hour}:${t.minute} ${t.ampm}`;
    // The note comes from a free-text textarea, so it WILL contain the Enter key.
    // Meta forbids a newline inside a template variable: Fast2SMS accepts the
    // send and logs a provider id, then WhatsApp drops the message undelivered
    // (see docs/whatsapp-payment-reminder-templates.md). Collapse to a separator
    // rather than stripping, so the reporter's own line breaks still read as
    // breaks in their sentence.
    const note = ticket.note.replace(/\s*\n+\s*/g, ' · ').trim();
    // Support goes to ONE phone - the developer's - never the alert fan-out. An
    // owner cannot act on a stack trace, and each extra copy is a billed
    // conversation carrying a screenshot of a colleague's mistake.
    const to = resolveSupportRecipient();
    if (!to) return { ok: false, skipped: true, error: 'No support recipient configured' };
    return sendWhatsAppTemplate({
      templateKey: hasImage ? 'SUPPORT_TICKET' : 'SUPPORT_TICKET_TEXT',
      to,
      variables: [`${ticket.userName} (${ticket.userRole})`, page, note, when],
      mediaUrl: ticket.screenshotUrl ?? undefined,
      relatedType: 'SUPPORT_TICKET',
      relatedId: ticket.id,
    });
  },

  /** Last reminder sent to this party (throttle guard for the reminder button). */
  async lastReminderAt(partyId: string): Promise<Date | null> {
    return this.lastSentAt('REMINDER', partyId);
  },

  /**
   * Timestamp of the most recent SENT message of a given relatedType/relatedId.
   * Used by scheduled jobs to throttle (buyer dues reminders) and to guard against
   * duplicate owner digests when the process restarts within the same window.
   */
  async lastSentAt(relatedType: string, relatedId: string): Promise<Date | null> {
    const row = await prisma.whatsAppLog.findFirst({
      where: { relatedType, relatedId, status: 'SENT' },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    return row?.createdAt ?? null;
  },

  downloadMedia: downloadWhatsAppMedia,
  notifyDriverKataReceived,
  notifyDriverKataConfirmed,
  notifyDriverKataRejected,
  notifyOwnersKataReceived,
  sendDriverSecondWeightReminder,
  sendHamaliSecondWeightReminder,
  sendWeighbridgeDriverUnloadedSlip,
  notifyInternalKataCompleted,
};

/** Waits before each round of media download attempts (first is immediate). */
export const MEDIA_RETRY_DELAYS_MS = [0, 2_000, 5_000];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isMediaMime(m: string): boolean {
  return m.startsWith('image/') || m === 'application/pdf' || m === 'application/octet-stream';
}

/**
 * Fetch media buffer (image or PDF) from an HTTP URL or Meta/Fast2SMS media ID.
 */
export async function downloadWhatsAppMedia(urlOrId: string): Promise<{ buffer: Buffer; mimeType: string } | null> {
  const apiKey = process.env.FAST2SMS_API_KEY?.trim();
  try {
    // 1. Direct HTTP URL
    //
    // files.fast2sms.com serves chat uploads as a plain public CDN - no key is
    // needed, and sending one is what used to break this: an `Authorization`
    // header plus a bot-looking User-Agent is exactly the shape an edge filter
    // turns away, and the single attempt then returned null. Nothing downstream
    // could tell that apart from "not a kata slip", so a driver's weighbridge
    // slip was quietly filed as an ordinary photo instead.
    //
    // So try the plain, browser-shaped request FIRST and only fall back to the
    // keyed one, and say out loud which status each attempt came back with -
    // a silent null here costs a lorry's shortage claim.
    if (urlOrId.startsWith('http://') || urlOrId.startsWith('https://')) {
      const attempts: { label: string; headers: Record<string, string> }[] = [
        {
          label: 'plain',
          headers: {
            'User-Agent':
              'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            Accept: 'image/avif,image/webp,image/jpeg,image/png,application/pdf,*/*',
          },
        },
      ];
      if (apiKey) {
        attempts.push({
          label: 'keyed',
          headers: { Authorization: apiKey, 'User-Agent': 'RVP-ERP/1.0' },
        });
      }

      // The webhook can fire before the CDN has the file: a burst of slips
      // from a transporter was forwarded as plain photos 1-2 s after arrival,
      // long before any OCR could have run, and the same URLs downloaded fine
      // minutes later. So retry the whole set a few times with a wait between.
      for (let round = 0; round < MEDIA_RETRY_DELAYS_MS.length; round++) {
        if (MEDIA_RETRY_DELAYS_MS[round] > 0) await sleep(MEDIA_RETRY_DELAYS_MS[round]);
        for (const attempt of attempts) {
          try {
            const res = await fetch(urlOrId, {
              headers: attempt.headers,
              signal: AbortSignal.timeout(20_000),
            });
            if (!res.ok) {
              logger.warn(
                `[whatsapp] media fetch (${attempt.label}, try ${round + 1}) ${res.status} ${res.statusText} for ${urlOrId}`
              );
              continue;
            }
            // A 200 carrying an HTML / JSON placeholder is not the photo; handing
            // it to the OCR as an "image" fails instantly and silently.
            const mimeType = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
            if (!isMediaMime(mimeType)) {
              logger.warn(`[whatsapp] media fetch (${attempt.label}, try ${round + 1}) got ${mimeType}, not media, for ${urlOrId}`);
              continue;
            }
            const arrayBuffer = await res.arrayBuffer();
            if (arrayBuffer.byteLength === 0) {
              logger.warn(`[whatsapp] media fetch (${attempt.label}, try ${round + 1}) returned 0 bytes for ${urlOrId}`);
              continue;
            }
            return { buffer: Buffer.from(arrayBuffer), mimeType: mimeType === 'application/octet-stream' ? 'image/jpeg' : mimeType };
          } catch (err) {
            logger.warn(`[whatsapp] media fetch (${attempt.label}, try ${round + 1}) threw for ${urlOrId}`, err);
          }
        }
      }
      logger.error(`[whatsapp] every media fetch attempt failed for ${urlOrId}`);
      return null;
    }

    // 2. Fast2SMS / Meta media ID lookup
    const endpoints = [
      `https://www.fast2sms.com/dev/whatsapp/media/${urlOrId}`,
      `https://graph.facebook.com/v24.0/${urlOrId}`,
    ];

    for (const ep of endpoints) {
      try {
        const res = await fetch(ep, {
          headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
          signal: AbortSignal.timeout(WHATSAPP_TIMEOUT_MS),
        });
        if (!res.ok) continue;
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const json: any = await res.json();
          if (json?.url) {
            const dlRes = await fetch(json.url, {
              headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
              signal: AbortSignal.timeout(WHATSAPP_TIMEOUT_MS),
            });
            if (dlRes.ok) {
              const arrayBuffer = await dlRes.arrayBuffer();
              return {
                buffer: Buffer.from(arrayBuffer),
                mimeType: json.mime_type || dlRes.headers.get('content-type') || 'image/jpeg',
              };
            }
          }
        } else {
          const arrayBuffer = await res.arrayBuffer();
          return { buffer: Buffer.from(arrayBuffer), mimeType: contentType || 'image/jpeg' };
        }
      } catch {
        continue;
      }
    }
    return null;
  } catch (err) {
    logger.error('[whatsapp] media download failed', err);
    return null;
  }
}

/**
 * Send a freeform text message to a user within their 24-hour inbound WhatsApp window.
 */
export async function sendSessionTextMessage(args: {
  to: string | null | undefined;
  text: string;
  imageUrl?: string | null;
  relatedType?: string;
  relatedId?: string;
}): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  const apiKey = process.env.FAST2SMS_API_KEY;
  const phoneNumberId = process.env.FAST2SMS_PHONE_NUMBER_ID;
  const enabled = process.env.WHATSAPP_ENABLED === 'true';
  const { testMode, testNumber, selfMode, ownerNumber } = await resolveWhatsAppMode();

  const realNumber = normalizeWhatsAppNumber(args.to);
  // A freeform session reply carries no template key, so it is always external:
  // in self mode it is redirected to the owner just like a party template.
  const targetNumber = resolveSendTarget({
    testMode, testNumber, selfMode, ownerNumber, templateKey: null, realNumber,
  });

  if (!enabled) return { ok: false, skipped: true, error: 'WHATSAPP_ENABLED is false' };
  if (!apiKey) return { ok: false, skipped: true, error: 'FAST2SMS_API_KEY not configured' };
  if (!targetNumber) return { ok: false, error: 'Recipient phone missing or invalid' };

  if (phoneNumberId) {
    try {
      let body: any = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: targetNumber,
        type: 'text',
        text: { body: args.text },
      };

      if (args.imageUrl && /^https?:\/\//i.test(args.imageUrl)) {
        // Same handoff, same reason as the media_url above: the provider
        // fetches this link with no credentials, and the invoices bucket is
        // private, so a stored file has to go out signed. A URL that is not
        // one of ours is passed through untouched.
        const shared = mintFileUrl(args.imageUrl, SHARED_FILE_TTL_SECONDS);
        body = {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: targetNumber,
          type: 'image',
          image: {
            link: shared?.url ?? args.imageUrl,
            caption: args.text,
          },
        };
      }

      let res = await fetch(`${FAST2SMS_URL}/v24.0/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(WHATSAPP_TIMEOUT_MS),
      });

      // If sending with image failed, retry as pure text
      if (!res.ok && args.imageUrl) {
        logger.warn(`[whatsapp] image session message failed, retrying with text: HTTP ${res.status}`);
        body = {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: targetNumber,
          type: 'text',
          text: { body: args.text },
        };
        res = await fetch(`${FAST2SMS_URL}/v24.0/${phoneNumberId}/messages`, {
          method: 'POST',
          headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(WHATSAPP_TIMEOUT_MS),
        });
      }

      const text = await res.text();
      if (res.ok) {
        await prisma.whatsAppLog.create({
          data: {
            direction: 'OUTBOUND',
            phone: targetNumber,
            body: args.text,
            mediaUrl: args.imageUrl || null,
            status: 'SENT',
            relatedType: args.relatedType,
            relatedId: args.relatedId,
          },
        });
        logger.info(`[whatsapp] session text sent to ${targetNumber}`);
        return { ok: true };
      }
      logger.warn(`[whatsapp] session text failed: ${text.slice(0, 300)}`);
    } catch (err) {
      logger.error('[whatsapp] session text error', err);
    }
  }

  return { ok: false, error: 'Session text not delivered' };
}

export async function notifyDriverKataReceived(driverPhone: string, lorryNumber: string) {
  const text = `Namaste! 🙏\nWe have received the buyer weighbridge slip (kata) for lorry *${lorryNumber}*.\nOur team is reviewing and confirming the delivery weight. Thank you!\n\n— *RVP Industries*`;
  return sendSessionTextMessage({ to: driverPhone, text, relatedType: 'KATA_RECEIVED' });
}

export async function notifyDriverKataConfirmed(
  driverPhone: string,
  lorryNumber: string,
  buyerName: string,
  shortageKg: number,
  extra?: {
    driverName?: string | null;
    grossWeightKg?: number | null;
    tareWeightKg?: number | null;
    netWeightKg?: number | null;
    imageUrl?: string | null;
    language?: WaLanguage;
  }
) {
  const driverName = extra?.driverName?.trim() || 'Driver ji';
  const shortage = shortageKg > 0 ? `${shortageKg.toLocaleString('en-IN')} kg` : 'Nil (0 kg)';
  const gross = extra?.grossWeightKg != null ? `${extra.grossWeightKg.toLocaleString('en-IN')} kg` : '-';
  const tare = extra?.tareWeightKg != null ? `${extra.tareWeightKg.toLocaleString('en-IN')} kg` : '-';
  const net = extra?.netWeightKg != null ? `${extra.netWeightKg.toLocaleString('en-IN')} kg` : '-';
  const lang = extra?.language || 'EN';

  // 1. Send official approved WhatsApp template (driver_unloaded_signed_kata) with Kata slip pic attached
  try {
    const tResult = await sendWhatsAppTemplate({
      templateKey: 'DRIVER_UNLOADED_KATA',
      to: driverPhone,
      language: lang,
      mediaUrl: extra?.imageUrl || undefined,
      variables: [
        driverName,
        lorryNumber,
        buyerName,
        gross,
        tare,
        net,
        shortage,
      ],
      relatedType: 'DRIVER_UNLOADED_KATA',
    });

    if (tResult.ok) {
      return tResult;
    }
  } catch (err) {
    logger.warn('[whatsapp] DRIVER_UNLOADED_KATA template send threw, trying fallback:', err);
  }

  // 2. Fallback to freeform session text message if template was skipped or unconfigured
  const shortageText = shortageKg > 0 ? `Transit shortage: ${shortageKg} kg.` : 'No shortage recorded.';
  const text = `✅ *Delivery Confirmed!*\nLorry: *${lorryNumber}*\nBuyer: *${buyerName}*\n${shortageText}\nDelivery has been successfully recorded. Thank you for your service! 🚛\n\n— *RVP Industries*`;
  return sendSessionTextMessage({ to: driverPhone, text, relatedType: 'KATA_CONFIRMED' });
}

export async function notifyDriverKataRejected(
  driverPhone: string,
  lorryNumber: string,
  reason?: string
) {
  const reasonText = reason ? `Reason: ${reason}` : 'The photo was not clear or readable.';
  const text = `⚠️ *Kata Slip Needs Re-Submission*\nLorry: *${lorryNumber}*\n${reasonText}\nPlease take a clear photo of the buyer\'s weighbridge slip and send it again.\n\n— *RVP Industries*`;
  return sendSessionTextMessage({ to: driverPhone, text, relatedType: 'KATA_REJECTED' });
}

export async function notifyOwnersKataReceived(args: {
  submissionId: string;
  lorryNumber: string;
  driverPhone?: string | null;
  buyerName: string;
  product?: string | null;
  dispatchedKg: number;
  buyerKataKg: number | null;
  shortageKg: number;
  shortagePct: string;
  /** Sanity-check note (lorry mismatch / weight far off dispatched). Replaces
   *  the shortage line so it shows in the approved template too. */
  warning?: string;
  imageUrl?: string | null;
}): Promise<{ ok: boolean; error?: string }> {
  const recipients = await resolveAlertRecipients();
  if (recipients.length === 0) {
    logger.warn('[whatsapp] no alert recipients found to notify for driver kata');
    return { ok: false, error: 'No alert recipients configured' };
  }

  const hasImage = !!args.imageUrl;
  // If BUYER_KATA_ALERT (image header) is configured, prefer it when there is an image.
  // Otherwise fall back to BUYER_KATA_ALERT_TEXT (approved Fast2SMS message_id 31798).
  const selectedKey: WaTemplateKey | null =
    (hasImage && templateId('BUYER_KATA_ALERT'))
      ? 'BUYER_KATA_ALERT'
      : (templateId('BUYER_KATA_ALERT_TEXT')
        ? 'BUYER_KATA_ALERT_TEXT'
        : (templateId('BUYER_KATA_ALERT') ? 'BUYER_KATA_ALERT' : null));

  const weightClean = args.buyerKataKg ? `${args.buyerKataKg.toLocaleString('en-IN')} kg` : 'OCR pending';
  const shortageClean = args.warning
    ? `⚠️ ${args.warning}`
    : args.shortageKg > 0
      ? `${args.shortageKg.toLocaleString('en-IN')} kg (${args.shortagePct}%)`
      : 'No shortage (0 kg)';

  // 1. If an approved template is configured on Fast2SMS, use it!
  // This bypasses Meta's 24-hour window restriction completely and sends 24/7 unconditionally.
  if (selectedKey) {
    return fanOutToAlertRecipients((to) =>
      sendWhatsAppTemplate({
        templateKey: selectedKey,
        to,
        variables: [
          args.lorryNumber,
          args.buyerName,
          args.product || 'Dispatched goods',
          `${args.dispatchedKg.toLocaleString('en-IN')} kg`,
          weightClean,
          shortageClean,
        ],
        // Header IMAGE is supported by template 31798 (BUYER_KATA_ALERT).
        // Pass mediaUrl whenever an image URL is present so WhatsApp renders the slip photo preview.
        mediaUrl: args.imageUrl ?? undefined,
        relatedType: 'KATA_ALERT',
        relatedId: args.submissionId,
      })
    );
  }

  // 2. Fallback to freeform session message (works when 24h window is open)
  const appBaseUrl = process.env.APP_BASE_URL || 'https://rvp-erp.onrender.com';
  const weightText = args.buyerKataKg
    ? `*${args.buyerKataKg.toLocaleString('en-IN')} kg* (${(args.buyerKataKg / 1000).toFixed(2)} MT)`
    : '⚠️ _Could not read weight from slip_';

  const text =
    `📷 *Buyer Kata Received (Delivery Review)*\n\n` +
    `🚛 *Lorry:* *${args.lorryNumber}*\n` +
    `🏢 *Buyer:* ${args.buyerName}\n` +
    `📦 *Product:* ${args.product || 'Goods'}\n` +
    `⚖️ *Dispatched Wt:* ${args.dispatchedKg.toLocaleString('en-IN')} kg (${(args.dispatchedKg / 1000).toFixed(2)} MT)\n` +
    `⚖️ *Buyer Kata (OCR):* ${weightText}\n` +
    `📉 *Shortage (Loss):* ${shortageClean}\n` +
    (args.driverPhone ? `👤 *Driver Phone:* +${args.driverPhone}\n` : '') +
    (args.imageUrl ? `\n📎 *Slip Photo:* ${args.imageUrl}\n` : '') +
    `\n⚡ *Quick Actions (Reply on WhatsApp):*\n` +
    `👉 *APPROVE ${args.lorryNumber}* (confirm delivery)\n` +
    `👉 *APPROVE ${args.lorryNumber} ${args.buyerKataKg || args.dispatchedKg}* (override weight in kg)\n` +
    `👉 *REJECT ${args.lorryNumber} blurry slip* (ask driver to resend)\n\n` +
    `🌐 *Review in ERP:*\n` +
    `${appBaseUrl}/sales/dispatches`;

  const results = await Promise.all(
    recipients.map((phone) =>
      sendSessionTextMessage({
        to: phone,
        text,
        imageUrl: args.imageUrl,
        relatedType: 'KATA_ALERT',
        relatedId: args.submissionId,
      })
    )
  );

  return { ok: results.some((r) => r.ok) };
}

/**
 * Identify who sent an inbound WhatsApp message by checking ERP records:
 * 1. Party (phone or phone2)
 * 2. Broker (phone)
 * 3. Recent SaleDispatch or PurchaseOrder driver
 * 4. Fallback to formatted Indian mobile number
 */
export async function identifyInboundSender(from: string | null | undefined): Promise<string> {
  if (!from) return 'Unknown Sender';
  const cleanPhone = from.replace(/\D/g, '').slice(-10);
  if (cleanPhone.length < 10) return from.trim() || 'Unknown Sender';

  try {
    const party = await prisma.party.findFirst({
      where: {
        OR: [{ phone: { contains: cleanPhone } }, { phone2: { contains: cleanPhone } }],
      },
      select: { name: true, type: true },
    });
    if (party) {
      return `${party.name} (${cleanPhone})`;
    }

    const broker = await prisma.broker.findFirst({
      where: { phone: { contains: cleanPhone } },
      select: { name: true },
    });
    if (broker) {
      return `${broker.name} [Broker] (${cleanPhone})`;
    }

    const dispatch = await prisma.saleDispatch.findFirst({
      where: { driverPhone: { contains: cleanPhone } },
      select: { driverName: true, vehicleNumber: true },
      orderBy: { createdAt: 'desc' },
    });
    if (dispatch) {
      const driverLabel = dispatch.driverName || dispatch.vehicleNumber || cleanPhone;
      return `Driver ${driverLabel} (${cleanPhone})`;
    }
  } catch (err) {
    logger.warn('[whatsapp] identifyInboundSender failed', err);
  }

  return from.startsWith('+') ? from : `+91 ${cleanPhone}`;
}

/**
 * Forward an inbound WhatsApp message from a customer, party, or external contact
 * to internal members (alert recipients and owners) using the approved template
 * `inbound_erp_alert` (Fast2SMS message_id 33710).
 */
export async function notifyInboundMessageToMembers(args: {
  from: string | null;
  text: string | null;
  mediaUrl?: string | null;
  mediaType?: string | null;
  logId?: string;
}): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  const recipients = await resolveAlertRecipients();
  if (recipients.length === 0) {
    logger.warn('[whatsapp] no alert recipients configured to forward inbound message');
    return { ok: false, skipped: true, error: 'No alert recipients configured' };
  }

  // 1. Identify the sender
  const senderDisplay = await identifyInboundSender(args.from);

  // 2. Format IST timestamp
  const timeStr = fmtDateTime(new Date());

  // 3. Format message content
  let messageContent = (args.text || '').trim();
  if (args.mediaUrl) {
    const mediaLabel = args.mediaType?.includes('pdf') ? '[PDF Document]' : '[Photo/Media]';
    messageContent = messageContent
      ? `${messageContent} ${mediaLabel}`
      : `${mediaLabel}: ${args.mediaUrl}`;
  }
  if (!messageContent) {
    messageContent = '[Empty message]';
  }
  // Safe truncate to 900 chars to avoid exceeding WhatsApp template variable limits
  if (messageContent.length > 900) {
    messageContent = `${messageContent.slice(0, 897)}...`;
  }

  // 4. Exclude sender from recipients if there are multiple recipients
  const senderDigits = (args.from || '').replace(/\D/g, '').slice(-10);
  let targets = recipients;
  if (recipients.length > 1 && senderDigits.length === 10) {
    const filtered = recipients.filter((to) => to.replace(/\D/g, '').slice(-10) !== senderDigits);
    if (filtered.length > 0) targets = filtered;
  }

  logger.info(`[whatsapp] forwarding inbound message from ${senderDisplay} to ${targets.length} internal member(s)...`);

  const results = await Promise.all(
    targets.map((to) =>
      sendWhatsAppTemplate({
        templateKey: 'INBOUND_MESSAGE',
        to,
        variables: [
          senderDisplay.slice(0, 60), // {{1}} From
          timeStr,                    // {{2}} Time
          messageContent,             // {{3}} Message
        ],
        relatedType: 'INBOUND_FORWARD',
        relatedId: args.logId,
      })
    )
  );

  const anyOk = results.some((r) => r.ok);
  return anyOk ? { ok: true } : { ok: false, error: results.find((r) => r.error)?.error ?? 'Forwarding failed' };
}

export interface InternalKataTicketPayload {
  id: string;
  ticketNo: number;
  vehicleNumber: string;
  partyName?: string | null;
  material?: string | null;
  firstWeightKg?: number | null;
  secondWeightKg?: number | null;
  netWeightKg?: number | null;
  createdAt?: Date | string | null;
  secondWeighedAt?: Date | string | null;
  cam1PhotoUrl?: string | null;
  cam2PhotoUrl?: string | null;
  secondCam1PhotoUrl?: string | null;
  secondCam2PhotoUrl?: string | null;
  slipImageUrl?: string | null;
  paidAt?: Date | string | null;
  isStorageTransfer?: boolean | null;
  storageLocation?: string | null;
  transferDirection?: string | null;
}

/**
 * Send weighbridge Kata completion alert to internal members (Settings -> WhatsApp Alert Recipients)
 * using approved Fast2SMS Utility template `rvp_kata_alert` (Message ID 33711).
 *
 * Variables contract (6 vars):
 *   {{1}} Vehicle No (e.g. TN28BF7423)
 *   {{2}} Date (e.g. 20-09-2026)
 *   {{3}} Time (e.g. 08:03 PM)
 *   {{4}} Party / Route (e.g. SLV Enterprises or RVP → PGR COLD STORAGE)
 *   {{5}} Commodity / Material (e.g. TAMARIND SEED)
 *   {{6}} Net Weight (e.g. 20,560 Kg)
 *
 * Header: IMAGE (camera snapshot of truck on scale or Kata slip image).
 * Sent only after 2nd weight (or on editing/updating a 2nd weight ticket).
 */
export async function notifyInternalKataCompleted(
  ticket: InternalKataTicketPayload,
  options?: { isUpdate?: boolean }
): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  // Guard: Must only be sent after 2nd weight, never for 1st weight only
  if (ticket.secondWeightKg == null && (ticket.netWeightKg == null || ticket.netWeightKg <= 0)) {
    logger.info(`[whatsapp] Skipping internal Kata alert for ticket #${ticket.ticketNo}: 2nd weight not yet recorded`);
    return { ok: false, skipped: true, error: 'Second weight not yet recorded' };
  }

  const recipients = await resolveAlertRecipients();
  if (recipients.length === 0) {
    logger.warn(`[whatsapp] No alert recipients configured for ticket #${ticket.ticketNo} Kata alert`);
    return { ok: false, skipped: true, error: 'No alert recipients configured' };
  }

  // 1. Format date and time in IST (Asia/Kolkata)
  const timestamp = ticket.secondWeighedAt || ticket.createdAt || new Date();
  const dateObj = typeof timestamp === 'string' ? new Date(timestamp) : timestamp;

  const dateStr = dateObj.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).replace(/\//g, '-');

  const timeStr = dateObj.toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).toUpperCase();

  // 2. Format party / route
  let partyDisplay = ticket.partyName?.trim() || '';
  if (ticket.isStorageTransfer && ticket.storageLocation) {
    partyDisplay = ticket.transferDirection === 'STORAGE_TO_RVP'
      ? `${ticket.storageLocation} → RVP`
      : `RVP → ${ticket.storageLocation}`;
  } else if (!partyDisplay) {
    partyDisplay = 'Self / RVP Plant';
  }
  if (options?.isUpdate) {
    partyDisplay = `${partyDisplay} (Updated)`;
  }

  // 3. Format vehicle, commodity, net weight
  const vehicleNo = ticket.vehicleNumber.trim().toUpperCase();
  const commodity = ticket.material?.trim() || 'OTHERS';
  const netWeightNum = ticket.netWeightKg != null
    ? ticket.netWeightKg
    : (ticket.firstWeightKg != null && ticket.secondWeightKg != null
        ? Math.abs(ticket.secondWeightKg - ticket.firstWeightKg)
        : 0);
  const netWeightStr = `${netWeightNum.toLocaleString('en-IN')} Kg`;

  // 4. Resolve kata slip URL (primary) or camera snapshot photo URL for IMAGE header
  let photoUrl: string | undefined = undefined;
  
  if (ticket.slipImageUrl && !ticket.slipImageUrl.toLowerCase().endsWith('.pdf') && !ticket.slipImageUrl.includes('.pdf?')) {
    photoUrl = ticket.slipImageUrl;
  } else {
    // Generate dynamic slip.jpg url. The token must be minted the same way the
    // endpoint verifies it - over paidAt, or createdAt when the ticket has not
    // been paid yet - or the link 403s and the alert goes out with no slip.
    const token = weighbridgeSlipToken(ticket.id, ticket.paidAt, ticket.createdAt);
    if (token) {
      const apiBase = (process.env.PUBLIC_API_BASE_URL || 'https://rvp-server.onrender.com/api').replace(/\/$/, '');
      photoUrl = `${apiBase}/weighbridge/tickets/${ticket.id}/slip.jpg?token=${token}&_t=${Date.now()}`;
    } else {
      // No createdAt on the payload: a minted link could not be verified, so
      // fall back to a camera snapshot below rather than send a dead URL.
      logger.warn(`[whatsapp] Ticket #${ticket.ticketNo} has no createdAt; using a camera snapshot for the Kata alert header`);
    }
  }

  const rawPhoto = photoUrl || ticket.secondCam1PhotoUrl || ticket.cam1PhotoUrl || ticket.secondCam2PhotoUrl || ticket.cam2PhotoUrl;
  if (rawPhoto && typeof rawPhoto === 'string' && !rawPhoto.toLowerCase().endsWith('.pdf') && !rawPhoto.includes('.pdf?')) {
    if (rawPhoto.startsWith('http://') || rawPhoto.startsWith('https://')) {
      photoUrl = rawPhoto;
    } else {
      const apiBase = (process.env.PUBLIC_API_BASE_URL || 'https://rvp-server.onrender.com/api').replace(/\/$/, '');
      const hostBase = apiBase.replace(/\/api\/?$/, '');
      photoUrl = rawPhoto.startsWith('/api/') ? `${hostBase}${rawPhoto}` : `${apiBase}/${rawPhoto.replace(/^\//, '')}`;
    }
  }
  if (!photoUrl) {
    photoUrl = DEFAULT_KATA_SLIP_IMAGE_URL;
  }

  // 5. Send using the template rvp_kata_alert (Message ID 33711)
  const templateResult = await fanOutToAlertRecipients((to) =>
    sendWhatsAppTemplate({
      templateKey: 'INTERNAL_KATA_ALERT',
      to,
      mediaUrl: photoUrl,
      variables: [
        vehicleNo,
        dateStr,
        timeStr,
        partyDisplay,
        commodity,
        netWeightStr,
      ],
      relatedType: 'INTERNAL_KATA_ALERT',
      relatedId: ticket.id,
    })
  );

  // If template succeeded, update slip timestamp and return
  if (templateResult.ok) {
    await prisma.weighbridgeTicket.update({
      where: { id: ticket.id },
      data: { slipWhatsappSentAt: new Date() },
    }).catch(() => {});
    return templateResult;
  }

  // 6. Fallback: If template ID is not yet approved or returned error, send structured session text message
  logger.info(`[whatsapp] Sending session message fallback for internal Kata alert ticket #${ticket.ticketNo}`);
  const fallbackText =
    `⚖️ *Weighbridge Kata Alert*${options?.isUpdate ? ' *(Updated)*' : ''}\n\n` +
    `Vehicle No: *${vehicleNo}*\n` +
    `Date: *${dateStr}*\n` +
    `Time: *${timeStr}*\n` +
    `Party: *${partyDisplay}*\n` +
    `Commodity: *${commodity}*\n` +
    `Net Weight: *${netWeightStr}*\n\n` +
    `_Kata is done for the above_`;

  const fallbackResults = await Promise.all(
    recipients.map((phone) =>
      sendSessionTextMessage({
        to: phone,
        text: fallbackText,
        imageUrl: photoUrl,
        relatedType: 'INTERNAL_KATA_ALERT',
        relatedId: ticket.id,
      })
    )
  );

  const anyFallbackOk = fallbackResults.some((r) => r.ok);
  if (anyFallbackOk) {
    await prisma.weighbridgeTicket.update({
      where: { id: ticket.id },
      data: { slipWhatsappSentAt: new Date() },
    }).catch(() => {});
    return { ok: true };
  }

  return { ok: false, error: templateResult.error || 'Failed to send internal Kata alert' };
}



