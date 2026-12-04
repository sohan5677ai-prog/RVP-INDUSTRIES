# WhatsApp templates: black-seed quality inspection (Fast2SMS)

All **Utility**. Create them in Fast2SMS → WhatsApp → Templates on the shared
KNM number. Variables are numbered `{{1}}, {{2}}…` in the body; a **dynamic URL
button** has its own `{{1}}` (Meta counts button variables separately from the
body).

**Each WhatsApp template header carries exactly one media file** - one image,
OR one video, OR one document. WhatsApp has no photo album for template
messages. So all the inspection photos are tiled into **one collage image**
(template #1, one message); videos cannot be tiled, so each video goes on its
own template (#2, one message per video).

The owner-review flow and the party-send flow are **4 templates**:

| # | Template | Goes to | Header | Env variable on Render |
|---|---|---|---|---|
| 1 | `rvp_qc_owner_photo`  | owners | Image (collage of all photos) | `FAST2SMS_TMPL_QC_OWNER_PHOTO` |
| 2 | `rvp_qc_owner_video`  | owners | Video (one per video) | `FAST2SMS_TMPL_QC_OWNER_VIDEO` |
| 3 | `rvp_qc_report_doc`   | the party | Document (report PDF) | `FAST2SMS_TMPL_QC_REPORT_PHOTO` |
| 4 | `rvp_qc_report_video` | the party | Video (one per video) | `FAST2SMS_TMPL_QC_REPORT_VIDEO` |

The party gets, on "Send to party", in this order: the PDF report (#3), then
one message per video (#4). No photo collage goes to the party - the photos are
inside the PDF report.

Plus one standing template that is **not** part of this set and is unchanged:
`rvp_qc_upload_link` (`FAST2SMS_TMPL_QC_UPLOAD_LINK`) - the Hindi/Bhojpuri link
sent to Bikash & team to open the check (section 5 below).

When a template is approved, put its Fast2SMS **message id** in Render's
environment (or send it to me and I'll put it in the code). The code fills the
variables in exactly the order below - keep the order.

> Replaces the old `rvp_qc_owner_review` card template. Same idea - one image
> to the owner - but the image is now a plain collage of the actual ticked
> photos (2x2 for four), not the designed grade/ratings card. If you submitted
> the card version you can keep or delete it; the body vars are the same five.

---

## 1. `rvp_qc_owner_photo` - to owners (one collage image)

Sent once when Bikash submits. The image is **all the ticked photos tiled into
one picture** (2x2 for four photos). The owner reviews it and then approves,
asks for a re-shoot, or sends to the party.

- Category: **Utility** · Language: **English** · Header: **Image**
  (sample: any lorry/seed photo, JPG)
- Body:

  ```
  Quality check submitted for lorry *{{1}}* from *{{2}}*.

  Neatness: *{{3}}*/100
  Holes / damage: *{{4}}*/100
  Dust: *{{5}}*/100

  Overall grade: *{{6}}* — score *{{7}}*/100
  Bags with damage or holes: *{{8}}*

  Please review, then approve or ask for a re-shoot.
  ```

  | Var | Sample |
  |---|---|
  | {{1}} | AP39UX9108 |
  | {{2}} | RAMAKRISHNA |
  | {{3}} | 82 |
  | {{4}} | 70 |
  | {{5}} | 65 |
  | {{6}} | B |
  | {{7}} | 74 |
  | {{8}} | 12 |

- Button: **Visit website** · Text: `Review` · URL type: **Dynamic**
  - URL: `https://www.rvpindustries.co.in/quality-inspections?open={{1}}`
  - Button sample: `cmx4o9s3w01bbe12g23phfqk8`

## 2. `rvp_qc_owner_video` - to owners (one message per video)

Sent right after the photos, **once for each video** (0-2).

- Category: **Utility** · Language: **English** · Header: **Video**
  (sample: any short MP4)
- Body:

  ```
  Unloading video for lorry *{{1}}* from *{{2}}* (quality check).
  Video *{{3}}* of *{{4}}*. Please review, then approve or ask for a re-shoot.
  ```

  | Var | Sample |
  |---|---|
  | {{1}} | AP39UX9108 |
  | {{2}} | RAMAKRISHNA |
  | {{3}} | 1 |
  | {{4}} | 2 |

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
  Dear *{{1}}*,
  Greetings from RVP Industries, Punganur.

  Thank you for your supply. Please find below the quality assessment of your consignment unloaded at our mill.

  Lorry: *{{2}}*
  PO: *{{3}}*
  Unloaded on: *{{4}}*

  Overall grade: *{{5}}* — quality score *{{6}}*/100
  Bags with damage or holes: *{{7}}*
  Quality deduction: *{{8}}*
  Remarks: *{{9}}*

  The attached PDF carries the full parameter-wise readings, the resulting quality for each, and the photos taken at unloading. For any clarification, please reply to this message.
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

- Footer: `RVP Industries, Punganur`
- Button: **Visit website** · Text: `View photos & videos` · URL type: **Dynamic**
  - URL: `https://www.rvpindustries.co.in/qr/{{1}}`
  - Button sample: `Xk3v9QbE2mPq7LrT0aWc1dYh`

## 4. `rvp_qc_report_video` - to the party (one per video)

Sent right after the PDF (#3), once for each approved video (up to 2).
WhatsApp accepts MP4 up to 16 MB; anything else stays in the gallery link.

- Category: **Utility** · Language: **English** · Header: **Video**
  (sample: any short MP4)
- Body:

  ```
  Dear *{{1}}*,
  Greetings from RVP Industries, Punganur.

  Unloading video of your consignment, shared along with your quality report:

  Lorry: *{{2}}*
  PO: *{{3}}*
  Recorded on: *{{4}}*

  This lets you see exactly how your consignment arrived at our mill.
  ```

  | Var | Sample |
  |---|---|
  | {{1}} | Sri Lakshmi Traders |
  | {{2}} | AP39UX9108 |
  | {{3}} | URP/154/26-27 |
  | {{4}} | 01-12-2026 |

- Footer: `RVP Industries, Punganur`
- No button.

---

## 5. `rvp_qc_upload_link` - to Bikash & team (standing template, not part of the set)

Sent when a loaded lorry is weighed in (auto-start), when the office creates
an inspection, on "New link" / "Ask for re-shoot", and again every 24 h until
submitted (max 3 times).

- Category: **Utility** · Language: **Hindi** · Header: **none**
- Body:

  ```
  गाड़ी *{{1}}* (PO *{{2}}*) की उतराई की गुणवत्ता जांच करनी है।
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

---

### Notes for submission

- Keep "Deduction" and "Remarks" as variables. When there is none, the app
  sends "None" / "-", so the fixed wording never says something untrue.
- Meta can reject templates that read like marketing; these are Utility
  (transactional) - do not add offers or greetings beyond "Dear".
- Template #5 (the upload link) is in Hindi, which the hamali team reads. The checklist page
  itself offers Hindi, Bhojpuri and English. If you prefer the WhatsApp message
  in Bhojpuri, submit this body instead (Language: Hindi - Meta has no
  Bhojpuri option; the text is what matters):

  ```
  गाड़ी *{{1}}* (PO *{{2}}*) के उतराई के गुणवत्ता जाँच करे के बा।
  उतराई के बेरा नीचे बटन दबा के 2-4 फोटो, वीडियो आ रेटिंग भेजीं।
  ई लिंक 24 घंटा चली।
  ```
