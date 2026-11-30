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

Please reply to this message in this format (rupees per kg):
BS 92.50 WP 128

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
`BS 92.5 WP 128`, `Black seed 92.50, pappu 128`, `bs ₹92`, `wp 12800`
(read as ₹/quintal ÷ 100). A price that moves more than 5% from the last one is
held until someone replies `YES`. Replies are free-form within the 24-hour
window that the member's own message opens.
