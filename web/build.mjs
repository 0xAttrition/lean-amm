import { V2_ENABLED } from "./src/v2deployment.js";
import { mainPage,guidePage } from "./build-v2.mjs";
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
  .replace(/href="#(swap|pools|stake|launch|pairs)"/g, 'href="/#$1"');
const footer = index.slice(index.indexOf("<footer "), index.indexOf("<!-- dialogs -->"));
const guideHero = {
  docs: ["AMM guide", "Learn how swaps, liquidity and staking work. Try a trade with example numbers, then check the details before signing."],
  agents: ["Build with Lean AMM", "Find pools, quote trades and build unsigned swaps using the Model Context Protocol."]
};
async function guide(page) {
  const [title, desc] = guideHero[page];
  const fragment = await read(page === "docs" ? "guide-body.html" : "agents-body.html");
  const body = V2_ENABLED ? await guidePage(page,fragment) : fragment;
  const sections = Array.from(body.matchAll(/<section id="([a-z0-9-]+)">\s*<h2>([^<]+)<\/h2>/g));
  if (!sections.length || sections.length !== body.split("<section ").length - 1 ||
      new Set(sections.map(x => x[1])).size !== sections.length) throw Error("Check guide section IDs");
  const navigation = sections.map(([,id,name]) => `<a href="#${id}">${name}</a>`).join("\n");
  const masthead = header.replace(/<title>.*?<\/title>/, `<title>${title} · Lean AMM</title>`)
    .replace(/<meta name="description".*>/, `<meta name="description" content="${desc}">`)
    .replace(/<meta property="og:title".*>/, `<meta property="og:title" content="${title} · Lean AMM">`)
    .replace(/<meta property="og:description".*>/, `<meta property="og:description" content="${desc}">`)
    .replace(`data-view="${page}"`, `aria-current="page" data-view="${page}"`);
  return masthead + `
  <div class="guide-head">
    <h1>${title}</h1>
    <p>${desc}</p>
    ${page === "agents" ? '<button id="copyServer" type="button" data-copy="https://amm.leanclient.app/mcp"><span>https://amm.leanclient.app/mcp</span><b>Copy</b></button>' : ''}
  </div>
  <div class="guide">
    <aside>
      <label class="find"><input type="search" id="find" aria-label="Search this guide" placeholder="Search this guide" autocomplete="off"></label>
      <details id="contents" open><summary>On this page</summary><nav aria-label="On this page">${navigation}</nav></details>
      <p id="matches" role="status" hidden></p>
    </aside>
    <article>
      <p id="noMatches" hidden>No matching sections. <button id="clearQuery" type="button">Clear search</button></p>
      ${body}
      <div class="next-guide">${page === "docs" ? '<a href="/agents">Build with Lean AMM →</a>' : '<a href="/docs">Read the AMM guide →</a>'}<a href="#main">Back to top ↑</a></div>
    </article>
  </div>
</main>
${footer}<script type="module" src="guide.js"></script>
</body>
</html>
`;
}

// Keep the output allowlisted. The Lean Client stake entry serves assets under /s/.
await rm("dist", { recursive:true, force:true });
await mkdir("dist/s", { recursive:true });
const shared = ["config.js","theme.js","app.js","logo.svg","lsol.png","shore.svg","style.css","markets.css"];
if (V2_ENABLED) shared.push("v2.css");
await writeFile("dist/index.html",index);
for (const f of [...shared,"lsol.json","guide.css"]) await copyFile(f, join("dist",f));
let stake = index;
for (const f of shared) {
  await copyFile(f, join("dist","s",f));
  stake = stake.replaceAll('="' + f + '"', '="/s/' + f + '"');
}
stake = stake.replaceAll('href="/docs', 'href="https://amm.leanclient.app/docs')
  .replaceAll('href="/agents', 'href="https://amm.leanclient.app/agents');
await writeFile("dist/stake.html", stake);
const front = stake.replace('href="https://amm.leanclient.app/docs" data-view="docs"', 'href="/docs" data-view="docs"')
  .replace('<html lang="en"', '<html data-client="true" lang="en"')
  .replace('href="#swap" aria-label="Lean AMM home"', 'href="/" aria-label="Lean Client home"')
  .replace('>Lean AMM</span>', '>Lean Client</span>')
  .replace('<title>Swap · Lean AMM</title>', '<title>Lean Client · Swap on Solana</title>')
  .replace('property="og:title" content="Lean AMM"', 'property="og:title" content="Lean Client · Swap on Solana"')
  .replaceAll('href="https://leanclient.app/', 'href="/');
await writeFile("dist/front.html", front);
for (const page of ["docs", "agents"]) await writeFile(`dist/${page}.html`, await guide(page));
await bundle("src/guide.js", "dist/guide.js");
