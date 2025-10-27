import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

// ---- Config & CLI ----
const args = process.argv.slice(2);
const getFlag = (name, def = undefined) => {
  const idx = args.indexOf(name);
  if (idx >= 0) {
    const val = args[idx + 1];
    if (!val || val.startsWith("--")) return true;
    return val;
  }
  return def;
};

const DRY_RUN = !!getFlag("--dry", false);
const PAGE_LIMIT = Number(getFlag("--limit", 5));
const START_PAGE = Number(getFlag("--page", 1));

// Load .env if present (minimal, no dotenv dep)
const envPath = path.resolve(process.cwd(), ".env");
if (await fs
  .access(envPath)
  .then(() => true)
  .catch(() => false)) {
  const text = readFileSync(envPath, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m) {
      const [, k, vRaw] = m;
      // Strip quotes if present
      const v = vRaw.replace(/^['"]|['"]$/g, "");
      if (!process.env[k]) process.env[k] = v;
    }
  }
}

const API_KEY = process.env.API_KEY || "";
const BASE_URL = getFlag("--base", process.env.BASE_URL || "https://assessment.ksensetech.com/api");

if (!API_KEY) {
  console.error("Missing API_KEY (set in .env or environment).");
  process.exit(1);
}

// ---- Helpers ----
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const jitter = (base) => Math.round(base * (0.7 + Math.random() * 0.6)); // ±30%

async function fetchJSON(url, opts = {}, attempt = 1) {
  const MAX_ATTEMPTS = 6;
  try {
    const res = await fetch(url, {
      ...opts,
      headers: {
        ...(opts.headers || {}),
        "x-api-key": API_KEY,
      },
    });

    if ([429, 500, 503].includes(res.status)) {
      if (attempt >= MAX_ATTEMPTS) {
        throw new Error(`HTTP ${res.status} after ${attempt} attempts`);
      }
      const wait = jitter(300 * Math.pow(2, attempt - 1));
      console.warn(`Retrying ${url} (status ${res.status}) in ${wait}ms...`);
      await sleep(wait);
      return fetchJSON(url, opts, attempt + 1);
    }

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status} ${res.statusText}: ${body}`);
    }

    return await res.json();
  } catch (err) {
    if (attempt >= MAX_ATTEMPTS) throw err;
    const wait = jitter(300 * Math.pow(2, attempt - 1));
    console.warn(`Network error on ${url}: ${(err && err.message) || err}. Retrying in ${wait}ms...`);
    await sleep(wait);
    return fetchJSON(url, opts, attempt + 1);
  }
}

function getFirstString(...values) {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

function coerceNumber(v) {
  if (v == null) return undefined;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const clean = v.replace(/[^\d.\-]/g, ""); // remove units like '°F', 'mmHg'
    if (!clean) return undefined;
    const n = Number(clean);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function parseBP(patient) {
  // Accept various layouts
  // e.g. patient.bp = "120/80" or { systolic, diastolic }, or inside patient.vitals, etc.
  const p = patient || {};
  let systolic, diastolic;
  // direct
  systolic = coerceNumber(p.systolic ?? p.bp_systolic ?? p.bpSystolic);
  diastolic = coerceNumber(p.diastolic ?? p.bp_diastolic ?? p.bpDiastolic);
  // nested
  if (p.bp && typeof p.bp === "object") {
    systolic = systolic ?? coerceNumber(p.bp.systolic);
    diastolic = diastolic ?? coerceNumber(p.bp.diastolic);
  }
  if (p.vitals && typeof p.vitals === "object") {
    const v = p.vitals;
    systolic = systolic ?? coerceNumber(v.systolic ?? v.bp_systolic ?? v.bpSystolic);
    diastolic = diastolic ?? coerceNumber(v.diastolic ?? v.bp_diastolic ?? v.bpDiastolic);
    if (typeof v.bp === "string") {
      const m = v.bp.match(/(\d+)\s*\/\s*(\d+)/);
      if (m) {
        systolic = systolic ?? Number(m[1]);
        diastolic = diastolic ?? Number(m[2]);
      }
    }
  }
  // combined string
  for (const key of ["bp", "bloodPressure", "blood_pressure"]) {
    const val = p[key];
    if (typeof val === "string") {
      const m = val.match(/(\d+)\s*\/\s*(\d+)/);
      if (m) {
        systolic = systolic ?? Number(m[1]);
        diastolic = diastolic ?? Number(m[2]);
      }
    } else if (val && typeof val === "object") {
      systolic = systolic ?? coerceNumber(val.systolic);
      diastolic = diastolic ?? coerceNumber(val.diastolic);
    }
  }

  const valid =
    Number.isFinite(systolic) &&
    Number.isFinite(diastolic) &&
    systolic > 0 &&
    diastolic > 0;

  return valid ? { systolic, diastolic } : null;
}

function parseTempF(patient) {
  const p = patient || {};
  let t;
  t = coerceNumber(p.temperatureF ?? p.tempF ?? p.temp ?? p.temperature);
  if (!Number.isFinite(t) && p.vitals && typeof p.vitals === "object") {
    const v = p.vitals;
    t = coerceNumber(v.temperatureF ?? v.tempF ?? v.temp ?? v.temperature);
  }
  // detect invalid keywords
  const raw =
    p.temperatureF ?? p.tempF ?? p.temp ?? p.temperature ??
    (p.vitals ? (p.vitals.temperatureF ?? p.vitals.tempF ?? p.vitals.temp ?? p.vitals.temperature) : undefined);
  if (typeof raw === "string" && /temp[_\- ]?error|invalid|n\/a/i.test(raw)) {
    return null;
  }
  return Number.isFinite(t) ? t : null;
}

function parseAge(patient) {
  const p = patient || {};
  let a = coerceNumber(p.age ?? p.patientAge);
  if (Number.isFinite(a)) return a;
  // derive from dob
  const dob = p.dob ?? p.dateOfBirth ?? (p.demographics && p.demographics.dob);
  if (typeof dob === "string" && dob.trim()) {
    const d = new Date(dob);
    if (!isNaN(d.getTime())) {
      const now = new Date();
      let age = now.getUTCFullYear() - d.getUTCFullYear();
      const m = now.getUTCMonth() - d.getUTCMonth();
      if (m < 0 || (m === 0 && now.getUTCDate() < d.getUTCDate())) {
        age--;
      }
      if (age >= 0 && age < 150) return age;
    }
  }
  return null;
}

function extractId(patient) {
  return (
    getFirstString(patient.id, patient.patientId, patient.patient_id, patient._id, patient.uid) ||
    String(patient.id || patient.patientId || patient.patient_id || "")
  );
}

// ---- Scoring ----
function bpScore(bp) {
  if (!bp) return 0;
  const s = bp.systolic;
  const d = bp.diastolic;

  // Determine category by rules (choose higher risk if they differ)
  const scoreS =
    s >= 140 ? 3 :
    s >= 130 ? 2 :
    s >= 120 ? 1 : 0; // s < 120 -> 0; 120-129 ->1; 130-139 ->2; >=140 ->3

  const scoreD =
    d >= 90 ? 3 :
    d >= 80 ? 2 : 0; // d <80 ->0; 80-89 ->2; >=90 ->3

  return Math.max(scoreS, scoreD);
}

function tempScore(t) {
  if (t == null) return 0;
  if (t >= 101.0) return 2;
  if (t >= 99.6 && t <= 100.9) return 1;
  return 0; // <= 99.5
}

function ageScore(a) {
  if (a == null) return 0;
  if (a > 65) return 2;
  if (a >= 40 && a <= 65) return 1;
  return 0; // < 40
}

// ---- Main ----
async function fetchAllPatients() {
  const patients = [];
  let page = START_PAGE;
  let hasNext = true;

  while (hasNext) {
    const url = `${BASE_URL}/patients?page=${page}&limit=${PAGE_LIMIT}`;
    const json = await fetchJSON(url);
    const list = Array.isArray(json?.patients) ? json.patients : json?.data || [];
    for (const p of list) patients.push(p);

    const pg = json?.pagination || {};
    hasNext = !!pg.hasNext;
    page = (pg.page || page) + 1;
  }
  return patients;
}

function analyzePatients(patients) {
  const highRisk = new Set();
  const fever = new Set();
  const dataIssues = new Set();

  for (const p of patients) {
    const id = extractId(p);
    if (!id) continue;

    const bp = parseBP(p);
    const t = parseTempF(p);
    const a = parseAge(p);

    const invalidBP = !bp;
    const invalidT = t == null;
    const invalidA = a == null;

    if (invalidBP || invalidT || invalidA) dataIssues.add(id);
    if (t != null && t >= 99.6) fever.add(id);

    const total = bpScore(bp) + tempScore(t) + ageScore(a);
    if (total >= 4) highRisk.add(id);
  }

  return {
    high_risk_patients: Array.from(highRisk),
    fever_patients: Array.from(fever),
    data_quality_issues: Array.from(dataIssues),
  };
}

async function submitResults(payload) {
  const url = `${BASE_URL}/submit-assessment`;
  const res = await fetchJSON(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  return res;
}

(async function main() {
  console.log("Base URL:", BASE_URL);
  console.log("Fetching patients with pagination & retries ...");
  const patients = await fetchAllPatients();
  console.log(`Fetched ${patients.length} patients.`);

  console.log("Analyzing & scoring ...");
  const payload = analyzePatients(patients);

  if (DRY_RUN) {
    console.log("\n--- DRY RUN: Submission payload ---\n");
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  console.log("Submitting assessment ...");
  const response = await submitResults(payload);
  console.log("\n--- API Response ---\n");
  console.log(JSON.stringify(response, null, 2));
})().catch((err) => {
  console.error("Fatal error:", err?.message || err);
  process.exit(1);
});
