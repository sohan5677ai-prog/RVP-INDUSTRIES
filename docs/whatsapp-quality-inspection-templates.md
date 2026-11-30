# WhatsApp templates: black-seed quality inspection

Submit these four on Fast2SMS (shared KNM WABA) **now**: Meta approval takes
days, and Phase 2 (sending to the party) is blocked on them. Phase 1 works
without any of them (the owner page opens WhatsApp with the link pre-filled).

All are **Utility** category, language **English** (add `hi` copies later if
you want Hindi for the hamali team). Variables are `{{1}}`, `{{2}}`, ... in
order. URL buttons use a **dynamic suffix**: the base URL is fixed at
submission and `{{1}}` is the per-message token.

---

## 1. `rvp_qc_upload_link` (to Bikash & team)

- Header: none
- Body:

  ```
  Quality check needed for lorry {{1}} ({{2}}).
  Please upload photos, the unloading video and ratings while unloading.
  The link is valid for 24 hours.
  ```

  | Var | Example |
  |---|---|
  | {{1}} | AP03 TX 1234 |
  | {{2}} | DCS/04/26-27 |

- Button: **Visit website**, label `Open checklist`, URL
  `https://www.rvpindustries.co.in/qc/{{1}}`, sample suffix `Xk3v9QbE2mPq7LrT0aWc1dYh`

## 2. `rvp_qc_owner_review` (to owners)

- Header: **Image** (the report card; sample: any lorry photo)
- Body:

  ```
  Quality inspection submitted for lorry {{1}} from {{2}}.
  Grade {{3}} (score {{4}}/100). Bags: {{5}} total, {{6}} damaged, {{7}} wet.
  Please review and approve.
  ```

  | Var | Example |
  |---|---|
  | {{1}} | AP03 TX 1234 |
  | {{2}} | Sri Lakshmi Traders |
  | {{3}} | B |
  | {{4}} | 74 |
  | {{5}} | 420 |
  | {{6}} | 12 |
  | {{7}} | 3 |

- Button: **Visit website**, label `Review`, URL
  `https://www.rvpindustries.co.in/quality-inspections?open={{1}}`, sample suffix `clx1abc2def3`

## 3. `rvp_qc_report_photo` (to the party)

- Header: **Image** (the Quality Report Card: photo grid, rating bars, grade)
- Body:

  ```
  Dear {{1}},
  Quality report for your lorry {{2}} against PO {{3}}, unloaded on {{4}} at RVP Industries:
  Grade {{5}} (score {{6}}/100)
  Bags: {{7}} total, {{8}} damaged/holed, {{9}} wet
  Deduction: {{10}}
  Remarks: {{11}}
  Full photos and videos are in the link below.
  ```

  | Var | Example |
  |---|---|
  | {{1}} | Sri Lakshmi Traders |
  | {{2}} | AP03 TX 1234 |
  | {{3}} | DCS/04/26-27 |
  | {{4}} | 01-Dec-2026 |
  | {{5}} | B |
  | {{6}} | 74 |
  | {{7}} | 420 |
  | {{8}} | 12 |
  | {{9}} | 3 |
  | {{10}} | 540 kg (Rs 48,600) |
  | {{11}} | 12 bags torn at the mouth, 3 bags wet at the bottom layer |

- Button: **Visit website**, label `View photos & videos`, URL
  `https://www.rvpindustries.co.in/qr/{{1}}`, sample suffix `Xk3v9QbE2mPq7LrT0aWc1dYh`

## 4. `rvp_qc_report_video` (to the party, right after #3)

- Header: **Video** (MP4/H.264, max 16 MB; sample: any short MP4)
- Body:

  ```
  Unloading video for lorry {{1}} (PO {{2}}), recorded at RVP Industries on {{3}}.
  ```

  | Var | Example |
  |---|---|
  | {{1}} | AP03 TX 1234 |
  | {{2}} | DCS/04/26-27 |
  | {{3}} | 01-Dec-2026 |

- No button.

---

### Notes for submission

- Keep "Deduction" and "Remarks" as variables, not fixed text. Meta rejects
  utility templates whose body reads as a negotiation, and a fixed "Deduction"
  line also can't say "None".
- If a recording comes out as WebM (older Android), template #4 can't carry
  it. Phase 2 then skips #4 and the gallery link in #3 covers the video.
- After approval, put the template IDs into Settings → WhatsApp like the
  other templates.
