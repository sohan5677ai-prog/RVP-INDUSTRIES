import { prisma } from '../lib/prisma.js';
import { roadDistanceKm } from '../lib/roadDistance.js';
import { getCompanyProfileRow } from '../controllers/settings.controller.js';
import { resolveOrderEffectiveDetails } from '../lib/orderAddress.js';
import { TaxproService } from './taxpro.service.js';

export type EwbDistanceSource = 'manual' | 'previous-ewb' | 'official' | 'calculated';

export type EwbDistance = {
  km: number;
  source: EwbDistanceSource;
  /** Human-readable note for the UI, e.g. "same as EWB 1125…" */
  detail: string;
};

/**
 * Where a dispatch's E-Way Bill distance comes from, in order of authority:
 *
 *  1. what the operator typed, if they typed anything;
 *  2. the distance already filed for the SAME buyer - the lorry runs the same
 *     route every time, and if that earlier figure was corrected to match the
 *     NIC portal, reusing it keeps every bill for that buyer consistent;
 *  3. official government PIN-to-PIN distance via TaxPro GSP (action=GetDistance)
 *  4. a road-routing calculation from the dispatch-from PIN code to the buyer's (OpenStreetMap).
 *
 * Nothing here asks the operator for anything: (2), (3) and (4) between them cover
 * every normal dispatch. Returns null only when the route can't be worked out
 * at all (buyer has no PIN code on file, or the routing service is unreachable),
 * which is the one case the caller has to handle.
 */
export async function resolveEwbDistance(
  dispatchId: string,
  manualKm?: number | null,
): Promise<EwbDistance | null> {
  if (manualKm && manualKm > 0) {
    return { km: Math.round(manualKm), source: 'manual', detail: 'entered manually' };
  }

  const dispatch = await prisma.saleDispatch.findUnique({
    where: { id: dispatchId },
    include: {
      saleOrder: {
        include: {
          buyer: {
            include: { addresses: true },
          },
        },
      },
    },
  });
  if (!dispatch) return null;

  // A distance already recorded on THIS dispatch wins over a recalculation -
  // it may have been corrected by hand to the portal's figure.
  if (dispatch.ewbDistance) {
    return { km: dispatch.ewbDistance, source: 'previous-ewb', detail: 'already recorded on this dispatch' };
  }

  const previous = await prisma.saleDispatch.findFirst({
    where: {
      id: { not: dispatch.id },
      ewbDistance: { not: null },
      saleOrder: { buyerId: dispatch.saleOrder.buyerId },
    },
    orderBy: { ewbDate: 'desc' },
    select: { ewbDistance: true, ewbNumber: true },
  });
  if (previous?.ewbDistance) {
    return {
      km: previous.ewbDistance,
      source: 'previous-ewb',
      detail: `same as E-Way Bill ${previous.ewbNumber} for this buyer`,
    };
  }

  const { effectivePincode } = await resolveOrderEffectiveDetails(dispatch.saleOrder);
  const company = await getCompanyProfileRow();
  const fromPin = company.dispatchFromPincode || company.pincode;
  const toPin = effectivePincode;

  // 1. Official NIC PIN-to-PIN distance via TaxPro GSP
  if (fromPin && toPin) {
    try {
      const officialKm = await TaxproService.getOfficialDistance(fromPin, toPin);
      if (officialKm && officialKm > 0) {
        return {
          km: officialKm,
          source: 'official',
          detail: `official NIC PIN-to-PIN distance (${fromPin} → ${toPin})`,
        };
      }
    } catch {
      // Graceful fallback to road calculation
    }
  }

  // 2. OpenStreetMap road distance calculation
  const km = await roadDistanceKm(fromPin, toPin);
  if (!km) return null;

  return { km, source: 'calculated', detail: `road distance ${fromPin} → ${toPin}` };
}


/**
 * Distance for a Cut Bill's inward E-Way Bill: farmer's PIN code -> RVP's
 * dispatch PIN. Same order as a sale: typed > the last cut bill from the same
 * PIN > official NIC PIN-to-PIN > road routing.
 */
export async function resolveCutBillDistance(
  farmerPincode: string | number,
  manualKm?: number | null,
  excludeId?: string,
): Promise<EwbDistance | null> {
  if (manualKm && manualKm > 0) {
    return { km: Math.round(manualKm), source: 'manual', detail: 'entered manually' };
  }
  const pin = String(farmerPincode ?? '').replace(/\D/g, '');
  if (!/^[1-9]\d{5}$/.test(pin)) return null;

  const previous = await prisma.cutBill.findFirst({
    where: { farmerPincode: Number(pin), distanceKm: { gt: 0 }, ewbNumber: { not: null }, ...(excludeId ? { id: { not: excludeId } } : {}) },
    orderBy: { billDate: 'desc' },
    select: { distanceKm: true, billNumber: true, billFy: true },
  });
  if (previous) {
    return { km: previous.distanceKm, source: 'previous-ewb', detail: `same as invoice ${previous.billNumber} (${previous.billFy}) from this PIN` };
  }

  const company = await getCompanyProfileRow();
  const toPin = company.dispatchFromPincode || company.pincode;
  if (!toPin) return null;
  try {
    const officialKm = await TaxproService.getOfficialDistance(pin, toPin);
    if (officialKm && officialKm > 0) {
      return { km: officialKm, source: 'official', detail: `official NIC PIN-to-PIN distance (${pin} → ${toPin})` };
    }
  } catch {
    // fall back to road routing
  }
  const km = await roadDistanceKm(pin, toPin);
  if (!km) return null;
  return { km, source: 'calculated', detail: `road distance ${pin} → ${toPin}` };
}
