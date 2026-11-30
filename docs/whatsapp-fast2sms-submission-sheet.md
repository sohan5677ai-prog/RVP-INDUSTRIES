# Fast2SMS template submission sheet

Five templates for the shared KNM number (+917207146094). All: **Category Utility · Language English**.
`*text*` is WhatsApp bold. After approval, put the 5-digit Fast2SMS **message_id**
into `DEFAULT_TEMPLATE_IDS` in `server/src/services/whatsapp.service.ts`.

| # | Template name | Header | Vars | Code status |
|---|---|---|---|---|
| 1 | `rvp_sale_contract_booked` | Document | 10 | Wired: `SALE_CONTRACT_BOOKED` |
| 2 | `rvp_unfixed_booked` | Document | 8 | Wired: `UNFIXED_CONTRACT_BOOKED` |
| 3 | `rvp_sale_contract_month` | None | 7 | Wired: `SALE_CONTRACT_MONTHLY` |
| 4 | `rvp_transport_code_sheet` | Document | 4 | Not wired yet |
| 5 | `rvp_gst_note` | Document | 9 | Not wired yet |

## 1. rvp_sale_contract_booked (Header: Document)

```
Dear {{1}},

We confirm sale contract *{{2}}* dated {{3}} for *{{4}}*.

*Total quantity:* {{5}} MT
*Monthly quantity:* {{6}} MT, starting {{7}}
*Rate:* Rs {{8}} per kg ({{9}})
*Payment:* {{10}}

Any quantity not lifted in a month carries forward to the next month. The signed contract is attached.

*RVP INDUSTRIES*
*PUNGANUR*
```

```
Balaji Feeds
HSC/02/26-27
29-Nov-2026
Husk
600.000
50.000
December 2026
7.50
ex-factory, your lorry, GST extra
within 15 days of each invoice
```

## 2. rvp_unfixed_booked (Header: Document)

```
Dear {{1}},

We confirm your unfixed-price contract *{{2}}* dated {{3}}.

*Quantity:* {{4}} MT
*Base rate:* Rs {{5}} per kg ({{6}})
*Advance before price fixing:* {{7}}
*Price-fix deadline:* {{8}}

The final rate will be the rate you fix, and *never below the base rate*. If the price is not fixed by the deadline, it will be settled at the market rate on that date. The contract is attached.

*RVP INDUSTRIES*
*PUNGANUR*
```

```
Sri Lakshmi Traders
UFX/03/26-27
29-Nov-2026
100.000
108
ex your premises, freight ours
80% of the value at the base rate
31-Mar-2027
```

## 3. rvp_sale_contract_month (Header: None)

```
Dear {{1}},

Contract *{{2}}* ({{3}}) - quantity to lift in *{{4}}*: *{{5}} MT*.
This includes any balance carried forward from earlier months.

*Lifted so far:* {{6}} MT
*Contract balance:* {{7}} MT

Please plan your lorries accordingly.

*RVP INDUSTRIES*
*PUNGANUR*
```

```
Balaji Feeds
HSC/02/26-27
Husk
December 2026
50.000
100.000
500.000
```

## 4. rvp_transport_code_sheet (Header: Document)

```
Dear {{1}},

Please find attached the *loading code sheet* for *{{2}}*.

*Total lorries:* {{3}}
*Total load:* {{4}} MT

Kindly arrange the vehicles as per the codes in the sheet and confirm.

*RVP INDUSTRIES*
*PUNGANUR*
```

```
Sree Madhupuri Transport
01-Dec-2026 to 07-Dec-2026
12
420
```

## 5. rvp_gst_note (Header: Document)

```
Dear {{1}},

We have issued *{{2}} No. {{3}}* dated {{4}}.

*Against invoice:* {{5}}
*Reason:* {{6}}
*Taxable value:* Rs {{7}}
*GST:* Rs {{8}}
*Total:* Rs {{9}}

The e-invoice copy is attached for your records.

*RVP INDUSTRIES*
*PUNGANUR*
```

```
Balaji Feeds
Credit Note
RVP/CN/04/26-27
29-Nov-2026
RVP/112/26-27
Weight shortage at delivery
12,500
625
13,125
```
