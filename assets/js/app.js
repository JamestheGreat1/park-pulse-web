import { PARKS, RESORTS, RESORT_BY_ID, parksForResort, parkIdForRideKey, parkName, parkTimezone, minutesLabel, relativeTime, escapeHtml, isRideStale } from "./data.js?v=2.2.5";
import { store } from "./store.js?v=2.2.5";
import { rideData, fetchRideHistory, fetchRideInsights, fetchAnalyticsStatus } from "./api.js?v=2.2.5";
import { currentSubscription, enablePush, syncRules, disablePush, backendHealth, sendTestPush, simulateStagingRideAlert, armStagingCronProbe, armStagingLiveProbe, stagingLiveProbeStatus } from "./push.js?v=2.2.5";
import { applySeasonalTheme, seasonalEffectsEnabled, setSeasonalEffectsEnabled, glassStyleSetting, setGlassStyleSetting } from "./seasonal.js?v=2.2.5";

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const views = { explore: $("#view-explore"), watching: $("#view-watching"), resorts: $("#view-resorts"), settings: $("#view-settings") };
const sheet = $("#rideSheet");
const backdrop = $("#sheetBackdrop");
const installHelpSheet = $("#installHelpSheet");
const installHelpBackdrop = $("#installHelpBackdrop");
const pullRefresh = $("#pullRefresh");
const pullRefreshLabel = $("#pullRefreshLabel");
const APP_VERSION = "2.2.5";
let installPrompt = null;
let pushOn = false;
let rulesSynced = false;
let syncQueue = Promise.resolve();
let syncedEndpoint = null;
let lastSyncAt = 0;
let pushCheck = null;
let disablingPush = false;
let backendState = { ok: null };
let analyticsState = null;
let serviceWorkerRegistration = null;
let pendingServiceWorker = null;
let sheetReturnFocus = null;
let installHelpReturnFocus = null;
let nextUpOffset = 0;
let diagnosticsExpanded = false;

const FIRST_RUN_KEY = "parkpulse.quickStart.v1";

const ACCENTS = [
  { id:"blue", label:"Blue" },
  { id:"cyan", label:"Cyan" },
  { id:"violet", label:"Violet" },
  { id:"pink", label:"Pink" },
  { id:"orange", label:"Orange" },
  { id:"green", label:"Green" },
  { id:"red", label:"Red" },
  { id:"gold", label:"Gold" }
];

const PULL_REFRESH_TRIGGER = 82;
const PULL_REFRESH_MAX_OFFSET = 86;
const pullRefreshMedia = window.matchMedia?.("(pointer: coarse) and (max-width: 1023px)");
let pullStartX = 0;
let pullStartY = 0;
let pullRawDistance = 0;
let pullTracking = false;
let pullRefreshing = false;

function pullRefreshAvailable() {
  return Boolean(pullRefresh && pullRefreshMedia?.matches);
}
function resetPullRefresh({ immediate = false } = {}) {
  pullTracking = false;
  pullRawDistance = 0;
  document.body.classList.remove("ptr-tracking");
  if (!pullRefresh) return;
  pullRefresh.classList.remove("pulling", "armed", "refreshing", "success", "error");
  if (immediate) pullRefresh.classList.add("no-transition");
  pullRefresh.style.setProperty("--pull-y", "0px");
  pullRefreshLabel.textContent = "Pull to refresh";
  requestAnimationFrame(() => pullRefresh.classList.remove("active", "no-transition"));
}
function setPullRefreshDistance(rawDistance) {
  if (!pullRefresh) return;
  const eased = Math.min(PULL_REFRESH_MAX_OFFSET, Math.max(0, rawDistance) * 0.56);
  const armed = rawDistance >= PULL_REFRESH_TRIGGER;
  pullRefresh.style.setProperty("--pull-y", `${eased}px`);
  pullRefresh.classList.add("active", "pulling");
  pullRefresh.classList.toggle("armed", armed);
  pullRefreshLabel.textContent = armed ? "Release to refresh" : "Pull to refresh";
}
function parkIdsToRefresh(state = store.snapshot) {
  const selected = parksForResort(state.selectedResortId).map((park) => park.id);
  const watched = state.rules.map((rule) => Number(rule.parkId));
  return [...new Set([...selected, ...watched])]
    .filter((id) => PARKS.some((park) => park.id === id));
}

function refreshRelevantParks() {
  return rideData.refresh({ parkIds: parkIdsToRefresh() });
}

async function triggerPullRefresh() {
  if (!pullRefreshAvailable() || pullRefreshing || rideData.refreshing) {
    resetPullRefresh();
    return;
  }

  pullRefreshing = true;
  pullTracking = false;
  document.body.classList.remove("ptr-tracking");
  pullRefresh.classList.remove("pulling", "armed");
  pullRefresh.classList.add("active", "refreshing");
  pullRefresh.style.setProperty("--pull-y", "62px");
  pullRefreshLabel.textContent = "Refreshing…";

  const parkId = store.snapshot.selectedParkId;
  const before = rideData.checkedAt(parkId);
  await refreshRelevantParks();

  const updated = Boolean(rideData.checkedAt(parkId) && rideData.checkedAt(parkId) !== before);
  pullRefresh.classList.remove("refreshing");
  pullRefresh.classList.add(updated ? "success" : "error");
  pullRefreshLabel.textContent = updated ? "Updated" : "Couldn't refresh";

  await new Promise((resolve) => setTimeout(resolve, updated ? 420 : 700));
  pullRefreshing = false;
  resetPullRefresh();
}
function setupPullToRefresh() {
  if (!pullRefresh || !pullRefreshMedia) return;

  const syncAvailability = () => {
    pullRefresh.classList.toggle("enabled", pullRefreshMedia.matches);
    if (!pullRefreshMedia.matches) resetPullRefresh({ immediate: true });
  };
  syncAvailability();
  pullRefreshMedia.addEventListener?.("change", syncAvailability);

  window.addEventListener("touchstart", (event) => {
    if (
      event.target.closest?.("select") ||
      !pullRefreshAvailable() ||
      pullRefreshing ||
      rideData.refreshing ||
      document.body.classList.contains("sheet-open") ||
      window.scrollY > 0 ||
      event.touches.length !== 1
    ) {
      pullTracking = false;
      return;
    }

    const touch = event.touches[0];
    pullStartX = touch.clientX;
    pullStartY = touch.clientY;
    pullRawDistance = 0;
    pullTracking = true;
  }, { passive: true });

  window.addEventListener("touchmove", (event) => {
    if (!pullTracking || event.touches.length !== 1) return;

    const touch = event.touches[0];
    const deltaX = touch.clientX - pullStartX;
    const deltaY = touch.clientY - pullStartY;

    if (deltaY <= 0 || Math.abs(deltaX) > Math.abs(deltaY) * 0.8) {
      resetPullRefresh({ immediate: true });
      return;
    }

    if (window.scrollY > 0) {
      resetPullRefresh({ immediate: true });
      return;
    }

    if (deltaY < 5) return;

    event.preventDefault();
    document.body.classList.add("ptr-tracking");
    pullRawDistance = deltaY;
    setPullRefreshDistance(deltaY);
  }, { passive: false });

  const finishPull = () => {
    if (!pullTracking) return;
    const shouldRefresh = pullRawDistance >= PULL_REFRESH_TRIGGER;
    pullTracking = false;
    document.body.classList.remove("ptr-tracking");
    if (shouldRefresh) triggerPullRefresh();
    else resetPullRefresh();
  };

  window.addEventListener("touchend", finishPull, { passive: true });
  window.addEventListener("touchcancel", () => resetPullRefresh(), { passive: true });
}

function firstRunVisible() {
  try { return localStorage.getItem(FIRST_RUN_KEY) !== "seen"; }
  catch { return false; }
}
function dismissFirstRun() {
  try { localStorage.setItem(FIRST_RUN_KEY, "seen"); } catch {}
  render();
}

function platformInfo() {
  const ua = navigator.userAgent || "";
  const ipadDesktopMode = navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  const ios = /iphone|ipad|ipod/i.test(ua) || ipadDesktopMode;
  const android = /android/i.test(ua);
  const standalone = window.matchMedia?.("(display-mode: standalone)")?.matches || navigator.standalone === true;
  return { ios, android, standalone, mobile: ios || android };
}
function installSetting() {
  const platform = platformInfo();
  if (platform.standalone) {
    return { visible: true, installed: true, copy: "Installed and ready to go.", action: "Installed" };
  }
  if (platform.ios) {
    return { visible: true, installed: false, copy: "Add ParkPulse to your Home Screen first — that’s how push works on iPhone and iPad.", action: "Add" };
  }
  if (platform.android) {
    return { visible: true, installed: false, copy: "Install it for app-style launch and background ride alerts.", action: "Install" };
  }
  if (installPrompt) {
    return { visible: true, installed: false, copy: "Install ParkPulse as its own desktop app.", action: "Install" };
  }
  return { visible: false, installed: false, copy: "", action: "" };
}
function sharedRidePwaHint(id) {
  const platform = platformInfo();
  if (!platform.mobile || platform.standalone) return "";
  const sharedRide = new URL(location.href).searchParams.get("ride");
  if (!sharedRide || sharedRide !== String(id)) return "";

  const action = platform.ios ? "Add" : "Install";
  const copy = platform.ios
    ? "For the full ParkPulse experience, add it to your Home Screen. If you already have it installed, you’re all set — iPhone may still open shared links here."
    : "Install ParkPulse for app-style launch, ride alerts, and a cleaner full-screen experience.";

  return `<aside class="shared-link-pwa-hint" aria-label="ParkPulse app install">
    <div><strong>Use ParkPulse as an app</strong><small>${copy}</small></div>
    <button type="button" data-shared-install>${action}</button>
  </aside>`;
}
// A small displacement texture describes the curved lip of the glass. Red
// and green encode horizontal and vertical offsets. The center stays flat.
// No photo pixels or user data are read, and there's no animation loop.
function createGlassLens() {
  const canvas = document.createElement("canvas");
  const w = canvas.width = 360, h = canvas.height = 80;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const pixels = ctx.createImageData(w, h);
  const radius = 24;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - Math.max(radius, Math.min(w - radius - 1, x));
      const dy = y - Math.max(radius, Math.min(h - radius - 1, y));
      const distance = Math.hypot(dx, dy);
      const depth = Math.max(0, radius - distance);
      const bend = depth < 12 ? 122 * (1 - depth / 12) ** 2 / distance : 0;
      const i = (y * w + x) * 4;
      pixels.data[i] = 128 - dx * bend;
      pixels.data[i+1] = 128 - dy * bend;
      pixels.data[i+3] = 255;
    }
  }
  ctx.putImageData(pixels, 0, 0);
  const map = document.getElementById("glass-map");
  const texture = new Image();
  texture.onload = () => {
    map.setAttribute("href", texture.src);
    document.documentElement.classList.add("lens-ready");
  };
  texture.src = canvas.toDataURL();
}

let lensObserver;
function frameGlassPhoto(overview) {
  if (!window.ResizeObserver) return;
  lensObserver?.disconnect();
  const photo = overview.querySelector(".park-photo img");
  if (!photo) return;
  const panel = overview.querySelector(".dashboard-condition-slot");
  // Sample the same crop as the hero, clipped to the inset glass edge.
  lensObserver = new ResizeObserver(() => {
    const box = panel.getBoundingClientRect();
    const image = photo.getBoundingClientRect();
    if (!box.width || !image.height) return;
    panel.style.setProperty("--sample", photo.parentElement.style.getPropertyValue("--photo"));
    panel.style.setProperty("--sample-size", `${image.width}px ${image.height}px`);
    panel.style.setProperty("--sample-origin", `${image.left - box.left - 1}px ${image.top - box.top - 1}px`);
  });
  for (const el of [overview, panel, photo]) lensObserver.observe(el);
}

function parkIcon(park) {
  return `<span class="park-emoji" aria-hidden="true">${escapeHtml(park?.emoji || "🎢")}</span>`;
}

// CSS frames the original photos by landmark for each card size.
const parkPhotos = {
  5: "./assets/parks/epcot.jpg", 6: "./assets/parks/magic-kingdom.jpg",
  7: "./assets/parks/hollywood-studios.jpg", 8: "./assets/parks/animal-kingdom.jpg",
  16: "./assets/parks/disneyland.jpg", 17: "./assets/parks/california-adventure.jpg"
};
function parkScene(id, key = "overview") {
  const photo = parkPhotos[id];
  if (!photo) return '<span class="skyline" aria-hidden="true"></span>';
  return `<span class="skyline park-photo" aria-hidden="true" data-photo="${id}" style="--photo:url(&quot;${escapeHtml(new URL(photo, document.baseURI).href)}&quot;)">
    <img src="${photo}" decoding="async" alt="" fetchpriority="${key === "overview" ? "high" : "low"}">
  </span>`;
}

function iconBell(active = false) {
  if (active) {
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><path class="bell-solid" d="M12 2a6 6 0 0 0-6 6v3.35c0 1.92-.67 3.78-1.9 5.25l-.68.81A1 1 0 0 0 4.2 19h15.6a1 1 0 0 0 .78-1.59l-.68-.81A8.15 8.15 0 0 1 18 11.35V8a6 6 0 0 0-6-6Zm-2.75 18a3 3 0 0 0 5.5 0h-5.5Z"/></svg>`;
  }
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/></svg>`;
}
function zoneParts(date, timeZone) {
  const values = {};
  for (const part of new Intl.DateTimeFormat("en-US", {
    timeZone, year:"numeric", month:"2-digit", day:"2-digit",
    hour:"2-digit", minute:"2-digit", second:"2-digit", hourCycle:"h23"
  }).formatToParts(date)) {
    if (part.type !== "literal") values[part.type] = Number(part.value);
  }
  return values;
}
function dateKeyInZone(date, timeZone) {
  const parts = zoneParts(date, timeZone);
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}
function parkTimeFormatter(timeZone) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit"
  });
}
function resolvedLocalTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}
function displayTimeZone(parkTimeZone, useLocalTime = true, localTimeZone = resolvedLocalTimeZone()) {
  return useLocalTime && localTimeZone ? localTimeZone : parkTimeZone;
}
function timeZoneAbbreviation(date, timeZone) {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      timeZoneName: "short"
    }).formatToParts(date).find((part) => part.type === "timeZoneName")?.value || "";
  } catch {
    return "";
  }
}
function formatTimeRange(start, end, timeZone) {
  const formatter = parkTimeFormatter(timeZone);
  const zone = timeZoneAbbreviation(new Date(start), timeZone);
  return `${formatter.format(new Date(start))}–${formatter.format(new Date(end))}${zone ? ` ${zone}` : ""}`;
}
function compactDuration(minutes) {
  const mins = Math.max(0, Math.floor(Number(minutes) || 0));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remainder = mins % 60;
  return remainder ? `${hours}h ${remainder}m` : `${hours}h`;
}
function ticketedEventState(hours, now = Date.now()) {
  if (!hours?.timezone || !hours?.date || hours.date !== dateKeyInZone(new Date(now), hours.timezone)) return null;

  const events = (Array.isArray(hours.ticketedEvents) ? hours.ticketedEvents : [])
    .map((event) => ({
      event,
      start: Date.parse(event?.openingTime),
      end: Date.parse(event?.closingTime)
    }))
    .filter(({ start, end }) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((a, b) => a.start - b.start);

  const active = events.find(({ start, end }) => now >= start && now < end);
  if (active) return { phase: "active", ...active.event };

  const regularClose = Date.parse(hours.closingTime);
  if (!Number.isFinite(regularClose) || now < regularClose) return null;

  const upcoming = events.find(({ start }) => start > now);
  return upcoming ? { phase: "transition", ...upcoming.event } : null;
}
function parkOperatingState(hours, now = Date.now()) {
  if (!hours?.timezone || !hours?.date || hours.date !== dateKeyInZone(new Date(now), hours.timezone)) {
    return { key: "unknown", label: "", tone: "unknown", phase: "unknown" };
  }

  const eventState = ticketedEventState(hours, now);
  if (eventState?.phase === "active") {
    return { key: "event", label: "SPECIAL EVENT", tone: "event", phase: "active", event: eventState };
  }
  if (eventState?.phase === "transition") {
    return { key: "transition", label: "EVENT TRANSITION", tone: "event", phase: "transition", event: eventState };
  }
  if (hours.closedToday) {
    return { key: "closed", label: "CLOSED", tone: "closed", phase: "closed-today" };
  }

  const opening = Date.parse(hours.openingTime);
  const closing = Date.parse(hours.closingTime);
  if (!Number.isFinite(opening) || !Number.isFinite(closing) || closing <= opening) {
    return { key: "unknown", label: "", tone: "unknown", phase: "unknown" };
  }
  if (now >= opening && now < closing) {
    return { key: "open", label: "OPEN", tone: "open", phase: "regular" };
  }

  return {
    key: "closed",
    label: "CLOSED",
    tone: "closed",
    phase: now < opening ? "before-open" : "after-close"
  };
}
function parkStatusPillMarkup(status) {
  if (!status || status.key === "unknown") return "";
  return `<span class="park-status-pill status-${status.tone}"><i aria-hidden="true"></i>${escapeHtml(status.label)}</span>`;
}
function parkChipStatusClass(status) {
  return status && status.key !== "unknown" ? `status-${status.tone}` : "status-unknown";
}
function formatParkHours(hours, now = Date.now(), useLocalTime = true, localTimeZone = resolvedLocalTimeZone()) {
  if (!hours?.timezone || !hours?.date) return "";
  if (hours.date !== dateKeyInZone(new Date(now), hours.timezone)) return "";

  const timeZone = displayTimeZone(hours.timezone, useLocalTime, localTimeZone);
  const formatter = parkTimeFormatter(timeZone);
  const eventState = ticketedEventState(hours, now);
  if (eventState?.phase === "active") {
    const zone = timeZoneAbbreviation(new Date(eventState.closingTime), timeZone);
    return `Special event now · Until ${formatter.format(new Date(eventState.closingTime))}${zone ? ` ${zone}` : ""}`;
  }
  if (hours.closedToday) return "Closed today";
  if (!hours.openingTime || !hours.closingTime) return "";

  const range = formatTimeRange(hours.openingTime, hours.closingTime, timeZone);
  if (eventState?.phase === "transition") {
    const startsIn = Math.max(0, Math.ceil((Date.parse(eventState.openingTime) - now) / 60000));
    return `Event transition · Starts in ${compactDuration(startsIn)}`;
  }

  const openMs = new Date(hours.openingTime).getTime();
  const closeMs = new Date(hours.closingTime).getTime();
  const remainingMinutes = Math.floor((closeMs - now) / 60000);

  if (Number.isFinite(openMs) && now >= openMs && Number.isFinite(remainingMinutes) && remainingMinutes > 0 && remainingMinutes <= 240) {
    return `Closes in ${compactDuration(remainingMinutes)} · ${range}`;
  }

  return `Today · ${range}`;
}
function formatTicketedEvents(hours, useLocalTime = true, localTimeZone = resolvedLocalTimeZone(), now = Date.now()) {
  if (!hours?.timezone || !hours?.date) return [];
  if (hours.date !== dateKeyInZone(new Date(now), hours.timezone)) return [];

  const timeZone = displayTimeZone(hours.timezone, useLocalTime, localTimeZone);
  return (Array.isArray(hours.ticketedEvents) ? hours.ticketedEvents : [])
    .filter((event) => event?.openingTime && event?.closingTime)
    .map((event) => ({
      name: String(event.name || "Special Ticketed Event"),
      hours: formatTimeRange(event.openingTime, event.closingTime, timeZone)
    }));
}
function crowdPresentation(crowd) {
  if (!crowd) return { kind: "none", text: "" };

  if (crowd.available) {
    const delta = Number(crowd.deltaPercent || 0);
    const pressureText = Math.abs(delta) < 5
      ? "Waits are about normal"
      : delta < 0
        ? `Waits are ${Math.abs(delta)}% below typical`
        : `Waits are ${delta}% above typical`;

    const trend = crowd.trend?.direction === "up"
      ? { symbol:"↗", label:"building", direction:"up" }
      : crowd.trend?.direction === "down"
        ? { symbol:"↘", label:"easing", direction:"down" }
        : crowd.trend?.direction === "steady"
          ? { symbol:"→", label:"steady", direction:"steady" }
          : null;

    return {
      kind: "level",
      level: Number(crowd.level || 0),
      label: String(crowd.label || ""),
      text: pressureText,
      samples: Number(crowd.samples || 0),
      trend
    };
  }

  if (crowd.reason === "ticketed-event") {
    return { kind: "note", text: "Crowd estimate paused for the ticketed event" };
  }

  if (crowd.reason === "building") {
    return {
      kind: "note",
      text: `Still building the crowd estimate · ${Number(crowd.samples || 0)}/${Number(crowd.requiredSamples || 0)} rides`
    };
  }

  return { kind: "none", text: "" };
}
function crowdMarkup(crowd, hours, now = Date.now()) {
  // Ticketed-event waits stay live, but normal-day pressure comparisons do not.
  const specialEvent = ticketedEventState(hours, now);
  if (specialEvent) {
    const copy = specialEvent.phase === "active"
      ? "Normal-day comparisons paused for the ticketed event"
      : "Normal-day comparisons paused during the event transition";
    return `<div class="park-crowd crowd-note"><span class="crowd-detail">${escapeHtml(copy)}</span></div>`;
  }

  // Never present cached wait pressure as a live estimate outside today's hours.
  if (!hours?.timezone || !hours?.date || hours.date !== dateKeyInZone(new Date(now), hours.timezone)) return "";
  const opening = Date.parse(hours.openingTime);
  const closing = Date.parse(hours.closingTime);
  if (hours.closedToday || !Number.isFinite(opening) || !Number.isFinite(closing) || now < opening || now >= closing) return "";
  const view = crowdPresentation(crowd);
  if (view.kind === "level") {
    const level = Math.max(1, Math.min(10, Math.round(view.level)));
    const segments = Array.from({ length: 10 }, (_, i) => `<i${i < level ? ' class="filled"' : ""}></i>`).join("");
    const expanded = typeof document !== "undefined" && document.querySelector(".crowd-explanation")?.open;
    return `<div class="park-crowd crowd-level-${level}"><div class="crowd-overview"><span class="crowd-meter" aria-hidden="true">${segments}</span><span class="crowd-score"><b>${level}/10</b> ${escapeHtml(view.label)}</span>${view.trend ? `<span class="crowd-trend trend-${view.trend.direction}">${view.trend.symbol} ${escapeHtml(view.trend.label)}</span>` : ""}</div><span class="crowd-detail">${escapeHtml(view.text)}</span><details class="crowd-explanation"${expanded ? " open" : ""}><summary>About this estimate</summary><p>Based on ${view.samples} rides with usable wait comparisons. This estimates crowd pressure from wait times, not a count of people in the park.</p></details></div>`;
  }
  if (view.kind === "note") {
    return `<div class="park-crowd crowd-note"><span class="crowd-detail">${escapeHtml(view.text)}</span></div>`;
  }
  return "";
}
function zonedDateToUtc(year, month, day, hour, timeZone) {
  // The UTC guess can be on the other side of a DST transition.
  const target = Date.UTC(year, month - 1, day, hour, 0, 0);
  let guess = target;
  for (let pass = 0; pass < 2; pass++) {
    const p = zoneParts(new Date(guess), timeZone);
    const delta = target - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    if (!delta) break;
    guess += delta;
  }
  return guess;
}
function parkDayEnd(parkId, now = new Date()) {
  const timeZone = parkTimezone(parkId);
  const nowParts = zoneParts(now, timeZone);
  const date = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day));
  if (nowParts.hour >= 3) date.setUTCDate(date.getUTCDate() + 1);
  return zonedDateToUtc(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), 3, timeZone);
}
function durationExpiry(value, parkId = store.snapshot.selectedParkId) {
  if (value === "3h") return Date.now() + 3 * 60 * 60 * 1000;
  if (value === "today") return parkDayEnd(parkId);
  return null;
}
function remaining(rule) {
  if (!rule.expiresAt) return "Until disabled";
  const mins = Math.max(0, Math.round((rule.expiresAt - Date.now()) / 60000));
  if (mins < 90) return `${mins} min left`;
  if (mins < 24 * 60) return `${Math.round(mins / 60)} hr left`;
  return "Today";
}
function rideComparison(ride, now = Date.now()) {
  if (!ride || isRideStale(ride) || !ride.isOpen || !ride.baselineReady) return null;
  if (ticketedEventState(rideData.hoursForPark(ride.parkId), now)) return null;

  const wait = ride.waitTime == null ? NaN : Number(ride.waitTime);
  const typical = Number(ride.typicalWait);
  const baselineDays = Number(ride.baselineDays || 0);
  const baselineMinutes = Number(ride.baselineMinutes || 0);

  if (
    !Number.isFinite(wait) ||
    wait <= 0 ||
    !Number.isFinite(typical) ||
    typical <= 0 ||
    baselineDays < 5 ||
    baselineMinutes < 60
  ) return null;

  const ratio = wait / typical;
  if (!Number.isFinite(ratio) || ratio <= 0) return null;

  return {
    ratio,
    typicalMinutes: Math.max(1, Math.round(typical)),
    percentDelta: Math.max(-99, Math.min(199, Math.round((ratio - 1) * 100)))
  };
}

function typicalComparisonBadge(ride) {
  const comparison = rideComparison(ride);
  if (!comparison) return null;

  const delta = comparison.percentDelta;

  if (delta <= -10) {
    return {
      text: `↓ ${Math.abs(delta)}% vs typical`,
      tone: "good"
    };
  }

  if (delta >= 30) {
    return {
      text: `↑ ${delta}% vs typical`,
      tone: "very-high"
    };
  }

  if (delta >= 15) {
    return {
      text: `↑ ${delta}% vs typical`,
      tone: "high"
    };
  }

  return null;
}


function closedParkReason(status) {
  return status?.phase === "before-open"
    ? "Regular operations haven’t started yet."
    : status?.phase === "closed-today"
      ? "No regular operating hours are scheduled today."
      : "Regular operations have ended for today.";
}
function closedParkMarkup(state, schedule, status = parkOperatingState(schedule)) {
  const park = PARKS.find((item) => item.id === Number(state.selectedParkId));
  const name = park?.name || parkName(state.selectedParkId);
  const emoji = park?.emoji || "●";
  const hours = formatParkHours(schedule, Date.now(), state.useLocalTime);
  const reason = closedParkReason(status);

  return `<section class="park-closed-card liquid-glass" aria-label="${escapeHtml(name)} is closed">
    <span class="park-closed-icon" aria-hidden="true">${emoji}</span>
    <div class="park-closed-copy">
      <span class="eyebrow">Park status</span>
      <h3>${escapeHtml(name)} is closed</h3>
      <p>${escapeHtml(reason)}</p>
      ${hours ? `<span class="park-closed-hours">${escapeHtml(hours)}</span>` : ""}
    </div>
  </section>`;
}
function parkFeatureMarkup(state = store.snapshot, schedule = rideData.hoursForPark(state.selectedParkId), status = parkOperatingState(schedule)) {
  if (status?.key === "closed") return ""; // Closed status is displayed inside the always-visible park overview.
  return state.dashboard.showWorth ? nextUpMarkup(state) : "";
}
function recommendationScore(ride, state = store.snapshot) {
  if (!ride || !ride.isOpen || isRideStale(ride) || ride.sourceMissing) return -Infinity;
  const id = String(ride.id);
  const comparison = rideComparison(ride);
  const wait = ride.waitTime == null ? NaN : Number(ride.waitTime);
  let score = 0;

  if (state.favorites.includes(id)) score += 220;
  if (comparison) score += Math.max(-180, Math.min(300, (1 - comparison.ratio) * 320));
  if (Number.isFinite(wait)) score += Math.max(-80, 120 - wait) * 1.15;

  return score;
}

function recommendationReason(ride, state = store.snapshot) {
  if (!ride) return "No live ride data yet.";
  if (isRideStale(ride)) return "Live data is stale right now.";
  if (!ride.isOpen) return "Currently unavailable.";
  const id = String(ride.id);
  const comparison = rideComparison(ride);
  const wait = ride.waitTime == null ? NaN : Number(ride.waitTime);
  const priority = state.favorites.includes(id) ? "Favorite" : "";

  if (comparison?.percentDelta <= -25) {
    return `${priority ? priority + " · " : ""}${Math.abs(comparison.percentDelta)}% below typical right now`;
  }
  if (comparison?.percentDelta <= -10) {
    return `${priority ? priority + " · " : ""}${Math.abs(comparison.percentDelta)}% better than typical right now`;
  }
  if (Number.isFinite(wait) && wait <= 20) {
    return `${priority ? priority + " · " : ""}${wait} min right now`;
  }
  if (priority && Number.isFinite(wait)) return `${priority} · open at ${wait} min`;
  if (Number.isFinite(wait)) return `Open at ${wait} min right now`;
  return "Open right now.";
}

function recommendationCandidates(state = store.snapshot) {
  return rideData.ridesForPark(state.selectedParkId)
    .filter(ride => ride.isOpen && !isRideStale(ride) && !ride.sourceMissing && ride.operationalStatus !== "DOWN" &&
      ride.waitTime != null && Number.isFinite(Number(ride.waitTime)))
    .sort((a, b) =>
      recommendationScore(b, state) - recommendationScore(a, state) ||
      Number(a.waitTime ?? Infinity) - Number(b.waitTime ?? Infinity) ||
      rideDisplayName(a).localeCompare(rideDisplayName(b))
    );
}

function nextUpRide(state = store.snapshot) {
  const candidates = recommendationCandidates(state);
  if (!candidates.length) return null;
  const index = ((nextUpOffset % candidates.length) + candidates.length) % candidates.length;
  return candidates[index];
}

function nextUpMarkup(state = store.snapshot) {
  const ride = nextUpRide(state);
  if (!ride) return "";
  const status = rideStatus(ride);
  const comparison = rideComparison(ride);
  const favorite = state.favorites.includes(String(ride.id));
  const reason = comparison
    ? `${favorite ? "Favorite · " : ""}Usually ${comparison.typicalMinutes} min around now`
    : favorite ? "Favorite" : Number(ride.waitTime) <= 20 ? "Short live wait" : "Live wait only";
  const currentWait = `${Math.max(0, Math.round(Number(ride.waitTime)))} min`;
  return `<section class="dashboard-pick liquid-glass" aria-label="Worth a Look">
    <div class="dashboard-section-head"><div><span class="eyebrow"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M10 4q0 9 8 9-8 0-8 9 0-9-8-9 8 0 8-9Zm9-2v6m-3-3h6"/></svg>Worth a Look</span></div>
      <button type="button" class="dashboard-text-action" data-next-up-another aria-label="Show another suggested attraction">Another <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M21 10a9 9 0 1 0-2 8m2-15v7h-7"/></svg></button>
    </div>
    <button class="dashboard-pick-ride" type="button" data-open-ride="${escapeHtml(ride.id)}">
      <span class="dashboard-pick-copy" aria-live="polite"><small class="ride-land">${escapeHtml(ride.land)}</small><strong>${escapeHtml(rideDisplayName(ride))}</strong>
        <small class="${comparison?.percentDelta <= -10 ? "positive" : ""}">${escapeHtml(reason)}</small>
      </span>
      <span class="dashboard-pick-wait"><b>${escapeHtml(currentWait)} now</b><small>${escapeHtml(status.label)}</small></span>
    </button>
  </section>`;
}
function cycleNextUp() {
  nextUpOffset += 1;
  const slot = $(".park-feature-slot", views.explore);
  slot.innerHTML = parkFeatureMarkup();
  bindRideCards(slot);
  const next = $("[data-next-up-another]", slot);
  if (next) {
    next.onclick = cycleNextUp;
    next.focus({ preventScroll: true });
    animateEntry($(".dashboard-pick-ride", slot));
  }
}

function rideStatus(ride) {
  if (!ride) return { stale:true, wait:"—", label:"No live data", updated:"Unavailable" };
  const stale = isRideStale(ride);
  if (ride.sourceMissing) return { stale:true, wait:"No data", label:"Standby feed unavailable", updated:"Waiting for live standby data" };
  const wait = minutesLabel(ride.waitTime, ride.isOpen);
  if (stale) return { stale:true, wait, label:`Stale · last seen ${relativeTime(ride.lastUpdated)}`, updated:`Last seen ${relativeTime(ride.lastUpdated)}` };
  if (ride.operationalStatus === "DOWN") {
    const downtime = ride.downMinutes != null && Number.isFinite(Number(ride.downMinutes)) ? compactDuration(Number(ride.downMinutes)) : null;
    return {
      stale:false,
      wait:"Down",
      label:downtime ? `Down ${downtime}` : "Temporarily down",
      updated:`Status updated ${relativeTime(ride.lastUpdated)}`
    };
  }
  const waitPosted = ride.isOpen && ride.waitTime != null && Number.isFinite(Number(ride.waitTime));
  return {
    stale:false, wait, label:ride.isOpen ? "Operating" : "Unavailable",
    updated:`${waitPosted ? "Wait posted" : "Status updated"} ${relativeTime(ride.lastUpdated)}`
  };
}
function toast(message) {
  const el = document.createElement("div");
  el.className = "toast"; el.textContent = message; $("#toastRegion").append(el);
  requestAnimationFrame(() => el.classList.add("show"));
  setTimeout(() => { el.classList.remove("show"); setTimeout(() => el.remove(), 250); }, 2600);
}
function refreshIssue() {
  const ids = parkIdsToRefresh();
  if (!navigator.onLine) return ids.some(id => rideData.ridesForPark(id).length)
    ? "You’re offline. Saved waits may be out of date."
    : "You’re offline. Reconnect to load wait times.";

  const failed = ids.filter(id => rideData.failures.has(id));
  if (!failed.length) return "";
  const scope = failed.length === 1 ? parkName(failed[0])
    : failed.length === ids.length ? "All parks" : `${failed.length} parks`;
  const reason = rideData.failures.get(failed[0]);
  const messages = {
    timeout: "The wait time request timed out.",
    denied: "The wait time service denied access.",
    busy: "Too many requests. Try again in a minute.",
    connection: "Can’t reach the wait time service.",
    feed: "Live waits are unavailable."
  };
  const message = failed.every(id => rideData.failures.get(id) === reason) ? messages[reason] : messages.feed;
  const cached = failed.some(id => rideData.ridesForPark(id).length);
  return `${scope} · ${message}${cached ? " Saved waits may be out of date." : ""}`;
}
function renderStatusBanner() {
  const banner = $("#networkBanner");
  if (!banner) return;

  let tone = "";
  let message = "";
  let action = "";
  let actionLabel = "";

  if (pendingServiceWorker) {
    tone = "update";
    message = "A ParkPulse update is ready.";
    action = "update-app";
    actionLabel = "Update";
  } else if (store.storageAvailable === false) {
    tone = "error";
    message = "Device storage unavailable. Watch changes won't save or sync. Check browser storage and reload.";
  } else {
    message = refreshIssue();
    tone = navigator.onLine ? "error" : "offline";
    if (message && navigator.onLine) {
      action = "retry-data";
      actionLabel = rideData.refreshing ? "Trying…" : "Try again";
    }
  }

  if (!message) {
    banner.className = "network-banner shell-width hidden";
    banner.innerHTML = "";
    return;
  }

  banner.className = `network-banner shell-width ${tone}`;
  banner.innerHTML = `<span>${escapeHtml(message)}</span>${action ? `<button type="button" data-banner-action="${action}">${escapeHtml(actionLabel)}</button>` : ""}`;

  const button = $("[data-banner-action]", banner);
  if (!button) return;
  if (action === "update-app") button.onclick = applyPendingUpdate;
  if (action === "retry-data") {
    button.disabled = rideData.refreshing;
    button.onclick = refreshRelevantParks;
  }
}
function applyPendingUpdate() {
  if (!pendingServiceWorker) return;
  pendingServiceWorker.postMessage({ type: "SKIP_WAITING" });
}
async function checkForAppUpdate() {
  const registration = serviceWorkerRegistration;
  if (!registration || document.hidden || !navigator.onLine || pendingServiceWorker) return;

  try {
    const response = await fetch(`./version.json?check=${Date.now()}`, { cache: "no-store" });
    const remote = response.ok ? await response.json() : null;
    if (remote?.version && remote.version !== APP_VERSION) {
      await registration.update();
      if (registration.waiting) {
        pendingServiceWorker = registration.waiting;
        renderStatusBanner();
      }
    }
  } catch {}
}

function watchForServiceWorkerUpdate(registration) {
  serviceWorkerRegistration = registration;

  const markReady = (worker) => {
    if (!worker || !navigator.serviceWorker.controller) return;
    pendingServiceWorker = worker;
    renderStatusBanner();
  };

  if (registration.waiting) markReady(registration.waiting);

  registration.addEventListener("updatefound", () => {
    const worker = registration.installing;
    if (!worker) return;
    worker.addEventListener("statechange", () => {
      if (worker.state === "installed") markReady(worker);
    });
  });

  checkForAppUpdate();
  setInterval(checkForAppUpdate, 5 * 60 * 1000);
}
function setTheme(systemChanged = false) {
  const state = store.snapshot;
  const root = document.documentElement;
  const nextTheme = state.theme === "system"
    ? (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")
    : state.theme;
  const nextAccent = state.accent || "blue";
  const visualColorChanged =
    root.dataset.theme !== nextTheme ||
    root.dataset.accent !== nextAccent;

  root.dataset.theme = nextTheme;
  root.dataset.accent = nextAccent;

  if (visualColorChanged) {
    root.classList.add("glass-color-snap");
    void root.offsetWidth;
    requestAnimationFrame(() => root.classList.remove("glass-color-snap"));
  }

  applySeasonalTheme();
  if (!visualColorChanged && !systemChanged) return;
  const color = getComputedStyle(root).backgroundColor;
  if (color) $('meta[name="theme-color"]').content = color;
}
function selectView(name) {
  const target = views[name];
  if (!target) return;

  const marker = $(".bottom-nav.ready .nav-selection");
  const previous = marker && selectionPosition(marker);
  store.update((s) => { s.activeView = name; }, "view");

  // Only build the views once. Recreating backdrop-filter elements on every
  // tab change makes browsers briefly composite them against a stale backdrop.
  if (!target.childElementCount) render();

  const root = document.documentElement;
  // Frosted and Liquid both use backdrop-filter layers. Force their glass
  // compositing to snap with the tab switch instead of tinting one frame later.
  const glassSurface = root.dataset.previewSurface;
  const snapGlass = glassSurface === "liquid" || glassSurface === "neutral";
  if (snapGlass) root.classList.add("glass-color-snap");

  for (const [key, el] of Object.entries(views)) el.classList.toggle("active", key === name);
  document.querySelectorAll(".nav-item").forEach((button) => {
    const active = button.dataset.viewTarget === name;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });

  if (previous) glideSelection(marker, previous);
  if (snapGlass) {
    void target.offsetWidth;
    requestAnimationFrame(() => root.classList.remove("glass-color-snap"));
  }

  window.scrollTo({ top: 0, left: 0, behavior: "auto" });
}
function animateEntry(node) {
  if (!node || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  node.animate?.([{ opacity: .72 }, { opacity: 1 }], { duration: 180, easing: "ease-out" });
}

// Seasonal names are cosmetic. Stale snapshots do not prove an overlay is active.
function rideDisplayName(ride) {
  if (!ride) return "";
  const name = String(ride.name || ride.rideName || "Attraction");
  const canonical = String(ride.canonicalName || name);
  if (ride.sourceMissing || ride.sourceStale ||
      (ride.lastUpdated && isRideStale(ride)) ||
      (!ride.lastUpdated && ride.canonicalName)) return canonical;
  return name;
}
function watchDisplayName(rule, ride) {
  return ride ? rideDisplayName(ride) : String(rule?.canonicalName || rule?.rideName || "Attraction");
}

function sortedRides(rides, state) {
  const q = state.query.trim().toLowerCase();
  let list = rides.filter((r) =>
    (!q || `${rideDisplayName(r)} ${r.canonicalName || ""} ${r.land}`.toLowerCase().includes(q)) &&
    (!state.openOnly || (r.isOpen && !isRideStale(r))) &&
    (!state.favoritesOnly || state.favorites.includes(String(r.id)))
  );
  const staleRank = (ride) => isRideStale(ride) ? 1 : 0;
  if (state.sort === "wait") list.sort((a,b) => staleRank(a) - staleRank(b) || (a.isOpen === b.isOpen ? (a.waitTime ?? Infinity) - (b.waitTime ?? Infinity) : a.isOpen ? -1 : 1));
  else if (state.sort === "name") list.sort((a,b) => staleRank(a) - staleRank(b) || rideDisplayName(a).localeCompare(rideDisplayName(b)));
  else list.sort((a,b) => {
    const freshness = staleRank(a) - staleRank(b);
    if (freshness) return freshness;

    const operating = Number(b.isOpen) - Number(a.isOpen);
    if (operating) return operating;

    const aRatio = rideComparison(a)?.ratio ?? Infinity;
    const bRatio = rideComparison(b)?.ratio ?? Infinity;
    if (aRatio !== bRatio) return aRatio - bRatio;

    return (a.waitTime ?? Infinity) - (b.waitTime ?? Infinity) || rideDisplayName(a).localeCompare(rideDisplayName(b));
  });
  return list;
}

function rideTrendMarkup(ride, status) {
  const trend = ride?.waitTrend;
  if (status.stale || !ride?.isOpen || ride.sourceMissing || ride.operationalStatus === "DOWN" ||
      !trend || !["up", "down"].includes(trend.direction)) return "";

  const delta = Number(trend.deltaMinutes);
  const windowMinutes = Number(trend.windowMinutes);
  if (!Number.isInteger(delta) || delta < 5 ||
      !Number.isInteger(windowMinutes) || windowMinutes < 10 || windowMinutes > 20) return "";

  const down = trend.direction === "down";
  const label = `Wait ${down ? "down" : "up"} ${delta} minutes over about ${windowMinutes} minutes`;
  return `<span class="wait-trend ${trend.direction}" role="img" aria-label="${label}" title="${label}"><span class="trend-arrow" aria-hidden="true">${down ? "↘" : "↗"}</span><span aria-hidden="true">${delta}</span></span>`;
}

function waitMarkup(value) {
  const minutes = /^(\d+) min$/.exec(value);
  return minutes ? `${minutes[1]} <small>min</small>` : escapeHtml(value);
}
function rideCard(ride, state = store.snapshot) {
  const star = "m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9Z";
  const favorite = state.favorites.includes(String(ride.id));
  const rule = state.rules.find(item => item.rideId === String(ride.id));
  const status = rideStatus(ride);
  const valueBadge = typicalComparisonBadge(ride);
  return `<article class="ride-card liquid-glass ${rule ? "watching" : ""} ${status.stale ? "stale" : ""}" data-ride-id="${escapeHtml(ride.id)}">
    <button class="ride-main" type="button" data-open-ride="${escapeHtml(ride.id)}">
      <div class="ride-copy">
        <span class="ride-land">${escapeHtml(ride.land)}</span>
        <h3>${escapeHtml(rideDisplayName(ride))}</h3>
        ${valueBadge ? `<span class="value-badge ${valueBadge.tone}">${escapeHtml(valueBadge.text)}</span>` : ""}
      </div>
      <div class="ride-status">
        <div class="ride-wait-line"><span class="wait ${status.stale ? "stale" : ride.isOpen ? "open" : "closed"}">${waitMarkup(status.wait)}</span>${rideTrendMarkup(ride, status)}</div>
        <span class="status-label">${escapeHtml(status.label)}</span>
      </div>
      <span class="updated">${escapeHtml(status.updated)}</span>
    </button>
    <div class="ride-actions">
      <button class="favorite-button ${favorite ? "active" : ""}" type="button" data-favorite="${escapeHtml(ride.id)}" aria-pressed="${favorite}" aria-label="${favorite ? "Unfavorite" : "Favorite"} ${escapeHtml(rideDisplayName(ride))}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${star}"/><path class="star-fill" d="${star}"/></svg></button>
      <button class="watch-button ${rule ? "active" : ""}" type="button" data-open-ride="${escapeHtml(ride.id)}" aria-label="${rule ? "Edit alert" : "Watch"} ${escapeHtml(rideDisplayName(ride))}">${iconBell(Boolean(rule))}</button>
    </div>
  </article>`;
}
function rideListMarkup(state = store.snapshot) {
  const parkRides = rideData.ridesForPark(state.selectedParkId);
  if (!parkRides.length && (rideData.refreshing || (!rideData.updatedAt && !rideData.error))) {
    return `<span class="loading-label" role="status">Loading live waits…</span>` +
      '<div class="placeholder liquid-glass" aria-hidden="true"><i></i><i></i><i></i></div>'.repeat(3);
  }
  const rides = sortedRides(parkRides, state);
  if (rides.length) return rides.map(ride => rideCard(ride, state)).join("");
  const empty = parkRides.length ? "No rides match that search."
    : rideData.failures.has(state.selectedParkId) ? "No saved waits for this park."
    : "No ride data is available for this park.";
  return `<div class="empty liquid-glass" role="status">${escapeHtml(empty)}</div>`;
}
function bindRideCards(root = views.explore) {
  root.querySelectorAll('[data-favorite]').forEach(button => {
    button.onclick = () => store.toggleFavorite(button.dataset.favorite);
  });
  root.querySelectorAll('[data-open-ride]').forEach((button) => {
    button.onclick = () => openRide(button.dataset.openRide, button);
  });
}
function renderRideResults() {
  const list = $(".ride-list", views.explore);
  if (!list) return renderExplore();
  list.innerHTML = rideListMarkup();
  updateResultCount();
  bindRideCards(list);
}
function dashboardMetrics(parkId, schedule, status, crowd) {
  const fresh = rideData.ridesForPark(parkId).filter((ride) =>
    !isRideStale(ride) && !ride.sourceMissing && ride.operationalStatus !== "UNKNOWN"
  );
  const open = fresh.filter((ride) => ride.isOpen);
  const waits = open.map((ride) => ride.waitTime)
    .filter((wait) => wait != null && Number.isFinite(Number(wait)) && Number(wait) >= 0)
    .map(Number).sort((a, b) => a - b);
  const middle = Math.floor(waits.length / 2);
  const medianWait = waits.length
    ? Math.round(waits.length % 2 ? waits[middle] : (waits[middle - 1] + waits[middle]) / 2)
    : null;
  const crowdView = crowdPresentation(crowd);
  const showCrowd = status.key === "open" && !ticketedEventState(schedule) && crowdView.kind === "level";
  const handoffWithoutLiveRides = status.key === "transition" && open.length === 0;
  return {
    operating: status.key === "closed" || !fresh.length || handoffWithoutLiveRides ? null : open.length,
    known: status.key === "closed" || !fresh.length || handoffWithoutLiveRides ? null : fresh.length,
    medianWait: status.key === "closed" ? null : medianWait,
    crowdLevel: showCrowd ? Math.round(Number(crowdView.level)) : null,
    crowdText: showCrowd ? crowdView.label : "",
    crowdTrend: showCrowd && ["up", "down", "steady"].includes(crowdView.trend?.direction) ? crowdView.trend.direction : null
  };
}

function crowdUnavailableReason(status, crowd) {
  if (status.key === "transition" || crowd?.reason === "ticketed-event-transition") return "Event transition";
  if (status.key === "event" || crowd?.reason === "ticketed-event") return "Paused for event";
  if (status.key === "unknown") return "Hours unavailable";
  return "Not enough data";
}

function dashboardMetricsMarkup(metrics, status, crowd, dashboard) {
  const crowdNote = metrics.crowdLevel == null ? crowdUnavailableReason(status, crowd) : "";
  const microTrend = { up: { angle:-45, label:"Growing" }, down: { angle:45, label:"Easing" }, steady: { angle:0, label:"Steady" } }[metrics.crowdTrend] || null;
  return `<div role="group" class="dashboard-stat stat-operating${status.key === "transition" && metrics.operating == null ? " stat-paused" : ""}" aria-label="${metrics.known == null ? "Operating attractions unavailable" : `${metrics.operating} of ${metrics.known} attractions with fresh status are operating`}">
      <strong class="dashboard-stat-value">${metrics.operating == null ? "—" : `<span class="stat-primary">${metrics.operating}</span><span class="stat-secondary">/${metrics.known}</span>`}</strong><small class="dashboard-stat-label">Operating</small>
    </div>
    <div class="dashboard-stat stat-median${status.key === "transition" && metrics.medianWait == null ? " stat-paused" : ""}"><strong class="dashboard-stat-value">${metrics.medianWait == null ? "—" : `<span class="stat-primary">${metrics.medianWait}</span><span class="stat-secondary">min</span>`}</strong><small class="dashboard-stat-label">Median live wait</small></div>
    ${dashboard.showCrowd ? `<div role="group" class="dashboard-stat stat-crowd ${metrics.crowdLevel == null ? "crowd-unavailable" : metrics.crowdLevel >= 8 ? "crowd-busy" : metrics.crowdLevel >= 5 ? "crowd-moderate" : "crowd-light"}" aria-label="${crowdNote ? `Crowd pressure unavailable: ${crowdNote}` : `Crowd pressure ${metrics.crowdLevel} out of 10, ${metrics.crowdText}${microTrend ? `, ${microTrend.label.toLowerCase()}` : ""}`}"><strong class="dashboard-stat-value">${metrics.crowdLevel == null ? "—" : `<span class="stat-primary">${metrics.crowdLevel}</span><span class="stat-secondary">/10</span>`}</strong><small class="dashboard-stat-label">Crowd pressure${microTrend ? `<span class="dashboard-stat-trend trend-${metrics.crowdTrend}" aria-hidden="true"><svg class="dashboard-trend-arrow" aria-hidden="true" viewBox="0 0 24 24"><path transform="rotate(${microTrend.angle} 12 12)" d="M3 12h17m-7-7 7 7-7 7"/></svg>${microTrend.label}</span>` : crowdNote ? `<span class="dashboard-crowd-note" aria-hidden="true">${escapeHtml(crowdNote)}</span>` : ""}</small></div>` : ""}`;
}

function dashboardConditionMarkup(state, schedule, status, crowd) {
  // The overview is always present in 2.1. Closed parks replace empty KPIs
  // with one compact status message, avoiding a duplicate card below.
  const hours = formatParkHours(schedule, Date.now(), state.useLocalTime);
  if (status?.key === "closed") {
    const park = PARKS.find((item) => item.id === Number(state.selectedParkId));
    return `<div class="dashboard-closed-summary" role="status" aria-label="${escapeHtml(park?.name || parkName(state.selectedParkId))} is closed">
      <span class="dashboard-closed-symbol" aria-hidden="true">${parkIcon(park)}</span>
      <div class="dashboard-closed-copy">
        <span class="eyebrow">Park status</span>
        <p>${escapeHtml(closedParkReason(status))}</p>
        ${hours ? `<span class="dashboard-closed-hours">${escapeHtml(hours)}</span>` : ""}
      </div>
    </div>`;
  }
  const eventWindow = status.key === "transition" || status.key === "event";
  const transition = status.key === "transition";
  const event = status.event;
  const zone = eventWindow && schedule?.timezone
    ? displayTimeZone(schedule.timezone, state.useLocalTime, resolvedLocalTimeZone()) : null;
  const regularHours = zone && schedule.openingTime && schedule.closingTime
    ? formatTimeRange(schedule.openingTime, schedule.closingTime, zone) : "";
  const eventHours = zone && event?.openingTime && event?.closingTime
    ? formatTimeRange(event.openingTime, event.closingTime, zone) : "";
  const metrics = dashboardMetrics(state.selectedParkId, schedule, status, crowd);
  const handoff = transition ? `<div class="dashboard-event-summary">
    <span class="eyebrow">Upcoming event</span>
    <strong class="dashboard-event-name">${escapeHtml(event?.name || "Special Ticketed Event")}</strong>
    <span class="dashboard-event-countdown">${escapeHtml(hours.replace(/^Event transition · /, ""))}</span>
    ${state.dashboard.showHours && eventHours ? `<span class="dashboard-event-hours">${escapeHtml(eventHours)}</span>` : ""}
    <p>${metrics.operating == null ? "Regular operations have ended. Live attraction availability may be limited until the event begins." : "Regular operations have ended. Live waits are shown for attractions reporting open."}</p>
  </div>` : "";
  return `${handoff}<div class="dashboard-metrics ${state.dashboard.showCrowd ? "" : "dashboard-two-stats"}">${dashboardMetricsMarkup(metrics, status, crowd, state.dashboard)}</div>
    ${!transition && state.dashboard.showHours && hours ? `<span class="park-hours">${escapeHtml(hours)}</span>` : ""}
    ${state.dashboard.showHours && eventWindow && regularHours ? `<span class="park-hours dashboard-regular-hours">Regular hours · ${escapeHtml(regularHours)}</span>` : ""}`;
}
function dashboardWatchesMarkup(state = store.snapshot) {
  if (!state.dashboard.showWatches || !state.rules.length) return "";
  const previews = state.rules.slice(0, 2);
  return `<section class="dashboard-watches liquid-glass" aria-label="Your active watches">
    <div class="dashboard-section-head"><div><span class="eyebrow">Your Watches</span><small>${state.rules.length} active ${state.rules.length === 1 ? "watch" : "watches"}</small></div>
    <button type="button" class="dashboard-text-action" data-view-jump="watching">View all ›</button></div>
    <div class="dashboard-watch-list">${previews.map((rule) => {
      const ride = rideData.rideById(rule.rideId);
      const status = rideStatus(ride);
      return `<button class="dashboard-watch" type="button" data-open-ride="${escapeHtml(rule.rideId)}">
        <span><strong>${escapeHtml(watchDisplayName(rule, ride))}</strong><small>${escapeHtml(parkName(rule.parkId))}</small></span>
        <span class="dashboard-watch-status"><b class="${status.stale ? "stale" : ride?.isOpen ? "open" : "closed"}">${escapeHtml(status.wait)}</b><small>${escapeHtml(status.label)}</small></span>
      </button>`;
    }).join("")}</div>
  </section>`;
}
function updateResultCount() {
  const count = $$(".ride-list .ride-card", views.explore).length;
  $(".result-count", views.explore).textContent = count ? String(count) : "";
}

// Capture the visible shape relative to its bar. A second tap can interrupt a
// glide, and the park strip is rebuilt when switching parks or getting new data.
function selectionPosition(mark) {
  if (!mark?.offsetWidth || matchMedia("(prefers-reduced-motion: reduce)").matches) return null;
  const bar = mark.closest(".park-strip, .bottom-nav").getBoundingClientRect();
  const rect = mark.getBoundingClientRect();
  return { x:(rect.left + rect.width/2 - bar.left)/bar.width,
    y:(rect.top + rect.height/2 - bar.top)/bar.height, width:rect.width/bar.width };
}
function glideSelection(mark, previous) {
  if (!previous || !mark) return;
  mark.getAnimations().forEach(animation => animation.cancel());
  const target = selectionPosition(mark);
  if (!target) return;
  const bar = mark.closest(".park-strip, .bottom-nav");
  const dx = (previous.x-target.x)*bar.offsetWidth;
  const dy = (previous.y-target.y)*bar.offsetHeight;
  if (Math.abs(dx)+Math.abs(dy)<1) return;
  // Stretch only the glass. Cap the extension on long jumps across three tabs.
  const stretch = Math.min(.16, Math.abs(dx)/mark.offsetWidth*.14);
  mark.animate?.([
    { transform:`translate(${dx}px,${dy}px) scaleX(${previous.width/target.width})` },
    { transform:`translate(${dx*.52}px,${dy*.52}px) scaleX(${1+stretch})`, offset:.48 },
    { transform:"translate(0,0) scaleX(1)" }
  ], { duration:255, easing:"cubic-bezier(.28,.78,.24,1)" });
}
function renderExplore() {
  const previous = selectionPosition($(".park-selection", views.explore));
  const state = store.snapshot;
  const schedule = rideData.hoursForPark(state.selectedParkId);
  const status = parkOperatingState(schedule);
  const crowd = rideData.crowdForPark(state.selectedParkId);
  const activeResort = RESORT_BY_ID.get(state.selectedResortId) || RESORTS[0];
  const dashboard = state.dashboard;
  const events = formatTicketedEvents(schedule, state.useLocalTime);
  views.explore.classList.toggle("dashboard-compact", dashboard.density === "compact");
  views.explore.innerHTML = `
    <div class="dashboard-intro-grid">
      <div class="dashboard-overview-stack">
    <section class="dashboard-overview liquid-glass" aria-label="Park overview">
      <div class="dashboard-overview-head">
        ${parkScene(state.selectedParkId)}
        <button class="resort-switch" type="button" data-view-jump="resorts" aria-label="Switch resort, current destination ${escapeHtml(activeResort.name)}"><span>${escapeHtml(activeResort.name)}</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button>
        <h2>${escapeHtml(parkName(state.selectedParkId))}</h2>
        <div class="overview-details"><span class="park-status-slot">${status.key === "unknown" ? '<span class="overview-unknown">Hours unavailable</span>' : parkStatusPillMarkup(status)}</span>
        <span class="refresh-copy">${dashboardRefreshCopy()}</span></div>
      </div>
      <div class="dashboard-condition-slot" data-park-state="${status.key}">${dashboardConditionMarkup(state, schedule, status, crowd)}</div>
      <div class="park-events">${events.map((event) => `<span class="park-event"><b>✦ ${escapeHtml(event.name)}</b><span>${escapeHtml(event.hours)}</span></span>`).join("")}</div>
    </section>
    <div class="park-strip" role="group" aria-label="Choose a park">
      ${parksForResort(state.selectedResortId).map((p) => {
        const chipStatus = parkOperatingState(rideData.hoursForPark(p.id));
        const statusLabel = chipStatus.key === "unknown" ? "" : `, ${chipStatus.label.toLowerCase()}`;
        return `<button type="button" class="park-chip ${p.id === state.selectedParkId ? "active" : ""}" data-park="${p.id}" aria-pressed="${p.id === state.selectedParkId}" aria-label="${escapeHtml(p.name + statusLabel)}">${p.id === state.selectedParkId ? '<span class="park-selection" aria-hidden="true"></span>' : ""}${parkIcon(p)}<span>${p.short}</span><span class="park-chip-status ${parkChipStatusClass(chipStatus)}" aria-hidden="true"></span></button>`;
      }).join("")}
    </div>
      </div>
      <div class="dashboard-actions-stack">
    <div class="park-feature-slot" data-park-state="${status.key}">${parkFeatureMarkup(state, schedule, status)}</div>
    ${dashboardWatchesMarkup(state)}
    <section class="toolbar liquid-glass" aria-label="Attraction filters">
      <label class="search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg><input id="rideSearch" type="search" enterkeyhint="search" autocapitalize="none" autocomplete="off" spellcheck="false" aria-label="Search rides in ${escapeHtml(parkName(state.selectedParkId))}" placeholder="Search attractions" value="${escapeHtml(state.query)}"></label>
      <div class="dashboard-filter-row" role="group" aria-label="Quick filters">
        <button class="filter-button ${state.openOnly ? "active" : ""}" type="button" data-toggle-open aria-pressed="${state.openOnly}"><svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/></svg>Open only</button>
        <button class="filter-button ${state.favoritesOnly ? "active" : ""}" type="button" data-toggle-favorites aria-pressed="${state.favoritesOnly}"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9Z"/></svg>Favorites</button>
      </div>
      <select id="sortSelect" aria-label="Sort rides"><option value="recommended" ${state.sort === "recommended" ? "selected" : ""}>Best now</option><option value="wait" ${state.sort === "wait" ? "selected" : ""}>Lowest wait</option><option value="name" ${state.sort === "name" ? "selected" : ""}>A–Z</option></select>
    </section>
      </div>
    </div>
    <div class="section-heading dashboard-ride-heading"><div class="park-heading-copy"><h2>Attractions</h2><span class="result-count" role="status" aria-label="Matching attractions"></span></div></div>
    <div class="ride-list">${rideListMarkup(state)}</div>`;
  glideSelection($(".park-selection", views.explore), previous);
  frameGlassPhoto($(".dashboard-overview", views.explore));
  updateResultCount();
}
function renderResorts() {
  const state = store.snapshot;
  views.resorts.innerHTML = `
    <div class="page-heading"><span class="eyebrow">Your destination</span><h2>Resorts</h2><p>Pick your resort. Your parks, waits and recommendations follow along.</p></div>
    <div class="resort-list" aria-label="Available and upcoming resorts">
      ${RESORTS.map((resort) => {
        const parks = parksForResort(resort.id);
        const enabled = resort.enabled && parks.length > 0;
        const selected = enabled && resort.id === state.selectedResortId;
        const count = resort.parkIds.length;
        const symbol = parkScene(resort.parkIds[0], resort.id);
        const caption = `${count} theme ${count === 1 ? "park" : "parks"}`;
        return `<button type="button" class="resort-card liquid-glass ${selected ? "selected" : ""} ${enabled ? "" : "unavailable"}" data-resort="${escapeHtml(resort.id)}" aria-pressed="${selected}" ${enabled ? "" : 'disabled aria-disabled="true"'}>
          <span class="resort-card-mark" aria-hidden="true">${symbol}</span>
          <span class="resort-card-copy"><strong>${escapeHtml(resort.name)}</strong><span>${escapeHtml(resort.location || "")}</span><small>${escapeHtml(caption)}</small></span>
          <span class="resort-card-status ${selected ? "selected" : ""}">${selected ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg><span>Selected</span>' : enabled ? '<span>Choose</span>' : '<span>Coming soon</span>'}</span>
        </button>`;
      }).join("")}
    </div>
    <p class="resort-helper">Your choice is saved on this device. Favorites and ride alerts stay with you across resorts.</p>`;
}
function renderWatching() {
  const rules = store.snapshot.rules;
  views.watching.innerHTML = `
    <div class="page-heading"><span class="eyebrow">Your alerts</span><h2>Watching</h2><p>Manage wait targets and reopening alerts across both resorts.</p></div>
    ${!pushOn ? `<button class="notification-callout liquid-glass" type="button" data-enable-push><span>${iconBell()}</span><div><strong>Turn on notifications</strong><small>Your watches are saved, but notifications are off.</small></div><b>Enable</b></button>` : ""}
    <div class="watch-list">${rules.length ? rules.map((rule) => {
      const ride = rideData.rideById(rule.rideId);
      const detail = [rule.reopen ? "Reopening" : null, rule.threshold ? `≤ ${rule.threshold} min` : null].filter(Boolean).join(" · ");
      const status = rideStatus(ride);
      return `<article class="watch-card liquid-glass ${status.stale ? "stale" : ""}"><button class="watch-card-main" type="button" data-open-ride="${escapeHtml(rule.rideId)}"><span class="ride-land">${escapeHtml(parkName(rule.parkId))}</span><h3>${escapeHtml(watchDisplayName(rule, ride))}</h3><p>${escapeHtml(detail || "Status watch")} · ${remaining(rule)}</p></button><div class="watch-live"><span class="wait ${status.stale ? "stale" : ride?.isOpen ? "open" : "closed"}">${escapeHtml(status.wait)}</span><button class="delete-watch" type="button" data-delete-watch="${escapeHtml(rule.rideId)}" aria-label="Stop watching ${escapeHtml(watchDisplayName(rule, ride))}">×</button></div></article>`;
    }).join("") : `<div class="empty liquid-glass"><span class="empty-icon">${iconBell()}</span><h3>Nothing here yet</h3><p>Pick a ride, set a target, and ParkPulse will keep an eye on it.</p><button type="button" data-view-jump="explore">Find a ride</button></div>`}</div>`;
}
async function refreshBackendState() {
  const next = await backendHealth().catch(() => null);
  backendState = next || { ok: false };
  renderSettings();
  bindDynamic();
}

async function refreshAnalyticsState() {
  const next = await fetchAnalyticsStatus().catch(() => null);
  if (next) analyticsState = next;
  renderSettings();
  bindDynamic();
}

function renderSettings() {
  const focusedSetting = views.settings.contains(document.activeElement) ? document.activeElement : null;
  const state = store.snapshot;
  const permission = "Notification" in window ? Notification.permission : "unsupported";
  const platform = platformInfo();
  const install = installSetting();
  const iosNeedsInstall = platform.ios && !platform.standalone;
  const pushBlocked = permission === "denied";
  const pushCopy = pushOn
    ? (rulesSynced ? "Connected · watches synced" : "Watches pending sync — retrying automatically")
    : iosNeedsInstall
      ? "Add ParkPulse to your Home Screen and open it there first."
      : pushBlocked
        ? "Blocked in your browser or device settings."
        : "Not enabled";
  const pushAction = pushOn
    ? `<button type="button" data-toggle-push class="setting-action">Disable</button>`
    : iosNeedsInstall
      ? `<button type="button" data-install class="setting-action">Install first</button>`
      : pushBlocked
        ? `<span class="health-pill bad">Blocked</span>`
        : `<button type="button" data-toggle-push class="setting-action">Enable</button>`;
  const stagedPush = backendState?.stagingPushTestOnly === true;
  const waitWatch = state.rules.find((rule) => rule.threshold != null);
  const reopenWatch = state.rules.find((rule) => rule.reopen === true);
  const stagingAlertTests = stagedPush && pushOn
    ? `<div class="setting-row"><div><strong>Simulated ride alerts</strong>
          <small>Test the real alert rules with pretend transitions. Live ride data won't change.</small>
        </div><span class="health-pill good staging-test-label">Staging only</span></div>
        ${waitWatch ? `<div class="setting-row"><div><strong>Wait target test</strong>
          <small>Simulate a drop below your target for ${escapeHtml(waitWatch.rideName)}.</small></div>
          <button type="button" data-simulate-alert="wait" data-ride-id="${escapeHtml(waitWatch.rideId)}"
            class="setting-action">Send test</button></div>` : ""}
        ${reopenWatch ? `<div class="setting-row"><div><strong>Reopening test</strong>
          <small>Simulate ${escapeHtml(reopenWatch.rideName)} reopening.</small></div>
          <button type="button" data-simulate-alert="reopen" data-ride-id="${escapeHtml(reopenWatch.rideId)}"
            class="setting-action">Send test</button></div>` : ""}
        ${!waitWatch || !reopenWatch ? `<div class="setting-row"><div><strong>More test options</strong>
          <small>Add a ride watch with ${!waitWatch && !reopenWatch ? "a wait target and reopening alerts" : !waitWatch ? "a wait target" : "reopening alerts"} enabled to unlock both tests.</small></div>
          <button type="button" data-view-jump="explore" class="setting-action">Find ride</button></div>` : ""}`
    : "";
  const scheduledProbeWatch = waitWatch || reopenWatch;
  const scheduledProbe = backendState?.stagingCronProbeAvailable === true && pushOn
    ? `<div class="setting-row"><div><strong>Scheduled queue test</strong>
        <small>Arm one labeled alert for the next five-minute staging run. Tests the D1 queue, push delivery and notification checkpoint.</small></div>
        ${scheduledProbeWatch
          ? `<button type="button" class="setting-action" data-arm-cron-probe
              data-kind="${waitWatch ? "wait" : "reopen"}"
              data-ride-id="${escapeHtml(scheduledProbeWatch.rideId)}">Arm test</button>`
          : `<button type="button" class="setting-action" data-view-jump="explore">Find ride</button>`}</div>`
    : "";
  const liveProbe = backendState?.stagingLiveProbeAvailable === true && pushOn
    ? `<div class="setting-row"><div><strong>Real ride-change verification</strong>
        <small>One device only. Observe live source updates every five minutes for up to 12 hours; no pretend wait times. Stops after the first qualifying real change; provider retries may occur.</small></div>
        <span class="health-pill good staging-test-label">Staging only</span></div>
      ${waitWatch ? `<div class="setting-row"><div><strong>Real wait-drop test</strong><small>Watch ${escapeHtml(waitWatch.rideName)} cross your saved target.</small></div>
        <button type="button" class="setting-action" data-arm-live-probe data-kind="wait" data-ride-id="${escapeHtml(waitWatch.rideId)}">Observe</button></div>` : ""}
      ${reopenWatch ? `<div class="setting-row"><div><strong>Real reopening test</strong><small>Watch ${escapeHtml(reopenWatch.rideName)} reopen naturally.</small></div>
        <button type="button" class="setting-action" data-arm-live-probe data-kind="reopen" data-ride-id="${escapeHtml(reopenWatch.rideId)}">Observe</button></div>` : ""}
      <div class="setting-row"><div><strong>Observation status</strong><small>Check the saved progress and delivery result for this device.</small></div>
        <button type="button" class="setting-action" data-check-live-probe>Check</button></div>`
    : "";
  const installRow = install.visible
    ? `<div class="setting-row install-status-row"><div><strong>Install ParkPulse</strong><small>${escapeHtml(install.copy)}</small></div>${install.installed ? `<span class="health-pill good">Installed</span>` : `<button type="button" data-install class="setting-action">${escapeHtml(install.action)}</button>`}</div>`
    : "";
  const backendCopy = backendState?.ok === true ? `Online · Worker ${backendState.version || ""}`.trim() : backendState?.ok === false ? "Unavailable" : "Checking…";
  const refreshCopy = rideData.updatedAt ? relativeTime(rideData.updatedAt) : "Not yet";
  const notificationEngine = backendState?.notificationEngine || null;
  const alertEngineCopy = !backendState?.ok
    ? "Waiting for the Worker"
    : !notificationEngine
      ? "Deploy the latest Worker to check scheduled alerts"
      : notificationEngine.status === "running"
        ? `Checked ${relativeTime(notificationEngine.lastCheck)} · every ${notificationEngine.cadenceMinutes || 5} min`
        : notificationEngine.status === "waiting"
          ? "Waiting for the first scheduled check"
          : notificationEngine.status === "stale"
            ? `Last checked ${relativeTime(notificationEngine.lastCheck)} · scheduler may be stuck`
            : notificationEngine.reason === "no-fresh-rides"
              ? "No fresh rides in the latest check. Waiting for the feeds to recover."
            : notificationEngine.reason === "d1-read-limit"
              ? "D1 read limit reached — ride alerts are paused until Cloudflare resets usage or the plan is upgraded."
              : "D1 is unavailable — ride alerts may be paused.";
  const alertEngineLabel = !notificationEngine
    ? "Worker update"
    : notificationEngine.status === "running"
      ? "Running"
      : notificationEngine.status === "waiting"
        ? "Starting"
        : "Needs attention";
  const alertEngineTone = notificationEngine?.status === "running" ? "good" : notificationEngine ? "bad" : "";
  const historyDiagnosticsAvailable = analyticsState?.ok === true && typeof analyticsState.historyCollecting === "boolean";
  const historyCopy = historyDiagnosticsAvailable
    ? analyticsState.historyCollecting
      ? "Five-minute ride samples are coming in normally."
      : analyticsState.latestHistorySample
        ? `Last sample ${relativeTime(analyticsState.latestHistorySample)} — this may need attention.`
        : "Waiting for the first history sample."
    : backendState?.ok === true
      ? "Couldn’t check history right now — retrying automatically."
      : backendState?.ok === false
        ? "Worker unavailable — history status can’t be checked."
        : "Checking history collection…";
  const historyLabel = historyDiagnosticsAvailable
    ? analyticsState.historyCollecting ? "Collecting" : "Not current"
    : backendState?.ok === true ? "Retrying" : backendState?.ok === false ? "Unavailable" : "Checking";
  const historyTone = historyDiagnosticsAvailable
    ? analyticsState.historyCollecting ? "good" : "bad"
    : backendState?.ok === false ? "bad" : "";

  const systemLabel = backendState?.ok === true ? "Online" : backendState?.ok === false ? "Unavailable" : "Checking";
  const systemTone = backendState?.ok === true ? "good" : backendState?.ok === false ? "bad" : "";
  const systemCopy = `Ride data ${refreshCopy} · ${rideData.sourceSummary || "Waiting for source"}`;

  const stagingTestPush = backendState?.staging === true && backendState?.stagingPushTestOnly === true;
  const notificationsReady = backendState?.ok === true &&
    backendState?.vapidConfigured === true &&
    notificationEngine?.status === "running";
  const notificationsLabel = backendState?.ok === false
    ? "Unavailable"
    : stagingTestPush
      ? "Test mode"
      : notificationsReady
      ? "Ready"
      : !backendState?.vapidConfigured && backendState?.ok === true
        ? "Needs setup"
        : notificationEngine?.status === "waiting"
          ? "Starting"
          : backendState?.ok === true
            ? "Needs attention"
            : "Checking";
  const notificationsTone = (notificationsReady || stagingTestPush) ? "good" : ["Unavailable","Needs setup","Needs attention"].includes(notificationsLabel) ? "bad" : "";
  const notificationsCopy = backendState?.ok === true
    ? stagingTestPush
      ? "Staging device push ready · Automatic ride alerts disabled"
      : `Push ${backendState?.vapidConfigured ? "ready" : "not configured"} · Alerts ${notificationEngine?.status === "running" ? "running" : notificationEngine?.status || "checking"}`
    : "Push + ride alert status";

  const baselineCopy = analyticsState?.ok
    ? `${analyticsState.baselineRides}/${analyticsState.totalRides} baselines`
    : "Baselines checking";
  const historySummaryCopy = `${historyLabel} · ${baselineCopy}`;
  const historySummaryLabel = historyDiagnosticsAvailable
    ? analyticsState.historyCollecting ? "Healthy" : "Needs attention"
    : backendState?.ok === false ? "Unavailable" : "Checking";
  const historySummaryTone = historySummaryLabel === "Healthy" ? "good" : ["Needs attention","Unavailable"].includes(historySummaryLabel) ? "bad" : "";

  const pushGroup = `
    <section class="settings-group liquid-glass" data-settings-push>
      <div class="setting-row"><div><strong>Push notifications</strong><small>${escapeHtml(pushCopy)}</small></div>${pushAction}</div>
      ${pushOn ? `<div class="setting-row"><div><strong>Test notification</strong><small>Make sure push is actually working on this device.</small></div><button type="button" data-test-push class="setting-action">Send test</button></div>` : ""}
      ${stagingAlertTests}
      ${scheduledProbe}
      ${liveProbe}
      ${installRow}
    </section>`;
  const statusGroup = `
    <section class="settings-group liquid-glass status-diagnostics status-summary">
      <div class="setting-row"><div><strong>System</strong><small>${escapeHtml(systemCopy)}</small></div><span class="health-pill ${systemTone}">${escapeHtml(systemLabel)}</span></div>
      <div class="setting-row"><div><strong>Notifications</strong><small>${escapeHtml(notificationsCopy)}</small></div><span class="health-pill ${notificationsTone}">${escapeHtml(notificationsLabel)}</span></div>
      <div class="setting-row"><div><strong>History</strong><small>${escapeHtml(historySummaryCopy)}</small></div><span class="health-pill ${historySummaryTone}">${escapeHtml(historySummaryLabel)}</span></div>
      <div class="setting-row"><div><strong>App version</strong><small>Current ParkPulse build</small></div><span class="setting-value">v${APP_VERSION}</span></div>
      <details class="diagnostics-details" ${diagnosticsExpanded ? "open" : ""}>
        <summary><span><strong>Show diagnostics</strong><small>Data source, API, alert engine, and history details</small></span><span class="diagnostics-chevron" aria-hidden="true">›</span></summary>
        <div class="diagnostics-expanded">
          <div class="setting-row"><div><strong>Worker</strong><small>Backend + notification status</small></div><span class="health-pill ${backendState?.ok === true ? "good" : backendState?.ok === false ? "bad" : ""}">${escapeHtml(backendCopy)}</span></div>
          <div class="setting-row"><div><strong>Data source</strong><small>Powered by <a class="data-source-link" href="https://themeparks.wiki/" target="_blank" rel="noopener noreferrer">ThemeParks.wiki</a> and <a class="data-source-link" href="https://queue-times.com/" target="_blank" rel="noopener noreferrer">Queue-Times.com</a></small></div><span class="setting-value">${escapeHtml(rideData.sourceSummary || "Waiting…")}</span></div>
          <div class="setting-row"><div><strong>ThemeParks API key</strong><small>Used by the Worker — never stored in the app.</small></div><span class="health-pill ${backendState?.themeParksApiKeyConfigured ? "good" : ""}">${backendState?.themeParksApiKeyConfigured ? "Connected" : "Anonymous"}</span></div>
          <div class="setting-row"><div><strong>Ride alert engine</strong><small>${escapeHtml(alertEngineCopy)}</small></div><span class="health-pill ${alertEngineTone}">${escapeHtml(alertEngineLabel)}</span></div>
          <div class="setting-row"><div><strong>History collection</strong><small>${escapeHtml(historyCopy)}</small></div><span class="health-pill ${historyTone}">${escapeHtml(historyLabel)}</span></div>
          <div class="setting-row"><div><strong>Trend baselines</strong><small>${analyticsState?.themeParksApiKeyConfigured === false ? "Historical backfill is paused because the ThemeParks API key is missing." : "History used for Best Now + crowd estimates"}</small></div><span class="setting-value">${analyticsState?.ok ? `${analyticsState.baselineRides}/${analyticsState.totalRides} rides` : backendState?.ok === true ? "Retrying…" : backendState?.ok === false ? "Unavailable" : "Checking…"}</span></div>
          <div class="setting-row"><div><strong>Diagnostics</strong><small>Copies basic status. No secrets or push keys.</small></div><button type="button" data-copy-diagnostics class="setting-action">Copy</button></div>
        </div>
      </details>
    </section>`;

  // A health check can finish between pointerdown and click. Keep the
  // preference controls mounted so a picker or the next tap isn't lost.
  const pushSection = $("[data-settings-push]", views.settings);
  if (pushSection) {
    const statusSection = $(".status-summary", views.settings);
    for (const [section, markup] of [[pushSection, pushGroup], [statusSection, statusGroup]]) {
      const template = document.createElement("template");
      template.innerHTML = markup;
      const next = template.content.firstElementChild;
      if (!section.isEqualNode(next)) section.replaceWith(next);
    }
    for (const button of $$("[data-accent-choice]", views.settings)) {
      const active = button.dataset.accentChoice === state.accent;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    }
    if (focusedSetting && !focusedSetting.isConnected) {
      replacementFor(focusedSetting)?.focus({ preventScroll:true });
    }
    return;
  }

  views.settings.innerHTML = `
    <div class="page-heading"><span class="eyebrow">ParkPulse</span><h2>Settings</h2><p>Customize your dashboard, appearance and alerts.</p></div>
    ${pushGroup}
    <div class="settings-section-title" role="heading" aria-level="3">Dashboard</div>
    <section class="settings-group liquid-glass">
      <label class="setting-row"><div><strong>Layout density</strong><small>Compact shows more rides at a glance.</small></div><select id="dashboardDensitySelect"><option value="compact" ${state.dashboard.density === "compact" ? "selected" : ""}>Compact</option><option value="comfortable" ${state.dashboard.density === "comfortable" ? "selected" : ""}>Comfortable</option></select></label>
      <label class="setting-row"><div><strong>Worth a Look</strong><small>Show one suggested attraction on Explore.</small></div><span class="setting-switch"><input id="dashboardWorthToggle" type="checkbox" ${state.dashboard.showWorth ? "checked" : ""} aria-label="Show Worth a Look"><span class="switch"></span></span></label>
      <label class="setting-row"><div><strong>Watch previews</strong><small>Only appears when you have active watches.</small></div><span class="setting-switch"><input id="dashboardWatchesToggle" type="checkbox" ${state.dashboard.showWatches ? "checked" : ""} aria-label="Show active watch previews"><span class="switch"></span></span></label>
      <label class="setting-row"><div><strong>Park hours</strong><small>Show today's hours on the park overview.</small></div><span class="setting-switch"><input id="dashboardHoursToggle" type="checkbox" ${state.dashboard.showHours ? "checked" : ""} aria-label="Show park hours"><span class="switch"></span></span></label>
      <label class="setting-row"><div><strong>Crowd pressure</strong><small>Show the estimate when enough reliable data exists.</small></div><span class="setting-switch"><input id="dashboardCrowdToggle" type="checkbox" ${state.dashboard.showCrowd ? "checked" : ""} aria-label="Show crowd pressure"><span class="switch"></span></span></label>
    </section>
    <div class="settings-section-title" role="heading" aria-level="3">Customization</div>
    <section class="settings-group liquid-glass">
      <label class="setting-row"><div><strong>Appearance</strong><small>Follow your device, use true black in Dark, or choose a softer Light.</small></div><select id="themeSelect"><option value="system" ${state.theme === "system" ? "selected" : ""}>System</option><option value="dark" ${state.theme === "dark" ? "selected" : ""}>Dark</option><option value="light" ${state.theme === "light" ? "selected" : ""}>Light</option></select></label>
      <div class="setting-row accent-setting"><div><strong>Accent color</strong><small>Tint cards, backgrounds, controls and charts.</small></div><div class="accent-picker" role="group" aria-label="Accent color">${ACCENTS.map((accent) => `<button type="button" class="accent-swatch accent-${accent.id} ${state.accent === accent.id ? "active" : ""}" data-accent-choice="${accent.id}" aria-label="${accent.label}" aria-pressed="${state.accent === accent.id}"><span></span></button>`).join("")}</div></div>
      <div class="setting-row glass-style-setting"><div><strong>Glass style</strong><small>Choose a softer frosted look or the clearer refractive Liquid Glass effect.</small></div><div class="glass-style-picker" role="group" aria-label="Glass style"><button type="button" data-glass-style="frosted" aria-pressed="${glassStyleSetting() === "frosted"}" class="${glassStyleSetting() === "frosted" ? "active" : ""}">Frosted</button><button type="button" data-glass-style="liquid" aria-pressed="${glassStyleSetting() === "liquid"}" class="${glassStyleSetting() === "liquid" ? "active" : ""}">Liquid</button></div></div>
      <label class="setting-row local-time-setting"><div><strong>Use my local time</strong><small>Show park hours, event times, and history labels in this device’s time zone. Turn off to use each park’s local time.</small></div><span class="setting-switch"><input id="localTimeToggle" type="checkbox" ${state.useLocalTime ? "checked" : ""} aria-label="Use my local time"><span class="switch"></span></span></label>
      <label class="setting-row seasonal-effects-setting"><div><strong>Seasonal effects</strong><small>Automatically adds subtle holiday ambience when the season rolls around.</small></div><span class="setting-switch"><input id="seasonalEffectsToggle" type="checkbox" ${seasonalEffectsEnabled() ? "checked" : ""} aria-label="Seasonal effects"><span class="switch"></span></span></label>
    </section>
    <div class="settings-section-title" role="heading" aria-level="3">Status</div>
    ${statusGroup}
    <section class="settings-group liquid-glass"><div class="about-row"><strong>Data</strong><p>ThemeParks.wiki is the main live feed. Queue-Times only steps in when a ride is missing. If the data is stale, ParkPulse says so instead of pretending it’s live.</p><a href="https://www.themeparks.wiki/" target="_blank" rel="noopener noreferrer">ThemeParks.wiki ↗</a> · <a href="https://queue-times.com/" target="_blank" rel="noopener noreferrer">Queue-Times ↗</a></div></section>
    <p class="fine-print">ParkPulse is an independent project and is not affiliated with or endorsed by Disney.</p>`;

}
function updateWatchBadge() {
  const n = store.snapshot.rules.length;
  $("#watchingBadge").textContent = n > 9 ? "9+" : String(n);
  $("#watchingBadge").classList.toggle("hidden", n === 0);
}
function dashboardRefreshCopy() {
  if (rideData.refreshing) return "Checking…";
  const checked = rideData.checkedAt(store.snapshot.selectedParkId);
  if (checked) return `Checked ${relativeTime(checked)}`;
  return rideData.failures.has(store.snapshot.selectedParkId) ? "Check unavailable" : "Loading…";
}
function renderRefreshCopy() {
  const el = $(".refresh-copy", views.explore);
  if (el) el.textContent = dashboardRefreshCopy();
}
function refreshSuggestion(state, schedule = rideData.hoursForPark(state.selectedParkId), status = parkOperatingState(schedule)) {
  const featureSlot = $(".park-feature-slot", views.explore);
  // Stale rides and changed waits must also update when search has focus.
  if (featureSlot) {
    featureSlot.dataset.parkState = status.key;
    featureSlot.innerHTML = parkFeatureMarkup(state, schedule, status);
    bindRideCards(featureSlot);
    const another = $("[data-next-up-another]", featureSlot);
    if (another) another.onclick = cycleNextUp;
  }
}
function renderParkHours() {
  const state = store.snapshot;
  const parkId = state.selectedParkId;
  const schedule = rideData.hoursForPark(parkId);
  const status = parkOperatingState(schedule);
  const statusSlot = $(".park-status-slot", views.explore);
  if (statusSlot) statusSlot.innerHTML = status.key === "unknown" ? '<span class="overview-unknown">Hours unavailable</span>' : parkStatusPillMarkup(status);
  const conditionSlot = $(".dashboard-condition-slot", views.explore);
  if (conditionSlot) {
    conditionSlot.dataset.parkState = status.key;
    conditionSlot.innerHTML = dashboardConditionMarkup(state, schedule, status, rideData.crowdForPark(parkId));
  }

  parksForResort(state.selectedResortId).forEach((park) => {
    const button = $(`[data-park="${park.id}"]`, views.explore);
    if (!button) return;
    const chipStatus = parkOperatingState(rideData.hoursForPark(park.id));
    const dot = $(".park-chip-status", button);
    if (dot) dot.className = `park-chip-status ${parkChipStatusClass(chipStatus)}`;
    const statusLabel = chipStatus.key === "unknown" ? "" : `, ${chipStatus.label.toLowerCase()}`;
    button.setAttribute("aria-label", park.name + statusLabel);
  });

  refreshSuggestion(state, schedule, status);

  const watches = $(".dashboard-watches", views.explore);
  if (watches) {
    watches.outerHTML = dashboardWatchesMarkup(state);
    const updated = $(".dashboard-watches", views.explore);
    if (updated) {
      bindRideCards(updated);
      $("[data-view-jump]", updated).onclick = () => selectView("watching");
    }
  }

  const eventsEl = $(".park-events", views.explore);
  if (eventsEl) {
    const events = formatTicketedEvents(schedule, state.useLocalTime);
    eventsEl.innerHTML = events.map((event) =>
      `<span class="park-event"><b>✦ ${escapeHtml(event.name)}</b><span>${escapeHtml(event.hours)}</span></span>`
    ).join("");
  }

  const crowdEl = $(".park-crowd-wrap", views.explore);
  if (crowdEl) crowdEl.innerHTML = crowdMarkup(rideData.crowdForPark(parkId), schedule);
}
function renderRideDataUpdate() {
  if (!document.activeElement?.matches("#rideSearch, #sortSelect")) return renderViews();
  renderRideResults();
  renderRefreshCopy();
  renderParkHours();
  renderWatching();
  renderSettings();
  updateWatchBadge();
  setTheme();
  bindDynamic();
}
function replacementFor(control) {
  // After a live refresh, match controls by identity, never by list index.
  if (!control || control.isConnected) return control;
  if (control.id) return document.getElementById(control.id);
  const name = control.getAttribute("aria-label");
  const data = Object.keys(control.dataset);
  return $$("button,summary", $(".view-panel.active")).find(candidate =>
    candidate.tagName === control.tagName && candidate.className.split(" ")[0] === control.className.split(" ")[0] &&
    (data.length ? data.every(key => candidate.dataset[key] === control.dataset[key]) :
      name ? candidate.getAttribute("aria-label") === name : control.tagName === "SUMMARY"));
}
// Changes above the ride list (especially the first or last watch) must not
// move a ride out from under the user. Measure synchronously, before paint.
function keepListPosition(update) {
  const panel = $(".view-panel.active");
  const list = panel && $(".ride-list, .watch-list", panel);
  if (!list) return update();
  const focus = document.activeElement;
  const origin = replacementFor(sheetReturnFocus) || focus;
  const target = list.contains(origin) ? origin : null;
  const top = list.getBoundingClientRect().top;
  const y = window.scrollY;
  const buttonTop = target?.getBoundingClientRect().top;
  const anchorButton = buttonTop >= 0 && buttonTop < window.innerHeight;
  update();
  if (!panel.classList.contains("active")) return;
  const current = $(".ride-list, .watch-list", panel);
  if (!current) return;
  const next = replacementFor(target);
  if (next && target === focus && document.activeElement === document.body) {
    next.focus({ preventScroll:true });
  }
  if (!y || (!anchorButton && top > 0)) return;
  const shift = anchorButton && next
    ? next.getBoundingClientRect().top - buttonTop
    : current.getBoundingClientRect().top - top;
  if (Math.abs(shift) >= 0.5) window.scrollBy({ top:shift, behavior:"instant" });
}

// A star changes the recommendation, but never the order of the rides.
// Leave the original card and its focus intact unless the filter removes it.
function updateFavorites() {
  const state = store.snapshot;
  for (const button of $$("[data-favorite]", views.explore)) {
    const active = state.favorites.includes(button.dataset.favorite);
    if (button.classList.contains("active") === active) continue;
    if (state.favoritesOnly && !active) {
      const card = button.closest(".ride-card");
      const neighbor = card.nextElementSibling || card.previousElementSibling;
      const focused = document.activeElement === button;
      card.remove();
      if (neighbor) updateResultCount();
      else renderRideResults();
      if (focused) {
        const next = neighbor ? $("[data-favorite]", neighbor) : $("[data-toggle-favorites]", views.explore);
        next.focus({ preventScroll:true });
      }
    } else {
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
      const star = $("svg", button);
      star.getAnimations().forEach(animation => animation.cancel());
      if (active && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
        star.animate?.([{ transform:"scale(1)" }, { transform:"scale(1.17)", offset:.68 },
          { transform:"scale(1)" }], { duration:270, easing:"ease-in-out" });
      }
      const name = $("h3", button.closest(".ride-card")).textContent;
      button.setAttribute("aria-label", (active ? "Unfavorite " : "Favorite ") + name);
    }
  }
  refreshSuggestion(state);
}
function render() {
  keepListPosition(renderViews);
}
function renderViews() {
  const focused = document.activeElement;
  store.pruneExpired(false);
  renderExplore(); renderWatching(); renderResorts(); renderSettings();
  updateWatchBadge();
  setTheme(); bindDynamic();
  if (!focused.isConnected && document.activeElement === document.body) {
    (replacementFor(focused) || $("#rideSearch", $(".view-panel.active")) || $(".nav-item.active"))?.focus({ preventScroll: true });
  }
}
function bindDynamic() {
  document.querySelectorAll('[data-park]').forEach((b) => b.onclick = () => {
    const parkId = Number(b.dataset.park);
    if (!store.selectPark(parkId)) return;
    nextUpOffset = 0;
    animateEntry($(".skyline", views.explore));
    if (!rideData.ridesForPark(parkId).length) rideData.refresh({ parkId });
  });
  document.querySelectorAll('[data-resort]').forEach((b) => b.onclick = () => {
    const resortId = b.dataset.resort;
    if (!store.selectResort(resortId)) return;
    nextUpOffset = 0;
    // The Resort tab is a selector, not a redirect. Keep it visible so the
    // selection indicator updates in place; Explore is one explicit tap away.
    const newCard = [...document.querySelectorAll('[data-resort]')]
      .find((card) => card.dataset.resort === resortId);
    if (newCard) newCard.focus({ preventScroll: true });
    // The resort-change event refreshes every park, even when cached waits exist.
  });
  document.querySelectorAll('[data-next-up-another]').forEach((b) => b.onclick = cycleNextUp);
  bindRideCards(views.explore);
  document.querySelectorAll('[data-dismiss-first-run]').forEach((b) => b.onclick = dismissFirstRun);
  $$('[data-view-jump]').forEach((b) => b.onclick = () => {
    selectView(b.dataset.viewJump);
    $("#mainContent").focus({ preventScroll: true });
  });
  $$('[data-toggle-favorites]').forEach(b => b.onclick = () => store.update(s => { s.favoritesOnly = !s.favoritesOnly; }, 'filter'));
  $$('[data-toggle-open]').forEach((b) => b.onclick = () => store.update((s) => { s.openOnly = !s.openOnly; }, "filter"));
  const search = $("#rideSearch"); if (search) search.oninput = () => store.update((s) => { s.query = search.value; }, "search");
  const sort = $("#sortSelect"); if (sort) sort.onchange = () => store.update((s) => { s.sort = sort.value; }, "sort");
  $$('[data-delete-watch]').forEach((b) => b.onclick = async () => { store.removeRule(b.dataset.deleteWatch); if (await safeSync()) toast("Watch removed"); });
  $$('[data-enable-push]').forEach((b) => b.onclick = activatePush);
  $$('[data-toggle-push]').forEach((b) => b.onclick = pushOn ? deactivatePush : activatePush);
  $$('[data-install]').forEach((b) => b.onclick = installApp);
  $$('[data-test-push]').forEach((b) => b.onclick = testNotification);
  $$('[data-simulate-alert]').forEach((button) => button.onclick = () =>
    testStagingRideAlert(button.dataset.simulateAlert, button.dataset.rideId));
  $$('[data-arm-cron-probe]').forEach((button) => button.onclick = () =>
    armScheduledStagingTest(button.dataset.kind, button.dataset.rideId));
  $$('[data-arm-live-probe]').forEach((button) => button.onclick = () =>
    armRealStagingObservation(button.dataset.kind, button.dataset.rideId));
  $$('[data-check-live-probe]').forEach((button) => button.onclick = checkRealStagingObservation);
  document.querySelectorAll('[data-copy-diagnostics]').forEach((b) => b.onclick = copyDiagnostics);
  const diagnosticsDetails = $(".diagnostics-details");
  if (diagnosticsDetails) diagnosticsDetails.ontoggle = () => { diagnosticsExpanded = diagnosticsDetails.open; };
  const density = $("#dashboardDensitySelect");
  if (density) density.onchange = () => store.update((s) => { s.dashboard.density = density.value; }, "dashboard");
  for (const [id, key] of [["dashboardWorthToggle", "showWorth"], ["dashboardWatchesToggle", "showWatches"], ["dashboardHoursToggle", "showHours"], ["dashboardCrowdToggle", "showCrowd"]]) {
    const toggle = $("#" + id);
    if (toggle) toggle.onchange = () => store.update((s) => { s.dashboard[key] = toggle.checked; }, "dashboard");
  }
  const theme = $("#themeSelect"); if (theme) theme.onchange = () => store.update((s) => { s.theme = theme.value; }, "theme");
  document.querySelectorAll("button[data-accent-choice]").forEach((button) => {
    button.onclick = () => store.update((s) => { s.accent = button.dataset.accentChoice; }, "accent");
  });
  document.querySelectorAll("[data-glass-style]").forEach((button) => {
    button.onclick = () => {
      const style = button.dataset.glassStyle === "liquid" ? "liquid" : "frosted";
      setGlassStyleSetting(style);
      applySeasonalTheme();
      document.querySelectorAll("[data-glass-style]").forEach((item) => {
        const active = item.dataset.glassStyle === style;
        item.classList.toggle("active", active);
        item.setAttribute("aria-pressed", String(active));
      });
    };
  });
  const localTime = $("#localTimeToggle");
  if (localTime) localTime.onchange = () => store.update((state) => {
    state.useLocalTime = localTime.checked;
  }, "time-display");
  const seasonalEffects = $("#seasonalEffectsToggle");
  if (seasonalEffects) seasonalEffects.onchange = () => {
    setSeasonalEffectsEnabled(seasonalEffects.checked);
    applySeasonalTheme();
  };
}
async function copyText(value) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const area = document.createElement("textarea");
  area.value = value;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  try {
    if (!document.execCommand("copy")) throw new Error("Copy unavailable");
  } finally {
    area.remove();
  }
}
async function shareRide(id) {
  const ride = rideData.rideById(id) || store.ruleForRide(id);
  if (!ride) return;

  const name = rideDisplayName(ride) || "this ride";
  const url = new URL("https://app.useparkpulse.com/");
  url.searchParams.set("ride", String(id));
  const payload = {
    title: `${name} · ParkPulse`,
    text: `Check the wait for ${name} at ${parkName(ride.parkId)} on ParkPulse.`,
    url: url.href
  };

  if (navigator.share) {
    try {
      await navigator.share(payload);
      return;
    } catch (error) {
      if (error?.name === "AbortError") return;
    }
  }

  try {
    await copyText(url.href);
    toast("Ride link copied");
  } catch {
    toast("Couldn’t share this ride.");
  }
}
function focusableInSheet(dialog) {
  return $$('button:not([disabled]), select:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])', dialog)
    .filter((el) => !el.classList.contains("hidden") && el.offsetParent !== null);
}
function handleDialogKeydown(event) {
  if (event.key === "Escape" && installHelpSheet && !installHelpSheet.classList.contains("hidden")) {
    event.preventDefault();
    closeInstallHelp();
    return;
  }
  const dialog = !installHelpSheet.classList.contains("hidden") ? installHelpSheet : sheet;
  if (dialog.classList.contains("hidden")) return;
  if (event.key === "Escape") {
    event.preventDefault();
    closeSheet();
    return;
  }
  if (event.key !== "Tab") return;

  const focusable = focusableInSheet(dialog);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];

  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function openRide(id, trigger = null) {
  const ride = rideData.rideById(id);
  const existing = store.ruleForRide(id);
  if (!ride && !existing) return;
  const model = ride || existing;
  sheet.scrollTop = 0;
  sheet.dataset.rideId = String(id);
  delete sheet.dataset.detailsPending;
  sheetReturnFocus = trigger || document.activeElement;
  sheet.innerHTML = `<div class="sheet-handle"></div><div class="sheet-head"><div><span class="ride-land">${escapeHtml(model.land || parkName(model.parkId))}</span><h2 id="sheetTitle">${escapeHtml(rideDisplayName(model))}</h2></div><div class="sheet-actions"><button class="sheet-action" type="button" data-share-ride="${escapeHtml(id)}" aria-label="Share ${escapeHtml(rideDisplayName(model))}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12"/><path d="m7 8 5-5 5 5"/><path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/></svg></button><button class="sheet-close" type="button" data-close-sheet aria-label="Close">×</button></div></div>
    <div class="sheet-status"><span class="wait ${rideStatus(ride).stale ? "stale" : ride?.isOpen ? "open" : "closed"}">${escapeHtml(rideStatus(ride).wait)}</span><small>${escapeHtml(rideStatus(ride).label)}</small></div>
    ${sharedRidePwaHint(id)}
    ${ride ? `<div class="sheet-recommendation"><span>ParkPulse context</span><strong>${escapeHtml(recommendationReason(ride, store.snapshot))}</strong></div>` : ""}
    <div id="rideInsights" class="ride-insights"><span class="loading-label" role="status">Checking the trend data…</span><div class="placeholder" aria-hidden="true"><i></i><i></i><i></i></div></div>
    <section class="ride-history"><div class="history-heading"><h3>Wait history</h3><select id="historyRange" aria-label="History range"><option value="today">Today</option><option value="7d">7 days</option><option value="30d">30 days</option></select></div><div id="rideHistory" aria-live="polite" tabindex="-1"></div></section>
    <form id="watchForm">
      <label class="toggle-row"><div><strong>Notify when it reopens</strong><small>Useful when a ride goes down.</small></div><input id="reopenToggle" type="checkbox" ${existing?.reopen !== false ? "checked" : ""}><span class="switch"></span></label>
      <div class="threshold-block"><div class="threshold-head"><div><strong>Wait-time target</strong><small>Buzz me when the wait drops to this or better:</small></div><button id="thresholdToggle" aria-label="Wait-time target" aria-controls="thresholdControls" class="mini-toggle ${existing?.threshold ? "active" : ""}" type="button">${existing?.threshold ? "On" : "Off"}</button></div><div id="thresholdControls" class="threshold-controls ${existing?.threshold ? "" : "disabled"}"><button type="button" aria-label="Decrease target by five minutes" data-step="-5">−</button><output id="thresholdValue">${existing?.threshold || 30}</output><span>min</span><button type="button" aria-label="Increase target by five minutes" data-step="5">+</button></div></div>
      <label class="duration-row"><span><strong>Watch for</strong><small>Pick how long ParkPulse should keep checking.</small></span><select id="durationSelect">${existing ? `<option value="keep" selected>Keep current expiration</option>` : ""}<option value="today">Today</option><option value="3h">3 hours</option><option value="forever" >Until disabled</option></select></label>
      <button class="primary-button" type="submit">${existing ? "Save watch" : "Start watching"}</button>
      ${existing ? `<button class="danger-text" type="button" data-remove-current>Stop watching this ride</button>` : ""}
    </form>`;
  sheet.classList.remove("hidden");
  sheet.setAttribute("aria-hidden", "false");
  backdrop.classList.remove("hidden");
  backdrop.setAttribute("aria-hidden", "false");
  document.body.classList.add("sheet-open");
  $("#app").inert = true;
  $('[data-share-ride]', sheet)?.addEventListener("click", () => shareRide(id));
  $('[data-shared-install]', sheet)?.addEventListener("click", installApp);
  requestAnimationFrame(() => $('[data-close-sheet]', sheet)?.focus({ preventScroll: true }));
  loadRideInsights(id);
  loadRideHistory(id);
  $('#historyRange', sheet).onchange = event => loadRideHistory(id, event.target.value);
  let thresholdEnabled = Boolean(existing?.threshold), threshold = Number(existing?.threshold || 30);
  const refreshThreshold = () => {
    $("#thresholdValue").textContent = threshold;
    $("#thresholdControls").classList.toggle("disabled", !thresholdEnabled);
    $("#thresholdToggle").classList.toggle("active", thresholdEnabled);
    $("#thresholdToggle").setAttribute("aria-pressed", String(thresholdEnabled));
    $("#thresholdToggle").textContent = thresholdEnabled ? "On" : "Off";
    $$("[data-step]", sheet).forEach(button => { button.disabled = !thresholdEnabled; });
  };
  refreshThreshold();
  $("#thresholdToggle").onclick = () => { thresholdEnabled = !thresholdEnabled; refreshThreshold(); };
  $$('[data-step]', sheet).forEach((b) => b.onclick = () => { threshold = Math.max(5, Math.min(300, threshold + Number(b.dataset.step))); refreshThreshold(); });
  $('[data-close-sheet]').onclick = closeSheet; backdrop.onclick = closeSheet;
  $('[data-remove-current]', sheet)?.addEventListener("click", async () => {
    store.removeRule(id);
    closeSheet();
    if (await safeSync()) toast("Watch removed");
  });
  $("#watchForm").onsubmit = async (event) => {
    event.preventDefault();
    const reopen = $("#reopenToggle").checked;
    const waitTarget = thresholdEnabled ? threshold : null;
    if (!reopen && !waitTarget) return toast("Choose at least one alert.");
    const duration = $("#durationSelect").value;
    store.saveRule({ rideId: id, parkId: model.parkId, rideName: rideDisplayName(model), canonicalName: model.canonicalName || rideDisplayName(model), land: model.land || "", reopen, threshold: waitTarget, expiresAt: duration === "keep" ? existing.expiresAt : durationExpiry(duration, model.parkId), createdAt: existing?.createdAt || Date.now() });
    closeSheet();
    if (!existing && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      // The nav bell is persistent even if a sync immediately rebuilds the list.
      const cardBell = `.watch-button[data-open-ride="${CSS.escape(String(id))}"] svg`;
      const ring = [0,-13,10,-6,3,0].map(angle => ({
        transform:`rotate(${angle}deg)`, transformOrigin:"50% 20%"
      }));
      for (const bell of $$(`#nav-watching svg, ${cardBell}`)) {
        bell.animate?.(ring, { duration:300, easing:"ease-out" });
      }
    }
    if (store.storageAvailable === false) toast("Watch kept for this session only. Storage unavailable.");
    else if (!pushOn) toast("Watch saved — turn on notifications if you want it to buzz you.");
    else if (await safeSync()) toast("Watch saved");
  };
}
// Refresh just the read-only fields. Reopening the sheet would discard the
// selected chart range, scroll position and unsaved alert settings.
function refreshOpenRide() {
  if (sheet.classList.contains("hidden")) return;
  const id = sheet.dataset.rideId;
  const ride = rideData.rideById(id);
  const status = rideStatus(ride);
  const wait = $(".sheet-status .wait", sheet);
  wait.textContent = status.wait;
  wait.className = "wait " + (status.stale ? "stale" : ride?.isOpen ? "open" : "closed");
  $(".sheet-status small", sheet).textContent = status.label;
  const reason = $(".sheet-recommendation strong", sheet);
  if (reason) reason.textContent = recommendationReason(ride);
  if (document.hidden || !navigator.onLine) {
    sheet.dataset.detailsPending = "true";
    return;
  }
  delete sheet.dataset.detailsPending;
  if (!$("#rideInsights .placeholder", sheet)) void loadRideInsights(id);
  const history = $("#rideHistory", sheet);
  if (!history.hasAttribute("aria-busy")) void loadRideHistory(id, $("#historyRange", sheet).value);
}

let insightRequest = 0;
async function loadRideInsights(id) {
  const request = ++insightRequest;
  const host = $("#rideInsights");
  const data = await fetchRideInsights(id);
  if (request !== insightRequest || !host?.isConnected || sheet.dataset.rideId !== String(id) || sheet.classList.contains("hidden")) return;

  if ($(".placeholder", host)) animateEntry(host);
  if (!data) {
    host.textContent = "Trend data couldn’t load.";
    return;
  }
  if (!data.available) {
    host.innerHTML = '<span class="insight-loading">Still building enough history for this ride. Give it a little time.</span>';
    return;
  }

  const stats = [];
  if (data.todayLow != null && data.todayHigh != null) {
    stats.push(`<div><span>Today</span><strong>${escapeHtml(data.todayLow)}–${escapeHtml(data.todayHigh)} min</strong></div>`);
  }
  if (data.typicalNow != null) {
    stats.push(`<div><span>Typical now</span><strong>${escapeHtml(data.typicalNow)} min</strong></div>`);
  }
  if (data.typicalRange?.low != null && data.typicalRange?.high != null) {
    stats.push(`<div><span>Usual range</span><strong>${escapeHtml(data.typicalRange.low)}–${escapeHtml(data.typicalRange.high)} min</strong></div>`);
  }

  const sourceCopy = data.baselineSource === "themeparks-history"
    ? `30-day ThemeParks history · ${data.samples?.baselineDays || 0} days with data`
    : "ParkPulse is still building the historical baseline.";

  host.innerHTML = `
    <div class="insight-head"><span>ParkPulse trend</span>${data.comparison?.label ? `<b>${escapeHtml(data.comparison.label)}</b>` : ""}</div>
    ${stats.length ? `<div class="insight-grid">${stats.join("")}</div>` : ""}
    <small>${escapeHtml(sourceCopy)} Today’s range comes from ParkPulse’s live samples.</small>
  `;
}

let historyRequest = 0;
async function loadRideHistory(id, range = "today") {
  const request = ++historyRequest;
  const host = $("#rideHistory");
  const keepChart = host.dataset.range === range && $(".history-chart", host);
  host.setAttribute("aria-busy", "true");
  $(".history-error", host)?.remove();
  if (!keepChart) host.innerHTML = '<span class="loading-label">Loading shared history…</span><div class="placeholder" aria-hidden="true"><i></i><i></i><i></i></div>';
  const data = await fetchRideHistory(id, range);
  if (request !== historyRequest || !host.isConnected || sheet.dataset.rideId !== String(id) ||
      sheet.classList.contains("hidden")) return;
  host.removeAttribute("aria-busy");
  if (!keepChart) animateEntry(host);
  if (!Array.isArray(data?.points) || (data.range && data.range !== range) ||
      (data.rideId && String(data.rideId) !== String(id))) {
    if (!keepChart) host.replaceChildren();
    const message = keepChart ? "Couldn’t refresh. Showing the previous chart." : "History couldn’t load.";
    host.insertAdjacentHTML("beforeend", `<div class="history-error"><span>${message}</span>
      <button type="button" class="setting-action">Retry history</button></div>`);
    $(".history-error button", host).onclick = () => {
      host.focus({preventScroll:true});
      void loadRideHistory(id, range);
    };
    return;
  }
  host.dataset.range = range;
  const points = data.points
    .map(point => ({ ...point, time: Date.parse(point?.observedAt) }))
    .filter(point => Number.isFinite(point.time));
  const open = points.filter(p => p.isOpen && Number.isFinite(p.waitTime));
  if (!open.length) { host.textContent = "No posted waits collected in this range yet."; return; }

  const waits = open.map(p => Number(p.waitTime));
  const low = Math.min(...waits);
  const high = Math.max(...waits);
  const average = Math.round(waits.reduce((sum, value) => sum + value, 0) / waits.length);
  const axisMax = Math.max(15, Math.ceil(high / 15) * 15);
  const start = Date.parse(data.startAt), end = Date.parse(data.endAt);
  const plot = { left: 48, right: 410, top: 12, bottom: 130 };
  const x = p => plot.left + (p.time - start) / Math.max(1, end - start) * (plot.right - plot.left);
  const yValue = value => plot.bottom - value / axisMax * (plot.bottom - plot.top);
  const y = p => yValue(p.waitTime);

  const ordered = points.sort((a,b) => a.time - b.time);
  const gapLimitMs = Math.max(10, Number(data.bucketMinutes || 5) * 1.75) * 60_000;
  const segments = [], isolated = [];
  let segment = [];
  let previousOpen = null;
  const flushSegment = () => {
    if (segment.length >= 2) segments.push(segment);
    else if (segment.length === 1) isolated.push(segment[0]);
    segment = [];
    previousOpen = null;
  };
  for (const point of ordered) {
    const validOpen = point.isOpen && Number.isFinite(point.waitTime);
    if (!validOpen) {
      flushSegment();
      continue;
    }
    if (previousOpen && point.time - previousOpen.time > gapLimitMs) flushSegment();
    segment.push(point);
    previousOpen = point;
  }
  flushSegment();

  const lines = segments.map(group =>
    `<polyline class="history-line" points="${group.map(p => `${x(p).toFixed(2)},${y(p).toFixed(2)}`).join(" ")}"/>`
  ).join("");
  // Keep the exact polyline geometry and gaps. At high density, only
  // isolated readings need their own SVG nodes (up to 1,441 otherwise).
  const dots = (open.length > 120 ? isolated : open).map(p => `<circle cx="${x(p).toFixed(2)}" cy="${y(p).toFixed(2)}" r="2.25"/>`).join("");

  const yTicks = [0, axisMax / 3, axisMax * 2 / 3, axisMax];
  const grid = yTicks.map(value => {
    const py = yValue(value).toFixed(2);
    return `<g class="history-grid"><line x1="${plot.left}" y1="${py}" x2="${plot.right}" y2="${py}"/><text x="${plot.left - 7}" y="${(Number(py) + 3).toFixed(2)}" text-anchor="end">${Math.round(value)}m</text></g>`;
  }).join("");
  const avgY = yValue(average).toFixed(2);
  const averageLine = `<line class="history-average-line" x1="${plot.left}" y1="${avgY}" x2="${plot.right}" y2="${avgY}"/>`;

  const historyTimeZone = displayTimeZone(data.timezone, store.snapshot.useLocalTime);
  const timeFormat = value => new Date(value).toLocaleString([], { timeZone: historyTimeZone, hour: "numeric" });
  const dateFormat = value => new Date(value).toLocaleString([], { timeZone: historyTimeZone, month: "short", day: "numeric" });
  const xTickCount = 3;
  const xTicks = Array.from({ length: xTickCount }, (_, index) => {
    const ratio = xTickCount === 1 ? 0 : index / (xTickCount - 1);
    const timestamp = start + (end - start) * ratio;
    const px = plot.left + (plot.right - plot.left) * ratio;
    const label = range === "today" ? timeFormat(timestamp) : dateFormat(timestamp);
    return `<text class="history-x-label" x="${px.toFixed(2)}" y="153" text-anchor="${index === 0 ? "start" : index === xTickCount - 1 ? "end" : "middle"}">${escapeHtml(label)}</text>`;
  }).join("");

  host.innerHTML = `
    <div class="history-chart-wrap">
      <svg class="history-chart" viewBox="0 0 420 160" role="img" aria-label="Wait history from ${low} to ${high} minutes, averaging ${average} minutes. Continuous samples are connected; closures and missing stretches remain gaps.">
        ${grid}${averageLine}${lines}${dots}${xTicks}
      </svg>
    </div>
    <div class="history-stats" aria-label="Wait history summary">
      <div><span>↓ Low</span><strong>${low}m</strong></div>
      <div><span>− Average</span><strong>${average}m</strong></div>
      <div><span>↑ High</span><strong>${high}m</strong></div>
    </div>
    <small class="history-note">${escapeHtml(data.bucketMinutes)}-minute posted waits. Gaps mean the ride was closed or data wasn’t available.</small>`;
}

function closeSheet() {
  if (sheet.classList.contains("hidden")) return;
  sheet.classList.add("hidden");
  sheet.setAttribute("aria-hidden", "true");
  backdrop.classList.add("hidden");
  backdrop.setAttribute("aria-hidden", "true");
  document.body.classList.remove("sheet-open");
  $("#app").inert = false;
  const returnTo = sheetReturnFocus;
  sheetReturnFocus = null;
  if (returnTo) requestAnimationFrame(() => {
    if (sheet.classList.contains("hidden")) {
      (replacementFor(returnTo) || $(".nav-item.active"))?.focus({ preventScroll:true });
    }
  });
}
const SHEET_DISMISS_TRIGGER = 96;
let sheetGesture = null;

function setupSheetDismissGesture() {
  sheet.addEventListener("touchstart", (event) => {
    if (sheet.classList.contains("hidden") || event.target.closest?.("select") || event.touches.length !== 1 || sheet.scrollTop > 1) {
      sheetGesture = null;
      return;
    }
    const touch = event.touches[0];
    sheetGesture = { x: touch.clientX, y: touch.clientY, dy: 0, dragging: false };
  }, { passive: true });

  sheet.addEventListener("touchmove", (event) => {
    if (!sheetGesture || event.touches.length !== 1) return;
    const touch = event.touches[0];
    const dx = touch.clientX - sheetGesture.x;
    const dy = touch.clientY - sheetGesture.y;

    if (dy <= 0 || Math.abs(dx) > Math.abs(dy) * 0.8 || sheet.scrollTop > 1) {
      if (!sheetGesture.dragging) sheetGesture = null;
      return;
    }
    if (dy < 8) return;

    sheetGesture.dy = dy;
    sheetGesture.dragging = true;
    event.preventDefault();
    sheet.classList.add("sheet-dragging");
    sheet.style.setProperty("--sheet-drag-y", `${Math.min(180, dy * 0.72)}px`);
    backdrop.style.opacity = String(Math.max(0.18, 1 - dy / 320));
  }, { passive: false });

  const finish = () => {
    if (!sheetGesture) return;
    const dismiss = sheetGesture.dragging && sheetGesture.dy >= SHEET_DISMISS_TRIGGER;
    sheetGesture = null;
    sheet.classList.remove("sheet-dragging");
    if (dismiss) {
      sheet.classList.add("sheet-dismissing");
      sheet.style.setProperty("--sheet-drag-y", "100vh");
      backdrop.style.opacity = "0";
      window.setTimeout(() => {
        closeSheet();
        sheet.classList.remove("sheet-dismissing");
        sheet.style.removeProperty("--sheet-drag-y");
        backdrop.style.removeProperty("opacity");
      }, 180);
    } else {
      sheet.style.removeProperty("--sheet-drag-y");
      backdrop.style.removeProperty("opacity");
    }
  };

  sheet.addEventListener("touchend", finish, { passive: true });
  sheet.addEventListener("touchcancel", finish, { passive: true });
}

function migrateLegacyRules() {
  const current = store.snapshot.rules;
  let changed = false;
  const next = current.map((rule) => {
    if (rideData.rideById(rule.rideId)) return rule;
    const match = rideData.rideByName(rule.parkId, rule.rideName);
    if (!match) return rule;
    changed = true;
    return {
      ...rule,
      rideId: String(match.id),
      rideName: match.name,
      land: match.land
    };
  });
  if (changed) store.update((state) => { state.rules = next; }, "rule-migration");
  return changed;
}
function safeSync(options = {}) {
  rulesSynced = false;
  // Serialize full replacements so older saves cannot overwrite newer rules.
  const task = syncQueue.then(() => performSync(options));
  syncQueue = task.catch(() => false);
  return task;
}
async function performSync({ quiet = false, subscription = null } = {}) {
  if (store.storageAvailable === false || disablingPush) return false;
  try {
    const sent = JSON.stringify(store.snapshot.rules);
    const result = await syncRules(JSON.parse(sent), subscription);
    rulesSynced = result?.synced === true && sent === JSON.stringify(store.snapshot.rules);
    if (rulesSynced) {
      syncedEndpoint = result.endpoint;
      lastSyncAt = Date.now();
    }
    if (result?.synced === false && result.reason === "subscription") {
      pushOn = false;
      renderWatching();
      renderSettings();
      bindDynamic();
      if (!quiet) toast("Notifications need to be turned on again.");
      return false;
    }
    renderSettings();
    bindDynamic();
    return rulesSynced;
  } catch {
    rulesSynced = false;
    renderSettings();
    bindDynamic();
    if (!quiet) toast("Saved on this device. Notification changes are pending sync.");
    return false;
  }
}
async function refreshPushState({ sync = false } = {}) {
  if (disablingPush) return;
  if (pushCheck) return pushCheck;
  pushCheck = (async () => {
    // Check browser permission and endpoint locally every minute. Reconcile
    // with the server on change, after failure, or every 15 minutes.
    const due = !rulesSynced || Date.now() - lastSyncAt >= 15 * 60000;
    let sub;
    try { sub = await currentSubscription({ checkKey: due }); }
    catch {
      rulesSynced = false;
      renderSettings(); bindDynamic();
      return;
    }
    if (disablingPush) return;
    const changed = Boolean(sub) !== pushOn;
    pushOn = Boolean(sub);
    if (!sub) rulesSynced = false;
    if (sync && sub && (due || sub.endpoint !== syncedEndpoint)) {
      await safeSync({ quiet: true, subscription: sub });
    }
    if (changed) {
      renderWatching();
      renderSettings();
      bindDynamic();
    }
  })();
  try { await pushCheck; } finally { pushCheck = null; }
}
async function activatePush() {
  const platform = platformInfo();
  if (platform.ios && !platform.standalone) {
    return toast("On iPhone/iPad, add ParkPulse to your Home Screen, open it there, then turn notifications on.");
  }
  if ("Notification" in window && Notification.permission === "denied") {
    return toast(platform.ios
      ? "Notifications are blocked. Allow ParkPulse in iOS Settings → Notifications, then try again."
      : "Notifications are blocked in your browser or device settings.");
  }
  try {
    const subscription = await enablePush();
    pushOn = true;
    const synced = await safeSync({ subscription });
    render();
    if (synced) toast("Notifications are on — watches synced");
  } catch (error) {
    toast(error.message || "Couldn't enable notifications.");
  }
}
async function deactivatePush() {
  if (disablingPush) return;
  disablingPush = true;
  try {
    await pushCheck;
    await syncQueue;
    await disablePush();
    pushOn = false;
    rulesSynced = false;
    render();
    toast("Notifications disabled");
  }
  catch { toast("Couldn’t disable notifications. Try again."); }
  finally { disablingPush = false; }
}
async function testNotification() {
  try { await sendTestPush(); toast("Test sent — you should get it in a second."); }
  catch (error) { toast(error.message || "Couldn't send test notification."); }
}
async function testStagingRideAlert(kind, rideId) {
  if (backendState?.stagingPushTestOnly !== true) return;
  try {
    const result = await simulateStagingRideAlert(kind, rideId);
    if (result.delivered) toast("Simulated " + (kind === "wait" ? "wait target" : "reopening") + " alert sent!");
  } catch (error) {
    toast(error.message || "Couldn't send simulated ride alert.");
  }
}
async function armScheduledStagingTest(kind, rideId) {
  if (backendState?.stagingCronProbeAvailable !== true) return;
  try {
    const result = await armStagingCronProbe(kind, rideId);
    if (result.armed) toast("Scheduled test armed! It will run on the next 5-minute check.");
  } catch (error) {
    toast(error.message || "Couldn't arm the scheduled staging test.");
  }
}
async function armRealStagingObservation(kind, rideId) {
  if (backendState?.stagingLiveProbeAvailable !== true) return;
  try {
    const result = await armStagingLiveProbe(kind, rideId);
    if (result.armed) toast("Watching real changes · one alert maximum · up to 12 hours.");
  } catch (error) {
    toast(error.message || "Couldn't arm real-data verification.");
  }
}
async function checkRealStagingObservation() {
  if (backendState?.stagingLiveProbeAvailable !== true) return;
  try {
    const result = await stagingLiveProbeStatus();
    const labels = {
      idle: "No live observation armed on this device.",
      armed: "Armed · waiting for first source sample.",
      monitoring: "Observing real waits · no qualifying change yet.",
      retry: "A real change was queued · delivery is retrying.",
      delivered: "Real observed change delivered to this device!",
      "not-delivered": "A real change occurred, but the alert wasn't delivered.",
      expired: "No qualifying real change within the 12-hour window.",
      "cancelled-watch-changed": "Observation stopped because the watch changed."
    };
    toast((labels[result.status] || "Live observation: " + result.status) +
      (result.observations ? ` (${result.observations} samples)` : ""));
  } catch (error) {
    toast(error.message || "Couldn't check real-data verification.");
  }
}
async function copyDiagnostics() {
  const lines = [
    `ParkPulse v${APP_VERSION}`,
    `Worker: ${backendState?.ok === true ? "online" : backendState?.ok === false ? "unavailable" : "unknown"}`,
    `Push: ${pushOn ? "subscribed" : "not connected"}`,
    `Watch sync: ${rulesSynced ? "synced" : "pending / unavailable"}`,
    `Notification permission: ${"Notification" in window ? Notification.permission : "unsupported"}`,
    `Platform: ${platformInfo().android ? "Android" : platformInfo().ios ? "iOS" : "browser"}${platformInfo().standalone ? " standalone" : ""}`,
    `Last app refresh: ${rideData.updatedAt || "none"}`,
    `Active watches: ${store.snapshot.rules.length}`,
    `Ride sources: ${rideData.sourceSummary || "none"}`,
    `ThemeParks API key: ${backendState?.themeParksApiKeyConfigured ? "configured" : "anonymous"}`,
    `VAPID push server: ${backendState?.vapidConfigured ? "configured" : "missing"}`,
    `Ride alert engine: ${backendState?.notificationEngine?.status || "unknown"}`,
    `Ride alert last check: ${backendState?.notificationEngine?.lastCheck || "none"}`,
    `History collection: ${analyticsState?.historyCollecting ? "collecting" : analyticsState?.historyStatus || "unknown"}`,
    `Latest history checkpoint rides: ${analyticsState?.ok ? analyticsState.historyRides : "unknown"}`,
    `History diagnostics mode: ${analyticsState?.diagnosticsMode || "unknown"}`,
    `Latest history sample: ${analyticsState?.latestHistorySample || "none"}`,
    `Trend baselines: ${analyticsState?.ok ? `${analyticsState.baselineRides}/${analyticsState.totalRides}` : "unknown"}`,
    `Accent: ${store.snapshot.accent || "blue"}`
  ];
  try { await navigator.clipboard.writeText(lines.join("\n")); toast("Diagnostics copied"); }
  catch { toast(lines.join(" · ")); }
}
function closeInstallHelp() {
  if (!installHelpSheet || installHelpSheet.classList.contains("hidden")) return;
  installHelpSheet.classList.add("hidden");
  installHelpSheet.setAttribute("aria-hidden", "true");
  installHelpBackdrop?.classList.add("hidden");
  installHelpBackdrop?.setAttribute("aria-hidden", "true");
  document.body.classList.remove("install-help-open");
  sheet.inert = false;
  $("#app").inert = !sheet.classList.contains("hidden");
  const returnTo = installHelpReturnFocus;
  installHelpReturnFocus = null;
  if (returnTo) requestAnimationFrame(() => (replacementFor(returnTo) || $(".nav-item.active"))?.focus({ preventScroll: true }));
}
function openInstallHelp() {
  if (!installHelpSheet || !installHelpBackdrop) {
    return toast("On iPhone/iPad: Share → Add to Home Screen, then open ParkPulse from there.");
  }

  installHelpReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  installHelpSheet.innerHTML = `
    <div class="install-help-handle" aria-hidden="true"></div>
    <div class="install-help-head">
      <div>
        <span class="eyebrow">Add to Home Screen</span>
        <h2 id="installHelpTitle">Add ParkPulse</h2>
      </div>
      <button type="button" class="install-help-close" data-close-install-help aria-label="Close">×</button>
    </div>
    <p class="install-help-lede">iPhone and iPad need one quick manual step. After this, ParkPulse opens like an app and can use push notifications.</p>
    <div class="install-help-steps">
      <div class="install-help-step">
        <span class="install-help-number">1</span>
        <span class="install-help-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M12 3v12"/><path d="m7 8 5-5 5 5"/><path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/></svg>
        </span>
        <div><strong>Tap Share in Safari</strong><small>Use the Share button in Safari’s toolbar.</small></div>
      </div>
      <div class="install-help-step">
        <span class="install-help-number">2</span>
        <span class="install-help-icon install-help-plus" aria-hidden="true">＋</span>
        <div><strong>Choose Add to Home Screen</strong><small>Then open ParkPulse from the new Home Screen icon.</small></div>
      </div>
    </div>
    <button type="button" class="primary-button install-help-done" data-close-install-help>Got it</button>
  `;

  installHelpSheet.classList.remove("hidden");
  installHelpSheet.setAttribute("aria-hidden", "false");
  installHelpBackdrop.classList.remove("hidden");
  installHelpBackdrop.setAttribute("aria-hidden", "false");
  document.body.classList.add("install-help-open");
  $("#app").inert = sheet.inert = true;

  $$("[data-close-install-help]", installHelpSheet).forEach((button) => button.onclick = closeInstallHelp);
  installHelpBackdrop.onclick = closeInstallHelp;
  requestAnimationFrame(() => $("[data-close-install-help]", installHelpSheet)?.focus({ preventScroll: true }));
}

async function installApp() {
  const platform = platformInfo();
  if (platform.standalone) return toast("ParkPulse is already installed.");

  if (installPrompt) {
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null;
    renderSettings();
    bindDynamic();
    return;
  }

  if (platform.ios) return openInstallHelp();
  if (platform.android) return toast("On Android: browser menu → Install app / Add to Home screen.");
  toast("Use your browser menu → Install ParkPulse.");
}

async function init() {
  setTheme();
  window.matchMedia?.("(prefers-color-scheme: dark)")?.addEventListener("change", () => setTheme(true));
  // End the touch interaction after committing a selection. Keyboard users
  // retain focus so arrow navigation and Tab continue to work normally.
  let touchPicker = null;
  document.addEventListener("pointerdown", event => {
    touchPicker = event.pointerType === "touch" ? event.target.closest("select") : null;
  }, true);
  document.addEventListener("keydown", () => { touchPicker = null; }, true);
  document.addEventListener("change", event => {
    if (touchPicker && event.target === touchPicker) {
      touchPicker = null;
      event.target.blur();
    }
  }, true);
  setupPullToRefresh();
  setupSheetDismissGesture();
  if ("serviceWorker" in navigator) {
    // First install also emits controllerchange. Reload only to adopt an
    // update, otherwise startup repeats all park requests and watch writes.
    const upgrading = Boolean(navigator.serviceWorker.controller);
    let reloading = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (reloading || (!upgrading && !pendingServiceWorker)) return;
      reloading = true;
      location.reload();
    });
    navigator.serviceWorker.register("./service-worker.js")
      .then(watchForServiceWorkerUpdate).catch(() => {});
  }
  Promise.allSettled([backendHealth(), fetchAnalyticsStatus()]).then(([health, analytics]) => {
    backendState = health.status === "fulfilled" ? health.value : { ok: false };
    analyticsState = analytics.status === "fulfilled" ? analytics.value : null;
    renderSettings(); bindDynamic();
  });
  refreshPushState({ sync: true });
  $$('[data-view-target]').forEach((button) => button.onclick = () => selectView(button.dataset.viewTarget));
  $("#refreshButton").onclick = refreshRelevantParks;
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    installPrompt = e;
    renderSettings();
    bindDynamic();
  });
  window.addEventListener("appinstalled", () => {
    installPrompt = null;
    renderSettings();
    bindDynamic();
    toast("ParkPulse installed");
  });
  window.addEventListener("online", async () => {
    keepListPosition(renderStatusBanner);
    await refreshRelevantParks();
    await refreshPushState({ sync: true });
    await Promise.all([refreshBackendState(), refreshAnalyticsState()]);
    renderStatusBanner();
  });
  window.addEventListener("offline", () => keepListPosition(renderStatusBanner));
  window.addEventListener("storage", event => store.receiveWatches(event));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      store.pruneExpired();
      refreshPushState({ sync: true });
      const last = Date.parse(rideData.checkedAt(store.snapshot.selectedParkId));
      if (!rideData.refreshing && navigator.onLine && (!last || Date.now() - last >= 300000)) {
        void refreshRelevantParks();
      } else if (navigator.onLine && !rideData.refreshing && !sheet.classList.contains("hidden") &&
                 (sheet.dataset.detailsPending || $(".history-error", sheet))) {
        refreshOpenRide();
      }
      refreshBackendState();
      refreshAnalyticsState();
      checkForAppUpdate();
    }
  });
  window.addEventListener("focus", checkForAppUpdate);
  window.addEventListener("keydown", handleDialogKeydown);
  rideData.addEventListener("update", () => {
    $("#refreshButton").setAttribute("aria-busy", "false");
    const wasLoading = $(".ride-list .placeholder", views.explore);
    keepListPosition(() => {
      renderRideDataUpdate();
      renderStatusBanner();
    });
    refreshOpenRide();
    if (wasLoading && $(".ride-card", views.explore)) animateEntry($(".ride-list", views.explore));
  });
  rideData.addEventListener("status", () => {
    $("#refreshButton").setAttribute("aria-busy", "true");
    keepListPosition(() => {
      renderRefreshCopy();
      if (!rideData.ridesForPark(store.snapshot.selectedParkId).length) renderRideResults();
      renderStatusBanner();
    });
  });
  store.addEventListener("change", (e) => {
    if (store.storageAvailable === false) renderStatusBanner();
    if (["rules", "expired", "rule-migration", "remote-watches"].includes(e.detail.reason)) {
      rulesSynced = false;
      // Watches from another resort remain in Watching, even when browsing WDW.
      if (e.detail.reason === "rules") void refreshRelevantParks();
    }
    if (e.detail.reason === "park") nextUpOffset = 0;
    // Refresh the complete destination on every resort switch, not only
    // the first park on its first visit. RideData queues requests if a
    // different resort is already being fetched.
    if (e.detail.reason === "resort") void refreshRelevantParks();
    if (e.detail.reason === "favorite") keepListPosition(updateFavorites);
    // Replacing and refocusing a native select can reopen the picker on iOS.
    else if (["search","sort","filter"].includes(e.detail.reason)) {
      if (e.detail.reason === "filter") {
        const state = store.snapshot;
        for (const [selector, active] of [["[data-toggle-open]", state.openOnly], ["[data-toggle-favorites]", state.favoritesOnly]]) {
          const control = $(selector, views.explore);
          control.classList.toggle("active", active);
          control.setAttribute("aria-pressed", String(active));
        }
      }
      renderRideResults();
    }
    else if (e.detail.reason === "theme") setTheme();
    else if (e.detail.reason === "dashboard") {
      renderExplore();
      bindDynamic();
    }
    else if (e.detail.reason !== "view") render();
  });
  // A shared ride link takes priority over the last displayed park so users
  // land on the right resort even after a fresh launch. Disabled parks stay gated.
  const deepLinkRide = new URL(location.href).searchParams.get("ride");
  const sharedParkId = parkIdForRideKey(deepLinkRide);
  if (sharedParkId != null) store.selectPark(sharedParkId);
  const active = sharedParkId != null ? "explore" :
    store.snapshot.activeView in views ? store.snapshot.activeView : "explore";
  selectView(active);
  // Restore the saved tab before enabling the moving selection.
  $(".bottom-nav").classList.add("ready");
  renderStatusBanner();
  await refreshRelevantParks();
  if (migrateLegacyRules() && pushOn) void safeSync({ quiet: true });
  if (deepLinkRide && rideData.rideById(deepLinkRide)) openRide(deepLinkRide);
  setInterval(() => {
    if (!document.hidden && navigator.onLine) void refreshRelevantParks();
  }, Number(window.PARKPULSE_CONFIG?.REFRESH_INTERVAL_MS || 300000));
  setInterval(() => {
    if (!document.hidden && navigator.onLine) refreshBackendState();
  }, 5 * 60 * 1000);
  setInterval(() => {
    if (!document.hidden && navigator.onLine) refreshAnalyticsState();
  }, 15 * 60 * 1000);
  setInterval(() => {
    if (document.hidden) return;
    store.pruneExpired();
    if (navigator.onLine) {
      refreshPushState({ sync: true });
      if (!analyticsState?.ok) refreshAnalyticsState();
    }
    keepListPosition(() => {
      renderParkHours();
      renderRefreshCopy();
      renderRideResults();
      if (store.snapshot.rules.length) {
        renderWatching();
        bindDynamic();
      }
    });
  }, 60 * 1000);
}
init();
// Decorative support must never prevent the app from starting.
try { createGlassLens(); } catch { /* use the CSS glass fallback */ }
