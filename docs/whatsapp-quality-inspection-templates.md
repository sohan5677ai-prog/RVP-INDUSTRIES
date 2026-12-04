# WhatsApp templates: black-seed quality inspection (Fast2SMS)

Four templates, all **Utility**. Create them in Fast2SMS → WhatsApp →
Templates on the shared KNM number. Variables are numbered `{{1}}, {{2}}…`
in the body; a **dynamic URL button** has its own `{{1}}` (Meta counts button
variables separately from the body).

When a template is approved, put its Fast2SMS **message id** in Render's
environment (or send it to me and I'll put it in the code):

| Template | Env variable on Render |
|---|---|
| `rvp_qc_upload_link` | `FAST2SMS_TMPL_QC_UPLOAD_LINK` |
| `rvp_qc_owner_review` | `FAST2SMS_TMPL_QC_OWNER_REVIEW` |
| `rvp_qc_report_doc` | `FAST2SMS_TMPL_QC_REPORT_PHOTO` |
| `rvp_qc_report_video` | `FAST2SMS_TMPL_QC_REPORT_VIDEO` |

The code fills the variables in exactly the order below - keep the order.
If you already submitted the older versions (with "total bags" / "wet bags"),
delete those and submit these instead: the variable counts changed.

---

## 1. `rvp_qc_upload_link` - to Bikash & team

Sent when a loaded lorry is weighed in (auto-start), when the office creates
an inspection, on "New link" / "Ask for re-shoot", and again every 24 h until
submitted (max 3 times).

- Category: **Utility** · Language: **Hindi** · Header: **none**
- Body:

  ```
  गाड़ी {{1}} (PO {{2}}) की उतराई की गुणवत्ता जांच करनी है।
  उतराई के समय नीचे बटन दबाकर 2-4 फ़ोटो, वीडियो और रेटिंग भेजें।
  यह लिंक 24 घंटे चलेगा।
  ```

  | Var | Sample |
  |---|---|
  | {{1}} | AP39UX9108 |
  | {{2}} | URP/154/26-27 |

- Footer (optional): `RVP Industries`
- Button: **Visit website** · Text: `जांच खोलें` · URL type: **Dynamic**
  - URL: `https://www.rvpindustries.co.in/qc/{{1}}`
  - Button sample: `Xk3v9QbE2mPq7LrT0aWc1dYh`

## 2. `rvp_qc_owner_review` - to owners (Settings → alert recipients)

Sent when Bikash submits. The image is the draft report card (grade, photos,
ratings) the server makes automatically.

- Category: **Utility** · Language: **English** · Header: **Image**
  (sample: any lorry/seed photo, JPG)
- Body:

  ```
  Quality check submitted for lorry {{1}} from {{2}}.
  Grade {{3}} (score {{4}}/100). Bags with damage or holes: {{5}}.
  Please review and approve.
  ```

  | Var | Sample |
  |---|---|
  | {{1}} | AP39UX9108 |
  | {{2}} | RAMAKRISHNA |
  | {{3}} | B |
  | {{4}} | 74 |
  | {{5}} | 12 |

- Button: **Visit website** · Text: `Review` · URL type: **Dynamic**
  - URL: `https://www.rvpindustries.co.in/quality-inspections?open={{1}}`
  - Button sample: `cmx4o9s3w01bbe12g23phfqk8`

## 3. `rvp_qc_report_doc` - to the party (PDF of all photos)

Sent on "Send to party" after approval. The PDF is in the same style as the
purchase statement / party ledger: RVP letterhead, then the party, lorry and
grade; every parameter with its reading, which way is better and the
resulting quality; damaged bags and the deduction; remarks; signature and
seal. The following page(s) carry every photo the owner ticked, four per
page, whole, with the lorry/time stamp visible.

- Category: **Utility** · Language: **English** · Header: **Document**
  (sample: upload `docs/sample-quality-report.pdf` - a realistic sample with
  your letterhead; it stays on your computer, it is not committed)
- Body:

  ```
  Dear {{1}},
  Quality report for your lorry {{2}} (PO {{3}}), unloaded at RVP Industries on {{4}}:
  Grade {{5}} (score {{6}}/100)
  Bags with damage or holes: {{7}}
  Deduction: {{8}}
  Remarks: {{9}}
  All photos are in the attached PDF.
  ```

  | Var | Sample |
  |---|---|
  | {{1}} | Sri Lakshmi Traders |
  | {{2}} | AP39UX9108 |
  | {{3}} | URP/154/26-27 |
  | {{4}} | 01-12-2026 |
  | {{5}} | B |
  | {{6}} | 74 |
  | {{7}} | 12 |
  | {{8}} | 300 kg (Rs 8,400) |
  | {{9}} | 12 bags torn at the mouth near the tail gate |

- Button: **Visit website** · Text: `View photos & videos` · URL type: **Dynamic**
  - URL: `https://www.rvpindustries.co.in/qr/{{1}}`
  - Button sample: `Xk3v9QbE2mPq7LrT0aWc1dYh`

## 4. `rvp_qc_report_video` - to the party (one per video)

Sent right after #3, once for each approved video (up to 2). WhatsApp accepts
MP4 up to 16 MB; anything else stays in the gallery link from #3.

- Category: **Utility** · Language: **English** · Header: **Video**
  (sample: any short MP4)
- Body:

  ```
  Unloading video of your lorry {{1}} (PO {{2}}), recorded at RVP Industries on {{3}}.
  ```

  | Var | Sample |
  |---|---|
  | {{1}} | AP39UX9108 |
  | {{2}} | URP/154/26-27 |
  | {{3}} | 01-12-2026 |

- No button.

---

### Notes for submission

- Keep "Deduction" and "Remarks" as variables. When there is none, the app
  sends "None" / "-", so the fixed wording never says something untrue.
- Meta can reject templates that read like marketing; these are Utility
  (transactional) - do not add offers or greetings beyond "Dear".
- Template #1 is in Hindi, which the hamali team reads. The checklist page
  itself offers Hindi, Bhojpuri and English. If you prefer the WhatsApp message
  in Bhojpuri, submit this body instead (Language: Hindi - Meta has no
  Bhojpuri option; the text is what matters):

  ```
  गाड़ी {{1}} (PO {{2}}) के उतराई के गुणवत्ता जाँच करे के बा।
  उतराई के बेरा नीचे बटन दबा के 2-4 फोटो, वीडियो आ रेटिंग भेजीं।
  ई लिंक 24 घंटा चली।
  ```
