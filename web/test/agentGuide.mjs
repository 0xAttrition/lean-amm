// Shared offline Playwright context from test/ui.mjs. Never contact a server.
import assert from "node:assert/strict";

export async function checkAgentGuide(page, base, v2) {
  const original = page.viewportSize();
  await page.goto(base + "/agents");
  const clipboard = async (selector, index = 0) => {
    await page.locator(selector).nth(index).click();
    return page.evaluate(() => navigator.clipboard.readText());
  };
  const active = async id => {
    assert.equal(await page.locator('.agent-servers [aria-selected="true"]').getAttribute("aria-controls"), id);
    assert.equal(await page.locator(".agent-panel:visible").getAttribute("id"), id);
  };
  const fits = async width => {
    await page.setViewportSize({ width, height: 840 });
    const more=page.locator(".lc-more");
    const compact=await more.isVisible();
    if(compact)await more.locator("summary").click();
    assert(await page.evaluate(() => {
      const nav = document.querySelector(".tabs");
      const agents = nav.querySelector(".lc-more").offsetWidth ?
        nav.querySelector('.lc-more a[href="/agents"]') : nav.querySelector('[data-view="agents"]');
      const {left, right, width, top, bottom} = agents.getBoundingClientRect();
      return left >= 0 && width > 0 && right <= innerWidth + 1 && top >= 0 && bottom <= innerHeight &&
        agents.contains(document.elementFromPoint((left+right)/2,(top+bottom)/2)) &&
        document.documentElement.scrollWidth <= innerWidth;
    }), "Agents layout at " + width);
    if(compact)await page.keyboard.press("Escape");
  };
  await active("lean");
  assert.match(await page.textContent("#lean"), /register_program/);
  assert.equal(await page.locator('#lean a[href^="https://proofs.leanclient.app/p/"]').count(),1);
  assert.equal(await page.locator('#proofs a[href="https://proofs.leanclient.app/directory/submit"]').count(),1);
  assert.equal(await page.locator("article section").count(), v2 ? 11 : 7);
  assert.equal(await clipboard("#copyServer"), "https://leanclient.app/mcp");
  for (const id of ["lean", "amm", "launch", "proofs"]) {
    await page.locator("#" + id + "-tab").click();
    await active(id);
    const root = "#" + id + " ", endpoint = id === "lean" ? "https://leanclient.app/mcp" : "https://" + id + ".leanclient.app/mcp";
    assert.equal(new URL(page.url()).hash, "#" + id);
    assert.equal(await clipboard(root + ".agent-url button"), endpoint);
    const key = id === "lean" ? "lean" : "lean-" + id;
    assert.equal(await clipboard(root + ".codeframe button", 0), "codex mcp add " + key + " --url " + endpoint);
    assert.equal(await clipboard(root + ".codeframe button", 1), "claude mcp add --transport http " + key + " " + endpoint);
    assert.equal(await clipboard(root + ".agent-try button"), await page.textContent("#" + id + "-prompt"));
    await page.locator(root + "summary").click();
    for (const width of [320, 375, 390, 768, 820, 1024, 1440]) await fits(width);
  }
  await page.reload();
  await active("proofs");
  await page.locator("#proofs-tab").press("ArrowRight");
  await active("lean");
  await page.goBack();
  await page.locator("#proofs").waitFor({ state: "visible" });
  await page.locator("#proofs-tab").press("Home");
  await active("lean");
  if (v2) {
    await page.locator("#find").fill("build_v2_liquidity");
    assert(await page.isVisible("#v2-tools"));
    assert(await page.isVisible("#v2-tools details[open]"));
    await page.locator("#find").fill("");
  }
  await page.setViewportSize(original);
}
