import { openingValue, warmLaunchPrices, launchTerms } from "./launchValuation.js";
import { short } from "./tokens.js";

const client = globalThis.document?.documentElement?.hasAttribute("data-client");
const origin = client ? "/presales" : "https://launch.leanclient.app";
const key = value => typeof value === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
const number = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 6 });
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function element(tag, text) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  return el;
}

function row(sale) {
  const { presale, mint, launcher, raised, maximum, currency, phase, full, opens, closes } = sale;
  const filled = phase === "filled", open = phase === "open" || filled;
  const when = Date.parse(open ? closes : opens);
  if (![presale, mint, launcher].every(key) || (!open && phase !== "notice") || (filled && full !== true) ||
      !["SOL", "USDC"].includes(currency) || !Number.isFinite(when) ||
      ![raised, maximum].every(value => typeof value === "string" && /^[0-9]+(?:[.][0-9]+)?$/.test(value) &&
        Number.isFinite(Number(value))) || Number(maximum) <= 0) throw Error("Invalid presale");
  const link = element("a");
  link.className = "lc-sale";
  link.href = `${origin}/${presale}`;
  const token = element("span"), stage = element("span"), progress = element("span");
  const label = element("b", sale.name || sale.symbol || short(mint));
  label.dir = "auto";
  label.title = `Mint ${mint}`;
  const creator = element("small", `Creator ${short(launcher)}`);
  creator.title = launcher;
  token.append(label, creator);
  const terms=launchTerms(sale);
  if(terms.length) token.append(element("small",terms.join(" · ")));
  stage.append(element("em", open ? (full ? "Full" : "Live") : "Upcoming"),
    element("small", `${filled ? "Launch from" : open ? "Closes" : "Opens"} ${date.format(when)}`));
  const meter = element("progress");
  meter.max = Number(maximum);
  meter.value = Math.min(Number(raised), meter.max);
  meter.setAttribute("aria-label", "Progress toward hard cap");
  progress.append(element("small", `${number.format(raised)} / ${number.format(maximum)} ${currency} raised`), meter);
  const valuation = element("span");
  valuation.className = "lc-opening";
  const valueText=element("b"), price=element("small");
  valuation.append(element("small", "Starting cap · full supply"), valueText, price);
  const arrow = element("span", client ? "→" : "↗");
  arrow.setAttribute("aria-hidden", "true");
  link.append(token, stage, progress, valuation, arrow);
  function updateValue() {
    const value = openingValue(sale);
    valuation.title = value?.title ?? "Opening valuation unavailable";
    valueText.textContent = value?.text ?? "—";
    price.textContent = value?.price || "";
    price.hidden = !price.textContent;
  }
  updateValue();
  return { link, updateValue };
}

// Refresh only when the homepage preview is in view. A failed scan must
// never appear as an empty market.
export function bindPresales() {
  const box = document.getElementById("lcPresales");
  const rows = document.getElementById("lcSales");
  const status = document.getElementById("lcSaleStatus");
  let visible = false, busy = false, updated = 0, timer;
  async function update() {
    clearTimeout(timer);
    if (!visible || document.hidden || busy) return;
    const wait = 60000 - (Date.now() - updated);
    if (wait > 0) { timer = setTimeout(update, wait); return; }
    busy = true;
    try {
      const response = await fetch((client ? "" : origin) + "/presales.json", {
        credentials: "omit", redirect: "error", signal: AbortSignal.timeout(12000)
      });
      if (!response.ok) throw Error();
      const data = await response.json();
      if (data.cluster !== "mainnet-beta" || !Array.isArray(data.presales) ||
          !Number.isInteger(data.unreadable) || data.unreadable < 0) throw Error();
      const entries = data.presales.slice(0, 3).map(row);
      rows.replaceChildren(...entries.map(entry => entry.link));
      if (entries.length) warmLaunchPrices(() => entries.forEach(entry => entry.updateValue()));
      status.textContent = data.unreadable ? "Some Fair Launches couldn’t be read" :
        entries.length ? "Live & upcoming" : "No live or upcoming Fair Launches";
    } catch {
      rows.replaceChildren();
      status.textContent = "Fair Launch preview unavailable";
    } finally {
      busy = false;
      updated = Date.now();
      if (visible && !document.hidden) timer = setTimeout(update, 60000);
    }
  }
  document.addEventListener("visibilitychange", update);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    update();
  }, { rootMargin: "200px" }).observe(box);
}
