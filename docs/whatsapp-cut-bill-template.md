# WhatsApp template: Cut Bill

One new Utility template with a **Document** header, to submit on the shared
KNM number (+917207146094). Until it is approved and its Fast2SMS
**message_id** is set as `FAST2SMS_TMPL_CUT_BILL` on Render (or added to
`DEFAULT_TEMPLATE_IDS` in `server/src/services/whatsapp.service.ts`), sends are
logged as SKIPPED and the row's WhatsApp button says "Not sent".

Use the 5-digit Fast2SMS Message ID, never the 15-digit Meta Template ID.

## rvp_cut_bill → `CUT_BILL` (Document header + 8 variables)

Sent to the **WhatsApp number** typed on the Cut Bill form:

- automatically, right after **Invoice only** or **Invoice + E-Way Bill**
  (only when a number is filled in), and
- again from the green WhatsApp button on the bill's row. It asks for the
  number, and a changed number is saved on the bill. Use it after raising the
  E-Way Bill later, so the farmer/driver gets the EWB too.

Header: **Document**. The cut bill invoice PDF, with the inward E-Way Bill
added as a second page when one is active. File name `Cut-Bill-<no>-<FY>.pdf`.
For the sample upload in the Fast2SMS panel, print any cut bill and attach the PDF.

```
Dear {{1}},

Please find attached RVP Industries' purchase bill for your tamarind seed.

Bill No: {{2}}
Date: {{3}}
Weight: {{4}} kg
Rate: Rs {{5}} /kg
Amount: Rs {{6}}
Vehicle: {{7}}
E-Way Bill: {{8}}

Please keep this bill and the E-Way Bill with the lorry until it reaches our factory.

Thank you,
RVP Industries
```

| Var | Value | Example |
|---|---|---|
| 1 | Farmer name | Ramappa |
| 2 | Bill number | 134 |
| 3 | Bill date | 10-12-2026 |
| 4 | Weight in kg | 12,450 |
| 5 | Rate per kg | 38.50 |
| 6 | Bill amount | 4,79,325.00 |
| 7 | Vehicle number | AP03TB4521 |
| 8 | E-Way Bill number, or "Not raised yet" | 381012345678 |

The labels "kg", "Rs" and "/kg" are fixed text in the body, so the variables
carry bare numbers. Every variable is filled (a missing vehicle sends "-"):
Meta rejects a send with an empty variable.

Category: Utility (a transactional document about the farmer's own sale to RVP).

The office copy goes out on the same template to the usual internal numbers.
