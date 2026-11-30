import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The driver kata leg of the Fast2SMS webhook.
 *
 * What these guard: between 29 Oct and 19 Nov 2026 every buyer weighbridge slip
 * that arrived on the shared number was filed as an ordinary photo and
 * forwarded to staff, and not one DriverKataSubmission was written. The handler
 * did its network work first and matched afterwards, so a media download that
 * came back null - or a model that would not commit to "this is a kata slip" -
 * was indistinguishable from "not a kata slip at all", and the slip was dropped
 * with no row, no alert and no trace.
 */

const logFindFirst = vi.fn();
const logCreate = vi.fn();
const dispatchFindFirst = vi.fn();
const dispatchFindMany = vi.fn();
const submissionCreate = vi.fn();
const submissionFindFirst = vi.fn();
const submissionUpdate = vi.fn();
const parseKata = vi.fn();
const download = vi.fn();
const notifyMembers = vi.fn();
const notifyOwners = vi.fn();
const uploadBuffer = vi.fn();
const visionRead = vi.fn();

vi.mock('../lib/prisma.js', () => ({
  prisma: {
    whatsAppLog: {
      findFirst: (...a: unknown[]) => logFindFirst(...a),
      create: (...a: unknown[]) => logCreate(...a),
      update: vi.fn(),
    },
    saleDispatch: {
      findFirst: (...a: unknown[]) => dispatchFindFirst(...a),
      findMany: (...a: unknown[]) => dispatchFindMany(...a),
    },
    driverKataSubmission: {
      create: (...a: unknown[]) => submissionCreate(...a),
      findFirst: (...a: unknown[]) => submissionFindFirst(...a),
      update: (...a: unknown[]) => submissionUpdate(...a),
    },
    transportConfirmation: { create: vi.fn() },
    party: { findFirst: vi.fn().mockResolvedValue(null) },
    broker: { findFirst: vi.fn().mockResolvedValue(null) },
    companyProfile: {
      findUnique: vi.fn().mockResolvedValue({
        alertRecipients: JSON.stringify([{ name: 'Owner', phone: '9902953300' }]),
        ownerWhatsappNumber: '9902953300',
      }),
    },
  },
}));

// The market-price reply handler runs ahead of the kata handlers; it is not
// what these tests are about.
vi.mock('../services/marketPriceWhatsapp.service.js', () => ({
  processMarketPriceReply: vi.fn().mockResolvedValue(false),
}));
vi.mock('../lib/gemini.js', () => ({
  parseTransportConfirmationText: vi.fn().mockResolvedValue({ isTransportConfirmation: false }),
  parseBuyerKataImage: (...a: unknown[]) => parseKata(...a),
}));
vi.mock('../lib/cloudVision.js', () => ({
  isVisionConfigured: () => true,
  visionReadKata: (...a: unknown[]) => visionRead(...a),
}));
vi.mock('../lib/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../lib/upload.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  uploadBufferToStorage: (...a: unknown[]) => uploadBuffer(...a),
}));
vi.mock('../services/dispatchWhatsapp.service.js', () => ({
  sendDispatchBundleWhatsApp: vi.fn(),
  resendDispatchDriverWhatsApp: vi.fn(),
}));
vi.mock('../jobs/whatsappJobs.js', () => ({ JOB_RUNNERS: {} }));
vi.mock('../services/whatsapp.service.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  downloadWhatsAppMedia: (...a: unknown[]) => download(...a),
  notifyInboundMessageToMembers: (...a: unknown[]) => notifyMembers(...a),
  notifyOwnersKataReceived: (...a: unknown[]) => notifyOwners(...a),
  notifyDriverKataReceived: vi.fn().mockResolvedValue(undefined),
  sendSessionTextMessage: vi.fn().mockResolvedValue({ ok: true }),
  resolveAlertRecipients: vi.fn().mockResolvedValue(['9902953300']),
}));

const { handleWhatsAppWebhook, mergeKataReadings } = await import('./whatsapp.controller.js');

const SLIP_URL = 'https://files.fast2sms.com/chat_uploads/2012326/28804464899230922.jpg';

/** A dispatch shaped the way the handler's include clause returns it. */
function dispatchRow(over: Record<string, unknown> = {}) {
  return {
    id: 'disp1',
    status: 'DISPATCHED',
    vehicleNumber: 'GJ18BV5741',
    driverPhone: '9050306685',
    weightKg: 35000,
    dispatchDate: new Date('2026-11-16'),
    saleOrder: { product: 'PAPPU', buyer: { name: 'Shreejee Cotex' } },
    ...over,
  };
}

async function postPhoto(from: string) {
  const res = { statusCode: 200, json: vi.fn(), status(c: number) { this.statusCode = c; return this; } };
  const req = {
    body: { webhook_type: 'incoming_message', from, message_type: 'image', body: SLIP_URL, message_id: `wamid.${from}` },
    header: () => undefined,
  };
  await handleWhatsAppWebhook(req as never, res as never);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.FAST2SMS_WEBHOOK_SECRET;
  logFindFirst.mockResolvedValue(null);
  logCreate.mockResolvedValue({ id: 'log1' });
  dispatchFindFirst.mockResolvedValue(null);
  dispatchFindMany.mockResolvedValue([]);
  submissionCreate.mockResolvedValue({ id: 'sub1' });
  submissionFindFirst.mockResolvedValue(null);
  visionRead.mockResolvedValue(null);
  uploadBuffer.mockResolvedValue('https://storage.example/slip.jpg');
  download.mockResolvedValue({ buffer: Buffer.from('jpegbytes'), mimeType: 'image/jpeg' });
});

describe('inbound buyer kata slip', () => {
  it('matches on the lorry number even when the model will not call it a kata slip', async () => {
    // Slips reach us forwarded from the office, not from the number in
    // driverPhone, so the lorry number is the match that carries the traffic -
    // and the model routinely reads a registration off a photo it has flagged
    // isBuyerKataSlip:false. Gating the fallback on that flag threw the match
    // away and the slip with it.
    // The gross + tare it did read are what make it a kata, not the flag.
    parseKata.mockResolvedValue({
      isBuyerKataSlip: false,
      hasThreeWeights: true,
      grossWeightKg: 48670,
      tareWeightKg: 13810,
      lorryNumber: 'GJ18BV5741',
      buyerKataKg: 34860,
      rawResponse: { isBuyerKataSlip: false },
    });
    dispatchFindMany.mockResolvedValue([dispatchRow()]);

    await postPhoto('919902953300');

    expect(submissionCreate).toHaveBeenCalledOnce();
    expect(submissionCreate.mock.calls[0][0].data).toMatchObject({
      saleDispatchId: 'disp1',
      ocrBuyerKataKg: 34860,
      ocrLorryNumber: 'GJ18BV5741',
      status: 'PENDING',
    });
    expect(notifyMembers).not.toHaveBeenCalled();
  });

  it('still files the slip against the trip when the image cannot be downloaded', async () => {
    // A download that fails is not evidence the photo was not a kata slip. The
    // sender's own trip is known without reading anything, so file it with the
    // sender's link and let a human key the weight in.
    download.mockResolvedValue(null);
    dispatchFindFirst.mockResolvedValue(dispatchRow());

    await postPhoto('919050306685');

    expect(submissionCreate).toHaveBeenCalledOnce();
    expect(submissionCreate.mock.calls[0][0].data).toMatchObject({
      saleDispatchId: 'disp1',
      imageUrl: SLIP_URL,
      ocrBuyerKataKg: null,
    });
    expect(notifyOwners).toHaveBeenCalledOnce();
    expect(parseKata).not.toHaveBeenCalled();
  });

  it('keeps the sender link when the storage upload fails', async () => {
    parseKata.mockResolvedValue({ isBuyerKataSlip: true, hasThreeWeights: true, lorryNumber: 'GJ18BV5741', buyerKataKg: 34860 });
    dispatchFindFirst.mockResolvedValue(dispatchRow());
    uploadBuffer.mockRejectedValue(new Error('bucket is private'));

    await postPhoto('919050306685');

    expect(submissionCreate).toHaveBeenCalledOnce();
    expect(submissionCreate.mock.calls[0][0].data).toMatchObject({ imageUrl: SLIP_URL });
  });

  it('forwards an undownloadable photo from a stranger instead of filing it', async () => {
    // No trip to attach it to and nothing read off it: it is just a photo, and
    // staff still get it on the generic forward.
    download.mockResolvedValue(null);

    await postPhoto('919444666577');

    expect(submissionCreate).not.toHaveBeenCalled();
    expect(notifyMembers).toHaveBeenCalledOnce();
  });

  it('files by the lorry on the slip, not the trip the sender is driver on', async () => {
    // 30 Nov 2026: GJ18BW5075's slip was forwarded from a phone that sat in
    // driverPhone on AP03TC9744 (900 kg), and was filed against that trip with
    // "No shortage". The registration printed on the slip wins.
    parseKata.mockResolvedValue({
      isBuyerKataSlip: true,
      documentType: 'WEIGHBRIDGE_SLIP',
      hasThreeWeights: true,
      grossWeightKg: 48730,
      tareWeightKg: 13810,
      buyerKataKg: 34920,
      lorryNumber: 'GJ18BW5075',
    });
    dispatchFindFirst.mockResolvedValue(dispatchRow({ id: 'wrong', vehicleNumber: 'AP03TC9744', weightKg: 900 }));
    dispatchFindMany.mockResolvedValue([
      dispatchRow({ id: 'blank', vehicleNumber: '' }),
      dispatchRow({ id: 'wrong', vehicleNumber: 'AP03TC9744', weightKg: 900 }),
      dispatchRow({ id: 'right', vehicleNumber: 'GJ18BW5075', weightKg: 35000 }),
    ]);

    await postPhoto('919902953300');

    expect(submissionCreate).toHaveBeenCalledOnce();
    expect(submissionCreate.mock.calls[0][0].data).toMatchObject({ saleDispatchId: 'right', ocrBuyerKataKg: 34920 });
  });

  it('does not file the slip on the sender trip when its lorry matches nothing', async () => {
    parseKata.mockResolvedValue({
      isBuyerKataSlip: true, documentType: 'WEIGHBRIDGE_SLIP', hasThreeWeights: true,
      grossWeightKg: 48730, tareWeightKg: 13810, buyerKataKg: 34920, lorryNumber: 'GJ18BW5075',
    });
    dispatchFindFirst.mockResolvedValue(dispatchRow({ id: 'wrong', vehicleNumber: 'AP03TC9744', weightKg: 900 }));
    dispatchFindMany.mockResolvedValue([dispatchRow({ id: 'wrong', vehicleNumber: 'AP03TC9744', weightKg: 900 })]);

    await postPhoto('919902953300');

    expect(submissionCreate).not.toHaveBeenCalled();
  });

  it('does not file an invoice photo as a kata', async () => {
    // Transporters send the tax invoice in the same burst as the slips. It has
    // a lorry number and a weight, but no gross / tare - it is not a kata.
    parseKata.mockResolvedValue({
      isBuyerKataSlip: false,
      documentType: 'INVOICE',
      hasThreeWeights: false,
      lorryNumber: 'GJ18BV5741',
      buyerKataKg: 35000,
    });
    dispatchFindFirst.mockResolvedValue(dispatchRow());
    dispatchFindMany.mockResolvedValue([dispatchRow()]);

    await postPhoto('919050306685');

    expect(submissionCreate).not.toHaveBeenCalled();
    expect(notifyOwners).not.toHaveBeenCalled();
    expect(notifyMembers).toHaveBeenCalledOnce();
  });

  const SLIP_5075 = {
    isBuyerKataSlip: true, documentType: 'WEIGHBRIDGE_SLIP', hasThreeWeights: true,
    grossWeightKg: 48730, tareWeightKg: 13810, buyerKataKg: 34920, lorryNumber: 'GJ18BW5075',
  };

  it('ignores a resend for a delivered lorry at the weight already recorded', async () => {
    parseKata.mockResolvedValue(SLIP_5075);
    dispatchFindMany.mockResolvedValue([
      dispatchRow({ id: 'd5075', vehicleNumber: 'GJ18BW5075', status: 'DELIVERED', buyerKataKg: 34920 }),
    ]);

    await postPhoto('919876543210');

    expect(submissionCreate).not.toHaveBeenCalled();
    expect(notifyOwners).not.toHaveBeenCalled();
    expect(notifyMembers).not.toHaveBeenCalled();
  });

  it('asks for approval when a delivered lorry is resent at a different weight', async () => {
    parseKata.mockResolvedValue(SLIP_5075);
    dispatchFindMany.mockResolvedValue([
      dispatchRow({ id: 'd5075', vehicleNumber: 'GJ18BW5075', status: 'DELIVERED', buyerKataKg: 34800 }),
    ]);

    await postPhoto('919876543210');

    expect(submissionCreate).toHaveBeenCalledOnce();
    expect(notifyOwners).toHaveBeenCalledOnce();
    expect(notifyOwners.mock.calls[0][0].warning).toMatch(/Already delivered at 34,800 kg/);
  });

  it('ignores the same slip sent by both transporter and driver', async () => {
    // Madhupuri: the transporter forwards it, then the driver sends it too.
    parseKata.mockResolvedValue(SLIP_5075);
    dispatchFindMany.mockResolvedValue([dispatchRow({ id: 'd5075', vehicleNumber: 'GJ18BW5075' })]);
    submissionFindFirst.mockResolvedValue({ id: 'already' });

    await postPhoto('919876543210');

    expect(submissionCreate).not.toHaveBeenCalled();
    expect(notifyOwners).not.toHaveBeenCalled();
  });
});

describe('Gemini + Cloud Vision cross-check', () => {
  const GEMINI = {
    isBuyerKataSlip: true, documentType: 'WEIGHBRIDGE_SLIP' as const, hasThreeWeights: true,
    grossWeightKg: 48730, tareWeightKg: 13810, buyerKataKg: 34920, lorryNumber: 'GJ18BW5075',
    rawResponse: { grossWeightKg: 48730, tareWeightKg: 13810 },
  };
  const VISION = { text: 'slip', lorryNumber: 'GJ18BW5075', grossWeightKg: 48730, tareWeightKg: 13810, netWeightKg: 34920 };

  it('agrees when both read the same plate and net', () => {
    const r = mergeKataReadings(GEMINI, VISION);
    expect(r.ocrCheck).toEqual({ status: 'AGREE', warning: undefined });
    expect(r.parsed?.rawResponse.visionCheck.status).toBe('AGREE');
    // Gemini's own gross/tare stay where slipGrossTare reads them.
    expect(r.parsed?.rawResponse.grossWeightKg).toBe(48730);
  });

  it('warns when the net weights differ', () => {
    const r = mergeKataReadings(GEMINI, { ...VISION, grossWeightKg: 48130, netWeightKg: 34320 });
    expect(r.ocrCheck.status).toBe('DISAGREE');
    expect(r.ocrCheck.warning).toMatch(/net 34,920 vs 34,320 kg/);
  });

  it('falls back to Vision when Gemini returns nothing', () => {
    const r = mergeKataReadings(null, VISION);
    expect(r.ocrCheck.status).toBe('VISION_ONLY');
    expect(r.parsed).toMatchObject({ buyerKataKg: 34920, lorryNumber: 'GJ18BW5075', hasThreeWeights: true });
  });

  it('is off when Vision is not configured', () => {
    expect(mergeKataReadings(GEMINI, null)).toEqual({ parsed: GEMINI, ocrCheck: { status: 'OFF' } });
  });

  it('matches on the Vision plate when Gemini misread it, and flags the slip', async () => {
    parseKata.mockResolvedValue({ ...GEMINI, lorryNumber: 'GJ18BW5O76' });
    visionRead.mockResolvedValue(VISION);
    dispatchFindMany.mockResolvedValue([dispatchRow({ id: 'd5075', vehicleNumber: 'GJ18BW5075' })]);

    await postPhoto('919876543210');

    expect(submissionCreate).toHaveBeenCalledOnce();
    expect(submissionCreate.mock.calls[0][0].data.saleDispatchId).toBe('d5075');
    expect(notifyOwners.mock.calls[0][0].warning).toMatch(/OCR readings differ.*lorry GJ18BW5O76 vs GJ18BW5075/);
  });
});
