# WhatsApp templates: unfixed-price contracts

Two Utility templates, no header, to submit on the shared KNM number
(+917207146094). Until each is approved and its Fast2SMS **message_id** is
added to `DEFAULT_TEMPLATE_IDS` in `server/src/services/whatsapp.service.ts`
(or set as `FAST2SMS_TMPL_<KEY>` on Render), sends are logged as SKIPPED and
nothing else breaks.

Use the 5-digit Fast2SMS Message ID, never the 15-digit Meta Template ID.

## rvp_unfixed_fixed → `UNFIXED_PRICE_FIXED` (7 variables)

Sent to the party (plus the office copy) when the price is fixed, and from the
"Send statement" button.

```
Dear {{1}},

The price for your unfixed contract {{2}} has been fixed at Rs {{3}} per kg.

Quantity: {{4}} MT
Total value: Rs {{5}}
Paid so far: Rs {{6}}
Balance payable: Rs {{7}}

- RVP Industries
```

| Var | Value |
|---|---|
| 1 | Party name |
| 2 | Contract no, e.g. UFX/01/26-27 |
| 3 | Final rate (bare number - the body already says "Rs … per kg") |
| 4 | Quantity in MT (bare number) |
| 5 | Total contract value |
| 6 | Paid so far |
| 7 | Balance payable |

## rvp_unfixed_deadline → `UNFIXED_DEADLINE_REMINDER` (5 variables)

Sent 30, 7 and 1 day(s) before the fix deadline and on the day itself, at 09:30
IST, when `WHATSAPP_CRON_ENABLED=true`.

```
Dear {{1}},

Reminder: the price-fix deadline for your unfixed contract {{2}} is {{3}} ({{4}} days left).
Quantity delivered: {{5}} MT.

If the price is not fixed by then, it will be settled at the market rate on the deadline date.

- RVP Industries
```

| Var | Value |
|---|---|
| 1 | Party name |
| 2 | Contract no |
| 3 | Deadline date |
| 4 | Days left (0 on the day) |
| 5 | Quantity delivered in MT |
