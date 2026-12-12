// Make a static release. Wallet settings and page parameters cannot turn v2 on.
import { readFile } from "node:fs/promises";
const read=path=>readFile(path,"utf8");
const replace=(source,start,end,insert)=>{
  const from=source.indexOf(start),to=source.indexOf(end,from+start.length);
  if (from<0 || to<0) throw Error("Missing layout anchor "+start);
  return source.slice(0,from)+insert+source.slice(to);
};
export async function mainPage(html) {
  let app=html
    .replace('0% platform fee, verified build.', 'Compare v1 and v2 markets and review the program proofs.')
    .replace('<link rel="stylesheet" href="style.css">','$&\n<link rel="stylesheet" href="v2.css">')
    .replace('<span>0% platform fee</span><i></i><a href="/docs#fees">Pool fees vary ↗</a>','<span>v1 + v2</span><i></i><a href="/docs#v2-fees">How fees work ↗</a>')
    .replace('<span class="tag">platform fee</span><b>0%</b>','<span class="tag">v2 pools</span><b id="statNew">–</b>')
    .replace('<div id="poolsStatus"', '<p class="v-state" id="vPoolState" role="status" hidden></p>\n    $&')
    .replace('<button class="go" id="swapGo"', '<div id="vSwapInfo" hidden></div><p class="v-message" id="vSwapState" role="status" hidden></p>\n        $&')
    .replace('<button class="go" id="rvGo"', '<div id="vRiskReview" hidden></div><label id="vRiskLabel" class="check" hidden><input type="checkbox" id="vRiskConsent">I checked this v2 pool and both token permissions.</label>\n  $&')
    .replace('Create a token and start trading against lSOL. The current v1 curve uses your token supply with no initial lSOL deposit.', 'Mint your token and put its full supply into a v2 pool. Start trading against lSOL with no lSOL deposit.')
    .replace('href="/docs#liquidity"','href="/docs#v2"')
    .replace('<h3>Live launches</h3>', '<h3>V1 curves</h3>')
    .replace('<div class="feed-head sort-launch">','<section class="v-markets" id="vMarkets" hidden><h3>V2 launch markets</h3><div class="feed" id="vMarketFeed"></div></section>\n    $&')
    .replace('>Program ↗</a>', '>V1 program ↗</a>\n      <a href="https://proofs.leanclient.app/amm-v2">V2 proofs ↗</a>')
    .replace('>Build on Solscan ↗</a>', '>V1 on Solscan ↗</a>\n        <a href="https://proofs.leanclient.app/amm-v2">V2 proofs ↗</a>')
    .replace('>Source and proofs ↗</a>', '>Source ↗</a>')
    .replace('<noscript>', (await read("v2-dialogs.html"))+'\n<noscript>');
  app=replace(app,'<section class="view" id="view-create" hidden>', '</main>',
    '<section class="view" id="view-create" hidden>\n'+await read("v2-create.html")+'  </section>\n');
  const launch=await read("v2-launch.html");
  const start=html.indexOf('        <label class="drop"'),end=html.indexOf('        <div class="box"><div class="row"><label for="lBuy"');
  if (!(start>0 && end>start)) throw Error("Missing launch fields");
  app=replace(app,'    <div class="launch" id="newTokenForm"', '  </section>',launch.replace('<!-- metadata -->',html.slice(start,end)));
  // Keep the form next to its launch choice even when many v1 markets exist.
  const split=app.indexOf('<div class="launch" id="newTokenForm"');
  const panelEnd=app.indexOf('  </section>',split);
  if (split<0 || panelEnd<0) throw Error("Missing v2 launch section");
  const panel=app.slice(split,panelEnd).replace('id="newTokenForm"','id="newTokenForm" hidden');
  app=app.slice(0,split)+app.slice(panelEnd);
  return app.replace('<section class="v-markets"',panel+'    <section class="v-markets"')
    .replace('id="newToken"','id="newToken" aria-controls="newTokenForm" aria-expanded="false"')
    .replace('id="standardCopy">Mint your token and put its full supply into a v2 pool. Start trading against lSOL with no lSOL deposit.',
      'id="standardCopy">Choose a quote token and price curve. Mint and deposit your whole supply in one transaction with a compatible wallet.');
}
export async function guidePage(page,body) {
  if (page==="agents") {
    const v2=await read("v2-agents.html");
    return body
      .replace("v1 tools</a>", 'v1 tools</a> and <a href="#v2-tools">v2 tools</a>')
      .replace('<section id="tools">',v2+'\n<section id="tools">')
      .replace("<h2>Verify a quote</h2>", "<h2>Verify a v1 quote</h2>")
      .replace("<h2>Run a read-only example</h2>", "<h2>Try a v1 read</h2>")
      .replace("<h2>Review an unsigned swap</h2>", "<h2>Review a v1 swap</h2>")
      .replace("The MCP server quotes one v1 pool at a time.", "Direct swap quotes use one pool. The <a href=\"#routes\">route tool</a> compares v2 paths and available Jupiter quotes.")
      .replace('The <a href="/docs#v2">v2 preview</a> is outside these tools.','See <a href="#v2-compare">how to verify a v2 read</a>.');
  }
  const v2=await read("v2-body.html");
  let text=body.slice(0,body.indexOf('<section id="v2">'));
  text=replace(text,'  <p>These instructions cover', '\n',
    '  <p>New launches and pools use <a href="#v2">AMM v2</a>. Existing v1 pools still support swaps and LP withdrawals. Your wallet shows the selected program before you sign.</p>');
  text=text.replace('<section id="swaps">', v2+'\n<section id="swaps">')
    .replace('<h2>Read a swap quote</h2>','<h2>Read a v1 swap quote</h2>')
    .replace('<h2>Add or withdraw liquidity</h2>', '<h2>Manage v1 LP tokens</h2>')
    .replace('<h2>Check which tokens a pool accepts</h2>','<h2>V1 token checks</h2>')
    .replace('<h2>What the proofs cover</h2>','<h2>V1 proof coverage</h2>')
    .replace('<h2>Fees and slippage</h2>', '<h2>V1 fees and slippage</h2>');
  text=replace(text,'  <h2>Open a pool</h2>','</section>',
    '  <h2>Pool creation</h2>\n  <p><a href="/#create">Create a v2 pool</a> with the first deposit in one transaction. Read the <a href="#v2">v2 guide</a> before choosing a price, fee and range. Older v1 pools used a separate first deposit and an LP token.</p>\n');
  text=replace(text,'  <h2>Launch a token on a curve</h2>', '  <details>',
    '  <h2>V1 launch curves</h2>\n  <p>Existing v1 curves trade against lSOL with no LP tokens. Buyers add real lSOL to the curve. A seller can only withdraw the lSOL the curve holds. New <a href="/#launch">standard launches</a> use a v2 position NFT and a swap fee.</p>\n');
  return text
    .replace('It reads v1 pools on Solana mainnet','It reads v1 and v2 pools on Solana mainnet')
    .replace('Check both <a href="#tokens">mint addresses','Check both <a href="#v2-checks">mint addresses');
}
