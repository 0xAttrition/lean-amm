import Lean.Util.CollectAxioms
import Output
open Lean

run_cmd do
  let env ← getEnv
  for mod in [`Settlement, `Payout, `CpiFrame, `Output] do
    let some idx := env.getModuleIdx? mod | throwError "Missing module {mod}"
    let mut count := 0
    for c in env.header.moduleData[idx]!.constants do
      if c matches .axiomInfo _ then throwError "Unexpected axiom {c.name}"
      if c.isTheorem then
        count := count + 1
        for ax in ← collectAxioms c.name do
          unless #[``propext,``Classical.choice,``Quot.sound].contains ax do
            throwError "Unexpected axiom {ax} in {c.name}"
    unless count > 0 do throwError "No theorems in {mod}"
    logInfo m!"{mod} passed for {count} declarations using standard axioms only."
