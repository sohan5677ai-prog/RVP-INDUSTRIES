# WhatsApp template: fixed-price sale (husk) contracts

Two Utility templates, no header, to submit on the shared KNM number. Until each
is approved and its 5-digit Fast2SMS **message_id** is added to
`DEFAULT_TEMPLATE_IDS` in `server/src/services/whatsapp.service.ts` (or set as
`FAST2SMS_TMPL_<KEY>` on Render), sends are logged as SKIPPED and nothing else
breaks.

## rvp_sale_contract_booked → `SALE_CONTRACT_BOOKED` (10 variables)

The booking confirmation. Sent to the buyer (plus the office copy) the moment the
contract is saved, and from the "Send confirmation" button on an active contract.

**Header: DOCUMENT** (the contract PDF, attached automatically - submit with a
sample PDF). Every other template in this file has no header.

```
Dear {{1}},

We confirm sale contract {{2}} dated {{3}} for {{4}}.

Total quantity: {{5}} MT
Monthly quantity: {{6}} MT, starting {{7}}
Rate: Rs {{8}} per kg ({{9}})
Payment: {{10}}

Any quantity not lifted in a month carries forward to the next month.

- RVP Industries
```

| Var | Value | Example |
|---|---|---|
| 1 | Buyer name | Balaji Feeds |
| 2 | Contract no | HSC/02/26-27 |
| 3 | Deal date | 29-Nov-2026 |
| 4 | Product | Husk |
| 5 | Total quantity, MT (bare number) | 600.000 |
| 6 | Monthly quantity, MT (bare number) | 50.000 |
| 7 | First month of supply | December 2026 |
| 8 | Rate (bare number) | 7.50 |
| 9 | Price basis + GST | ex-factory, your lorry, GST extra / delivered, freight included, no GST |
| 10 | Payment terms | within 15 days of each invoice / on receipt of each invoice |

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
