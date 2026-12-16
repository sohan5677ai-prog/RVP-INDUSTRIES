# WhatsApp template: Cut Bill

Utility template with a **Document** header on the shared KNM number
(+917207146094). Submitted 2026-12-12 as `cut_bill`, Fast2SMS message_id
**52470**, checked in as `CUT_BILL` in `DEFAULT_TEMPLATE_IDS`
(`server/src/services/whatsapp.service.ts`). Until Meta approves it the
provider refuses the send and it is logged FAILED. Leave
`FAST2SMS_TMPL_CUT_BILL` unset on Render.

## cut_bill → `CUT_BILL` (Document header + 8 variables)

Sent to the **driver phone** on the Cut Bill form, and to the **party phone**
when **Send WhatsApp to party** is switched on (off by default):

- automatically, right after **Invoice only** or **Invoice + E-Way Bill**
  (if the E-Way Bill fails, nothing goes until a retry makes it),
- with **Invoice + E-Way Bill + APMC**, once the permit PDF has arrived, and
- again from the green WhatsApp button on the bill's row, where both numbers
  can be changed (and are saved on the bill).

Header: **Document**. One PDF: the cut bill invoice, then the inward
E-Way Bill when one is active, then the APMC permit when one is made. File name `Purchase-Bill-<no>-<FY>.pdf`.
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
