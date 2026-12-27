/**
 * Pure helpers for inward e-way bills (suppliers' EWBs raised on RVP's GSTIN).
 * NIC's field names differ between the "bills of other party" list and the
 * single-bill GetEwayBill response, and between API versions, so every read
 * here tries the known spellings. Unit-tested in inwardEwb.test.ts.
 */
import { normaliseLorryNo } from './qualityLorry.js';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export interface ParsedInwardEwb {
  ewbNo: string;
  ewbDate: Date | null;
  supplierGstin: string | null;
  supplierName: string | null;
  docNo: string | null;
  docDate: string | null;
  vehicleNumber: string | null;
  totalValue: number | null;
  quantityText: string | null;
  productName: string | null;
  status: string | null;
  validUpto: Date | null;
}

function str(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s : null;
}

function pick(r: Record<string, any>, ...keys: string[]): unknown {
  for (const k of keys) {
    if (r[k] != null && r[k] !== '') return r[k];
  }
  return undefined;
}

/**
 * NIC dates are IST wall-clock text: "12/12/2026 09:05:00 AM", "12/12/2026",
 * sometimes 24-hour "12/12/2026 21:05:00". Returns the UTC instant.
 */
export function parseNicDate(v: unknown): Date | null {
  const s = str(v);
  if (!s) return null;
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?/i);
  if (!m) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const [, dd, mm, yyyy, hh = '0', mi = '0', ss = '0', ampm] = m;
  let hour = Number(hh);
  if (ampm) {
    const pm = ampm.toUpperCase() === 'PM';
    if (hour === 12) hour = pm ? 12 : 0;
    else if (pm) hour += 12;
  }
  const utc = Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd), hour, Number(mi), Number(ss)) - IST_OFFSET_MS;
  return new Date(utc);
}

/**
 * The vehicle the lorry is travelling on now. Part-B can be updated several
 * times (breakdown, transhipment); the latest entry is the one at our gate.
 */
export function latestVehicle(r: Record<string, any>): string | null {
  const list = pick(r, 'VehiclListDetails', 'vehiclListDetails', 'VehicleListDetails', 'vehicleListDetails');
  if (Array.isArray(list) && list.length) {
    const withPlate = list.filter((v) => normaliseLorryNo(v?.vehicleNo));
    if (withPlate.length) {
      const sorted = [...withPlate].sort((a, b) => {
        const ta = parseNicDate(a?.enteredDate)?.getTime() ?? 0;
        const tb = parseNicDate(b?.enteredDate)?.getTime() ?? 0;
        return tb - ta;
      });
      return normaliseLorryNo(sorted[0].vehicleNo);
    }
  }
  const flat = normaliseLorryNo(str(pick(r, 'vehicleNo', 'vehicleNumber', 'VehicleNo')) ?? '');
  return flat || null;
}

export function parseInwardEwb(r: Record<string, any>): ParsedInwardEwb | null {
  if (!r || typeof r !== 'object') return null;
  const ewbNo = str(pick(r, 'ewbNo', 'ewayBillNo', 'EwbNo', 'ewbno'));
  if (!ewbNo) return null;

  const items = pick(r, 'itemList', 'ItemList');
  let quantityText: string | null = null;
  let productName: string | null = null;
  if (Array.isArray(items) && items.length) {
    const first = items[0] ?? {};
    productName = str(first.productName ?? first.productDesc ?? first.hsnDesc);
    const qty = items.reduce((sum: number, it: any) => sum + (Number(it?.quantity) || 0), 0);
    const unit = str(first.qtyUnit);
    if (qty > 0) quantityText = `${qty}${unit ? ` ${unit}` : ''}`;
  }
  productName = productName ?? str(pick(r, 'hsnDesc', 'productName'));

  const valueRaw = pick(r, 'totInvValue', 'totalValue', 'totInvVal');
  const value = valueRaw == null ? null : Number(valueRaw);

  return {
    ewbNo,
    ewbDate: parseNicDate(pick(r, 'ewayBillDate', 'ewbDate', 'ewbDt', 'genDate')),
    supplierGstin: str(pick(r, 'fromGstin', 'genGstin', 'userGstin'))?.toUpperCase() ?? null,
    supplierName: str(pick(r, 'fromTrdName', 'fromTradeName', 'fromTrdname', 'genName', 'legalName'))?.replace(/\s+/g, ' ') ?? null,
    docNo: str(pick(r, 'docNo', 'DocNo')),
    docDate: str(pick(r, 'docDate', 'DocDate')),
    vehicleNumber: latestVehicle(r),
    totalValue: value != null && Number.isFinite(value) ? value : null,
    quantityText,
    productName,
    status: str(pick(r, 'status', 'Status'))?.toUpperCase() ?? null,
    validUpto: parseNicDate(pick(r, 'validUpto', 'ValidUpto', 'validUptoDate')),
  };
}

/** A plate long enough to look up: Indian registrations are 8-10 characters. */
export function isLookupablePlate(v: string | null | undefined): boolean {
  return normaliseLorryNo(v).length >= 8;
}

const GSTIN_RE = /\b(\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]Z[0-9A-Z])\b/;

export interface ScannedCode {
  kind: 'EWB' | 'EINVOICE' | 'UNKNOWN';
  ewbNo: string | null;
  /** The GSTIN printed in the code: the EWB generator, or the e-invoice seller. */
  gstin: string | null;
  buyerGstin: string | null;
  docNo: string | null;
  docDate: string | null;
  totalValue: number | null;
  generatedAt: Date | null;
}

function decodeBase64Url(s: string): string | null {
  try {
    return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Read what a scanner gave us off an e-way bill or invoice:
 *  - the e-way bill print QR: "EWB No/Generator GSTIN/Generated date-time"
 *    (some prints use spaces, commas or labels between them),
 *  - a bare 12-digit EWB number (or its 1D barcode),
 *  - the e-invoice signed QR: a JWT whose payload "data" has SellerGstin,
 *    DocNo, DocDt, TotInvVal - no EWB number in it.
 */
export function parseScannedCode(input: string): ScannedCode {
  const text = String(input ?? '').trim();
  const empty: ScannedCode = {
    kind: 'UNKNOWN', ewbNo: null, gstin: null, buyerGstin: null, docNo: null, docDate: null, totalValue: null, generatedAt: null,
  };
  if (!text) return empty;

  // Signed e-invoice QR: header.payload.signature
  const jwt = text.match(/^[A-Za-z0-9_-]{10,}\.([A-Za-z0-9_-]{20,})\.[A-Za-z0-9_-]*$/);
  if (jwt) {
    const body = decodeBase64Url(jwt[1]);
    try {
      const outer = JSON.parse(body ?? '');
      const d = typeof outer?.data === 'string' ? JSON.parse(outer.data) : outer?.data ?? outer;
      const value = Number(d?.TotInvVal);
      return {
        kind: 'EINVOICE',
        ewbNo: null,
        gstin: str(d?.SellerGstin)?.toUpperCase() ?? null,
        buyerGstin: str(d?.BuyerGstin)?.toUpperCase() ?? null,
        docNo: str(d?.DocNo),
        docDate: str(d?.DocDt),
        totalValue: Number.isFinite(value) ? value : null,
        generatedAt: parseNicDate(d?.IrnDt),
      };
    } catch {
      return empty;
    }
  }

  const upper = text.toUpperCase();
  const gstin = upper.match(GSTIN_RE)?.[1] ?? null;
  // EWB numbers are 12 digits. Take the first 12-digit run not inside a GSTIN.
  const withoutGstin = gstin ? upper.replace(gstin, ' ') : upper;
  const ewbNo = withoutGstin.match(/(?<!\d)(\d{12})(?!\d)/)?.[1] ?? null;
  const dateText = withoutGstin.match(/\d{1,2}\/\d{1,2}\/\d{4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?)?/)?.[0] ?? null;
  if (!ewbNo) return { ...empty, gstin };
  return { ...empty, kind: 'EWB', ewbNo, gstin, generatedAt: parseNicDate(dateText) };
}

/** Recipient GSTIN of a GetEwayBill response. */
export function ewbToGstin(r: Record<string, any> | null | undefined): string | null {
  if (!r) return null;
  return str(pick(r, 'toGstin', 'ToGstin'))?.toUpperCase() ?? null;
}
