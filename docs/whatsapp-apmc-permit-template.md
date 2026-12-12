# WhatsApp template: APMC permit to the driver

One new Utility template with a **Document** header, to submit on the shared
KNM number. Until it is approved and its 5-digit Fast2SMS **Message ID** is set
as `FAST2SMS_TMPL_APMC_PERMIT` on Render, sends are logged as SKIPPED and the
WhatsApp button on the APMC Permit page says "Not sent".

## rvp_apmc_permit -> `APMC_PERMIT` (Document header + 5 variables)

Sent from the WhatsApp button on a permit's row, to the driver's mobile (it can
be changed before sending). For the sample upload, attach any permit PDF.

```
Dear {{1}},

Please find attached the APMC permit for your lorry {{2}}.

Permit No: {{3}}
Loading from: {{4}}
Valid until: {{5}}

Please keep this permit with the lorry and show it at the check post. Reach our factory before it expires.

Thank you,
RVP Industries
```

| Var | Value | Example |
|---|---|---|
| 1 | Driver or transporter | Ramesh |
| 2 | Vehicle number | AP39UX9108 |
| 3 | Permit number | 20202120 |
| 4 | Loading town | Chintamani |
| 5 | Valid until (Indian time) | 12-12-2026 02:27 PM |
