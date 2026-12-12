// Client for the APMC portal (agrlmktg.ap.gov.in): sends the same requests the
// portal's own web pages send. The order / permit payloads come from a recording
// of a real RVP permit (20202120, 12-Dec-2026); sign-in, token refresh and the
// PDF download are the ones already proven by KNM's amc-helper.
//
// Sign-in needs a CAPTCHA. The picture is shown in the ERP and a person types
// it; this file only sends what they typed. The login is then kept alive with
// the portal's refresh token and saved to .session.json.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const ORIGIN = "https://agrlmktg.ap.gov.in";
const API = `${ORIGIN}/agrimark`;
const SESSION_FILE = process.env.APMC_SESSION_FILE || path.join(__dirname, "..", ".session.json");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Portal codes that are the same on every RVP inward permit.
const FIXED = {
  amcOrgId: 20009633, // Agrl Market Committee Punganur
  homeState: 28, // Andhra Pradesh
  district: { code: 753, name: "ANNAMAYYA" },
  mandal: { code: 5415, name: "PUNGANURU" },
  villages: {
    MPL: { code: 803018, name: "PUNGANUR MPL" },
    RURAL: { code: 596553, name: "PUNGANUR (R)" },
  },
  commodityId: 47, // Tamarind Seed
  tradeTypeId: 2, // Stock / Process
  exportTypeId: 1, // Within State (A.P) - the destination
  stockAddress: "RVP",
  // Punganur, as the portal's own map lookup places it.
  destination: { lat: 13.3640531, lon: 78.5730478 },
  // km an hour, from /traderMaster/getVehicleType. Decides how long a permit lasts.
  speedKmph: { HMV: 40, LCV: 40, TRACT: 20, AUTO: 20 },
};

// ---------------------------------------------------------------- session
let S = null; // { access, refresh, aadhar, roleId, amcCode, firmId, firmName }
const cookies = new Map();

try {
  S = JSON.parse(fs.readFileSync(SESSION_FILE, "utf8"));
} catch {}

function saveSession() {
  if (S) fs.writeFileSync(SESSION_FILE, JSON.stringify(S), { mode: 0o600 });
  else fs.rmSync(SESSION_FILE, { force: true });
}

function tokenExpiry(tok) {
  try {
    return JSON.parse(Buffer.from(tok.split(".")[1], "base64url").toString()).exp * 1000;
  } catch {
    return 0;
  }
}

const hasSession = () => Boolean(S && S.access && S.firmId);
const firmName = () => (S && S.firmName) || "";

// ---------------------------------------------------------------- HTTP
function keepCookies(res) {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(";");
    const i = pair.indexOf("=");
    if (i > 0) cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
}

async function raw(method, url, { body, token, requestPath = "/", binary = false, timeout = 60000 } = {}) {
  const h = {
    Accept: "application/json, text/plain, */*",
    "User-Agent": UA,
    "X-Client-Type": "W",
    Origin: ORIGIN,
    Referer: `${ORIGIN}${requestPath}`,
  };
  if (cookies.size) h.Cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  if (token) h.Authorization = `Bearer ${token}`;
  if (token && S && S.roleId && S.amcCode)
    Object.assign(h, {
      "USER-ROLE-ID": String(S.roleId),
      "REQUEST-PATH": requestPath,
      "AMC-CODE": String(S.amcCode),
      "X-Content-Type-Options": "nosniff",
      "X-XSS-Protection": "1; mode=block",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'self'; img-src 'self'; style-src 'self'",
      "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
    });
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await fetch(`${API}${url}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  keepCookies(res);
  if (binary && res.ok) return { status: res.status, buf: Buffer.from(await res.arrayBuffer()) };
  const text = await res.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: res.status, data };
}

const errText = (d) => String((d && typeof d === "object" ? d.message || d.error || JSON.stringify(d) : d) || "").slice(0, 300);

class SessionExpired extends Error {}

// Signed-in API call. A 401/403 means the request was refused before it did
// anything, so it is safe to refresh the login and send it once more.
async function api(method, url, body, requestPath, opts = {}) {
  if (!hasSession()) throw new SessionExpired("Not signed in to the APMC portal");
  const refused = (r) => r.status === 401 || r.status === 403;
  let r = await raw(method, url, { ...opts, body, token: S.access, requestPath });
  if (refused(r)) {
    if (await refresh()) r = await raw(method, url, { ...opts, body, token: S.access, requestPath });
    if (refused(r)) {
      signOut();
      throw new SessionExpired("The APMC login has expired. Press Try again and type the CAPTCHA.");
    }
  }
  if (r.status >= 400) throw new Error(`Portal error ${r.status} on ${url}: ${errText(r.data)}`);
  return r;
}

// The portal's own "extend session". It wants the current login as well as the
// renewal token, so it only works BEFORE the login runs out (30 minutes).
async function refresh() {
  if (!S || !S.refresh) return false;
  try {
    const r = await raw("POST", "/auth/refresh-token", { body: { refreshToken: S.refresh }, token: S.access, requestPath: "/dashboard" });
    if (r.status === 200 && r.data && r.data.access_token) {
      S.access = r.data.access_token;
      if (r.data.refresh_token) S.refresh = r.data.refresh_token;
      saveSession();
      lastRefreshError = "";
      return true;
    }
    lastRefreshError = `${r.status} ${errText(r.data)}`;
  } catch (e) {
    lastRefreshError = e.message;
  }
  return false;
}
let lastRefreshError = "";
const refreshError = () => lastRefreshError;
const loginEnds = () => (S ? tokenExpiry(S.access) : 0);

// Called about once a minute. Extends the login when under 12 minutes are left,
// which leaves time for several more tries if the portal is slow or down.
// False = a new CAPTCHA is needed.
async function keepAlive() {
  if (!hasSession()) return false;
  const exp = loginEnds();
  if (exp - Date.now() > 12 * 60 * 1000) return true;
  if (await refresh()) return true;
  // Still good until it actually runs out.
  if (exp > Date.now() + 30 * 1000) return true;
  signOut();
  return false;
}

// Proves the saved login still works, with the cheapest signed-in call.
const checkLogin = () => api("GET", "/get-loggedIn-roles", undefined, "/selectRole");

// ---------------------------------------------------------------- sign-in
// The same scrambling the portal's login page applies to the password. These
// constants are in the portal's public page code; they are not RVP secrets.
function encryptPassword(pw) {
  const key = crypto.createHash("sha256").update("E71FDD277741D2FC8A710ADA5DD4E5D6", "utf8").digest(); // gitleaks:allow
  const c = crypto.createCipheriv("aes-256-cbc", key, Buffer.from("0000000000000000", "utf8"));
  return Buffer.concat([c.update(pw, "utf8"), c.final()]).toString("base64");
}

async function getCaptcha() {
  cookies.clear();
  const r = await raw("GET", "/captcha", { requestPath: "/login" });
  if (r.status !== 200 || !r.data || !r.data.captchaImageBase64) throw new Error(`Could not load the portal's CAPTCHA (${r.status})`);
  const img = String(r.data.captchaImageBase64);
  return { sessionId: r.data.sessionId, image: img.startsWith("data:") ? img : `data:image/png;base64,${img}` };
}

async function signIn({ mobile, password, sessionId, captchaText }) {
  S = null;
  const r = await raw("POST", "/auth/authenticate", {
    requestPath: "/login",
    body: { username: mobile, password: encryptPassword(password), loginType: "mobile", userType: "amc", sessionId, captchaText },
  });
  if (r.status !== 200 || !r.data || !r.data.access_token) {
    const e = new Error(errText(r.data) || `Sign-in refused (${r.status})`);
    e.refused = true;
    throw e;
  }
  const first = r.data;
  const get = async (url) => (await raw("GET", url, { token: first.access_token, requestPath: "/selectRole" })).data;
  const roles = await get("/get-loggedIn-roles");
  const firms = await get("/get-loggedIn-Firms");
  // No fallback to "whatever is first": a permit under the wrong firm or
  // committee is worse than no permit.
  const role = (Array.isArray(roles) ? roles : []).find((x) => Number(x.orgId) === FIXED.amcOrgId);
  const firm = (Array.isArray(firms) ? firms : []).find((x) => Number(x.amcOrgId) === FIXED.amcOrgId);
  if (!role || !firm) throw new Error("Signed in, but this login has no trader firm under the Punganur market committee");
  const c = await raw(
    "GET",
    `/confirm-role-firm?roleId=${role.roleId}&amcOrgId=${role.orgId}&firmId=${firm.firmId}&checkPostId=${role.checkPostId || 0}`,
    { token: first.access_token, requestPath: "/selectRole" },
  );
  if (c.status !== 200 || !c.data || !c.data.access_token) throw new Error(`Could not select the firm (${c.status}: ${errText(c.data)})`);
  S = {
    roleId: role.roleId,
    amcCode: role.orgId,
    firmId: firm.firmId,
    firmName: firm.firmName,
    access: c.data.access_token,
    refresh: c.data.refresh_token,
    aadhar: c.data.aadharNumber,
  };
  saveSession();
}

function signOut() {
  S = null;
  saveSession();
}

// ---------------------------------------------------------------- distance & times
// The portal's page uses these same free map services (Photon + OSRM). Only a
// town and state name are ever sent to them.
const norm = (s) => String(s || "").toLowerCase().replace(/&/g, "and").replace(/[^a-z]/g, "");

async function mapJson(url) {
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(1500 * i);
    try {
      const r = await fetch(url, {
        headers: { "User-Agent": "road-distance-lookup/1.0", Accept: "application/json" },
        signal: AbortSignal.timeout(12000),
      });
      if (r.ok) return await r.json();
    } catch {}
  }
  return null;
}

async function findTown(town, state) {
  const q = encodeURIComponent(`${town}, ${state}`);
  const ph = await mapJson(`https://photon.komoot.io/api/?q=${q}`);
  const f = ((ph && ph.features) || []).find(
    (x) => norm(x.properties && x.properties.country) === "india" && norm(x.properties && x.properties.state) === norm(state),
  );
  if (f) return { lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] };
  const nm = await mapJson(
    `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&countrycodes=in&limit=5&q=${q}`,
  );
  const m = (Array.isArray(nm) ? nm : []).find((x) => norm(x.address && x.address.state) === norm(state));
  if (m) return { lat: Number(m.lat), lon: Number(m.lon) };
  throw new Error(`The map could not find "${town}, ${state}". Check the spelling, or use the nearest bigger town.`);
}

async function roadDistance(town, state) {
  const from = await findTown(town, state);
  const to = FIXED.destination;
  const j = await mapJson(
    `https://router.project-osrm.org/route/v1/driving/${from.lon},${from.lat};${to.lon},${to.lat}?overview=false`,
  );
  const route = j && j.routes && j.routes[0];
  if (!route || !route.distance) throw new Error("The map service is not answering, so the road distance is not known. Try again in a few minutes.");
  return { km: Number((route.distance / 1000).toFixed(3)), from, to };
}

// The portal works in Indian time whatever clock this machine keeps.
const ist = (d) => new Date(d.getTime() + 330 * 60 * 1000).toISOString();
const istStamp = (d) => ist(d).slice(0, 19);
const istDay = (d) => ist(d).slice(0, 10);

// Portal: hours = distance / vehicle speed (to the minute), valid until = start + hours.
function tripTimes(km, speed, start) {
  const estimatedHours = Number((Math.round((km / speed) * 60) / 60).toFixed(2));
  return { estimatedHours, validUntil: new Date(start.getTime() + estimatedHours * 3600 * 1000) };
}

// ---------------------------------------------------------------- purchase order
let statesCache = null;
async function stateCode(name) {
  if (!statesCache) {
    const r = (await api("GET", "/public/get-states", undefined, "/purchaseDetails")).data;
    if (!Array.isArray(r) || !r.length) throw new Error("The portal did not return its list of states");
    statesCache = r;
  }
  const s = statesCache.find((x) => norm(x.stateName) === norm(name));
  if (!s) throw new Error(`The APMC portal has no state called "${name}"`);
  return Number(s.districtCode); // the portal really does keep the state code in "districtCode"
}

async function orderPayload(job) {
  const code = await stateCode(job.sourceState);
  // Within AP there is a 1% market fee and a payment step this has never done.
  if (code === FIXED.homeState) throw new Error("Suppliers inside Andhra Pradesh are not supported - make this permit on the portal");
  return {
    traderPurchaseOrder: {
      traderRegTxnId: Number(S.firmId),
      supplierMobile: 0,
      supplierName: job.supplierName,
      importStateCode: code,
      importDistrictCode: FIXED.district.code,
      importMandalCode: FIXED.mandal.code,
      importVillageCode: FIXED.villages[job.destinationVillage].code,
      importAmcOrgId: Number(S.amcCode),
      importAddress: job.sourceTown,
      isActive: true,
      isPreviousStock: false,
      isPurchaseInYard: false,
      marketYardId: "",
      stockPointId: 0,
      exportTypeId: FIXED.exportTypeId,
    },
    traderPurchaseOrderTradeDetails: [
      {
        id: Date.now(),
        commodityId: FIXED.commodityId,
        tradedValue: Math.round(job.ratePerQtl * job.quantityQtl * 100) / 100,
        commodityWeight: job.quantityQtl,
        marketFee: 0,
        tradeTypeId: FIXED.tradeTypeId,
        exportTypeId: null,
        quantityUnits: "QTL",
        pricePerUnit: job.ratePerQtl,
        unitName: "Quintal క్వింటాల్",
        isOwnProduction: false,
      },
    ],
  };
}

async function createOrder(job) {
  const r = await api("POST", "/purchase/save", await orderPayload(job), "/purchaseDetails");
  const poId = String(r.data).trim();
  if (!/^\d{6,}$/.test(poId)) throw new Error(`Unexpected reply when saving the order: ${errText(r.data)}`);
  return poId;
}

async function openOrders() {
  const r = await api("GET", `/primaryPermit/commodity-data?tradeType=${FIXED.tradeTypeId}`, undefined, "/primaryPermit");
  return Array.isArray(r.data) ? r.data : [];
}

// An order takes a moment to appear for permits.
async function orderRow(poId) {
  for (let i = 0; i < 4; i++) {
    if (i) await sleep(2000);
    const row = (await openOrders()).find((x) => String(x.poId) === String(poId));
    if (row) return row;
  }
  return null;
}

// An order an earlier try saved without the ERP hearing its number: same day,
// supplier, town, weight and rate, nothing drawn from it, not another lorry's.
async function findLostOrder(job) {
  const since = istDay(new Date(job.createdAt));
  const same = (a, b) => norm(a) === norm(b);
  const hit = (await openOrders()).find(
    (x) =>
      String(x.poDate) >= since &&
      !job.usedPoIds.includes(String(x.poId)) &&
      Number(x.commodityId) === FIXED.commodityId &&
      same(x.supplierName, job.supplierName) &&
      same(x.importAddress, job.sourceTown) &&
      Number(x.initialCommodityWeight) === job.quantityQtl &&
      Number(x.availableCommodityWeight) === job.quantityQtl &&
      Number(x.costPerUnit) === job.ratePerQtl,
  );
  return hit ? String(hit.poId) : null;
}

// ---------------------------------------------------------------- permit
async function validateQuantity(row, job) {
  const v = await api(
    "POST",
    "/primaryPermit/validateSelectedCommodities",
    { poTradeIds: [row.poId], quantities: [job.quantityQtl], stateCodes: [row.stateCode], tradeType: FIXED.tradeTypeId },
    "/primaryPermit",
  );
  if (!v.data || v.data.status !== "success" || v.data.message !== "valid") throw new Error(`The portal refused the weight: ${errText(v.data)}`);
}

function permitPayload(row, job, dist, now = new Date()) {
  const start = new Date(now.getTime() + 10 * 60 * 1000); // the portal's own default
  const tt = tripTimes(dist.km, FIXED.speedKmph[job.vehicleType], start);
  const village = FIXED.villages[job.destinationVillage];
  return {
    start,
    validUntil: tt.validUntil,
    payload: {
      permitDetails: {
        tradeTypeId: FIXED.tradeTypeId,
        sellingToWhomTypeId: null,
        endUserName: "",
        endUserMobile: "",
        endUserAadhar: "",
        endUserGstNo: "",
        transporterName: job.transporterName,
        transporterMobile: job.transporterMobile,
        invoiceNo: "",
        wagonFilePath: "",
        sourceLocation: `${row.importAddress}, ${row.stateName}`,
        sourceStateCode: Number(row.stateCode),
        sourceDistrictCode: Number(row.districtCode),
        sourceMandalCode: Number(row.mandalCode),
        sourceVillageCode: Number(row.villageCode),
        estimatedHours: tt.estimatedHours,
        destinationLocation: `${village.name}, ${FIXED.mandal.name}, ${FIXED.district.name}, Andhra Pradesh`,
        destinationStateCode: FIXED.homeState,
        destinationDistrictCode: FIXED.district.code,
        destinationMandalCode: FIXED.mandal.code,
        destinationVillageCode: village.code,
        sourceLatitude: dist.from.lat,
        sourceLongitude: dist.from.lon,
        destinationLatitude: dist.to.lat,
        destinationLongitude: dist.to.lon,
        estimatedDistanceKm: dist.km,
        calculatedDistanceKm: dist.km,
        tripStartDate: istStamp(start),
        permitValidUntil: istStamp(tt.validUntil),
        vehicleTypeCode: job.vehicleType,
        vehicleNo: job.vehicleNumber,
        stockAddress: FIXED.stockAddress,
        sellingToTraderMobile: "",
        exportType: row.exportType,
      },
      commodities: [
        {
          stateCode: row.stateCode,
          commodityId: row.commodityId,
          poTradeId: row.poTradeId,
          exportType: row.exportType,
          isProcessed: row.isProcessed || false,
          costPerUnit: Number(row.costPerUnit),
          saleValuePerUnit: 0,
          poId: row.poId,
          quantityUnitCode: row.quantityUnitCode,
          commodityWeight: job.quantityQtl,
          isPreviousStock: row.isPreviousStock || false,
          isParentMarketFeePaid: row.isParentMarketFeePaid || false,
        },
      ],
    },
  };
}

// Returns the permit number, or null when the portal says yes but gives none.
async function generate(payload) {
  const r = await api("POST", "/primaryPermit/generate", payload, "/primaryPermit");
  if (!r.data || r.data.status !== "success") throw new Error(`The portal did not generate the permit: ${errText(r.data)}`);
  return /^\d+$/.test(String(r.data.resultData)) ? String(r.data.resultData) : null;
}

const plate = (v) => String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

// Permits for this lorry made since the job was started, newest first.
async function permitsFor(job) {
  const since = new Date(job.createdAt);
  const r = await api(
    "POST",
    "/admin/all-permits/report",
    { fromDate: istDay(since), toDate: istDay(new Date()) },
    "/PrimaryPermitReport",
  );
  return (Array.isArray(r.data) ? r.data : [])
    .filter(
      (x) =>
        plate(x.vehicleNo) === job.vehicleNumber &&
        !job.usedPermitIds.includes(String(x.permitId)) &&
        norm(x.sourceLocation) === norm(`${job.sourceTown}, ${job.sourceState}`) &&
        String(x.permitCreatedOn || "") >= istStamp(new Date(since.getTime() - 60 * 1000)),
    )
    .sort((a, b) => Number(b.permitId) - Number(a.permitId));
}

async function downloadPdf(permitId) {
  const r = await api(
    "POST",
    "/pdf/primaryPermitPDF",
    { permitId: Number(permitId), aadhar: S && S.aadhar, emergencyPermitParentId: 0 },
    "/PrimaryPermitReport",
    { binary: true },
  );
  if (!r.buf || r.buf.subarray(0, 4).toString() !== "%PDF") throw new Error("the portal did not return a PDF");
  return r.buf;
}

// Report times ("2026-12-12T14:27:39") are Indian time without a zone.
const fromIstStamp = (s) =>
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(String(s)) ? new Date(`${String(s).slice(0, 19)}+05:30`) : null;

module.exports = {
  FIXED,
  SessionExpired,
  hasSession,
  firmName,
  keepAlive,
  refresh,
  refreshError,
  loginEnds,
  checkLogin,
  getCaptcha,
  signIn,
  signOut,
  roadDistance,
  createOrder,
  orderRow,
  findLostOrder,
  validateQuantity,
  permitPayload,
  generate,
  permitsFor,
  downloadPdf,
  fromIstStamp,
  _test: { orderPayload, tripTimes, istStamp },
};
