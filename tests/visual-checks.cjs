// Run by browser-smoke with the existing local server and a completely mocked feed.
const assert = require("node:assert/strict");

module.exports = async function visualChecks(browser) {
  const context = await browser.newContext({ serviceWorkers:"block", reducedMotion:"reduce" });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  let closed = false, longList = false;
  await context.route("https://**/*", route => {
    const match = new URL(route.request().url()).pathname.match(/park\/(\d+)$/);
    const iso = min => new Date(Date.now()+min*60000).toISOString();
    if (!match) return route.fulfill({json:{}});
    const parkId = Number(match[1]);
    const names = ["Space Mountain","Under the Sea – Journey of The Little Mermaid",
      "Guardians of the Galaxy – Mission: BREAKOUT!", "it's a small world", "Jungle Cruise"];
    if (longList) while (names.length < 32) names.push("Ride "+names.length);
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
  assert.deepEqual(await page.locator('.park-chip .park-emoji[aria-hidden=true]').allTextContents(), ['🏰','🌐','🎬','🌿']);
  assert.equal(await page.locator('.park-chip svg').count(),0);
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
      const values = [...document.querySelectorAll(".dashboard-stat-value")]
        .map(el=>el.getBoundingClientRect()).filter(r=>r.width);
      if (values.length && values[0].left !== values.at(-1).left &&
          getComputedStyle(document.querySelector(".dashboard-metrics")).gridAutoFlow === "column" &&
          values.some(r=>Math.abs(r.top-values[0].top)>1)) problems.push("misaligned overview values");
      if (document.getAnimations().some(a => a.playState==="running")) problems.push("motion still active");
      return problems;
    },scale);
    assert.deepEqual(issues,[],width+"px @"+scale+": "+JSON.stringify(issues));
  };
  const sizes = [[320,568],[360,760],[390,844],[430,932],[540,740],[688,920],
    [768,1024],[844,390],[928,860],[960,810],[1024,768],[1280,720],[1920,1080],[390,844,1.5],[320,720,2]];
  assert.deepEqual(await page.locator("#themeSelect option").allTextContents(),["System","Dark","Light"]);
  for (const colorScheme of ["dark","light"]) {
    await page.emulateMedia({colorScheme,reducedMotion:"reduce"});
    await page.waitForFunction(mode=>document.documentElement.dataset.theme===mode,colorScheme);
    assert.equal(await page.inputValue("#themeSelect"),"system");
  }
  for (const [theme,glass] of [["light","liquid"],["dark","frosted"],["light","frosted"],["dark","liquid"]]) {
    await click("#nav-settings");
    await page.locator("#themeSelect").focus();
    await page.selectOption("#themeSelect",theme);
    assert(await focused("#themeSelect"));
    if (theme === "dark") {
      assert.equal(await page.evaluate(()=>getComputedStyle(document.documentElement).backgroundColor),"rgb(0, 0, 0)");
    }
    await click('[data-glass-style="'+glass+'"]');
    const colors = [];
    for (const accent of ["blue","cyan","violet","pink","orange","green","red","gold"]) {
      await click('[data-accent-choice="'+accent+'"]');
      assert.equal(await page.getAttribute("html","data-accent"),accent);
      colors.push(await page.evaluate(()=>{
        const paint = (selector,part) => getComputedStyle(document.querySelector(selector),part).backgroundColor;
        return [paint("html"), paint(".ride-card"), paint(".nav-selection"), paint(".park-selection")];
      }));
    }
    for (const [i,part] of ["canvas","card","nav","park"].entries()) {
      assert.equal(new Set(colors.map(row=>row[i])).size,i===0 && theme==="dark" ? 1 : 8, theme+" "+part);
    }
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
    assert.equal(await page.locator(".park-selection").evaluate(el=>el.getAnimations().length),0);
    const img = page.locator(".dashboard-overview .park-photo img");
    await img.evaluate(el=>el.decode());
    assert.equal(await img.getAttribute("src"),"./assets/parks/"+photo+".jpg");
    await checkLayout(320,640);
  }
  // Enhanced glass should never add live backdrop sampling to the ride grid.
  const surface = (selector,part=null) => page.locator(selector).first().evaluate((el,part)=>{
    const css = getComputedStyle(el,part);
    return [css.backdropFilter,css.backgroundImage];
  },part);
  assert.equal((await surface(".ride-card"))[0],"none");
  assert.match((await surface(".dashboard-condition-slot"))[0],/blur/);
  assert.match((await surface(".bottom-nav","::after"))[1],/gradient/);
  await page.locator("html.lens-ready").waitFor({state:"attached"});
  const photoURL = await page.locator(".dashboard-overview .park-photo img").evaluate(el=>el.src);
  assert.equal((await surface(".dashboard-condition-slot","::before"))[1],`url("${photoURL}")`);
  await page.emulateMedia({contrast:"more",reducedMotion:"reduce"});
  assert.equal(await page.locator(".dashboard-condition-slot").evaluate(el=>getComputedStyle(el,"::before").content),"none");
  for (const panel of [".bottom-nav",".park-strip",".dashboard-condition-slot",".ride-card",".resort-switch"]) {
    assert.deepEqual(await surface(panel),["none","none"],panel);
    assert.equal((await surface(panel,"::after"))[1],"none",panel);
  }
  await page.emulateMedia({contrast:"no-preference",reducedMotion:"reduce"});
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
  assert.equal(await page.locator(".dashboard-closed-symbol .park-emoji").textContent(),"🏰");
  assert.equal(await page.locator(".dashboard-stat").count(),0);
  assert.equal(await page.getAttribute("#refreshButton","aria-busy"),"false");
  // Choosing a native menu item must not replace/refocus the control on touch.
  const choose = async (id,value) => {
    const el = page.locator(id);
    const before = await el.elementHandle();
    await el.focus();
    await el.dispatchEvent("pointerdown",{pointerType:"touch"});
    await el.selectOption(value);
    assert(await before.evaluate(node => node.isConnected && document.activeElement !== node),id);
    assert.equal(await el.inputValue(),value);
    await before.dispose();
  };
  await click("#nav-settings");
  await choose("#themeSelect","dark");
  await choose("#dashboardDensitySelect","comfortable");
  await choose("#dashboardDensitySelect","compact");
  await click("#nav-explore");
  await choose("#sortSelect","wait");
  await choose("#sortSelect","recommended");
  await page.locator("#sortSelect").focus();
  const sortControl = await page.locator("#sortSelect").elementHandle();
  longList = true;
  await page.evaluate(()=>document.querySelector("#refreshButton").click());
  await page.waitForFunction(()=>document.querySelectorAll(".ride-card").length===32);
  assert(await sortControl.evaluate(node=>node === document.activeElement));
  await sortControl.dispose();

  for (const width of [1280,390]) {
    await page.setViewportSize({width,height:800});
    if (width===1280) {
      const aligned = await page.evaluate(()=>{
        const box = s=>document.querySelector(s).getBoundingClientRect();
        const hero = box(".dashboard-overview"), filters = box(".toolbar"), parks = box(".park-strip");
        return Math.abs(hero.right-filters.right)<2 && Math.abs(hero.left-parks.left)<2 &&
          Math.abs(filters.top-parks.top)<2 && filters.top>=hero.bottom;
      });
      assert(aligned,"Empty right column in closed park layout");
    }
    const star = page.locator(".favorite-button").nth(23);
    const bell = page.locator(".ride-card .watch-button").nth(23);
    await star.evaluate(el=>el.scrollIntoView({block:"center"}));
    const initial = (await star.boundingBox()).y;
    const stable = async action => {
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      const now = (await star.boundingBox()).y;
      assert(Math.abs(initial-now)<2,action+" at "+width+"px moved "+(now-initial)+"px");
    };
    const original = await star.elementHandle();
    await star.click();
    assert.equal(await star.getAttribute("aria-pressed"),"true");
    await stable("Favorite");
    await star.click();
    assert(await original.evaluate(node=>node.isConnected),"Star replaced while toggling");
    await original.dispose();
    await stable("Unfavorite");
    await bell.click();
    await choose("#historyRange","7d");
    await choose("#durationSelect","3h");
    await click("#watchForm [type=submit]");
    await page.locator("#rideSheet").waitFor({state:"hidden"});
    await page.locator(".dashboard-watch").waitFor();
    await stable("First watch");
    assert(await bell.evaluate(el=>el===document.activeElement));
    const toast = page.locator(".toast.show").filter({hasText:"Watch saved"}).last();
    const contrast = await toast.evaluate(el=>{
      const css=getComputedStyle(el);
      const luminance = color => color.match(/\d+/g).slice(0,3).reduce((sum, channel, i)=>{
        const value=Number(channel)/255;
        return sum+[.2126,.7152,.0722][i]*(value<=.04045?value/12.92:((value+.055)/1.055)**2.4);
      },0);
      const a=luminance(css.color), b=luminance(css.backgroundColor);
      return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);
    });
    assert(contrast>=4.5,"Watch confirmation contrast "+contrast);
    await page.evaluate(()=>document.querySelector("#refreshButton").click());
    await page.waitForSelector('#refreshButton[aria-busy="false"]');
    await stable("Refresh");
    await bell.click();
    await click("[data-remove-current]");
    await page.locator("#rideSheet").waitFor({state:"hidden"});
    await stable("Last watch removed");
  }
  await click("[data-toggle-favorites]");
  await click(".favorite-button");
  await page.locator(".ride-list .empty").waitFor();
  assert(await focused("[data-toggle-favorites]"));
  await click("[data-toggle-favorites]");
  // Interrupt the slide. No icon or label should change position,
  // and the highlight must finish exactly on the final button.
  await page.emulateMedia({reducedMotion:"no-preference"});
  for (const width of [390,1280]) {
    await page.setViewportSize({width,height:800});
    for (const glass of ["neutral","liquid"]) {
      const result = await page.evaluate(async glass=>{
        document.documentElement.dataset.previewSurface = glass;
        const dock = document.querySelector(".bottom-nav");
        const frame = () => new Promise(resolve=>requestAnimationFrame(resolve));
        const positions = () => Array.from(dock.querySelectorAll("svg,.nav-item > span:last-child"),el=>{
          const {x,y} = el.getBoundingClientRect();
          return [x,y];
        });
        await frame();
        const before = positions();
        let drift = 0;
        for (const name of ["explore","settings","watching","resorts"]) {
          document.querySelector("#nav-"+name).click();
          await frame();
          positions().forEach(([x,y],i)=>{ drift=Math.max(drift,Math.abs(x-before[i][0]),Math.abs(y-before[i][1])); });
        }
        await Promise.allSettled(dock.getAnimations({subtree:true}).map(a=>a.finished));
        const highlight = dock.querySelector(".nav-selection").getBoundingClientRect();
        const active = dock.querySelector('[aria-current="page"]').getBoundingClientRect();
        return {drift,offset:Math.abs(highlight.left-active.left),size:Math.abs(highlight.width-active.width)};
      },glass);
      assert(Math.max(result.drift,result.offset,result.size)<1,glass+" "+width+" "+JSON.stringify(result));
    }
  }
  // Interrupt the park selection mid-slide. The glass should carry on from
  // its current location and land precisely behind the last pressed park.
  for (const width of [390,1280]) {
    await page.setViewportSize({width,height:800});
    for (const [resort, ids] of [["wdw",[8,5,7,6]],["dlr",[17,16,17]]]) {
      await click("#nav-resorts");
      await click('[data-resort="'+resort+'"]');
      await click("#nav-explore");
      await page.locator(".ride-card").first().waitFor();
      await page.waitForSelector('#refreshButton[aria-busy="false"]');
      const motion = await page.evaluate(async ids=>{
        const mark = () => document.querySelector(".park-selection");
        let slides=0, jump=0;
        for (const id of ids) {
          const start=mark().getBoundingClientRect().left;
          document.querySelector('[data-park="'+id+'"]').click();
          const highlight=mark();
          const animation=highlight.getAnimations()[0];
          if (animation) {
            slides++;
            jump=Math.max(jump,Math.abs(highlight.getBoundingClientRect().left-start));
            animation.currentTime = 90;
          }
        }
        await Promise.allSettled(mark().getAnimations().map(a=>a.finished));
        const chip=document.querySelector('.park-chip[aria-pressed="true"]');
        const rect=chip.getBoundingClientRect(), glass=mark().getBoundingClientRect();
        return {slides,jump,id:Number(chip.dataset.park),offset:Math.abs(rect.left-glass.left),error:Math.abs(rect.width-glass.width)};
      },ids);
      assert(motion.slides>=2 && motion.jump<2 && motion.id===ids.at(-1) &&
        motion.offset<1 && motion.error<1,JSON.stringify(motion));
    }
  }
  // A device that saved the old True Black option keeps its watches and accent.
  await page.evaluate(() => localStorage.setItem("parkpulse.rideWatcher.v1", JSON.stringify({
    theme:"oled", activeView:"settings", accent:"violet", favorites:["6:0"],
    rules:[{rideId:"6:0",parkId:6,rideName:"Space Mountain",threshold:25}]
  })));
  await page.reload();
  assert.equal(await page.inputValue("#themeSelect"),"dark");
  assert.equal(await page.getAttribute("html","data-accent"),"violet");
  await page.selectOption("#themeSelect","light");
  const saved = await page.evaluate(()=>JSON.parse(localStorage.getItem("parkpulse.rideWatcher.v1")));
  assert.equal(saved.theme,"light");
  assert.deepEqual(saved.favorites,["6:0"]);
  assert.equal(saved.rules[0].threshold,25);
  assert.deepEqual(errors,[]);
  await context.close();
  console.log("PASS: responsive views, enlarged text, touch targets, accent colors, park emoji, interrupted tab and park slides, reduced motion, dropdowns, watch contrast, scroll position, keyboard and focus restoration");
};
