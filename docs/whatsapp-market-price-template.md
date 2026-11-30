# WhatsApp template: daily market price reminder

Sent at 11:00, 12:00, 13:00 and 14:00 IST to the internal alert members
(Settings → WhatsApp), and to the owner number on the 14:00 one, while today's
black-seed or white-pappu market price is still missing. It stops as soon as
both are in.

Until this template is approved, the reminder goes out on the already-approved
`inbound_erp_alert` template (message_id 33710) as one line of text, so it
works from day one.

## Submit in the Fast2SMS panel

- **Name:** `rvp_market_price_reminder`
- **Category:** Utility
- **Language:** English
- **Header:** none

**Body**

```
Market price reminder ({{3}})

Today's ({{1}}) market price is not entered yet for: *{{2}}*

Please reply to this message in this format (rupees per kg, pappu ex-factory):
BS 38.50 WP 48
To quote a destination, add it: WP 48 BARSHI 50

You can also enter it in the RVP ERP under Purchases → Market Prices.
```

Sample values: `{{1}}` = `30-Nov-2026`, `{{2}}` = `Black seed & White pappu`,
`{{3}}` = `Reminder 2 of 4`.

## After approval

Put the small Fast2SMS **message_id** (5 digits, not the 16-digit Meta id) in
Render as `FAST2SMS_TMPL_MARKET_PRICE_REMINDER`. The Market Prices page then
stops showing "Using alert template".

## Replies

An internal member (alert list, owner number) can reply in any of these forms:
`BS 38.5 WP 48`, `Black seed 38.50, pappu 48`, `bs ₹38`, `wp 4800`
(read as ₹/quintal ÷ 100). A price that moves more than 5% from the last one is
held until someone replies `YES`. Replies are free-form within the 24-hour
window that the member's own message opens.

## Pappu by destination

The white-pappu price typed or replied is the **ex-factory** rate (at our
gate). Every delivery destination in Settings → Freight gets a calculated rate:
ex-factory + freight to it + its usual premium, learned from our pappu sale
orders. Only exceptions need typing, in the same reply:
`WP 48 BARSHI 49.5 SURAT 51`. A destination is only read when the message also
says WP / pappu. The confirmation lists every destination we sell to, best
after freight first.
