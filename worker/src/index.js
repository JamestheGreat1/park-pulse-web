import { generateRequestDetails } from "web-push-neo";
import { PARKS as ENABLED_PARKS, parkTimezone } from "../../assets/js/catalog.js";
import { disneylandRidesForPark } from "./disneyland-rides.js";
import { liveRideDisplayName } from "./live-ride-names.js";
import { ensureAlertQueueSchema, enqueueRideAlerts, processPendingRideAlerts, pruneExpiredRideAlerts } from "./alert-queue.js";

const VERSION = "2.0.6";
const NOTIFICATION_COOLDOWN_MS = 30 * 60 * 1000;
const LIVE_FRESHNESS_MS = 15 * 60 * 1000;
const BASELINE_REFRESH_MS = 24 * 60 * 60 * 1000;
const BASELINE_RETRY_MS = 30 * 60 * 1000;
const BASELINE_BATCH_SIZE = 8;
const BASELINE_MIN_DAYS = 5;
const BASELINE_MIN_MINUTES = 60;
const HISTORY_HEALTH_WINDOW_MS = 20 * 60 * 1000;
const CROWD_MIN_SMALL_PARK = 4;
const CROWD_MIN_LARGE_PARK = 6;

function stagingPushTestReady(env) {
  return env.STAGING_MODE === "true" &&
    env.STAGING_ALLOW_PUSH === "true" &&
    env.STAGING_PUSH_TEST_ONLY === "true" &&
    Boolean(env.VAPID_SUBJECT && env.VAPID_SERVER_PUBLIC_KEY && env.VAPID_SERVER_PRIVATE_KEY);
}

function stagingLiveProbeReady(env) {
  return stagingPushTestReady(env) &&
    env.STAGING_LIVE_PROBE === "true" &&
    env.STAGING_ENABLE_CRON === "true" &&
    env.STAGING_HISTORY_ONLY === "true";
}

const PARKS = new Map([
  [5, {
    rides: [
      ride("epcot:figment", "Journey Into Imagination With Figment", "World Celebration"),
      ride("epcot:spaceship-earth", "Spaceship Earth", "World Celebration"),
      ride("epcot:cosmic-rewind", "Guardians of the Galaxy: Cosmic Rewind", "World Discovery"),
      ride("epcot:mission-space", "Mission: SPACE", "World Discovery"),
      ride("epcot:test-track", "Test Track", "World Discovery", ["Test Track Presented by Chevrolet"]),
      ride("epcot:living-with-the-land", "Living with the Land", "World Nature", ["Living with the Land - Glimmering Greenhouses", "Living with the Land: Glimmering Greenhouses"]),
      ride("epcot:soarin", "Soarin' Across America", "World Nature", ["Soarin' Around the World"]),
      ride("epcot:nemo", "The Seas with Nemo & Friends", "World Nature"),
      ride("epcot:frozen", "Frozen Ever After", "World Showcase"),
      ride("epcot:gran-fiesta", "Gran Fiesta Tour Starring The Three Caballeros", "World Showcase"),
      ride("epcot:remy", "Remy's Ratatouille Adventure", "World Showcase", [], true)
    ]
  }],
  [6, {
    rides: [
      ride("mk:jungle-cruise", "Jungle Cruise", "Adventureland", ["Jingle Cruise"]),
      ride("mk:pirates", "Pirates of the Caribbean", "Adventureland"),
      ride("mk:magic-carpets", "The Magic Carpets of Aladdin", "Adventureland"),
      ride("mk:small-world", "it's a small world", "Fantasyland"),
      ride("mk:dumbo", "Dumbo the Flying Elephant", "Fantasyland"),
      ride("mk:mad-tea-party", "Mad Tea Party", "Fantasyland"),
      ride("mk:peter-pan", "Peter Pan's Flight", "Fantasyland"),
      ride("mk:carrousel", "Prince Charming Regal Carrousel", "Fantasyland"),
      ride("mk:seven-dwarfs", "Seven Dwarfs Mine Train", "Fantasyland"),
      ride("mk:barnstormer", "The Barnstormer", "Fantasyland"),
      ride("mk:winnie-the-pooh", "The Many Adventures of Winnie the Pooh", "Fantasyland"),
      ride("mk:little-mermaid", "Under the Sea - Journey of The Little Mermaid", "Fantasyland"),
      ride("mk:big-thunder", "Big Thunder Mountain Railroad", "Frontierland"),
      ride("mk:tianas", "Tiana's Bayou Adventure", "Frontierland"),
      ride("mk:haunted-mansion", "Haunted Mansion", "Liberty Square"),
      ride("mk:astro-orbiter", "Astro Orbiter", "Tomorrowland"),
      ride("mk:buzz", "Buzz Lightyear's Space Ranger Spin", "Tomorrowland"),
      ride("mk:space-mountain", "Space Mountain", "Tomorrowland"),
      ride("mk:speedway", "Tomorrowland Speedway", "Tomorrowland"),
      ride("mk:peoplemover", "Tomorrowland Transit Authority PeopleMover", "Tomorrowland"),
      ride("mk:tron", "TRON Lightcycle / Run", "Tomorrowland", ["TRON Lightcycle / Run Presented by Enterprise"])
    ]
  }],
  [7, {
    rides: [
      ride("dhs:star-tours", "Star Tours - The Adventures Continue", "Echo Lake", ["Star Tours – The Adventures Continue"]),
      ride("dhs:runaway-railway", "Mickey & Minnie's Runaway Railway", "Hollywood Boulevard"),
      ride("dhs:toy-story-mania", "Toy Story Mania!", "Toy Story Land"),
      ride("dhs:millennium-falcon", "Millennium Falcon: Smugglers Run", "Star Wars: Galaxy's Edge"),
      ride("dhs:rise", "Star Wars: Rise of the Resistance", "Star Wars: Galaxy's Edge"),
      ride("dhs:tower-of-terror", "The Twilight Zone Tower of Terror", "Sunset Boulevard", ["The Twilight Zone™ Tower of Terror"]),
      ride("dhs:alien-saucers", "Alien Swirling Saucers", "Toy Story Land"),
      ride("dhs:slinky-dog", "Slinky Dog Dash", "Toy Story Land"),
      ride("dhs:rock-n-roller", "Rock 'n' Roller Coaster", "Sunset Boulevard", [
        "Rock 'n' Roller Coaster Starring Aerosmith",
        "Rock 'n' Roller Coaster Starring The Muppets"
      ])
    ]
  }],
  [8, {
    rides: [
      ride("ak:kilimanjaro-safaris", "Kilimanjaro Safaris", "Africa"),
      ride("ak:wildlife-express", "Wildlife Express Train", "Africa"),
      ride("ak:expedition-everest", "Expedition Everest", "Asia", ["Expedition Everest - Legend of the Forbidden Mountain"]),
      ride("ak:kali-river-rapids", "Kali River Rapids", "Asia"),
      ride("ak:flight-of-passage", "Avatar Flight of Passage", "Pandora - The World of Avatar"),
      ride("ak:navi-river-journey", "Na'vi River Journey", "Pandora - The World of Avatar")
    ]
  }]
].map(([id, config]) => {
  const park = ENABLED_PARKS.find((item) => item.id === id);
  if (!park) throw new Error(`Missing enabled park metadata: ${id}`);
  return [id, { ...config, name: park.name, themeParksId: park.themeParksId, timezone: parkTimezone(id), resortId: park.resortId }];
}));

// Include the curated California catalog for each enabled Disneyland Resort park.
for (const park of ENABLED_PARKS.filter((item) => item.resortId === "dlr")) {
  const rides = disneylandRidesForPark(park.id);
  if (!rides.length) throw new Error(`No curated rides for enabled park: ${park.id}`);
  PARKS.set(park.id, { ...park, rides });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      // Stage-only safety rail: no browser can register a live push
      // subscription until staging-specific VAPID keys and a test origin exist.
      if (env.STAGING_MODE === "true" && !stagingPushTestReady(env) &&
          url.pathname.startsWith("/subscriptions")) {
        return json({ error: "Push is disabled in staging", code: "STAGING_PUSH_DISABLED" }, 403, cors);
      }
      let subscriptionBody;
      if (url.pathname.startsWith("/subscriptions") && ["POST", "DELETE"].includes(request.method)) {
        const origin = request.headers.get("Origin");
        if (origin !== null && origin !== env.APP_ORIGIN) {
          return json({ error: "Origin not allowed" }, 403, cors);
        }
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("Content-Type") || "")) {
          return json({ error: "Expected JSON" }, 415, cors);
        }
        try {
          subscriptionBody = await readSubscriptionBody(request);
        } catch (error) {
          return json({ error: "Invalid subscription request" }, error instanceof RangeError ? 413 : 400, cors);
        }
      }
      if (request.method === "GET" && url.pathname === "/health") {
        const notificationEngine = await getNotificationHealth(env);
        return json({
          ok: true,
          service: "parkpulse-api",
          version: VERSION,
          staging: env.STAGING_MODE === "true",
          pushRegistrationEnabled: env.STAGING_MODE !== "true" || stagingPushTestReady(env),
          stagingPushTestOnly: stagingPushTestReady(env),
          stagingCronProbeAvailable: stagingPushTestReady(env) &&
            env.STAGING_ENABLE_CRON === "true" && env.STAGING_HISTORY_ONLY === "true",
          stagingLiveProbeAvailable: stagingLiveProbeReady(env),
          stagingHistoryOnly: env.STAGING_MODE === "true" && env.STAGING_ENABLE_CRON === "true" && env.STAGING_HISTORY_ONLY === "true",
          stagingFrontendPreview: env.STAGING_MODE === "true" && Boolean(env.ASSETS),
          primaryDataSource: "ThemeParks.wiki",
          fallbackDataSource: "Queue-Times",
          themeParksApiKeyConfigured: Boolean(env.THEMEPARKS_API_KEY),
          historyDays: 30,
          historyBackfillEnabled: Boolean(env.THEMEPARKS_API_KEY),
          historyBackfillBatchSize: BASELINE_BATCH_SIZE,
          liveFreshnessMinutes: LIVE_FRESHNESS_MS / 60000,
          vapidConfigured: Boolean(env.VAPID_SUBJECT && env.VAPID_SERVER_PUBLIC_KEY && env.VAPID_SERVER_PRIVATE_KEY),
          notificationEngine,
          now: new Date().toISOString()
        }, 200, cors);
      }

      if (request.method === "GET" && url.pathname === "/vapid-key") {
        if (env.STAGING_MODE === "true" && !stagingPushTestReady(env)) {
          return json({ error: "Staging push is not configured", code: "STAGING_PUSH_DISABLED" },
            503, cors);
        }
        return json({ publicKey: env.VAPID_SERVER_PUBLIC_KEY }, 200, cors);
      }

      const parkMatch = url.pathname.match(/^\/api\/park\/(\d+)$/);
      if (request.method === "GET" && parkMatch) {
        const parkId = Number(parkMatch[1]);
        const park = PARKS.get(parkId);
        if (!park) return json({ error: "Unsupported park" }, 404, cors);

        const [snapshot, parkHours] = await Promise.all([
          fetchFreshParkRides(parkId, park, env),
          fetchParkHours(park, env).catch((error) => {
            console.warn("ThemeParks.wiki schedule fetch failed", park.name, error);
            return null;
          })
        ]);
        const specialEvent = ticketedEventState(parkHours);
        const displayRides = await addDisplayFallbacks(env, parkId, park, snapshot);
        // Attraction-level live data stays authoritative during ticketed-event
        // handoffs. Normal-day baselines are intentionally withheld.
        let rides = specialEvent
          ? displayRides
          : await attachCurrentBaselines(env, displayRides);
        rides = await attachDowntimeContext(env, rides);
        rides = await attachWaitTrends(env, parkId, rides);
        let crowdLevel = calculateCrowdLevel(rides, park.rides.length, parkHours);
        crowdLevel = await attachCrowdTrend(env, parkId, crowdLevel, parkHours);

        return json({
          parkPulseFormat: 2,
          parkId,
          parkName: park.name,
          primaryDataSource: "ThemeParks.wiki",
          fallbackDataSource: "Queue-Times",
          primaryAvailable: snapshot.primaryAvailable,
          fallbackUsed: snapshot.fallbackUsed,
          parkHours,
          specialEvent,
          crowdLevel,
          generatedAt: new Date().toISOString(),
          rides
        }, 200, { ...cors, "Cache-Control": "public, max-age=120" });
      }

      const historyMatch = url.pathname.match(/^\/api\/ride\/([^/]+)\/history$/);
      if (request.method === "GET" && historyMatch) {
        const rideKey = decodeURIComponent(historyMatch[1]);
        if (!catalogRideByKey(rideKey)) return json({ error: "Unknown ride" }, 404, cors);
        const range = url.searchParams.get("range") || "today";
        if (!["today", "7d", "30d"].includes(range)) return json({ error: "Use today, 7d, or 30d" }, 400, cors);
        return json(await getRideHistory(env, rideKey, range), 200, { ...cors, "Cache-Control": "public, max-age=120" });
      }

      const insightMatch = url.pathname.match(/^\/api\/ride\/([^/]+)\/insights$/);
      if (request.method === "GET" && insightMatch) {
        const rideKey = decodeURIComponent(insightMatch[1]);
        if (!catalogRideByKey(rideKey)) return json({ error: "Unknown ride" }, 404, cors);
        const insights = await getRideInsights(env, rideKey);
        return json(insights, 200, { ...cors, "Cache-Control": "public, max-age=120" });
      }

      if (request.method === "GET" && url.pathname === "/api/analytics/status") {
        return json(await getAnalyticsStatus(env), 200, { ...cors, "Cache-Control": "no-store" });
      }

      if (request.method === "POST" && url.pathname === "/api/admin/baselines" &&
          env.STAGING_MODE !== "true") {
        return json({ error: "Not found" }, 404, cors);
      }

      if (request.method === "POST" && (
          url.pathname === "/api/admin/refresh" ||
          url.pathname === "/api/admin/baselines")) {
        if (!env.REFRESH_ADMIN_TOKEN) {
          return json({
            error: "Manual refresh is not configured",
            code: "REFRESH_NOT_CONFIGURED"
          }, 503, { ...cors, "Cache-Control": "no-store" });
        }

        const authorization = request.headers.get("Authorization") || "";
        if (authorization !== `Bearer ${env.REFRESH_ADMIN_TOKEN}`) {
          return json({
            error: "Unauthorized",
            code: "UNAUTHORIZED"
          }, 401, { ...cors, "Cache-Control": "no-store" });
        }

        const result = url.pathname === "/api/admin/baselines"
          ? await runStagingBaselineBatch(env)
          : await runManualRefresh(env);
        return json(result, 200, { ...cors, "Cache-Control": "no-store" });
      }

      if (request.method === "POST" && url.pathname === "/subscriptions") {
        const body = subscriptionBody;
        const subscription = validateSubscription(body?.subscription);
        if (!subscription || !await validDeviceKey(subscription.p256dh)) {
          return json({ error: "Invalid push subscription" }, 400, cors);
        }
        const rawRules = body.rules ?? body.watchIds;
        if (!Array.isArray(rawRules) || rawRules.length > 128 ||
            rawRules.some(item => !["string", "number"].includes(typeof (item?.rideId ?? item)) ||
              !String(item?.rideId ?? item).trim() || String(item?.rideId ?? item).length > 120)) {
          return json({ error: "Invalid watch list" }, 400, cors);
        }
        const rules = normalizeRules(rawRules);
        // An endpoint alone is not proof of ownership. A new subscription
        // receives a new endpoint, existing devices retain their key pair.
        const saved = await env.DB.prepare(
          `INSERT INTO subscriptions(endpoint,p256dh,auth,watch_ids,updated_at)
           VALUES(?,?,?,?,?)
           ON CONFLICT(endpoint) DO UPDATE SET
             watch_ids=excluded.watch_ids,
             updated_at=excluded.updated_at
           WHERE subscriptions.auth=excluded.auth AND subscriptions.p256dh=excluded.p256dh`
        ).bind(subscription.endpoint, subscription.p256dh, subscription.auth,
          JSON.stringify(rules), Date.now()).run();
        if (!saved.meta?.changes) return json({ error: "Subscription mismatch" }, 403, cors);
        return json({ ok: true, watched: rules.length }, 200, cors);
      }

      // Explicit opt-in for ONE queued, scheduled staging alert test.
      // A registered subscription + matching watch are both required.
      if (request.method === "POST" && url.pathname === "/subscriptions/cron-probe") {
        if (env.STAGING_MODE !== "true") return json({ error: "Not found" }, 404, cors);
        if (!stagingPushTestReady(env) || env.STAGING_ENABLE_CRON !== "true" ||
            env.STAGING_HISTORY_ONLY !== "true") {
          return json({ error: "Staging scheduled tests are disabled", code: "STAGING_PROBE_DISABLED" },
            403, cors);
        }
        const body = subscriptionBody;
        const subscription = validateSubscription(body?.subscription);
        const kind = body?.kind;
        const rideId = String(body?.rideId || "");
        if (!subscription || !["wait", "reopen"].includes(kind) ||
            !/^[a-z0-9-]+:[a-z0-9-]+$/i.test(rideId) ||
            body?.confirm !== true) {
          return json({ error: "Choose a watched attraction and confirm this test",
            code: "INVALID_PROBE" }, 400, cors);
        }
        const stored = await env.DB.prepare(
          "SELECT endpoint,p256dh,auth,watch_ids FROM subscriptions WHERE endpoint=?"
        ).bind(subscription.endpoint).first();
        if (!stored || stored.p256dh !== subscription.p256dh || stored.auth !== subscription.auth) {
          return json({ error: "Your staging subscription is not registered",
            code: "NOT_REGISTERED" }, 403, cors);
        }
        let watchList = [];
        try { watchList = JSON.parse(stored.watch_ids || "[]"); } catch {}
        const rule = normalizeRules(watchList).find((item) => item.rideId === rideId);
        const catalog = catalogRideByKey(rideId);
        if (!rule || !catalog || (kind === "wait" && rule.threshold == null) ||
            (kind === "reopen" && !rule.reopen)) {
          return json({ error: "First save a matching watch with this alert enabled",
            code: "TEST_WATCH_REQUIRED" }, 400, cors);
        }
        const key = "staging-cron-probe";
        const now = Date.now();
        const previous = await env.DB.prepare(
          "SELECT updated_at,payload FROM worker_state WHERE state_key=?"
        ).bind(key).first();
        let prior = {};
        try { prior = JSON.parse(previous?.payload || "{}"); } catch {}
        // One global active test protects every staging subscriber, and a
        // short cooldown prevents repeated requests from the public preview.
        if (["armed","running","retry"].includes(prior.status) &&
            Number(prior.expiresAt) > now) {
          return json({ error: "A scheduled test is already active",
            code: "PROBE_ACTIVE" }, 409, cors);
        }
        if (Number(previous?.updated_at || 0) > now - 120000) {
          return json({ error: "Try another scheduled test in two minutes",
            code: "TEST_COOLDOWN" }, 429, cors);
        }
        const armed = {
          status: "armed", endpoint: subscription.endpoint, rideId, kind,
          armedAt: now, expiresAt: now + 20 * 60000
        };
        const payload = JSON.stringify(armed);
        // Conditional insert/update ensures simultaneous arm requests cannot
        // overwrite each other or bypass the global active-test guard.
        const claimed = await env.DB.prepare(
          `INSERT INTO worker_state(state_key,updated_at,payload)
           VALUES(?,?,?)
           ON CONFLICT(state_key) DO UPDATE SET
             updated_at=excluded.updated_at,payload=excluded.payload
           WHERE worker_state.payload=?`
        ).bind(key, now, payload, previous?.payload || "").run();
        if (Number(claimed?.meta?.changes || 0) !== 1) {
          return json({ error: "Another scheduled test is already active",
            code: "PROBE_ACTIVE" }, 409, cors);
        }
        return json({ ok: true, armed: true, kind, rideId,
          message: "One staging test is armed for the next five-minute collection",
          expiresAt: new Date(armed.expiresAt).toISOString()
        }, 200, { ...cors, "Cache-Control": "no-store" });
      }

      // An explicitly enabled staging-only observer waits for a REAL feed
      // transition for exactly one registered staging device and one ride.
      if (request.method === "POST" && url.pathname === "/subscriptions/live-probe") {
        if (!stagingLiveProbeReady(env)) {
          return json({ error: "Live observation is disabled", code: "LIVE_PROBE_DISABLED" }, 403, cors);
        }
        const body = subscriptionBody;
        const subscription = validateSubscription(body?.subscription);
        const rideId = String(body?.rideId || "");
        const kind = body?.kind;
        if (!subscription || !["wait", "reopen"].includes(kind) ||
            !/^[a-z0-9-]+:[a-z0-9-]+$/i.test(rideId) || body?.confirm !== true) {
          return json({ error: "Confirm a watched ride and one live alert type",
            code: "INVALID_LIVE_PROBE" }, 400, cors);
        }
        await ensureNotificationSchema(env);
        const row = await env.DB.prepare(
          "SELECT endpoint,p256dh,auth,watch_ids FROM subscriptions WHERE endpoint=?"
        ).bind(subscription.endpoint).first();
        if (!row || row.p256dh !== subscription.p256dh || row.auth !== subscription.auth) {
          return json({ error: "Your staging subscription is not registered",
            code: "NOT_REGISTERED" }, 403, cors);
        }
        let saved = [];
        try { saved = JSON.parse(row.watch_ids || "[]"); } catch {}
        const rule = normalizeRules(saved).find(item => item.rideId === rideId);
        if (!catalogRideByKey(rideId) || !rule ||
            (rule.expiresAt != null && Number(rule.expiresAt) <= Date.now()) ||
            (kind === "wait" && rule.threshold == null) ||
            (kind === "reopen" && !rule.reopen)) {
          return json({ error: "Save a matching, unexpired staging watch first",
            code: "TEST_WATCH_REQUIRED" }, 400, cors);
        }
        const key = "staging-live-probe";
        const now = Date.now();
        const previous = await env.DB.prepare(
          "SELECT updated_at,payload FROM worker_state WHERE state_key=?"
        ).bind(key).first();
        let prior = {};
        try { prior = JSON.parse(previous?.payload || "{}"); } catch {}
        if (["armed","monitoring","retry"].includes(prior.status) &&
            Number(prior.expiresAt || 0) > now) {
          return json({ error: "Another live staging observation is already active",
            code: "PROBE_ACTIVE" }, 409, cors);
        }
        if (Number(previous?.updated_at || 0) > now - 120000) {
          return json({ error: "Try again in two minutes", code: "TEST_COOLDOWN" }, 429, cors);
        }
        const armed = {
          status: "armed", endpoint: subscription.endpoint, rideId, kind,
          armedAt: now, expiresAt: now + 12 * 60 * 60000, observations: 0,
          previous: null
        };
        const written = await env.DB.prepare(
          `INSERT INTO worker_state(state_key,updated_at,payload) VALUES(?,?,?)
           ON CONFLICT(state_key) DO UPDATE SET
             updated_at=excluded.updated_at,payload=excluded.payload
           WHERE worker_state.payload=?`
        ).bind(key, now, JSON.stringify(armed), previous?.payload || "").run();
        if (Number(written?.meta?.changes || 0) !== 1) {
          return json({ error: "Another live observation was just armed",
            code: "PROBE_ACTIVE" }, 409, cors);
        }
        return json({ ok: true, armed: true, rideId, kind,
          expiresAt: new Date(armed.expiresAt).toISOString(),
          message: "Staging will observe real live data every five minutes; no simulated transition."
        }, 200, { ...cors, "Cache-Control": "no-store" });
      }

      // Device-scoped readback. Never leak the monitored subscription endpoint.
      if (request.method === "POST" && url.pathname === "/subscriptions/live-probe/status") {
        if (!stagingLiveProbeReady(env)) return json({ error: "Not found" }, 404, cors);
        const body = subscriptionBody;
        const subscription = validateSubscription(body?.subscription);
        if (!subscription) return json({ error: "Invalid staging subscription" }, 400, cors);
        const row = await env.DB.prepare(
          "SELECT endpoint,p256dh,auth FROM subscriptions WHERE endpoint=?"
        ).bind(subscription.endpoint).first();
        if (!row || row.p256dh !== subscription.p256dh || row.auth !== subscription.auth) {
          return json({ error: "Not registered" }, 403, cors);
        }
        const record = await env.DB.prepare(
          "SELECT payload FROM worker_state WHERE state_key='staging-live-probe'"
        ).first();
        let probe = {};
        try { probe = JSON.parse(record?.payload || "{}"); } catch {}
        if (!record || probe.endpoint !== subscription.endpoint) {
          return json({ ok: true, status: "idle" }, 200, { ...cors, "Cache-Control": "no-store" });
        }
        return json({ ok: true, status: probe.status, kind: probe.kind,
          rideId: probe.rideId, observations: probe.observations || 0,
          lastObserved: probe.lastObserved || null, expiresAt: new Date(probe.expiresAt).toISOString(),
          delivery: probe.delivery || null
        }, 200, { ...cors, "Cache-Control": "no-store" });
      }

      // Simulated watch transitions use the SAME evaluator and push sender as
      // production, but never run the live alert cron or alter ride checkpoints.
      if (request.method === "POST" && url.pathname === "/subscriptions/test-alert") {
        if (env.STAGING_MODE !== "true") return json({ error: "Not found" }, 404, cors);
        if (!stagingPushTestReady(env)) {
          return json({ error: "Staging push testing is disabled", code: "STAGING_PUSH_DISABLED" },
            403, cors);
        }
        const body = subscriptionBody;
        const subscription = validateSubscription(body?.subscription);
        const kind = body?.kind;
        const rideKey = String(body?.rideId || "");
        if (!subscription || !["wait", "reopen"].includes(kind) ||
            !/^[a-z0-9-]+:[a-z0-9-]+$/i.test(rideKey)) {
          return json({ error: "Invalid staged alert request", code: "INVALID_TEST" }, 400, cors);
        }
        const row = await env.DB.prepare(
          "SELECT endpoint,p256dh,auth,watch_ids FROM subscriptions WHERE endpoint=?"
        ).bind(subscription.endpoint).first();
        if (!row || row.p256dh !== subscription.p256dh || row.auth !== subscription.auth) {
          return json({ error: "Register on this staging app first", code: "NOT_REGISTERED" }, 403, cors);
        }
        let rawRules = [];
        try { rawRules = JSON.parse(row.watch_ids || "[]"); } catch {}
        const rule = normalizeRules(rawRules).find((candidate) => candidate.rideId === rideKey);
        const found = catalogRideByKey(rideKey);
        if (!rule || !found || (kind === "wait" && rule.threshold == null) ||
            (kind === "reopen" && !rule.reopen)) {
          return json({ error: "Watch the selected attraction with this alert enabled first",
            code: "TEST_WATCH_REQUIRED" }, 400, cors);
        }
        const now = Date.now();
        const testKind = "staging:simulated-alert";
        const cooldown = await env.DB.prepare(
          "SELECT last_sent FROM notification_log_v2 WHERE endpoint=? AND ride_key=? AND kind=?"
        ).bind(subscription.endpoint, testKind, testKind).first();
        if (cooldown && now - Number(cooldown.last_sent) < 60000) {
          return json({ error: "Test sent recently — try again in a minute",
            code: "TEST_COOLDOWN" }, 429, cors);
        }

        // These values exist only in memory for this explicit device test.
        // They are NOT live wait times and are never saved to ride_history,
        // notification_ride_state, or the durable production alert queue.
        const syntheticRide = {
          id: rideKey,
          parkId: found.parkId,
          name: found.name,
          isOpen: true,
          waitTime: kind === "wait" ? Number(rule.threshold) : 15,
          source: "simulation",
          sourceStale: false,
          sourceMissing: false
        };
        const before = {
          isOpen: kind === "wait",
          waitTime: kind === "wait" ? Number(rule.threshold) + 15 : null,
          updatedAt: now - 60 * 1000
        };
        const activity = { operationalNow: true, operationalBefore: true, openingRamp: false };
        const alert = evaluateRideTransitionAlert(
          syntheticRide, before, rule, activity, now, env.APP_URL
        );
        if (!alert || alert.kind !== kind) {
          return json({ error: "Simulated transition failed validation",
            code: "TEST_TRANSITION_INVALID" }, 422, cors);
        }
        const payload = {
          ...alert.payload,
          title: `TEST · ${alert.payload.title}`,
          body: `Simulation only · ${alert.payload.body}`,
          tag: `staging-test-${safeTag(rideKey)}-${kind}`
        };

        try {
          const delivered = await sendPush(subscription, payload, env);
          if (!delivered) return json({
            error: "Subscription expired", code: "SUBSCRIPTION_EXPIRED"
          }, 410, cors);
          await env.DB.prepare(
            `INSERT INTO notification_log_v2(endpoint,ride_key,kind,last_sent)
             VALUES(?,?,?,?)
             ON CONFLICT(endpoint,ride_key,kind) DO UPDATE SET last_sent=excluded.last_sent`
          ).bind(subscription.endpoint, testKind, testKind, Date.now()).run();
          return json({
            ok: true, delivered: true, simulated: true, kind, rideId: rideKey,
            // Do not return live timings; they were synthetic test inputs.
            opensRide: true
          }, 200, { ...cors, "Cache-Control": "no-store" });
        } catch (error) {
          console.warn("Staging simulated alert failed", error?.pushStatus || error?.code || "send-failed");
          return json({
            error: "Simulated alert delivery failed",
            code: error?.code === "PUSH_CONFIG_MISSING" ? "PUSH_CONFIG_MISSING" : "PUSH_SEND_FAILED",
            pushStatus: Number(error?.pushStatus) || null
          }, error?.code === "PUSH_CONFIG_MISSING" ? 503 : 502,
          { ...cors, "Cache-Control": "no-store" });
        }
      }

      if (request.method === "POST" && url.pathname === "/subscriptions/test") {
        const body = subscriptionBody;
        const subscription = validateSubscription(body?.subscription);
        if (!subscription) return json({ error: "Invalid push subscription", code: "INVALID_SUBSCRIPTION" }, 400, cors);
        const registered = await env.DB.prepare(
          "SELECT endpoint,p256dh,auth FROM subscriptions WHERE endpoint=?"
        ).bind(subscription.endpoint).first();
        if (!registered || registered.p256dh !== subscription.p256dh || registered.auth !== subscription.auth) {
          return json({ error: "Sync this device before testing", code: "NOT_REGISTERED" }, 403, cors);
        }
        // Claim the minute before sending so simultaneous test taps cannot race.
        const now = Date.now();
        const claim = await env.DB.prepare(
          `INSERT INTO notification_log_v2(endpoint,ride_key,kind,last_sent) VALUES(?,?,?,?)
           ON CONFLICT(endpoint,ride_key,kind) DO UPDATE SET last_sent=excluded.last_sent
           WHERE notification_log_v2.last_sent <= ?`
        ).bind(subscription.endpoint, env.STAGING_MODE === "true" ? "staging:device-test" : "device-test",
          "device-test", now, now - 60000).run();
        if (!claim.meta?.changes) {
          return json({ error: "Try another test after one minute", code: "TEST_COOLDOWN" }, 429, cors);
        }

        try {
          const delivered = await sendPush(subscription, {
            title: "ParkPulse test",
            body: "Yep — notifications are working.",
            url: env.APP_URL || "/",
            tag: "parkpulse-device-test",
            renotify: true
          }, env);

          if (!delivered) {
            return json({
              error: "Push subscription expired",
              code: "SUBSCRIPTION_EXPIRED"
            }, 410, cors);
          }

          return json({ ok: true, delivered: true }, 200, cors);
        } catch (error) {
          console.warn("Push test failed", error?.pushStatus || error?.code || "send-failed");

          if (error?.code === "PUSH_CONFIG_MISSING") {
            return json({
              error: "Push server configuration is incomplete",
              code: "PUSH_CONFIG_MISSING"
            }, 503, cors);
          }

          if (Number.isFinite(Number(error?.pushStatus))) {
            return json({
              error: "Push provider rejected the notification",
              code: "PUSH_PROVIDER_REJECTED",
              pushStatus: Number(error.pushStatus),
              pushReason: error.pushReason || null
            }, 502, cors);
          }

          return json({
            error: "Push send failed",
            code: "PUSH_SEND_FAILED"
          }, 500, cors);
        }
      }

      if (request.method === "DELETE" && url.pathname === "/subscriptions") {
        const sub = validateSubscription(subscriptionBody?.subscription);
        if (!sub) return json({ error: "Subscription keys required" }, 400, cors);
        const owner = "SELECT endpoint FROM subscriptions WHERE endpoint=? AND auth=? AND p256dh=?";
        const results = await env.DB.batch(["pending_ride_alerts", "notification_log_v2", "subscriptions"].map(
          table => env.DB.prepare(`DELETE FROM ${table} WHERE endpoint IN (${owner})`)
            .bind(sub.endpoint, sub.auth, sub.p256dh)
        ));
        if (!results[2].meta?.changes) return json({ error: "Subscription mismatch" }, 403, cors);
        return json({ ok: true }, 200, cors);
      }


      return json({ error: "Not found" }, 404, cors);
    } catch (error) {
      if (error instanceof URIError) return json({ error: "Invalid URL" }, 400, cors);
      console.error("Request failed", error?.name || "unknown");
      return json({ error: "Internal error" }, 500, cors);
    }
  },

  async scheduled(controller, env, ctx) {
    if (env.STAGING_MODE === "true") {
      // Hard stop on the alert pipeline, even if a Cloudflare trigger is added.
      if (env.STAGING_ENABLE_CRON !== "true" ||
          env.STAGING_HISTORY_ONLY !== "true" ||
          controller.cron !== "*/5 * * * *") {
        console.log("Staging alert engine disabled; no scheduled work");
        return;
      }
      ctx.waitUntil(runStagingHistoryOnly(env));
      return;
    }
    // Production behavior is unchanged.
    // Separate invocations: maintenance cannot consume the alert job's CPU budget.
    if (controller.cron === "17 * * * *") ctx.waitUntil(runScheduledMaintenance(env));
    else ctx.waitUntil(runRideWatch(env));
  }
};

function ride(key, name, land, aliases = [], keepWhenMissing = false) {
  return { key, name, land, aliases, keepWhenMissing };
}

const NOTIFICATION_RIDE_NAMES = new Map([
  ["mk:big-thunder", "Big Thunder"],
  ["mk:seven-dwarfs", "Seven Dwarfs"],
  ["mk:peoplemover", "PeopleMover"],
  ["mk:tron", "TRON"],
  ["epcot:figment", "Figment"],
  ["epcot:cosmic-rewind", "Cosmic Rewind"],
  ["epcot:soarin", "Soarin'"],
  ["epcot:gran-fiesta", "Gran Fiesta Tour"],
  ["epcot:remy", "Remy's Ratatouille"],
  ["dhs:runaway-railway", "Runaway Railway"],
  ["dhs:millennium-falcon", "Millennium Falcon"],
  ["dhs:rise", "Rise of the Resistance"],
  ["dhs:tower-of-terror", "Tower of Terror"],
  ["dhs:rock-n-roller", "Rock 'n' Roller Coaster"],
  ["ak:expedition-everest", "Everest"],
  ["ak:flight-of-passage", "Flight of Passage"]
]);

function notificationRideName(ride) {
  // When the API has confirmed an active ride variant, do not hide it behind
  // a standard short notification label (notably EPCOT Soarin').
  if (ride?.activeVariant && !ride?.sourceStale && !ride?.sourceMissing)
    return String(ride.name || "Attraction");
  return NOTIFICATION_RIDE_NAMES.get(String(ride?.id || "")) || String(ride?.name || "Attraction");
}

function normalizeName(value) {
  return String(value || "")
    .replace(/[®™]/g, "")
    .replace(/[’‘]/g, "'")
    .replace(/[–—]/g, "-")
    .replace(/\bsingle[\s-]*rider(?:\s+line|\s+queue)?\b/gi, "")
    .replace(/[^a-z0-9]+/gi, " ")
    .trim()
    .toLowerCase();
}

function isSingleRiderName(name) {
  return /\bsingle[\s-]*rider\b/i.test(String(name || ""));
}

function findCatalogRide(park, name) {
  const wanted = normalizeName(name);
  if (!wanted) return null;

  for (const catalogRide of park.rides) {
    const names = [catalogRide.name, ...(catalogRide.aliases || [])];
    if (names.some((candidate) => normalizeName(candidate) === wanted)) {
      return catalogRide;
    }
  }

  return null;
}

// An overlay and its base attraction can appear as separate provider entries.
// Prefer the fresh operating variant; do not overwrite it with a closed base entry.
function collapseRideVariants(results, now = Date.now()) {
  const unique = new Map();
  for (const candidate of results) {
    const prior = unique.get(candidate.id);
    if (!prior) { unique.set(candidate.id, candidate); continue; }
    const freshCandidate = isFreshSourceRide(candidate, now);
    const freshPrior = isFreshSourceRide(prior, now);
    const candidateHasWait = freshCandidate && candidate.isOpen && candidate.waitTime != null;
    const priorHasWait = freshPrior && prior.isOpen && prior.waitTime != null;
    const better = candidateHasWait !== priorHasWait
      ? candidateHasWait
      : freshCandidate !== freshPrior
        ? freshCandidate
        : Boolean(candidate.isOpen) !== Boolean(prior.isOpen)
          ? Boolean(candidate.isOpen)
          : sourceTimestampMs(candidate) > sourceTimestampMs(prior);
    if (better) unique.set(candidate.id, candidate);
  }
  return [...unique.values()];
}

function sourceTimestampMs(ride) {
  const value = new Date(ride?.lastUpdated || 0).getTime();
  return Number.isFinite(value) ? value : 0;
}

function isFreshSourceRide(ride, now = Date.now()) {
  if (!ride || ride.sourceMissing || ride.sourceStale) return false;
  const updated = sourceTimestampMs(ride);
  if (!updated) return false;
  return updated <= now + 60000 && now - updated <= LIVE_FRESHNESS_MS;
}

function chooseFreshRide(primaryRide, fallbackRide, now = Date.now()) {
  const primaryFresh = isFreshSourceRide(primaryRide, now);
  const fallbackFresh = isFreshSourceRide(fallbackRide, now);

  if (!primaryFresh && !fallbackFresh) return null;
  if (primaryFresh && !fallbackFresh) return primaryRide;
  if (!primaryFresh && fallbackFresh) return fallbackRide;

  const primaryHasWait = primaryRide?.isOpen && primaryRide?.waitTime != null && Number.isFinite(Number(primaryRide.waitTime));
  const fallbackHasWait = fallbackRide?.isOpen && fallbackRide?.waitTime != null && Number.isFinite(Number(fallbackRide.waitTime));

  if (primaryHasWait !== fallbackHasWait) {
    return primaryHasWait ? primaryRide : fallbackRide;
  }

  return sourceTimestampMs(fallbackRide) > sourceTimestampMs(primaryRide)
    ? fallbackRide
    : primaryRide;
}

async function fetchFreshParkRides(parkId, park, env) {
  const primaryByKey = new Map();
  const fallbackByKey = new Map();
  let primaryAvailable = false;
  let fallbackAvailable = false;
  let fallbackUsed = false;

  try {
    const primary = await fetchThemeParksRides(parkId, park, env);
    primaryAvailable = true;
    for (const item of primary) primaryByKey.set(item.id, item);
  } catch (error) {
    console.warn("ThemeParks.wiki fetch failed", park.name, error);
  }

  const needsFallback =
    !primaryAvailable ||
    park.rides.some((catalogRide) => !isFreshSourceRide(primaryByKey.get(catalogRide.key)));

  if (needsFallback) {
    try {
      const fallback = await fetchQueueTimesRides(parkId, park);
      fallbackAvailable = true;
      for (const item of fallback) fallbackByKey.set(item.id, item);
    } catch (error) {
      console.warn("Queue-Times fallback failed", park.name, error);
    }
  }

  const rides = [];
  const now = Date.now();

  for (const catalogRide of park.rides) {
    const chosen = chooseFreshRide(
      primaryByKey.get(catalogRide.key),
      fallbackByKey.get(catalogRide.key),
      now
    );

    if (!chosen) continue;
    if (chosen.source === "queue-times") fallbackUsed = true;
    // The selected observation is fresh. Show only curated, source-confirmed
    // variant titles while preserving the permanent ride ID and history key.
    const name = liveRideDisplayName(catalogRide, chosen, true);
    rides.push({ ...chosen, name, canonicalName: catalogRide.name, activeVariant: name !== catalogRide.name });
  }

  return {
    rides,
    primaryAvailable,
    fallbackAvailable,
    fallbackUsed
  };
}

function dateKeyInZone(date = new Date(), timeZone = "America/New_York") {
  const parts = zoneParts(date, timeZone);
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

async function fetchParkHours(park, env) {
  const response = await fetch(
    `https://api.themeparks.wiki/v1/entity/${park.themeParksId}/schedule`,
    {
      headers: {
        Accept: "application/json",
        "User-Agent": `ParkPulse/${VERSION}`,
        ...(env.THEMEPARKS_API_KEY ? { "x-api-key": env.THEMEPARKS_API_KEY } : {})
      },
      signal: globalThis.AbortSignal?.timeout(5000),
      redirect: "manual",
      cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": 300, "400-599": -1 } }
    }
  );

  if (!response.ok) {
    throw new Error(`ThemeParks.wiki schedule returned ${response.status}`);
  }

  const payload = await response.json();
  const timezone = String(payload?.timezone || park.timezone);
  const date = dateKeyInZone(new Date(), timezone);
  const todayEntries = (payload?.schedule || []).filter((entry) => entry?.date === date);
  const operating = todayEntries.filter(
    (entry) =>
      String(entry?.type || "").toUpperCase() === "OPERATING" &&
      entry?.openingTime &&
      entry?.closingTime
  );
  const ticketedEvents = todayEntries
    .filter(
      (entry) =>
        String(entry?.type || "").toUpperCase() === "TICKETED_EVENT" &&
        entry?.openingTime &&
        entry?.closingTime
    )
    .map((entry) => ({
      name: String(entry?.description || "").trim().slice(0, 160) || "Special Ticketed Event",
      openingTime: entry.openingTime,
      closingTime: entry.closingTime
    }))
    .sort((a, b) => new Date(a.openingTime).getTime() - new Date(b.openingTime).getTime());

  if (!operating.length) {
    return todayEntries.length
      ? {
          date,
          timezone,
          openingTime: null,
          closingTime: null,
          closedToday: true,
          ticketedEvents
        }
      : null;
  }

  const sortedByOpen = [...operating].sort(
    (a, b) => new Date(a.openingTime).getTime() - new Date(b.openingTime).getTime()
  );
  const sortedByClose = [...operating].sort(
    (a, b) => new Date(b.closingTime).getTime() - new Date(a.closingTime).getTime()
  );

  return {
    date,
    timezone,
    openingTime: sortedByOpen[0].openingTime,
    closingTime: sortedByClose[0].closingTime,
    closedToday: false,
    ticketedEvents
  };
}

async function fetchThemeParksRides(parkId, park, env) {
  const response = await fetch(
    `https://api.themeparks.wiki/v1/entity/${park.themeParksId}/live`,
    {
      headers: {
        Accept: "application/json",
        "User-Agent": `ParkPulse/${VERSION}`,
        ...(env.THEMEPARKS_API_KEY ? { "x-api-key": env.THEMEPARKS_API_KEY } : {})
      },
      signal: globalThis.AbortSignal?.timeout(4500),
      redirect: "manual",
      cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": 240, "400-599": -1 } }
    }
  );

  if (!response.ok) {
    throw new Error(`ThemeParks.wiki returned ${response.status}`);
  }

  const payload = await response.json();
  const results = [];

  for (const item of payload?.liveData || []) {
    if (isSingleRiderName(item?.name)) continue;
    const catalogRide = findCatalogRide(park, item?.name);
    if (!catalogRide) continue;

    const standby = item?.queue?.STANDBY;
    const waitValue = standby?.waitTime;
    const waitTime = waitValue == null ? null : Number.isFinite(Number(waitValue)) ? Math.max(0, Number(waitValue)) : null;

    results.push({
      id: catalogRide.key,
      parkId,
      name: catalogRide.name,
      rawName: String(item?.name || catalogRide.name),
      aliases: catalogRide.aliases || [],
      land: catalogRide.land,
      isOpen: String(item?.status || "").toUpperCase() === "OPERATING",
      operationalStatus: String(item?.status || "UNKNOWN").toUpperCase(),
      waitTime,
      lastUpdated: item?.lastUpdated || null,
      source: "themeparks.wiki",
      sourceId: String(item?.entityId || item?.id || ""),
      sourceStale: false,
      sourceMissing: false
    });
  }

  // Any park can report seasonal and regular variants for the same ride ID.
  // Never let API order overwrite a fresh observation with an older overlay.
  return collapseRideVariants(results);
}

async function fetchQueueTimesRides(parkId, park) {
  const response = await fetch(
    `https://queue-times.com/parks/${parkId}/queue_times.json`,
    {
      headers: {
        Accept: "application/json",
        "User-Agent": `ParkPulse/${VERSION}`
      },
      signal: globalThis.AbortSignal?.timeout(4500),
      redirect: "manual",
      cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": 240, "400-599": -1 } }
    }
  );

  if (!response.ok) {
    throw new Error(`Queue-Times returned ${response.status}`);
  }

  const payload = await response.json();
  const results = [];

  const ingest = (item) => {
    if (isSingleRiderName(item?.name)) return;

    const catalogRide = findCatalogRide(park, item?.name);
    if (!catalogRide) return;

    results.push({
      id: catalogRide.key,
      parkId,
      name: catalogRide.name,
      rawName: String(item?.name || catalogRide.name),
      aliases: catalogRide.aliases || [],
      land: catalogRide.land,
      isOpen: Boolean(item?.is_open),
      operationalStatus: Boolean(item?.is_open) ? "OPERATING" : "CLOSED",
      waitTime: Number.isFinite(Number(item?.wait_time))
        ? Math.max(0, Number(item.wait_time))
        : null,
      lastUpdated: item?.last_updated || null,
      source: "queue-times",
      sourceId: item?.id == null ? null : String(item.id),
      sourceStale: false,
      sourceMissing: false
    });
  };

  for (const land of payload?.lands || []) {
    for (const item of land?.rides || []) ingest(item);
  }
  for (const item of payload?.rides || []) ingest(item);

  // Any park can report seasonal and regular variants for the same ride ID.
  // Never let API order overwrite a fresh observation with an older overlay.
  return collapseRideVariants(results);
}

async function addDisplayFallbacks(env, parkId, park, snapshot) {
  const byKey = new Map(snapshot.rides.map((item) => [item.id, item]));
  const staleRows = park.rides.every(ride => byKey.has(ride.key))
    ? [] : await readStaleParkRows(env, parkId);
  const staleByKey = new Map(staleRows.map((item) => [String(item.id), item]));

  for (const catalogRide of park.rides) {
    if (byKey.has(catalogRide.key)) continue;

    const stale = staleByKey.get(catalogRide.key);
    if (stale) {
      byKey.set(catalogRide.key, stale);
    } else {
      byKey.set(catalogRide.key, {
        id: catalogRide.key,
        parkId,
        name: catalogRide.name,
        rawName: catalogRide.name,
        canonicalName: catalogRide.name,
        activeVariant: false,
        aliases: catalogRide.aliases || [],
        land: catalogRide.land,
        isOpen: false,
        operationalStatus: "UNKNOWN",
        waitTime: null,
        lastUpdated: null,
        source: "unavailable",
        sourceId: null,
        sourceStale: true,
        sourceMissing: true
      });
    }
  }

  return park.rides
    .map((catalogRide) => byKey.get(catalogRide.key))
    .filter(Boolean);
}

function baselineRowIsReady(baseline) {
  return Boolean(
    baseline &&
    Number(baseline.sample_days || 0) >= BASELINE_MIN_DAYS &&
    Number(baseline.sample_minutes || 0) >= BASELINE_MIN_MINUTES
  );
}

function rideHasUsableComparison(ride, now = Date.now()) {
  const wait = Number(ride?.waitTime);
  const typical = Number(ride?.typicalWait);
  return Boolean(
    isFreshSourceRide(ride, now) &&
    ride?.isOpen &&
    Number.isFinite(wait) &&
    wait > 0 &&
    Number.isFinite(typical) &&
    typical > 0 &&
    Number(ride?.baselineDays || 0) >= BASELINE_MIN_DAYS &&
    Number(ride?.baselineMinutes || 0) >= BASELINE_MIN_MINUTES
  );
}

async function attachCurrentBaselines(env, rides) {
  if (!rides?.length) return rides || [];

  const slotMinute = Math.floor(minutesInZone(Date.now(), parkTimezone(rides[0].parkId)) / 15) * 15;

  try {
    const rows = (await env.DB.prepare(
      `SELECT ride_key,median_wait,p25_wait,p75_wait,sample_days,sample_minutes
       FROM ride_baseline WHERE ride_key IN (SELECT value FROM json_each(?)) AND slot_minute=?`
    ).bind(JSON.stringify(rides.map(ride => ride.id)), slotMinute).all()).results || [];

    const byRide = new Map(rows.map((row) => [String(row.ride_key), row]));

    return rides.map((ride) => {
      const baseline = byRide.get(String(ride.id));
      if (!baselineRowIsReady(baseline)) return ride;

      const typicalWait = Number(baseline.median_wait);
      const currentWait = ride.waitTime == null ? null : Number(ride.waitTime);
      const valueRatio =
        ride.isOpen &&
        Number.isFinite(currentWait) &&
        currentWait > 0 &&
        Number.isFinite(typicalWait) &&
        typicalWait > 0
          ? currentWait / typicalWait
          : null;

      return {
        ...ride,
        typicalWait,
        typicalLow: baseline.p25_wait == null ? null : Number(baseline.p25_wait),
        typicalHigh: baseline.p75_wait == null ? null : Number(baseline.p75_wait),
        baselineReady: true,
        baselineDays: Number(baseline.sample_days || 0),
        baselineMinutes: Number(baseline.sample_minutes || 0),
        valueRatio: Number.isFinite(valueRatio) ? valueRatio : null
      };
    });
  } catch {
    return rides;
  }
}

function ticketedEventState(parkHours, now = Date.now()) {
  if (!parkHours?.ticketedEvents?.length) return null;

  const events = parkHours.ticketedEvents
    .map((event) => ({
      event,
      start: new Date(event?.openingTime || 0).getTime(),
      end: new Date(event?.closingTime || 0).getTime()
    }))
    .filter(({ start, end }) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((a, b) => a.start - b.start);

  const active = events.find(({ start, end }) => now >= start && now < end);
  if (active) {
    return {
      phase: "active",
      name: String(active.event?.name || "Special Ticketed Event"),
      openingTime: active.event.openingTime,
      closingTime: active.event.closingTime
    };
  }

  const normalClose = Date.parse(parkHours?.closingTime);
  if (!Number.isFinite(normalClose) || now < normalClose) return null;

  const upcoming = events.find(({ start }) => start > now);
  if (!upcoming) return null;

  return {
    phase: "transition",
    name: String(upcoming.event?.name || "Special Ticketed Event"),
    openingTime: upcoming.event.openingTime,
    closingTime: upcoming.event.closingTime
  };
}

function crowdMedian(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function crowdLevelFromPressure(pressure) {
  if (pressure <= 0.55) return 1;
  if (pressure <= 0.65) return 2;
  if (pressure <= 0.75) return 3;
  if (pressure <= 0.85) return 4;
  if (pressure <= 0.95) return 5;
  if (pressure <= 1.05) return 6;
  if (pressure <= 1.15) return 7;
  if (pressure <= 1.30) return 8;
  if (pressure <= 1.50) return 9;
  return 10;
}

function crowdLabel(level) {
  if (level <= 2) return "Very Light";
  if (level <= 4) return "Light";
  if (level <= 6) return "Moderate";
  if (level <= 8) return "Busy";
  if (level === 9) return "Very Busy";
  return "Extremely Busy";
}

function calculateCrowdLevel(rides, totalCatalogRides, parkHours, now = Date.now()) {
  const requiredSamples = totalCatalogRides >= 10
    ? CROWD_MIN_LARGE_PARK
    : CROWD_MIN_SMALL_PARK;

  const specialEvent = ticketedEventState(parkHours, now);
  if (specialEvent) {
    return {
      available: false,
      reason: specialEvent.phase === "active" ? "ticketed-event" : "ticketed-event-transition",
      samples: 0,
      requiredSamples
    };
  }

  const ratios = (rides || [])
    .filter((ride) => rideHasUsableComparison(ride, now))
    .map((ride) => Math.max(
      0.35,
      Math.min(2, Number(ride.waitTime) / Number(ride.typicalWait))
    ))
    .filter(Number.isFinite);

  if (ratios.length < requiredSamples) {
    return {
      available: false,
      reason: "building",
      samples: ratios.length,
      requiredSamples
    };
  }

  const pressure = crowdMedian(ratios);
  const level = crowdLevelFromPressure(pressure);
  const deltaPercent = Math.round((pressure - 1) * 100);

  return {
    available: true,
    level,
    label: crowdLabel(level),
    pressure: Math.round(pressure * 100) / 100,
    deltaPercent,
    samples: ratios.length,
    requiredSamples,
    method: "median-normalized-wait-pressure"
  };
}

function durationMinutesSince(startMs, now = Date.now()) {
  if (!Number.isFinite(startMs) || startMs <= 0 || startMs > now) return null;
  return Math.max(0, Math.floor((now - startMs) / 60000));
}


const WAIT_TREND_LOOKBACK_MS = 15 * 60 * 1000;
const WAIT_TREND_TOLERANCE_MS = 5 * 60 * 1000;
const WAIT_TREND_MAX_HISTORY_AGE_MS = 10 * 60 * 1000;

// One bounded D1 read per park, with no additional scheduled writes.
async function attachWaitTrends(env, parkId, rides, now = Date.now()) {
  if (!rides?.some((ride) => ride.isOpen && ride.waitTime != null && isFreshSourceRide(ride, now))) {
    return rides || [];
  }
  let rows;
  try {
    rows = (await env.DB.prepare(
      `SELECT ride_key,wait_time,is_open,observed_at FROM ride_history
       WHERE park_id=? AND observed_at>=? AND observed_at<=?
       ORDER BY ride_key ASC,observed_at ASC`
    ).bind(parkId, now - WAIT_TREND_LOOKBACK_MS - WAIT_TREND_TOLERANCE_MS, now).all()).results || [];
  } catch {
    return rides; // A history failure cannot break live waits.
  }
  const historyByRide = new Map();
  for (const row of rows) {
    const key = String(row.ride_key);
    if (!historyByRide.has(key)) historyByRide.set(key, []);
    historyByRide.get(key).push(row);
  }
  const target = now - WAIT_TREND_LOOKBACK_MS;
  return rides.map((ride) => {
    if (!ride.isOpen || ride.operationalStatus === "DOWN" ||
        ride.waitTime == null || !Number.isFinite(Number(ride.waitTime)) ||
        !isFreshSourceRide(ride, now)) return ride;

    const history = historyByRide.get(String(ride.id)) || [];
    const latest = history[history.length - 1];
    if (!latest || now - Number(latest.observed_at) > WAIT_TREND_MAX_HISTORY_AGE_MS ||
        Number(latest.is_open) !== 1 || latest.wait_time == null) return ride;

    const previous = history
      .filter((row) => Math.abs(Number(row.observed_at) - target) <= WAIT_TREND_TOLERANCE_MS)
      .sort((a, b) => Math.abs(Number(a.observed_at) - target) - Math.abs(Number(b.observed_at) - target))[0];
    if (!previous || Number(previous.is_open) !== 1 || previous.wait_time == null ||
        !Number.isFinite(Number(previous.wait_time)) ||
        sourceTimestampMs(ride) <= Number(previous.observed_at)) return ride;

    // Do not compare across a recorded closure or unknown standby wait.
    if (history.some((row) => Number(row.observed_at) >= Number(previous.observed_at) &&
        (Number(row.is_open) !== 1 || row.wait_time == null))) return ride;

    const delta = Math.round(Number(ride.waitTime) - Number(previous.wait_time));
    if (!Number.isFinite(delta) || Math.abs(delta) < 5) return ride;
    return {
      ...ride,
      waitTrend: {
        direction: delta > 0 ? "up" : "down",
        deltaMinutes: Math.abs(delta),
        windowMinutes: Math.round((now - Number(previous.observed_at)) / 60000)
      }
    };
  });
}

async function attachDowntimeContext(env, rides, now = Date.now()) {
  const downRides = (rides || []).filter(
    (ride) => isFreshSourceRide(ride, now) && ride.operationalStatus === "DOWN"
  );
  if (!downRides.length) return rides || [];

  const rideKeys = downRides.map((ride) => String(ride.id));
  const start = parkDayStartMs(new Date(now), parkTimezone(downRides[0].parkId));
  let rows = [];

  try {
    rows = (await env.DB.prepare(
      `SELECT ride_key,is_open,observed_at
       FROM ride_history
       WHERE ride_key IN (SELECT value FROM json_each(?))
         AND observed_at>=?
       ORDER BY ride_key ASC, observed_at DESC`
    ).bind(JSON.stringify(rideKeys), start).all()).results || [];
  } catch {
    rows = [];
  }

  const rowsByRide = new Map();
  for (const row of rows) {
    const key = String(row.ride_key);
    if (!rowsByRide.has(key)) rowsByRide.set(key, []);
    rowsByRide.get(key).push(row);
  }

  const downSinceByRide = new Map();

  for (const ride of downRides) {
    const history = rowsByRide.get(String(ride.id)) || [];
    let earliestClosed = null;

    for (const row of history) {
      if (Boolean(row.is_open)) break;
      const observed = Number(row.observed_at);
      if (Number.isFinite(observed)) earliestClosed = observed;
    }

    if (earliestClosed == null) {
      const sourceUpdated = sourceTimestampMs(ride);
      if (sourceUpdated >= start && sourceUpdated <= now) earliestClosed = sourceUpdated;
    }

    if (earliestClosed != null) downSinceByRide.set(String(ride.id), earliestClosed);
  }

  return (rides || []).map((ride) => {
    const downSince = downSinceByRide.get(String(ride.id));
    if (downSince == null) return ride;
    return {
      ...ride,
      downSince: new Date(downSince).toISOString(),
      downMinutes: durationMinutesSince(downSince, now)
    };
  });
}

async function attachCrowdTrend(env, parkId, crowdLevel, parkHours, now = Date.now()) {
  if (!crowdLevel?.available || ticketedEventState(parkHours, now)) return crowdLevel;

  const target = now - 30 * 60 * 1000;
  const windowStart = target - 10 * 60 * 1000;
  const windowEnd = target + 10 * 60 * 1000;
  const slotMinute = Math.floor(minutesInZone(target, parkTimezone(parkId)) / 15) * 15;

  let rows = [];
  try {
    rows = (await env.DB.prepare(
      `SELECT
         h.ride_key,h.wait_time,h.observed_at,
         b.median_wait,b.sample_days,b.sample_minutes
       FROM ride_history h
       JOIN ride_baseline b
         ON b.ride_key=h.ride_key AND b.slot_minute=?
       WHERE h.park_id=?
         AND h.observed_at>=?
         AND h.observed_at<=?
         AND h.is_open=1
         AND h.wait_time IS NOT NULL
         AND b.sample_days>=5
         AND b.sample_minutes>=60
       ORDER BY h.ride_key ASC, h.observed_at ASC`
    ).bind(slotMinute, parkId, windowStart, windowEnd).all()).results || [];
  } catch {
    return crowdLevel;
  }

  const closestByRide = new Map();
  for (const row of rows) {
    const key = String(row.ride_key);
    const observed = Number(row.observed_at);
    const distance = Math.abs(observed - target);
    const previous = closestByRide.get(key);
    if (!previous || distance < previous.distance) {
      closestByRide.set(key, { row, distance });
    }
  }

  const ratios = [...closestByRide.values()]
    .map(({ row }) => {
      const wait = Number(row.wait_time);
      const typical = Number(row.median_wait);
      if (!Number.isFinite(wait) || !Number.isFinite(typical) || typical <= 0) return null;
      return Math.max(0.35, Math.min(2, wait / typical));
    })
    .filter(Number.isFinite);

  if (ratios.length < Number(crowdLevel.requiredSamples || 0)) {
    return { ...crowdLevel, trend: null };
  }

  const previousPressure = crowdMedian(ratios);
  const delta = Number(crowdLevel.pressure) - previousPressure;
  const direction = delta >= 0.08 ? "up" : delta <= -0.08 ? "down" : "steady";

  return {
    ...crowdLevel,
    trend: {
      direction,
      label: direction === "up" ? "building" : direction === "down" ? "easing" : "steady",
      previousPressure: Math.round(previousPressure * 100) / 100,
      delta: Math.round(delta * 100) / 100,
      minutes: 30,
      samples: ratios.length
    }
  };
}

async function readStaleRide(env, rideKey) {
  try {
    const row = await env.DB.prepare(
      `SELECT ride_key,park_id,source_id,name,land,is_open,wait_time,source,source_updated_at,updated_at
       FROM ride_state_v2 WHERE ride_key = ?`
    ).bind(rideKey).first();

    return row ? staleRowToRide(row) : null;
  } catch {
    return null;
  }
}

async function readStaleParkRows(env, parkId) {
  try {
    const rows = (await env.DB.prepare(
      `SELECT ride_key,park_id,source_id,name,land,is_open,wait_time,source,source_updated_at,updated_at
       FROM ride_state_v2 WHERE park_id = ?`
    ).bind(parkId).all()).results || [];

    return rows.map(staleRowToRide);
  } catch {
    return [];
  }
}

function staleRowToRide(row) {
  const parkId = Number(row.park_id);
  const catalogRide = PARKS.get(parkId)?.rides?.find(item => item.key === String(row.ride_key));
  // A stale D1 observation does not prove a holiday overlay is still active.
  // Keep stale wait/freshness flags, but return the permanent attraction title.
  const name = String(catalogRide?.name || row.name || "Attraction");
  return {
    id: String(row.ride_key),
    parkId,
    name,
    rawName: name,
    canonicalName: name,
    activeVariant: false,
    land: String(row.land || "Other"),
    isOpen: Boolean(row.is_open),
    operationalStatus: Boolean(row.is_open) ? "OPERATING" : "UNKNOWN",
    waitTime: row.wait_time == null ? null : Number(row.wait_time),
    lastUpdated: row.source_updated_at || (row.updated_at ? new Date(Number(row.updated_at)).toISOString() : null),
    source: String(row.source || "cached"),
    sourceId: row.source_id ? String(row.source_id) : null,
    sourceStale: true,
    sourceMissing: false
  };
}

async function readSubscriptionBody(request) {
  const limit = 128 * 1024;
  if (!request.body) throw new SyntaxError("Missing body");
  if (Number(request.headers.get("Content-Length")) > limit) {
    throw new RangeError("Invalid body size");
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new RangeError("Body too large");
    }
    text += decoder.decode(value, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

function supportedPushEndpoint(endpoint) {
  if (typeof endpoint !== "string" || endpoint.length > 4096) return false;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "https:" || url.port || url.username || url.password ||
        url.hash || url.href !== endpoint || url.pathname === "/") return false;
    return url.hostname === "fcm.googleapis.com" ||
      url.hostname === "updates.push.services.mozilla.com" ||
      url.hostname.endsWith(".push.apple.com") ||
      url.hostname.endsWith(".notify.windows.com");
  } catch { return false; }
}

async function validDeviceKey(key) {
  try {
    const bytes = Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), ch => ch.charCodeAt(0));
    await crypto.subtle.importKey("raw", bytes, { name: "ECDH", namedCurve: "P-256" }, false, []);
    return true;
  } catch { return false; }
}

function validateSubscription(subscription) {
  const endpoint = subscription?.endpoint;
  const p256dh = subscription?.keys?.p256dh;
  const auth = subscription?.keys?.auth;
  if (!supportedPushEndpoint(endpoint) ||
      typeof p256dh !== "string" || !/^B[A-Za-z0-9_-]{86}$/.test(p256dh) ||
      typeof auth !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(auth)) return null;
  return { endpoint, p256dh, auth };
}

function normalizeRules(raw) {
  const now = Date.now();
  const out = [];

  for (const item of Array.isArray(raw) ? raw : []) {
    if (item == null) continue;

    if (typeof item !== "object") {
      const rideId = String(item).trim();
      if (rideId) out.push({ rideId, reopen: true, threshold: null, expiresAt: null });
      continue;
    }

    const rideId = String(item.rideId ?? "").trim();
    if (!rideId) continue;

    const expiresAt = item.expiresAt == null ? null : Number(item.expiresAt);
    if (expiresAt != null && (!Number.isFinite(expiresAt) || expiresAt <= now)) continue;

    const rawThreshold = item.threshold == null ? null : Number(item.threshold);
    const threshold = Number.isFinite(rawThreshold)
      ? Math.max(5, Math.min(300, rawThreshold))
      : null;

    const rule = {
      rideId,
      parkId: Number(item.parkId) || null,
      rideName: String(item.rideName || "Attraction").slice(0, 160),
      reopen: item.reopen !== false,
      threshold,
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : null
    };

    if (rule.reopen || rule.threshold != null) out.push(rule);
  }

  return [...new Map(out.map((rule) => [rule.rideId, rule])).values()];
}

function ruleMatchesRide(rule, ride) {
  if (String(rule.rideId) === String(ride.id)) return true;
  if (Number(rule.parkId) !== Number(ride.parkId)) return false;

  const park = PARKS.get(Number(ride.parkId));
  const catalogRide = park ? findCatalogRide(park, rule.rideName) : null;
  if (catalogRide && catalogRide.key === ride.id) return true;

  return normalizeName(rule.rideName) === normalizeName(ride.name);
}

// Limit upstream concurrency while preserving the deterministic ride order.
async function fetchCurrentRideSnapshot(env) {
  const rides = [];
  let primaryParks = 0;
  let fallbackParks = 0;
  const parks = [...PARKS.entries()];
  for (let start = 0; start < parks.length; start += 2) {
    const snapshots = await Promise.all(parks.slice(start, start + 2).map(async ([parkId, park]) =>
      fetchFreshParkRides(parkId, park, env)
    ));
    for (const snapshot of snapshots) {
      rides.push(...snapshot.rides);
      if (snapshot.primaryAvailable) primaryParks++;
      if (snapshot.fallbackUsed) fallbackParks++;
    }
  }
  return { rides, primaryParks, fallbackParks };
}

// Staging-only: sample state/history without notification evaluation,
// checkpoints, historical backfill or hourly maintenance.
async function runStagingHistoryOnly(env) {
  if (env.STAGING_MODE !== "true" ||
      env.STAGING_ENABLE_CRON !== "true" ||
      env.STAGING_HISTORY_ONLY !== "true") {
    throw new Error("Staging history collection is not explicitly enabled");
  }
  const { rides } = await fetchCurrentRideSnapshot(env);
  await writeCurrentRideSnapshot(env, rides);
  console.log("Staging history-only sample complete", rides.length);
  // An explicit, one-shot staging-only request may now exercise the real
  // durable queue and checkpoint. Ordinary history collection does not.
  if (stagingPushTestReady(env)) await runArmedStagingCronProbe(env);
  try {
    if (stagingLiveProbeReady(env)) await runArmedStagingLiveProbe(env, rides);
  } catch (error) {
    // One-device validation must never interrupt ordinary staging history.
    console.warn("Staging live observation deferred", error?.code || error?.message || "unknown");
  }
}

// Opt-in staging verification of REAL provider snapshots. Ordinary staging
// cron collection still never runs runRideWatch or the global alert pipeline.
// The one-device probe has a separate worker_state checkpoint, and its queue
// runner is restricted to that same endpoint, attraction and alert kind.
async function runArmedStagingLiveProbe(env, rides) {
  if (!stagingLiveProbeReady(env)) return;
  const key = "staging-live-probe";
  const record = await env.DB.prepare(
    "SELECT payload FROM worker_state WHERE state_key=?"
  ).bind(key).first();
  if (!record) return;
  let probe;
  try { probe = JSON.parse(record.payload); } catch { return; }
  if (!["armed", "monitoring", "retry"].includes(probe.status)) return;

  const now = Date.now();
  const save = async (next) => {
    const changed = await env.DB.prepare(
      "UPDATE worker_state SET updated_at=?,payload=? WHERE state_key=? AND payload=?"
    ).bind(Date.now(), JSON.stringify(next), key, record.payload).run();
    return Number(changed?.meta?.changes || 0) === 1;
  };
  if (now >= Number(probe.expiresAt || 0)) {
    await save({ ...probe, status: "expired", completedAt: now });
    return;
  }
  const row = await env.DB.prepare(
    "SELECT endpoint,p256dh,auth,watch_ids FROM subscriptions WHERE endpoint=?"
  ).bind(probe.endpoint).first();
  let saved = [];
  try { saved = JSON.parse(row?.watch_ids || "[]"); } catch {}
  const rules = normalizeRules(saved);
  const rule = rules.find(item => item.rideId === probe.rideId);
  if (!row || !rule || (rule.expiresAt != null && rule.expiresAt <= now) ||
      (probe.kind === "wait" && rule.threshold == null) ||
      (probe.kind === "reopen" && !rule.reopen)) {
    await save({ ...probe, status: "cancelled-watch-changed", completedAt: now });
    return;
  }

  const ride = rides.find(item => item.id === probe.rideId);
  const sourceTime = Date.parse(ride?.lastUpdated || "");
  const fresh = ride && !ride.sourceStale && !ride.sourceMissing &&
    Number.isFinite(sourceTime) && sourceTime <= now + 120000 &&
    now - sourceTime <= LIVE_FRESHNESS_MS;
  const parkRides = rides.filter(item => item.parkId === ride?.parkId);
  const openCount = parkRides.filter(item => item.isOpen && !item.sourceMissing && !item.sourceStale).length;
  const previous = probe.previous;
  const observation = fresh ? {
    isOpen: ride.isOpen, waitTime: ride.waitTime, sourceUpdatedAt: sourceTime,
    updatedAt: now, parkOpenCount: openCount
  } : null;
  const progress = { ...probe, status: "monitoring",
    observations: Number(probe.observations || 0) + 1,
    lastObserved: new Date(now).toISOString(), previous: observation };

  // Real transitions need two fresh, distinct upstream observations in the
  // same operating period. Never manufacture a before/after state.
  if (probe.status !== "retry" && observation && previous &&
      Number(previous.sourceUpdatedAt) < sourceTime &&
      now - Number(previous.updatedAt || 0) <= LIVE_FRESHNESS_MS) {
    const hour = zoneParts(new Date(now), parkTimezone(ride.parkId)).hour;
    const activity = {
      operationalBefore: previous.parkOpenCount >= 3,
      operationalNow: openCount >= 3,
      openingRamp: hour < 11 && openCount - previous.parkOpenCount >= 3
    };
    const alert = evaluateRideTransitionAlert(
      ride, previous, rule, activity, now, env.APP_URL
    );
    if (alert?.kind === probe.kind && ruleMatchesRide(rule, ride)) {
      await ensureNotificationSchema(env);
      await enqueueRideAlerts(env, [{
        endpoint: row.endpoint, rideId: ride.id, kind: alert.kind,
        threshold: alert.threshold,
        payload: {
          ...alert.payload, title: `STAGING LIVE · ${alert.payload.title}`,
          body: `Observed provider change · ${alert.payload.body}`,
          tag: `staging-live-${safeTag(ride.id)}-${alert.kind}`
        }
      }], now);
      progress.status = "retry";
      progress.triggeredAt = new Date(now).toISOString();
    }
  }

  if (progress.status === "retry" || probe.status === "retry") {
    // A queued delivery can be retried without inventing another crossing.
    await ensureNotificationSchema(env);
    const deliveries = await processPendingRideAlerts(env, {
      rides: ride ? [fresh ? ride : { ...ride, sourceStale: true }] : [],
      subscriptions: [{ ...row, rules }],
      matchesRule: ruleMatchesRide,
      isCoolingDown: (endpoint, rideId, kind) => cooldownActive(env, endpoint, rideId, kind),
      send: sendPush,
      only: { endpoint: row.endpoint, rideId: probe.rideId, kind: probe.kind },
      now
    });
    progress.delivery = deliveries;
    const pending = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM pending_ride_alerts WHERE endpoint=? AND ride_key=? AND kind=? AND expires_at>?"
    ).bind(row.endpoint, probe.rideId, probe.kind, now).first();
    progress.status = deliveries.delivered > 0 ? "delivered" :
      Number(pending?.n || 0) > 0 ? "retry" : "not-delivered";
    if (progress.status !== "retry") progress.completedAt = Date.now();
  }
  if (await save(progress)) {
    console.log("Staging live observation", progress.status, probe.kind,
      progress.observations, JSON.stringify(progress.delivery || {}));
  }
}

// One-shot staging scheduled integration drill. All synthetic states are
// confined to this function and a staging-only notification checkpoint; the
// live wait feed, history rows, and production alert scheduler are unchanged.
async function runArmedStagingCronProbe(env) {
  if (env.STAGING_MODE !== "true" || env.STAGING_ENABLE_CRON !== "true" ||
      env.STAGING_HISTORY_ONLY !== "true" || !stagingPushTestReady(env)) return;
  const key = "staging-cron-probe";
  const record = await env.DB.prepare(
    "SELECT payload FROM worker_state WHERE state_key=?"
  ).bind(key).first();
  if (!record) return;

  let probe;
  try { probe = JSON.parse(record.payload); } catch { return; }
  const now = Date.now();
  if (!["armed", "retry"].includes(probe.status)) return;
  if (Number(probe.expiresAt || 0) <= now) {
    await env.DB.prepare(
      "UPDATE worker_state SET updated_at=?,payload=? WHERE state_key=? AND payload=?"
    ).bind(now, JSON.stringify({ ...probe, status: "expired" }), key, record.payload).run();
    return;
  }
  const state = { ...probe, status: "running", attemptedAt: now };
  const lock = await env.DB.prepare(
    "UPDATE worker_state SET updated_at=?,payload=? WHERE state_key=? AND payload=?"
  ).bind(now, JSON.stringify(state), key, record.payload).run();
  if (Number(lock?.meta?.changes || 0) !== 1) return;

  let outcome = "failed";
  let delivery = null;
  try {
    await ensureNotificationSchema(env);
    const row = await env.DB.prepare(
      "SELECT endpoint,p256dh,auth,watch_ids FROM subscriptions WHERE endpoint=?"
    ).bind(probe.endpoint).first();
    const catalog = catalogRideByKey(probe.rideId);
    let stored = [];
    try { stored = JSON.parse(row?.watch_ids || "[]"); } catch {}
    const rules = normalizeRules(stored);
    const rule = rules.find((item) => item.rideId === probe.rideId);
    if (!row || !catalog || !rule ||
        (probe.kind === "wait" && rule.threshold == null) ||
        (probe.kind === "reopen" && !rule.reopen)) {
      outcome = "cancelled-watch-changed";
    } else {
      const ride = {
        id: probe.rideId, parkId: catalog.parkId, name: catalog.name,
        isOpen: true, waitTime: probe.kind === "wait" ? Number(rule.threshold) : 15,
        source: "staging-cron-simulation", sourceStale: false, sourceMissing: false
      };
      const before = {
        isOpen: probe.kind === "wait",
        waitTime: probe.kind === "wait" ? Number(rule.threshold) + 15 : null,
        updatedAt: now - 60000
      };
      const activity = { operationalNow: true, operationalBefore: true, openingRamp: false };
      const alert = evaluateRideTransitionAlert(
        ride, before, rule, activity, now, env.APP_URL
      );
      if (!alert || alert.kind !== probe.kind || !ruleMatchesRide(rule, ride)) {
        throw new Error("Staging probe transition did not match the watch");
      }
      if (probe.status === "armed") {
        await enqueueRideAlerts(env, [{
          endpoint: row.endpoint, rideId: ride.id, kind: alert.kind,
          threshold: alert.threshold,
          payload: {
            ...alert.payload,
            title: `STAGING CRON TEST · ${alert.payload.title}`,
            body: `Simulation only · ${alert.payload.body}`,
            tag: `staging-cron-${safeTag(ride.id)}-${alert.kind}`
          }
        }], now);
        // As in runRideWatch, the checkpoint advances only after queueing.
        // The checkpoint is deliberately separate from ride history.
        await writeCurrentRideSnapshot(env, [ride], true);
      }
      delivery = await processPendingRideAlerts(env, {
        rides: [ride],
        subscriptions: [{ ...row, rules }],
        matchesRule: ruleMatchesRide,
        isCoolingDown: (endpoint, rideId, kind) => cooldownActive(env, endpoint, rideId, kind),
        send: sendPush,
        now
      });
      outcome = delivery.delivered > 0 ? "delivered" :
        delivery.pending > 0 ? "retry" : "not-delivered";
    }
  } catch (error) {
    console.warn("Staging cron probe failed", error?.code || error?.message || "unknown");
    outcome = "failed";
  }

  await env.DB.prepare(
    "UPDATE worker_state SET updated_at=?,payload=? WHERE state_key=? AND payload=?"
  ).bind(Date.now(), JSON.stringify({
    ...state, status: outcome, completedAt: Date.now(),
    delivery: delivery || null
  }), key, JSON.stringify(state)).run();
  console.log("Staging scheduled alert probe", outcome,
    JSON.stringify(delivery || {}));
}

// Resolve official ThemeParks UUIDs independently of the selected live feed.
// Queue-Times numeric IDs MUST NEVER be used for ThemeParks history calls.
// Separate daily cache keys keep staging and production fully isolated.
async function stagingThemeParksRideIds(env) {
  if (env.STAGING_MODE !== "true") throw new Error("Staging-only ride ID resolution");
  return themeParksRideIds(env);
}
async function themeParksRideIds(env) {
  const cacheKey = env.STAGING_MODE === "true"
    ? "staging-themeparks-ride-ids" : "production-themeparks-ride-ids";
  const now = Date.now();
  const cached = await env.DB.prepare(
    "SELECT updated_at,payload FROM worker_state WHERE state_key=?"
  ).bind(cacheKey).first();

  if (cached && now - Number(cached.updated_at || 0) < 24 * 60 * 60 * 1000) {
    let saved = null;
    try { saved = JSON.parse(cached.payload || "{}"); } catch {}
    if (saved?.ids && typeof saved.ids === "object" && !Array.isArray(saved.ids)) {
      const valid = Object.entries(saved.ids).filter(([key, id]) =>
        /^[a-z0-9-]+:[a-z0-9-]+$/i.test(key) &&
        /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(id));
      if (valid.length >= 1) return new Map(valid);
    }
  }

  const ids = new Map();
  const uuid = /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i;
  for (const [parkId, park] of PARKS.entries()) {
    const response = await fetch(
      `https://api.themeparks.wiki/v1/entity/${encodeURIComponent(park.themeParksId)}/children`,
      {
        headers: {
          Accept: "application/json",
          "User-Agent": `ParkPulse/${VERSION}`,
          ...(env.THEMEPARKS_API_KEY ? { "x-api-key": env.THEMEPARKS_API_KEY } : {})
        },
        signal: globalThis.AbortSignal?.timeout(5000),
        redirect: "manual",
        cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": 3600, "400-599": -1 } }
      }
    );
    if (!response.ok) {
      throw new Error(`ThemeParks attraction directory unavailable (park ${parkId}, HTTP ${response.status})`);
    }
    const payload = await response.json();
    if (!Array.isArray(payload?.children)) {
      throw new Error(`ThemeParks attraction directory returned invalid data (park ${parkId})`);
    }

    const best = new Map();
    for (const item of payload.children) {
      if (String(item?.entityType || "").toUpperCase() !== "ATTRACTION" ||
          !uuid.test(String(item?.id || "")) || isSingleRiderName(item?.name)) continue;
      const matched = findCatalogRide(park, item.name);
      if (!matched) continue;
      const score = normalizeName(item.name) === normalizeName(matched.name) ? 2 : 1;
      const previous = best.get(matched.key);
      if (!previous || score > previous.score) {
        best.set(matched.key, { score, id: String(item.id) });
      }
    }
    for (const [rideKey, entry] of best) ids.set(rideKey, entry.id);
  }
  if (!ids.size) {
    throw new Error("ThemeParks ride ID directory matched no tracked attractions");
  }
  await env.DB.prepare(
    `INSERT INTO worker_state(state_key,updated_at,payload)
     VALUES(?,?,?)
     ON CONFLICT(state_key) DO UPDATE SET
       updated_at=excluded.updated_at,payload=excluded.payload`
  ).bind(cacheKey, now, JSON.stringify({ ids: Object.fromEntries(ids) })).run();
  return ids;
}

// Protected, staging-only historical backfill. The public live feed may use
// Queue-Times, but the history endpoint only ever gets a ThemeParks entity UUID.
async function runStagingBaselineBatch(env) {
  if (env.STAGING_MODE !== "true") throw new Error("Staging-only backfill");
  if (!env.THEMEPARKS_API_KEY) {
    return { ok: false, reason: "themeparks-api-key-not-configured" };
  }
  const rows = (await env.DB.prepare(
    "SELECT ride_key,park_id,source_id,name,source,updated_at FROM ride_state_v2"
  ).all()).results || [];
  const now = Date.now();
  const freshRows = rows.filter((row) => PARKS.has(Number(row.park_id)) &&
    now - Number(row.updated_at || 0) <= HISTORY_HEALTH_WINDOW_MS);
  const idMap = freshRows.some((row) => row.source !== "themeparks.wiki")
    ? await stagingThemeParksRideIds(env)
    : new Map();
  const rides = freshRows.map((row) => {
    const directId = row.source === "themeparks.wiki" ? row.source_id : null;
    const sourceId = idMap.get(String(row.ride_key)) || directId;
    return {
      id: String(row.ride_key),
      parkId: Number(row.park_id),
      sourceId: sourceId || null,
      name: String(row.name || row.ride_key),
      source: sourceId ? "themeparks.wiki" : "unavailable",
      sourceStale: !sourceId
    };
  });
  const baseline = await refreshRideBaselines(env, rides, 4);
  const analytics = await getAnalyticsStatus(env);
  return {
    ok: true,
    staging: true,
    polledParks: 0,
    eligibleRides: rides.length,
    mappedRides: rides.filter((ride) => ride.sourceId).length,
    unmappedRides: rides.filter((ride) => !ride.sourceId).length,
    baseline,
    analytics: {
      totalRides: analytics.totalRides,
      baselineRides: analytics.baselineRides,
      pendingRides: analytics.pendingRides,
      errorRides: analytics.errorRides,
      baselineErrors: analytics.baselineErrors
    }
  };
}

async function runManualRefresh(env) {
  await ensureNotificationSchema(env);
  const snapshot = await fetchCurrentRideSnapshot(env);

  await writeCurrentRideSnapshot(env, snapshot.rides);

  const baseline = env.THEMEPARKS_API_KEY
    ? await refreshRideBaselines(env, snapshot.rides)
    : {
        processed: 0,
        refreshed: 0,
        failed: 0,
        reason: "themeparks-api-key-not-configured"
      };

  const analytics = await getAnalyticsStatus(env);

  return {
    ok: true,
    notificationsEvaluated: false,
    parksChecked: PARKS.size,
    ridesUpdated: snapshot.rides.length,
    primaryParks: snapshot.primaryParks,
    fallbackParks: snapshot.fallbackParks,
    baseline,
    analytics,
    refreshedAt: new Date().toISOString()
  };
}

// Shared transition evaluator. Production uses observed snapshots; staging
// can feed explicitly labeled synthetic transitions without touching checkpoints.
function evaluateRideTransitionAlert(ride, before, rule, activity, now, appUrl) {
  if (!before || !rule || !activity || ride.sourceStale || ride.sourceMissing) return null;
  const beforeFresh = now - Number(before.updatedAt || 0) <= LIVE_FRESHNESS_MS;
  const reopened = beforeFresh && !before.isOpen && ride.isOpen &&
    activity.operationalBefore && activity.operationalNow && !activity.openingRamp;
  const name = notificationRideName(ride);
  const parkName = PARKS.get(ride.parkId)?.name;
  if (!parkName) return null;

  if (reopened && rule.reopen) {
    return {
      kind: "reopen",
      threshold: null,
      payload: {
        title: ride.waitTime > 0 ? `${name} reopened • ${ride.waitTime} min` : `${name} reopened`,
        body: parkName,
        url: `${appUrl || "/"}?ride=${encodeURIComponent(ride.id)}`,
        tag: `ride-${safeTag(ride.id)}-reopen`,
        renotify: true
      }
    };
  }
  if (rule.threshold != null && beforeFresh && before.isOpen && ride.isOpen &&
      before.waitTime != null && ride.waitTime != null &&
      Number.isFinite(Number(before.waitTime)) &&
      Number.isFinite(Number(ride.waitTime)) &&
      Number(before.waitTime) > rule.threshold &&
      Number(ride.waitTime) <= rule.threshold) {
    return {
      kind: "wait",
      threshold: rule.threshold,
      payload: {
        title: `${name} • ${ride.waitTime} min`,
        body: `Target ≤${rule.threshold} • ${parkName}`,
        url: `${appUrl || "/"}?ride=${encodeURIComponent(ride.id)}`,
        tag: `ride-${safeTag(ride.id)}-wait`,
        renotify: true
      }
    };
  }
  return null;
}

async function runRideWatch(env) {
  console.log("Alert job: start");
  await ensureNotificationSchema(env);
  const priorRows = await readPriorRideState(env);
  const prior = new Map(priorRows.map((row) => [row.id, row]));

  console.log("Alert job: fetching live rides");
  const { rides: current } = await fetchCurrentRideSnapshot(env);
  console.log("Alert job: evaluating", current.length, "rides");

  const currentByPark = groupByPark(current);
  const priorByPark = groupByPark([...prior.values()]);

  const subscriptions = (await env.DB.prepare(
    "SELECT endpoint,p256dh,auth,watch_ids FROM subscriptions"
  ).all()).results || [];

  const parsedSubs = [];
  // Most watches have stable keys, so avoid checking every subscriber
  // against every ride. Legacy name/ID rules keep their park fallback.
  const watchersByRideKey = new Map();
  const legacyWatchersByPark = new Map();
  for (const row of subscriptions) {
    let raw = [];
    try { raw = JSON.parse(row.watch_ids || "[]"); } catch {}

    const rules = normalizeRules(raw);
    const subscriber = { ...row, rules };
    parsedSubs.push(subscriber);
    for (const rule of rules) {
      const key = String(rule.rideId);
      if (!watchersByRideKey.has(key)) watchersByRideKey.set(key, []);
      watchersByRideKey.get(key).push(subscriber);
      const parkId = Number(rule.parkId);
      const park = PARKS.get(parkId);
      if (park && !(park.rides || []).some((ride) => ride.key === key)) {
        if (!legacyWatchersByPark.has(parkId)) legacyWatchersByPark.set(parkId, []);
        legacyWatchersByPark.get(parkId).push(subscriber);
      }
    }

    // Match the previous value so a concurrent watch edit always wins.
    const normalized = JSON.stringify(rules);
    if (normalized !== row.watch_ids) {
      await env.DB.prepare(
        "UPDATE subscriptions SET watch_ids=?,updated_at=? WHERE endpoint=? AND watch_ids=?"
      ).bind(normalized, Date.now(), row.endpoint, row.watch_ids).run();
    }
  }

  const now = Date.now();
  const alertsToQueue = [];
  const parkActivity = new Map();
  for (const [parkId, rides] of currentByPark) {
    const localHour = zoneParts(new Date(now), parkTimezone(parkId)).hour;
    const nowOpen = rides.filter(item => item.isOpen).length;
    const beforeOpen = (priorByPark.get(parkId) || []).filter(item =>
      item.isOpen && now - Number(item.updatedAt || 0) <= LIVE_FRESHNESS_MS).length;
    parkActivity.set(parkId, { operationalNow: nowOpen >= 3,
      operationalBefore: beforeOpen >= 3, openingRamp: localHour < 11 && nowOpen - beforeOpen >= 3 });
  }

  for (const ride of current) {
    const before = prior.get(ride.id);
    if (before) {
      const activity = parkActivity.get(ride.parkId);
      const candidates = [
        ...(watchersByRideKey.get(String(ride.id)) || []),
        ...(legacyWatchersByPark.get(Number(ride.parkId)) || [])
      ];
      const watchers = [...new Set(candidates)].filter((sub) =>
        sub.rules.some((rule) => ruleMatchesRide(rule, ride))
      );

      for (const watcher of watchers) {
        const rule = watcher.rules.find((candidate) => ruleMatchesRide(candidate, ride));
        if (!rule) continue;

        const alert = evaluateRideTransitionAlert(
          ride, before, rule, activity, now, env.APP_URL
        );
        if (alert) {
          alertsToQueue.push({
            endpoint: watcher.endpoint,
            rideId: ride.id,
            ...alert
          });
        }
      }
    }

  }

  // Persist the transitions BEFORE advancing the ride checkpoint. If D1
  // rejects this insertion, the next cron can rediscover the same transition.
  const queued = await enqueueRideAlerts(env, alertsToQueue, now);
  const deliveries = await processPendingRideAlerts(env, {
    rides: current,
    subscriptions: parsedSubs,
    matchesRule: ruleMatchesRide,
    isCoolingDown: (endpoint, rideKey, kind) => cooldownActive(env, endpoint, rideKey, kind),
    send: sendPush,
    refreshPayload: (pending, ride, rule) => {
      const payload = JSON.parse(pending.payload);
      const shortName = notificationRideName(ride);
      const parkName = PARKS.get(ride.parkId).name;
      if (pending.kind === "wait") {
        payload.title = `${shortName} • ${ride.waitTime} min`;
        payload.body = `Target ≤${rule.threshold} • ${parkName}`;
      } else {
        payload.title = ride.waitTime > 0
          ? `${shortName} reopened • ${ride.waitTime} min`
          : `${shortName} reopened`;
        payload.body = parkName;
      }
      return payload;
    },
    now
  });

  console.log("Alert job: saving history and checkpoint");
  await writeCurrentRideSnapshot(env, current);
  await writeCurrentRideSnapshot(env, current, true);
  await env.DB.prepare(
    `INSERT INTO worker_state(state_key,updated_at,payload)
     VALUES('alert-engine',?,?)
     ON CONFLICT(state_key) DO UPDATE SET
       updated_at=excluded.updated_at,
       payload=excluded.payload`
  ).bind(Date.now(), JSON.stringify({
    checkpointRides: current.length,
    cadenceMinutes: 5,
    delivery: { queued, ...deliveries }
  })).run();
  console.log("Alert job: complete", JSON.stringify({ queued, ...deliveries }));
}

async function runScheduledMaintenance(env) {
  console.log("Maintenance job: start");
  await ensureAlertQueueSchema(env);
  await pruneExpiredRideAlerts(env);
  await env.DB.prepare("DELETE FROM notification_log_v2 WHERE last_sent < ?")
    .bind(Date.now() - 7 * 86400000).run();
  await env.DB.prepare("DELETE FROM ride_history WHERE observed_at < ?")
    .bind(Date.now() - 31 * 86400000).run();
  if (env.THEMEPARKS_API_KEY) {
    const { rides } = await fetchCurrentRideSnapshot(env);
    // Two rides per hour keeps historical computation out of five-minute checks.
    const result = await refreshRideBaselines(env, rides, 2);
    console.log("Maintenance job: baselines", JSON.stringify(result));
  }
  console.log("Maintenance job: complete");
}

function catalogRideByKey(rideKey) {
  for (const [parkId, park] of PARKS) {
    const found = park.rides.find((item) => item.key === rideKey);
    if (found) return { ...found, parkId, parkName: park.name };
  }
  return null;
}

const zoneFormatters = new Map();
function zoneParts(date, timeZone = "America/New_York") {
  let formatter = zoneFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
    });
    // Bound isolate-local cache even if an upstream response supplies new zones.
    if (zoneFormatters.size >= 16) zoneFormatters.clear();
    zoneFormatters.set(timeZone, formatter);
  }
  const out = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== "literal") out[part.type] = Number(part.value);
  }
  return out;
}

function zonedDateToUtc(year, month, day, hour, timeZone = "America/New_York") {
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

function parkDayStartMs(now = new Date(), timeZone = "America/New_York") {
  const p = zoneParts(now, timeZone);
  const date = new Date(Date.UTC(p.year, p.month - 1, p.day));
  if (p.hour < 3) date.setUTCDate(date.getUTCDate() - 1);
  return zonedDateToUtc(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), 3, timeZone);
}

function minutesInZone(ms, timeZone = "America/New_York") {
  const p = zoneParts(new Date(ms), timeZone);
  return p.hour * 60 + p.minute;
}

function circularMinuteDifference(a, b) {
  const raw = Math.abs(a - b);
  return Math.min(raw, 1440 - raw);
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function localDateOffset(days, now = Date.now(), timeZone = "America/New_York") {
  const p = zoneParts(new Date(now), timeZone);
  const date = new Date(Date.UTC(p.year, p.month - 1, p.day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function localDayEndMs(dateString, timeZone = "America/New_York") {
  const [year, month, day] = String(dateString).split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, day));
  next.setUTCDate(next.getUTCDate() + 1);
  return zonedDateToUtc(
    next.getUTCFullYear(),
    next.getUTCMonth() + 1,
    next.getUTCDate(),
    0,
    timeZone
  );
}

function weightedQuantile(weightMap, quantile) {
  const entries = [...weightMap.entries()]
    .map(([value, weight]) => [Number(value), Number(weight)])
    .filter(([value, weight]) => Number.isFinite(value) && Number.isFinite(weight) && weight > 0)
    .sort((a, b) => a[0] - b[0]);

  const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
  if (!total) return null;

  const target = total * quantile;
  let cumulative = 0;
  for (const [value, weight] of entries) {
    cumulative += weight;
    if (cumulative >= target) return Math.round(value);
  }
  return Math.round(entries.at(-1)[0]);
}

function historyStateWait(state) {
  if (String(state?.status || "").toUpperCase() !== "OPERATING") return null;
  const wait = state?.queue?.STANDBY?.waitTime;
  return wait == null || !Number.isFinite(Number(wait)) ? null : Math.max(0, Number(wait));
}

function buildTimeBaselines(historyPayload, fallbackTimezone = "America/New_York") {
  const timezone = historyPayload?.timezone || fallbackTimezone;
  const endMs = localDayEndMs(historyPayload?.range?.to, timezone);
  const states = [];

  if (historyPayload?.opening?.time) states.push(historyPayload.opening);
  for (const row of historyPayload?.history || []) {
    if (row?.time) states.push(row);
  }

  states.sort((a, b) => new Date(a.time).getTime() - new Date(b.time).getTime());

  const slots = new Map();

  for (let index = 0; index < states.length; index++) {
    const state = states[index];
    const wait = historyStateWait(state);
    if (wait == null) continue;

    let cursor = new Date(state.time).getTime();
    const nextTime = index + 1 < states.length
      ? new Date(states[index + 1].time).getTime()
      : endMs;
    const intervalEnd = Math.min(nextTime, endMs);

    if (!Number.isFinite(cursor) || !Number.isFinite(intervalEnd) || intervalEnd <= cursor) continue;

    while (cursor < intervalEnd) {
      const parts = zoneParts(new Date(cursor), timezone);
      const minuteOfDay = parts.hour * 60 + parts.minute;
      const slotMinute = Math.floor(minuteOfDay / 15) * 15;
      const secondsIntoSlot = (parts.minute % 15) * 60 + parts.second;
      const msToNextSlot = Math.max(1000, (15 * 60 - secondsIntoSlot) * 1000);
      const segmentEnd = Math.min(intervalEnd, cursor + msToNextSlot);
      const weightMinutes = (segmentEnd - cursor) / 60000;
      const dayKey = `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;

      let slot = slots.get(slotMinute);
      if (!slot) {
        slot = {
          weights: new Map(),
          totalMinutes: 0,
          weightedSum: 0,
          days: new Set()
        };
        slots.set(slotMinute, slot);
      }

      slot.weights.set(wait, (slot.weights.get(wait) || 0) + weightMinutes);
      slot.totalMinutes += weightMinutes;
      slot.weightedSum += wait * weightMinutes;
      slot.days.add(dayKey);
      cursor = segmentEnd;
    }
  }

  return [...slots.entries()]
    .map(([slotMinute, slot]) => ({
      slotMinute,
      medianWait: weightedQuantile(slot.weights, 0.5),
      p25Wait: weightedQuantile(slot.weights, 0.25),
      p75Wait: weightedQuantile(slot.weights, 0.75),
      meanWait: slot.totalMinutes > 0 ? Math.round(slot.weightedSum / slot.totalMinutes) : null,
      sampleMinutes: Math.round(slot.totalMinutes),
      sampleDays: slot.days.size
    }))
    .filter((row) => row.medianWait != null && row.sampleMinutes > 0)
    .sort((a, b) => a.slotMinute - b.slotMinute);
}

async function requestThemeParksHistory(env, ride, from, to) {
  const url = new URL(`https://api.themeparks.wiki/v1/entity/${encodeURIComponent(ride.sourceId)}/history`);
  url.searchParams.set("from", from);
  url.searchParams.set("to", to);

  const response = await fetch(url.toString(), {
    redirect: "manual", signal: globalThis.AbortSignal?.timeout(12000),
    headers: {
      Accept: "application/json",
      "User-Agent": `ParkPulse/${VERSION}`,
      "x-api-key": env.THEMEPARKS_API_KEY
    }
  });

  const payload = await response.json().catch(() => null);
  return { response, payload };
}

async function fetchThemeParksHistory(env, ride) {
  if (!env.THEMEPARKS_API_KEY || !ride?.sourceId) {
    throw new Error("ThemeParks history requires an authenticated attraction id");
  }

  // ThemeParks' 30-day credential window includes today. Because ParkPulse
  // intentionally builds baselines from completed park days only, the widest
  // default request is the previous 29 completed days.
  const timeZone = parkTimezone(ride.parkId);
  let from = localDateOffset(-29, Date.now(), timeZone);
  const to = localDateOffset(-1, Date.now(), timeZone);

  let { response, payload } = await requestThemeParksHistory(env, ride, from, to);

  // Future-proof the backfill against plan/window changes. ThemeParks returns
  // the exact earliest date this credential may request.
  if (
    !response.ok &&
    payload?.error?.type === "HISTORY_WINDOW_EXCEEDED" &&
    /^\d{4}-\d{2}-\d{2}$/.test(String(payload?.error?.earliestAllowedDate || ""))
  ) {
    const earliestAllowedDate = String(payload.error.earliestAllowedDate);
    if (earliestAllowedDate <= to && earliestAllowedDate !== from) {
      from = earliestAllowedDate;
      ({ response, payload } = await requestThemeParksHistory(env, ride, from, to));
    }
  }

  if (!response.ok) {
    const type = payload?.error?.type || `HTTP_${response.status}`;
    const message = payload?.error?.message || `ThemeParks history returned ${response.status}`;
    const error = new Error(`${type}: ${message}`);
    error.retryAfter = Number(payload?.error?.retryAfter || response.headers.get("Retry-After") || 0);
    throw error;
  }

  if (payload?.entityType === "PARK" || Array.isArray(payload?.entities)) {
    throw new Error("Unexpected park history response for attraction");
  }

  return payload;
}

async function saveRideBaseline(env, ride, rows) {
  if (!rows.length) throw new Error("No standby history was available for this ride");

  const now = Date.now();
  const payload = rows.map((row) => ({
    slotMinute: Number(row.slotMinute),
    medianWait: Number(row.medianWait),
    p25Wait: row.p25Wait == null ? null : Number(row.p25Wait),
    p75Wait: row.p75Wait == null ? null : Number(row.p75Wait),
    meanWait: row.meanWait == null ? null : Number(row.meanWait),
    sampleMinutes: Number(row.sampleMinutes),
    sampleDays: Number(row.sampleDays)
  }));

  await env.DB.batch([
    env.DB.prepare("DELETE FROM ride_baseline WHERE ride_key=?").bind(String(ride.id)),
    env.DB.prepare(
      `INSERT INTO ride_baseline(
         ride_key,slot_minute,median_wait,p25_wait,p75_wait,mean_wait,
         sample_minutes,sample_days,refreshed_at
       )
       SELECT
         ?1,
         CAST(json_extract(value,'$.slotMinute') AS INTEGER),
         CAST(json_extract(value,'$.medianWait') AS INTEGER),
         CAST(json_extract(value,'$.p25Wait') AS INTEGER),
         CAST(json_extract(value,'$.p75Wait') AS INTEGER),
         CAST(json_extract(value,'$.meanWait') AS INTEGER),
         CAST(json_extract(value,'$.sampleMinutes') AS INTEGER),
         CAST(json_extract(value,'$.sampleDays') AS INTEGER),
         ?2
       FROM json_each(?3)`
    ).bind(String(ride.id), now, JSON.stringify(payload)),
    env.DB.prepare(
      `INSERT INTO ride_baseline_meta(ride_key,source_id,status,slot_count,refreshed_at,last_error)
       VALUES(?,?,?,?,?,NULL)
       ON CONFLICT(ride_key) DO UPDATE SET
         source_id=excluded.source_id,
         status=excluded.status,
         slot_count=excluded.slot_count,
         refreshed_at=excluded.refreshed_at,
         last_error=NULL`
    ).bind(String(ride.id), String(ride.sourceId || ""), "ok", rows.length, now)
  ]);
}
async function markBaselineError(env, ride, error) {
  const message = String(error?.message || error || "Unknown baseline error").slice(0, 300);
  await env.DB.prepare(
    `INSERT INTO ride_baseline_meta(ride_key,source_id,status,slot_count,refreshed_at,last_error)
     VALUES(?,?,?,?,?,?)
     ON CONFLICT(ride_key) DO UPDATE SET
       source_id=excluded.source_id,
       status=excluded.status,
       refreshed_at=excluded.refreshed_at,
       last_error=excluded.last_error`
  ).bind(
    String(ride.id),
    String(ride.sourceId || ""),
    "error",
    0,
    Date.now(),
    message
  ).run().catch(() => {});
}

async function refreshRideBaselines(env, currentRides, batchSize = BASELINE_BATCH_SIZE) {
  if (!env.THEMEPARKS_API_KEY) return { processed: 0, refreshed: 0, failed: 0 };

  let metaRows = [];
  try {
    metaRows = (await env.DB.prepare(
      "SELECT ride_key,source_id,status,slot_count,refreshed_at,last_error FROM ride_baseline_meta"
    ).all()).results || [];
  } catch {
    return { processed: 0, refreshed: 0, failed: 0, reason: "schema-not-ready" };
  }

  const meta = new Map(metaRows.map((row) => [String(row.ride_key), row]));
  const now = Date.now();

  // Historical analytics use ThemeParks.wiki's authenticated history API,
  // regardless of which provider won the *live* wait freshness comparison.
  // Never send a Queue-Times numeric ride ID to a ThemeParks history endpoint.
  const uuid = /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i;
  let historyRides = currentRides.map((ride) => {
    if (ride.source === "themeparks.wiki" || ride.sourceStale) return ride;
    const savedId = String(meta.get(String(ride.id))?.source_id || "");
    return uuid.test(savedId)
      ? { ...ride, source: "themeparks.wiki", sourceId: savedId }
      : ride;
  });
  // Lookup is necessary only for fresh, unmapped rides. Once mapped, the
  // durable baseline metadata and daily directory cache avoid repeat calls.
  if (historyRides.some((ride) =>
    ride.source !== "themeparks.wiki" && !ride.sourceStale)) {
    try {
      const ids = await themeParksRideIds(env);
      historyRides = historyRides.map((ride) => {
        if (ride.source === "themeparks.wiki" || ride.sourceStale) return ride;
        const id = String(ids.get(String(ride.id)) || "");
        return uuid.test(id)
          ? { ...ride, source: "themeparks.wiki", sourceId: id }
          : ride;
      });
    } catch (error) {
      // Never disrupt live data refresh or the hourly scheduler because the
      // optional history directory is unavailable. Retry on a future run.
      console.warn("Baseline UUID directory unavailable", error?.message || error);
    }
  }

  const candidates = historyRides
    .filter((ride) => ride.source === "themeparks.wiki" && ride.sourceId && !ride.sourceStale)
    .filter((ride) => {
      const row = meta.get(String(ride.id));
      if (!row) return true;
      if (String(row.source_id || "") !== String(ride.sourceId || "")) return true;
      if (
        row.status === "error" &&
        String(row.last_error || "").startsWith("HISTORY_WINDOW_EXCEEDED:")
      ) return true;

      const age = now - Number(row.refreshed_at || 0);
      return age >= (row.status === "ok" ? BASELINE_REFRESH_MS : BASELINE_RETRY_MS);
    })
    .sort((a, b) => {
      const aMeta = meta.get(String(a.id));
      const bMeta = meta.get(String(b.id));
      return Number(aMeta?.refreshed_at || 0) - Number(bMeta?.refreshed_at || 0);
    })
    .slice(0, batchSize);

  let refreshed = 0;
  let failed = 0;

  for (const ride of candidates) {
    try {
      const payload = await fetchThemeParksHistory(env, ride);
      const rows = buildTimeBaselines(payload, parkTimezone(ride.parkId));
      await saveRideBaseline(env, ride, rows);
      refreshed++;
    } catch (error) {
      failed++;
      console.warn("Ride baseline failed", ride.name, error);
      await markBaselineError(env, ride, error);
      if (Number(error?.retryAfter) > 0) break;
    }
  }

  return { processed: candidates.length, refreshed, failed };
}

async function getAnalyticsStatus(env) {
  const totalRides = [...PARKS.values()].reduce((sum, park) => sum + park.rides.length, 0);
  const now = Date.now();

  try {
    const metaResult = await env.DB.prepare(
      "SELECT ride_key,status,slot_count,refreshed_at,last_error FROM ride_baseline_meta"
    ).all();

    let historyState = null;
    try {
      historyState = await env.DB.prepare(
        "SELECT updated_at,payload FROM worker_state WHERE state_key='history-sampler'"
      ).first();
    } catch {
      // One-release migration fallback: at most ~47 rows instead of scanning ride_history.
      const checkpoint = await env.DB.prepare(
        "SELECT COUNT(*) AS ride_count, MAX(updated_at) AS latest FROM ride_state_v2"
      ).first();
      historyState = checkpoint?.latest
        ? {
            updated_at: Number(checkpoint.latest),
            payload: JSON.stringify({ rides: Number(checkpoint.ride_count || 0) })
          }
        : null;
    }

    const rows = metaResult.results || [];
    const ready = rows.filter((row) => row.status === "ok" && Number(row.slot_count) > 0);
    const errors = rows.filter((row) => row.status === "error");
    const errorGroups = new Map();
    for (const row of errors) {
      const message = String(row.last_error || "Unknown baseline error").slice(0, 300);
      const current = errorGroups.get(message) || { message, count: 0, rides: [] };
      current.count += 1;
      if (current.rides.length < 5) current.rides.push(String(row.ride_key || ""));
      errorGroups.set(message, current);
    }
    const baselineErrors = [...errorGroups.values()]
      .sort((a, b) => b.count - a.count || a.message.localeCompare(b.message))
      .slice(0, 5);

    let historyPayload = {};
    try { historyPayload = JSON.parse(historyState?.payload || "{}"); } catch {}
    const latestHistoryMs = Number(historyState?.updated_at || 0);
    const latestRideCount = Number(historyPayload?.rides || 0);
    const historyCollecting =
      latestRideCount > 0 &&
      latestHistoryMs > 0 &&
      now - latestHistoryMs <= HISTORY_HEALTH_WINDOW_MS;

    return {
      ok: true,
      totalRides,
      baselineRides: ready.length,
      pendingRides: Math.max(0, totalRides - ready.length),
      errorRides: errors.length,
      baselineErrors,
      latestRefresh: ready.length
        ? new Date(Math.max(...ready.map((row) => Number(row.refreshed_at || 0)))).toISOString()
        : null,
      backfillComplete: ready.length >= totalRides,
      themeParksApiKeyConfigured: Boolean(env.THEMEPARKS_API_KEY),
      historyCollecting,
      historyStatus: historyCollecting
        ? "collecting"
        : latestHistoryMs > 0
          ? "stale"
          : "waiting",
      historySamples: null,
      historyRides: latestRideCount,
      recentHistorySamples: latestRideCount,
      recentHistoryRides: latestRideCount,
      latestHistorySample: latestHistoryMs
        ? new Date(latestHistoryMs).toISOString()
        : null,
      historyHealthWindowMinutes: HISTORY_HEALTH_WINDOW_MS / 60000,
      diagnosticsMode: "worker-state"
    };
  } catch {
    return {
      ok: false,
      totalRides,
      baselineRides: 0,
      pendingRides: totalRides,
      errorRides: 0,
      baselineErrors: [],
      latestRefresh: null,
      backfillComplete: false,
      themeParksApiKeyConfigured: Boolean(env.THEMEPARKS_API_KEY),
      historyCollecting: false,
      historyStatus: "unavailable",
      historySamples: null,
      historyRides: 0,
      recentHistorySamples: 0,
      recentHistoryRides: 0,
      latestHistorySample: null,
      historyHealthWindowMinutes: HISTORY_HEALTH_WINDOW_MS / 60000,
      diagnosticsMode: "unavailable",
      reason: "analytics-unavailable"
    };
  }
}

// Return the last actual sample in each bucket, including closed/unknown states.
// No averages masquerading as posted waits, and at most 1,441 points per response.
async function getRideHistory(env, rideKey, range, now = Date.now()) {
  const bucketMinutes = range === "today" ? 5 : range === "7d" ? 15 : 30;
  const catalog = catalogRideByKey(rideKey);
  const timeZone = parkTimezone(catalog?.parkId);
  const start = range === "today" ? parkDayStartMs(new Date(now), timeZone) : now - (range === "7d" ? 7 : 30) * 86400000;
  // SQLite takes the other columns from the row with the sole MAX().
  // (ride_key, observed_at) is unique, so there are no ties. Joining these
  // buckets back to history can rescan the entire range for each sample.
  const rows = await env.DB.prepare(`SELECT wait_time,is_open,MAX(observed_at) AS observed_at
    FROM ride_history WHERE ride_key = ? AND observed_at >= ? AND observed_at <= ?
    GROUP BY CAST(observed_at / ? AS INTEGER)
    ORDER BY observed_at LIMIT 1441`)
    .bind(rideKey, start, now, bucketMinutes * 60000).all();
  return { rideId: rideKey, range, timezone: timeZone, bucketMinutes,
    startAt: new Date(start).toISOString(), endAt: new Date(now).toISOString(),
    points: (rows.results || []).map(row => ({ observedAt: new Date(row.observed_at).toISOString(),
      isOpen: row.is_open === 1, waitTime: row.wait_time == null ? null : Number(row.wait_time) })) };
}

// Search the indexed time ranges near this local minute instead of
// materializing every 5-minute observation for 30 days. Include the
// extra hour across a US daylight-saving change, then check local time
// exactly afterwards (including the repeated hour in November).
function comparisonWindows(now, todayStart, timeZone) {
  const day = 86400000;
  const start = now - 30 * day;
  const minute = Math.floor(now / 60000) * 60000;
  const crossesDST = minutesInZone(start, timeZone) !== minutesInZone(now, timeZone);
  const radius = (crossesDST ? 90 : 30) * 60000;
  const windows = [];
  for (let center = minute; center >= start - radius; center -= day) {
    const from = Math.max(start, center - radius);
    const until = Math.min(todayStart, center + radius + 60000);
    if (from < until) windows.push([from, until]);
  }
  return windows;
}

async function getRideInsights(env, rideKey) {
  const catalog = catalogRideByKey(rideKey);
  const now = Date.now();
  const timeZone = parkTimezone(catalog?.parkId);
  const todayStart = parkDayStartMs(new Date(now), timeZone);
  const currentMinute = minutesInZone(now, timeZone);
  const slotMinute = Math.floor(currentMinute / 15) * 15;

  let todayRows = [];
  let historyRows = [];
  let latest = null;
  let baseline = null;

  try {
    const [todayResult, baselineResult, latestResult] = await Promise.all([
      env.DB.prepare(
        `SELECT wait_time,observed_at FROM ride_history
         WHERE ride_key=? AND observed_at>=? AND is_open=1 AND wait_time IS NOT NULL
         ORDER BY observed_at ASC`
      ).bind(rideKey, todayStart).all(),
      env.DB.prepare(
        `SELECT median_wait,p25_wait,p75_wait,mean_wait,sample_minutes,sample_days,refreshed_at
         FROM ride_baseline WHERE ride_key=? AND slot_minute=?`
      ).bind(rideKey, slotMinute).first(),
      env.DB.prepare(
        `SELECT wait_time,is_open,source,source_updated_at,updated_at
         FROM ride_state_v2 WHERE ride_key=?`
      ).bind(rideKey).first()
    ]);

    todayRows = todayResult.results || [];
    baseline = baselineResult;
    latest = latestResult;

    const baselineReady =
      baseline &&
      Number(baseline.sample_days || 0) >= 5 &&
      Number(baseline.sample_minutes || 0) >= 60;

    // Baseline-ready rides already have the comparison we need. Avoid reading
    // up to 30 days of raw samples on every ride-sheet open.
    if (!baselineReady) {
      const windows = comparisonWindows(now, todayStart, timeZone);
      historyRows = (await env.DB.prepare(
        `SELECT h.wait_time,h.observed_at FROM json_each(?) AS w
         CROSS JOIN ride_history AS h
         WHERE h.ride_key=? AND h.observed_at>=json_extract(w.value,'$[0]')
           AND h.observed_at<json_extract(w.value,'$[1]')
           AND h.is_open=1 AND h.wait_time IS NOT NULL`
      ).bind(JSON.stringify(windows), rideKey).all()).results || [];
    }
  } catch {
    return {
      rideId: rideKey,
      rideName: catalog?.name || "Attraction",
      available: false,
      reason: "history-not-ready"
    };
  }

  const todayValues = todayRows.map((row) => Number(row.wait_time)).filter(Number.isFinite);
  const comparable = historyRows
    .filter((row) => circularMinuteDifference(minutesInZone(Number(row.observed_at), timeZone), currentMinute) <= 30)
    .map((row) => Number(row.wait_time))
    .filter(Number.isFinite);

  const baselineReady =
    baseline &&
    Number(baseline.sample_days || 0) >= 5 &&
    Number(baseline.sample_minutes || 0) >= 60;

  const typicalNow = baselineReady
    ? Number(baseline.median_wait)
    : comparable.length >= 8
      ? median(comparable)
      : null;

  const typicalRange = baselineReady &&
    baseline.p25_wait != null &&
    baseline.p75_wait != null
      ? {
          low: Number(baseline.p25_wait),
          high: Number(baseline.p75_wait)
        }
      : null;

  const currentWait = latest?.is_open === 1 && latest.wait_time != null &&
    isFreshSourceRide({ lastUpdated: latest.source_updated_at }, now)
    ? Number(latest.wait_time) : null;
  const todayLow = todayValues.length >= 2 ? Math.min(...todayValues) : null;
  const todayHigh = todayValues.length >= 2 ? Math.max(...todayValues) : null;

  let comparison = null;
  if (Number.isFinite(currentWait) && Number.isFinite(typicalNow)) {
    const delta = currentWait - typicalNow;
    comparison = {
      delta,
      label: delta <= -15
        ? "Much better than typical"
        : delta <= -5
          ? "Better than typical"
          : delta >= 15
            ? "Busier than typical"
            : delta >= 5
              ? "A little busier than typical"
              : "Typical for this time"
    };
  }

  return {
    rideId: rideKey,
    rideName: catalog?.name || rideKey,
    parkId: catalog?.parkId || null,
    available: Boolean(todayValues.length || typicalNow != null),
    currentWait: Number.isFinite(currentWait) ? currentWait : null,
    todayLow,
    todayHigh,
    typicalNow,
    typicalRange,
    comparison,
    baselineSource: baselineReady ? "themeparks-history" : "parkpulse-samples",
    baselineRefreshedAt: baselineReady && baseline.refreshed_at
      ? new Date(Number(baseline.refreshed_at)).toISOString()
      : null,
    samples: {
      today: todayValues.length,
      comparable: comparable.length,
      history: historyRows.length, // candidate samples in the local-time windows
      baselineDays: baselineReady ? Number(baseline.sample_days || 0) : 0,
      baselineMinutes: baselineReady ? Number(baseline.sample_minutes || 0) : 0
    },
    window: {
      days: 30,
      slotMinutes: 15,
      comparableMinutes: 30
    }
  };
}

async function writeCurrentRideSnapshot(env, rides, notificationCheckpoint = false) {
  const stateTable = notificationCheckpoint ? "notification_ride_state" : "ride_state_v2";
  const now = Date.now();
  const bucket = Math.floor(now / (5 * 60 * 1000)) * (5 * 60 * 1000);

  const stateRows = (rides || []).map((ride) => ({
    id: String(ride.id),
    parkId: Number(ride.parkId),
    sourceId: ride.sourceId || null,
    name: ride.name,
    land: ride.land || "Other",
    isOpen: ride.isOpen ? 1 : 0,
    waitTime: ride.waitTime == null ? null : Number(ride.waitTime),
    source: ride.source || "unknown",
    sourceUpdatedAt: ride.lastUpdated || null
  }));

  const historyRows = (notificationCheckpoint ? [] : rides || [])
    .filter((ride) => !ride.sourceStale && !ride.sourceMissing)
    .map((ride) => ({
      id: String(ride.id),
      parkId: Number(ride.parkId),
      waitTime: ride.waitTime == null ? null : Number(ride.waitTime),
      isOpen: ride.isOpen ? 1 : 0,
      source: ride.source || "unknown"
    }));

  const statements = [];

  if (stateRows.length) {
    statements.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO ${stateTable}(
           ride_key,park_id,source_id,name,land,is_open,wait_time,source,source_updated_at,updated_at
         )
         SELECT
           json_extract(value,'$.id'),
           CAST(json_extract(value,'$.parkId') AS INTEGER),
           json_extract(value,'$.sourceId'),
           json_extract(value,'$.name'),
           json_extract(value,'$.land'),
           CAST(json_extract(value,'$.isOpen') AS INTEGER),
           CAST(json_extract(value,'$.waitTime') AS INTEGER),
           json_extract(value,'$.source'),
           json_extract(value,'$.sourceUpdatedAt'),
           ?1
         FROM json_each(?2)`
      ).bind(now, JSON.stringify(stateRows))
    );
  }

  if (!notificationCheckpoint && historyRows.length) {
    statements.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO ride_history(
           ride_key,park_id,wait_time,is_open,source,observed_at
         )
         SELECT
           json_extract(value,'$.id'),
           CAST(json_extract(value,'$.parkId') AS INTEGER),
           CAST(json_extract(value,'$.waitTime') AS INTEGER),
           CAST(json_extract(value,'$.isOpen') AS INTEGER),
           json_extract(value,'$.source'),
           ?1
         FROM json_each(?2)`
      ).bind(bucket, JSON.stringify(historyRows))
    );
    statements.push(
      env.DB.prepare(
        `INSERT INTO worker_state(state_key,updated_at,payload)
         VALUES('history-sampler',?,?)
         ON CONFLICT(state_key) DO UPDATE SET
           updated_at=excluded.updated_at,
           payload=excluded.payload`
      ).bind(bucket, JSON.stringify({ rides: historyRows.length }))
    );
  }

  if (statements.length) await env.DB.batch(statements);
}

async function ensureNotificationSchema(env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS notification_ride_state (
      ride_key TEXT PRIMARY KEY,
      park_id INTEGER NOT NULL,
      source_id TEXT,
      name TEXT NOT NULL,
      land TEXT,
      is_open INTEGER NOT NULL,
      wait_time INTEGER,
      source TEXT NOT NULL,
      source_updated_at TEXT,
      updated_at INTEGER NOT NULL
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS notification_log_v2 (
      endpoint TEXT NOT NULL,
      ride_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      last_sent INTEGER NOT NULL,
      PRIMARY KEY (endpoint, ride_key, kind)
    )`),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_notification_log_v2_last_sent ON notification_log_v2(last_sent)"),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS worker_state (
      state_key TEXT PRIMARY KEY,
      updated_at INTEGER NOT NULL,
      payload TEXT NOT NULL DEFAULT '{}'
    )`),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_ride_history_observed_at ON ride_history(observed_at)")
  ]);
  await ensureAlertQueueSchema(env);
}

function d1FailureReason(error) {
  const message = String(error?.message || error || "").toLowerCase();
  return /limit|quota|rows? read|exceeded/.test(message)
    ? "d1-read-limit"
    : "d1-unavailable";
}

async function getNotificationHealth(env) {
  try {
    let checkpoint = null;
    try {
      checkpoint = await env.DB.prepare(
        "SELECT updated_at,payload FROM worker_state WHERE state_key='alert-engine'"
      ).first();
    } catch {
      // One-release migration fallback before the next scheduled run creates worker_state.
      const legacy = await env.DB.prepare(
        "SELECT COUNT(*) AS rides, MAX(updated_at) AS latest FROM notification_ride_state"
      ).first();
      if (legacy?.latest) {
        checkpoint = {
          updated_at: Number(legacy.latest),
          payload: JSON.stringify({ checkpointRides: Number(legacy.rides || 0), cadenceMinutes: 5 })
        };
      }
    }

    let payload = {};
    try { payload = JSON.parse(checkpoint?.payload || "{}"); } catch {}
    const latestMs = Number(checkpoint?.updated_at || 0);
    const ageMs = latestMs ? Date.now() - latestMs : null;
    const healthyWindowMs = 15 * 60 * 1000;
    const status = !latestMs
      ? "waiting"
      : !Number(payload.checkpointRides) ? "unavailable"
      : ageMs <= healthyWindowMs
        ? "running"
        : "stale";

    return {
      ready: status === "running",
      status,
      ...(status === "unavailable" ? { reason: "no-fresh-rides" } : {}),
      lastCheck: latestMs ? new Date(latestMs).toISOString() : null,
      checkpointRides: Number(payload?.checkpointRides || 0),
      cadenceMinutes: Number(payload?.cadenceMinutes || 5),
      delivery: payload?.delivery || null,
      source: "worker-state"
    };
  } catch (error) {
    return {
      ready: false,
      status: "unavailable",
      lastCheck: null,
      checkpointRides: 0,
      cadenceMinutes: 5,
      delivery: null,
      reason: d1FailureReason(error)
    };
  }
}

async function readPriorRideState(env) {
  try {
    const rows = (await env.DB.prepare(
      `SELECT ride_key,park_id,source_id,name,land,is_open,wait_time,source,source_updated_at,updated_at
       FROM notification_ride_state`
    ).all()).results || [];

    return rows.map((row) => ({
      id: String(row.ride_key),
      parkId: Number(row.park_id),
      sourceId: row.source_id ? String(row.source_id) : null,
      name: String(row.name || "Attraction"),
      land: String(row.land || "Other"),
      isOpen: Boolean(row.is_open),
      waitTime: row.wait_time == null ? null : Number(row.wait_time),
      source: String(row.source || "unknown"),
      lastUpdated: row.source_updated_at || null,
      updatedAt: Number(row.updated_at || 0)
    }));
  } catch (error) {
    throw new Error("Notification checkpoint unavailable. Apply worker/schema.sql before deploying.", { cause: error });
  }
}

async function cooldownActive(env, endpoint, rideKey, kind) {
  // Fail closed on D1 errors. Silently ignoring a failed cooldown read can
  // duplicate notifications when the Worker is unhealthy.
  const row = await env.DB.prepare(
    "SELECT last_sent FROM notification_log_v2 WHERE endpoint=? AND ride_key=? AND kind=?"
  ).bind(endpoint, String(rideKey), kind).first();
  return Boolean(row && Date.now() - Number(row.last_sent) < NOTIFICATION_COOLDOWN_MS);
}

function groupByPark(rides) {
  const map = new Map();
  for (const item of rides) {
    if (!map.has(item.parkId)) map.set(item.parkId, []);
    map.get(item.parkId).push(item);
  }
  return map;
}

function safeTag(value) {
  return String(value).replace(/[^a-z0-9_-]+/gi, "-").slice(0, 80);
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = !env.APP_ORIGIN || origin === env.APP_ORIGIN;

  return {
    "Access-Control-Allow-Origin": allowed && origin ? origin : env.APP_ORIGIN || "*",
    "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      ...headers,
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

async function sendPush(row, data, env) {
  if (!env.VAPID_SUBJECT || !env.VAPID_SERVER_PUBLIC_KEY || !env.VAPID_SERVER_PRIVATE_KEY) {
    const error = new Error("Push server configuration is incomplete");
    error.code = "PUSH_CONFIG_MISSING";
    throw error;
  }

  // Also protect scheduled sends for rows saved by older Workers.
  if (!supportedPushEndpoint(row.endpoint)) {
    throw Object.assign(new Error("Unsupported push service"), { code: "UNSUPPORTED_PUSH_SERVICE" });
  }
  const subscription = {
    endpoint: row.endpoint,
    keys: {
      p256dh: row.p256dh,
      auth: row.auth
    }
  };

  const vapidDetails = {
    subject: env.VAPID_SUBJECT,
    publicKey: env.VAPID_SERVER_PUBLIC_KEY,
    privateKey: env.VAPID_SERVER_PRIVATE_KEY
  };

  try {
    // The pinned Workers runtime supports manual redirects. Reject every
    // non-2xx status below without following a different location.
    const details = await generateRequestDetails(
      subscription,
      JSON.stringify(data),
      {
        vapidDetails,
        TTL: 300,
        urgency: "high"
      }
    );
    const response = await fetch(details.endpoint, {
      method: details.method, headers: details.headers, body: details.body,
      redirect: "manual", signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) {
      throw Object.assign(new Error("Push rejected"), { statusCode: response.status, body: await response.text().catch(() => "") });
    }
    await response.body?.cancel().catch(() => {});
    return true;
  } catch (cause) {
    const status = Number(cause?.statusCode || cause?.status || 0);
    if (status === 404 || status === 410) return false;

    let reason = null;
    try {
      const body = typeof cause?.body === "string"
        ? JSON.parse(cause.body)
        : cause?.body;
      if (body && typeof body.reason === "string") {
        reason = body.reason.slice(0, 80);
      }
    } catch {}

    const error = new Error(status ? `Push service returned ${status}` : "Push send failed");
    error.code = "PUSH_SEND_FAILED";
    if (status) error.pushStatus = status;
    if (reason) error.pushReason = reason;
    throw error;
  }
}
