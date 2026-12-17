// Run after Wrangler's dry run. This local binding has no remote database,
// deployment credentials, or production endpoints. Intercept all outbound I/O.
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { readFileSync } from "node:fs";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import assert from "node:assert/strict";

function pair() {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve:"prime256v1" });
  const { x, y, d } = privateKey.export({format:"jwk"});
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(x,"base64url"), Buffer.from(y,"base64url")]);
  return { key: raw.toString("base64url"), d };
}
const config = readFileSync("wrangler.toml", "utf8");
const compatibilityDate = config.match(/^compatibility_date\s*=\s*"([^"]+)"/m)?.[1];
assert.ok(compatibilityDate);
const server = pair();
const endpoint = "https://web.push.apple.com/test-only";
const subscription = {
  endpoint, keys: { p256dh: pair().key, auth: randomBytes(16).toString("base64url") }
};
const bindings = {
  APP_ORIGIN:"https://app.example", APP_URL:"https://app.example/",
  VAPID_SUBJECT:"https://app.example/", VAPID_SERVER_PUBLIC_KEY:server.key,
  VAPID_SERVER_PRIVATE_KEY:server.d
};
let pushes = 0;
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true, scriptPath: "dry-run/index.js", compatibilityDate,
  d1Databases: ["DB"], bindings,
  outboundService: async request => {
    const url = new URL(request.url);
    if (url.href === endpoint) {
      pushes++;
      assert.equal(request.headers.get("Content-Encoding"), "aes128gcm");
      assert.match(request.headers.get("Authorization"), /^vapid /);
      return new Response(null, {status:201});
    }
    if (url.hostname === "api.themeparks.wiki") return Response.json({liveData:[]});
    if (url.hostname === "queue-times.com") {
      return Response.json({rides:[{id:1, name:"Space Mountain", is_open:true,
        wait_time:25, last_updated:new Date().toISOString()}]});
    }
    throw Error("Unexpected outbound request");
  }
}));
try {
  const db = await mf.getD1Database("DB");
  const statements = readFileSync("schema.sql","utf8").replace(/--[^\n]*/g,"")
    .split(";").map(s=>s.trim()).filter(Boolean);
  await db.batch(statements.map(s=>db.prepare(s)));
  async function check(path, code, method = "GET") {
    const response = await mf.dispatchFetch("https://api.example"+path, {
      method, headers:{"Content-Type":"application/json", Origin:bindings.APP_ORIGIN},
      body: method === "GET" ? undefined : JSON.stringify({
        subscription, rules:[{rideId:"mk:space-mountain", threshold:30}]
      })
    });
    const result = await response.json();
    assert.equal(response.status, code, method+" "+path+" "+(result.code || ""));
    return result;
  }
  await check("/subscriptions",200,"POST");
  await check("/subscriptions/test",200,"POST");
  await check("/subscriptions/test",429,"POST");
  assert.equal(pushes,1);
  await check("/subscriptions",200,"DELETE");
  const park = await check("/api/park/6",200);
  assert.equal(park.rides.length,21);
  assert.equal(park.rides.find(r=>r.id==="mk:space-mountain").waitTime,25);
  await check("/api/ride/mk:space-mountain/insights",200);
  // Use complete buckets in the past so collection timing cannot change the result.
  const start = Math.floor(Date.now()/1800000)*1800000 - 3600000;
  const key = "epcot:cosmic-rewind";
  const sample = db.prepare("INSERT INTO ride_history (ride_key,park_id,wait_time,is_open,source,observed_at) VALUES (?,5,?,?,'test',?)");
  await db.batch([
    sample.bind(key,75,1,start),
    sample.bind(key,45,1,start+300000),
    sample.bind(key,null,0,start+1800000),
    sample.bind("epcot:other",90,1,start+300000)
  ]);
  for (const range of ["7d","30d"]) {
    const history = await check("/api/ride/epcot%3Acosmic-rewind/history?range="+range,200);
    assert.equal(history.rideId,key);
    assert.equal(history.range,range);
    assert.deepEqual(history.points.map(p=>[p.waitTime,p.isOpen]),[[45,true],[null,false]]);
  }
  console.log("PASS: D1 history buckets retain the most recent sample and closures");
  await check("/health",200);
  console.log("PASS: bundled Worker, local D1, encrypted push, cooldown, unsubscribe, fallback feed");
} finally {
  await mf.dispose();
}
