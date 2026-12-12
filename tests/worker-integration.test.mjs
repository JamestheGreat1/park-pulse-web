import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../worker/src/index.js";

// Run the actual Worker and schema. Only the Cloudflare binding and outbound
// network are simulated. Never contact a push service or use live credentials.
function fixture(t) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec(readFileSync(new URL("../worker/schema.sql", import.meta.url), "utf8"));
  const queries = [];
  function prepare(query, args = []) {
    const execute = operation => {
      queries.push({ query, args });
      const values = [];
      const text = query.replace(/\?(\d*)/g, (_, index) => {
        values.push(args[index ? Number(index) - 1 : values.length]);
        return "?";
      });
      return sql.prepare(text)[operation](...values);
    };
    return {
      bind: (...values) => prepare(query, values),
      run: () => ({ meta: execute("run") }),
      all: () => ({ results: execute("all") }),
      first: () => execute("get") || null
    };
  }
  const env = {
    APP_ORIGIN: "https://app.example", APP_URL: "https://app.example/",
    DB: {
      prepare, batch(statements) {
        sql.exec("BEGIN");
        try {
          const results = statements.map(statement => statement.run());
          sql.exec("COMMIT");
          return results;
        } catch (error) { sql.exec("ROLLBACK"); throw error; }
      }
    }
  };
  const request = (path, body, { method = body === undefined ? "GET" : "POST", headers = {} } = {}) =>
    worker.fetch(new Request("https://api.example" + path, {
      method, headers: { Origin: env.APP_ORIGIN, "Content-Type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body)
    }), env);
  return { sql, queries, env, request };
}

async function keys() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const p256dh = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url");
  const auth = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
  return { p256dh, auth, d: (await crypto.subtle.exportKey("jwk", pair.privateKey)).d };
}
async function subscription(host = "web.push.apple.com") {
  const { p256dh, auth } = await keys();
  return { endpoint: "https://" + host + "/test-only", keys: { p256dh, auth } };
}
async function configurePush(env) {
  const server = await keys();
  env.VAPID_SERVER_PUBLIC_KEY = server.p256dh;
  env.VAPID_SERVER_PRIVATE_KEY = server.d;
  env.VAPID_SUBJECT = env.APP_URL;
}

test("subscription writes reject invalid input before any D1 work", async t => {
  const { request, queries } = fixture(t);
  const sub = await subscription();
  const save = (subscription, rules = [], headers) => request("/subscriptions", { subscription, rules }, { headers });
  assert.equal((await save(sub, [], { Origin: "https://other.example" })).status, 403);
  assert.equal((await save(sub, [], { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await request("/subscriptions", "{")).status, 400);
  assert.equal((await request("/subscriptions", " ".repeat(131073))).status, 413);
  assert.equal((await save(sub, Array(129).fill("ride"))).status, 400);
  assert.equal((await save({ ...sub, endpoint: "https://unknown.example/path" })).status, 400);
  assert.equal((await save({ ...sub, keys: { ...sub.keys, p256dh: "B" + "A".repeat(86) } })).status, 400);
  assert.equal(queries.length, 0);
  for (const host of ["web.push.apple.com", "fcm.googleapis.com", "updates.push.services.mozilla.com", "wns.notify.windows.com"]) {
    assert.equal((await save(await subscription(host))).status, 200);
  }
});

test("matching device keys are required for replacements, tests and removal, including queued alerts", async t => {
  const { request, sql } = fixture(t);
  const sub = await subscription();
  const other = await subscription();
  const rules = Array.from({ length: 101 }, (_, i) => ({ rideId: "ride-" + i, threshold: 20 }));
  assert.equal((await request("/subscriptions/test", { subscription: sub })).status, 403);
  const registered = await request("/subscriptions", { subscription: sub, rules });
  assert.equal((await registered.json()).watched, 101);
  assert.equal((await request("/subscriptions", { subscription: other, rules: [] })).status, 403);
  assert.equal((await request("/subscriptions/test", { subscription: other })).status, 403);
  assert.equal(JSON.parse(sql.prepare("SELECT watch_ids FROM subscriptions").get().watch_ids).length, 101);
  sql.prepare("INSERT INTO notification_log_v2 VALUES(?,'r','wait',1)").run(sub.endpoint);
  sql.prepare("INSERT INTO pending_ride_alerts VALUES(?,'r','wait','{}',5,0,1,0,0,NULL)").run(sub.endpoint);
  const remove = body => request("/subscriptions", body, { method: "DELETE" });
  assert.equal((await remove({ endpoint: sub.endpoint })).status, 400);
  assert.equal((await remove({ subscription: other })).status, 403);
  for (const table of ["subscriptions","pending_ride_alerts","notification_log_v2"]) {
    assert.equal(sql.prepare("SELECT COUNT(*) n FROM " + table).get().n, 1);
  }
  assert.equal((await remove({ subscription: sub })).status, 200);
  for (const table of ["subscriptions","pending_ride_alerts","notification_log_v2"]) {
    assert.equal(sql.prepare("SELECT COUNT(*) n FROM " + table).get().n, 0);
  }
});

test("device tests encrypt once per minute, even on simultaneous taps", async t => {
  const { env, request } = fixture(t);
  await configurePush(env);
  const sub = await subscription("fcm.googleapis.com");
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, options });
    return new Response(null, { status: 201 });
  });
  await request("/subscriptions", { subscription: sub, rules: [] });
  const send = () => request("/subscriptions/test", { subscription: sub });
  const responses = await Promise.all([send(), send()]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 429]);
  assert.equal(calls.length, 1);
  const { url, options } = calls[0];
  assert.equal(url, sub.endpoint);
  assert.equal(options.redirect, "manual");
  assert.ok(options.signal);
  assert.equal(options.headers["Content-Encoding"], "aes128gcm");
  assert.equal(options.headers.TTL, "300");
  assert.match(options.headers.Authorization, /^vapid /);
  assert.ok(!Buffer.from(options.body).includes("ParkPulse test"));
});

test("scheduled threshold crossing retries a rejected push with no duplicate history or follow-up", async t => {
  const { env, request, sql } = fixture(t);
  await configurePush(env);
  const sub = await subscription();
  t.mock.method(Date, "now", () => Date.parse("2026-12-12T16:30:00Z"));
  const rule = { rideId: "mk:space-mountain", threshold: 30, parkId: 6, reopen: false };
  await request("/subscriptions", { subscription: sub, rules: [rule] });
  let waitTime = 50, sends = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === sub.endpoint) return new Response(null, { status: ++sends === 1 ? 503 : 201 });
    if (url.includes("themeparks.wiki")) return Response.json({ liveData: [] });
    return Response.json({ rides: url.includes("/parks/6/") ? [{
      name: "Space Mountain", id: 1, is_open: true, wait_time: waitTime, last_updated: new Date(Date.now()).toISOString()
    }] : [] });
  });
  async function tick() {
    let job;
    await worker.scheduled({ cron: "*/5 * * * *" }, env, { waitUntil(p) { job = p; } });
    await job;
    return (await (await request("/health")).json()).notificationEngine;
  }
  assert.equal((await tick()).checkpointRides, 1);
  assert.equal(sends, 0);
  waitTime = 25;
  assert.equal((await tick()).delivery.failed, 1);
  assert.equal(sends, 1);
  sql.exec("UPDATE pending_ride_alerts SET next_attempt_at=0");
  assert.equal((await tick()).delivery.retried, 1);
  assert.equal((await tick()).delivery.pending, 0);
  assert.equal(sends, 2);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM notification_log_v2").get().n, 1);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM ride_history").get().n, 1);
});

test("analytics fallback matches a full month scan with indexed windows through DST", async t => {
  const { sql, queries, request } = fixture(t);
  const id = "mk:space-mountain";
  for (const date of ["2026-03-16T05:05:00Z", "2026-11-10T06:05:00Z", "2026-12-12T17:00:00Z"]) {
    const now = Date.parse(date);
    const clock = t.mock.method(Date, "now", () => now);
    const start = now - 30 * 86400000;
    sql.exec("DELETE FROM ride_history");
    const insert = sql.prepare("INSERT INTO ride_history VALUES(?,6,?,1,'fixture',?)");
    const format = new Intl.DateTimeFormat("en-US", { timeZone:"America/New_York", hourCycle:"h23", hour:"2-digit", minute:"2-digit" });
    const minute = value => {
      const [h,m] = format.format(value).split(":").map(Number);
      return h * 60 + m;
    };
    const current = minute(now);
    const cutoff = now - ((current - 180 + 1440) % 1440) * 60000;
    const reference = [];
    for (let time = start; time < now; time += 300000) {
      const wait = (time / 300000) % 80;
      insert.run(id, wait, time);
      const delta = Math.abs(minute(time) - current);
      if (time < cutoff && Math.min(delta, 1440 - delta) <= 30) reference.push(wait);
    }
    reference.sort((a,b) => a-b);
    const result = await (await request("/api/ride/" + id + "/insights")).json();
    assert.equal(result.samples.comparable, reference.length);
    const middle = Math.floor(reference.length / 2);
    assert.equal(result.typicalNow, Math.round((reference[middle] + reference[Math.floor((reference.length - 1) / 2)]) / 2));
    const query = queries.findLast(q => q.query.includes("CROSS JOIN ride_history"));
    const plan = sql.prepare("EXPLAIN QUERY PLAN " + query.query).all(...query.args);
    assert(plan.some(row => /SEARCH h USING INDEX .*ride_key=.*observed_at/.test(row.detail)));
    assert(result.samples.history < 1200);
    clock.mock.restore();
  }
});

test("a fresh cron timestamp with zero fresh rides reports an unavailable engine", async t => {
  const { request, sql } = fixture(t);
  sql.prepare("INSERT INTO worker_state VALUES('alert-engine',?,?)")
    .run(Date.now(),JSON.stringify({checkpointRides:0}));
  const health = await (await request("/health")).json();
  assert.equal(health.notificationEngine.ready,false);
  assert.equal(health.notificationEngine.reason,"no-fresh-rides");
});

test("admin refresh stays closed without the configured credential and baseline writes stay isolated", async t => {
  const {request, env, queries} = fixture(t);
  assert.equal((await request("/api/admin/refresh",{})).status,503);
  env.REFRESH_ADMIN_TOKEN = "local-only-fixture";
  assert.equal((await request("/api/admin/refresh",{})).status,401);
  assert.equal((await request("/api/admin/baselines",{})).status,404);
  assert.equal(queries.length,0);
});
