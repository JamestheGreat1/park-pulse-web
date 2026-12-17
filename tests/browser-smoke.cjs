const assert = require('node:assert/strict');
const { version } = require('../version.json');
const { chromium } = require(require.resolve('playwright', { paths: [process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES || process.cwd()] }));
(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    let eventActive = false;
    let eventTransition = false;
    let transitionRideOpen = false;
    await context.route('https://parkpulse-api.jamesp5297.workers.dev/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/health') return; // Deliberately unresolved: UI must still work.
      const match = url.pathname.match(/\/api\/park\/(\d+)/);
      const now = Date.now();
      const iso = minutes => new Date(now + minutes * 60000).toISOString();
      const parkHours = {
        date: iso(0).slice(0, 10), timezone: 'UTC',
        openingTime: iso(-60), closingTime: iso(eventTransition ? -10 : 60),
        ticketedEvents: eventTransition ? [{ name: 'Test Party', openingTime: iso(40), closingTime: iso(120) }]
          : eventActive ? [{ openingTime: iso(-10), closingTime: iso(60) }] : []
      };
      const data = match ? {
        parkPulseFormat: 2, parkHours: match[1] === '6' ? parkHours : null, crowdLevel: { available: false, reason: 'building' },
        rides: [{
          id: match[1] === '5' ? 'epcot:test' : `test:${match[1]}`, name: 'Test Mountain',
          isOpen: !eventTransition || transitionRideOpen, waitTime: eventTransition && !transitionRideOpen ? null : 30, lastUpdated: iso(-5), source: 'test',
          typicalWait: 60, baselineReady: true, baselineDays: 10, baselineMinutes: 120
        }]
      } : {};
      await route.fulfill({ json: data });
    });
    await page.goto('http://127.0.0.1:8765/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => navigator.serviceWorker.controller);
    await page.waitForSelector('.dashboard-overview', { timeout: 5000 });
    assert.equal(await page.locator('.hero-card').count(), 0);
    assert.equal(await page.locator('.dashboard-stat').count(), 3);
    assert.equal(await page.locator('.dashboard-compact').count(), 1);
    assert.equal(await page.locator('.dashboard-watches').count(), 0);
    await page.locator('.dashboard-pick').getByText('Usually 60 min around now').waitFor();
    assert.match(await page.locator('.dashboard-pick-wait').innerText(), /30 min now/);
    assert.match(await page.locator('.refresh-copy').innerText(), /Checked just now/);
    assert.match(await page.locator('.ride-card .updated').first().innerText(), /Wait posted 5m ago/);
    await page.getByText('Not enough data', { exact: true }).waitFor();
    eventTransition = true;
    await page.getByRole('button', { name: 'Refresh live ride data' }).click();
    await page.locator('.dashboard-event-summary').getByText('Test Party').waitFor();
    assert.match(await page.locator('.dashboard-event-countdown').innerText(), /Starts in/);
    assert.equal(await page.locator('.dashboard-stat.stat-operating.stat-paused .dashboard-stat-value').innerText(), '—');
    assert.equal(await page.locator('.dashboard-regular-hours').count(), 0);
    await page.locator('#nav-settings').click();
    await page.locator('#dashboardHoursToggle').check();
    await page.locator('#nav-explore').click();
    assert.match(await page.locator('.dashboard-regular-hours').innerText(), /Regular hours/);
    transitionRideOpen = true;
    await page.getByRole('button', { name: 'Refresh live ride data' }).click();
    await page.locator('.dashboard-stat.stat-operating:not(.stat-paused) .stat-primary').getByText('1', { exact: true }).waitFor();
    assert.match(await page.locator('.dashboard-stat.stat-median').innerText(), /30/);
    eventTransition = false;
    eventActive = true;
    await page.getByRole('button', { name: 'Refresh live ride data' }).click();
    await page.getByText('Paused for event', { exact: true }).waitFor();
    assert.doesNotMatch(await page.locator('.dashboard-pick').innerText(), /Usually/);
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 320, height: 640 });
    assert.equal(await page.locator('.dashboard-crowd-note').evaluate(note => {
      const box = note.getBoundingClientRect();
      const card = note.closest('.dashboard-stat').getBoundingClientRect();
      return box.left >= card.left && box.right <= card.right && box.bottom <= card.bottom;
    }), true, 'Crowd note clips at 320px');
    await page.setViewportSize(viewport);
    eventActive = false;
    await page.getByRole('button', { name: 'Refresh live ride data' }).click();
    await page.getByText('Not enough data', { exact: true }).waitFor();
    for (const name of ['watching', 'resorts', 'settings', 'explore']) {
      await page.locator(`#nav-${name}`).click();
      assert.equal(await page.locator(`#nav-${name}`).getAttribute('aria-current'), 'page');
    }
    await page.locator('#nav-resorts').click();
    assert.equal(await page.locator('[data-resort="wdw"]').getAttribute('aria-pressed'), 'true');
    // Stable 2.0 must actually expose both resort choices, not the old
    // gated "Coming soon" card.
    assert.equal(await page.locator('[data-resort="dlr"]').isDisabled(), false);
    assert.doesNotMatch(await page.locator('[data-resort="dlr"]').innerText(), /Coming soon/);
    await page.locator('[data-resort="dlr"]').click();
    assert.equal(await page.locator('[data-resort="dlr"]').getAttribute('aria-pressed'), 'true');
    await page.locator('[data-resort="wdw"]').click();
    // The fourth nav item must remain reachable without clipping on a small phone.
    await page.setViewportSize({ width: 320, height: 640 });
    const mobileNav = await page.locator('.bottom-nav .nav-item').evaluateAll(items =>
      items.map(item => {
        const box = item.getBoundingClientRect();
        return { left: box.left, right: box.right, width: box.width };
      }));
    assert.equal(mobileNav.length, 4);
    assert(mobileNav.every(item => item.width >= 44 && item.left >= 0 && item.right <= 320));
    assert(mobileNav.every((item, index) => index === 0 || mobileNav[index - 1].right <= item.left + 1));
    // The viewport measurement is only meaningful while Resorts is visible.
    // View switching can finish after the previous click on faster runners.
    await page.locator('#nav-resorts').click();
    await page.locator('#view-resorts [data-resort="dlr"]').waitFor({ state: 'visible' });
    const resortCard = await page.locator('[data-resort="dlr"]').boundingBox();
    assert(resortCard && resortCard.x >= 0 && resortCard.x + resortCard.width <= 320);
    await page.setViewportSize({ width: 1440, height: 900 });
    const desktopNav = await page.locator('.bottom-nav .nav-item').evaluateAll(items =>
      items.map(item => item.getBoundingClientRect().width));
    assert.equal(desktopNav.length, 4);
    assert(desktopNav.every(width => width >= 108));
    await page.locator('[data-resort="wdw"]').click();
    assert.equal(await page.locator('#nav-resorts').getAttribute('aria-current'), 'page');
    await page.locator('#nav-explore').click();
    // 2.1.2: desktop dashboard columns should start together and not leave empty grid rows.
    const desktop = await page.evaluate(() => {
      const box = s => {
        const r = document.querySelector(s).getBoundingClientRect();
        return {x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width};
      };
      return {
        display:getComputedStyle(document.querySelector('.dashboard-intro-grid')).display,
        overview:box('.dashboard-overview'),
        actions:box('.dashboard-actions-stack'),
        toolbar:box('#view-explore .toolbar'),
        heading:box('#view-explore .dashboard-ride-heading')
      };
    });
    assert.equal(desktop.display,'grid');
    assert(Math.abs(desktop.overview.y-desktop.actions.y)<2,'Dashboard columns start at different heights');
    assert(Math.abs(desktop.overview.width-desktop.actions.width)<2,'Desktop columns have unequal widths');
    assert(desktop.actions.x>=desktop.overview.right+8,'Desktop columns overlap');
    assert(desktop.toolbar.x>=desktop.actions.x-1,'Toolbar drifts outside its column');
    assert(desktop.heading.y>=desktop.actions.bottom-1,'Attractions overlap dashboard');
    await page.setViewportSize({width:390,height:844});
    assert.equal(await page.locator('.dashboard-intro-grid').evaluate(el=>getComputedStyle(el).display),
      'contents','Mobile dashboard ordering changed');
    await page.setViewportSize({width:1440,height:900});
    await page.locator('#view-explore [data-park="5"]').click();
    assert.equal(await page.locator('#view-explore [data-park="5"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.evaluate(() => {
      const state = JSON.parse(localStorage.getItem('parkpulse.rideWatcher.v1'));
      return state.selectedResortId === 'wdw' && state.selectedParkId === 5 && state.lastParkByResort.wdw === 5;
    }), true);
    await page.locator('#nav-settings').click();
    await page.locator('#dashboardDensitySelect').selectOption('comfortable');
    await page.locator('#dashboardWorthToggle').uncheck();
    await page.locator('#dashboardHoursToggle').check();
    await page.locator('#dashboardCrowdToggle').uncheck();
    await page.locator('#nav-explore').click();
    assert.equal(await page.locator('.dashboard-compact').count(), 0);
    assert.equal(await page.locator('.dashboard-pick').count(), 0);
    assert.equal(await page.locator('.dashboard-stat').count(), 2);
    await page.locator('#nav-settings').click();
    await page.locator('#dashboardDensitySelect').selectOption('compact');
    await page.locator('#dashboardWorthToggle').check();
    await page.locator('#dashboardCrowdToggle').check();
    await page.locator('#nav-explore').click();
    await page.locator('#view-explore [data-open-ride]').first().click();
    await page.keyboard.press('Tab');
    await page.locator('#durationSelect').selectOption('3h');
    await page.locator('#watchForm button[type="submit"]').click();
    const deadline = await page.evaluate(() => JSON.parse(localStorage.getItem('parkpulse.rideWatcher.v1')).rules[0].expiresAt);
    assert.equal(await page.locator('.dashboard-watches').count(), 1);
    assert.match(await page.locator('.dashboard-watches').innerText(), /Test Mountain/);
    await page.locator('#view-explore [data-open-ride]').first().click();
    assert.equal(await page.locator('#durationSelect').inputValue(), 'keep');
    await page.locator('#thresholdToggle').click();
    await page.locator('#watchForm button[type="submit"]').click();
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('parkpulse.rideWatcher.v1')).rules[0].expiresAt), deadline);
    // Match the cache/version emitted by the shipped service worker, not a past release.
    const cacheName = `parkpulse-${version}`;
    assert(await page.evaluate(name => caches.has(name), cacheName), `Missing offline cache: ${cacheName}`);
    const cached = await page.evaluate(async name =>
      (await (await caches.open(name)).keys()).map(request => request.url), cacheName);
    for (const module of ['app', 'api', 'data', 'store', 'push', 'config', 'seasonal']) {
      assert(cached.some(url => url.endsWith(`/assets/js/${module}.js?v=${version}`)),
        `Missing cached module: ${module}`);
    }
    assert(cached.some(url => url.endsWith(`/assets/css/app.css?v=${version}`)),
      'Missing cached stylesheet');
    assert(cached.some(url => url.endsWith(`/manifest.webmanifest?v=${version}`)), 'Missing exact manifest request');
    assert(cached.some(url => url.endsWith('/version.json')), 'Missing cached version manifest');
    for (const photo of ['magic-kingdom','epcot','hollywood-studios','animal-kingdom','disneyland','california-adventure']) {
      assert(cached.some(url => url.endsWith('/assets/parks/'+photo+'.jpg')), 'Missing cached photo: '+photo);
    }
    await context.setOffline(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#view-explore [data-open-ride]', { timeout: 5000 });
    assert.equal(await page.locator('.hero-card').count(), 0);
    assert.equal(await page.locator('.dashboard-compact').count(), 1);
    assert.equal(await page.locator('.dashboard-watches').count(), 1);
    // The fixture has no park hours. The preference must persist offline,
    // but the dashboard should not render an empty hours line.
    assert.equal(await page.locator('.park-hours').count(), 0);
    assert.equal(await page.evaluate(() =>
      JSON.parse(localStorage.getItem('parkpulse.rideWatcher.v1')).dashboard.showHours
    ), true);
    assert.equal(await page.locator('#view-explore [data-park="5"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#nav-resorts').count(), 1);
    assert.match(await page.locator('#networkBanner').textContent(), /offline/i);
    await page.locator('.dashboard-overview .park-photo img').evaluate(img => img.decode());
    // Deep link from another WDW park must select its destination before showing
    // the ride, despite the last-saved resort/park and offline cache.
    await context.setOffline(false);
    await page.locator('#view-explore [data-park="6"]').click();
    await page.goto('http://127.0.0.1:8765/?ride=epcot:test', {waitUntil:'domcontentloaded'});
    await page.waitForSelector('#rideSheet:not(.hidden)', {timeout: 10000});
    assert.equal(await page.locator('#view-explore [data-park="5"]').getAttribute('aria-pressed'), 'true');
    assert.match(await page.locator('#sheetTitle').textContent(), /Test Mountain/);
    assert.deepEqual(errors, []);
    console.log('PASS: startup with hanging health, compact dashboard, preferences, navigation, keyboard dialog, expiration preservation, complete cache, offline relaunch');
    await context.close();

    // Staged multi-resort integration test: serve the public catalog in an
    // isolated fixture, with the network responses fully mocked.
    const fs = require('node:fs');
    const path = require('node:path');
    const catalogSource = fs.readFileSync(path.join(__dirname, '../assets/js/catalog.js'), 'utf8')
      .split('\n').map(line => {
        if (line.includes('id: "dlr"') || line.includes('id: 16,') || line.includes('id: 17,')) {
          return line.replace('enabled: false', 'enabled: true');
        }
        return line;
      }).join('\n');
    const stage = await browser.newContext({ serviceWorkers: 'block' });
    const stagedPage = await stage.newPage();
    const stagedErrors = [];
    const requestedParks = [];
    stagedPage.on('pageerror', error => stagedErrors.push(error.message));
    await stagedPage.route('**/assets/js/catalog.js*', async route =>
      route.fulfill({body:catalogSource,contentType:'application/javascript'}));
    await stagedPage.route('https://parkpulse-api.jamesp5297.workers.dev/**', async route => {
      const url = new URL(route.request().url());
      const match = url.pathname.match(/\/api\/park\/(\d+)/);
      if (match) {
        const id = Number(match[1]);
        requestedParks.push(id);
        const names = {
          5:['epcot:remy','Remy\'s Ratatouille Adventure'],
          6:['mk:space-mountain','Space Mountain'],
          7:['dhs:rise','Star Wars: Rise of the Resistance'],
          8:['ak:everest','Expedition Everest'],
          16:['dl:space-mountain','Hyperspace Mountain','Space Mountain'],
          17:['dca:guardians','Guardians of the Galaxy – Monsters After Dark','Guardians of the Galaxy - Mission: BREAKOUT!']
        };
        const entry = names[id];
        return route.fulfill({json:{parkPulseFormat:2,parkId:id,rides:entry?[{
          id:entry[0],name:entry[1],canonicalName:entry[2]||entry[1],activeVariant:Boolean(entry[2]),parkId:id,land:'Test Land',isOpen:true,
          waitTime:30,operationalStatus:'OPERATING',
          source:'themeparks.wiki',lastUpdated:new Date().toISOString()
        }]:[]}});
      }
      return route.fulfill({json:{ok:true}});
    });
    await stagedPage.goto('http://127.0.0.1:8765/',{waitUntil:'domcontentloaded'});
    await stagedPage.locator('#nav-resorts').click();
    assert.equal(await stagedPage.locator('[data-resort="dlr"]').isDisabled(),false);
    const castle = stagedPage.locator('[data-resort="dlr"] .park-photo img');
    await castle.evaluate(img=>img.decode());
    assert.equal(await castle.getAttribute('src'), './assets/parks/disneyland.jpg');
    await stagedPage.locator('[data-resort="dlr"]').click();
    assert.equal(await stagedPage.locator('#nav-resorts').getAttribute('aria-current'), 'page');
    await stagedPage.locator('#nav-explore').click();
    await stagedPage.waitForSelector('[data-ride-id="dl:space-mountain"]',{timeout:10000});
    const headerPhoto = stagedPage.locator('.dashboard-overview .park-photo img');
    await headerPhoto.evaluate(img=>img.decode());
    assert.equal(await headerPhoto.getAttribute('src'), './assets/parks/disneyland.jpg');
    assert.equal(await stagedPage.locator('#view-explore [data-park]').count(),2);
    assert.deepEqual(await stagedPage.locator('.park-chip .park-emoji').allTextContents(), ['🏰','🎡']);
    assert.match(await stagedPage.locator('[data-ride-id="dl:space-mountain"] h3').innerText(),/Hyperspace Mountain/);
    await stagedPage.locator('#view-explore [data-park="17"]').click();
    await stagedPage.waitForSelector('[data-ride-id="dca:guardians"]',{timeout:10000});
    await headerPhoto.evaluate(img=>img.decode());
    assert.equal(await headerPhoto.getAttribute('src'), './assets/parks/california-adventure.jpg');
    assert.match(await stagedPage.locator('[data-ride-id="dca:guardians"] h3').innerText(),/Monsters After Dark/);
    await stagedPage.locator('#view-explore [data-park="16"]').click();
    await stagedPage.locator('[data-ride-id="dl:space-mountain"] [data-open-ride]').first().click();
    await stagedPage.locator('#durationSelect').selectOption('forever');
    await stagedPage.locator('#watchForm button[type="submit"]').click();
    await stagedPage.locator('#nav-resorts').click();
    await stagedPage.locator('[data-resort="wdw"]').click();
    await stagedPage.locator('#nav-watching').click();
    assert.match(await stagedPage.locator('.watch-list').innerText(),/Hyperspace Mountain/);
    assert.equal(await stagedPage.evaluate(()=>JSON.parse(localStorage.getItem('parkpulse.rideWatcher.v1')).rules[0].canonicalName),'Space Mountain');
    assert.equal(await stagedPage.evaluate(()=>JSON.parse(localStorage.getItem('parkpulse.rideWatcher.v1')).rules[0].parkId),16);
    await stagedPage.locator('#nav-resorts').click();
    await stagedPage.locator('[data-resort="dlr"]').click();
    assert.equal(await stagedPage.locator('#view-explore [data-park="16"]').getAttribute('aria-pressed'),'true');
    await stagedPage.locator('#nav-resorts').click();
    await stagedPage.locator('[data-resort="wdw"]').click();
    await stagedPage.goto('http://127.0.0.1:8765/?ride=dl:space-mountain',{waitUntil:'domcontentloaded'});
    await stagedPage.waitForSelector('#rideSheet:not(.hidden)',{timeout:10000});
    assert.equal(await stagedPage.locator('#view-explore [data-park="16"]').getAttribute('aria-pressed'),'true');
    assert.match(await stagedPage.locator('#sheetTitle').innerText(),/Hyperspace Mountain/);
    assert(requestedParks.includes(16) && requestedParks.includes(17));
    assert.deepEqual(stagedErrors,[]);
    await stage.close();
    await require("./visual-checks.cjs")(browser);
    await require("./history-refresh.cjs")(browser);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
