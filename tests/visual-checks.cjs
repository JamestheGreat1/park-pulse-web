// Run by browser-smoke with the existing local server and a completely mocked feed.
const assert = require("node:assert/strict");

module.exports = async function visualChecks(browser) {
  const context = await browser.newContext({ serviceWorkers:"block", reducedMotion:"reduce" });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  let closed = false;
  await context.route("https://**/*", route => {
    const match = new URL(route.request().url()).pathname.match(/park\/(\d+)$/);
    const iso = min => new Date(Date.now()+min*60000).toISOString();
    if (!match) return route.fulfill({json:{}});
    const parkId = Number(match[1]);
    const names = ["Space Mountain","Under the Sea – Journey of The Little Mermaid",
      "Guardians of the Galaxy – Mission: BREAKOUT!", "it's a small world", "Jungle Cruise"];
    return route.fulfill({json:{
      parkPulseFormat:2, parkId,
      parkHours:{date:iso(0).slice(0,10),timezone:"UTC",openingTime:iso(-100),closingTime:iso(closed?-10:120)},
      crowdLevel:{available:true,level:8,label:"Busy",trend:{direction:"up"}},
      rides:names.map((name,i)=>({
        id:parkId+":"+i, name, land:"Tomorrowland", isOpen:i!==3, waitTime:i===2?125:i*10+10,
        operationalStatus:i===3?"DOWN":"OPERATING",lastUpdated:iso(i===4?-20:-1),
        typicalWait:50,baselineReady:true,baselineDays:10,baselineMinutes:120
      }))
    }});
  });
  await page.goto("http://127.0.0.1:8765/?season=christmas");
  await page.locator(".ride-card").first().waitFor();
  const click = selector => page.locator(selector).first().click();
  const focused = selector => page.locator(selector).first().evaluate(el => document.activeElement===el);
  const checkLayout = async (width, height, scale=1) => {
    await page.setViewportSize({width,height});
    const issues = await page.evaluate(scale=>{
      document.documentElement.style.fontSize = scale*100+"%";
      const problems=[];
      if (document.documentElement.scrollWidth > innerWidth+1) problems.push("horizontal page scroll");
      for (const el of document.querySelectorAll(".app-shell button, .app-shell select, .ride-card, .dashboard-stat, .setting-row, .ride-actions, .nav-item, .resort-card, .dashboard-pick-copy, .dashboard-watch, .park-strip, .search")) {
        const r = el.getBoundingClientRect();
        if (!r.width) continue;
        const reason = r.left < -1 || r.right > innerWidth+1 ? "offscreen" :
          el.scrollWidth>el.clientWidth+2 ? "overflow" :
          el.matches("button,select") && (r.width<43.99 || r.height<43.99) ? "touch target" : "";
        if (reason) problems.push([reason, el.className || el.id, r.width, r.height, el.scrollWidth]);
      }
      if (document.getAnimations().some(a => a.playState==="running")) problems.push("motion still active");
      return problems;
    },scale);
    assert.deepEqual(issues,[],width+"px @"+scale+": "+JSON.stringify(issues));
  };
  const sizes = [[320,568],[360,760],[390,844],[430,932],[540,740],[688,920],
    [768,1024],[844,390],[928,860],[960,810],[1024,768],[1280,720],[1920,1080],[390,844,1.5],[320,720,2]];
  for (const [theme,glass] of [["dark","liquid"],["light","frosted"],["oled","liquid"]]) {
    await click("#nav-settings");
    await page.locator("#themeSelect").focus();
    await page.selectOption("#themeSelect",theme);
    assert(await focused("#themeSelect"));
    if (theme === "oled") {
      assert.equal(await page.evaluate(()=>getComputedStyle(document.documentElement).backgroundColor),"rgb(0, 0, 0)");
    }
    await click('[data-glass-style="'+glass+'"]');
    await click(".diagnostics-details summary");
    for (const view of ["settings","watching","resorts","explore"]) {
      await click("#nav-"+view);
      for (const size of sizes) await checkLayout(...size);
      await checkLayout(390,844);
    }
  }
  await page.locator(".favorite-button").first().focus();
  await page.keyboard.press("Space");
  assert(await focused('.favorite-button.active'));
  await click("[data-toggle-favorites]");
  assert.equal(await page.locator(".ride-card").count(),1);
  await click("[data-toggle-favorites]");
  await page.fill("#rideSearch","no matches here");
  await page.locator(".ride-list [role=status]").waitFor();
  await page.fill("#rideSearch","");
  await click("[data-next-up-another]");
  assert(await focused("[data-next-up-another]"));
  for (const [id,photo] of [[5,"epcot"],[7,"hollywood-studios"],[8,"animal-kingdom"],[6,"magic-kingdom"]]) {
    const selector='[data-park="'+id+'"]';
    await click(selector);
    assert(await focused(selector));
    const img = page.locator(".dashboard-overview .park-photo img");
    await img.evaluate(el=>el.decode());
    assert.equal(await img.getAttribute("src"),"./assets/parks/"+photo+".jpg");
    await checkLayout(320,640);
  }
  await click(".ride-main");
  await page.waitForFunction(()=>document.activeElement.hasAttribute("data-close-sheet"));
  assert(await page.locator("#app").evaluate(el=>el.inert));
  assert(await page.locator("[data-step]").first().isDisabled());
  await click("#thresholdToggle");
  assert.equal(await page.getAttribute("#thresholdToggle","aria-pressed"),"true");
  await page.locator("#watchForm [type=submit]").focus();
  await page.keyboard.press("Tab");
  assert(await focused("[data-share-ride]"));
  await page.keyboard.press("Escape");
  await page.waitForFunction(()=>document.activeElement.matches(".ride-main"));
  assert(!await page.locator("#app").evaluate(el=>el.inert));
  closed = true;
  await click("#refreshButton");
  await page.locator(".dashboard-closed-summary").waitFor();
  assert.equal(await page.locator(".dashboard-stat").count(),0);
  assert.equal(await page.getAttribute("#refreshButton","aria-busy"),"false");
  assert.deepEqual(errors,[]);
  await context.close();
  console.log("PASS: responsive views, enlarged text, touch targets, reduced motion, search, closed park, keyboard and focus restoration");
};
