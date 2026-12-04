/**
 * NEXUS HUB — VALD Bridge Edge Function v3
 * ───────────────────────────────────────────────────────────────────────────────
 * Built from VALD official API documentation (support.vald.com):
 *   · How to integrate with VALD APIs
 *   · A guide to using the External Profiles API
 *   · A guide to using the External ForceDecks API
 *
 * ARCHITECTURE
 *   Auth        → https://auth.prd.vald.com/oauth/token (audience: vald-api-external)
 *   Profiles    → https://prd-{r}-api-externalprofile.valdperformance.com
 *   ForceDecks  → https://prd-{r}-api-extforcedecks.valdperformance.com
 *
 * ENDPOINTS
 *   Athletes : GET /profiles?tenantId=X
 *   Tests    : GET /tests?tenantId=X&modifiedFromUtc=Y&profileId=Z
 *              (falls back to /v2019q3/teams/{tenantId}/tests?athleteId=Z&modifiedFrom=Y)
 *   Detail   : GET /v2019q3/teams/{tenantId}/tests/{testId}/trials
 *   Trials   : GET /v2019q3/teams/{tenantId}/tests/{testId}/trials (action=trials)
 *              Same URL as Detail, but returns EVERY trial/rep instead of
 *              picking one "primary" trial — for intra-session comparison.
 *
 * NOTES
 *   - /tests is primarily metadata; when metric results are present they are mapped too
 *     so the existing report hub keeps working.
 *   - Metric values: value × definition.resultUnitScaleFactor = display unit.
 *   - modifiedFromUtc is REQUIRED on /tests.
 *   - VALD returns 204 with an empty body when there are no results.
 *
 * ISOMETRIC TESTS (solL/solR/gasL/gasR)
 *   Confirmed against live /trials data for Jess Ball's "SEICR" (Seated
 *   Isometric Calf Raise) and "STICR" (Standing Isometric Calf Raise) tests:
 *   these are two SEPARATE single-muscle test records — each one just reports
 *   PEAK_VERTICAL_FORCE (+ FORCE_AT_50/100/150/200MS) per leg. There is no
 *   single test that reports both a "soleus" and a "gastrocnemius" reading —
 *   solL/solR is simply "this isometric test's peak force per leg", generic
 *   across SEICR/STICR/IMTP/ASH/etc. gasL/gasR previously guessed
 *   FORCE_AT_250MS, which does not exist on either calf protocol (confirmed
 *   live — both max out at FORCE_AT_200MS) — it has been widened to fall
 *   back to FORCE_AT_200MS so it reflects a real "late force" reading instead
 *   of always being null. The frontend (ValdReportHub) now labels these cards
 *   using the test's own mapped name (e.g. "Seated Isometric Calf Raise —
 *   Peak Force") rather than hardcoded Soleus/Gastrocnemius labels, since
 *   which muscle a given reading represents depends entirely on which test
 *   type it came from.
 */

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { getServiceRoleKey } from "../_shared/supabaseAdmin.ts";

// ── CORS ──────────────────────────────────────────────────────────────────────

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

// ── REGIONAL BASE URLS ────────────────────────────────────────────────────────
// VALD_REGION accepts short codes (eu/us/au) or raw region codes (euw/use/aue).

const REGION_ALIASES: Record<string, string> = { eu: "euw", us: "use", au: "aue" };

function regionCode(): string {
  const raw = (Deno.env.get("VALD_REGION") ?? "euw").toLowerCase();
  return REGION_ALIASES[raw] ?? raw;
}

function profilesBase(): string {
  return `https://prd-${regionCode()}-api-externalprofile.valdperformance.com`;
}

function forcedecksBase(): string {
  return `https://prd-${regionCode()}-api-extforcedecks.valdperformance.com`;
}

// ── AUTH ──────────────────────────────────────────────────────────────────────
// VALD's token endpoint is quota limited per client. Each cold edge isolate would
// otherwise mint its own token, which quickly trips "Client quota exceeded" (429).
// So the token is cached in the database and shared by every isolate.

let _token = "";
let _expiry = 0;
let _inflight: Promise<string> | null = null;
const TOKEN_SKEW_MS = 15_000;

const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SB_KEY = getServiceRoleKey();
const CACHE_URL = `${SB_URL}/rest/v1/vald_token_cache`;
const sbHeaders = {
  apikey: SB_KEY,
  Authorization: `Bearer ${SB_KEY}`,
  "Content-Type": "application/json",
};

function tokenExpiry(token: string, fallback: number): number {
  try {
    const payloadPart = token.split(".")[1];
    if (!payloadPart) return fallback;
    const normalized = payloadPart.replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(normalized)) as { exp?: number };
    return typeof payload.exp === "number" ? payload.exp * 1000 : fallback;
  } catch {
    return fallback;
  }
}

async function readCachedToken(): Promise<{ token: string; expiresAt: number } | null> {
  if (!SB_URL || !SB_KEY) return null;
  try {
    const res = await fetch(`${CACHE_URL}?id=eq.default&select=access_token,expires_at`, {
      headers: sbHeaders,
    });
    if (!res.ok) return null;
    const rows = await res.json();
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row?.access_token) return null;
    const token = row.access_token as string;
    const storedExpiry = Date.parse(row.expires_at);
    return { token, expiresAt: tokenExpiry(token, storedExpiry) };
  } catch {
    return null;
  }
}

async function writeCachedToken(token: string, expiresAt: number): Promise<void> {
  if (!SB_URL || !SB_KEY) return;
  try {
    await fetch(`${CACHE_URL}?on_conflict=id`, {
      method: "POST",
      headers: { ...sbHeaders, Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify({
        id: "default",
        access_token: token,
        expires_at: new Date(expiresAt).toISOString(),
        updated_at: new Date().toISOString(),
      }),
    });
  } catch {
    // Cache write failures are non-fatal.
  }
}

async function requestToken(forceRefresh = false): Promise<string> {
  const clientId = Deno.env.get("VALD_CLIENT_ID") ?? "";
  const clientSecret = Deno.env.get("VALD_CLIENT_SECRET") ?? "";
  if (!clientId || !clientSecret) {
    throw new Error("VALD_CLIENT_ID and VALD_CLIENT_SECRET Supabase Secrets are not set");
  }

  // Another isolate may already have minted a valid token.
  const cached = await readCachedToken();
  if (!forceRefresh && cached && Date.now() < cached.expiresAt - TOKEN_SKEW_MS) {
    _token = cached.token;
    _expiry = cached.expiresAt;
    return _token;
  }

  // Give another isolate time to finish a refresh, then adopt its token rather
  // than sending simultaneous requests to VALD's quota-limited auth endpoint.
  if (!forceRefresh) {
    await new Promise((resolve) => setTimeout(resolve, 150 + Math.random() * 600));
    const raced = await readCachedToken();
    if (raced && Date.now() < raced.expiresAt - TOKEN_SKEW_MS) {
      _token = raced.token;
      _expiry = raced.expiresAt;
      return _token;
    }
  }

  let lastError = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      const refreshed = await readCachedToken();
      if (refreshed && refreshed.token !== cached?.token && Date.now() < refreshed.expiresAt - TOKEN_SKEW_MS) {
        _token = refreshed.token;
        _expiry = refreshed.expiresAt;
        return _token;
      }
    }

    const res = await fetch("https://auth.prd.vald.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        audience: "vald-api-external", // REQUIRED — missing = auth failure
      }),
    });

    if (res.ok) {
      const data = await res.json();
      _token = data.access_token as string;
      const fallbackExpiry = Date.now() + (data.expires_in as number) * 1000;
      _expiry = tokenExpiry(_token, fallbackExpiry);
      await writeCachedToken(_token, _expiry);
      return _token;
    }

    lastError = `${res.status}: ${await res.text()}`;
    if (res.status !== 429) break;
    const retryAfter = Number(res.headers.get("retry-after"));
    const delay = Number.isFinite(retryAfter) && retryAfter > 0
      ? retryAfter * 1000
      : 2000 * (attempt + 1) + Math.random() * 1000;
    await new Promise((r) => setTimeout(r, delay));
  }

  // Quota exhausted — fall back to the last cached token even if it is past our
  // safety margin; VALD tokens usually remain valid a little longer.
  if (cached?.token) {
    _token = cached.token;
    _expiry = Date.now() + 60_000;
    return _token;
  }

  throw new Error(`VALD auth failed (${lastError})`);
}

async function getToken(forceRefresh = false): Promise<string> {
  if (!forceRefresh && _token && Date.now() < _expiry - TOKEN_SKEW_MS) return _token;
  if (forceRefresh) {
    _token = "";
    _expiry = 0;
  }
  if (!_inflight) {
    _inflight = requestToken(forceRefresh).finally(() => {
      _inflight = null;
    });
  }
  return await _inflight;
}

// ── HTTP HELPER ───────────────────────────────────────────────────────────────

async function get(url: string): Promise<{ status: number; body: unknown }> {
  let token = await getToken();
  let res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });

  // A token can be revoked before its advertised expiry. Invalidate it and
  // perform exactly one forced refresh rather than failing repeatedly.
  if (res.status === 401) {
    token = await getToken(true);
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
  }

  if (res.status === 204) return { status: 204, body: null };
  if (!res.ok) throw new Error(`VALD API ${res.status} at ${url}: ${await res.text()}`);

  const text = await res.text();
  if (!text.trim()) return { status: res.status, body: null };
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    throw new Error(`VALD API returned non-JSON at ${url}: ${text.slice(0, 200)}`);
  }
}

// ── METRIC EXTRACTION ─────────────────────────────────────────────────────────
// definition.result is the metric string ID; limb: Both | Left | Right | Trial | Asym

interface ValdResultDef {
  result?: string;
  name?: string;
  unit?: string;
  resultUnitScaleFactor?: number;
}

interface ValdResult {
  resultId?: number;
  value: number;
  limb?: string;
  repeat?: number;
  result?: string;
  resultUnitScaleFactor?: number;
  definition?: ValdResultDef;
}

function resultId(r: ValdResult): string {
  return r.definition?.result ?? r.result ?? String(r.resultId ?? "UNKNOWN");
}

function scale(r: ValdResult): number {
  return r.definition?.resultUnitScaleFactor ?? r.resultUnitScaleFactor ?? 1;
}

/**
 * Look up a metric by string ID.
 * ForceDecks reports bilateral values with limb "Trial" (and sometimes "Both"),
 * so bilateral lookups accept either.
 */
function metric(results: ValdResult[], id: string, limb = "Both"): number | null {
  const limbs = limb === "Both" ? ["Both", "Trial"] : [limb];
  for (const l of limbs) {
    const r = results.find((m) => resultId(m) === id && (m.limb ?? "Both") === l);
    if (r) return Math.round(r.value * scale(r) * 100) / 100;
  }
  return null;
}

/** First non-null metric across a list of candidate IDs. */
function firstMetric(results: ValdResult[], ids: string[], limb = "Both"): number | null {
  for (const id of ids) {
    const v = metric(results, id, limb);
    if (v != null) return v;
  }
  return null;
}

function allMetrics(results: ValdResult[]): Record<string, number> {
  const map: Record<string, number> = {};
  results.forEach((r) => {
    map[`${resultId(r)}_${r.limb ?? "Both"}`] = Math.round(r.value * scale(r) * 100) / 100;
  });
  return map;
}

// Picks the single most representative trial/rep out of a multi-rep test
// session, instead of trials[0] (whichever rep VALD happened to return
// first - not necessarily the athlete's best or most representative
// attempt). Mirrors handleDetail()'s existing primaryTrial selection
// (highest JUMP_HEIGHT, with the HOP_BEST_JUMP_HEIGHT fallback for
// hop-family tests) so every caller picks a trial the same way. Confirmed
// live (24 Nov 2026) this was the root cause of Jess Ball's Single Leg Jump
// report showing a -160 N/s Early Force Development reading: hydrateTestMetrics()
// (used by the /tests list endpoint the report pulls from) was reading
// trials[0] unconditionally, which for that session happened to be her
// highest jump but also her single worst early-RFD rep of six. The other
// five reps that session ranged +420 to +1340 N/s.
function pickBestTrial(trials: Record<string, unknown>[]): Record<string, unknown> {
  if (trials.length === 0) return {};
  const height = (t: Record<string, unknown>): number => {
    const r = (t.results ?? []) as ValdResult[];
    return firstMetric(r, ID_HEIGHT, "Both") ?? allMetrics(r)["HOP_BEST_JUMP_HEIGHT_Trial"] ?? 0;
  };
  return trials.reduce((a, b) => (height(b) > height(a) ? b : a));
}

// Metric string IDs verified against live /trials responses.
// CC Athletics documents "Jump Height (ft)" as VALD's flight-time method
// (JUMP_HEIGHT), confirmed live against VALD's /resultdefinitions — not the
// impulse-momentum method (JUMP_HEIGHT_IMP_MOM), a different calculation CC
// does not list as equivalent. Flight-time now takes priority.
const ID_HEIGHT = ["JUMP_HEIGHT", "JUMP_HEIGHT_IMP_MOM", "IMPULSE_JUMP_HEIGHT"];
const ID_RSI_MOD = ["RSI_MODIFIED", "RSI_MODIFIED_IMP_MOM"];
// VALD's real id for CC Athletics' plain "RSI" (Flight Time : Contraction
// Time ratio) is FLIGHT_CONTRACTION_TIME_RATIO, confirmed live. None of the
// three candidates below exist in VALD's result definitions, so this always
// silently fell through to RSI_MODIFIED (a different formula) wherever it
// was used as a fallback.
const ID_RSI = ["FLIGHT_CONTRACTION_TIME_RATIO", "RSI", "REACTIVE_STRENGTH_INDEX", "REACTIVE_STR_IDX"];
const ID_PEAK_POWER = ["PEAK_TAKEOFF_POWER", "PEAK_PROPULSIVE_POWER", "PEAK_PROPULSIVE_PWR"];
const ID_CONTACT = [
  "GROUND_CONTACT_TIME",
  "CONTRACTION_TIME",
  "CONTACT_TIME",
  "TOUCHDOWN_TO_TAKEOFF_DURATION",
];
// Early-force (50ms) capacity for isometric tests. Confirmed from live /trials
// data (Standing/Seated Isometric Calf Raise): FORCE_AT_50MS results exist per
// limb ("Left"/"Right") within a single bilateral trial, same shape as
// PEAK_FORCE (→ solL/solR) and FORCE_AT_250MS (→ gasL/gasR) below.
const ID_FORCE_50MS = ["FORCE_AT_50MS", "FORCE_50MS", "EARLY_FORCE_CAPACITY"];
// Early force DEVELOPMENT (rate) for JUMP tests — distinct from the isometric
// "early force capacity" (a force level) above. Confirmed live against Jess
// Ball's Single Leg Jump /trials data (24 Nov 2026): VALD reports
// CONCENTRIC_RFD / CONCENTRIC_RFD_50 / _100 / _200 / _MAX for jump-family
// tests, tagged limb "Trial" at the result level exactly like JUMP_HEIGHT —
// NOT "RFD"/"AVG_RFD"/"MEAN_RFD"/"PEAK_RFD" as docs/metric-mapping.md's
// unconfirmed candidate list guessed (none of those IDs exist in VALD's
// /resultdefinitions catalogue; confirmed via a live pull of all 532
// definitions). CONCENTRIC_RFD_50 is the literal "first 50ms of the
// concentric/takeoff phase" reading CC Athletics calls Average Rate of Force
// Development for jumps (docs/cc-athletics-metric-map.md, Squat Jump table).
const ID_CONCENTRIC_RFD = ["CONCENTRIC_RFD"];
const ID_CONCENTRIC_RFD_MAX = ["CONCENTRIC_RFD_MAX"];
const ID_CONCENTRIC_RFD_50 = ["CONCENTRIC_RFD_50"];
// Hop Test / Single Leg Hop Test (continuous rhythmic hopping, no
// countermovement-to-takeoff rep) never reports CONCENTRIC_RFD_50 — confirmed
// live against Jess Ball's Single Leg Hop Test /trials data (25 Nov 2026):
// zero CONCENTRIC_RFD results of any kind for this test type. It does report
// HOP_BEST_LANDING_RFD instead — a landing-phase (not takeoff) rate of force
// development, tagged limb "Trial" per rep exactly like HOP_BEST_JUMP_HEIGHT.
// Arguably the more relevant "how fast" metric for a test that's fundamentally
// about reactive landing stiffness rather than a concentric drive.
const ID_HOP_LANDING_RFD = ["HOP_BEST_LANDING_RFD"];

/** Flat metric fields consumed by ValdReportHub / valdToCCAthletics. */
function flatMetrics(results: ValdResult[]) {
  // Build raw map once — used for fallback lookups that firstMetric() misses.
  // Confirmed from live VALD API: CONTACT_TIME (DJ/SLDJ) and HOP_BEST_* (HJ/SLHJ)
  // are present in allMetrics() but not found by firstMetric() due to resultId mismatch.
  const raw = allMetrics(results);
  const r = (k: string): number | null => (raw[k] != null ? raw[k] : null);

  const stdCT = firstMetric(results, ID_CONTACT, "Both");

  // HJ / SLHJ: all metrics use HOP_BEST_* prefix (confirmed from live /trials response)
  const hopH = r("HOP_BEST_JUMP_HEIGHT_Trial");
  const hopRSI = r("HOP_BEST_RSI_Trial");
  const hopCT = r("HOP_BEST_CONTACT_TIME_Trial");

  return {
    cmjH: firstMetric(results, ID_HEIGHT, "Both"),
    cmjHL: firstMetric(results, ID_HEIGHT, "Left"),
    cmjHR: firstMetric(results, ID_HEIGHT, "Right"),
    cmjRSI: (() => { const v = firstMetric(results, ID_RSI_MOD, "Both"); return v != null ? Math.round(v / 100 * 10000) / 10000 : null; })(),
    // Plain RSI (CC Athletics "rsi" key) = Flight Time : Contraction Time
    // ratio. Distinct from cmjRSI/djRSI/pjRSI above, which are the
    // *modified* RSI (jump-height / contact-time) formula CC calls
    // "modified_rsi". Additive — does not change any existing field.
    rsiFlightContraction: firstMetric(results, ID_RSI, "Both"),
    cmjPP: firstMetric(results, ID_PEAK_POWER, "Both"),
    cmjAsym:
      firstMetric(results, ID_HEIGHT, "Asym") ??
      metric(results, "PEAK_TAKEOFF_FORCE", "Asym") ??
      metric(results, "ASYM_INDEX", "Both"),
    // Rate of force development (concentric/takeoff phase) — bilateral.
    // CONCENTRIC_RFD = CC Athletics' "Average Rate of Force Development"
    // (avg_rfd). CONCENTRIC_RFD_50 = the first-50ms "early" window, the
    // jump-family equivalent of isometric's Early Force Capacity.
    concRfd: firstMetric(results, ID_CONCENTRIC_RFD, "Both") ?? firstMetric(results, ID_CONCENTRIC_RFD_MAX, "Both"),
    concRfd50: firstMetric(results, ID_CONCENTRIC_RFD_50, "Both"),
    djH: firstMetric(results, ID_HEIGHT, "Both"),
    djRSI: firstMetric(results, ID_RSI, "Both") ?? firstMetric(results, ID_RSI_MOD, "Both"),
    // Raw map fallback: CONTACT_TIME_Trial confirmed = 0.23s (DJ) / 0.34s (SLDJ) in live data
    djCT: stdCT ?? r("CONTACT_TIME_Trial"),
    // Raw map fallback: HOP_BEST_* confirmed in live HJ/SLHJ /trials response
    pjH: firstMetric(results, ID_HEIGHT, "Both") ?? hopH,
    // pjRSI: for hop tests this comes from HOP_BEST_RSI which is ALREADY in m/s
    // For CMJ-family, RSI_MODIFIED is in cm/s and needs /100
    // We detect which by checking if hopRSI exists (hop tests) vs standard RSI (CMJ)
    pjRSI: (function() {
      var hopVal = hopRSI; // HOP_BEST_RSI_Trial — already m/s
      if (hopVal != null) return Math.round(hopVal * 1000) / 1000;
      var stdVal = firstMetric(results, ID_RSI_MOD, "Both") || firstMetric(results, ID_RSI, "Both");
      // RSI_MODIFIED is cm/s for CMJ family -> divide by 100 to get m/s
      return stdVal != null ? Math.round(stdVal / 100 * 10000) / 10000 : null;
    }()),
    pjCT: stdCT ?? hopCT,
  };
}

// ── HANDLERS ──────────────────────────────────────────────────────────────────────

async function handleAthletes(tenantId: string) {
  const { body } = await get(`${profilesBase()}/profiles?${new URLSearchParams({ tenantId })}`);
  const list = (Array.isArray(body)
    ? body
    : ((body as Record<string, unknown>)?.profiles ??
      (body as Record<string, unknown>)?.data ??
      [])) as Record<string, unknown>[];

  // Join vald_profile_metadata for sex/weight/height/sport/position/team
  let metaMap: Record<string, Record<string, unknown>> = {};
  try {
    const metaRes = await fetch(`${Deno.env.get("SUPABASE_URL")}/rest/v1/vald_profile_metadata?select=*`, { headers: { apikey: getServiceRoleKey(), Authorization: `Bearer ${getServiceRoleKey()}` } });
    if (metaRes.ok) { const rows = await metaRes.json() as Record<string,unknown>[]; rows.forEach(r => { metaMap[r.profile_id as string] = r; }); }
  } catch { /* non-fatal */ }
  const athletes = list
    .map((p) => {
      const id = (p.profileId ?? p.id ?? "") as string;
      const meta = metaMap[id] ?? {};
      return {
        id,
        number: p.externalId ?? p.syncId ?? "",
        name: `${p.givenName ?? ""} ${p.familyName ?? ""}`.trim(),
        givenName: p.givenName ?? "",
        familyName: p.familyName ?? "",
        dob: p.dateOfBirth ?? "",
        sex: (meta.sex as string | undefined) ?? (p.sex as string | undefined) ?? (p.gender as string | undefined) ?? "",
        teams: (() => {
          const teamArr = (p.teams as { name: string }[] | undefined) ??
            (p.groups as { name: string }[] | undefined) ?? [];
          return teamArr.map((t) => t.name).join(", ");
        })(),
        weightKg: (meta.weight_kg as number | undefined) ?? null,
        heightCm: (meta.height_cm as number | undefined) ?? null,
        position: (meta.position as string | undefined) ?? "",
        sport: (meta.sport as string | undefined) ?? "",
        team: (meta.team as string | undefined) ?? "",
        notes: (meta.notes as string | undefined) ?? "",
      };
    })
    .sort((a, b) => (a.name as string).localeCompare(b.name as string));

  return { athletes, count: athletes.length };
}

function tenYearsAgoIso(): string {
  const d = new Date();
  d.setFullYear(d.getFullYear() - 10);
  return d.toISOString();
}

async function handleTests(tenantId: string, athleteId: string, modifiedFromUtc?: string) {
  const from =
    modifiedFromUtc && !Number.isNaN(Date.parse(modifiedFromUtc))
      ? new Date(modifiedFromUtc).toISOString()
      : tenYearsAgoIso();

  const base = forcedecksBase();

  // Preferred (documented) endpoint, with fallback to the legacy team-scoped route.
  const candidates = [
    `${base}/tests?${new URLSearchParams({ tenantId, modifiedFromUtc: from, profileId: athleteId })}`,
    `${base}/v2019q3/teams/${tenantId}/tests?${new URLSearchParams({ athleteId, modifiedFrom: from })}`,
  ];

  let body: unknown = null;
  let status = 204;
  let lastErr: unknown = null;

  for (const url of candidates) {
    try {
      const res = await get(url);
      status = res.status;
      body = res.body;
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      console.warn("[vald-bridge] tests endpoint failed, trying fallback:", String(err));
    }
  }
  if (lastErr) throw lastErr;

  if (status === 204 || body == null) return { tests: [], count: 0 };

  const raw = body as Record<string, unknown>;
  const list = (Array.isArray(body) ? body : (raw.tests ?? raw.data ?? [])) as Record<string, unknown>[];

  const tests = list
    .map((t) => {
      const results = (t.results ?? []) as ValdResult[];
      const recorded = (t.recordedDateUtc ?? t.recordedUTC ?? "") as string;
      return {
        id: (t.testId ?? t.id) as string,
        date: typeof recorded === "string" ? recorded.slice(0, 10) : "",
        modifiedDate: t.modifiedDateUtc ?? t.modifiedUTC ?? null,
        type: t.testType ?? t.type ?? "Unknown",
        profileId: t.profileId ?? athleteId,
        tenantId: t.tenantId ?? tenantId,
        recordingId: t.recordingId ?? null,
        notes: t.notes ?? "",
        ...flatMetrics(results),
      };
    })
    .sort((a, b) => (b.date as string).localeCompare(a.date as string));

  // /tests is metadata-only. Hydrate metric values from /trials so the report
  // hub and CC Athletics charts receive populated fields.
  await hydrateTestMetrics(tenantId, tests);

  return { tests, count: tests.length };
}

type TestRow = { id: string; cmjH: number | null } & Record<string, unknown>;

const MAX_HYDRATE = 40;
const HYDRATE_CONCURRENCY = 6;

async function hydrateTestMetrics(tenantId: string, tests: TestRow[]) {
  const pending = tests.filter((t) => t.id && t.cmjH == null).slice(0, MAX_HYDRATE);

  for (let i = 0; i < pending.length; i += HYDRATE_CONCURRENCY) {
    const batch = pending.slice(i, i + HYDRATE_CONCURRENCY);
    await Promise.all(
      batch.map(async (t) => {
        try {
          const trials = await fetchAllTrials(tenantId, t.id);
          const results = (pickBestTrial(trials).results ?? []) as ValdResult[];
          Object.assign(t, flatMetrics(results));

          // Single-limb-per-rep tests (Single Leg Jump, Single Leg Squat
          // Jump, etc.) never populate cmjHL/cmjHR above: ForceDecks tags
          // each trial's OWN results "Trial" (not "Left"/"Right") for these
          // - only the parent trial object's own .limb field says which leg
          // performed that rep (confirmed against VALD's External
          // ForceDecks API guide). flatMetrics()'s result-level "Left"/
          // "Right" lookup can never see that, so it always returns null
          // here - same root cause handleDetail() already works around for
          // its own djL/djR fields, just not applied to this list endpoint
          // until now. Fill in the same way: group trials by trial.limb,
          // take the best (highest jump height) trial per side, read that
          // trial's own height result.
          if (t.cmjHL == null || t.cmjHR == null) {
            const trialLimbs = trials.map((tr) => String((tr as Record<string, unknown>).limb ?? "Both"));
            const isUnilateral = trialLimbs.some((l) => l === "Left" || l === "Right") && !trialLimbs.includes("Both");
            if (isUnilateral) {
              // HOP_BEST_JUMP_HEIGHT (Single Leg Hop Test / HJ family) is a
              // separate metric ID from the CMJ/SLJ family's ID_HEIGHT list
              // - confirmed from live /trials data (18 Nov 2026 Jess Ball
              // SLHJ session: 2 trials, Left=7.18cm / Right=5.72cm, both
              // tagged limb:"Trial" at the result level, same as JUMP_HEIGHT
              // is for SLJ). Use the same allMetrics() raw-map fallback
              // flatMetrics() already relies on for this metric family,
              // rather than firstMetric(), to stay consistent with the
              // documented resultId-mismatch workaround above.
              const getH = (tr: Record<string, unknown>): number => {
                const trResults = (tr.results ?? []) as ValdResult[];
                const viaId = firstMetric(trResults, ID_HEIGHT, "Both");
                if (viaId != null) return viaId;
                return allMetrics(trResults)["HOP_BEST_JUMP_HEIGHT_Trial"] ?? 0;
              };
              const leftTrials = trials.filter((tr) => (tr as Record<string, unknown>).limb === "Left");
              const rightTrials = trials.filter((tr) => (tr as Record<string, unknown>).limb === "Right");
              if (t.cmjHL == null && leftTrials.length > 0) {
                const best = leftTrials.reduce((a, b) => (getH(b as Record<string, unknown>) > getH(a as Record<string, unknown>) ? b : a));
                const bestResults = ((best as Record<string, unknown>).results ?? []) as ValdResult[];
                t.cmjHL = firstMetric(bestResults, ID_HEIGHT, "Both") ?? allMetrics(bestResults)["HOP_BEST_JUMP_HEIGHT_Trial"] ?? null;
              }
              if (t.cmjHR == null && rightTrials.length > 0) {
                const best = rightTrials.reduce((a, b) => (getH(b as Record<string, unknown>) > getH(a as Record<string, unknown>) ? b : a));
                const bestResults = ((best as Record<string, unknown>).results ?? []) as ValdResult[];
                t.cmjHR = firstMetric(bestResults, ID_HEIGHT, "Both") ?? allMetrics(bestResults)["HOP_BEST_JUMP_HEIGHT_Trial"] ?? null;
              }
              if (t.cmjAsym == null && typeof t.cmjHL === "number" && typeof t.cmjHR === "number") {
                const maxH = Math.max(t.cmjHL, t.cmjHR);
                t.cmjAsym = maxH > 0 ? (Math.abs(t.cmjHL - t.cmjHR) / maxH) * 100 : null;
              }
            }
          }

          // Early force DEVELOPMENT per limb (CONCENTRIC_RFD_50 for jump-style
          // tests, HOP_BEST_LANDING_RFD for Hop-family tests) for the same
          // single-limb-per-rep tests as above — identical root cause and
          // identical fix shape as the cmjHL/cmjHR block directly above:
          // group trials by their own trial.limb field, then read that
          // trial's own RFD result (tagged "Trial"/"Both" at the result level
          // regardless of which leg performed the rep). Picks the same "best"
          // (highest jump height) trial per side used for cmjHL/cmjHR above,
          // so every per-limb KPI on a given side comes from the one
          // representative rep for that side. Both rfd50L/R and
          // hopLandingRfdL/R are read from the same best-per-side trial —
          // whichever metric that test type actually reports ends up
          // populated, the other stays null (fine, since a given test type
          // only ever reports one of the two; see ID_HOP_LANDING_RFD above).
          if (t.rfd50L == null || t.rfd50R == null || t.hopLandingRfdL == null || t.hopLandingRfdR == null) {
            const trialLimbs2 = trials.map((tr) => String((tr as Record<string, unknown>).limb ?? "Both"));
            const isUnilateral2 = trialLimbs2.some((l) => l === "Left" || l === "Right") && !trialLimbs2.includes("Both");
            if (isUnilateral2) {
              const getH2 = (tr: Record<string, unknown>): number => {
                const trResults = (tr.results ?? []) as ValdResult[];
                const viaId = firstMetric(trResults, ID_HEIGHT, "Both");
                if (viaId != null) return viaId;
                return allMetrics(trResults)["HOP_BEST_JUMP_HEIGHT_Trial"] ?? 0;
              };
              const leftTrials2 = trials.filter((tr) => (tr as Record<string, unknown>).limb === "Left");
              const rightTrials2 = trials.filter((tr) => (tr as Record<string, unknown>).limb === "Right");
              if ((t.rfd50L == null || t.hopLandingRfdL == null) && leftTrials2.length > 0) {
                const best = leftTrials2.reduce((a, b) => (getH2(b as Record<string, unknown>) > getH2(a as Record<string, unknown>) ? b : a));
                const bestResults = ((best as Record<string, unknown>).results ?? []) as ValdResult[];
                if (t.rfd50L == null) t.rfd50L = firstMetric(bestResults, ID_CONCENTRIC_RFD_50, "Both") ?? null;
                if (t.hopLandingRfdL == null) t.hopLandingRfdL = firstMetric(bestResults, ID_HOP_LANDING_RFD, "Both") ?? null;
              }
              if ((t.rfd50R == null || t.hopLandingRfdR == null) && rightTrials2.length > 0) {
                const best = rightTrials2.reduce((a, b) => (getH2(b as Record<string, unknown>) > getH2(a as Record<string, unknown>) ? b : a));
                const bestResults = ((best as Record<string, unknown>).results ?? []) as ValdResult[];
                if (t.rfd50R == null) t.rfd50R = firstMetric(bestResults, ID_CONCENTRIC_RFD_50, "Both") ?? null;
                if (t.hopLandingRfdR == null) t.hopLandingRfdR = firstMetric(bestResults, ID_HOP_LANDING_RFD, "Both") ?? null;
              }
            }
          }
        } catch (err) {
          console.warn(`[vald-bridge] trial hydration failed for ${t.id}:`, String(err));
        }
      }),
    );
  }
}

async function fetchTrialResults(tenantId: string, testId: string): Promise<ValdResult[]> {
  const trials = await fetchAllTrials(tenantId, testId);
  return (pickBestTrial(trials).results ?? []) as ValdResult[];
}

// Returns every trial object for a test (id, limb, results, etc.) rather
// than just the first trial's results - fetchTrialResults() above narrows to
// that for its existing callers, but hydrateTestMetrics() also needs each
// trial's own .limb field to split single-limb-per-rep tests by side (see
// comment there). Same underlying VALD call handleDetail()/handleTrials()
// already make - no extra request against VALD's quota-limited API.
async function fetchAllTrials(tenantId: string, testId: string): Promise<Record<string, unknown>[]> {
  const { status, body } = await get(
    `${forcedecksBase()}/v2019q3/teams/${tenantId}/tests/${testId}/trials`,
  );
  if (status === 204 || body == null) return [];
  return (Array.isArray(body)
    ? body
    : ((body as Record<string, unknown>).trials ?? [body])) as Record<string, unknown>[];
}

async function handleDetail(tenantId: string, testId: string) {
  const { status, body } = await get(
    `${forcedecksBase()}/v2019q3/teams/${tenantId}/tests/${testId}/trials`,
  );

  if (status === 204 || body == null) return { trialCount: 0, raw: {} };

  const trials = (Array.isArray(body)
    ? body
    : ((body as Record<string, unknown>).trials ?? [body])) as Record<string, unknown>[];

  // Detect unilateral test by trial.limb values
  const trialLimbs = trials.map(t => String((t as Record<string,unknown>).limb ?? "Both"));
  const isUnilateral = trialLimbs.some(l => l === "Left" || l === "Right") && !trialLimbs.includes("Both");
  const getH = (t: Record<string,unknown>): number => {
    const r = ((t.results ?? []) as ValdResult[]);
    return firstMetric(r, ID_HEIGHT, "Both") ?? 0;
  };
  const primaryTrial = isUnilateral
    ? trials.reduce((a, b) => getH(b as Record<string,unknown>) > getH(a as Record<string,unknown>) ? b : a, trials[0]) as Record<string,unknown>
    : (trials[0] ?? {}) as Record<string, unknown>;

  const results = (primaryTrial.results ?? []) as ValdResult[];
  const allR = allMetrics(results); // shared raw map — reused for limb fallbacks

  // Shared helper for the cmjHL/cmjHR/cmjAsym and rfd50L/rfd50R/rfd50Asym
  // blocks below — mirrors hydrateTestMetrics()'s own getH, which also
  // checks HOP_BEST_JUMP_HEIGHT so hop-family tests reached via /detail pick
  // a genuinely-best trial per side instead of tying at 0.
  const getHAny = (t: Record<string, unknown>): number => {
    const r = (t.results ?? []) as ValdResult[];
    return firstMetric(r, ID_HEIGHT, "Both") ?? allMetrics(r)["HOP_BEST_JUMP_HEIGHT_Trial"] ?? 0;
  };
  const leftTrialsD = trials.filter((t) => (t as Record<string, unknown>).limb === "Left");
  const rightTrialsD = trials.filter((t) => (t as Record<string, unknown>).limb === "Right");
  const bestLeftD = leftTrialsD.length > 0
    ? leftTrialsD.reduce((a, b) => (getHAny(b as Record<string, unknown>) > getHAny(a as Record<string, unknown>) ? b : a))
    : null;
  const bestRightD = rightTrialsD.length > 0
    ? rightTrialsD.reduce((a, b) => (getHAny(b as Record<string, unknown>) > getHAny(a as Record<string, unknown>) ? b : a))
    : null;
  const bestLeftResultsD = bestLeftD ? ((bestLeftD as Record<string, unknown>).results ?? []) as ValdResult[] : null;
  const bestRightResultsD = bestRightD ? ((bestRightD as Record<string, unknown>).results ?? []) as ValdResult[] : null;

  return {
    trialCount: trials.length,
    limb: primaryTrial.limb ?? null,
    raw: allR,
    ...flatMetrics(results),

    // Extended CMJ metrics (IDs verified against live /trials payloads)
    avgBrakingForce: firstMetric(results, ["MEAN_ECCENTRIC_BRAKING_FORCE", "AVG_BRAKING_FORCE"]),
    avgPropulsiveForce: firstMetric(results, ["MEAN_TAKEOFF_FORCE", "AVG_PROPULSIVE_FORCE"]),
    avgBrakingPower: firstMetric(results, ["MEAN_ECCENTRIC_POWER", "AVG_BRAKING_POWER"]),
    avgPropulsivePower: firstMetric(results, ["MEAN_CONCENTRIC_POWER", "AVG_PROPULSIVE_POWER"]),
    peakPropForce: firstMetric(results, ["PEAK_TAKEOFF_FORCE", "PEAK_CONCENTRIC_FORCE", "PEAK_PROPULSIVE_FORCE"]),
    netImpulse: firstMetric(results, ["POSITIVE_TAKEOFF_IMPULSE", "CONCENTRIC_IMPULSE", "NET_IMPULSE"]),
    brakingDuration: firstMetric(results, ["BRAKING_PHASE_DURATION", "BRAKING_DURATION"]),
    takeoffVelocity: firstMetric(results, ["TAKEOFF_VELOCITY", "PEAK_TAKEOFF_VELOCITY"]),
    flightTime: metric(results, "FLIGHT_TIME", "Both") ?? allR["HOP_BEST_FLIGHT_TIME_Trial"] ?? null,
    bodyWeight: metric(results, "BODY_WEIGHT", "Both"),
    // NOTE: this key used to be declared twice with the identical expression
    // (a harmless but sloppy duplicate-key bug from an earlier edit) — now
    // declared once.
    rfdMax: firstMetric(results, ["PEAK_RFD", "MAX_RFD", "RFD_AT_150MS", "RFD_AT_250MS"]) ?? allR["RFD_AT_150MS_Trial"] ?? allR["RFD_AT_250MS_Trial"] ?? null,

    // Per-limb: unilateral tests have trial.limb=Left/Right; get best per limb
    djL: (function() {
      var lt = trials.filter(function(t) { return t.limb === "Left"; });
      if (lt.length > 0) {
        var leftBest = lt.reduce(function(a,b) { return getH(b) > getH(a) ? b : a; });
        var lr = leftBest.results || [];
        return firstMetric(lr, ID_HEIGHT, "Both");
      }
      return metric(results, "PEAK_LANDING_FORCE", "Left") || firstMetric(results, ID_HEIGHT, "Left") || allR["HOP_BEST_AVERAGE_FORCE_Left"] || null;
    }()),
    djR: (function() {
      var rt = trials.filter(function(t) { return t.limb === "Right"; });
      if (rt.length > 0) {
        var rightBest = rt.reduce(function(a,b) { return getH(b) > getH(a) ? b : a; });
        var rr = rightBest.results || [];
        return firstMetric(rr, ID_HEIGHT, "Both");
      }
      return metric(results, "PEAK_LANDING_FORCE", "Right") || firstMetric(results, ID_HEIGHT, "Right") || allR["HOP_BEST_AVERAGE_FORCE_Right"] || null;
    }()),
    djAsym: allR["HOP_BEST_AVERAGE_FORCE_Asym"] || firstMetric(results, ID_HEIGHT, "Asym") || metric(results, "PEAK_LANDING_FORCE", "Asym") || null,
    pjCT: firstMetric(results, ID_CONTACT, "Both") ?? allR["HOP_BEST_CONTACT_TIME_Trial"] ?? null,

    // Jump height per limb for single-limb-per-rep tests (SLJ, SLSJ, etc.)
    // viewed at the single-test /detail level — mirrors hydrateTestMetrics()'s
    // list-level fix for the exact same root cause: a unilateral rep's own
    // JUMP_HEIGHT result is tagged limb "Trial" (inherited from the parent
    // trial), never "Left"/"Right", so the ...flatMetrics(results) spread
    // above always leaves cmjHL/cmjHR null here - only grouping trials by
    // their own trial.limb field (as djL/djR already do, just above, for
    // Drop Jump peak landing force) can recover it. Without this,
    // valdToCCAthletics.ts's calculateLimbSymmetry() and toJumpMetrics()
    // - which both fall back to cmjHL/cmjHR for jump-height symmetry
    // whenever no genuine per-limb force reading exists, true for every VALD
    // single-leg jump test - have nothing to read, and the report shows
    // "No limb symmetry data available for this test yet" even though VALD
    // has the data. Confirmed live (24 Nov 2026): Jess Ball's Single Leg
    // Jump test has 6 trials, 3 tagged limb "Left" / 3 "Right", each
    // trial's own JUMP_HEIGHT result tagged limb "Trial" - identical shape
    // to the SLHJ case hydrateTestMetrics() already handles, just reached
    // through a different endpoint (/detail instead of /tests).
    //
    // Reuses the bestLeftResultsD/bestRightResultsD computed once above
    // (shared with the rfd50L/rfd50R block below) rather than recomputing
    // the best trial per side twice.
    cmjHL: bestLeftResultsD
      ? (firstMetric(bestLeftResultsD, ID_HEIGHT, "Both") ?? allMetrics(bestLeftResultsD)["HOP_BEST_JUMP_HEIGHT_Trial"] ?? null)
      : (flatMetrics(results).cmjHL ?? null),
    cmjHR: bestRightResultsD
      ? (firstMetric(bestRightResultsD, ID_HEIGHT, "Both") ?? allMetrics(bestRightResultsD)["HOP_BEST_JUMP_HEIGHT_Trial"] ?? null)
      : (flatMetrics(results).cmjHR ?? null),
    cmjAsym: (function(): number | null {
      if (!bestLeftResultsD || !bestRightResultsD) return flatMetrics(results).cmjAsym ?? null;
      const lVal = firstMetric(bestLeftResultsD, ID_HEIGHT, "Both") ?? allMetrics(bestLeftResultsD)["HOP_BEST_JUMP_HEIGHT_Trial"] ?? null;
      const rVal = firstMetric(bestRightResultsD, ID_HEIGHT, "Both") ?? allMetrics(bestRightResultsD)["HOP_BEST_JUMP_HEIGHT_Trial"] ?? null;
      if (lVal == null || rVal == null) return null;
      const maxH = Math.max(lVal, rVal);
      return maxH > 0 ? (Math.abs(lVal - rVal) / maxH) * 100 : null;
    }()),

    // Early force DEVELOPMENT per limb (CONCENTRIC_RFD_50) at the /detail
    // level — same root cause and same fix shape as cmjHL/cmjHR directly
    // above (and hydrateTestMetrics()'s list-level twin): the result's own
    // "limb" is always "Trial"/"Both" regardless of which leg performed the
    // rep, so only grouping by the TRIAL's own .limb field recovers true
    // per-side values. Live-verified against Jess Ball's Single Leg Jump
    // test (24 Nov 2026): Left trials' CONCENTRIC_RFD_50 = -160 / 1340 / 880
    // N/s, Right trials' = 640 / 420 / -160 N/s — same 6-trial, 3-Left/
    // 3-Right shape as the jump-height data above, read from the same
    // best-per-side trial so every per-limb KPI for a given side comes from
    // one representative rep.
    rfd50L: bestLeftResultsD ? (firstMetric(bestLeftResultsD, ID_CONCENTRIC_RFD_50, "Both") ?? null) : null,
    rfd50R: bestRightResultsD ? (firstMetric(bestRightResultsD, ID_CONCENTRIC_RFD_50, "Both") ?? null) : null,
    // Landing-phase RFD per limb for Hop-family tests (see ID_HOP_LANDING_RFD
    // above) — same best-per-side trial as rfd50L/R, read via the same
    // bestLeftResultsD/bestRightResultsD computed once above.
    hopLandingRfdL: bestLeftResultsD ? (firstMetric(bestLeftResultsD, ID_HOP_LANDING_RFD, "Both") ?? null) : null,
    hopLandingRfdR: bestRightResultsD ? (firstMetric(bestRightResultsD, ID_HOP_LANDING_RFD, "Both") ?? null) : null,

    // Isometric — generic per-test peak force and "late" force, Left/Right.
    // solL/solR = PEAK_FORCE / PEAK_VERTICAL_FORCE, confirmed present on both
    // SEICR and STICR live trials (and the standard isometric metric family
    // generally). These are NOT soleus-specific — the name is historical;
    // what they represent depends on which test produced them (the frontend
    // labels the card using the test's own mapped name).
    solL: firstMetric(results, ["PEAK_FORCE", "PEAK_VERTICAL_FORCE"], "Left"),
    solR: firstMetric(results, ["PEAK_FORCE", "PEAK_VERTICAL_FORCE"], "Right"),
    // gasL/gasR = "late" isometric force reading, Left/Right. FORCE_AT_250MS
    // does not exist on SEICR/STICR (confirmed live — both protocols only go
    // up to FORCE_AT_200MS), so it now falls back to FORCE_AT_200MS instead
    // of always resolving to null.
    gasL: firstMetric(results, ["FORCE_AT_250MS", "FORCE_250MS", "FORCE_AT_200MS", "FORCE_200MS"], "Left"),
    gasR: firstMetric(results, ["FORCE_AT_250MS", "FORCE_250MS", "FORCE_AT_200MS", "FORCE_200MS"], "Right"),
    // Early-force (50ms) capacity per limb — same shape as gasL/gasR above.
    // Confirmed from live /trials data (Jess Ball Standing/Seated Isometric
    // Calf Raise, 18 Nov 2026): FORCE_AT_50MS appears tagged "Left" and
    // "Right" within the same bilateral trial. Feeds
    // valdToCCAthletics.ts's force_50ms_left/force_50ms_right, which is what
    // the report's Force Expression Symmetry card reads — previously always
    // "Not available" because nothing populated those two fields.
    fiftyL: firstMetric(results, ID_FORCE_50MS, "Left"),
    fiftyR: firstMetric(results, ID_FORCE_50MS, "Right"),
  };
}

// Shared per-trial extractor — same metric-lookup logic handleDetail() uses
// for its single "primary" trial, but applied to EVERY trial so intra-
// session (rep-to-rep) comparison is possible. Deliberately duplicates a
// subset of handleDetail()'s extraction rather than refactoring it, to
// avoid touching the already-verified primary-trial behaviour.
function trialRow(t: Record<string, unknown>, index: number) {
  const results = (t.results ?? []) as ValdResult[];
  const allR = allMetrics(results);
  return {
    trialId: (t.id ?? null) as string | null,
    repeatIndex: index,
    limb: (t.limb ?? "Both") as string,
    startTime: (t.startTime ?? null) as number | null,
    endTime: (t.endTime ?? null) as number | null,
    raw: allR,
    ...flatMetrics(results),
    // Isometric — generic per-rep peak force / late force, Left/Right.
    // Same candidate IDs and FORCE_AT_200MS fallback as handleDetail()'s
    // solL/solR/gasL/gasR (see the ISOMETRIC TESTS doc comment above).
    solL: firstMetric(results, ["PEAK_FORCE", "PEAK_VERTICAL_FORCE"], "Left"),
    solR: firstMetric(results, ["PEAK_FORCE", "PEAK_VERTICAL_FORCE"], "Right"),
    gasL: firstMetric(results, ["FORCE_AT_250MS", "FORCE_250MS", "FORCE_AT_200MS", "FORCE_200MS"], "Left"),
    gasR: firstMetric(results, ["FORCE_AT_250MS", "FORCE_250MS", "FORCE_AT_200MS", "FORCE_200MS"], "Right"),
  };
}

// Returns EVERY trial/rep for a test, not just the one handleDetail() picks
// as "primary". Confirmed live: a single VALD test can return multiple trial
// objects (one of Jess Ball's tests returned 3 separate trials) — this is
// what makes intra-session (rep-to-rep) comparison possible on the VALD
// side, matching the per-jump/per-hop/per-trial granularity CC Athletics'
// own get_athletes endpoint already returns natively. Same underlying VALD
// call as handleDetail() — no extra request against VALD's quota-limited API.
async function handleTrials(tenantId: string, testId: string) {
  const { status, body } = await get(
    `${forcedecksBase()}/v2019q3/teams/${tenantId}/tests/${testId}/trials`,
  );

  if (status === 204 || body == null) return { testId, trialCount: 0, trials: [] };

  const rawTrials = (Array.isArray(body)
    ? body
    : ((body as Record<string, unknown>).trials ?? [body])) as Record<string, unknown>[];

  const trials = rawTrials.map((t, i) => trialRow(t, i));

  return { testId, trialCount: trials.length, trials };
}

// ── RAW RECORDING (force trace) ─────────────────────────────────────────────
// VALD granted ForceDecks /recording endpoint access (Dec 2026) -- raw force
// trace curves, mirroring the CC Athletics raw-CSV approach used for Pedley
// phase analysis (see docs/cc-athletics-metric-map.md). VALD returns the
// sample data inline as JSON (recordingDataHeader + recordingData rows)
// rather than a CSV download URL.

interface ValdRecording {
  id?: string;
  recordingInfo?: string;
  recordingType?: string;
  recordingOutput?: string;
  samplingFrequency?: number;
  duration?: number;
  recordingDataHeader?: string[];
  recordingData?: number[][];
}

/**
 * Normalises VALD column-header + row-array recording into a generic
 * per-sample shape so phase-analysis / chart code does not need to know
 * VALD exact header strings (these vary by recordingOutput/test type --
 * e.g. ForceZ, CentreOfPressureX, CentreOfPressureY, ForceComponents).
 */
function normaliseRecording(rec: ValdRecording) {
  const header = rec.recordingDataHeader ?? [];
  const rows = rec.recordingData ?? [];

  const findIdx = (pattern: RegExp) => header.findIndex((h) => pattern.test(h));
  const timeIdx = findIdx(/time/i);
  const zLeftIdx = findIdx(/^z\s*left$/i);
  const zRightIdx = findIdx(/^z\s*right$/i);
  const zIdx = findIdx(/^z$/i); // single-plate / combined bilateral recordings

  const samples = rows.map((row) => {
    const time = timeIdx >= 0 ? row[timeIdx] : null;
    const forceLeft = zLeftIdx >= 0 ? row[zLeftIdx] : null;
    const forceRight = zRightIdx >= 0 ? row[zRightIdx] : null;
    const forceSingle = zIdx >= 0 ? row[zIdx] : null;
    const forceTotal =
      forceLeft != null && forceRight != null ? forceLeft + forceRight : forceSingle;
    return { time, forceLeft, forceRight, forceTotal };
  });

  return {
    samplingFrequency: rec.samplingFrequency ?? null,
    duration: rec.duration ?? null,
    recordingType: rec.recordingType ?? null,
    recordingOutput: rec.recordingOutput ?? null,
    sampleCount: samples.length,
    samples,
  };
}

async function handleRecording(tenantId: string, testId: string) {
  const { status, body } = await get(
    `${forcedecksBase()}/v2019q3/teams/${tenantId}/tests/${testId}/recording?includeSampleData=true`,
  );
  if (status === 204 || body == null) return { hasTrace: false, samples: [] };

  const rec = body as ValdRecording;
  if (!rec.recordingData?.length) return { hasTrace: false, samples: [] };

  return { hasTrace: true, ...normaliseRecording(rec) };
}

// ── REQUEST AUTHORIZATION ────────────────────────────────────────────────────
// This endpoint returns every athlete/test in the whole VALD tenant and has no
// scoping of its own. Supabase's default verify_jwt setting only requires *a*
// valid JWT on the request - the public anon key (already embedded in the app
// bundle by design, see framework.md Section 5) is itself a valid JWT, and the
// frontend's own callBridge() falls back to sending that anon key whenever
// there is no logged-in session. Without a check here, anyone who pulled the
// anon key out of the bundle could call this function directly with no
// account at all and pull every team's athlete list and force-plate test
// data - the same class of gap already closed on fetch-cc-data (see
// framework.md Section 3, item 15 / PR #21). This requires a real logged-in
// user's access token instead of just any valid JWT.
async function requireAuthenticatedUser(req: Request): Promise<Response | null> {
  const authHeader = req.headers.get("authorization") ?? "";
  const token = authHeader.replace("Bearer ", "");
  const authClient = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    getServiceRoleKey()
  );
  const { data: userData, error: authError } = await authClient.auth.getUser(token);
  if (authError || !userData?.user) {
    return new Response(
      JSON.stringify({ error: "Authentication required", code: "VALD_AUTH_REQUIRED" }),
      { status: 401, headers: { ...CORS, "Content-Type": "application/json" } },
    );
  }
  return null;
}

// ── MAIN ──────────────────────────────────────────────────────────────────────

serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

  const authFailure = await requireAuthenticatedUser(req);
  if (authFailure) return authFailure;

  try {
    const url = new URL(req.url);
    const action = url.searchParams.get("action") ?? "athletes";
    const tenantId = Deno.env.get("VALD_TENANT_ID") ?? "";
    if (!tenantId) throw new Error("VALD_TENANT_ID Supabase Secret is not set");

    let payload: unknown;

    if (action === "athletes") {
      payload = await handleAthletes(tenantId);
    } else if (action === "tests") {
      const athleteId = url.searchParams.get("athleteId") ?? "";
      if (!athleteId) throw new Error("athleteId is required");
      const from =
        url.searchParams.get("modifiedFromUtc") ??
        url.searchParams.get("modifiedFrom") ??
        undefined;
      payload = await handleTests(tenantId, athleteId, from);
    } else if (action === "detail") {
      const testId = url.searchParams.get("testId") ?? "";
      if (!testId) throw new Error("testId is required");
      payload = await handleDetail(tenantId, testId);
    } else if (action === "recording") {
      const testId = url.searchParams.get("testId") ?? "";
      if (!testId) throw new Error("testId is required");
      payload = await handleRecording(tenantId, testId);
    } else if (action === "details") {
      // Batched detail — one request (and one auth token) for many tests,
      // which avoids hammering the VALD auth quota from the browser.
      const ids = (url.searchParams.get("testIds") ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 30);
      if (!ids.length) throw new Error("testIds is required");

      const details: Record<string, unknown>[] = [];
      for (const id of ids) {
        try {
          details.push({ id, ...(await handleDetail(tenantId, id)) });
        } catch (_e) {
          details.push({ id, trialCount: 0, raw: {} });
        }
      }
      payload = { details, count: details.length };
    } else if (action === "trials") {
      // All trials/reps for a test — powers intra-session (rep-to-rep)
      // comparison, matching CC Athletics' native per-rep granularity.
      const testId = url.searchParams.get("testId") ?? "";
      if (!testId) throw new Error("testId is required");
      payload = await handleTrials(tenantId, testId);
    } else {
      throw new Error(`Unknown action "${action}". Valid: athletes | tests | detail | details | recording | trials`);
    }

    return new Response(JSON.stringify(payload), {
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[vald-bridge]", msg);
    const quotaLimited = msg.includes("VALD auth failed (429:");
    return new Response(JSON.stringify({
      error: quotaLimited
        ? "VALD is temporarily rate-limiting authentication. Please wait before retrying."
        : msg,
      code: quotaLimited ? "VALD_AUTH_RATE_LIMITED" : "VALD_BRIDGE_ERROR",
    }), {
      status: quotaLimited ? 503 : 500,
      headers: {
        ...CORS,
        "Content-Type": "application/json",
        ...(quotaLimited ? { "Retry-After": "60" } : {}),
      },
    });
  }
});
