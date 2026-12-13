import { V2_ENABLED } from "./src/v2deployment.js";
import { mainPage,guidePage } from "./build-v2.mjs";
import { agentHub } from "./src/agentHub.js";
import { build } from "esbuild";
import { readFile, writeFile, mkdir, copyFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL(".", import.meta.url)));
const read = path => readFile(path, "utf8");
const bundle = (entry, outfile) => build({
  entryPoints: [entry], outfile, bundle: true, minify: true, format: "esm", target: "es2020",
  define: { "process.env.NODE_ENV": '"production"', global: "globalThis" }
});

await bundle("src/app.js", "app.js");
const original = await read("index.html");
const index = V2_ENABLED ? await mainPage(original) : original;
const header = index.slice(0, index.indexOf('  <!-- ==='))
  .replace(/<script src="theme.js"><\/script>/, '$&\n<link rel="stylesheet" href="guide.css">')
  .replace(/<button class="iconbtn" id="settings".*?<\/button>/, "")
  .replace(/<button class="connect".*?<\/button>/, '<a class="connect" href="/#swap">Open app</a>')
  .replace(/href="#(swap|pools|stake|launch|pairs|portfolio)"/g, 'href="/#$1"');
const footer = index.slice(index.indexOf("<footer "), index.indexOf("<!-- dialogs -->"));
const guideHero = {
  docs: ["AMM guide", "Learn how swaps, liquidity and staking work. Try a trade with example numbers, then check the details before signing."],
  agents: ["Lean MCP", "Connect an agent to search Solana program proofs, compare markets, check presales, find bounties and follow the Lean validator."]
};
async function guide(page) {
  const [title, desc] = guideHero[page];
  const fragment = await read(page === "docs" ? "guide-body.html" : "agents-body.html");
  const body = V2_ENABLED ? await guidePage(page,fragment) : fragment;
  const sections = Array.from(body.matchAll(/<section id="([a-z0-9-]+)">\s*<h2>([^<]+)<\/h2>/g));
  if (!sections.length || sections.length !== body.split("<section ").length - 1 ||
      new Set(sections.map(x => x[1])).size !== sections.length) throw Error("Check guide section IDs");
  const navigation = sections.map(([,id,name]) => `<a href="#${id}">${name}</a>`).join("\n");
  const pageTitle = page === "agents" ? "Lean MCP · Agents" : `${title} · Lean AMM`;
  const masthead = header.replace(/<title>.*?<\/title>/, `<title>${pageTitle}</title>`)
    .replace(/<meta name="description".*>/, `<meta name="description" content="${desc}">`)
    .replace(/<meta property="og:title".*>/, `<meta property="og:title" content="${pageTitle}">`)
    .replace(/<meta property="og:description".*>/, `<meta property="og:description" content="${desc}">`)
    .replace(`data-view="${page}"`, `aria-current="page" data-view="${page}"`);
  const intro = page === "agents" ? agentHub(V2_ENABLED) : `
  <div class="guide-head">
    <h1>${title}</h1>
    <p>${desc}</p>
  </div>`;
  const start = page === "agents" ? masthead.replace("</head>", '<link rel="stylesheet" href="agents.css">\n</head>') : masthead;
  return start + intro + `
  <div class="guide" id="reference">
    <aside>
      <label class="find"><input type="search" id="find" aria-label="Search this guide" placeholder="Search this guide" autocomplete="off"></label>
      <details id="contents" open><summary>On this page</summary><nav aria-label="On this page">${navigation}</nav></details>
      <p id="matches" role="status" hidden></p>
    </aside>
    <article>
      <p id="noMatches" hidden>No matching sections. <button id="clearQuery" type="button">Clear search</button></p>
      ${body}
      <div class="next-guide">${page === "docs" ? '<a href="/agents">Connect an agent →</a>' : '<a href="/docs">Read the AMM guide →</a>'}<a href="#main">Back to top ↑</a></div>
    </article>
  </div>
</main>
${footer}<script type="module" src="guide.js"></script>
</body>
</html>
`;
}


// Keep the self-contained AMM and its public API aliases intact. The main
// domain reuses the same pages with site-local navigation and shared assets.
function clientLinks(html) {
  return html
    .replaceAll('id="presalePath" href="https://launch.leanclient.app/"','id="presalePath" href="/presales/new"')
    .replaceAll('href="https://launch.leanclient.app/agents"', 'href="/agents/presales"')
    .replaceAll('href="https://proofs.leanclient.app/agents"', 'href="/agents/proofs"')
    .replaceAll('href="https://launch.leanclient.app/"','href="/presales"')
    .replaceAll('href="https://launch.leanclient.app/', 'href="/presales/')
    .replaceAll('href="https://proofs.leanclient.app/"','href="/proofs"')
    .replaceAll('href="https://proofs.leanclient.app/','href="/')
    .replace('href="https://amm.leanclient.app/docs">Docs</a>', 'href="/docs">Docs</a>')
    .replaceAll('href="https://amm.leanclient.app/docs','href="/docs/amm')
    .replaceAll('href="https://amm.leanclient.app/','href="/')
    .replaceAll('href="https://leanclient.app/','href="/')
    .replaceAll('>Presales ↗</a>','>Presales</a>')
    .replaceAll('>Program proofs ↗</a>', '>Program proofs</a>')
    .replaceAll('>Proofs ↗</a>', '>Proofs</a>')
    .replaceAll('Plan a presale ↗','Create a presale →')
    .replace('href="/presales">Presales</a>', 'href="/presales">Presales</a>\n      <a href="/proofs">Proofs</a>');
}

// Keep the output allowlisted. The Lean Client stake entry serves assets under /s/.
await rm("dist", { recursive:true, force:true });
await mkdir("dist/s", { recursive:true });
const shared = ["config.js","theme.js","app.js","logo.svg","lsol.png","shore.svg","style.css","markets.css","discover.css","trading.css","verification.css","portfolio.css"];
if (V2_ENABLED) shared.push("v2.css");
await writeFile("dist/index.html",index);
for (const f of [...shared,"lsol.json","guide.css","agents.css"]) await copyFile(f, join("dist",f));
let stake = index;
for (const f of shared) {
  await copyFile(f, join("dist","s",f));
  stake = stake.replaceAll('="' + f + '"', '="/s/' + f + '"');
}
stake = stake.replaceAll('href="/docs', 'href="https://amm.leanclient.app/docs')
  .replaceAll('href="/agents', 'href="https://leanclient.app/agents');
await writeFile("dist/stake.html", stake);
const front = stake.replace('href="https://amm.leanclient.app/docs" data-view="docs"', 'href="/docs" data-view="docs"')
  .replace('<html lang="en"', '<html data-client="true" lang="en"')
  .replace('href="#swap" aria-label="Lean AMM home"', 'href="/" aria-label="Lean Client home"')
  .replace('>Lean AMM</span>', '>Lean Client</span>')
  .replace('<title>Swap · Lean AMM</title>', '<title>Lean Client · Swap on Solana</title>')
  .replace('property="og:title" content="Lean AMM"', 'property="og:title" content="Lean Client · Swap on Solana"')
  .replaceAll('href="https://leanclient.app/', 'href="/');
await writeFile("dist/front.html", clientLinks(front));
for (const page of ["docs", "agents"]) {
  const originalPage=await guide(page);
  await writeFile(`dist/${page}.html`,originalPage);
  let client=originalPage.replace('>Lean AMM</span>', '>Lean Client</span>')
    .replace('aria-label="Lean AMM home"', 'aria-label="Lean Client home"')
    .replaceAll('href="/docs#','href="/docs/amm#')
    .replace('href="/docs">Read the AMM guide','href="/docs/amm">Read the AMM guide')
    .replace('<html lang="en"', '<html data-client="true" lang="en"');
  for(const f of [...shared,"agents.css","guide.css","guide.js"]) client=client.replaceAll('="'+f+'"','="/s/'+f+'"');
  await writeFile(`dist/client-${page}.html`,clientLinks(client));
}
await bundle("src/guide.js", "dist/guide.js");
for (const f of ["guide.js","guide.css","agents.css"]) await copyFile(join("dist",f),join("dist","s",f));
