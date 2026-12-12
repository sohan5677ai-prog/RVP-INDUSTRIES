// RVP ERP - APMC helper. Runs on a server in India.
//
// The APMC portal only answers Indian connections, so the ERP (hosted abroad)
// cannot reach it. This program asks the ERP for APMC work, does it on the
// portal and reports back. When the portal wants a sign-in, the CAPTCHA picture
// goes to the ERP screen and a person types it there.
const fs = require("fs");
const path = require("path");

try {
  process.loadEnvFile(path.join(__dirname, "..", ".env"));
} catch {}

const portal = require("./portal");

const ERP_URL = (process.env.ERP_URL || "").replace(/\/+$/, "");
const KEY = process.env.APMC_HELPER_KEY || "";
const MOBILE = process.env.APMC_MOBILE || "";
const PASSWORD = process.env.APMC_PASSWORD || "";
const LOG_FILE = path.join(__dirname, "..", "helper.log");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) {
  const line = `${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}  ${msg}`;
  console.log(line);
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 2e6) fs.renameSync(LOG_FILE, `${LOG_FILE}.old`);
    fs.appendFileSync(LOG_FILE, `${line}\n`);
  } catch {}
}

// ---------------------------------------------------------------- ERP
async function erp(method, url, body, { pdf = false } = {}) {
  const r = await fetch(`${ERP_URL}/api/apmc-helper${url}`, {
    method,
    headers: {
      "x-apmc-helper-key": KEY,
      ...(body ? { "Content-Type": pdf ? "application/pdf" : "application/json" } : {}),
    },
    body: body ? (pdf ? body : JSON.stringify(body)) : undefined,
    signal: AbortSignal.timeout(75000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`ERP ${r.status}: ${j.error || r.statusText}`), { status: r.status });
  return j;
}

// For things that have already happened on the portal: keep telling the ERP
// until it hears, because forgetting means a second order or permit.
async function mustTell(url, body, opts) {
  for (let i = 0; ; i++) {
    try {
      return await erp("POST", url, body, opts);
    } catch (e) {
      // The ERP heard and said no: asking again gets the same answer.
      if (i >= 8 || [400, 409, 413].includes(e.status)) throw e;
      log(`ERP not answering (${e.message}) - telling it again`);
      await sleep(Math.min(30000, 2000 * 2 ** i));
    }
  }
}

class Stopped extends Error {}

function jobCtl(job) {
  const url = `/jobs/${job.id}`;
  const update = async (data) => {
    const r = await erp("POST", url, data);
    if (r.status === "CANCELLED") throw new Stopped("Stopped from the ERP");
    if (r.status === "FAILED" && data.status !== "FAILED") throw new Stopped("The ERP gave up on this job");
    return r;
  };
  return {
    update,
    step: (step, msg = step) => {
      log(`[${job.id}] ${msg}`);
      return update({ step, log: msg });
    },
    // Facts, not progress: recorded even when someone has pressed Stop.
    fact: (data) => {
      log(`[${job.id}] ${data.log}`);
      return mustTell(url, data);
    },
    get: () => erp("GET", url),
  };
}

// ---------------------------------------------------------------- sign-in
async function signIn(job, ctl) {
  if (!MOBILE || !PASSWORD) throw new Error("APMC_MOBILE / APMC_PASSWORD are not set on the helper machine");
  const until = Date.now() + 12 * 60 * 1000;
  let error = null;
  for (let attempt = 1; attempt <= 5 && Date.now() < until; attempt++) {
    const cap = await portal.getCaptcha();
    await ctl.update({
      status: "CAPTCHA",
      step: "Type the CAPTCHA",
      captchaImage: cap.image,
      error,
      log: attempt === 1 ? "The portal needs a sign-in" : "New CAPTCHA",
    });
    let answer = null;
    const answerBy = Math.min(until, Date.now() + 4 * 60 * 1000);
    while (!answer && Date.now() < answerBy) {
      await sleep(1500);
      const j = await ctl.get();
      if (j.status === "CANCELLED" || j.status === "FAILED") throw new Stopped("Stopped from the ERP");
      answer = j.captchaAnswer;
    }
    if (!answer) {
      error = "The CAPTCHA was not typed in time. Here is a new one.";
      continue;
    }
    await ctl.update({ status: "RUNNING", step: "Signing in" });
    try {
      await portal.signIn({ mobile: MOBILE, password: PASSWORD, sessionId: cap.sessionId, captchaText: answer });
      await ctl.step("Signed in", `Signed in as ${portal.firmName()}`);
      return;
    } catch (e) {
      if (!e.refused) throw e;
      log(`[${job.id}] sign-in refused: ${e.message}`);
      // Only a CAPTCHA mistake is worth another go. Repeating a wrong password
      // is how an account gets locked.
      if (!/captcha/i.test(e.message)) throw new Error(`The portal refused the sign-in: ${e.message}`);
      error = `${e.message}. Try the new picture.`;
    }
  }
  throw new Error("The sign-in was not completed");
}

async function ensureSignedIn(job, ctl) {
  if (await portal.keepAlive()) {
    try {
      await portal.checkLogin();
      return;
    } catch (e) {
      if (!(e instanceof portal.SessionExpired)) throw e;
    }
  }
  await signIn(job, ctl);
}

// ---------------------------------------------------------------- permit
async function runPermit(job, ctl) {
  await ctl.step("Checking the sign-in");
  await ensureSignedIn(job, ctl);

  let permitId = job.portalPermitId;
  if (!permitId && job.attempt > 1) {
    // The earlier try may have got its permit and never heard back.
    const made = (await portal.permitsFor(job))[0];
    if (made) {
      permitId = String(made.permitId);
      await ctl.fact({
        portalPermitId: permitId,
        validFrom: portal.fromIstStamp(made.tripStartDate) ?? undefined,
        validUntil: portal.fromIstStamp(made.permitValidUntil) ?? undefined,
        log: `The earlier try had already made permit ${permitId}`,
      });
    }
  }
  if (!permitId) permitId = await makePermit(job, ctl);

  let note = `Permit ${permitId} is ready`;
  try {
    await ctl.fact({ step: "Downloading the PDF", log: "Downloading the PDF" });
    await mustTell(`/jobs/${job.id}/pdf`, await portal.downloadPdf(permitId), { pdf: true });
  } catch (e) {
    note = `Permit ${permitId} is made, but the PDF did not download: ${e.message}`;
  }
  await ctl.fact({ status: "DONE", step: "Done", portalPermitId: permitId, log: note });
}

async function makePermit(job, ctl) {
  // Everything that can fail harmlessly goes before anything is saved.
  await ctl.step("Working out the distance", `Road distance from ${job.sourceTown}, ${job.sourceState}`);
  const dist = await portal.roadDistance(job.sourceTown, job.sourceState);

  let poId = job.portalPoId;
  if (!poId && job.attempt > 1) {
    poId = await portal.findLostOrder(job);
    if (poId) await ctl.fact({ portalPoId: poId, log: `The earlier try had already saved order ${poId}` });
  }
  if (!poId) {
    await ctl.step("Saving the purchase order", `${job.supplierName}: ${job.quantityQtl} quintals at Rs ${job.ratePerQtl}`);
    poId = await portal.createOrder(job);
    await ctl.fact({ portalPoId: poId, log: `Purchase order ${poId} saved` });
  }

  const row = await portal.orderRow(poId);
  if (!row) throw new Error(`Order ${poId} is saved but not open for a permit. Check it on the portal.`);
  if (Number(row.marketFee) > 0)
    throw new Error(`The portal wants a market fee of Rs ${row.marketFee} on order ${poId}. Pay it on the portal, then press Try again.`);
  if (Number(row.availableCommodityWeight) < job.quantityQtl)
    throw new Error(
      `Order ${poId} has only ${row.availableCommodityWeight} quintals left, so a permit may already exist. Check the portal's permit report.`,
    );
  await portal.validateQuantity(row, job);

  // Last chance to stop: ctl.step throws if someone pressed Stop.
  await ctl.step("Generating the permit", `${dist.km} km, vehicle ${job.vehicleNumber}`);
  const { payload, start, validUntil } = portal.permitPayload(row, job, dist);
  let permitId = await portal.generate(payload);
  if (!permitId) permitId = ((await portal.permitsFor(job))[0] || {}).permitId;
  if (!permitId) throw new Error("The portal says the permit is made but gave no number. Press Try again in a minute to find it.");
  permitId = String(permitId);
  await ctl.fact({ portalPermitId: permitId, distanceKm: dist.km, validFrom: start, validUntil, log: `Permit ${permitId} generated` });
  return permitId;
}

async function runJob(job) {
  const ctl = jobCtl(job);
  log(`[${job.id}] ${job.kind} started${job.vehicleNumber ? ` for ${job.vehicleNumber}` : ""}`);
  try {
    if (job.kind === "LOGIN") {
      await ensureSignedIn(job, ctl);
      await ctl.update({ status: "DONE", step: "Signed in", log: "The portal sign-in is ready" });
    } else {
      await runPermit(job, ctl);
    }
  } catch (e) {
    log(`[${job.id}] ${e instanceof Stopped ? "stopped" : "failed"}: ${e.message}`);
    if (e instanceof Stopped) return;
    const noAnswer = e.name === "TimeoutError" || e.message === "fetch failed";
    const error = noAnswer
      ? "The APMC portal did not answer. Press Try again: it checks what was already made first."
      : e.message;
    await mustTell(`/jobs/${job.id}`, { status: "FAILED", error, log: `Failed: ${error}` }).catch(() => {});
  }
}

// Runs about once a minute, between held requests, so the login stays alive.
let lastKeepError = "";
async function keepLogin() {
  if (!portal.hasSession()) return;
  const before = portal.loginEnds();
  const ok = await portal.keepAlive();
  if (!ok) log(`The login lapsed - the next permit will ask for a CAPTCHA. Portal said: ${portal.refreshError() || "nothing"}`);
  else if (portal.loginEnds() > before)
    log(`Login extended to ${new Date(portal.loginEnds()).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata" })}`);
  else if (portal.refreshError() && portal.refreshError() !== lastKeepError) log(`Could not extend the login yet: ${portal.refreshError()}`);
  lastKeepError = portal.refreshError();
}

async function main() {
  if (!ERP_URL || KEY.length < 24) {
    log("ERP_URL or APMC_HELPER_KEY (24+ characters) is missing in .env");
    process.exit(1);
  }
  log(`APMC helper started for ${ERP_URL}. Saved login: ${portal.hasSession() ? "yes" : "no"}`);
  let failures = 0;
  for (;;) {
    try {
      await keepLogin();
      const q = new URLSearchParams({ signedIn: portal.hasSession() ? "1" : "0", firm: portal.firmName() });
      const { job } = await erp("GET", `/poll?${q}`);
      if (failures) log("ERP reachable again.");
      failures = 0;
      if (job) await runJob(job);
    } catch (e) {
      failures++;
      if (failures === 1 || failures % 20 === 0) log(`Cannot reach the ERP (${e.message}) - retrying.`);
      await sleep(Math.min(60000, 3000 * failures));
    }
  }
}

main();
