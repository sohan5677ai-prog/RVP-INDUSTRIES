// A pretend APMC portal and map service for tests: replaces fetch for those
// hosts only, so nothing here can reach the real portal. Preload it to run the
// whole helper against a test ERP:
//   node --require ./test/fake-portal.js src/helper.js
const PORTAL = "https://agrlmktg.ap.gov.in/agrimark";
const realFetch = globalThis.fetch;

const state = { orders: [], permits: [], calls: [], nextPo: 90000001, nextPermit: 80000001, lose: new Set(), pdfFails: 0 };

const token = () => `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.x`;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const day = (d = new Date()) => new Date(d.getTime() + 330 * 60000).toISOString();

const STATES = [{ districtCode: 28, stateName: "Andhra Pradesh" }, { districtCode: 29, stateName: "Karnataka" }, { districtCode: 33, stateName: "Tamil Nadu" }];
const VILLAGES = { 803018: "PUNGANUR MPL", 596553: "PUNGANUR (R)" };
// 1x1 PNG
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

// "It worked, but the answer never arrived" - the case retries must survive.
function lost(name) {
  if (!state.lose.delete(name)) return;
  throw new TypeError("fetch failed");
}

const routes = {
  "GET /captcha": () => json({ sessionId: "s1", captchaImageBase64: PNG }),
  "POST /auth/authenticate": (b) =>
    b.captchaText === "GOOD" ? json({ access_token: token(), refresh_token: "r" }) : json({ message: "Invalid captcha" }, 400),
  // The real one answers 401 unless the current login is sent as well.
  "POST /auth/refresh-token": (b, headers) =>
    headers.Authorization && b.refreshToken ? json({ access_token: token(), refresh_token: "r" }) : json({ message: "Full authentication is required" }, 401),
  "GET /get-loggedIn-roles": () => json([{ roleId: 6, orgId: 20009633, checkPostId: 0 }]),
  "GET /get-loggedIn-Firms": () => json([{ firmId: 8983, firmName: "TEST FIRM", amcOrgId: 20009633 }]),
  "GET /confirm-role-firm": () => json({ access_token: token(), refresh_token: "r", aadharNumber: "enc" }),
  "GET /public/get-states": () => json(STATES),
  "POST /purchase/save": (b) => {
    const o = b.traderPurchaseOrder;
    const t = b.traderPurchaseOrderTradeDetails[0];
    const poId = state.nextPo++;
    state.orders.push({
      poId, poTradeId: poId + 5, poDate: day().slice(0, 10), supplierName: o.supplierName, importAddress: o.importAddress,
      stateCode: o.importStateCode, stateName: STATES.find((s) => s.districtCode === o.importStateCode).stateName,
      districtCode: 753, mandalCode: 5415, villageCode: o.importVillageCode, villageName: VILLAGES[o.importVillageCode],
      commodityId: t.commodityId, initialCommodityWeight: t.commodityWeight, availableCommodityWeight: t.commodityWeight,
      costPerUnit: t.pricePerUnit, exportType: 1, quantityUnitCode: "QTL", marketFee: 0,
      isProcessed: false, isPreviousStock: false, isParentMarketFeePaid: false,
    });
    lost("save");
    return json(poId);
  },
  "GET /primaryPermit/commodity-data": () => json(state.orders.filter((o) => o.availableCommodityWeight > 0)),
  "POST /primaryPermit/validateSelectedCommodities": () => json({ status: "success", message: "valid" }),
  "POST /primaryPermit/generate": (b) => {
    const d = b.permitDetails;
    const c = b.commodities[0];
    const order = state.orders.find((o) => o.poId === c.poId);
    if (!order || order.availableCommodityWeight < c.commodityWeight) return json({ status: "failure", message: "No stock" });
    order.availableCommodityWeight -= c.commodityWeight;
    const permitId = state.nextPermit++;
    state.permits.push({
      permitId, vehicleNo: d.vehicleNo, sourceLocation: d.sourceLocation, permitCreatedOn: day().slice(0, 23),
      tripStartDate: d.tripStartDate, permitValidUntil: d.permitValidUntil,
    });
    lost("generate");
    return json({ status: "success", message: "Primary Permit generated successfully", resultData: permitId });
  },
  "POST /admin/all-permits/report": () => json(state.permits),
  "POST /pdf/primaryPermitPDF": () => {
    if (state.pdfFails-- > 0) return json({ message: "PDF service down" }, 500);
    return new Response(Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF"), { status: 200 });
  },
};

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.startsWith(PORTAL)) {
    const p = u.slice(PORTAL.length).split("?")[0];
    const key = `${init.method || "GET"} ${p}`;
    const body = init.body ? JSON.parse(init.body) : undefined;
    state.calls.push({ key, body, headers: init.headers });
    const h = routes[key];
    if (!h) throw new Error(`fake portal has no ${key}`);
    return h(body, init.headers);
  }
  if (/photon|nominatim/.test(u)) {
    if (/nowhere/i.test(u)) return json({ features: [] });
    return json({
      features: [
        { properties: { country: "India", state: "Tamil Nadu" }, geometry: { coordinates: [1, 1] } },
        { properties: { country: "India", state: "Karnataka" }, geometry: { coordinates: [78.0533058, 13.3986587] } },
      ],
    });
  }
  if (/project-osrm/.test(u)) return json({ routes: [{ distance: 64138.8 }] });
  if (/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(u)) return realFetch(url, init);
  throw new Error(`blocked in tests: ${u}`);
};

// Faults for a full run, e.g. FAKE_LOSE=save,generate FAKE_PDF_FAILS=1
for (const f of (process.env.FAKE_LOSE || "").split(",").filter(Boolean)) state.lose.add(f);
state.pdfFails = Number(process.env.FAKE_PDF_FAILS || 0);

module.exports = { state };
