import type { Request, Response, NextFunction } from 'express';
import { HttpError } from './httpError.js';

/**
 * Shape check for everything the weighbridge screens send.
 *
 * Lenient on purpose: a lorry is standing on the scale while this runs. Numbers
 * may arrive as text and text as numbers, empty values are fine, and unknown
 * fields pass through. Only things no real screen sends are refused: objects
 * where text belongs, words where a weight belongs, or oversized text. The
 * business rules (weight limits, sane second weight) stay in the controller.
 */
type Kind = { text: number } | 'number' | 'flag' | 'image';

const LABEL = 200;
const FIELDS: Record<string, Kind> = {
  vehicleNumber: { text: 40 },
  partyName: { text: LABEL },
  partyMobile: { text: 40 },
  driverMobile: { text: 40 },
  material: { text: LABEL },
  storageLocation: { text: LABEL },
  vehicleType: { text: 60 },
  tripType: { text: 40 },
  loadType: { text: 40 },
  billType: { text: 40 },
  weightSource: { text: 60 },
  manualWeightReason: { text: 1000 },
  remarks: { text: 2000 },
  reference: { text: LABEL },
  language: { text: 10 },
  requestedBy: { text: LABEL },
  ticketId: { text: 60 },
  status: { text: 40 },
  error: { text: 4000 },
  port: { text: 100 },
  rawText: { text: 1000 },
  fault: { text: 60 },
  firstWeightKg: 'number',
  firstWeight: 'number',
  secondWeightKg: 'number',
  secondWeight: 'number',
  netWeightKg: 'number',
  weightKg: 'number',
  weight: 'number',
  liveWeight: 'number',
  targetNetKg: 'number',
  amount: 'number',
  ticketNo: 'number',
  baudRate: 'number',
  isStorageTransfer: 'flag',
  forceDirection: 'flag',
  sendWhatsapp: 'flag',
  isStable: 'flag',
  isConnected: 'flag',
  snapCam1: 'image',
  snapCam2: 'image',
  slipImage: 'image',
};

function check(name: string, value: unknown, kind: Kind): unknown {
  if (value === null || value === undefined) return value;
  const type = typeof value;

  if (kind === 'number') {
    if (value === '' || (type === 'number' && Number.isFinite(value))) return value;
    if (type === 'string' && Number.isFinite(Number(value))) return value;
    throw new HttpError(400, `${name} must be a number`);
  }
  if (kind === 'flag') {
    if (type === 'boolean' || type === 'number' || type === 'string') return value;
    throw new HttpError(400, `${name} must be yes or no`);
  }
  if (kind === 'image') {
    if (type === 'string' || type === 'boolean') return value;
    throw new HttpError(400, `${name} must be an image`);
  }
  if (type !== 'string' && type !== 'number' && type !== 'boolean') {
    throw new HttpError(400, `${name} must be text`);
  }
  const text = String(value);
  if (text.length > kind.text) throw new HttpError(400, `${name} is too long`);
  return text;
}

export function checkWeighbridgeInput(req: Request, _res: Response, next: NextFunction) {
  const body: unknown = req.body;
  // Camera frames arrive as raw bytes; reads have no body at all.
  if (body == null || Buffer.isBuffer(body)) return next();
  if (typeof body !== 'object' || Array.isArray(body)) {
    return next(new HttpError(400, 'Invalid request'));
  }
  try {
    const fields = body as Record<string, unknown>;
    for (const name of Object.keys(fields)) {
      const kind = Object.prototype.hasOwnProperty.call(FIELDS, name) ? FIELDS[name] : undefined;
      if (kind) fields[name] = check(name, fields[name], kind);
    }
    next();
  } catch (err) {
    next(err);
  }
}
