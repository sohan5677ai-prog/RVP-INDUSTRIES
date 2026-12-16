import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { PDFDocument } from 'pdf-lib';

/**
 * One PDF for the lorry: invoice, E-Way Bill, APMC permit, in that order and
 * never with a page quietly missing. And the farmer's WhatsApp copy, when it
 * was held for the permit, goes exactly once.
 */

const billFind = vi.fn();
const billUpdateMany = vi.fn();
const permitFindFirst = vi.fn();
const permitFindUnique = vi.fn();
const permitUpdateMany = vi.fn();
const readStored = vi.fn();
const generateEwb = vi.fn();
const printEwb = vi.fn();
const sendCutBill = vi.fn();
const upload = vi.fn();

const tx = {
  poSerialCounter: { upsert: vi.fn(), updateMany: vi.fn() },
  cutBill: { findFirst: vi.fn().mockResolvedValue(null), create: vi.fn(async ({ data }) => ({ id: 'cb1', ...data })) },
};
vi.mock('../lib/prisma.js', () => ({
  prisma: {
    $transaction: (fn: (t: unknown) => unknown) => fn(tx),
    cutBill: { findUnique: (...a: unknown[]) => billFind(...a), update: async ({ data }: any) => ({ ...(await billFind()), ...data }), updateMany: (...a: unknown[]) => billUpdateMany(...a) },
    apmcPermit: {
      findFirst: (...a: unknown[]) => permitFindFirst(...a),
      findUnique: (...a: unknown[]) => permitFindUnique(...a),
      updateMany: (...a: unknown[]) => permitUpdateMany(...a),
    },
  },
}));
vi.mock('./settings.controller.js', () => ({
  getCompanyProfileRow: async () => ({ name: 'RVP', address: 'Punganur', gstin: '37AAAAA0000A1Z5', stateName: 'Andhra Pradesh', stateCode: '37', contact: '' }),
}));
vi.mock('../services/taxpro.service.js', () => ({
  TaxproService: { generateCutBillEwb: (...a: unknown[]) => generateEwb(...a), printCutBillEwbPdf: (...a: unknown[]) => printEwb(...a) },
}));
vi.mock('../services/ewbDistance.service.js', () => ({ resolveCutBillDistance: async () => ({ km: 150 }) }));
vi.mock('../services/whatsapp.service.js', () => ({ whatsappService: { sendCutBill: (...a: unknown[]) => sendCutBill(...a) } }));
vi.mock('../lib/upload.js', () => ({ uploadBufferToStorage: (...a: unknown[]) => upload(...a) }));
vi.mock('../lib/storageRead.js', () => ({ readStoredFile: (...a: unknown[]) => readStored(...a) }));

const { createCutBill, generateCutBillEwb, getCutBillPackPdf, sendCutBillAfterPermit, whatsappCutBill } = await import('./cutBill.controller.js');

/** A one-page PDF whose width tells the documents apart. */
async function page(width: number) {
  const d = await PDFDocument.create();
  d.addPage([width, 500]);
  return Buffer.from(await d.save());
}
const widths = async (b: Buffer) => (await PDFDocument.load(b)).getPages().map((p) => Math.round(p.getWidth()));

const bill = {
  id: 'cb1', billNumber: '134', billFy: '26-27', billDate: new Date('2026-12-12'), status: 'ACTIVE',
  farmerName: 'Ravi', farmerAddress: 'Village', farmerPlace: 'Krishnagiri', farmerPincode: 635001, farmerStateCode: 33, farmerPhone: '9876543210', whatsappParty: true, whatsappHeld: false,
  productName: 'Tamarind Seed', hsnCode: '1207', weightKg: 12000, ratePerKg: 38, totalValue: 456000, vehicleNumber: 'TN29AB1234', distanceKm: 150,
  ewbNumber: '181000000001', ewbStatus: 'GENERATED', ewbDate: new Date(), ewbValidUpto: new Date(),
};
const makeRes = () => {
  const res: any = { setHeader: vi.fn(), send: vi.fn(), json: vi.fn() };
  res.status = vi.fn(() => res);
  return res;
};
const pack = async () => {
  const res = makeRes();
  await getCutBillPackPdf({ params: { id: 'cb1' } } as unknown as Request, res as Response);
  return widths(res.send.mock.calls[0][0]);
};

beforeEach(async () => {
  vi.clearAllMocks();
  tx.cutBill.findFirst.mockResolvedValue(null);
  billFind.mockResolvedValue(bill);
  permitFindFirst.mockResolvedValue({ pdfUrl: 'x/permit.pdf' });
  printEwb.mockResolvedValue(await page(301));
  readStored.mockResolvedValue(await page(302));
  upload.mockResolvedValue('https://files/x.pdf');
  sendCutBill.mockResolvedValue({ ok: true });
  billUpdateMany.mockResolvedValue({ count: 1 });
});

describe('cut bill pack PDF', () => {
  it('is the invoice, then the E-Way Bill, then the permit', async () => {
    const w = await pack();
    expect(w).toHaveLength(3);
    expect(w.slice(1)).toEqual([301, 302]);
  });

  it('holds only what has been raised', async () => {
    permitFindFirst.mockResolvedValue(null);
    expect(await pack()).toHaveLength(2);
    billFind.mockResolvedValue({ ...bill, ewbStatus: 'CANCELLED' });
    expect(await pack()).toHaveLength(1);
  });

  it('refuses rather than leave the permit out silently', async () => {
    readStored.mockResolvedValue(null);
    await expect(pack()).rejects.toThrow(/APMC permit/);
  });
});

describe("the farmer's WhatsApp copy", () => {
  const create = async (withApmc: boolean) => {
    generateEwb.mockResolvedValue({ cutBill: bill, ewbNumber: bill.ewbNumber, message: 'ok' });
    const res = makeRes();
    await createCutBill(
      { body: { ...bill, invoiceNo: 134, withEwb: true, withApmc }, user: {} } as unknown as Request,
      res as Response,
    );
    await new Promise((r) => setTimeout(r, 300));
    return res.json.mock.calls[0][0];
  };

  it('goes at once without APMC, and waits with it', async () => {
    expect((await create(true)).whatsappQueued).toBe(false);
    expect(sendCutBill).not.toHaveBeenCalled();
    expect((await create(false)).whatsappQueued).toBe(true);
    expect(sendCutBill).toHaveBeenCalledTimes(1);
  });

  const body = { ...bill, invoiceNo: 134, withEwb: true, driverPhone: undefined as string | undefined };
  const raise = async (over: Record<string, unknown>) => {
    const res = makeRes();
    await createCutBill({ body: { ...body, ...over }, user: {} } as unknown as Request, res as Response);
    await new Promise((r) => setTimeout(r, 300));
    return res.json.mock.calls[0][0];
  };
  const retry = async () => {
    const res = makeRes();
    await generateCutBillEwb({ params: { id: 'cb1' }, body: {} } as unknown as Request, res as Response);
    await new Promise((r) => setTimeout(r, 300));
    return res.json.mock.calls[0][0];
  };

  it('is held when the E-Way Bill fails, and goes once when a retry makes it', async () => {
    generateEwb.mockRejectedValue(new Error('NIC down'));
    const r = await raise({});
    expect(r).toMatchObject({ ewbError: 'NIC down', whatsappQueued: false, whatsappHeld: true });
    expect(tx.cutBill.create.mock.calls[0][0].data.whatsappHeld).toBe(true);
    await expect(retry()).rejects.toThrow('NIC down');
    expect(sendCutBill).not.toHaveBeenCalled();

    generateEwb.mockResolvedValue({ cutBill: bill, ewbNumber: bill.ewbNumber, message: 'ok' });
    expect((await retry()).whatsappQueued).toBe(true);
    expect(sendCutBill).toHaveBeenCalledTimes(1);
    expect(sendCutBill.mock.calls[0][0]).toMatchObject({ ewbNumber: bill.ewbNumber, document: { filename: 'Purchase-Bill-134-26-27.pdf' } });

    billUpdateMany.mockResolvedValue({ count: 0 });
    expect((await retry()).whatsappQueued).toBe(false);
    expect(sendCutBill).toHaveBeenCalledTimes(1);
  });

  it('leaves the party out unless the switch is on', async () => {
    generateEwb.mockResolvedValue({ cutBill: bill, ewbNumber: bill.ewbNumber, message: 'ok' });
    expect((await raise({ whatsappParty: undefined, withEwb: false })).whatsappQueued).toBe(false);
    expect(sendCutBill).not.toHaveBeenCalled();

    billFind.mockResolvedValue({ ...bill, whatsappParty: false, driverPhone: '9000000001' });
    await raise({ whatsappParty: false, driverPhone: '9000000001' });
    expect(sendCutBill.mock.calls[0][0].phones).toEqual(['9000000001']);
  });

  it('goes once when the permit PDF arrives, with all three documents', async () => {
    permitFindUnique.mockResolvedValue({ cutBillId: 'cb1' });
    permitUpdateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValue({ count: 0 });
    await sendCutBillAfterPermit('p1');
    await sendCutBillAfterPermit('p1');
    expect(sendCutBill).toHaveBeenCalledTimes(1);
    expect(await widths(upload.mock.calls[0][0])).toHaveLength(3);
  });

  const sentTo = async (body: Record<string, unknown>) => {
    await whatsappCutBill({ params: { id: 'cb1' }, body } as unknown as Request, makeRes() as Response);
    return sendCutBill.mock.calls.at(-1)![0].phones;
  };

  it('goes to the party and the driver, once each', async () => {
    billFind.mockResolvedValue({ ...bill, driverPhone: '9000000001' });
    expect(await sentTo({})).toEqual(['9876543210', '9000000001']);
    expect(await sentTo({ driverPhone: '+91 98765 43210' })).toEqual(['9876543210']);
    expect(await sentTo({ phone: null })).toEqual(['9000000001']);
    await expect(sentTo({ phone: null, driverPhone: null })).rejects.toThrow(/No phone/);
  });
});
