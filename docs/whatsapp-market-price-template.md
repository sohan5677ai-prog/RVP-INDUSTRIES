# WhatsApp template: daily market price reminder

Sent at 11:00, 12:00, 13:00 and 14:00 IST to the internal alert members
(Settings → WhatsApp), and to the owner number on the 14:00 one, while today's
black-seed or white-pappu market price is still missing. It stops as soon as
both are in.

Until this template is approved, the reminder goes out on the already-approved
`inbound_erp_alert` template (message_id 33710) as one line of text, so it
works from day one.

## Submit in the Fast2SMS panel

| Field | Value |
|---|---|
| Template name | `rvp_market_price_reminder` |
| Category | **Utility** (an internal operational request, not marketing) |
| Language | English |
| Header | **Text:** `Daily Market Price` (no variable) |
| Footer | `RVP Industries · automated ERP reminder` |
| Buttons | **Quick reply:** `Same as yesterday` |

**Body** (copy exactly; WhatsApp bold is a single asterisk):

```
*Market price needed – {{1}}*
{{2}}

Today's rate is still pending for: *{{3}}*

Last recorded rates:
• Black seed: *{{4}}*
• White pappu (ex-factory): *{{5}}*

Please reply to this message with today's rate in rupees per kg, for example:
BS 28.50 WP 46.25

To quote a delivery destination, add it after the pappu rate:
WP 46.25 BARSHI 47.50 SURAT 48.80

If nothing has changed since the last rates, tap *Same as yesterday* below.

Next reminder: {{6}}. You can also enter the rates in the RVP ERP under Purchases → Market Prices.
```

**Variables** - the ERP fills them in this order (keep it):

| # | Meaning | Sample for Meta review |
|---|---|---|
| `{{1}}` | Today's date | `30-Nov-2026` |
| `{{2}}` | Which reminder this is | `Reminder 2 of 4` |
| `{{3}}` | What is still missing | `Black seed & White pappu` |
| `{{4}}` | Last black-seed rate and its date | `₹28.40 on 29-Nov` |
| `{{5}}` | Last white-pappu ex-factory rate and its date | `₹46.10 on 29-Nov` |
| `{{6}}` | When the next reminder comes | `1:00 PM if still pending` |

On the last (2 PM) reminder `{{6}}` reads `none today - this is the last one`;
on a manual "Remind now" `{{2}}` reads `Manual reminder`. When a price has never
been entered, `{{4}}`/`{{5}}` read `not recorded yet`.

### Why it is built this way (Meta review notes)

- No variable at the very start or end of the body, and none in the header -
  both are common rejection reasons.
- Every variable sits inside a full sentence with fixed text around it.
- Category Utility: it asks the business's own staff for operational data. Do
  not add promotional wording, or Meta re-categorises it as Marketing.
- The quick-reply button is plain text, not a URL, so no domain verification is needed.

## Status

Submitted 2026-11-30 in Fast2SMS as **`mpprice`** on +917207146094, message_id
**48983** (built into the code as the default - no Render variable needed).
While Meta has not approved it, each send on it fails and the reminder is
re-sent on `inbound_erp_alert` instead, so reminders never stop. Once approved
it is used automatically. To point at a different template later, set
`FAST2SMS_TMPL_MARKET_PRICE_REMINDER` in Render (the 5-digit message_id, never
the 16-digit Meta id).

## Replies

An internal member (alert list, owner number) can reply in any of these forms:

- `BS 28.5 WP 46.25`, `Black seed 28.50, pappu 46.25`, `bs ₹28`, `wp 4625`
  (a figure of 1000+ is read as ₹/quintal ÷ 100).
- Tap **Same as yesterday** (or type `SAME` / `no change`): whatever is still
  missing today is saved at its last recorded rate.
- A price that moves more than 5% from the last one is held until someone
  replies `YES`.

Each reply is confirmed back with the saved rates, the pappu rate at every
destination, today's crushing margin and any unfixed-contract exposure. Replies
are free-form within the 24-hour window the member's own message opens.

## Pappu by destination

The white-pappu price typed or replied is the **ex-factory** rate (at our
gate). Every transporter lane (Transports → Full lorry ₹) gets a calculated
rate: ex-factory + freight (full-lorry ₹ ÷ 35 t) + its usual premium, learned
from our pappu sale orders. Only exceptions need typing, in the same reply:
`WP 46.25 BARSHI 47.50 SURAT 48.80`. A destination is only read when the
message also says WP / pappu. Old spellings (Nagar, Ahmednagar, Barshi - 1)
fold onto their lane.
