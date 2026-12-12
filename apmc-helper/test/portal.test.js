// Checks what the helper sends against the recording of a real RVP permit
// (20202120, 12-Dec-2026, names and phone replaced). Run: npm test
const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");

process.env.APMC_SESSION_FILE = path.join(os.tmpdir(), `apmc-test-${process.pid}.json`);
const { state } = require("./fake-portal");
const portal = require("../src/portal");

const job = (over = {}) => ({
  createdAt: new Date().toISOString(),
  supplierName: "SUPPLIER",
  sourceTown: "CHINTAMANI",
  sourceState: "Karnataka",
  vehicleNumber: "AP39UX9108",
  vehicleType: "HMV",
  quantityQtl: 100,
  ratePerQtl: 2000,
  destinationVillage: "MPL",
  transporterName: "DRIVER",
  transporterMobile: "9000000000",
  usedPoIds: [],
  usedPermitIds: [],
  ...over,
});

test.before(() => portal.signIn({ mobile: "9000000000", password: "test-only", sessionId: "s1", captchaText: "GOOD" }));
test.after(() => portal.signOut());

test("the order matches the recorded one", async () => {
  const p = await portal._test.orderPayload(job());
  delete p.traderPurchaseOrderTradeDetails[0].id;
  assert.deepEqual(p, {
    traderPurchaseOrder: {
      traderRegTxnId: 8983, supplierMobile: 0, supplierName: "SUPPLIER", importStateCode: 29, importDistrictCode: 753,
      importMandalCode: 5415, importVillageCode: 803018, importAmcOrgId: 20009633, importAddress: "CHINTAMANI", isActive: true,
      isPreviousStock: false, isPurchaseInYard: false, marketYardId: "", stockPointId: 0, exportTypeId: 1,
    },
    traderPurchaseOrderTradeDetails: [
      {
        commodityId: 47, tradedValue: 200000, commodityWeight: 100, marketFee: 0, tradeTypeId: 2, exportTypeId: null,
        quantityUnits: "QTL", pricePerUnit: 2000, unitName: "Quintal క్వింటాల్", isOwnProduction: false,
      },
    ],
  });
});

test("the permit matches the recorded one", async () => {
  const row = {
    poId: 10187537, stateName: "Karnataka", commodityId: 47, districtCode: 753, importAddress: "CHINTAMANI", mandalCode: 5415,
    villageCode: 803018, stateCode: 29, exportType: 1, quantityUnitCode: "QTL", costPerUnit: 2000, isPreviousStock: false,
    isProcessed: false, poTradeId: 212631, isParentMarketFeePaid: false,
  };
  const dist = await portal.roadDistance("CHINTAMANI", "Karnataka");
  const { payload } = portal.permitPayload(row, job(), dist, new Date("2026-12-12T12:41:39+05:30"));
  assert.deepEqual(payload, {
    permitDetails: {
      tradeTypeId: 2, sellingToWhomTypeId: null, endUserName: "", endUserMobile: "", endUserAadhar: "", endUserGstNo: "",
      transporterName: "DRIVER", transporterMobile: "9000000000", invoiceNo: "", wagonFilePath: "",
      sourceLocation: "CHINTAMANI, Karnataka", sourceStateCode: 29, sourceDistrictCode: 753, sourceMandalCode: 5415,
      sourceVillageCode: 803018, estimatedHours: 1.6, destinationLocation: "PUNGANUR MPL, PUNGANURU, ANNAMAYYA, Andhra Pradesh",
      destinationStateCode: 28, destinationDistrictCode: 753, destinationMandalCode: 5415, destinationVillageCode: 803018,
      sourceLatitude: 13.3986587, sourceLongitude: 78.0533058, destinationLatitude: 13.3640531, destinationLongitude: 78.5730478,
      estimatedDistanceKm: 64.139, calculatedDistanceKm: 64.139, tripStartDate: "2026-12-12T12:51:39",
      permitValidUntil: "2026-12-12T14:27:39", vehicleTypeCode: "HMV", vehicleNo: "AP39UX9108", stockAddress: "RVP",
      sellingToTraderMobile: "", exportType: 1,
    },
    commodities: [
      {
        stateCode: 29, commodityId: 47, poTradeId: 212631, exportType: 1, isProcessed: false, costPerUnit: 2000,
        saleValuePerUnit: 0, poId: 10187537, quantityUnitCode: "QTL", commodityWeight: 100, isPreviousStock: false,
        isParentMarketFeePaid: false,
      },
    ],
  });
});

test("a supplier inside Andhra Pradesh is refused before anything is saved", async () => {
  await assert.rejects(portal.createOrder(job({ sourceState: "Andhra Pradesh" })), /not supported/);
  assert.equal(state.orders.length, 0);
});

test("a town the map does not know is an error, not a guess", async () => {
  await assert.rejects(portal.roadDistance("NOWHERE", "Karnataka"), /could not find/);
});

test("a retry finds the order its earlier try saved, but never another lorry's", async () => {
  state.lose.add("save");
  await assert.rejects(portal.createOrder(job()), /fetch failed/);
  const id = String(state.orders.at(-1).poId);
  assert.equal(await portal.findLostOrder(job()), id);
  assert.equal(await portal.findLostOrder(job({ usedPoIds: [id] })), null);
  assert.equal(await portal.findLostOrder(job({ quantityQtl: 350 })), null);
  assert.equal(await portal.findLostOrder(job({ supplierName: "OTHER" })), null);
});

test("a retry finds the permit its earlier try made, but not an older one", async () => {
  const j = job();
  const row = await portal.orderRow(state.orders.at(-1).poId);
  const dist = await portal.roadDistance(j.sourceTown, j.sourceState);
  state.lose.add("generate");
  await assert.rejects(portal.generate(portal.permitPayload(row, j, dist).payload), /fetch failed/);
  const id = state.permits.at(-1).permitId;
  assert.equal((await portal.permitsFor(j))[0].permitId, id);
  assert.equal((await portal.permitsFor(job({ usedPermitIds: [String(id)] }))).length, 0);
  assert.equal((await portal.permitsFor(job({ createdAt: new Date(Date.now() + 3600_000).toISOString() }))).length, 0);
});

test("a wrong CAPTCHA is reported as a CAPTCHA problem", async () => {
  await assert.rejects(
    portal.signIn({ mobile: "9000000000", password: "test-only", sessionId: "s1", captchaText: "BAD" }),
    (e) => e.refused === true && /captcha/i.test(e.message),
  );
});

test("the login is extended with the current login attached", async () => {
  await portal.signIn({ mobile: "9000000000", password: "test-only", sessionId: "s1", captchaText: "GOOD" });
  state.calls.length = 0;
  assert.equal(await portal.refresh(), true, portal.refreshError());
  const c = state.calls.find((x) => x.key === "POST /auth/refresh-token");
  assert.match(c.headers.Authorization, /^Bearer x\./);
  assert.equal(c.body.refreshToken, "r");
});
