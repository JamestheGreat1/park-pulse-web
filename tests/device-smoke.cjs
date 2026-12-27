// Local Chromium with a fake browser subscription. All API traffic is intercepted.
const assert = require("node:assert/strict");
const { chromium } = require(require.resolve("playwright", {
  paths: [process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES || process.cwd()]
}));
const url = "http://127.0.0.1:8765/";
const api = "https://parkpulse-api.jamesp5297.workers.dev/**";
const ride = { id:"mk:little-mermaid", name:"Under the Sea - Journey of The Little Mermaid",
  isOpen:true, waitTime:25, land:"Fantasyland", operationalStatus:"OPERATING" };

(async () => {
  const browser = await chromium.launch({ headless:true });
  try {
    const errors = [], requests = [];
    const context = await browser.newContext({ viewport:{width:390,height:844}, isMobile:true, hasTouch:true });
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    page.on("pageerror", e => errors.push(e.message));
    await page.addInitScript(() => {
      const fake = { endpoint:"https://web.push.apple.com/test-only",
        keys:{p256dh:"test-device",auth:"test-auth"} };
      let active = true;
      const subscription = { endpoint:fake.endpoint, toJSON:()=>fake,
        unsubscribe:async()=>{ active=false; return true; } };
      Object.defineProperty(Notification, "permission", { get:()=>"granted" });
      Object.defineProperty(PushManager.prototype, "getSubscription",
        { value:async()=>active ? subscription : null });
      const interval = window.setInterval;
      window.setInterval = (fn, ms, ...args) => {
        if (ms === 60000) window.minuteTick = fn;
        return interval(fn, ms, ...args);
      };
    });
    let rejectNextSave = false, failPark = false;
    await context.route(api, async route => {
      const req = route.request(), path = new URL(req.url()).pathname;
      const body = req.postDataJSON();
      requests.push({method:req.method(), path, body});
      if (path.endsWith("/history")) {
        const now=Date.now(), start=now-1440*1800000;
        return route.fulfill({json:{startAt:new Date(start).toISOString(), endAt:new Date(now).toISOString(),
          timezone:"America/New_York", bucketMinutes:30,
          points:Array.from({length:1441},(_,i)=>({isOpen:i!==719 && i!==721,waitTime:10+i%30,
            observedAt:new Date(start+i*1800000).toISOString()}))}});
      }
      if (path === "/vapid-key") return route.fulfill({json:{publicKey:"AQ"}});
      if (path === "/subscriptions" && req.method() === "POST") {
        if (rejectNextSave) {
          rejectNextSave = false;
          return route.fulfill({status:503,json:{ok:false}});
        }
        return route.fulfill({json:{ok:true,watched:body.rules.length}});
      }
      if (path.startsWith("/api/park/")) {
        if (failPark && path.endsWith("/6")) return route.fulfill({status:503,json:{}});
        const id = +path.split("/").pop();
        return route.fulfill({json:{parkPulseFormat:2,parkId:id,rides:[{
          ...ride,id:id===6 ? ride.id : "other:"+id,lastUpdated:new Date().toISOString()
        }]}});
      }
      return route.fulfill({json:{ok:true}});
    });
    const count = (path, method="GET") => requests.filter(r=>r.path===path && r.method===method).length;
    const posts = () => count("/subscriptions","POST");
    await page.goto(url);
    await page.waitForFunction(() => navigator.serviceWorker.controller && window.minuteTick);
    await page.locator(".ride-card").first().waitFor();
    const synced = () => page.waitForFunction(() => document.querySelector("#view-settings").textContent.includes("watches synced"));
    await synced();
    assert.equal(count("/api/park/6"),1);
    assert.equal(posts(),1);
    assert.equal(count("/vapid-key"),1);
    for (let i=0;i<3;i++) await page.evaluate(async()=>{
      window.minuteTick();
      await new Promise(requestAnimationFrame);
    });
    assert.equal(posts(),1,"unchanged browser subscription was rewritten");
    assert.equal(count("/vapid-key"),1);
    await page.locator(".ride-card .watch-button").first().click();
    await page.evaluate(() => Object.defineProperty(navigator, "share", {
      value: async payload => { window.sharedRide = payload; }
    }));
    await page.locator("[data-share-ride]").click();
    const shared = await page.evaluate(() => window.sharedRide);
    assert(shared.text.includes(ride.name) && shared.text.includes("Magic Kingdom"));
    assert.equal(new URL(shared.url).searchParams.get("ride"), ride.id);
    await page.locator("#historyRange").selectOption("30d");
    await page.locator("#rideHistory .history-chart").waitFor();
    assert.equal(await page.locator(".history-line").count(),2);
    assert.equal(await page.locator("#rideHistory circle").count(),1,"isolated reading should remain visible");
    await page.locator("#thresholdToggle").click();
    await page.locator("#durationSelect").selectOption("forever");
    rejectNextSave = true;
    await page.locator("#watchForm [type=submit]").click();
    await page.locator("#rideSheet").waitFor({state:"hidden"});
    await page.waitForFunction(()=>document.querySelector("#view-settings").textContent.includes("pending sync"));
    assert.equal(posts(),2);
    await page.evaluate(()=>window.minuteTick());
    await synced();
    assert.equal(posts(),3);
    assert.equal(requests.filter(r=>r.method==="POST").at(-1).body.rules[0].threshold,30);
    assert.equal(await page.locator(".dashboard-watch").count(),1);

    failPark = true;
    const stamp = () => page.evaluate(() => JSON.parse(localStorage.getItem("parkpulse.lastGoodRides.v1")).parks.find(p=>p[0]===6)[1].checkedAt);
    const before = await stamp();
    assert.ok(before);
    await page.locator("#refreshButton").click();
    await page.locator("[data-banner-action=retry-data]").waitFor();
    assert.match(await page.innerText("#networkBanner"), /Magic Kingdom.*Saved waits/);
    assert.equal(await stamp(),before,"a sibling park advanced this park's freshness");
    assert.equal(await page.locator(".ride-card").count(),1);
    failPark = false;
    await page.locator("[data-banner-action=retry-data]").click();
    await page.locator("#networkBanner").waitFor({state:"hidden"});

    for (const [width,height] of [[320,568],[390,844],[430,932],[768,1024],[1023,768],[1024,768],[1280,720],[1440,900],[1920,1080]]) {
      await page.setViewportSize({width,height});
      await page.locator(".dashboard-watch").click();
      // Measure the final position, including on slow compositors.
      await page.locator("#rideSheet").evaluate(sheet =>
        Promise.allSettled(sheet.getAnimations().map(animation=>animation.finished)));
      await page.locator("#durationSelect").scrollIntoViewIfNeeded();
      const issues = await page.evaluate(()=>{
        const issues = [];
        if(document.documentElement.scrollWidth>innerWidth+1) issues.push("page overflow");
        for(const el of document.querySelectorAll(".duration-row > span,.duration-row small,.duration-row strong,#durationSelect,#thresholdControls,.dashboard-watch,.nav-item")) {
          const b=el.getBoundingClientRect();
          if(b.width && (b.left < -1 || b.right > innerWidth+1 || (el.clientWidth && el.scrollWidth>el.clientWidth+2))) issues.push(el.outerHTML.slice(0,80));
        }
        const a=document.querySelector(".duration-row > span").getBoundingClientRect();
        const b=document.querySelector("#durationSelect").getBoundingClientRect();
        if(a.right>b.left+1 && a.bottom>b.top+1) issues.push("expiration overlap");
        return issues;
      });
      assert.deepEqual(issues,[],width+"px layout: "+issues.join(", "));
      const layout = await page.evaluate(() => {
        const sheet = document.querySelector("#rideSheet");
        const controls = document.querySelector("#thresholdControls");
        const rect = controls.getBoundingClientRect();
        const buttons = [...controls.querySelectorAll("button")].map(el=>el.getBoundingClientRect());
        return {
          scrolling: getComputedStyle(sheet).overflowY,
          overlays: ["::before","::after"].map(p=>getComputedStyle(sheet,p).content),
          centered: Math.abs((buttons[0].left + buttons[1].right) - (rect.left + rect.right)) <= 2,
          targets: buttons.every(r=>r.width>=44 && r.height>=44 && r.left>=rect.left && r.right<=rect.right),
          clipped: sheet.scrollWidth>sheet.clientWidth+1,
          canReachEnd: sheet.getBoundingClientRect().bottom<=innerHeight+1
        };
      });
      assert.deepEqual(layout,{scrolling:"auto",overlays:["none","none"],centered:true,targets:true,clipped:false,canReachEnd:true},width+"px "+JSON.stringify(layout));
      await page.keyboard.press("Escape");
      await page.locator("#rideSheet").waitFor({state:"hidden"});
    }
    await page.locator("#nav-settings").click();
    await page.locator("[data-toggle-push]").click();
    await page.waitForFunction(()=>document.querySelector("[data-toggle-push]")?.textContent.includes("Enable"));
    const removed = requests.find(r=>r.method==="DELETE");
    assert.equal(removed.body.subscription.keys.auth,"test-auth");
    assert.equal(removed.body.endpoint,removed.body.subscription.endpoint);
    assert.deepEqual(errors,[]);
    await context.close();
    console.log("PASS: one initial sync, quiet polling, failed-save retry, partial park outage, nine viewport widths and authenticated unsubscribe");
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
