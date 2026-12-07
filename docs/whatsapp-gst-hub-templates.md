# WhatsApp templates: GST Hub

One new Utility template, no header, to submit on the shared KNM number
(+917207146094). Until it is approved and its Fast2SMS **message_id** is set
as `FAST2SMS_TMPL_GST_ITC_REMINDER` on Render (or added to
`DEFAULT_TEMPLATE_IDS` in `server/src/services/whatsapp.service.ts`), the
chaser's template sends are logged as SKIPPED. The GST Hub's green
**WhatsApp** button still works: it opens WhatsApp with the same message
typed out, and records the reminder as "by hand".

Use the 5-digit Fast2SMS Message ID, never the 15-digit Meta Template ID.

Owner alerts from the GST Hub (2B downloaded, login needed, weekly check) reuse
the already-approved `inbound_erp_alert` (`INBOUND_MESSAGE`, 3 variables:
title, time, details), so they need no new template.

## gst_itc_reminder → `GST_ITC_REMINDER` (5 variables)

Sent to a supplier whose invoices are missing from RVP's GSTR-2B: from the
"Send by template" button in GST Hub → Supplier Chaser, and every Monday when
weekly reminders are switched on (at most once per supplier every N days).

```
Dear {{1}},

Our GST check shows {{2}} of your invoice(s) to RVP Industries are not in our GSTR-2B yet: {{3}}.

GST involved: {{4}}. Please file or correct your GSTR-1 against our GSTIN {{5}} so the credit reaches us. The GST part of your payment is held until the invoice appears.

Thank you,
Accounts - RVP Industries
```

| Var | Value | Example |
|---|---|---|
| 1 | Supplier name | Vrushabh Traders |
| 2 | Number of missing invoices | 2 |
| 3 | Invoice list | 140 dt 12-11-2026 (GST ₹49,014); 144 dt 18-11-2026 (GST ₹36,788) |
| 4 | Total GST on them | ₹85,802 |
| 5 | RVP's GSTIN | 37ABJFR4630H1Z1 |

Category: Utility (a transactional notice about the supplier's own invoices).
