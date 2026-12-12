// Where the program lives and where the page reads from. `scripts/deploy.sh` fills in `program`.
window.LEAN_AMM = {
  program: "AMXwyCL9aEBrbEWdMEi1ro89VCwPhNrQPdeRkGCf9n8E",
  api: "https://lean-amm-api-production.up.railway.app", // the backend (server/, on Railway): pools, token search, the RPC relay
  rpc: "/api/rpc", // used only without a backend
  lsol: { pool: "FCYwiSDonugcEKUpMvAAuMiGhDErxG2kkLPMCkSFAYAM", mint: "LSoLDHpfdqaM4DSe76EX5Yj72ZT14UgLQFb7964QCib" }, // Lean's staked SOL
  launches: true, // the program on mainnet has OpenCurve (upgraded 2026-12-02)
  cluster: "mainnet-beta",
  source: "https://github.com/Lean-Client/lean-amm",
};
