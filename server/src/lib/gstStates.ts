/**
 * GST state codes (first two digits of a GSTIN) and their names. Used where a
 * party has no GSTIN to read the state from - farmers on a Cut Bill.
 */
export const GST_STATES: Record<number, string> = {
  1: 'Jammu and Kashmir', 2: 'Himachal Pradesh', 3: 'Punjab', 4: 'Chandigarh', 5: 'Uttarakhand',
  6: 'Haryana', 7: 'Delhi', 8: 'Rajasthan', 9: 'Uttar Pradesh', 10: 'Bihar', 11: 'Sikkim',
  12: 'Arunachal Pradesh', 13: 'Nagaland', 14: 'Manipur', 15: 'Mizoram', 16: 'Tripura',
  17: 'Meghalaya', 18: 'Assam', 19: 'West Bengal', 20: 'Jharkhand', 21: 'Odisha',
  22: 'Chhattisgarh', 23: 'Madhya Pradesh', 24: 'Gujarat', 26: 'Dadra and Nagar Haveli and Daman and Diu',
  27: 'Maharashtra', 29: 'Karnataka', 30: 'Goa', 31: 'Lakshadweep', 32: 'Kerala', 33: 'Tamil Nadu',
  34: 'Puducherry', 35: 'Andaman and Nicobar Islands', 36: 'Telangana', 37: 'Andhra Pradesh',
  38: 'Ladakh',
};

export function gstStateName(code: number | string | null | undefined): string {
  const n = Number(code);
  return GST_STATES[n] ?? '';
}

/** Two-digit form, e.g. 37 -> "37", 9 -> "09". */
export function gstStateCode2(code: number | string | null | undefined): string {
  const n = Number(code);
  return n > 0 ? String(n).padStart(2, '0') : '';
}
