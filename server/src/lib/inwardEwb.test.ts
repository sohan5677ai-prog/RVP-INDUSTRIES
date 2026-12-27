import { describe, it, expect } from 'vitest';
import { isLookupablePlate, latestVehicle, parseInwardEwb, parseNicDate, parseScannedCode } from './inwardEwb.js';

describe('parseNicDate', () => {
  it('reads 12-hour IST text as the right UTC instant', () => {
    expect(parseNicDate('12/12/2026 09:05:00 AM')?.toISOString()).toBe('2026-12-12T03:35:00.000Z');
    expect(parseNicDate('12/12/2026 12:30:00 AM')?.toISOString()).toBe('2026-12-11T19:00:00.000Z');
    expect(parseNicDate('12/12/2026 01:00:00 PM')?.toISOString()).toBe('2026-12-12T07:30:00.000Z');
  });
  it('reads a bare date as IST midnight', () => {
    expect(parseNicDate('05/01/2027')?.toISOString()).toBe('2027-01-04T18:30:00.000Z');
  });
  it('returns null for junk', () => {
    expect(parseNicDate('')).toBeNull();
    expect(parseNicDate(null)).toBeNull();
    expect(parseNicDate('not a date')).toBeNull();
  });
});

describe('latestVehicle', () => {
  it('takes the most recent Part-B vehicle, normalised', () => {
    expect(
      latestVehicle({
        VehiclListDetails: [
          { vehicleNo: 'KA 01 AB 1234', enteredDate: '10/12/2026 09:00:00 AM' },
          { vehicleNo: 'ap-03-ta-9999', enteredDate: '11/12/2026 06:00:00 PM' },
        ],
      }),
    ).toBe('AP03TA9999');
  });
  it('falls back to a flat vehicleNo, and null when Part-B is empty', () => {
    expect(latestVehicle({ vehicleNo: 'TN 22 X 1' })).toBe('TN22X1');
    expect(latestVehicle({ VehiclListDetails: [{ vehicleNo: '' }] })).toBeNull();
    expect(latestVehicle({})).toBeNull();
  });
});

describe('parseInwardEwb', () => {
  it('maps a GetEwayBill response', () => {
    const p = parseInwardEwb({
      ewbNo: 331012345678,
      ewayBillDate: '12/12/2026 09:05:00 AM',
      fromGstin: '29abcde1234f1z5',
      fromTrdName: 'SRI  LAKSHMI   TRADERS',
      docNo: 'SLT/45',
      docDate: '12/12/2026',
      totInvValue: '525000',
      status: 'act',
      validUpto: '14/12/2026 11:59:00 PM',
      itemList: [
        { productName: 'TAMARIND SEED', quantity: 15000, qtyUnit: 'KGS' },
        { productName: 'TAMARIND SEED', quantity: 10000, qtyUnit: 'KGS' },
      ],
      VehiclListDetails: [{ vehicleNo: 'KA01AB1234', enteredDate: '12/12/2026 09:05:00 AM' }],
    });
    expect(p).toMatchObject({
      ewbNo: '331012345678',
      supplierGstin: '29ABCDE1234F1Z5',
      supplierName: 'SRI LAKSHMI TRADERS',
      vehicleNumber: 'KA01AB1234',
      totalValue: 525000,
      quantityText: '25000 KGS',
      productName: 'TAMARIND SEED',
      status: 'ACT',
    });
  });
  it('rejects rows without an EWB number', () => {
    expect(parseInwardEwb({ docNo: 'X' })).toBeNull();
  });
});

describe('isLookupablePlate', () => {
  it('needs 8+ characters after normalising', () => {
    expect(isLookupablePlate('AP 03 T')).toBe(false);
    expect(isLookupablePlate('AP 03 TA 12')).toBe(true);
  });
});

describe('parseScannedCode', () => {
  it('reads the e-way bill print QR', () => {
    const s = parseScannedCode('381012345678/37AABCR1234M1Z5/23/12/2026 09:15:00 AM');
    expect(s.kind).toBe('EWB');
    expect(s.ewbNo).toBe('381012345678');
    expect(s.gstin).toBe('37AABCR1234M1Z5');
    expect(s.generatedAt?.toISOString()).toBe('2026-12-23T03:45:00.000Z');
  });
  it('reads a bare EWB number and labelled text', () => {
    expect(parseScannedCode(' 381012345678 ').ewbNo).toBe('381012345678');
    expect(parseScannedCode('EWB No: 3810 1234 5678'.replace(/ (?=\d)/g, '')).ewbNo).toBe('381012345678');
  });
  it('reads a signed e-invoice QR', () => {
    const data = JSON.stringify({ SellerGstin: '33AAACX1111A1Z1', BuyerGstin: '37AABCR1234M1Z5', DocNo: 'INV/45', DocDt: '22/12/2026', TotInvVal: 512000 });
    const payload = Buffer.from(JSON.stringify({ data })).toString('base64url');
    const s = parseScannedCode(`eyJhbGciOiJSUzI1NiJ9.${payload}.c2lnbmF0dXJl`);
    expect(s.kind).toBe('EINVOICE');
    expect(s.gstin).toBe('33AAACX1111A1Z1');
    expect(s.docNo).toBe('INV/45');
    expect(s.totalValue).toBe(512000);
  });
  it('gives UNKNOWN for junk', () => {
    expect(parseScannedCode('hello').kind).toBe('UNKNOWN');
  });
});
