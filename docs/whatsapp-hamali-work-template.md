# WhatsApp template: Hamali daily work update (owner)

Utility template, no header, **approved** on the shared KNM number
(+917207146094) as `hamali_work_done_report`, Fast2SMS message_id **52226**
(in `DEFAULT_TEMPLATE_IDS`, `server/src/services/whatsapp.service.ts`).

## hamali_work_done_report → `HAMALI_WORK_UPDATE` (4 variables + dynamic Approve button)

Sent to the owners (Settings alert list; the button variable is the 5th and last value). The crew usually enters several
lines in a row on the bay QR page, so the message is **debounced**: it goes
out once, 3 minutes after the crew's last entry, summing the whole burst.

```
Hamali crew has submitted their daily work.

Work date: {{1}}
Entered by: {{2}}
Entries: {{3}}
Work done: {{4}}

Please review and approve so it is booked on the Hamali Report.
```

| Var | Value | Example |
|---|---|---|
| 1 | Work date, or range | 10-12 |
| 2 | Crew member name(s) | Bikash |
| 3 | Number of entries | 4 |
| 4 | Total per work type, one line, comma separated | Bag Cutting (A) 450 bags, Pappu Net 300 bags |

Meta drops a variable that contains a newline, so {{4}} is a single line.

Button: **Visit website** · Text: `Approve` · URL type: **Dynamic**
URL: `https://www.rvpindustries.co.in/hamali-approve/{{1}}`
Button sample: `1765400000-1765400900-0123456789abcdef01234567`

One press opens a small page that approves exactly the entries this alert
summarised, each at the rate last charged for that work type (no login; the
signed token is the authorisation, valid 14 days). Entries with no usual rate
(e.g. TPS Brokens Packing the first time) stay pending for the app: Accounts →
Hamali Ledger → Crew entries. Pressing twice is harmless. Approving books the
Manual Hamali cost on the Hamali Report.

Category: Utility.
