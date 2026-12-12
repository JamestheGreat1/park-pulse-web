import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const worker = fs.readFileSync(new URL('../worker/src/index.js', import.meta.url), 'utf8');
const VERSION = JSON.parse(fs.readFileSync(new URL('../version.json', import.meta.url), 'utf8')).version;
function legacyStoreHarnessCode() {
  // Historical VM tests evaluate the store without the ESM module loader.
  // Provide the currently enabled WDW catalog so migration logic executes.
  const code = fs.readFileSync(new URL('../assets/js/store.js', import.meta.url), 'utf8');
  return code.replace(/^import .*;\n/, `const PARKS = [{id:6,resortId:"wdw"},{id:5,resortId:"wdw"},{id:7,resortId:"wdw"},{id:8,resortId:"wdw"}];
const RESORTS = [{id:"wdw",enabled:true}];
const parksForResort = id => PARKS.filter(park => park.resortId === id);
const resortForPark = id => RESORTS.find(resort => resort.id === PARKS.find(park => park.id === Number(id))?.resortId);
`).replaceAll('export ', '');
}
function section(start, end) { return worker.slice(worker.indexOf(start), worker.indexOf(end)); }
const watcher = section('function evaluateRideTransitionAlert(', 'function catalogRideByKey(');
async function evaluate(beforeWait, currentWait) {
  const ride = { id: 'mk:test', parkId: 6, isOpen: true, waitTime: currentWait };
  const sent = [];
  const checkpoints = [];
  const sub = { endpoint: 'test', watch_ids: JSON.stringify([{ rideId: ride.id, threshold: 40, reopen: false }]) };
  const context = vm.createContext({
    Date, Intl, Map, JSON, Number, console, LIVE_FRESHNESS_MS: 1200000,
    PARKS: new Map([[6, { name: 'Magic Kingdom' }]]),
    parkTimezone: () => 'America/New_York', zoneParts: () => ({ hour: 14 }),
    ensureNotificationSchema: async () => {},
    readPriorRideState: async () => [{ ...ride, waitTime: beforeWait, updatedAt: Date.now() }],
    fetchCurrentRideSnapshot: async () => ({ rides: [ride] }),
    groupByPark: rows => new Map([[6, rows]]), normalizeRules: x => x,
    ruleMatchesRide: () => true, notificationRideName: () => 'Test', safeTag: x => x,
    cooldownActive: async () => false, sendPush: async (_, payload) => { sent.push(payload); return true; },
    enqueueRideAlerts: async (_, alerts) => { context.pending = alerts; return alerts.length; },
    processPendingRideAlerts: async () => {
      for (const alert of context.pending || []) sent.push(alert.payload);
      return { delivered: (context.pending || []).length, retried: 0, failed: 0, discarded: 0, pending: 0 };
    },
    writeCurrentRideSnapshot: async (_, rows, checkpoint = false) => checkpoints.push(checkpoint),
    env: { DB: { prepare: () => ({ all: async () => ({ results: [sub] }), bind: () => ({ run: async () => {} }) }) } }
  });
  await vm.runInContext(watcher + ';runRideWatch(env)', context);
  return { sent, checkpoints };
}
test('unknown waits never trigger threshold notifications; numeric zero is valid', async () => {
  assert.equal((await evaluate(60, null)).sent.length, 0);
  assert.equal((await evaluate(null, 30)).sent.length, 0);
  assert.equal((await evaluate(60, 30)).sent.length, 1);
  assert.equal((await evaluate(60, 0)).sent.length, 1);
  assert.deepEqual((await evaluate(60, 30)).checkpoints, [false, true]);
});
test('queued transitions are recorded before the notification checkpoint', async () => {
  const ride = { id: 'mk:test', parkId: 6, isOpen: true, waitTime: 20 };
  const events = [];
  const sub = { endpoint: 'test', watch_ids: JSON.stringify([{ rideId: ride.id, threshold: 40, reopen: false }]) };
  const context = vm.createContext({
    Date, Intl, Map, JSON, Number, console, LIVE_FRESHNESS_MS: 1200000,
    PARKS: new Map([[6, { name: 'Magic Kingdom' }]]),
    parkTimezone: () => 'America/New_York', zoneParts: () => ({ hour: 14 }),
    ensureNotificationSchema: async () => {},
    readPriorRideState: async () => [{ ...ride, waitTime: 55, updatedAt: Date.now() }],
    fetchCurrentRideSnapshot: async () => ({ rides: [ride] }),
    groupByPark: rows => new Map([[6, rows]]), normalizeRules: x => x,
    ruleMatchesRide: () => true, notificationRideName: () => 'Test', safeTag: x => x,
    enqueueRideAlerts: async (_, alerts) => { events.push('enqueue'); assert.equal(alerts.length, 1); return 1; },
    processPendingRideAlerts: async () => ({ pending: 1, delivered: 0, retried: 0, failed: 1, discarded: 0 }),
    sendPush: async () => true,
    writeCurrentRideSnapshot: async (_, rows, checkpoint = false) => events.push(checkpoint ? 'checkpoint' : 'history'),
    env: { DB: { prepare: () => ({ all: async () => ({ results: [sub] }), bind: () => ({ run: async () => {} }) }) } }
  });
  await vm.runInContext(watcher + ';runRideWatch(env)', context);
  assert.deepEqual(events, ['enqueue', 'history', 'checkpoint']);
});

test('failed queue insertion never advances ride checkpoint', async () => {
  const ride = { id: 'mk:test', parkId: 6, isOpen: true, waitTime: 20 };
  let checkpointed = false;
  const sub = { endpoint: 'test', watch_ids: JSON.stringify([{ rideId: ride.id, threshold: 40, reopen: false }]) };
  const context = vm.createContext({
    Date, Intl, Map, JSON, Number, console, LIVE_FRESHNESS_MS: 1200000,
    PARKS: new Map([[6, { name: 'Magic Kingdom' }]]),
    parkTimezone: () => 'America/New_York', zoneParts: () => ({ hour: 14 }),
    ensureNotificationSchema: async () => {},
    readPriorRideState: async () => [{ ...ride, waitTime: 55, updatedAt: Date.now() }],
    fetchCurrentRideSnapshot: async () => ({ rides: [ride] }),
    groupByPark: rows => new Map([[6, rows]]), normalizeRules: x => x,
    ruleMatchesRide: () => true, notificationRideName: () => 'Test', safeTag: x => x,
    enqueueRideAlerts: async () => { throw new Error('D1 unavailable'); },
    processPendingRideAlerts: async () => { throw new Error('should not process'); },
    writeCurrentRideSnapshot: async () => { checkpointed = true; },
    env: { DB: { prepare: () => ({ all: async () => ({ results: [sub] }), bind: () => ({ run: async () => {} }) }) } }
  });
  await assert.rejects(vm.runInContext(watcher + ';runRideWatch(env)', context), /D1 unavailable/);
  assert.equal(checkpointed, false);
});

test('ThemeParks attraction waits stay live when the parent park is closed', async () => {
  const code = section('async function fetchThemeParksRides(', 'async function fetchQueueTimesRides(');
  const catalogRide = { key: 'mk:test', name: 'Test Ride', land: 'Tomorrowland', aliases: [] };
  const context = vm.createContext({
    VERSION: 'test',
    Number, String, Map,
    findCatalogRide: () => catalogRide,
    isSingleRiderName: () => false,
    // One-ride fixture: holiday duplicate selection is exercised in jingle-cruise.test.mjs.
    collapseRideVariants: rides => rides,
    fetch: async () => ({
      ok: true,
      json: async () => ({
        status: 'CLOSED',
        liveData: [{
          name: 'Test Ride',
          entityId: 'themeparks:test',
          status: 'OPERATING',
          lastUpdated: '2026-10-01T22:30:00Z',
          queue: { STANDBY: { waitTime: 30 } }
        }]
      })
    })
  });
  const rides = await vm.runInContext(code + ';fetchThemeParksRides(6, { themeParksId: "mk", rides: [] }, {})', context);
  assert.equal(rides.length, 1);
  assert.equal(rides[0].isOpen, true);
  assert.equal(rides[0].waitTime, 30);
  assert.equal(rides[0].operationalStatus, 'OPERATING');
});

test('ticketed-event state distinguishes the handoff from the active event', () => {
  const code = section('function ticketedEventState(', 'function crowdMedian(');
  const context = vm.createContext({ Date, Number, String });
  vm.runInContext(code, context);
  context.hours = {
    closingTime: '2026-10-01T18:00:00-04:00',
    ticketedEvents: [{
      name: "Mickey's Not-So-Scary Halloween Party",
      openingTime: '2026-10-01T19:00:00-04:00',
      closingTime: '2026-10-02T00:00:00-04:00'
    }]
  };
  assert.equal(vm.runInContext('ticketedEventState(hours, Date.parse("2026-10-01T17:59:00-04:00"))', context), null);
  assert.equal(vm.runInContext('ticketedEventState(hours, Date.parse("2026-10-01T18:30:00-04:00")).phase', context), 'transition');
  assert.equal(vm.runInContext('ticketedEventState(hours, Date.parse("2026-10-01T19:30:00-04:00")).phase', context), 'active');
});

test('manual refresh never advances the notification checkpoint', async () => {
  const calls = [];
  const context = vm.createContext({
    Date, PARKS: new Map([[6, {}]]),
    fetchCurrentRideSnapshot: async () => ({ rides: [], primaryParks: 1, fallbackParks: 0 }),
    writeCurrentRideSnapshot: async (...args) => calls.push(args),
    ensureNotificationSchema: async () => {},
    getAnalyticsStatus: async () => ({}), env: {}
  });
  await vm.runInContext(section('async function runManualRefresh(', 'async function runRideWatch(') + ';runManualRefresh(env)', context);
  assert.equal(calls.length, 1);
  assert.notEqual(calls[0][2], true);
});
test('failed key rotation rejects instead of returning the dead subscription', async () => {
  let unsubscribed = false;
  const old = { options: { applicationServerKey: new Uint8Array([1]) }, unsubscribe: async () => { unsubscribed = true; return true; } };
  const context = vm.createContext({
    workerBase: 'https://example.invalid', Notification: { permission: 'granted' },
    window: { PushManager: {}, Notification: {} },
    navigator: { serviceWorker: { ready: Promise.resolve({ pushManager: {
      getSubscription: async () => old, subscribe: async () => { throw Error('provider failure'); }
    } }) } },
    fetch: async () => ({ ok: true, json: async () => ({ publicKey: 'Ag' }) }),
    AbortController, setTimeout, clearTimeout, Uint8Array, atob, btoa
  });
  const push = fs.readFileSync(new URL('../assets/js/push.js', import.meta.url), 'utf8').replace(/^import .*\n/, '').replaceAll('export ', '');
  await assert.rejects(vm.runInContext(push + ';currentSubscription()', context), /provider failure/);
  assert.equal(unsubscribed, true);
});
test('notification checkpoint writes do not duplicate history samples', async () => {
  const queries = [];
  const context = vm.createContext({ Date, JSON, Number, env: { DB: {
    prepare: sql => ({ bind: () => { queries.push(sql); return {}; } }), batch: async () => {}
  } }, rides: [{ id: 'mk:test', parkId: 6, isOpen: true, waitTime: 30 }] });
  await vm.runInContext(section('async function writeCurrentRideSnapshot(', 'async function readPriorRideState(') + ';writeCurrentRideSnapshot(env, rides, true)', context);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /INSERT OR REPLACE INTO notification_ride_state/);
});
const app = fs.readFileSync(new URL('../assets/js/app.js', import.meta.url), 'utf8');
test('startup binds navigation and renders before pending diagnostics or registration', async () => {
  let rendered = false;
  const nav = { dataset: { viewTarget: 'explore' } };
  const context = vm.createContext({
    setTheme() {}, setupLiquidGlassMotion() {}, setupPullToRefresh() {},
    setupSheetDismissGesture() {}, renderStatusBanner() {},
    navigator: { serviceWorker: { addEventListener() {}, register: () => new Promise(() => {}) } },
    watchForServiceWorkerUpdate() {}, backendHealth: () => new Promise(() => {}), fetchAnalyticsStatus: () => new Promise(() => {}),
    refreshPushState: () => new Promise(() => {}), $$: () => [nav], $: () => ({}),
    window: { addEventListener() {} }, document: { addEventListener() {} }, handleDialogKeydown() {},
    checkForAppUpdate() {},
    URL, location: { href: 'https://app.useparkpulse.com/' },
    parkIdForRideKey: () => null, refreshRelevantParks: () => new Promise(() => {}),
    rideData: { addEventListener() {}, refresh: () => new Promise(() => {}) },
    store: { addEventListener() {}, snapshot: { activeView: 'explore' } }, views: { explore: {} },
    selectView() { rendered = true; }
  });
  vm.runInContext(app.slice(app.indexOf('async function init()'), app.lastIndexOf('init();')) + ';init()', context);
  assert.equal(rendered, true);
  assert.equal(typeof nav.onclick, 'function');
});
test('sync failures stay pending; queued writes preserve the latest rules', async () => {
  const calls = [];
  let release;
  const context = vm.createContext({
    rulesSynced: false, syncQueue: Promise.resolve(), pushOn: true, disablingPush: false,
    store: { snapshot: { rules: [{ rideId: 'old' }] } },
    syncRules: async rules => {
      calls.push(rules);
      if (calls.length === 1) await new Promise(resolve => { release = resolve; });
      return { synced: true };
    },
    renderSettings() {}, renderWatching() {}, bindDynamic() {}, toast() {}
  });
  vm.runInContext(app.slice(app.indexOf('function safeSync('), app.indexOf('async function refreshPushState(')), context);
  const first = vm.runInContext('safeSync()', context);
  await Promise.resolve();
  context.store.snapshot.rules = [{ rideId: 'new' }];
  const second = vm.runInContext('safeSync()', context);
  release();
  assert.equal(await first, false);
  assert.equal(await second, true);
  assert.equal(calls[1][0].rideId, 'new');
  context.syncRules = async () => { throw Error('offline'); };
  assert.equal(await vm.runInContext('safeSync()', context), false);
  assert.equal(context.rulesSynced, false);
});
test('offline relaunch restores last-good rides even when refresh fails', async () => {
  const saved = JSON.stringify({ updatedAt: '2026-09-24T00:00:00Z', parks: [[6, { rides: [{ id: 'mk:test', lastUpdated: '2026-09-24T00:00:00Z' }] }]] });
  const api = fs.readFileSync(new URL('../assets/js/api.js', import.meta.url), 'utf8');
  const context = vm.createContext({
    EventTarget, Event, Map, Date, JSON, Number, PARKS: [{ id: 6 }],
    localStorage: { getItem: () => saved }, navigator: { onLine: false },
    fetchPark: async () => { throw Error('offline'); }
  });
  vm.runInContext(api.slice(api.indexOf('export class RideData'), api.indexOf('export const rideData')).replace('export ', '') + ';globalThis.data = new RideData()', context);
  await context.data.refresh();
  assert.equal(context.data.rideById('mk:test').id, 'mk:test');
  assert.equal(context.data.updatedAt, '2026-09-24T00:00:00Z');
  assert.match(context.data.error, /offline/);
});
test('service worker precaches all modules and never caches HTTP failures', async () => {
  const handlers = {};
  const precached = [];
  const writes = [];
  const context = vm.createContext({
    URL, Response, Request: class { constructor(url) { this.url = url; } },
    location: { origin: 'https://app.example' },
    self: { addEventListener: (name, handler) => { handlers[name] = handler; } },
    caches: { open: async () => ({ addAll: async urls => precached.push(...urls.map(x => x.url)), match: async () => null, put: async (...args) => writes.push(args) }) },
    fetch: async () => new Response('unavailable', { status: 503 })
  });
  vm.runInContext(fs.readFileSync(new URL('../service-worker.js', import.meta.url), 'utf8'), context);
  let pending;
  handlers.install({ waitUntil: promise => { pending = promise; } });
  await pending;
  for (const name of ['app', 'api', 'data', 'store', 'push', 'config', 'seasonal']) {
    assert(precached.includes(`./assets/js/${name}.js?v=${VERSION}`));
  }
  handlers.fetch({ request: { method: 'GET', url: `https://app.example/assets/js/data.js?v=${VERSION}` }, respondWith: promise => { pending = promise; } });
  assert.equal((await pending).status, 503);
  assert.equal(writes.length, 0);
});
test('service worker bypasses cached same-origin park JSON and health endpoints', async () => {
  const source=fs.readFileSync(new URL('../service-worker.js',import.meta.url),'utf8');
  const handlers={}, cacheHits=[], writes=[], network=[];
  const context=vm.createContext({
    URL,Response,Request,
    location:{origin:'https://parkpulse-api-staging.example'},
    self:{addEventListener:(type,listener)=>{handlers[type]=listener}},
    caches:{open:async()=>({
      match:async request=>{cacheHits.push(request.url);return new Response('OLD STALE JSON')},
      put:async(...args)=>writes.push(args)
    })},
    fetch:async(request,options)=>{network.push({url:request.url,cache:options?.cache});
      return new Response(JSON.stringify({fresh:true}),{status:200,headers:{'Content-Type':'application/json'}});}
  });
  vm.runInContext(source,context);
  for(const path of ['/api/park/16','/api/park/17','/api/analytics/status','/health','/vapid-key']){
    let outcome;
    const request={method:'GET',url:'https://parkpulse-api-staging.example'+path};
    handlers.fetch({request,respondWith:promise=>{outcome=promise}});
    assert(outcome,'SW should explicitly handle the same-origin API '+path);
    assert.equal((await (await outcome).json()).fresh,true,
      'Must get live network JSON instead of previously cached '+path);
  }
  assert.equal(network.length,5);
  assert(network.every(item=>item.cache==='no-store'));
  assert.deepEqual(cacheHits,[],'Dynamic requests must not even inspect stale shell cache');
  assert.equal(writes.length,0,'Dynamic JSON must never go into offline cache');
  let staticResult;
  handlers.fetch({request:{method:'GET',url:'https://parkpulse-api-staging.example/assets/js/data.js?v=2.0.0-rc.1'},
    respondWith:p=>{staticResult=p}});
  assert.equal((await (await staticResult).text()),'OLD STALE JSON',
    'Static shell assets must retain offline cache behavior');
});
test('editing a watch keeps its exact expiration unless a new duration is selected', async () => {
  for (const duration of ['keep', '3h']) {
    const existing = { rideId: 'mk:test', parkId: 6, expiresAt: 1234567890, createdAt: 42, reopen: true };
    const elements = new Map();
    const element = selector => {
      if (!elements.has(selector)) elements.set(selector, { dataset: {}, value: duration, checked: true, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, addEventListener() {}, focus() {} });
      return elements.get(selector);
    };
    let saved;
    const context = vm.createContext({
      rideData: { rideById: () => ({ id: 'mk:test', parkId: 6, name: 'Test Mountain' }) },
      store: { snapshot: {}, ruleForRide: () => existing, saveRule: value => { saved = value; } },
      document: { activeElement: null, body: element('body') }, HTMLElement: class {},
      sheet: element('sheet'), backdrop: element('backdrop'), sheetReturnFocus: null,
      $: element, $$: () => [], escapeHtml: x => x, parkName: () => 'MK', rideStatus: () => ({ wait: 30 }), rideDisplayName: ride => ride.name || ride.rideName,
      requestAnimationFrame: callback => callback(), loadRideInsights() {}, loadRideHistory() {}, closeSheet() {}, shareRide() {},
    sharedRidePwaHint: () => '', recommendationReason: () => 'A good wait', installApp() {},
      durationExpiry: () => 9999999999, pushOn: false, toast() {}, Date, Number, Boolean
    });
    vm.runInContext(app.slice(app.indexOf('function openRide('), app.indexOf('async function loadRideInsights(')) + ';openRide("mk:test")', context);
    await element('#watchForm').onsubmit({ preventDefault() {} });
    assert.equal(saved.expiresAt, duration === 'keep' ? existing.expiresAt : 9999999999);
  }
});


test('crowd estimates only display within current known park hours', () => {
  const app = fs.readFileSync(new URL('../assets/js/app.js', import.meta.url), 'utf8');
  const code = app.slice(app.indexOf('function crowdMarkup('), app.indexOf('function zonedDateToUtc('));
  const context = vm.createContext({ Date, Number,
    dateKeyInZone: (date, timezone) => new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(date),
    ticketedEventState: () => null,
    crowdPresentation: () => ({ kind: 'note', text: 'estimate' }), escapeHtml: x => x
  });
  const markup = vm.runInContext(code + ';crowdMarkup', context);
  const hours = { date: '2026-09-24', timezone: 'America/New_York', openingTime: '2026-09-24T09:00:00-04:00', closingTime: '2026-09-25T01:00:00-04:00' };
  assert.equal(markup({}, hours, Date.parse('2026-09-24T08:59:00-04:00')), '');
  assert.match(markup({}, hours, Date.parse(hours.openingTime)), /estimate/);
  assert.equal(markup({}, hours, Date.parse(hours.closingTime)), '');
  assert.equal(markup({}, { ...hours, closedToday: true }, Date.parse(hours.openingTime)), '');
  assert.equal(markup({}, null, Date.parse(hours.openingTime)), '');
  assert.equal(markup({}, { ...hours, openingTime: 'invalid' }, Date.parse(hours.openingTime)), '');
});

test('ticketed-event handoff keeps live waits but pauses normal-day comparisons', () => {
  const helpers = app.slice(app.indexOf('function zoneParts('), app.indexOf('function zonedDateToUtc('));
  const context = vm.createContext({
    Date, Intl, Number, String, Math,
    document: { querySelector: () => null },
    escapeHtml: value => String(value),
    isRideStale: () => false
  });
  vm.runInContext(
    helpers + "\n" + app.slice(app.indexOf('function rideComparison('), app.indexOf('function typicalComparisonBadge(')),
    context
  );
  context.hours = {
    date: '2026-10-01',
    timezone: 'America/New_York',
    openingTime: '2026-10-01T09:00:00-04:00',
    closingTime: '2026-10-01T18:00:00-04:00',
    closedToday: false,
    ticketedEvents: [{
      name: "Mickey's Not-So-Scary Halloween Party",
      openingTime: '2026-10-01T19:00:00-04:00',
      closingTime: '2026-10-02T00:00:00-04:00'
    }]
  };
  context.rideData = { hoursForPark: () => context.hours };
  context.ride = {
    id: 'mk:test', parkId: 6, isOpen: true, waitTime: 30,
    typicalWait: 60, baselineReady: true, baselineDays: 10, baselineMinutes: 300
  };

  assert.match(
    vm.runInContext('formatParkHours(hours, Date.parse("2026-10-01T18:30:00-04:00"))', context),
    /Event transition/
  );
  assert.match(
    vm.runInContext('formatParkHours(hours, Date.parse("2026-10-01T19:30:00-04:00"))', context),
    /Special event now/
  );
  assert.equal(
    vm.runInContext('rideComparison(ride, Date.parse("2026-10-01T18:30:00-04:00"))', context),
    null
  );
  assert.equal(
    vm.runInContext('rideComparison(ride, Date.parse("2026-10-01T19:30:00-04:00"))', context),
    null
  );
  assert.equal(
    vm.runInContext('rideComparison(ride, Date.parse("2026-10-01T17:30:00-04:00")).percentDelta', context),
    -50
  );
});

test('time display uses the device timezone by default without changing park-state logic', () => {
  const helpers = app.slice(app.indexOf('function zoneParts('), app.indexOf('function zonedDateToUtc('));
  const context = vm.createContext({ Date, Intl, Number, String, Math, escapeHtml: value => String(value), document: { querySelector: () => null } });
  vm.runInContext(helpers, context);
  context.hours = {
    date: '2026-10-01',
    timezone: 'America/New_York',
    openingTime: '2026-10-01T09:00:00-04:00',
    closingTime: '2026-10-01T18:00:00-04:00',
    closedToday: false,
    ticketedEvents: [{
      name: "Mickey's Not-So-Scary Halloween Party",
      openingTime: '2026-10-01T19:00:00-04:00',
      closingTime: '2026-10-02T00:00:00-04:00'
    }]
  };

  const now = '2026-10-01T17:30:00-04:00';
  const localHours = vm.runInContext('formatParkHours(hours, Date.parse("' + now + '"), true, "America/Denver")', context);
  const parkHours = vm.runInContext('formatParkHours(hours, Date.parse("' + now + '"), false, "America/Denver")', context);
  assert.match(localHours, /7:00 AM–4:00 PM/);
  assert.match(parkHours, /9:00 AM–6:00 PM/);

  const localEvent = vm.runInContext('formatTicketedEvents(hours, true, "America/Denver", Date.parse("' + now + '"))[0].hours', context);
  const parkEvent = vm.runInContext('formatTicketedEvents(hours, false, "America/Denver", Date.parse("' + now + '"))[0].hours', context);
  assert.match(localEvent, /5:00 PM–10:00 PM/);
  assert.match(parkEvent, /7:00 PM–12:00 AM/);

  assert.equal(
    vm.runInContext('parkOperatingState(hours, Date.parse("2026-10-01T18:30:00-04:00")).key', context),
    'transition'
  );
});

test('park status makes real closures distinct from event states', () => {
  const helpers = app.slice(app.indexOf('function zoneParts('), app.indexOf('function zonedDateToUtc('));
  const context = vm.createContext({ Date, Intl, Number, String, Math, escapeHtml: value => String(value), document: { querySelector: () => null } });
  vm.runInContext(helpers, context);
  context.hours = {
    date: '2026-10-01',
    timezone: 'America/New_York',
    openingTime: '2026-10-01T09:00:00-04:00',
    closingTime: '2026-10-01T18:00:00-04:00',
    closedToday: false,
    ticketedEvents: [{
      name: "Mickey's Not-So-Scary Halloween Party",
      openingTime: '2026-10-01T19:00:00-04:00',
      closingTime: '2026-10-02T00:00:00-04:00'
    }]
  };
  context.plainHours = { ...context.hours, ticketedEvents: [] };

  assert.equal(vm.runInContext('parkOperatingState(hours, Date.parse("2026-10-01T12:00:00-04:00")).key', context), 'open');
  assert.equal(vm.runInContext('parkOperatingState(hours, Date.parse("2026-10-01T18:30:00-04:00")).key', context), 'transition');
  assert.equal(vm.runInContext('parkOperatingState(hours, Date.parse("2026-10-01T19:30:00-04:00")).key', context), 'event');
  assert.equal(vm.runInContext('parkOperatingState(plainHours, Date.parse("2026-10-01T08:30:00-04:00")).phase', context), 'before-open');
  assert.equal(vm.runInContext('parkOperatingState(plainHours, Date.parse("2026-10-01T18:30:00-04:00")).phase', context), 'after-close');
  assert.match(vm.runInContext('parkStatusPillMarkup(parkOperatingState(plainHours, Date.parse("2026-10-01T18:30:00-04:00")))', context), /CLOSED/);

  const featureHelpers = app.slice(app.indexOf('function closedParkMarkup('), app.indexOf('function recommendationScore('));
  assert.match(featureHelpers, /park-closed-card/);
  assert.match(featureHelpers, /status\?\.key === "closed"/);
  const explore = app.slice(app.indexOf('function renderExplore('), app.indexOf('function renderWatching('));
  assert.match(explore, /park-status-slot/);
  assert.match(explore, /park-chip-status/);
  assert.match(explore, /park-feature-slot/);
});
test('favorites persist independently of notification watches', () => {
  const saved = new Map();
  const context = vm.createContext({ EventTarget, Event, structuredClone, Date, Number, JSON,
    CustomEvent: class extends Event { constructor(name, opts) { super(name); this.detail = opts.detail; } },
    window: {}, localStorage: { getItem: k => saved.get(k), setItem: (k,v) => saved.set(k,v) } });
  const code = legacyStoreHarnessCode();
  vm.runInContext(code + ';store.toggleFavorite("mk:test");', context);
  const state = JSON.parse(saved.values().next().value);
  assert.deepEqual(state.favorites, ['mk:test']);
  assert.deepEqual(state.rules, []);
  assert.equal(state.useLocalTime, true);
  vm.runInContext('store.toggleFavorite("mk:test");', context);
  assert.deepEqual(JSON.parse(saved.values().next().value).favorites, []);
});

test('Favorites narrows Best Now without changing its ordering logic', () => {
  const code = app.slice(app.indexOf('function sortedRides('), app.indexOf('function rideCard('));
  const context = vm.createContext({ isRideStale: r => !!r.stale, rideComparison: r => ({ratio:r.ratio}) });
  vm.runInContext(code, context);
  const rides = [
    {id:'best',name:'Best',isOpen:true,ratio:0.5,waitTime:20},
    {id:'favorite-good',name:'Favorite Good',isOpen:true,ratio:0.7,waitTime:25},
    {id:'favorite-ok',name:'Favorite OK',isOpen:true,ratio:0.9,waitTime:15},
    {id:'favorite-closed',name:'Favorite Closed',isOpen:false,ratio:0.1,waitTime:0}
  ];
  context.rides = rides;
  context.state = {query:'',openOnly:false,favoritesOnly:true,sort:'recommended',favorites:['favorite-good','favorite-ok','favorite-closed']};
  assert.equal(
    vm.runInContext('sortedRides(rides,state).map(r=>r.id).join(",")',context),
    'favorite-good,favorite-ok,favorite-closed'
  );
});

test('ride cards bind Favorite and Alert without quick actions', () => {
  const block = app.slice(app.indexOf('function bindRideCards('), app.indexOf('function renderRideResults('));
  assert.match(block, /querySelectorAll\('\[data-favorite\]'\)/);
  assert.match(block, /querySelectorAll\('\[data-open-ride\]'\)/);
  assert.doesNotMatch(block, /data-quick-actions|quick-action/);
  assert.doesNotMatch(block, /\$\('\[data-(favorite|open-ride)\]'.*\.forEach/);
});

test('Next Up skips stale, closed, and source-missing rides', () => {
  const code = app.slice(app.indexOf('function recommendationScore('), app.indexOf('function rideStatus('));
  const rides = [
    {id:'other',name:'Other Ride',parkId:6,isOpen:true,waitTime:45},
    {id:'best',name:'Best Value',parkId:6,isOpen:true,waitTime:15},
    {id:'open',name:'Open Ride',parkId:6,isOpen:true,waitTime:5},
    {id:'closed',name:'Closed',parkId:6,isOpen:false,waitTime:0},
    {id:'stale',name:'Stale',parkId:6,isOpen:true,waitTime:5,stale:true},
    {id:'missing',name:'Missing',parkId:6,isOpen:true,waitTime:5,sourceMissing:true}
  ];
  const context = vm.createContext({
    Date, Number, String, Set, Math,
    store:{snapshot:{}},
    rideData:{ridesForPark:()=>rides,rideById:id=>rides.find(r=>r.id===id)},
    isRideStale:r=>Boolean(r.stale),
    rideComparison:r=>r.id==='best'?{ratio:.5,percentDelta:-50}:r.id==='other'?{ratio:1,percentDelta:0}:null,
    rideStatus:r=>({stale:false,wait:String(r.waitTime),label:'Operating'}),
    escapeHtml:value=>String(value),
    nextUpOffset:0
  });
  vm.runInContext(code, context);
  context.state = {selectedParkId:6,favorites:[],rules:[]};
  assert.deepEqual(vm.runInContext('recommendationCandidates(state).map(r=>r.id)', context), ['best','open','other']);
});

test('history keeps zero waits, null waits, and closures distinct and bounds queries', async () => {
  let bindings, query;
  const now = Date.parse('2026-09-24T12:00:00Z');
  const context = vm.createContext({ Date, Number, catalogRideByKey: () => ({ parkId: 6 }), parkTimezone: () => "America/New_York", parkDayStartMs: () => now-8*3600000,
    env: {DB:{prepare(sql){query=sql;return {bind(...args){bindings=args;return {all:async()=>({results:[
      {wait_time:0,is_open:1,observed_at:now-60000},
      {wait_time:null,is_open:1,observed_at:now-30000},
      {wait_time:null,is_open:0,observed_at:now}
    ]})}}}}}}, now });
  vm.runInContext(section('async function getRideHistory(', 'async function getRideInsights('),context);
  const result=await vm.runInContext('getRideHistory(env,"mk:test","30d",now)',context);
  assert.equal(result.points[0].waitTime,0);
  assert.equal(result.points[1].waitTime,null);
  assert.equal(result.points[2].isOpen,false);
  assert.equal(bindings[1],now-30*86400000);
  assert.equal(bindings[3],30*60000);
  assert.match(query,/LIMIT 1441/);
});

test('notification schema and scheduler health from 1.6.6 remain intact', async () => {
  let schema;
  const context=vm.createContext({Date,Number,ensureAlertQueueSchema:async()=>{},env:{DB:{prepare:sql=>sql,batch:async statements=>{schema=statements}}}});
  await vm.runInContext(section('async function ensureNotificationSchema(', 'async function getNotificationHealth(')+';ensureNotificationSchema(env)',context);
  assert(schema.some(sql=>sql.includes('CREATE TABLE IF NOT EXISTS notification_ride_state')));
  assert(schema.some(sql=>sql.includes('CREATE TABLE IF NOT EXISTS notification_log_v2')));
  const healthCode=section('async function getNotificationHealth(', 'async function readPriorRideState(');
  for (const [age,status] of [[0,'running'],[20*60000,'stale'],[null,'waiting']]) {
    context.env={DB:{prepare:()=>({first:async()=>({
      updated_at: age === null ? 0 : Date.now()-age,
      payload: JSON.stringify({checkpointRides:47,cadenceMinutes:5})
    })})}};
    const result=await vm.runInContext(healthCode+';getNotificationHealth(env)',context);
    assert.equal(result.status,status);
  }
  assert.match(app,/Ride alert engine/);
  assert.match(app,/notificationEngine\?\.lastCheck/);
});

test('scheduled alerts and hourly maintenance run in separate invocations', async () => {
  const calls=[];
  const context=vm.createContext({runRideWatch:async()=>calls.push('alerts'),runScheduledMaintenance:async()=>calls.push('maintenance')});
  const method=worker.slice(worker.indexOf('  async scheduled('),worker.indexOf('\n};',worker.indexOf('  async scheduled(')));
  const handler=vm.runInContext('({'+method+'})',context);
  for (const cron of ['*/5 * * * *','17 * * * *']) {
    let job;await handler.scheduled({cron},{},{waitUntil:p=>{job=p}});await job;
  }
  assert.deepEqual(calls,['alerts','maintenance']);
  const alertCode=section('async function runRideWatch(', 'async function runScheduledMaintenance(');
  assert.doesNotMatch(alertCode,/refreshRideBaselines|DELETE FROM ride_history/);
});

test('timezone formatters are reused without changing Eastern date parts', () => {
  let constructions=0;
  const context=vm.createContext({Map,Number,Intl:{DateTimeFormat:class extends Intl.DateTimeFormat {constructor(...args){super(...args);constructions++;}}}});
  vm.runInContext(section('const zoneFormatters =','function zonedDateToUtc('),context);
  const fn=vm.runInContext('zoneParts',context);
  assert.equal(fn(new Date('2026-09-24T12:00:00Z')).hour,8);
  assert.equal(fn(new Date('2026-01-24T12:00:00Z')).hour,7);
  assert.equal(constructions,1);
});


test('no single-selector helper is used with forEach anywhere in the app', () => {
  assert.doesNotMatch(app, /(?<!\$)\$\([^;\n]*\)\.forEach/g);
});




test('PWA keeps Park Day and quick actions native-only', () => {
  const index = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(index, /view-parkday|parkDayShortcut/);
  assert.doesNotMatch(app, /Park Day Lite|data-quick-actions|openQuickActions|quickAction/);
  assert.match(app, /Worth a Look/);
  assert.match(app, /recommendationReason/);
});


test('removed For Me sort migrates back to Best Now', () => {
  const saved = new Map([['parkpulse.rideWatcher.v1', JSON.stringify({sort:'personal'})]]);
  const context = vm.createContext({
    EventTarget, Event, structuredClone, Date, Number, JSON,
    CustomEvent: class extends Event { constructor(name, opts) { super(name); this.detail = opts.detail; } },
    window: { PARKPULSE_CONFIG: {} },
    localStorage: { getItem: k => saved.get(k) || null, setItem: (k,v) => saved.set(k,v) }
  });
  const code = legacyStoreHarnessCode();
  vm.runInContext(code, context);
  assert.equal(vm.runInContext('store.snapshot.sort', context), 'recommended');
});


test('condensed Status keeps four summary rows and expandable diagnostics', () => {
  const settings = app.slice(app.indexOf('function renderSettings('), app.indexOf('function updateWatchBadge('));
  assert.match(settings, /<div class="settings-section-title">Status<\/div>/);
  assert.match(settings, /<strong>System<\/strong>/);
  assert.match(settings, /<strong>Notifications<\/strong>/);
  assert.match(settings, /<strong>History<\/strong>/);
  assert.match(settings, /<strong>App version<\/strong>/);
  assert.match(settings, /<details class="diagnostics-details"/);
  assert.match(settings, /Show diagnostics/);
  assert.match(settings, /Data source/);
  assert.match(settings, /Ride alert engine/);
});


test('Staging-only verification labels use no-wrap layout without changing standard statuses', () => {
  const app=fs.readFileSync(new URL('../assets/js/app.js',import.meta.url),'utf8');
  const css=fs.readFileSync(new URL('../assets/css/app.css',import.meta.url),'utf8');
  assert.equal((app.match(/class="health-pill good staging-test-label">Staging only<\/span>/g)||[]).length,2);
  assert.match(css,/\.settings-group \.setting-row \.health-pill\.staging-test-label\s*\{[^}]*white-space:nowrap;[^}]*overflow-wrap:normal;/s);
  assert.match(css,/\.health-pill,\.setting-value\{[^}]*max-width:52%/);
});

test('Settings customization bindings survive diagnostics wiring', () => {
  const block = app.slice(app.indexOf('function bindDynamic('), app.indexOf('async function copyText('));
  assert.match(block, /querySelectorAll\('\[data-copy-diagnostics\]'\)/);
  assert.match(block, /const theme = \$\("#themeSelect"\)/);
  assert.match(block, /button\[data-accent-choice\]/);
  assert.match(block, /\[data-glass-style\]/);
  assert.match(block, /seasonalEffectsToggle/);
  assert.doesNotMatch(block, /(?<!\$)\$\([^;\n]*\)\.forEach/g);
});



test('legacy Must-do state is discarded', () => {
  const saved = new Map([['parkpulse.rideWatcher.v1', JSON.stringify({mustDo:['mk:test'],favorites:['mk:test']})]]);
  const context = vm.createContext({
    EventTarget, Event, structuredClone, Date, Number, JSON,
    CustomEvent: class extends Event { constructor(name, opts) { super(name); this.detail = opts.detail; } },
    window: { PARKPULSE_CONFIG: {} },
    localStorage: { getItem: k => saved.get(k) || null, setItem: (k,v) => saved.set(k,v) }
  });
  const code = legacyStoreHarnessCode();
  vm.runInContext(code, context);
  const snapshot = vm.runInContext('store.snapshot', context);
  assert.equal(snapshot.mustDo, undefined);
  assert.deepEqual(snapshot.favorites, ['mk:test']);
});




test('desktop wait-target controls stay grouped', () => {
  const css = fs.readFileSync(new URL('../assets/css/app.css', import.meta.url), 'utf8');
  const marker = css.lastIndexOf('desktop threshold controls stay grouped');
  assert.ok(marker >= 0);
  const finalDesktop = css.slice(marker);
  assert.match(finalDesktop, /grid-template-columns:44px auto auto 44px/);
  assert.match(finalDesktop, /justify-content:end/);
  assert.match(finalDesktop, /min-width:68px/);
});


test('mobile ride sheets override glass overflow and remain scrollable', () => {
  const css = fs.readFileSync(new URL('../assets/css/app.css', import.meta.url), 'utf8');
  const marker = css.lastIndexOf('mobile ride sheets must stay vertically scrollable');
  assert.ok(marker >= 0);
  const mobile = css.slice(marker);
  assert.match(mobile, /@media \(max-width:1023px\)/);
  assert.match(mobile, /overflow-y:auto!important/);
  assert.match(mobile, /overflow-x:hidden!important/);
  assert.match(mobile, /-webkit-overflow-scrolling:touch/);
  assert.match(mobile, /padding-bottom:calc\(34px \+ env\(safe-area-inset-bottom,0px\)\)!important/);
});




test('desktop ride sheet uses the denser 1.8.15 layout', () => {
  const css = fs.readFileSync(new URL('../assets/css/app.css', import.meta.url), 'utf8');
  const marker = css.lastIndexOf('denser desktop ride-sheet layout');
  assert.ok(marker >= 0);
  const desktop = css.slice(marker);
  assert.match(desktop, /@media \(min-width:1024px\)/);
  assert.match(desktop, /width:min\(640px,calc\(100vw - 72px\)\)!important/);
  assert.match(desktop, /max-height:calc\(100dvh - 64px\)!important/);
  assert.match(desktop, /padding:18px 20px 20px!important/);
  assert.match(desktop, /\.history-chart-wrap\{[^}]*height:150px/s);
  assert.match(desktop, /#watchForm>\.toggle-row,[\s\S]*padding:12px 2px/);
});

test('mobile Liquid Glass ride sheet removes internal overlay shading and duplicate divider', () => {
  const css = fs.readFileSync(new URL('../assets/css/app.css', import.meta.url), 'utf8');
  const marker = css.lastIndexOf('simplify mobile Liquid Glass ride sheets');
  assert.ok(marker >= 0);
  const mobile = css.slice(marker);
  assert.match(mobile, /@media \(max-width:1023px\)/);
  assert.match(mobile, /\.ride-sheet::before,/);
  assert.match(mobile, /\.ride-sheet::after/);
  assert.match(mobile, /display:none!important/);
  assert.match(mobile, /\.ride-history\{[^}]*border-bottom:0!important/s);
});


test('desktop ride cards keep subtle glass shading', () => {
  const css = fs.readFileSync(new URL('../assets/css/app.css', import.meta.url), 'utf8');
  const marker = css.lastIndexOf('soften desktop ride-card glass shading');
  assert.ok(marker >= 0);
  const desktop = css.slice(marker);
  assert.match(desktop, /@media \(min-width:1024px\)/);
  assert.match(desktop, /data-preview-surface="liquid"\] \.ride-card::before/);
  assert.match(desktop, /opacity:\.48/);
  assert.match(desktop, /scale\(1\.02\)/);
  assert.match(desktop, /data-preview-surface="liquid"\] \.ride-card::after/);
  assert.match(desktop, /opacity:\.58/);
  assert.match(desktop, /data-preview-surface="neutral"\] \.ride-card::before/);
  assert.match(desktop, /--glass-interaction-shift:2px/);
});


test('desktop wait-target controls stay centered away from sheet edges', () => {
  const css = fs.readFileSync(new URL('../assets/css/app.css', import.meta.url), 'utf8');
  const marker = css.lastIndexOf('desktop ride-sheet controls + seasonal parity');
  assert.ok(marker >= 0);
  const desktop = css.slice(marker);
  assert.match(desktop, /\.threshold-controls\{[^}]*display:grid!important/s);
  assert.match(desktop, /grid-template-columns:44px auto auto 44px!important/);
  assert.match(desktop, /max-width:calc\(100% - 32px\)!important/);
  assert.match(desktop, /margin:10px auto 0!important/);
  assert.match(desktop, /justify-content:center!important/);
  assert.match(desktop, /\.threshold-controls button\{[^}]*width:44px!important[^}]*min-width:44px!important/s);
});
test('desktop seasonal ambience remains visible and reduced motion gets a static fallback', () => {
  const css = fs.readFileSync(new URL('../assets/css/app.css', import.meta.url), 'utf8');
  const marker = css.lastIndexOf('desktop ride-sheet controls + seasonal parity');
  assert.ok(marker >= 0);
  const seasonal = css.slice(marker);
  assert.match(seasonal, /@media \(min-width:1024px\)/);
  assert.match(seasonal, /:root\.season-active \.seasonal-layer\{[^}]*opacity:\.88/s);
  assert.match(seasonal, /@media \(prefers-reduced-motion:reduce\)/);
  assert.match(seasonal, /seasonal-layer > \.seasonal-particle:nth-child\(-n\+14\)/);
  assert.match(seasonal, /animation:none!important/);
});


test('wait graph keeps average line without duplicate average text', () => {
  const chart = app.slice(app.indexOf('const avgY = yValue(average)'), app.indexOf('const timeFormat', app.indexOf('const avgY = yValue(average)')));
  assert.match(chart, /history-average-line/);
  assert.doesNotMatch(chart, /history-average-label|avg \$\{average\}m/);
});


test('scaled desktop viewports keep threshold controls centered and clear of glass rim', () => {
  const css = fs.readFileSync(new URL('../assets/css/app.css', import.meta.url), 'utf8');
  const marker = css.lastIndexOf('robust ride-sheet threshold geometry');
  assert.ok(marker >= 0);
  const final = css.slice(marker);
  assert.match(final, /ride-sheet::after\{[^}]*display:none!important/s);
  assert.match(final, /@media \(min-width:700px\)/);
  assert.match(final, /#watchForm \.threshold-controls\{[^}]*grid-template-columns:44px 72px 38px 44px!important/s);
  assert.match(final, /width:222px!important/);
  assert.match(final, /max-width:calc\(100% - 48px\)!important/);
  assert.match(final, /margin:10px auto 0!important/);
});


test('Liquid Glass ride sheets have no internal pseudo-layer shading', () => {
  const css = fs.readFileSync(new URL('../assets/css/app.css', import.meta.url), 'utf8');
  const marker = css.lastIndexOf('robust ride-sheet threshold geometry');
  assert.ok(marker >= 0);
  const final = css.slice(marker);
  assert.match(final, /ride-sheet::before,/);
  assert.match(final, /ride-sheet::after\{[^}]*display:none!important/s);
});


test('light mode ride sheets use readable milky glass in both surface styles', () => {
  const css = fs.readFileSync(new URL('../assets/css/app.css', import.meta.url), 'utf8');
  const marker = css.lastIndexOf('light-mode ride sheets favor readable milky glass over saturated backdrop bleed');
  assert.ok(marker >= 0);
  const light = css.slice(marker);
  assert.match(light, /--sheet-muted-readable:#314158/);
  assert.match(light, /--sheet-accent-readable:color-mix\(in srgb,var\(--blue2\) 64%,var\(--text\)\)/);
  assert.match(light, /data-theme="light"\]\[data-preview-surface="liquid"\] \.ride-sheet/);
  assert.match(light, /rgba\(255,255,255,\.62\)!important/);
  assert.match(light, /saturate\(115%\)/);
  assert.match(light, /data-theme="light"\]\[data-preview-surface="neutral"\] \.ride-sheet/);
  assert.match(light, /rgba\(248,250,253,\.74\)!important/);
  assert.match(light, /saturate\(105%\)/);
  assert.match(light, /\.ride-sheet \.toggle-row small/);
  assert.match(light, /\.ride-sheet \.mini-toggle\.active/);
  assert.match(light, /\.ride-sheet \.history-chart \.history-line/);
  assert.match(light, /data-theme="system"/);
});


test('light mode has darker accent variants without changing glow colors', () => {
  const css = fs.readFileSync(new URL('../assets/css/app.css', import.meta.url), 'utf8');
  const marker = css.lastIndexOf('dedicated high-contrast accent palette for light mode');
  assert.ok(marker >= 0);
  const light = css.slice(marker);
  assert.match(light, /data-theme="light"\]\[data-accent="blue"\][\s\S]*--blue:#1769c2/);
  assert.match(light, /data-theme="light"\]\[data-accent="cyan"\][\s\S]*--blue:#087a8c/);
  assert.match(light, /data-theme="light"\]\[data-accent="violet"\][\s\S]*--blue:#6846c6/);
  assert.match(light, /data-theme="light"\]\[data-accent="pink"\][\s\S]*--blue:#b93e83/);
  assert.match(light, /data-theme="light"\]\[data-accent="orange"\][\s\S]*--blue:#ad520d/);
  assert.match(light, /data-theme="light"\]\[data-accent="green"\][\s\S]*--blue:#147a51/);
  assert.match(light, /data-theme="light"\]\[data-accent="red"\][\s\S]*--blue:#c13f4b/);
  assert.match(light, /data-theme="light"\]\[data-accent="gold"\][\s\S]*--blue:#946700/);
  assert.match(light, /--muted:#4b5b70/);
  assert.match(light, /--green:#167a4a/);
  assert.match(light, /--red:#b2394b/);
  assert.match(light, /data-theme="system"/);
  assert.doesNotMatch(light, /--accent-glow1:/);
});


test('shared rides use the canonical ParkPulse host', () => {
  const app = fs.readFileSync(new URL('../assets/js/app.js', import.meta.url), 'utf8');
  const shareStart = app.indexOf('async function shareRide');
  assert.ok(shareStart >= 0);
  const share = app.slice(shareStart, app.indexOf('function focusableInSheet', shareStart));
  assert.match(share, /new URL\("https:\/\/app\.useparkpulse\.com\/"\)/);
  assert.match(share, /url\.searchParams\.set\("ride", String\(id\)\)/);
});


test('shared ride deep links offer the PWA handoff only in mobile browser mode', () => {
  const app = fs.readFileSync(new URL('../assets/js/app.js', import.meta.url), 'utf8');
  const start = app.indexOf('function sharedRidePwaHint');
  const end = app.indexOf('function iconBell', start);
  assert.ok(start >= 0 && end > start);
  const hint = app.slice(start, end);
  assert.match(hint, /!platform\.mobile \|\| platform\.standalone/);
  assert.match(hint, /searchParams\.get\("ride"\)/);
  assert.match(hint, /Use ParkPulse as an app/);
  assert.match(hint, /data-shared-install/);
  assert.match(app, /\$\('\[data-shared-install\]', sheet\)\?\.addEventListener\("click", installApp\)/);
});


test('15-minute trends are bounded and reject stale, closed, or interrupted rides', async () => {
  const now = Date.parse('2026-10-18T18:30:00Z');
  const sample = (id, minutesAgo, wait, open = true) => ({
    ride_key: id, observed_at: now - minutesAgo * 60000, wait_time: wait, is_open: open ? 1 : 0
  });
  const rows = [
    sample('down', 15, 45), sample('down', 5, 45),
    sample('up', 15, 20), sample('up', 5, 20),
    sample('flat', 15, 40), sample('flat', 5, 40),
    sample('reopened', 15, 45), sample('reopened', 10, null, false), sample('reopened', 5, 30),
    sample('zero', 15, 0), sample('zero', 5, 0),
    sample('stale', 15, 30), sample('stale', 5, 30),
    sample('old-source', 15, 30), sample('old-source', 5, 30),
    sample('missing-history', 15, 30)
  ];
  const current = (id, waitTime, overrides = {}) => ({
    id, isOpen: true, operationalStatus: 'OPERATING', waitTime,
    sourceUpdatedAt: now - 2 * 60000, ...overrides
  });
  const rides = [
    current('down', 30), current('up', 30), current('flat', 43),
    current('reopened', 25), current('zero', 5),
    current('stale', 15, { sourceStale: true }),
    current('old-source', 15, { sourceUpdatedAt: now - 20 * 60000 }),
    current('missing-history', 20), current('closed', null, { isOpen: false })
  ];
  let calls = 0;
  let query = '';
  let bindings = [];
  const env = { DB: { prepare(sql) {
    calls++; query = sql;
    return { bind(...values) {
      bindings = values;
      return { all: async () => ({ results: rows }) };
    } };
  } } };
  const context = vm.createContext({
    Date, Number, Math, Map, env, now, rides,
    WAIT_TREND_LOOKBACK_MS: 15 * 60000,
    WAIT_TREND_TOLERANCE_MS: 5 * 60000,
    WAIT_TREND_MAX_HISTORY_AGE_MS: 10 * 60000,
    isFreshSourceRide: ride => !ride.sourceStale && !ride.sourceMissing && ride.sourceUpdatedAt > now - 15 * 60000,
    sourceTimestampMs: ride => ride.sourceUpdatedAt
  });
  vm.runInContext(section('async function attachWaitTrends(', 'async function attachDowntimeContext('), context);
  const output = await vm.runInContext('attachWaitTrends(env,6,rides,now)', context);
  const trend = id => output.find(ride => ride.id === id).waitTrend;
  assert.equal(calls, 1);
  assert.match(query, /park_id=\?/);
  assert.deepEqual(bindings, [6, now - 20 * 60000, now]);
  assert.equal(trend('down').direction, 'down');
  assert.equal(trend('down').deltaMinutes, 15);
  assert.equal(trend('down').windowMinutes, 15);
  assert.equal(trend('up').direction, 'up');
  assert.equal(trend('up').deltaMinutes, 10);
  assert.equal(trend('zero').deltaMinutes, 5);
  for (const id of ['flat','reopened','stale','old-source','missing-history','closed']) {
    assert.equal(trend(id), undefined, `Trend should be hidden for ${id}`);
  }
  const fail = vm.createContext({
    ...context, env: { DB: { prepare() { throw Error('D1 unavailable'); } } }
  });
  vm.runInContext(section('async function attachWaitTrends(', 'async function attachDowntimeContext('), fail);
  assert.equal((await vm.runInContext('attachWaitTrends(env,6,rides,now)', fail)).length, rides.length);
});

test('wait trend glyph stays compact and hides for stale cards', () => {
  const script = app.slice(app.indexOf('function rideTrendMarkup('), app.indexOf('function rideCard('));
  const context = vm.createContext({ Number });
  vm.runInContext(script, context);
  context.ride = { isOpen: true, waitTrend: { direction: 'down', deltaMinutes: 10, windowMinutes: 15 } };
  context.status = { stale: false };
  assert.match(vm.runInContext('rideTrendMarkup(ride,status)', context), /wait-trend down/);
  assert.match(vm.runInContext('rideTrendMarkup(ride,status)', context), /aria-label="Wait down 10 minutes/);
  context.status.stale = true;
  assert.equal(vm.runInContext('rideTrendMarkup(ride,status)', context), '');
  const card = app.slice(app.indexOf('function rideCard('), app.indexOf('function rideListMarkup('));
  assert.match(card, /ride-wait-line/);
  assert.match(card, /rideTrendMarkup\(ride, status\)/);
});

test('stable catalog preserves WDW parks and includes both Disneyland parks', async () => {
  const source = fs.readFileSync(new URL('../assets/js/catalog.js', import.meta.url), 'utf8');
  const catalog = await import('data:text/javascript;charset=utf-8,' + encodeURIComponent(source));
  assert.deepEqual(catalog.PARKS.map(p => p.id), [6, 5, 7, 8, 16, 17]);
  assert.deepEqual(catalog.parksForResort('wdw').map(p => p.id), [6,5,7,8]);
  assert.deepEqual(catalog.parksForResort('dlr').map(p => p.id), [16,17]);
  assert.deepEqual(catalog.parksForResort('dlr', { includeDisabled: true }).map(p => p.id), [16,17]);
  assert.equal(catalog.parkTimezone(6), 'America/New_York');
  assert.equal(catalog.parkTimezone(16), 'America/Los_Angeles');
  assert.equal(catalog.resortForPark(17).id, 'dlr');
  assert.equal(catalog.parkName(5), 'EPCOT');
  assert.equal(catalog.PARKS.some(p => p.resortId === 'dlr'), true);
  const worker = fs.readFileSync(new URL('../worker/src/index.js', import.meta.url), 'utf8');
  assert.match(worker, /import \{ PARKS as ENABLED_PARKS, parkTimezone \} from/);
});

test('park day and baseline slots use park-local time, including daylight saving', () => {
  const script = section('const zoneFormatters =', 'function weightedQuantile(');
  const context = vm.createContext({ Date, Intl, Number, Map, String, Math });
  vm.runInContext(script, context);
  const local = vm.runInContext('({ parkDayStartMs, minutesInZone, localDateOffset })', context);
  const summer = new Date('2026-07-04T20:00:00Z');
  assert.equal(new Date(local.parkDayStartMs(summer, 'America/New_York')).toISOString(), '2026-07-04T07:00:00.000Z');
  assert.equal(new Date(local.parkDayStartMs(summer, 'America/Los_Angeles')).toISOString(), '2026-07-04T10:00:00.000Z');
  assert.equal(local.minutesInZone(summer.getTime(), 'America/New_York'), 16*60);
  assert.equal(local.minutesInZone(summer.getTime(), 'America/Los_Angeles'), 13*60);
  const winter = new Date('2026-01-04T20:00:00Z');
  assert.equal(new Date(local.parkDayStartMs(winter, 'America/Los_Angeles')).toISOString(), '2026-01-04T11:00:00.000Z');
  assert.equal(local.localDateOffset(-1, Date.parse('2026-07-04T05:00:00Z'), 'America/Los_Angeles'), '2026-07-02');
});

test('today watch expiry is local to the ride park, not the current user resort', () => {
  const app = fs.readFileSync(new URL('../assets/js/app.js', import.meta.url), 'utf8');
  const script = app.slice(app.indexOf('function zonedDateToUtc('), app.indexOf('function remaining('));
  const context = vm.createContext({
    Date, Math, Number, store: { snapshot: { selectedParkId: 6 } },
    parkTimezone: (id) => id === 16 ? 'America/Los_Angeles' : 'America/New_York',
    zoneParts: (date, timeZone) => {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone, year: 'numeric', month: 'numeric', day: 'numeric',
        hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle:'h23'
      }).formatToParts(date);
      return Object.fromEntries(parts.filter(p=>p.type!=='literal').map(p=>[p.type, Number(p.value)]));
    }
  });
  vm.runInContext(script, context);
  assert.equal(vm.runInContext('durationExpiry.toString().includes("parkDayEnd(parkId)")', context), true);
  const timestamp = Date.parse('2026-07-04T20:00:00Z');
  assert.equal(new Date(vm.runInContext('parkDayEnd(6, new Date('+timestamp+'))',context)).toISOString(), '2026-07-05T07:00:00.000Z');
  assert.equal(new Date(vm.runInContext('parkDayEnd(16, new Date('+timestamp+'))',context)).toISOString(), '2026-07-05T10:00:00.000Z');
  assert.match(app, /durationExpiry\(duration, model\.parkId\)/);
});

test('Worker uses per-park timezone for baselines, events, and history', () => {
  const worker = fs.readFileSync(new URL('../worker/src/index.js', import.meta.url), 'utf8');
  assert.match(worker, /minutesInZone\(Date\.now\(\), parkTimezone\(rides\[0\]\.parkId\)\)/);
  assert.match(worker, /minutesInZone\(target, parkTimezone\(parkId\)\)/);
  assert.match(worker, /localHour = zoneParts\(new Date\(now\), parkTimezone\(parkId\)\)\.hour/);
  assert.match(worker, /localDateOffset\(-29, Date\.now\(\), timeZone\)/);
  assert.match(worker, /parkDayStartMs\(new Date\(now\), timeZone\)/);
  assert.doesNotMatch(worker, /easternMinutes|easternHour/);
  const app = fs.readFileSync(new URL('../assets/js/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(app, /easternParkDayEnd/);
});


test('Disneyland catalogs are curated and enabled in stable public release', async () => {
  const file = fs.readFileSync(new URL('../worker/src/disneyland-rides.js', import.meta.url), 'utf8');
  const { DISNEYLAND_RIDES, disneylandRidesForPark } =
    await import('data:text/javascript;charset=utf-8,' + encodeURIComponent(file));
  assert.equal(disneylandRidesForPark(16).length, 35);
  assert.equal(disneylandRidesForPark(17).length, 19);
  const all = [...DISNEYLAND_RIDES.values()].flat();
  assert.equal(new Set(all.map(ride => ride.key)).size, all.length);
  assert.equal(all.every(ride => /^(dl|dca):/.test(ride.key)), true);
  assert.equal(all.every(ride => ride.name && ride.land && Array.isArray(ride.aliases)), true);
  assert.equal(all.some(ride => /single rider|tiki room|phil(har)?magic|turtle talk|world of color|villains grove|treehouse/i.test(ride.name)), false);
  assert.equal(disneylandRidesForPark(17).find(ride => ride.key === 'dca:guardians').aliases.includes('Guardians of the Galaxy - Monsters After Dark'), true);
  assert.notEqual(disneylandRidesForPark(17).find(ride => ride.key === 'dca:pal-a-round-swinging'),
                  disneylandRidesForPark(17).find(ride => ride.key === 'dca:pal-a-round-non-swinging'));
  const catalog = await import('data:text/javascript;charset=utf-8,' + encodeURIComponent(
    fs.readFileSync(new URL('../assets/js/catalog.js', import.meta.url), 'utf8')));
  assert.deepEqual(catalog.PARKS.map(p => p.id), [6, 5, 7, 8, 16, 17]);
  assert.equal(catalog.parksForResort('dlr').length, 2);
  assert.match(worker, /ENABLED_PARKS\.filter\(\(item\) => item\.resortId === "dlr"\)/);
});

test('California ride name matching excludes single rider and non-rides', async () => {
  const file = fs.readFileSync(new URL('../worker/src/disneyland-rides.js', import.meta.url), 'utf8');
  const { disneylandRidesForPark } = await import('data:text/javascript;charset=utf-8,' + encodeURIComponent(file));
  const code = section('function normalizeName(', '// An overlay and its base attraction');
  const context = vm.createContext({ String, Array, RegExp });
  vm.runInContext(code, context);
  const match = vm.runInContext('findCatalogRide', context);
  const rejectsSingleRider = vm.runInContext('isSingleRiderName', context);
  const dl = { rides: disneylandRidesForPark(16) };
  const dca = { rides: disneylandRidesForPark(17) };
  assert.equal(match(dl, 'Indiana Jones™ Adventure')?.key, 'dl:indiana-jones');
  assert.equal(match(dl, 'Haunted Mansion Holiday')?.key, 'dl:haunted-mansion');
  assert.equal(match(dl, 'Haunted Mansion')?.key, 'dl:haunted-mansion');
  assert.equal(match(dl, 'Space Mountain')?.key, 'dl:space-mountain');
  assert.equal(match(dca, 'Guardians of the Galaxy - Monsters After Dark')?.key, 'dca:guardians');
  assert.equal(match(dca, 'Luigi\'s Honkin\' Haul-O-Ween')?.key, 'dca:luigis');
  assert.equal(match(dca, 'Mater\'s Graveyard JamBOOree')?.key, 'dca:maters');
  assert.equal(match(dca, 'Soarin’ Across America')?.key, 'dca:soarin');
  assert.equal(match(dca, 'Pixar Pal-A-Round – Non-Swinging')?.key, 'dca:pal-a-round-non-swinging');
  assert.equal(match(dca, 'Pixar Pal-A-Round - Swinging')?.key, 'dca:pal-a-round-swinging');
  assert.equal(match(dca, 'WEB SLINGERS: A Spider-Man Adventure')?.key, 'dca:web-slingers');
  assert.equal(match(dl, 'Walt Disney\'s Enchanted Tiki Room'), null);
  assert.equal(match(dca, 'Mickey\'s PhilharMagic'), null);
  assert.equal(match(dca, 'World of Color – ONE'), null);
  assert.equal(rejectsSingleRider('WEB SLINGERS: A Spider-Man Adventure Single Rider'), true);
});

test('Seasonal overlays choose a fresh operating variant even if base entry follows', async () => {
  const file = fs.readFileSync(new URL('../worker/src/disneyland-rides.js', import.meta.url), 'utf8');
  const { disneylandRidesForPark } = await import('data:text/javascript;charset=utf-8,' + encodeURIComponent(file));
  const code = section('function normalizeName(', 'async function fetchFreshParkRides(');
  const context = vm.createContext({ Date, Map, Number, String, Array, Math, LIVE_FRESHNESS_MS: 15 * 60 * 1000 });
  vm.runInContext(code, context);
  const collapse = vm.runInContext('collapseRideVariants', context);
  const match = vm.runInContext('findCatalogRide', context);
  const park = { rides: disneylandRidesForPark(17) };
  const stamp = new Date().toISOString();
  const sample = [
    { id: match(park,'Guardians of the Galaxy - Monsters After Dark').key, rawName:'Guardians of the Galaxy - Monsters After Dark', isOpen:true, waitTime:40, lastUpdated:stamp },
    { id: match(park,'Guardians of the Galaxy - Mission: BREAKOUT!').key, rawName:'Guardians of the Galaxy - Mission: BREAKOUT!', isOpen:false, waitTime:0, lastUpdated:stamp }
  ];
  assert.equal(collapse(sample).length, 1);
  assert.equal(collapse(sample)[0].isOpen, true);
  assert.equal(collapse([...sample].reverse())[0].isOpen, true);
  assert.equal(collapse([...sample, { ...sample[0], id:'dca:soarin', waitTime:0 }]).length, 2);
  assert.equal(collapse([{ ...sample[0], lastUpdated:'2020-01-01T00:00:00Z' }, sample[1]])[0].isOpen, false);
});

test('California provider normalization respects stable IDs, excludes shows, and retains fallback', async () => {
  const file = fs.readFileSync(new URL('../worker/src/disneyland-rides.js', import.meta.url), 'utf8');
  const { disneylandRidesForPark } = await import('data:text/javascript;charset=utf-8,' + encodeURIComponent(file));
  const code = section('function normalizeName(', 'async function fetchFreshParkRides(')
    + section('async function fetchThemeParksRides(', 'async function addDisplayFallbacks(');
  const now = new Date().toISOString();
  const theme = { liveData: [
    { id:'tp-haunted', name:'Haunted Mansion Holiday', status:'OPERATING', queue:{STANDBY:{waitTime:35}},lastUpdated:now },
    { id:'tp-single', name:'Tiana\'s Bayou Adventure Single Rider', status:'OPERATING', queue:{STANDBY:{waitTime:0}},lastUpdated:now },
    { id:'tp-tiki', name:'Walt Disney\'s Enchanted Tiki Room',status:'OPERATING',queue:{STANDBY:{waitTime:0}},lastUpdated:now }
  ] };
  const queue = { lands:[{ name:'New Orleans Square', rides:[
    {id:325,name:'Haunted Mansion Holiday',is_open:true,wait_time:30,last_updated:now },
    {id:14326,name:'Tiana\'s Bayou Adventure Single Rider',is_open:true,wait_time:0,last_updated:now }
  ]}], rides:[] };
  const context=vm.createContext({
    Date, Map, Number, String, Array, Math, LIVE_FRESHNESS_MS:15*60*1000,
    VERSION:'test', fetch:async (url)=>({ok:true, json:async()=>String(url).includes('themeparks.wiki')?theme:queue})
  });
  vm.runInContext(code, context);
  const park={id:16,themeParksId:'test-id',resortId:'dlr',rides:disneylandRidesForPark(16)};
  const primary=await vm.runInContext('fetchThemeParksRides',context)(16,park,{});
  const fallback=await vm.runInContext('fetchQueueTimesRides',context)(16,park);
  assert.deepEqual(Array.from(primary, ride => ride.id), ['dl:haunted-mansion']);
  assert.equal(primary[0].sourceId,'tp-haunted');
  assert.equal(primary[0].waitTime,35);
  assert.deepEqual(Array.from(fallback, ride => ride.id), ['dl:haunted-mansion']);
  assert.equal(fallback[0].sourceId,'325');
  assert.equal(fallback[0].waitTime,30);
  assert.equal(primary.some(ride=>ride.id==='dl:tianas'),false);
});


test('Resorts view is the fourth accessible tab and preserves glass navigation layout', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../assets/css/app.css', import.meta.url), 'utf8');
  const app = fs.readFileSync(new URL('../assets/js/app.js', import.meta.url), 'utf8');
  const nav = [...html.matchAll(/data-view-target="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(nav, ['explore', 'watching', 'resorts', 'settings']);
  assert.match(html, /id="view-resorts" class="view-panel"/);
  assert.match(css, /grid-template-columns:repeat\(4,minmax\(0,1fr\)\)/);
  assert.match(css, /grid-template-columns:repeat\(4,auto\)/);
  assert.match(css, /\.resort-card\.selected/);
  assert.match(css, /\.resort-card\.unavailable/);
  assert.match(css, /\.resort-card:focus-visible/);
  assert.match(css, /prefers-reduced-motion:reduce/);
  assert.match(app, /function renderResorts\(\)/);
  assert.match(app, /data-resort=/);
  assert.match(app, /disabled aria-disabled/);
  assert.match(app, /parksForResort\(state.selectedResortId\)\.map/);
  assert.match(app, /activeResort.name/);
});

test('Stored resort state migrates old WDW settings and rejects disabled destinations', () => {
  const script = fs.readFileSync(new URL('../assets/js/store.js', import.meta.url), 'utf8')
    .replace(/^import .*;\n/, '')
    .replace(/export class Store/, 'class Store')
    .replace(/export const store = new Store\(\);/, '');
  const catalog = { wdw:{id:'wdw',enabled:true}, dlr:{id:'dlr',enabled:false} };
  const resorts = [catalog.wdw,catalog.dlr];
  const parks = [{id:6,resortId:'wdw'},{id:5,resortId:'wdw'},{id:16,resortId:'dlr'}];
  const enabledParks = parks.filter(p=>catalog[p.resortId].enabled);
  const parkList = id => enabledParks.filter(p=>p.resortId===id);
  const storage = new Map();
  storage.set('parkpulse.rideWatcher.v1', JSON.stringify({
    selectedParkId:5,
    rules:[{rideId:'epcot:figment',parkId:5,rideName:'Figment'}],
    favorites:['epcot:figment'],accent:'violet',useLocalTime:false
  }));
  const context=vm.createContext({
    Number,String,Date,Array,Set,JSON,EventTarget,structuredClone,
    CustomEvent:class extends Event{constructor(name,opts){super(name);this.detail=opts.detail;}},
    RESORTS:resorts,PARKS:enabledParks,parksForResort:parkList,
    resortForPark:id=>resorts.find(r=>r.id===parks.find(p=>p.id===Number(id))?.resortId),
    window:{PARKPULSE_CONFIG:{DEFAULT_PARK_ID:6}},
    localStorage:{getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,value)}
  });
  const StoreType=vm.runInContext(script+'\nStore',context);
  const instance=new StoreType();
  assert.equal(instance.snapshot.selectedResortId,'wdw');
  assert.equal(instance.snapshot.selectedParkId,5);
  assert.equal(instance.snapshot.lastParkByResort.wdw,5);
  assert.deepEqual(Array.from(instance.snapshot.favorites),['epcot:figment']);
  assert.equal(instance.snapshot.rules[0].rideId,'epcot:figment');
  assert.equal(instance.snapshot.accent,'violet');
  assert.equal(instance.snapshot.useLocalTime,false);
  assert.equal(instance.selectResort('dlr'),false);
  assert.equal(instance.selectPark(16),false);
  assert.equal(instance.snapshot.selectedParkId,5);
  assert.equal(instance.selectPark(6),true);
  assert.equal(instance.snapshot.lastParkByResort.wdw,6);
  instance.update(state=>{state.activeView='resorts'},'view');
  assert.equal(instance.selectResort('wdw'),true);
  assert.equal(instance.snapshot.activeView,'resorts');
  assert.equal(instance.snapshot.selectedParkId,6);
  const reloaded=new StoreType();
  assert.equal(reloaded.snapshot.selectedParkId,6);
  assert.equal(reloaded.snapshot.selectedResortId,'wdw');
  assert.equal(reloaded.snapshot.rules[0].rideId,'epcot:figment');
});

test('When Disneyland is enabled later, selection remembers each resort last park', () => {
  const script=fs.readFileSync(new URL('../assets/js/store.js',import.meta.url),'utf8')
    .replace(/^import .*;\n/,'').replace(/export class Store/,'class Store')
    .replace(/export const store = new Store\(\);/,'');
  const resorts=[{id:'wdw',enabled:true},{id:'dlr',enabled:true}];
  const parks=[{id:6,resortId:'wdw'},{id:5,resortId:'wdw'},{id:16,resortId:'dlr'},{id:17,resortId:'dlr'}];
  const storage=new Map();
  const context=vm.createContext({
    Number,String,Date,Array,Set,JSON,EventTarget,structuredClone,
    CustomEvent:class extends Event{constructor(name,opts){super(name);this.detail=opts.detail;}},
    RESORTS:resorts,PARKS:parks,
    parksForResort:id=>parks.filter(p=>p.resortId===id),
    resortForPark:id=>resorts.find(r=>r.id===parks.find(p=>p.id===Number(id))?.resortId),
    window:{PARKPULSE_CONFIG:{DEFAULT_PARK_ID:6}},
    localStorage:{getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,value)}
  });
  const StoreType=vm.runInContext(script+'\nStore',context);
  const instance=new StoreType();
  assert.equal(instance.selectPark(5),true);
  assert.equal(instance.selectResort('dlr'),true);
  assert.equal(instance.snapshot.selectedParkId,16);
  assert.equal(instance.selectPark(17),true);
  assert.equal(instance.selectResort('wdw'),true);
  assert.equal(instance.snapshot.selectedParkId,5);
  assert.equal(instance.selectResort('dlr'),true);
  assert.equal(instance.snapshot.selectedParkId,17);
  const next=new StoreType();
  assert.equal(next.snapshot.selectedResortId,'dlr');
  assert.equal(next.snapshot.selectedParkId,17);
  assert.equal(next.selectResort('wdw'),true);
  assert.equal(next.snapshot.selectedParkId,5);
});


test('Shared ride keys resolve to the correct enabled resort', async () => {
  const source=fs.readFileSync(new URL('../assets/js/catalog.js',import.meta.url),'utf8');
  const catalog=await import('data:text/javascript;charset=utf-8,'+encodeURIComponent(source));
  for(const [key,park] of [['mk:space-mountain',6],['epcot:remy',5],['dhs:rise',7],['ak:everest',8]]) {
    assert.equal(catalog.parkIdForRideKey(key),park);
  }
  assert.equal(catalog.parkIdForRideKey('dl:space-mountain'),16);
  assert.equal(catalog.parkIdForRideKey('dca:guardians'),17);
  assert.equal(catalog.parkIdForRideKey('dl:space-mountain',{includeDisabled:true}),16);
  assert.equal(catalog.parkIdForRideKey('dca:guardians',{includeDisabled:true}),17);
  assert.equal(catalog.parkIdForRideKey('invalid'),null);
  assert.equal(catalog.parkIdForRideKey(''),null);
  const app=fs.readFileSync(new URL('../assets/js/app.js',import.meta.url),'utf8');
  assert.match(app,/const sharedParkId = parkIdForRideKey\(deepLinkRide\)/);
  assert.match(app,/store\.selectPark\(sharedParkId\)/);
  assert.match(app,/const active = sharedParkId != null \? "explore"/);
  assert.match(app,/if \(deepLinkRide && rideData\.rideById\(deepLinkRide\)\) openRide\(deepLinkRide\)/);
});

test('Live refresh is scoped to visible resorts and cross-resort watches', () => {
  const app=fs.readFileSync(new URL('../assets/js/app.js',import.meta.url),'utf8');
  const code=app.slice(app.indexOf('function parkIdsToRefresh('),app.indexOf('async function triggerPullRefresh('));
  const parks=[
    {id:6,resortId:'wdw'},{id:5,resortId:'wdw'},{id:7,resortId:'wdw'},{id:8,resortId:'wdw'},
    {id:16,resortId:'dlr'},{id:17,resortId:'dlr'}
  ];
  const context=vm.createContext({
    Set,Number,Array,PARKS:parks,store:{snapshot:{}},
    parksForResort:id=>parks.filter(p=>p.resortId===id),
    rideData:{ refresh:opts=>opts }
  });
  vm.runInContext(code,context);
  const fn=vm.runInContext('parkIdsToRefresh',context);
  const selected={selectedResortId:'dlr',rules:[{parkId:6,rideId:'mk:space-mountain'},{parkId:5,rideId:'epcot:remy'},{parkId:17,rideId:'dca:guardians'}]};
  assert.deepEqual(Array.from(fn(selected)),[16,17,6,5]);
  assert.deepEqual(Array.from(fn({selectedResortId:'wdw',rules:[]})),[6,5,7,8]);
  assert.deepEqual(Array.from(fn({selectedResortId:'dlr',rules:[{parkId:999}]})),[16,17]);
  assert.match(app,/const sharedParkId = parkIdForRideKey\(deepLinkRide\)/);
  assert.doesNotMatch(app,/rideData\.refresh\(\)/);
});

test('Resort changes refresh all selected parks even with cached data', () => {
  const app=fs.readFileSync(new URL('../assets/js/app.js',import.meta.url),'utf8');
  const start=app.indexOf('  store.addEventListener("change", (e) => {');
  const end=app.indexOf('  // A shared ride link',start);
  assert(start>=0 && end>start, 'store change event handler must exist');
  let listener=null, refreshes=0, fullRenders=0;
  const context=vm.createContext({
    store:{addEventListener:(event,callback)=>{assert.equal(event,'change');listener=callback;}},
    refreshRelevantParks:()=>{refreshes++;},
    renderRideResults:()=>{},render:()=>{fullRenders++;},
    nextUpOffset:4,rulesSynced:true
  });
  vm.runInContext(app.slice(start,end),context);
  assert.equal(typeof listener,'function');
  listener({detail:{reason:'resort'}});
  assert.equal(refreshes,1,'resort switch should fetch even if a park is already cached');
  assert.equal(fullRenders,1);
  listener({detail:{reason:'park'}});
  assert.equal(refreshes,1,'ordinary park selection should not trigger a redundant full-resort fetch');
  listener({detail:{reason:'rules'}});
  assert.equal(refreshes,2,'cross-resort watch changes should still refresh');
  const clickHandler=app.slice(
    app.indexOf("document.querySelectorAll('[data-resort]').forEach"),
    app.indexOf("document.querySelectorAll('[data-next-up-another]')")
  );
  assert.match(clickHandler,/store\.selectResort\(resortId\)/);
  assert.doesNotMatch(clickHandler,/rideData\.refresh\(/,
    'resort click and change-event handlers must not issue duplicate requests');
});

test('In-flight refresh queues a newly selected resort rather than silently dropping it', async () => {
  const api=fs.readFileSync(new URL('../assets/js/api.js',import.meta.url),'utf8');
  const code=api.slice(api.indexOf('export class RideData'),api.indexOf('export const rideData')).replace('export ','');
  const calls=[];
  let releaseFirst;
  const first=new Promise(resolve=>{releaseFirst=resolve;});
  const data=(id)=>({rides:[{id:id===16?'dl:test':'mk:test',parkId:id}],parkHours:null,crowdLevel:null});
  const ctx=vm.createContext({
    EventTarget,Event,Map,Set,JSON,Date,Number,Promise,
    PARKS:[{id:6},{id:16}],navigator:{onLine:true},
    fetchPark:async id=>{calls.push(id);if(id===6)await first;return data(id);},
    localStorage:{getItem:()=>null,setItem:()=>{}}
  });
  vm.runInContext(code+';globalThis.instance=new RideData()',ctx);
  const instance=ctx.instance;
  const one=instance.refresh({parkIds:[6]});
  await Promise.resolve();
  await instance.refresh({parkIds:[16]});
  assert.equal(instance.ridesForPark(16).length,0);
  releaseFirst();
  await one;
  for(let i=0;i<15 && instance.ridesForPark(16).length===0;i++)await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,[6,16]);
  assert.equal(instance.ridesForPark(16)[0].id,'dl:test');
  assert.equal(instance.ridesForPark(6)[0].id,'mk:test');
});


test('Six-park Worker polling uses at most two concurrent requests in catalog order', async () => {
  const block=section('async function fetchCurrentRideSnapshot(', 'async function runManualRefresh(');
  const input=[5,6,7,8,16,17];
  const parks=new Map(input.map(id=>[id,{name:String(id)}]));
  let active=0,peak=0;
  const fetched=[];
  const context=vm.createContext({
    Map,Promise,PARKS:parks,
    fetchFreshParkRides:async id=>{
      active++;peak=Math.max(peak,active);fetched.push(id);
      await new Promise(resolve=>setImmediate(resolve));
      active--;
      return {rides:[{id:'ride-'+id,parkId:id}],primaryAvailable:true,fallbackUsed:id===17};
    }
  });
  vm.runInContext(block,context);
  const result=await vm.runInContext('fetchCurrentRideSnapshot({})',context);
  assert.equal(peak,2);
  assert.deepEqual(fetched,input);
  assert.deepEqual(Array.from(result.rides,ride=>ride.parkId),input);
  assert.equal(result.primaryParks,6);
  assert.equal(result.fallbackParks,1);
});

test('Cross-resort alerts keep WDW and Disneyland Space Mountains separate', async () => {
  const now=Date.now();
  const rides=[
    {id:'mk:space-mountain',parkId:6,name:'Space Mountain',isOpen:true,waitTime:20,updatedAt:now},
    {id:'dl:space-mountain',parkId:16,name:'Space Mountain',isOpen:true,waitTime:25,updatedAt:now}
  ];
  const subs=[
    {endpoint:'wdw',watch_ids:JSON.stringify([{rideId:'mk:space-mountain',parkId:6,threshold:30,reopen:false}])},
    {endpoint:'dlr',watch_ids:JSON.stringify([{rideId:'dl:space-mountain',parkId:16,threshold:30,reopen:false}])},
    {endpoint:'other',watch_ids:JSON.stringify([{rideId:'epcot:spaceship-earth',parkId:5,threshold:30,reopen:false}])}
  ];
  const queued=[];
  const grouped=items=>{
    const result=new Map();
    for(const ride of items){
      if(!result.has(ride.parkId))result.set(ride.parkId,[]);
      result.get(ride.parkId).push(ride);
    }
    return result;
  };
  const env={DB:{prepare:()=>({all:async()=>({results:subs}),bind:()=>({run:async()=>({})})})}};
  const ctx=vm.createContext({
    Date,Number,String,JSON,console,Map,Set,
    env,LIVE_FRESHNESS_MS:15*60*1000,
    PARKS:new Map([
      [6,{name:'Magic Kingdom',rides:[{key:'mk:space-mountain'}]}],
      [16,{name:'Disneyland Park',rides:[{key:'dl:space-mountain'}]}]
    ]),
    parkTimezone:id=>id===16?'America/Los_Angeles':'America/New_York',
    zoneParts:()=>({hour:13}),
    readPriorRideState:async()=>rides.map(ride=>({...ride,waitTime:65})),
    fetchCurrentRideSnapshot:async()=>({rides}),
    groupByPark:grouped,
    ensureNotificationSchema:async()=>{},
    normalizeRules:rules=>rules,
    ruleMatchesRide:(rule,ride)=>String(rule.rideId)===String(ride.id),
    notificationRideName:ride=>ride.name,
    safeTag:id=>String(id).replace(':','-'),
    enqueueRideAlerts:async(_,alerts)=>{queued.push(...alerts);return alerts.length;},
    sendPush:async()=>true,
    processPendingRideAlerts:async()=>({delivered:2,pending:0,retried:0,failed:0,discarded:0}),
    writeCurrentRideSnapshot:async()=>{}
  });
  vm.runInContext(watcher,ctx);
  await vm.runInContext('runRideWatch(env)',ctx);
  assert.equal(queued.length,2);
  assert.deepEqual(queued.map(alert=>alert.endpoint).sort(),['dlr','wdw']);
  const dlr=queued.find(alert=>alert.endpoint==='dlr');
  const wdw=queued.find(alert=>alert.endpoint==='wdw');
  assert.equal(dlr.rideId,'dl:space-mountain');
  assert.match(dlr.payload.body,/Disneyland Park/);
  assert.match(dlr.payload.url,/ride=dl%3Aspace-mountain/);
  assert.equal(wdw.rideId,'mk:space-mountain');
  assert.match(wdw.payload.body,/Magic Kingdom/);
  assert.match(wdw.payload.url,/ride=mk%3Aspace-mountain/);
});

test('Ride history returns its own park timezone and park-day bounds', async () => {
  const now=Date.parse('2026-07-04T20:00:00Z');
  const history=section('async function getRideHistory(','async function getRideInsights(');
  const starts=[];
  const ctx=vm.createContext({
    Date,Number,String,Promise,
    catalogRideByKey:key=>({parkId:key.startsWith('dl:')?16:6}),
    parkTimezone:id=>id===16?'America/Los_Angeles':'America/New_York',
    parkDayStartMs:(date,zone)=>zone==='America/Los_Angeles'
      ? Date.parse('2026-07-04T10:00:00Z') : Date.parse('2026-07-04T07:00:00Z'),
    env:{DB:{prepare:()=>({bind(...args){starts.push(args);return{all:async()=>({results:[]})}}})}}
  });
  vm.runInContext(history,ctx);
  const california=await vm.runInContext("getRideHistory(env,'dl:space-mountain','today',"+now+")",ctx);
  const florida=await vm.runInContext("getRideHistory(env,'mk:space-mountain','today',"+now+")",ctx);
  assert.equal(california.timezone,'America/Los_Angeles');
  assert.equal(california.startAt,'2026-07-04T10:00:00.000Z');
  assert.equal(florida.startAt,'2026-07-04T07:00:00.000Z');
  assert.equal(starts[0][0],'dl:space-mountain');
  assert.equal(starts[0][1],Date.parse('2026-07-04T10:00:00Z'));
});


test('Every frontend shared-catalog import is re-exported through data.js', () => {
  const app=fs.readFileSync(new URL('../assets/js/app.js',import.meta.url),'utf8');
  const api=fs.readFileSync(new URL('../assets/js/api.js',import.meta.url),'utf8');
  const data=fs.readFileSync(new URL('../assets/js/data.js',import.meta.url),'utf8');
  const catalog=fs.readFileSync(new URL('../assets/js/catalog.js',import.meta.url),'utf8');
  const declared=new Set([...catalog.matchAll(/export (?:const|function) ([A-Za-z0-9_]+)/g)].map(match=>match[1]));
  const exported=data.match(/export \{ ([^}]+) \} from "\.\/catalog\.js/)?.[1] || '';
  const forwarded=new Set(exported.split(',').map(s=>s.trim()));
  for(const file of [app,api]) {
    const imports=[...file.matchAll(/import \{ ([^}]+) \} from "\.\/data\.js/g)];
    for(const [,keys] of imports) for(const key of keys.split(',').map(s=>s.trim())) {
      if(declared.has(key))assert(forwarded.has(key),'data.js forgot to re-export '+key);
    }
  }
  assert(forwarded.has('parkIdForRideKey'));
});


test('Settings tab uses a fully closed, symmetric outline gear across glass modes', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const settings = html.match(/<button id="nav-settings"[\s\S]*?<\/button>/)?.[0];
  assert(settings, 'Settings tab exists');
  assert.match(settings, /<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">/);
  const d = settings.match(/<path d="([^"]+)"\/>/)?.[1];
  assert(d && /^M[\d.\s]+(?:L[\d.\s]+)+Z$/.test(d), 'gear path is explicitly closed');
  const points = [...d.matchAll(/(?:M|L)([\d.]+)\s+([\d.]+)/g)].map(match => [+match[1], +match[2]]);
  assert.equal(points.length, 40, '8 identical five-point teeth');
  for (let i=0; i<20; i++) {
    assert(Math.abs(points[i][0] + points[i+20][0] - 24) < 0.02, 'opposite X coordinates are symmetrical');
    assert(Math.abs(points[i][1] + points[i+20][1] - 24) < 0.02, 'opposite Y coordinates are symmetrical');
  }
  assert.match(settings, /<circle cx="12" cy="12" r="2.85"\/>/);
  assert.doesNotMatch(settings, /M12 15\.5A3\.5 3\.5|M9\.671 4\.136/);
  assert.match(settings, /<span>Settings<\/span>/);
});


test('Liquid dock uses four equal phone slots and four desktop slots', () => {
  const css=fs.readFileSync(new URL('../assets/css/app.css',import.meta.url),'utf8');
  const oldThreeCols=/grid-template-columns:repeat\(3,(?:auto|1fr)\)!important/;
  assert.doesNotMatch(css,oldThreeCols);
  assert.match(css,/grid-template-columns:repeat\(4,minmax\(0,1fr\)\)!important/);
  assert.match(css,/grid-template-columns:repeat\(4,auto\)!important/);
  assert.match(css,/\.resort-card\.selected::after/);
  assert.match(css,/\.resort-card-status\.selected/);
  const app=fs.readFileSync(new URL('../assets/js/app.js',import.meta.url),'utf8');
  const clickHandler=app.slice(app.indexOf("document.querySelectorAll('[data-resort]').forEach"),app.indexOf("document.querySelectorAll('[data-next-up-another]')"));
  assert.doesNotMatch(clickHandler,/selectView\("explore"\)/);
  const store=fs.readFileSync(new URL('../assets/js/store.js',import.meta.url),'utf8');
  const selection=store.slice(store.indexOf("selectResort(resortId)"),store.indexOf("selectPark(parkId)"));
  assert.doesNotMatch(selection,/activeView\s*=\s*"explore"/);
});


test('Frosted and Liquid Glass snap their backdrop tint on tab changes', () => {
  const app=fs.readFileSync(new URL('../assets/js/app.js',import.meta.url),'utf8');
  const css=fs.readFileSync(new URL('../assets/css/app.css',import.meta.url),'utf8');
  const section=app.slice(app.indexOf('function selectView(name) {'),app.indexOf('function sortedRides('));
  assert(section.startsWith('function selectView(name) {'));
  assert.match(css, /:root\.glass-color-snap:is\(\[data-preview-surface="liquid"\],\[data-preview-surface="neutral"\]\) \.settings-group/);
  for(const surface of ['liquid','neutral']){
    const classes=new Set(),frames=[];
    const root={
      dataset:{previewSurface:surface},
      classList:{add:value=>classes.add(value),remove:value=>classes.delete(value)}
    };
    const views={
      explore:{childElementCount:1,offsetWidth:300,classList:{toggle(){}}},
      settings:{childElementCount:1,offsetWidth:300,classList:{toggle(){}}}
    };
    const links=['explore','settings'].map(name=>({
      dataset:{viewTarget:name},classList:{toggle(){}},
      setAttribute(){},removeAttribute(){}
    }));
    const ctx=vm.createContext({
      views,document:{documentElement:root,querySelectorAll:()=>links},
      store:{update(){}},requestAnimationFrame:callback=>frames.push(callback),
      window:{scrollTo(){}},Object,render(){throw new Error('Should reuse existing view nodes');}
    });
    vm.runInContext(section,ctx);
    vm.runInContext('selectView("settings")',ctx);
    assert(classes.has('glass-color-snap'),surface+' must snap before painting the new page');
    assert.equal(frames.length,1,surface+' must schedule snap cleanup');
    frames.shift()();
    assert(!classes.has('glass-color-snap'),surface+' must restore transitions next frame');
    vm.runInContext('selectView("explore")',ctx);
    assert(classes.has('glass-color-snap'),surface+' must also snap on return navigation');
  }
});

test('Both glass styles disable the page-level fade that repaints WebKit blur layers', () => {
  const css=fs.readFileSync(new URL('../assets/css/app.css',import.meta.url),'utf8');
  // The base fade animates opacity/transform over 200ms. That puts frosted
  // backdrop-filter descendants in a temporary compositing group.
  assert.match(css,/\.view-panel\{display:none;animation:fade \.2s ease\}/);
  assert.match(css,/:root:is\(\[data-preview-surface="liquid"\],\[data-preview-surface="neutral"\]\) \.view-panel\.active\{\s*animation:none!important;\s*\}/);
  assert.match(css,/:root:is\(\[data-preview-surface="liquid"\],\[data-preview-surface="neutral"\]\) \.view-panel\{\s*transform:none;\s*\}/);
});

test('2.0 mobile header clears translucent iOS safe area without changing desktop layout', () => {
  const css=fs.readFileSync(new URL('../assets/css/app.css',import.meta.url),'utf8');
  assert.equal((css.match(/padding-top:calc\(env\(safe-area-inset-top,0px\) \+ 30px\)/g)||[]).length,2);
  assert.doesNotMatch(css,/\.topbar\{[^}]*padding-top:calc\(env\(safe-area-inset-top,0px\) \+ 14px\)/);
  assert.match(css,/@media \(min-width:1024px\) \{[\s\S]*?\.topbar\{\s*min-height:84px;\s*padding-top:16px;/);
  assert.match(css,/ParkPulse 2\.0: Keep the mobile wordmark/);
});


test('2.1 park overview only counts fresh known statuses and uses a live median', () => {
  const frontend = fs.readFileSync(new URL('../assets/js/app.js', import.meta.url), 'utf8');
  const start = frontend.indexOf('function dashboardMetrics(');
  const end = frontend.indexOf('function dashboardMetricsMarkup(', start);
  assert(start >= 0 && end > start);
  const rides = [
    {isOpen:true, waitTime:10, operationalStatus:'OPERATING'},
    {isOpen:true, waitTime:20, operationalStatus:'OPERATING'},
    {isOpen:false, waitTime:null, operationalStatus:'DOWN'},
    {isOpen:true, waitTime:99, operationalStatus:'OPERATING', stale:true},
    {isOpen:false, sourceMissing:true, operationalStatus:'UNKNOWN'}
  ];
  const context = vm.createContext({
    Number, Math,
    rideData:{ridesForPark:()=>rides},
    isRideStale:ride=>Boolean(ride.stale),
    crowdPresentation:crowd=>crowd || {kind:'none'},
    ticketedEventState:()=>null
  });
  vm.runInContext(frontend.slice(start, end), context);
  const calculate = vm.runInContext('dashboardMetrics', context);
  const open = calculate(6, {}, {key:'open'}, {kind:'level',level:4,label:'Light'});
  assert.equal(open.operating,2);
  assert.equal(open.known,3);
  assert.equal(open.medianWait,15);
  assert.equal(open.crowdLevel,4);
  assert.equal(calculate(6, {}, {key:'event'}, {kind:'level',level:4}).crowdLevel,null);
  assert.equal(calculate(6, {}, {key:'closed'}, {kind:'level',level:4}).medianWait,null);
  const liveHandoff = calculate(6, {}, {key:'transition'}, {kind:'level',level:4});
  assert.equal(liveHandoff.operating,2);
  assert.equal(liveHandoff.medianWait,15);
  assert.equal(liveHandoff.crowdLevel,null);
  rides.splice(0, rides.length, {isOpen:false, operationalStatus:'CLOSED'}, {isOpen:true, stale:true, waitTime:45});
  const pausedHandoff = calculate(6, {}, {key:'transition'}, null);
  assert.equal(pausedHandoff.operating,null);
  assert.equal(pausedHandoff.known,null);
  assert.equal(pausedHandoff.medianWait,null);
  assert.equal(calculate(6, {}, {key:'open'}, null).operating,0);
  rides.splice(0);
  assert.equal(calculate(6, {}, {key:'open'}, null).operating,null);
  assert.equal(calculate(6, {}, {key:'open'}, null).medianWait,null);
});

test('2.1 dashboard is optional and local while ride browsing remains always available', () => {
  const frontend = fs.readFileSync(new URL('../assets/js/app.js', import.meta.url), 'utf8');
  const storeCode = fs.readFileSync(new URL('../assets/js/store.js', import.meta.url), 'utf8');
  assert.match(frontend, /dashboardOverview|dashboard-overview/);
  assert.match(frontend, /dashboardWatchesMarkup\(state\)/);
  assert.match(frontend, /dashboardDensitySelect/);
  assert.match(frontend, /dashboardWorthToggle/);
  assert.match(frontend, /dashboardCrowdToggle/);
  assert.match(frontend, /rideListMarkup\(state\)/);
  assert.doesNotMatch(frontend.slice(frontend.indexOf('function renderExplore('), frontend.indexOf('function renderResorts(')), /hero-card/);
  assert.match(storeCode, /density: "compact"/);
  assert.match(storeCode, /showWatches: true/);
  assert.match(storeCode, /showHours: false/);
});

test('Explore distinguishes initial or retry loading, search results, and feed errors', () => {
  const app = fs.readFileSync(new URL('../assets/js/app.js', import.meta.url), 'utf8');
  let parkRides = [];
  const rideData = { ridesForPark: () => parkRides, refreshing: false, updatedAt: null, error: null };
  const render = vm.runInNewContext(
    app.slice(app.indexOf('function rideListMarkup('), app.indexOf('function bindRideCards(')) + ';rideListMarkup',
    { rideData, sortedRides: (rides, state) => state.query ? [] : rides, rideCard: ride => ride.name, escapeHtml: String }
  );
  const state = { selectedParkId: 6, query: '' };
  assert.match(render(state), /role="status">Loading live waits/);
  rideData.refreshing = true;
  assert.match(render(state), /Loading live waits/);
  rideData.refreshing = false;
  rideData.error = "ParkPulse couldn't reach live ride data.";
  assert.match(render(state), /couldn't reach live ride data/);
  rideData.refreshing = true;
  assert.match(render(state), /Loading live waits/);
  rideData.refreshing = false;
  rideData.updatedAt = '2026-12-04T01:00:00Z';
  rideData.error = null;
  assert.match(render(state), /No ride data is available/);
  parkRides = [{ name: 'Test Mountain' }];
  assert.equal(render(state), 'Test Mountain');
  rideData.refreshing = true;
  assert.match(render({ ...state, query: 'unknown' }), /No rides match that search/);
});

test('time-zone setting describes the chosen park time rather than Orlando', () => {
  const app = fs.readFileSync(new URL('../assets/js/app.js', import.meta.url), 'utf8');
  assert.match(app, /Turn off to use each park’s local time/);
  assert.doesNotMatch(app, /Turn off for Orlando time/);
});

test('freshness copy distinguishes the park check, wait posts, and status updates', () => {
  const code = app.slice(app.indexOf('function dashboardRefreshCopy('), app.indexOf('function renderRefreshCopy('))
    + app.slice(app.indexOf('function rideStatus('), app.indexOf('function toast('));
  const rideData = { refreshing: false, updatedAt: 'app', checkedAt() { return this.updatedAt; } };
  const ctx = vm.createContext({
    rideData, store: { snapshot: {selectedParkId: 6} }, relativeTime: timestamp => timestamp === 'app' ? 'just now' : '5m ago',
    isRideStale: ride => Boolean(ride.stale), minutesLabel: String
  });
  vm.runInContext(code, ctx);
  assert.equal(vm.runInContext('dashboardRefreshCopy()', ctx), 'Checked just now');
  assert.equal(vm.runInContext('rideStatus({isOpen:true, waitTime:0, lastUpdated:"ride"}).updated', ctx), 'Wait posted 5m ago');
  assert.equal(vm.runInContext('rideStatus({isOpen:true, waitTime:null}).updated', ctx), 'Status updated 5m ago');
  assert.equal(vm.runInContext('rideStatus({isOpen:false}).updated', ctx), 'Status updated 5m ago');
  assert.equal(vm.runInContext('rideStatus({isOpen:true, stale:true}).updated', ctx), 'Last seen 5m ago');
  rideData.refreshing = true;
  assert.equal(vm.runInContext('dashboardRefreshCopy()', ctx), 'Checking…');
  Object.assign(rideData, { refreshing: false, updatedAt: null, error: 'feed unavailable' });
  assert.equal(vm.runInContext('dashboardRefreshCopy()', ctx), 'Check unavailable');
});

test('crowd unavailability distinguishes event, transition, missing hours, and sparse data', () => {
  const reason = vm.runInNewContext(app.slice(app.indexOf('function crowdUnavailableReason('),
    app.indexOf('function dashboardMetricsMarkup(')) + ';crowdUnavailableReason');
  assert.equal(reason({key:'event'}, {available:true}), 'Paused for event');
  assert.equal(reason({key:'transition'}, null), 'Event transition');
  assert.equal(reason({key:'unknown'}, null), 'Hours unavailable');
  assert.equal(reason({key:'open'}, {reason:'building'}), 'Not enough data');
  assert.equal(reason({key:'open'}, {reason:'ticketed-event'}), 'Paused for event');
});

test('Today expires at 3 am park time across both US clock changes', () => {
  const ctx=vm.createContext({parkTimezone:id=>id===6?'America/New_York':'America/Los_Angeles'});
  vm.runInContext(app.slice(app.indexOf('function zoneParts('),app.indexOf('function dateKeyInZone('))+
    app.slice(app.indexOf('function zonedDateToUtc('),app.indexOf('function durationExpiry(')),ctx);
  for (const [id,now,end] of [
    [6,'2026-03-07T21:00Z','2026-03-08T07:00Z'],[16,'2026-03-07T21:00Z','2026-03-08T10:00Z'],
    [6,'2026-10-31T21:00Z','2026-11-01T08:00Z'],[16,'2026-10-31T21:00Z','2026-11-01T11:00Z']
  ]) assert.equal(ctx.parkDayEnd(id,new Date(now)),Date.parse(end));
});

test('blocked or unreadable preferences do not overwrite saved watches', () => {
  for (const getItem of [()=>{throw new Error('disabled')},()=> 'null',()=>'{bad',()=> '{"rules":5}']) {
    let writes=0;
    const ctx=vm.createContext({EventTarget,CustomEvent,structuredClone,window:{},
      localStorage:{getItem,setItem:()=>writes++}});
    vm.runInContext(legacyStoreHarnessCode()+';store.selectPark(5);globalThis.s=store;',ctx);
    assert.equal(ctx.s.snapshot.selectedParkId,5);
    assert.equal(ctx.s.storageAvailable,false);
    assert.equal(writes,0);
  }
});

test('another tab can update watches without switching the current park', () => {
  const ctx=vm.createContext({EventTarget,CustomEvent,structuredClone,window:{},
    localStorage:{getItem:()=>null,setItem:()=>{}}});
  vm.runInContext(legacyStoreHarnessCode()+';globalThis.s=store;',ctx);
  const rule={rideId:'epcot:test-track',rideName:'Test Track',parkId:5,reopen:true};
  ctx.s.receiveWatches({key:'parkpulse.rideWatcher.v1',newValue:JSON.stringify({selectedParkId:5,rules:[rule]})});
  assert.equal(ctx.s.snapshot.selectedParkId,6);
  assert.equal(ctx.s.snapshot.rules[0].rideId,rule.rideId);
});

test('notification clicks stay in the app and retain valid ride links', async () => {
  const scope='https://app.example/', handlers={}, opened=[];
  const ctx=vm.createContext({URL,self:{registration:{scope},
    clients:{matchAll:async()=>[],openWindow:async u=>opened.push(u)},
    addEventListener:(name,fn)=>{handlers[name]=fn}}});
  vm.runInContext(fs.readFileSync(new URL('../service-worker.js',import.meta.url),'utf8'),ctx);
  for (const url of ['?ride=mk%3Aspace-mountain','https://unrelated.example/x','/rc-2-1/','https://[']) {
    let done;
    handlers.notificationclick({notification:{close(){},data:{url}},waitUntil:p=>{done=p}});
    await done;
  }
  assert.deepEqual(opened,[scope+'?ride=mk%3Aspace-mountain',scope,scope,scope]);
});

test('overlapping resort refreshes only queue parks outside the current request', async () => {
  const code=fs.readFileSync(new URL('../assets/js/api.js',import.meta.url),'utf8');
  const calls=[];
  let release;
  const pending=new Promise(resolve=>release=resolve);
  const ctx=vm.createContext({EventTarget,Event,PARKS:[{id:5},{id:6},{id:16}],navigator:{onLine:true},
    localStorage:{getItem:()=>null,setItem:()=>{}},
    fetchPark:async id=>{calls.push(id);await pending;return {rides:[]}}});
  vm.runInContext(code.slice(code.indexOf('export class RideData'),code.indexOf('export const rideData'))
    .replace('export ','')+';globalThis.r=new RideData();',ctx);
  const first=ctx.r.refresh({parkIds:[5,6]});
  await ctx.r.refresh({parkIds:[6,16]});
  await ctx.r.refresh({parkIds:[5,6,16]});
  release();
  await first;
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,[5,6,16]);
});
