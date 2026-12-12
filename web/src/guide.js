const $ = id => document.getElementById(id);
const root = document.documentElement;
$("theme").onclick = () => {
  root.dataset.theme = root.dataset.theme === "night" ? "blue" : "night";
  try { localStorage.setItem("theme", root.dataset.theme); } catch {}
};
const contents = $("contents"), input = $("find");
const compact = matchMedia("(max-width: 860px)");
function layout() { contents.open = !compact.matches; }
layout();
compact.addEventListener("change", layout);
const sections = [...document.querySelectorAll("article section")];
const links = [...contents.querySelectorAll("nav a")];
const text = sections.map(s => s.textContent.toLowerCase());
const disclosures = [...document.querySelectorAll("article details")];
const openBefore = new Set();
function search() {
  const q = input.value.toLowerCase().trim();
  if (q && !input.dataset.searching) {
    openBefore.clear();
    for (const d of disclosures) if (d.open) openBefore.add(d);
    input.dataset.searching = "1";
  }
  let total = 0;
  sections.forEach((s, i) => {
    const hide = q && !text[i].includes(q);
    s.hidden = links[i].hidden = Boolean(hide);
    if (!hide) total++;
  });
  for (const d of disclosures) d.open = q ? d.textContent.toLowerCase().includes(q) : openBefore.has(d);
  if (!q) delete input.dataset.searching;
  $("matches").textContent = total + (total === 1 ? " section" : " sections");
  $("matches").hidden = !q;
  $("noMatches").hidden = total !== 0;
  if (compact.matches) contents.open = !!q && total > 0;
  else if (q) contents.open = true;
  markSection();
}
input.addEventListener("input", search);
$("clearQuery").onclick = () => { input.value = ""; search(); input.focus(); };
input.addEventListener("keydown", e => {
  if (e.key === "Enter") links.find(x => !x.hidden)?.click();
});
document.addEventListener("click", e => {
  const link = e.target.closest('a[href^="#"]');
  if (!link) return;
  if (input.value && !contents.contains(link)) { input.value = ""; search(); }
  if (compact.matches) contents.open = false;
  if (link.id === "skip") { e.preventDefault(); $("main").focus(); }
});
function markSection() {
  const top = $("nav").offsetHeight + 62;
  let active;
  for (const s of sections) {
    if (s.hidden) continue;
    if (!active || s.getBoundingClientRect().top <= top) active = s;
  }
  for (const link of links) {
    if (link.hash.slice(1) === active?.id) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  }
}
markSection();
addEventListener("scroll",markSection,{ passive:true });
addEventListener("hashchange", () => {
  const target = $(location.hash.slice(1));
  if (target?.hidden && input.value) { input.value = ""; search(); target.scrollIntoView(); }
  markSection();
});
// On the agent page, preserve standalone links to all three servers. The
// HTML without scripting is a single, readable sequence of instructions.
const serverNav = document.querySelector(".agent-servers");
if (serverNav) {
  const tabs = [...serverNav.querySelectorAll("a")];
  const panel = tab => $(tab.hash.slice(1));
  function select(tab) {
    for (const item of tabs) {
      item.setAttribute("aria-selected", String(item === tab));
      item.tabIndex = item === tab ? 0 : -1;
      panel(item).hidden = item !== tab;
    }
  }
  function fromHash() {
    const chosen = tabs.find(tab => tab.hash === location.hash);
    if (!chosen && location.hash && serverNav.querySelector("[aria-selected=true]")) return;
    select(chosen || tabs[0]);
    if (chosen) serverNav.scrollIntoView({ block: "nearest" });
  }
  serverNav.setAttribute("role", "tablist");
  tabs.forEach((tab, i) => {
    const pane = panel(tab);
    pane.setAttribute("role", "tabpanel");
    pane.setAttribute("aria-labelledby", tab.id);
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-controls", pane.id);
    tab.addEventListener("click", e => {
      if (e.ctrlKey || e.shiftKey || e.metaKey || e.altKey || e.button) return;
      e.preventDefault();
      select(tab);
      if (location.hash !== tab.hash) history.pushState(null, "", tab.hash);
    });
    tab.addEventListener("keydown", e => {
      const target = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1, " ": i }[e.key];
      if (target === undefined) return;
      e.preventDefault();
      const next = tabs[(target + tabs.length) % tabs.length];
      next.focus(); next.click();
    });
  });
  fromHash();
  addEventListener("hashchange", fromHash);
}
function enableCopy(button, source, label) {
  let timer;
  const text = label.textContent;
  label.setAttribute("aria-live", "polite");
  button.onclick = async () => {
    clearTimeout(timer);
    try {
      await navigator.clipboard.writeText(source.textContent);
      label.textContent = "Copied";
    } catch {
      const range = document.createRange();
      range.selectNodeContents(source);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      label.textContent = "Selected";
    }
    timer = setTimeout(() => label.textContent = text, 2100);
  };
}
for (const button of document.querySelectorAll("[data-copy-from]")) {
  enableCopy(button, $(button.dataset.copyFrom), button.querySelector("b"));
  button.hidden = false;
}
for (const block of document.querySelectorAll("pre")) {
  const frame = document.createElement("div"), btn = document.createElement("button");
  frame.className = "codeframe";
  block.setAttribute("tabindex","0");
  block.replaceWith(frame);
  btn.type = "button"; btn.textContent = "Copy";
  frame.append(block, btn);
  enableCopy(btn, block, btn);
}

// Six decimals, the same integer divisions as a direct v1 swap.
const units = amount => (amount / 1_000_000n).toString() + "." + (amount % 1_000_000n).toString().padStart(6, "0");
function updateExample() {
  const size = BigInt($("tradeSize").value);
  const fee = BigInt($("tradeFee").value), slip = BigInt($("tradeSlip").value);
  const input = size * 1_000_000n;
  const net = input * (10000n - fee) / 10000n;
  const out = net * 4_000_000_000n / (1_000_000_000n + net);
  $("sent").textContent = size + " A";
  $("exampleFee").textContent = units(input - net) + " A";
  $("exampleResult").textContent = units(out) + " B";
  $("exampleMin").textContent = units(out * (10000n - slip) / 10000n) + " B";
  $("impact").textContent = ((1 - Number(out) / (4 * Number(net))) * 100).toFixed(2) + "%";
  const points = Array.from({length:91},(_,i) => {
    const x = i / 90;
    return (12 + x * 336) + "," + (12 + 112 * (2 - 2 / (1 + x)));
  });
  $("curveLine").setAttribute("points",points.join(" "));
  const x = 12 + Number(net) / 1e9 * 336;
  const y = 12 + Number(out) / 2e9 * 112;
  $("curveDot").setAttribute("cx",x);
  $("curveDot").setAttribute("cy",y);
  $("curveDashes").setAttribute("d","M12 "+y+" H"+x+" V128");
}
if ($("tradeSize")) {
  for (const id of ["tradeSize","tradeFee","tradeSlip"]) $(id).oninput = updateExample;
  $("resetTrade").onclick = () => {
    $("tradeSize").value = "10"; $("tradeFee").value = "30"; $("tradeSlip").value = "50"; updateExample();
  };
  updateExample();
}
