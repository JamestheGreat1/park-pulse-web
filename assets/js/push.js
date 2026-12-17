import { workerBase } from "./api.js?v=2.2.3";

function base64ToBytes(value) {
  const padded = value.padEnd(value.length + (4 - value.length % 4) % 4, "=").replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}
function bytesToBase64Url(value) {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value || []);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
const REQUEST_TIMEOUT_MS = 12000;
function bounded(promise, message = "Notification service took too long. Try again.") {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), REQUEST_TIMEOUT_MS);
  })]).finally(() => clearTimeout(timer));
}
async function request(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const data = await response.json().catch(error => {
      if (response.ok) throw error;
      return {};
    });
    return { ok: response.ok, status: response.status, json: async () => data };
  } finally { clearTimeout(timer); }
}
async function vapidPublicKey() {
  if (!workerBase) throw new Error("ParkPulse backend is unavailable.");
  const response = await request(`${workerBase}/vapid-key`, { cache: "no-store" });
  if (!response.ok) throw new Error("Couldn't load notification key.");
  const data = await response.json();
  if (!data?.publicKey) throw new Error("Notification key is unavailable.");
  return String(data.publicKey).replace(/=+$/g, "");
}
function subscriptionVapidKey(subscription) {
  const key = subscription?.options?.applicationServerKey;
  return key ? bytesToBase64Url(key) : null;
}
export function pushSupported(){return Boolean(workerBase&&"serviceWorker" in navigator&&"PushManager" in window&&"Notification" in window);}
export async function registration(){if(!("serviceWorker" in navigator))return null;return bounded(navigator.serviceWorker.ready);}
export async function currentSubscription({ checkKey = true } = {}){
  if(!pushSupported()) return null;
  const reg=await registration();
  if(!reg||Notification.permission!=="granted") return null;

  let sub=await bounded(reg.pushManager.getSubscription());
  if(!sub) return null;

  if(checkKey){
    const currentKey=await vapidPublicKey();
    const subscribedKey=subscriptionVapidKey(sub);
    if(subscribedKey&&subscribedKey!==currentKey){
      await bounded(sub.unsubscribe());
      sub=null;
      sub=await bounded(reg.pushManager.subscribe({
        userVisibleOnly:true,
        applicationServerKey:base64ToBytes(currentKey)
      }));
    }
  }

  return sub;
}
export async function enablePush(){
  if(!pushSupported())throw new Error("Push notifications aren't supported on this device.");
  if(Notification.permission==="denied")throw new Error("Notifications are blocked in browser or system settings.");
  const permission=Notification.permission==="granted"?"granted":await Notification.requestPermission();
  if(permission!=="granted")throw new Error("Notifications weren’t allowed. If you’re on iPhone or iPad, open the installed ParkPulse app and try again.");

  const reg=await registration();
  const currentKey=await vapidPublicKey();
  let sub=await bounded(reg.pushManager.getSubscription());

  if(sub){
    const subscribedKey=subscriptionVapidKey(sub);
    if(subscribedKey && subscribedKey!==currentKey){
      await bounded(sub.unsubscribe());
      sub=null;
    }
  }

  if(!sub){
    sub=await bounded(reg.pushManager.subscribe({
      userVisibleOnly:true,
      applicationServerKey:base64ToBytes(currentKey)
    }));
  }

  return sub;
}
export async function syncRules(rules, subscription = null){
  if(!workerBase||!("serviceWorker" in navigator))return{synced:false,reason:"backend"};
  const sub=subscription || await currentSubscription();if(!sub)return{synced:false,reason:"subscription"};
  const payload={subscription:sub.toJSON(),watchIds:rules.map((r)=>r.rideId),rules};
  const response=await request(`${workerBase}/subscriptions`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
  if(!response.ok)throw new Error("Couldn't sync ride alerts.");
  const result = await response.json();
  if (result.ok !== true || result.watched !== rules.length) throw new Error("Watch list not fully synced.");
  return { synced: true, endpoint: sub.endpoint };
}
export async function disablePush(){
  const reg=await registration();
  const sub=await bounded(reg?.pushManager?.getSubscription());if(!sub)return;
  if(workerBase)await request(`${workerBase}/subscriptions`,{method:"DELETE",headers:{"Content-Type":"application/json"},body:JSON.stringify({endpoint:sub.endpoint, subscription:sub.toJSON()})}).catch(()=>{});
  if (!await bounded(sub.unsubscribe()) && await bounded(reg.pushManager.getSubscription())) {
    throw new Error("Notification subscription still active.");
  }
}


export async function backendHealth(){
  if(!workerBase) return {ok:false,reason:"backend"};
  try{
    const response=await request(`${workerBase}/health`,{cache:"no-store"});
    if(!response.ok) return {ok:false,status:response.status};
    const data = await response.json();
    return data;
  }catch{
    return {ok:false,reason:"network"};
  }
}

export async function sendTestPush(){
  const sub=await currentSubscription();
  if(!sub) throw new Error("Enable notifications first.");

  const response=await request(`${workerBase}/subscriptions/test`,{
    method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({subscription:sub.toJSON()})
  });

  const result=await response.json().catch(()=>({}));

  if(!response.ok){
    if(response.status===410||result.code==="SUBSCRIPTION_EXPIRED"){
      throw new Error("This notification subscription expired. Disable and re-enable notifications.");
    }
    if(result.code==="PUSH_CONFIG_MISSING"){
      throw new Error("ParkPulse push keys are missing on the Worker.");
    }
    if(result.code==="PUSH_PROVIDER_REJECTED"){
      const reason=result.pushReason? ` · ${result.pushReason}` : "";
      throw new Error(`Push service rejected the request${result.pushStatus?` (${result.pushStatus})`:""}${reason}.`);
    }
    if(response.status===429||result.code==="TEST_COOLDOWN") {
      throw new Error("Test already sent! Try again in a minute.");
    }
    throw new Error(`Push test failed${response.status?` (${response.status})`:""}.`);
  }

  return result;
}


// Staging only: simulate the same wait/reopening transition evaluator used by
// the live alert engine. No live attraction status is modified.
export async function simulateStagingRideAlert(kind, rideId) {
  if (!["wait", "reopen"].includes(kind) || !rideId) {
    throw new Error("Choose a watched attraction to test.");
  }
  const sub = await currentSubscription();
  if (!sub) throw new Error("Enable notifications on this device first.");
  const response = await request(`${workerBase}/subscriptions/test-alert`, {
    method: "POST",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify({ subscription: sub.toJSON(), kind, rideId })
  });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 429 || result.code === "TEST_COOLDOWN") {
      throw new Error("Test already sent! Try again in a minute.");
    }
    if (result.code === "TEST_WATCH_REQUIRED") {
      throw new Error("Add a matching watch with this alert type enabled first.");
    }
    if (result.code === "NOT_REGISTERED") {
      throw new Error("Your watches aren't synced yet. Reopen Settings and try again.");
    }
    throw new Error(`Simulated alert failed (${response.status}).`);
  }
  return result;
}


// One-shot staging cron integration test. The registered watch is required,
// and the Worker sends at most one labeled push on a future scheduled tick.
export async function armStagingCronProbe(kind, rideId) {
  if (!["wait","reopen"].includes(kind) || !rideId) {
    throw new Error("Watch an attraction before arming this test.");
  }
  const subscription = await currentSubscription();
  if (!subscription) throw new Error("Enable staging notifications first.");
  const response = await request(`${workerBase}/subscriptions/cron-probe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      subscription: subscription.toJSON(), kind, rideId, confirm: true
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (result.code === "PROBE_ACTIVE") {
      throw new Error("A scheduled test is already armed.");
    }
    if (result.code === "TEST_COOLDOWN") {
      throw new Error("Try arming another scheduled test in two minutes.");
    }
    if (result.code === "TEST_WATCH_REQUIRED") {
      throw new Error("Save a matching watch first, then try again.");
    }
    throw new Error(result.error || `Scheduled test failed (${response.status}).`);
  }
  return result;
}


// Staging-only real feed validation. No simulated wait/closed states are sent.
// The Worker observes one ride for this device during normal history cron.
export async function armStagingLiveProbe(kind, rideId) {
  if (!["wait", "reopen"].includes(kind) || !rideId)
    throw new Error("Choose a watched attraction and one alert type.");
  const subscription = await currentSubscription();
  if (!subscription) throw new Error("Enable staging notifications first.");
  const response = await request(`${workerBase}/subscriptions/live-probe`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      subscription: subscription.toJSON(), kind, rideId, confirm: true
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `Live observation failed (${response.status}).`);
  return result;
}

export async function stagingLiveProbeStatus() {
  const subscription = await currentSubscription();
  if (!subscription) throw new Error("Enable staging notifications first.");
  const response = await request(`${workerBase}/subscriptions/live-probe/status`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ subscription: subscription.toJSON() })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `Couldn't check live observation (${response.status}).`);
  return result;
}
