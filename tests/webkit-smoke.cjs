// Run against a local static server on :8765. No real subscriptions or API calls.
// A browser engine can test the select's DOM events, but not the iOS picker UI.
const assert = require("node:assert/strict");
const { webkit, chromium, devices } = require("playwright");

async function check(browser, width, colorScheme) {
  const mobile = width < 600;
  const page = await browser.newPage({
    ...(mobile ? devices["iPhone 15 Pro"] : {}),
    viewport:{ width, height:844 }, colorScheme, serviceWorkers:"block"
  });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const frame = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const press = el => mobile ? el.tap() : el.click();
  const tap = selector => press(page.locator(selector));
  let releaseFeed, releaseDetails;
  const feed = new Promise(resolve => { releaseFeed = resolve; });
  const details = new Promise(resolve => { releaseDetails = resolve; });
  await page.route("https://**/*", async route => {
    if (route.request().url().includes("/api/ride/")) await details;
    const parkId = Number(new URL(route.request().url()).pathname.match(/park\/(\d+)$/)?.[1]);
    if (!parkId) return route.fulfill({json:{}});
    await feed;
    const now = Date.now();
    const iso = minutes => new Date(now + minutes * 60000).toISOString();
    return route.fulfill({json:{
      parkId, parkPulseFormat:2,
      parkHours:{ timezone:"UTC", date:iso(0).slice(0,10), openingTime:iso(-60), closingTime:iso(240) },
      rides:Array.from({length:32}, (_,i)=>({
        id:parkId+":"+i, name:"Attraction "+String(i+1).padStart(2,"0"), land:"Tomorrowland",
        isOpen:true, operationalStatus:"OPERATING", waitTime:i+5, lastUpdated:iso(0)
      }))
    }});
  });

  async function choose(selector, value) {
    const field = page.locator(selector);
    const handle = await field.elementHandle();
    await field.scrollIntoViewIfNeeded();
    // Simulate the application's input path and commit with the native select API.
    await field.focus();
    if (mobile) await field.dispatchEvent("pointerdown",{pointerType:"touch"});
    else await page.keyboard.press("Shift");
    await field.selectOption(value);
    await frame();
    const result = await handle.evaluate(node=>({
      connected:node.isConnected, focused:node===document.activeElement, value:node.value
    }));
    assert.deepEqual(result,{connected:true, focused:!mobile, value},selector+" "+JSON.stringify(result));
    await handle.dispose();
  }

  try {
    console.log("Checking",width,colorScheme);
    const reduced = width === 375;
    await page.emulateMedia({reducedMotion:reduced ? "reduce" : "no-preference"});
    await page.goto("http://127.0.0.1:8765/?season=none");
    const skeleton = page.locator(".ride-list .placeholder").first();
    await skeleton.waitFor();
    assert.equal(await skeleton.getAttribute("aria-hidden"), "true");
    assert.equal(await skeleton.evaluate(el => getComputedStyle(el,"::before").animationName),
      reduced ? "none" : "wait-sheen");
    releaseFeed();
    await page.locator(".ride-card").nth(31).waitFor();
    assert.equal(await skeleton.count(), 0);
    // Sample the animation on its timeline instead of racing a real-time delay.
    const glide = await page.evaluate(() => {
      const marker = document.querySelector(".nav-selection");
      const before = marker.getBoundingClientRect();
      const target = document.querySelector("#nav-settings");
      target.click();
      const slide = marker.getAnimations()[0];
      if (slide) slide.currentTime = 60;
      const width = marker.getBoundingClientRect().width;
      slide?.finish();
      const after = marker.getBoundingClientRect();
      const button = target.getBoundingClientRect();
      return { moving:!!slide, stretched:width > before.width+2,
        aligned:Math.abs(after.x-button.x)<1 && Math.abs(after.width-button.width)<1 };
    });
    assert.deepEqual(glide, { moving:!reduced, stretched:!reduced, aligned:true });
    await tap("#nav-explore");
    await tap("#nav-settings");
    await choose("#themeSelect",colorScheme);
    await choose("#dashboardDensitySelect","comfortable");
    // A refresh while a select has focus used to replace its next tap
    // target as soon as the select blurred. Check the very first tap.
    const toggle = page.locator("#dashboardWorthToggle");
    const original = await toggle.isChecked();
    await page.locator("#themeSelect").focus();
    await page.evaluate(()=>document.querySelector("#refreshButton").click());
    await page.locator('#refreshButton[aria-busy="false"]').waitFor();
    await toggle.evaluate(el=>el.scrollIntoView({block:"center"}));
    await press(toggle);
    assert.equal(await toggle.isChecked(), !original, "First tap after refresh was lost");
    await press(toggle);
    assert.equal(await toggle.isChecked(), original);
    await tap("#nav-explore");
    await choose("#sortSelect","wait");
    await page.locator("#sortSelect").focus();
    const sort = await page.locator("#sortSelect").elementHandle();
    await page.evaluate(()=>document.querySelector("#refreshButton").click());
    await page.locator('#refreshButton[aria-busy="false"]').waitFor();
    assert(await sort.evaluate(node=>node===document.activeElement),"Refresh interrupted sort");
    await sort.dispose();
    console.log("Settings, sort and focused refresh passed");
    const star = page.locator(".favorite-button").nth(23);
    const bell = page.locator(".ride-card .watch-button").nth(23);
    await star.evaluate(node=>node.scrollIntoView({block:"center"}));
    await frame();
    const start=(await star.boundingBox()).y;
    const stable = async action => {
      await frame();
      const end=(await star.boundingBox()).y;
      assert(Math.abs(start-end)<2,action+" moved ride by "+(end-start)+"px");
    };
    // Observe the actual tap in the same event turn, even on slow runners.
    await page.evaluate(() => {
      document.addEventListener("click", event => {
        const star = event.target.closest(".favorite-button");
        if (star) window.starMoved = !!star.querySelector("svg").getAnimations().length;
      });
      document.addEventListener("submit", () => {
        window.bellMoved = !!document.querySelector("#nav-watching svg").getAnimations().length;
      });
    });
    await press(star);
    assert.equal(await page.evaluate(() => window.starMoved), !reduced);
    assert.equal(await star.getAttribute("aria-pressed"),"true");
    await stable("Favorite");
    await press(star);
    assert.equal(await page.evaluate(() => window.starMoved), false);
    await stable("Unfavorite");
    await press(bell);
    await page.waitForSelector('#rideSheet[aria-hidden="false"]');
    await page.locator("#rideSheet").evaluate(el => Promise.allSettled(el.getAnimations().map(a=>a.finished)));
    await page.locator("#rideInsights .placeholder").waitFor();
    await page.locator("#rideHistory .placeholder").waitFor();
    releaseDetails();
    await page.locator("#rideSheet .placeholder").first().waitFor({state:"detached"});
    await choose("#historyRange","7d");
    await choose("#durationSelect","3h");
    await tap("#watchForm [type=submit]");
    await page.locator("#rideSheet").waitFor({state:"hidden"});
    await page.locator(".dashboard-watch").waitFor();
    await page.locator('#refreshButton[aria-busy="false"]').waitFor();
    assert.equal(await page.evaluate(() => window.bellMoved), !reduced);
    await stable("Watch");
    await press(bell);
    await tap("[data-remove-current]");
    await page.locator("#rideSheet").waitFor({state:"hidden"});
    await page.locator('#refreshButton[aria-busy="false"]').waitFor();
    await stable("Remove watch");
    console.log("Favorite, ride sheet and watch changes passed");
    await page.evaluate(()=>window.scrollTo(0,0));
    for (const id of [5,8,7,6]) await tap('[data-park="'+id+'"]');
    await page.locator(".park-selection").evaluate(el=>Promise.allSettled(el.getAnimations().map(a=>a.finished)));
    const mark=await page.locator(".park-selection").boundingBox();
    const chip=await page.locator('[data-park="6"][aria-pressed="true"]').boundingBox();
    assert(Math.abs(mark.x-chip.x)<1 && Math.abs(mark.width-chip.width)<1,"Park indicator misaligned");
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),"Horizontal overflow");
    assert.deepEqual(errors,[]);
    console.log("PASS",width,colorScheme);
  } catch (e) {
    console.error("Page errors",errors);
    throw e;
  } finally { releaseFeed(); releaseDetails(); await page.close(); }
}

(async()=>{
  const engine = process.argv.includes("--chromium") ? chromium : webkit;
  const browser = await engine.launch({headless:true});
  try {
    for (const width of [393,375,430,1280]) await check(browser,width,width===375 || width===1280 ? "light":"dark");
  } finally { await browser.close(); }
})().catch(e=>{ console.error(e);process.exitCode=1; });
