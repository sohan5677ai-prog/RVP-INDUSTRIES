# WhatsApp template: fixed-price sale (husk) contracts

One Utility template, no header, to submit on the shared KNM number. Until it is
approved and its 5-digit Fast2SMS **message_id** is added to
`DEFAULT_TEMPLATE_IDS` in `server/src/services/whatsapp.service.ts` (or set as
`FAST2SMS_TMPL_SALE_CONTRACT_MONTHLY` on Render), sends are logged as SKIPPED
and nothing else breaks.

## rvp_sale_contract_month → `SALE_CONTRACT_MONTHLY` (7 variables)

Sent once per contract at the start of each month (09:45 IST, when
`WHATSAPP_CRON_ENABLED=true`), and from the "Send month's quantity" button on
the Sale Contracts page.

```
Dear {{1}},

Contract {{2}} ({{3}}) - quantity to lift in {{4}}: {{5}} MT.
This includes any balance carried forward from earlier months.

Lifted so far: {{6}} MT
Contract balance: {{7}} MT

Please plan your lorries accordingly.

- RVP Industries
```

| Var | Value |
|---|---|
| 1 | Buyer name |
| 2 | Contract no, e.g. HSC/01/26-27 |
| 3 | Product, e.g. Husk |
| 4 | Month, e.g. December 2026 |
| 5 | Quantity still to lift this month, MT (bare number) |
| 6 | Lifted under the contract so far, MT |
| 7 | Contract balance still to lift, MT |
