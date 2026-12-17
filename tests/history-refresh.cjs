// Run against a local app on port 8765. No real API requests or subscriptions.
const assert = require("node:assert/strict");

module.exports = async function checkRideRefresh(browser) {
  const page = await browser.newPage({viewport:{width:393,height:844}, isMobile:true, hasTouch:true, serviceWorkers:"block"});
  try {
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    const id = "epcot:cosmic-rewind";
    let wait = 75, fail = false, hold = false, resume;
    const pending = new Promise(resolve => { resume = resolve; });
    const ranges = [];
    await page.route("https://**/*", async route => {
      const url = new URL(route.request().url());
      const parkId = Number(url.pathname.split("/").pop());
      const now = Date.now();
      const iso = min => new Date(now+min*60000).toISOString();
      if (url.pathname.endsWith("/history")) {
        const range = url.searchParams.get("range");
        ranges.push(range);
        if (hold && range === "7d") await pending;
        if (fail) return route.fulfill({status:503,json:{error:"retry"}});
        return route.fulfill({json:{rideId:id,range,timezone:"America/New_York",
          startAt:iso(-30),endAt:iso(0),bucketMinutes:5,
          points:[{isOpen:true,observedAt:iso(-5),waitTime:range==="7d"?30:wait}]}});
      }
      if (url.pathname.endsWith("/insights")) return route.fulfill({json:{available:true,typicalNow:wait-5}});
      if (parkId) return route.fulfill({json:{parkPulseFormat:2,parkId,rides:[{
        id:parkId===5?id:"other:"+parkId,name:"Cosmic Rewind",land:"World Discovery",
        isOpen:true,operationalStatus:"OPERATING",lastUpdated:iso(0),waitTime:wait
      }]}});
      return route.fulfill({json:{}});
    });
    await page.goto("http://127.0.0.1:8765/?ride="+encodeURIComponent(id));
    const chart = page.locator("#rideHistory .history-chart");
    await chart.waitFor();
    const pick = range => page.selectOption("#historyRange",range);
    const wake = () => page.evaluate(()=>window.dispatchEvent(new Event("online")));
    await pick("30d");
    await chart.waitFor();
    await page.selectOption("#durationSelect","3h");
    await page.click("#thresholdToggle");
    await page.click('[data-step="5"]');
    const form = await page.locator("#watchForm").elementHandle();
    wait = 45;
    await wake();
    await page.waitForFunction(()=>document.querySelector('[data-ride-id="epcot:cosmic-rewind"].ride-card .wait')?.textContent.includes("45"));
    assert.equal(await page.innerText(".sheet-status .wait"),"45 min","Open ride did not follow refreshed list");
    await page.locator('#rideHistory [aria-label*="45 to 45"]').waitFor();
    assert.match(await page.innerText("#rideInsights"),/40 min/);
    assert.equal(await page.inputValue("#historyRange"),"30d");
    assert.equal(await page.inputValue("#durationSelect"),"3h");
    assert.equal(await page.innerText("#thresholdValue"),"35");
    assert(await form.evaluate(el=>el.isConnected));
    fail = true;
    await wake();
    const retry = page.getByRole("button",{name:"Retry history"});
    await retry.waitFor();
    assert(await chart.isVisible(), "Lost the last working chart");
    await pick("today");
    await retry.waitFor();
    assert.equal(await chart.count(),0,"Showing a different range on failure");
    fail = false;
    await retry.click();
    await chart.waitFor();
    assert.equal(ranges.at(-1),"today");
    fail = true;
    await pick("7d");
    await retry.waitFor();
    fail = false;
    await page.evaluate(()=>document.dispatchEvent(new Event("visibilitychange")));
    await chart.waitFor();
    assert.match(await chart.getAttribute("aria-label"),/30 to 30/);
    await pick("today");
    await chart.waitFor();
    hold = true;
    await pick("7d");
    await page.locator("#rideHistory .placeholder").waitFor();
    await pick("30d");
    await chart.waitFor();
    resume();
    await page.waitForLoadState("networkidle");
    assert.match(await chart.getAttribute("aria-label"),/45 to 45/);
    await page.click("[data-close-sheet]");
    await page.locator('[data-open-ride="epcot:cosmic-rewind"].ride-main').click();
    await chart.waitFor();
    assert.equal(await page.inputValue("#historyRange"),"today");
    assert.deepEqual(errors,[]);
    console.log("PASS: refresh, watch edits, retry, interrupted range change, close and reopen",ranges);
  } finally { await page.close(); }
};
