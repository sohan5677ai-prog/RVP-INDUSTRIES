import { describe, it, expect } from 'vitest';
import { findLorryNumber, findWeights, parseKataText } from './cloudVision.js';

// Roughly what DOCUMENT_TEXT_DETECTION returns for the Khushal Trading slip
// (GJ18BW5075, 30 Nov 2026): labels and values come out in separate blocks.
const KHUSHAL = `KHUSHAL TRADING COMPANY
SAVALDA FATA , DONDAICHA ROAD
SHAHADA - [M.H.] - 425409
RST NO
CUSTOMER
COMMODITY
199
VEHICLE NO : GJ18BW5075
MATERIAL : IMLY
HIP NO. :
GROSS Wt:
TARE Wt:
NET Wt:
48730 kg
13810 kg
34920 kg
Date:30/11/2026 Time:08:52
Date:30/11/2026 Time:11:37
THREE FOUR NINE TWO ZERO kg
RATE:Rs. /Qtl. AMOUNT: Rs. 0/-
Forward Charges(Rs.): 0/-
Net Amount(Rs ): 0/-
Charges(1): Rs. 300 Charges(2): Rs. 0 Charges(total): Rs. 300
OPERATOR'S SIGNATURE:`;

describe('cloud vision slip text parser', () => {
  it('reads plate and the three weights off a dot-matrix slip', () => {
    expect(parseKataText(KHUSHAL)).toMatchObject({
      lorryNumber: 'GJ18BW5075',
      grossWeightKg: 48730,
      tareWeightKg: 13810,
      netWeightKg: 34920,
    });
  });

  it('handles spaced plates and comma weights', () => {
    expect(findLorryNumber('Truck No: TN 29 CJ 5359')).toBe('TN29CJ5359');
    expect(findWeights('Gross 48,730 Tare 13,810 Net 34,920')).toEqual({ gross: 48730, tare: 13810, net: 34920 });
  });

  it('finds no weights on an invoice without a gross-tare-net triple', () => {
    const invoice = `TAX INVOICE GSTIN 37ABCDE1234F1Z5 Vehicle AP03TC9744
Qty 35000 Kg Rate 52 Amount 1820000 HSN 0813 Date 30/11/2026`;
    expect(findWeights(invoice)).toBeUndefined();
    expect(findLorryNumber(invoice)).toBe('AP03TC9744');
  });

  it('ignores pincode, dates and times', () => {
    expect(findWeights('425409 30/11/2026 08:52 11:37 2026')).toBeUndefined();
  });
});
