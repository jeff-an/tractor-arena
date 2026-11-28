import { applyMatchAction, chooseMatchAction, matchSeatView, newFullMatch } from "./full-match.js";

let match = newFullMatch(process.argv[2] ?? "tractor-full-checkpoint");
let actions = 0;
while (!match.result) {
  if (actions >= 25_000) throw new Error("The match did not finish within 25,000 submitted actions.");
  const seat = match.active.actor;
  const move = chooseMatchAction(matchSeatView(match, seat));
  match = applyMatchAction(match, seat, move).match;
  actions++;
}
console.log(JSON.stringify({ ruleset: match.ruleset, seed: match.seed, actions, deals: match.deals, result: match.result }, null, 2));
