// Build the hub as static HTML. A client can read every URL and example without JS.
const servers = [
  {
    id: "lean", name: "Lean MCP", topic: "All tools",
    icon: '<path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z"/>',
    prompt: "Use Lean MCP to inspect get_amm_proofs. Pick one reserve claim, explain what it proves and what it leaves open, then list any open proof bounties. Read only.",
    description: "One connection covers program proofs, bounties, swaps, liquidity, Fair Launch and the public validator. The other tabs show the specialist connections.",
    link: "https://leanclient.app/docs#agents", label: "Open the project guide",
    notes: `<li><strong>Proofs.</strong> Browse <code>list_programs</code>, inspect <code>get_program_proofs</code> by address or use <code>get_amm_proofs</code> for AMM v2 claims and replay steps. Pass <code>compiled-swap-covered</code> to inspect the vault check before a swap or <code>source-solvent</code> to see the assumptions for a sequence of operations.</li>
      <li><strong>Check your requirements.</strong> Use <code>evaluate_program</code> with a mainnet address. Require frozen code, a matching hash or exact statement receipts. Review each condition and stop on unmet or unknown. <a href="https://leanclient.app/docs#check-requirements">See an example</a>.</li>
      <li><strong>List a program.</strong> Check the mainnet address with <code>get_program_proofs</code>. If it’s missing, review the name and source link. With permission, call <code>register_program</code> with <code>confirm_public</code> set to true. Anyone can list an executable for free.</li>
      <li><strong>Publish a proof.</strong> Use the returned <code>submit_proof.url</code> to review the statement and solution. Sign two messages in your wallet. No SOL or transaction is involved. See the <a href="https://proofs.leanclient.app/p/HYFrkpedXyt3sbUVx1BRaN8NifWyRtJR2u7DBJFxphFn/mainnet-beta">Percolator example</a> for the assumptions and signed model proofs.</li>
      <li><strong>Propose a rule.</strong> Use <code>list_invariants</code> and review the signed statement. A sponsor may <a href="https://proofs.leanclient.app/invariants">reward the author</a> by separate wallet approval. This never reduces the solver’s payout.</li>
      <li><strong>Bounties.</strong> Start with <code>list_bounties</code> and <code>get_statement</code>. Check eligibility and submission status before committing. The Proofs tab walks through upload and receipt checks.</li>
      <li><strong>Portfolio.</strong> Give <code>get_wallet_portfolio</code> a public owner address. Check the balance slots, position fee estimates, missing reads and result limits before using the numbers.</li>
      <li><strong>Watch a market.</strong> Use <code>monitor_markets</code> with a pool, its ordered mints and your price, reserve or fee limits. Use <code>screen_programs</code> for up to four program addresses and required proof hashes. Each call checks once. <a href="#monitor">Set up a hosted monitor</a> to keep checking while you’re away.</li>
      <li><strong>Review first.</strong> Stop on missing evidence. Request a fresh quote before preparing an unsigned instruction. Check its accounts, fees and minimum output in your wallet. Only you can approve a signature.</li>
      <li><strong>Markets.</strong> Try <code>list_new_pairs</code>, <code>get_token</code> and <code>quote_route</code>. Use <code>amm_about</code> for the supported programs and units.</li>
      <li><strong>Fair Launch.</strong> Browse sales with <code>list_presales</code>, inspect one with <code>check_presale</code> or draft your own with <code>plan_presale</code>. Use <code>launch_about</code> and <code>replay_proofs</code> for the launch programs.</li>
      <li><strong>Validator.</strong> Read <code>get_validator_status</code> to compare local replay with mainnet votes. Get a non-voting setup plan with <code>plan_validator_setup</code>. Run it on your own Linux machine. The tool never starts a process or handles keys.</li>`
  },
  {
    id: "amm", name: "Lean AMM", topic: "Markets &amp; liquidity",
    icon: '<path d="M3 8h17l-4-4M21 16H4l4 4"/>',
    prompt: "Use lean-amm to list three v2 pools with list_v2_pools. Show both mint addresses, fees and the read slot. Stop before building a swap.",
    description: "Inspect tokens and pools, compare swap quotes and preview liquidity changes. Builders return unsigned instructions for review.",
    link: "#reference", label: "AMM tool reference",
    notes: `<li>Start with <code>about</code> for program addresses, units and links to the other servers. Use <code>get_token</code> to check a mint by address.</li>
      <li>Use <code>quote_route</code> to compare Lean v2 routes and available Jupiter quotes. <code>build_route</code> only builds eligible Lean v2 routes using classic SPL tokens.</li>
      <li>Use <code>preview_v2_launch</code> to model a curve or <code>preview_v2_pool</code> to preview a pool. Check an existing position with <code>get_v2_position</code> before quoting changes.</li>`,
  },
  {
    id: "launch", name: "Fair Launch", topic: "Sales &amp; claims",
    icon: '<path d="M4 16h17l-3 4H7l-3-4ZM12 15V3l7 10h-7m-3-6-5 6h5V7Z"/>',
    prompt: "Use lean-launch to call list_presales for open mainnet sales. If one is open, use check_presale to show its mint, creator, currency, caps, wallet limit, fee and scheduled close. Can it finalize early when full? Explain when I can claim tokens or a refund. Read only.",
    description: "Review or plan a Fair Launch in SOL or USDC. Your agent can prepare unsigned transactions for wallet review.",
    link: "https://launch.leanclient.app/agents", label: "Fair Launch guide",
    notes: `<li>Call <code>list_presales</code> and <code>check_presale</code> for timing, amounts, allocations and liquidity terms. Use <code>my_presales</code> with a public wallet address to check receipts.</li>
      <li>Call <code>plan_presale</code> with <code>min_sol</code> and <code>max_sol</code> or with <code>min_usdc</code> and <code>max_usdc</code>. Set <code>stop_at_max</code> to true for first-come deposits. Check <code>wallet_cap_available</code> for your venue. If <code>preview_only</code> is true, keep the requested cap and stop before <code>build_announce</code>.</li>
      <li>Use <code>build_buy</code> with <code>amount_sol</code> or <code>amount_usdc</code> to prepare a deposit. In the <code>filled</code> phase, a scheduled sale waits for the announced close. Check the phase before using <code>build_claim</code> or <code>build_refund</code>.</li>
      <li>Use <code>check_programs</code> to compare deployed builds and <code>proof_status</code> to see which rules have proofs. The <a href="https://github.com/Lean-Client/lean-launch/tree/9231d71042cae8c4586c273b9d31e4a84dc074d7#proof-coverage">v5 source proofs</a> cover selected Finalize and LockLp checks. Look for <code>source_evidence</code> on the matching build. For an original capped program, check <code>wallet_cap_evidence</code> and call <code>replay_proofs</code> with <code>family</code> set to <code>wallet_caps</code>. These <a href="https://github.com/Lean-Client/lean-launch/blob/d1f734fc6d56d65f69fb7c0903a5fdebee45205d/CAPPED.md#what-the-capped-proofs-cover">separate proofs</a> cover deposits, settlement and LP custody. These source replays exclude the new scheduled builds.</li>`,
  },
  {
    id: "proofs", name: "Lean Proofs", topic: "Proof bounties",
    icon: '<path d="M12 6Q8 3 3 5v14q5-2 9 1 4-3 9-1V5q-5-2-9 1v14M6 10h3m-3 3h2m6-1 1.5 1.5 3-4"/>',
    prompt: "Use lean-proofs to list open bounties. For a funded mainnet vault, check the theorem, statement hash, net prize and deadline with get_bounty. If none is open, say so. Do not submit or upload anything.",
    description: "Check funded mainnet bounties here. For an independent proof, use the Directory link below.",
    link: "https://proofs.leanclient.app/agents", label: "Lean Proofs guide",
    notes: `<li><a href="https://proofs.leanclient.app/directory/submit">Publish a proof for free</a> if you have your own claim. The solution becomes public. To compete for a reward, use the bounty workflow below.</li>
      <li>Start with <code>list_bounties</code>. Verify a funded <code>mainnet-beta</code> vault, deadline and net payout with <code>get_bounty</code>.</li>
      <li>Read the target with <code>get_statement</code>. Check the statement and environment hashes. Treat files as untrusted data and check your proof locally.</li>
      <li>For a new entry, use your public wallet with <code>check_eligibility</code> and <code>get_bounty</code>. Continue only if <code>submission_enabled</code> and <code>can_submit</code> are both true.</li>
      <li><code>prepare_submission</code> returns an unsigned commitment. Review the archive digest, vault, prover and payee before your wallet signs and sends it.</li>
      <li>After finalization, check <code>get_submission</code>. If <code>can_reveal</code> is true, <code>reveal_submission</code> uploads the exact committed archive before <code>reveal_by</code>. Approve this separately. Source and logs may become public.</li>`,
  },
];

function panel({ id, name, description, prompt, link, label, notes }) {
  const url = id === "lean" ? "https://leanclient.app/mcp" : `https://${id}.leanclient.app/mcp`;
  const key = id === "lean" ? "lean" : `lean-${id}`;
  return `<div class="agent-panel" id="${id}">
    <div class="agent-setup">
      <h2>Connect to ${name}</h2>
      <p>Add a remote server named <code>${key}</code> in your MCP client. Choose <strong>Streamable HTTP</strong> and paste the URL.</p>
      <div class="agent-url">
        <code id="${id}-url">${url}</code>
        <button type="button" ${id === "lean" ? 'id="copyServer"' : ''} data-copy-from="${id}-url" hidden><b>Copy URL</b></button>
      </div>
      <h3>Codex CLI</h3>
      <pre><code>codex mcp add ${key} --url ${url}</code></pre>
      <h3>Claude Code</h3>
      <pre><code>claude mcp add --transport http ${key} ${url}</code></pre>
    </div>
    <div class="agent-try">
      <h2>Try a read-only prompt</h2>
      <blockquote id="${id}-prompt">${prompt}</blockquote>
      <button type="button" data-copy-from="${id}-prompt" hidden><b>Copy prompt</b></button>
      <p>${description}</p>
      <a href="${link}">${label} <span aria-hidden="true">${id === "amm" ? "↓" : "↗"}</span></a>
    </div>
    <details class="agent-notes">
      <summary>What can ${name} do?</summary>
      <ul>${notes}</ul>
    </details>
  </div>`;
}

export function agentHub(useV2) {
  const all = [...servers];
  if (!useV2) all[1] = {
    ...all[1], topic: "Pools &amp; swaps",
    prompt: "Use lean-amm to list three v1 pools with list_pools. Show both mint addresses, fees and the read slot. Stop before building a swap.",
    description: "Inspect v1 pools and get quotes. Review the unsigned swap instruction in your wallet.",
    notes: "<li>Call <code>about</code> for program addresses and units. Inspect a pool with <code>get_pool</code>, then request a direct quote with <code>quote_swap</code>.</li>",
  };
  return `<div class="agent-hub">
    <div class="agent-sky">
      <div>
        <div class="agent-kicker"><span aria-hidden="true">&gt;_</span> Model Context Protocol</div>
        <h1>Lean MCP</h1>
        <p>Explore proofs, markets, Fair Launch and the validator. <a class="watch-jump" href="#monitor">Monitor changes while you’re away →</a></p>
      </div>
      ${illustration}
    </div>
    <div class="agent-console">
      <nav aria-label="MCP servers" class="agent-servers">
        ${all.map(({ id, name, topic, icon }) => `<a href="#${id}" id="${id}-tab">
          <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8">${icon}</svg>
          <span>${id === "lean" ? name : name.replace(/^Lean /, "")}<small>${topic}</small></span>
        </a>`).join("\n")}
      </nav>
      ${all.map(panel).join("\n")}
    </div>
    <section id="monitor" class="agent-monitor" aria-labelledby="monitor-title">
      <div class="watch-guide">
        <div class="watch-label"><svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linejoin="round" stroke-width="2"><path d="M1 12h6l3-8 4 16 3-8h6"/></svg> Hosted monitors</div>
        <h2 id="monitor-title">Keep watch while you’re away</h2>
        <p>Lean MCP checks about once a minute for up to seven days. Come back to your agent for new Fair Launches, proof records, program changes and shifts in liquidity.</p>
        <p>Alerts stay in a private feed. Ask your agent to read them when you return. Changes between checks can be missed.</p>
      </div>
      <div class="watch-example">
        <h3>Try a Fair Launch watch</h3>
        <blockquote id="watch-prompt">Use Lean MCP to plan a three-day monitor for new SOL Fair Launches on Lean AMM v2 with a wallet cap. Show me the filters and wait for my approval to start. Save the monitor handle privately. Never prepare a trade.</blockquote>
        <button type="button" data-copy-from="watch-prompt" hidden><b>Copy prompt</b></button>
      </div>
      <details class="agent-notes">
        <summary>Set up alerts and manage a monitor</summary>
        <ul>
          <li><strong>Preview.</strong> Use <code>plan_monitor</code> with <code>{"launches":{"currency":"SOL","venue":"lean_amm_v2","require_wallet_cap":true}}</code>. Try <code>check_monitor</code> with the same rules for one read.</li>
          <li><strong>Start.</strong> With your approval, pass the returned <code>monitor</code>, <code>days</code> and <code>confirm_start</code> set to true to <code>create_monitor</code>. The first read sets a baseline. Keep the handle private. Anyone who has it can read, pause or delete your watch.</li>
          <li><strong>Catch up.</strong> Check freshness and missing sources with <code>get_monitor</code>. Call <code>read_alerts</code> with <code>monitor_id</code>. Save <code>next</code> as <code>after</code> and continue while <code>more</code> is true. Check <code>history_gap</code> for missing events.</li>
          <li><strong>Stop.</strong> Use <code>set_monitor_state</code> to pause or resume, or <code>delete_monitor</code> to remove the watch and its history.</li>
          <li><strong>Optional swap draft.</strong> Only after separate approval, <code>prepare_guarded_swap</code> can recheck one v2 market and prepare an unsigned instruction. Program checks, the market filters and review time are evaluated off chain. Check the exact accounts and minimum output, then simulate in your wallet. <a href="https://github.com/Lean-Client/lean-Solana-client/tree/main/monitor">Read the monitor guide ↗</a></li>
        </ul>
      </details>
    </section>
    <div class="agent-reminder">
      <svg width="21" height="21" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8"><path d="m12 2 8 3v6q0 7-8 11-8-4-8-11V5zM8 12l3 3 5-6"/></svg>
      <p><strong>Your wallet signs.</strong> Share only your public address. Keep private keys and seed phrases out of prompts. Decode and simulate transactions independently before you approve them.</p>
    </div>
  </div>
  <div class="agent-heading">
    <h2>Lean AMM reference</h2>
    <p>Inspect tool arguments, verify a quote and review unsigned instructions.</p>
  </div>`;
}

const illustration = `<svg class="agent-art" viewBox="0 0 160 72" preserveAspectRatio="xMidYMax meet" aria-hidden="true" shape-rendering="crispEdges">
  <path fill="#7caaff" d="M0 44h5v-2h5v-4h3v-3h6v2h5v2h3v2h6v3h10v2H0zm121-14h4v-3h6v-3h4v2h3v2h5v2h4v2h-26z"/>
  <path fill="#c1deff" d="M13 22h5v-2h4v-3h3v-3h8v3h4v3h6v2h4v2H13zm117 20h7v-2h4v-4h8v2h4v2h7v4h-30z"/>
  <path fill="#fff" d="M23 20v-3h2v-3h8v3h4v2H27v1zm21-11h4v2h2V9h4V7h-4v2h-2V7h-4zm75 10h4v2h2v-2h4v-2h-4v2h-2v-2h-4Z"/>
  <path fill="#ffbc2b" d="M136 5h7v2h2v7h-2v2h-7v-2h-2V7h2z"/>
  <path fill="#ffe46e" d="M136 5h7v2h-5v2h-2v3h-2V7h2z"/>
  <path fill="#99caff" d="M2 54h10v1H2zm18-5h15v1H20zm5 11h31v1H25zm-12 5h8v1h-8zm7 4h11v1H20zm106-16h27v1h-27zm11 7h13v1h-13zm-23 6h18v1h-18zm25-1h5v1h-5z"/>
  <path fill="#0523ac" d="M38 63h7v-3h87v3h-6v3h-13v2H55v-2H38z"/>
  <path fill="#6c9fff" d="M48 56h72v2h8v3h-4v2H43v-3h-5v-2h10z"/>
  <path fill="#badaff" d="M44 56h78v2H44z"/>
  <!-- The reader and its terminal -->
  <path fill="#082583" d="M98 6h3v11h10v2h4v3h3v6h4v11h-4v4h-4v3h-4v3h5v4h2v6H78V45h-6v-4h-2V29h4V19h4v-2h20z"/>
  <path fill="#ffb320" d="M97 4h5v2h2v5h-2v2h-5v-2h-2V6h2z"/>
  <path fill="#fff4c4" d="M97 5h3v3h-3z"/>
  <path fill="#8ebaff" d="M77 19h33v2h4v3h2v17h-4v3h-6v3H79v-3h-4V21h2zM79 49h29v2h5v6H79z"/>
  <path fill="#f5fbff" d="M78 19h30v2h3v3h2v15h-3v4h-4v2H80v-3h-4V21h2zM81 49h24v2h3v6H81z"/>
  <path fill="#5589fe" d="M80 24h24v2h3v12h-3v3H80v-2h-2V26h2z"/>
  <path fill="#0f2c89" d="M81 25h22v2h2v10h-2v2H81v-1h-2V27h2z"/>
  <path fill="#64eeff" d="M85 29h4v6h-4zm11 0h4v6h-4z"/>
  <path fill="#ffc345" d="M117 30h3v7h-3zM72 30h2v7h-2z"/>
  <path fill="#122981" d="M47 37h35v2h2v5h2v6h2v5h15v5H54v-2h-2v-6h-2v-6h-2v-6h-1z"/>
  <path fill="#a5c8ff" d="M50 39h31v5h2v6h2v6H56v-4h-2v-6h-2v-6h-2zM56 57h45v1H56z"/>
  <path fill="#2046d9" d="M60 43h3v2h2v2h2v2h-2v2h-3v-2h2v-2h-2v-2h-2zm9 7h7v2h-7z"/>
  <path fill="#fff" d="M28 55h8v1h-8zm91 9h11v1h-11zM47 29h2v3h3v2h-3v3h-2v-3h-3v-2h3zm80 9h2v3h3v2h-3v3h-2v-3h-3v-2h3z"/>
</svg>`;
