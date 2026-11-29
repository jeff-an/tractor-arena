import assert from "node:assert/strict";
import test from "node:test";
import { deal, houseMove, playCards, seatView } from "../src/game.js";
import { practiceBotMove } from "../src/practice-bot.js";

test("practice bots outperform the reference policy from both sides of matched decks", () => {
  const roundsPerSide = 32;
  let attackWins = 0;
  let defenseWins = 0;
  for (let index = 0; index < roundsPerSide; index++) {
    for (const botTeam of [0, 1]) {
      let game = deal("practice-bot:" + index);
      const attacking = game.dealer % 2 !== botTeam;
      while (game.phase !== "finished") {
        const reference = houseMove(game);
        const cards = game.actor % 2 === botTeam ? practiceBotMove(seatView(game, game.actor), reference) : reference;
        game = playCards(game, game.actor, cards).game;
      }
      if (attacking && game.result?.winner === "attackers") attackWins++;
      if (!attacking && game.result?.winner === "defenders") defenseWins++;
    }
  }
  assert.ok(attackWins >= 22, `Practice bots won only ${attackWins}/${roundsPerSide} attacking rounds`);
  assert.ok(defenseWins >= 22, `Practice bots won only ${defenseWins}/${roundsPerSide} defending rounds`);
});
