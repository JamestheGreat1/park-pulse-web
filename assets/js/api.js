import { PARKS, isSingleRiderName, normalizeRideName } from "./data.js?v=2.2.6";

const config = window.PARKPULSE_CONFIG || {};
export const workerBase = String(config.WORKER_BASE || "").replace(/\/$/, "");
const timeoutMs = Number(config.REQUEST_TIMEOUT_MS || 12000);

async function fetchJson(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: { Accept: "application/json", ...(options.headers || {}) },
      cache: "no-store"
    });
    if (!response.ok) {
      const error = new Error(`Request failed (${response.status})`);
      error.status = response.status;
      throw error;
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function normalizedWorkerRide(parkId, ride) {
  return {
    id: String(ride.id),
    parkId: Number(parkId),
    name: String(ride.name || "Attraction"),
    canonicalName: String(ride.canonicalName || ride.name || "Attraction"),
    activeVariant: Boolean(ride.activeVariant),
    rawName: String(ride.rawName || ride.name || "Attraction"),
    aliases: Array.isArray(ride.aliases) ? ride.aliases.map(String) : [],
    land: String(ride.land || "Other"),
    kind: "ride",
    isOpen: Boolean(ride.isOpen),
    operationalStatus: String(ride.operationalStatus || (ride.isOpen ? "OPERATING" : "UNKNOWN")),
    waitTime: ride.waitTime == null ? null : Number.isFinite(Number(ride.waitTime)) ? Math.max(0, Number(ride.waitTime)) : null,
    downSince: ride.downSince || null,
    downMinutes: ride.downMinutes == null ? null : Math.max(0, Number(ride.downMinutes)),
    lastUpdated: ride.lastUpdated || null,
    source: String(ride.source || "unknown"),
    sourceId: ride.sourceId ? String(ride.sourceId) : null,
    sourceStale: Boolean(ride.sourceStale),
    sourceMissing: Boolean(ride.sourceMissing),
    typicalWait: ride.typicalWait == null ? null : Number(ride.typicalWait),
    typicalLow: ride.typicalLow == null ? null : Number(ride.typicalLow),
    typicalHigh: ride.typicalHigh == null ? null : Number(ride.typicalHigh),
    baselineReady: Boolean(ride.baselineReady),
    baselineDays: Number(ride.baselineDays || 0),
    baselineMinutes: Number(ride.baselineMinutes || 0),
    valueRatio: ride.valueRatio == null ? null : Number(ride.valueRatio),
    waitTrend: ride.waitTrend && ["up", "down"].includes(ride.waitTrend.direction) ? {
      direction: ride.waitTrend.direction,
      deltaMinutes: Number(ride.waitTrend.deltaMinutes),
      windowMinutes: Number(ride.waitTrend.windowMinutes)
    } : null
  };
}

function legacyQueueTimesRide(parkId, ride, land) {
  const rawName = String(ride?.name || "Attraction");
  if (isSingleRiderName(rawName)) return null;
  return {
    id: String(ride.id),
    parkId: Number(parkId),
    name: rawName.replace(/[®™]/g, "").trim(),
    rawName,
    aliases: [],
    land: String(land || "Other"),
    kind: "ride",
    isOpen: Boolean(ride.is_open),
    operationalStatus: Boolean(ride.is_open) ? "OPERATING" : "CLOSED",
    waitTime: Math.max(0, Number(ride.wait_time || 0)),
    downSince: null,
    downMinutes: null,
    lastUpdated: ride.last_updated || null,
    source: "queue-times",
    sourceId: String(ride.id),
    sourceStale: false,
    sourceMissing: false
  };
}

function parseLegacyQueueTimes(parkId, payload) {
  const rides = [];
  for (const land of payload?.lands || []) {
    for (const ride of land?.rides || []) {
      const normalized = legacyQueueTimesRide(parkId, ride, land.name);
      if (normalized) rides.push(normalized);
    }
  }
  for (const ride of payload?.rides || []) {
    const normalized = legacyQueueTimesRide(parkId, ride, "Other");
    if (normalized) rides.push(normalized);
  }
  return [...new Map(rides.map((ride) => [ride.id, ride])).values()];
}

export async function fetchPark(parkId) {
  const url = workerBase
    ? `${workerBase}/api/park/${parkId}`
    : `https://queue-times.com/parks/${parkId}/queue_times.json`;
  const payload = await fetchJson(url);

  if (Array.isArray(payload?.rides) && payload?.parkPulseFormat === 2) {
    return {
      rides: payload.rides.map((ride) => normalizedWorkerRide(parkId, ride)),
      parkHours: payload.parkHours || null,
      crowdLevel: payload.crowdLevel || null
    };
  }

  if (workerBase || (!Array.isArray(payload?.lands) && !Array.isArray(payload?.rides))) {
    throw new Error("Invalid park data");
  }
  return {
    rides: parseLegacyQueueTimes(parkId, payload),
    parkHours: null,
    crowdLevel: null
  };
}

export async function fetchRideInsights(rideId) {
  if (!workerBase || !rideId) return null;
  try {
    return await fetchJson(`${workerBase}/api/ride/${encodeURIComponent(String(rideId))}/insights`);
  } catch {
    return null;
  }
}

export async function fetchAnalyticsStatus() {
  if (!workerBase) return null;
  try {
    return await fetchJson(`${workerBase}/api/analytics/status`);
  } catch {
    return null;
  }
}

export class RideData extends EventTarget {
  constructor() {
    super();
    this.byPark = new Map();
    this.hoursByPark = new Map();
    this.crowdByPark = new Map();
    this.updatedAt = null;
    this.checkedByPark = new Map();
    this.activeParkIds = new Set();
    this.refreshing = false;
    this.pendingParkIds = new Set();
    this.error = null;
    this.failures = new Map();
    this.sourceSummary = null;
    try {
      const saved = JSON.parse(localStorage.getItem("parkpulse.lastGoodRides.v1") || "null");
      if (saved && Array.isArray(saved.parks)) {
        for (const [id, data] of saved.parks) {
          if (!PARKS.some((park) => park.id === Number(id)) || !Array.isArray(data.rides)) continue;
          this.byPark.set(Number(id), data.rides);
          this.checkedByPark.set(Number(id), data.checkedAt || saved.updatedAt || null);
          this.hoursByPark.set(Number(id), data.parkHours || null);
          this.crowdByPark.set(Number(id), null);
        }
        this.updatedAt = saved.updatedAt || null;
      }
    } catch { /* Storage may be unavailable or contain an older invalid snapshot. */ }
  }

  ridesForPark(id) {
    return this.byPark.get(Number(id)) || [];
  }

  allRides() {
    return [...this.byPark.values()].flat();
  }

  checkedAt(id) {
    return this.checkedByPark.get(Number(id)) || null;
  }

  hoursForPark(id) {
    return this.hoursByPark.get(Number(id)) || null;
  }

  crowdForPark(id) {
    return this.crowdByPark.get(Number(id)) || null;
  }

  rideById(id) {
    for (const rides of this.byPark.values()) {
      const found = rides.find(ride => String(ride.id) === String(id));
      if (found) return found;
    }
    return null;
  }

  rideByName(parkId, name) {
    const wanted = normalizeRideName(name);
    return this.ridesForPark(parkId).find((ride) => [ride.name, ...(ride.aliases || [])].some((name) => normalizeRideName(name) === wanted)) || null;
  }

  async refresh({ parkId = null, parkIds = null } = {}) {
    // Never poll disabled parks. A resort switch during an in-flight request
    // queues the new park rather than silently waiting for the next 5m refresh.
    const ids = parkId != null ? [parkId] : Array.isArray(parkIds) ? parkIds : PARKS.map((park) => park.id);
    const requested = new Set(ids.map(Number).filter(Number.isInteger));
    const targets = PARKS.filter((park) => requested.has(park.id));
    if (!targets.length) return;
    if (this.refreshing) {
      for (const park of targets) {
        if (!this.activeParkIds.has(park.id)) this.pendingParkIds.add(park.id);
      }
      return;
    }
    this.activeParkIds = new Set(targets.map(park => park.id));
    this.refreshing = true;
    this.dispatchEvent(new Event("status"));

    try {
      const results = await Promise.allSettled(
        targets.map(async (park) => [park.id, await fetchPark(park.id)])
      );

      let ok = 0;
      const checkedAt = new Date().toISOString();
      for (const [index, result] of results.entries()) {
        if (result.status === "rejected") {
          const error = result.reason;
          const reason = error?.name === "AbortError" ? "timeout"
            : [401, 403].includes(error?.status) ? "denied"
            : error?.status === 429 ? "busy"
            : error?.name === "TypeError" ? "connection" : "feed";
          this.failures.set(targets[index].id, reason);
        } else {
          const [id, data] = result.value;
          this.failures.delete(id);
          this.byPark.set(id, data.rides || []);
          this.checkedByPark.set(id, checkedAt);
          this.hoursByPark.set(id, data.parkHours || null);
          this.crowdByPark.set(id, data.crowdLevel || null);
          ok++;
        }
      }

      if (!ok) throw new Error("Could not load live ride data");
      this.updatedAt = checkedAt;
      this.error = ok === targets.length ? null : "Some park data could not be refreshed.";

      const sources = new Set(this.allRides().map((ride) => ride.source).filter(Boolean));
      this.sourceSummary = [...sources].sort().join(", ");
      try {
        localStorage.setItem("parkpulse.lastGoodRides.v1", JSON.stringify({
          updatedAt: this.updatedAt,
          parks: [...this.byPark].map(([id, rides]) => [id, {
            rides, parkHours: this.hoursByPark.get(id), checkedAt: this.checkedAt(id)
          }])
        }));
      } catch { /* Live data remains usable when storage is full or blocked. */ }
    } catch {
      this.error = navigator.onLine
        ? "ParkPulse couldn't reach live ride data."
        : "You're offline. Live ride data is unavailable.";
    } finally {
      this.activeParkIds.clear();
      this.refreshing = false;
      this.dispatchEvent(new Event("update"));
      if (this.pendingParkIds.size) {
        const pending = [...this.pendingParkIds];
        this.pendingParkIds.clear();
        void this.refresh({ parkIds: pending });
      }
    }
  }
}

export const rideData = new RideData();

export async function fetchRideHistory(rideId, range = "today") {
  if (!workerBase || !rideId) return null;
  try {
    return await fetchJson(`${workerBase}/api/ride/${encodeURIComponent(String(rideId))}/history?range=${encodeURIComponent(range)}`);
  } catch { return null; }
}
