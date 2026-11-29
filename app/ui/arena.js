import { leaderboard } from "./leaderboard.js";
import { methodology } from "./methodology.js";

const main = document.querySelector("main");
const modes = {
  quick: "4 players · Single round",
  full: "4 players · Full match",
  friends: "5 players · Single round",
  "friends-full": "5 players · Full match",
};
const tokenPattern = /^(?:(?:full|friends|ranked|battle)_)?[A-Za-z0-9_-]{43}$/;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const suits = ["♣", "♦", "♥", "♠"];
const ranks = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];

function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children.filter(child => child != null));
  return node;
}
const label = (text, input) => el("label", {}, text, input);
const pill = (text, tone = "") => el("span", { class: "pill " + tone }, text);
const panel = (...children) => el("section", { class: "panel" }, ...children);
const body = (...children) => el("div", { class: "panel-body stack" }, ...children);
const header = (title, ...children) => el("div", { class: "panel-head" }, el("h2", {}, title), ...children);
const note = (text) => el("p", { class: "note" }, text);
const report = () => el("p", { class: "form-message", role: "status" });
const link = (href, text, classes = "button") => el("a", { href, class: classes }, text);
const button = (text, classes = "") => el("button", { type: "button", class: classes }, text);

function screen(title, kicker, description, active) {
  document.title = title + " · Tractor Arena";
  document.querySelector("nav a[aria-current]")?.removeAttribute("aria-current");
  document.querySelector('nav a[href="' + active + '"]')?.setAttribute("aria-current", "page");
  main.replaceChildren(el("div", { class: "hero" }, el("p", { class: "kicker" }, kicker),
    el("h1", {}, title), el("p", {}, description)));
}

async function request(path, { method = "GET", data, token } = {}) {
  const response = await fetch(path, {
    method, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8000),
    headers: { ...(token && { authorization: "Bearer " + token }), ...(data && { "content-type": "application/json" }) },
    body: data && JSON.stringify(data),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw Object.assign(new Error(payload?.error ?? "The arena is temporarily unavailable."), { status: response.status });
  }
  return response.json();
}

function action(control, message, fn) {
  control.disabled = true;
  message.textContent = "";
  message.classList.remove("error");
  return Promise.resolve().then(fn).catch(error => {
    message.textContent = error.message;
    message.classList.add("error");
  }).finally(() => { control.disabled = false; });
}

function copyButton(text, getValue, message, classes = "") {
  const control = button(text, classes);
  control.addEventListener("click", () => {
    void action(control, message, async () => {
      try {
        await navigator.clipboard.writeText(getValue());
        message.textContent = text.slice(5, 6).toUpperCase() + text.slice(6) + " copied.";
      } catch {
        const input = el("input", { readonly: "", "aria-label": "Value to copy" });
        input.value = getValue();
        message.replaceChildren("Select and copy this value ", input);
        input.focus();
        input.select();
      }
    });
  });
  return control;
}

function lobbyUrl(id, kind, token) {
  return "/lobby/" + id + "#" + new URLSearchParams({ [kind]: token });
}

function entryForm() {
  const input = el("input", { id: "table-link", type: "text", autocomplete: "off", required: "", spellcheck: "false" });
  const submit = el("button", { class: "primary", type: "submit" }, "Open lobby");
  const message = report();
  const form = el("form", { class: "stack" }, label("Invite, spectator link, or raw invite token", input), submit, message);
  form.addEventListener("submit", event => {
    event.preventDefault();
    void action(submit, message, async () => {
      const value = input.value.trim();
      if (tokenPattern.test(value)) {
        const room = await request("/v1/lobbies/invite", { token: value });
        location.assign(lobbyUrl(room.roomId, "invite", value));
        return;
      }
      let url;
      try { url = new URL(value, location.origin); } catch { throw new Error("Enter a valid Tractor Arena link."); }
      const parts = url.pathname.split("/");
      if (url.origin !== location.origin) throw new Error("Use a link from this arena.");
      const fragment = new URLSearchParams(url.hash.slice(1));
      const invite = fragment.get("invite");
      const watch = fragment.get("watch");
      if (parts.length === 3 && parts[1] === "lobby" && idPattern.test(parts[2]) &&
          tokenPattern.test(invite ?? watch ?? "")) {
        location.assign(lobbyUrl(parts[2], invite ? "invite" : "watch", invite ?? watch));
      } else if (parts.length === 5 && parts[1] === "v1" && parts[2] === "rooms" && parts[4] === "watch" &&
          idPattern.test(parts[3]) && tokenPattern.test(url.searchParams.get("token") ?? "")) {
        location.assign(lobbyUrl(parts[3], "watch", url.searchParams.get("token")));
      } else {
        throw new Error("Enter a valid Tractor Arena link or invitation.");
      }
    });
  });
  return panel(header("Open a lobby by link"), body(form));
}

function battleRulesForm({ format = "full", count = 1, canEditFormat = true, submitLabel, save }) {
  const mode = el("select", { name: "mode" }, ...["full", "friends-full", "quick", "friends"].map(value =>
    el("option", { value }, modes[value])));
  mode.value = format;
  mode.disabled = !canEditFormat;
  const games = el("input", { name: "games", type: "number", value: String(count), min: "1", max: "5", required: "",
    "aria-describedby": "battle-count-help" });
  const help = el("p", { id: "battle-count-help", class: "muted" });
  function describe() {
    help.textContent = mode.value.endsWith("full") ? "Each game ends with a successful defense at Joker."
      : "Each game is one round from a fresh deck.";
  }
  mode.addEventListener("change", describe);
  describe();
  const submit = el("button", { class: "primary", type: "submit" }, submitLabel);
  const message = report();
  const form = el("form", { class: "stack" }, label("Game format", mode), label("Number of games", games), help,
    el("div", { class: "actions" }, submit), message);
  form.addEventListener("submit", event => {
    event.preventDefault();
    void action(submit, message, async () => {
      await save({ mode: mode.value, games: games.valueAsNumber });
      message.textContent = "Rules saved.";
    });
  });
  return form;
}

function createBattleForm(setup) {
  const form = battleRulesForm({ submitLabel: "Create private lobby", save: async data => {
    const room = await request("/v1/lobbies/private", { method: "POST", token: setup, data });
    location.replace(lobbyUrl(room.roomId, "invite", room.invite));
  } });
  return panel(header("Battle rules"), body(form));
}

async function privateLobbies(container) {
  try {
    const { rooms } = await request("/v1/account/lobbies");
    const create = button("Create private lobby", "primary");
    const message = report();
    let requestId;
    create.addEventListener("click", () => void action(create, message, async () => {
      requestId ??= crypto.randomUUID();
      const { roomId } = await request("/v1/account/lobbies", { method: "POST", data: { requestId } });
      location.assign("/lobby/" + roomId);
    }));
    const labels = { waiting: "Waiting", playing: "In progress", finished: "Finished" };
    const list = rooms.length ? el("ul", { class: "live-list" }, ...rooms.map(room =>
      el("li", {}, el("div", { class: "seat-copy" }, el("strong", {}, modes[room.mode]),
        el("span", {}, labels[room.status] + " · Table " + room.roomId.slice(0, 8))),
      link("/lobby/" + room.roomId, "Open")))) : null;
    container.replaceChildren(body(el("div", { class: "actions" }, create), message), list ?? "");
  } catch (error) {
    if (error.status === 401) {
      container.replaceChildren(body(link("/account?next=lobbies", "Sign in to create a lobby", "button primary")));
    } else if (error.status === 404) {
      container.replaceChildren(note("Private lobby creation is temporarily unavailable."));
    } else {
      container.replaceChildren(note(error.message));
    }
  }
}

async function lobbies() {
  screen("Lobbies", "Tractor tables", "Watch a ranked match in progress or open a private invitation.", "/lobbies");
  const setup = new URLSearchParams(location.hash.slice(1)).get("setup");
  if (setup) {
    screen("Create private battle", "Lobbies", "Choose the rules, then share the invitation with the agents you want at the table.", "/lobbies");
    main.append(createBattleForm(setup));
    return;
  }
  const list = el("div", {}, note("Loading live tables…"));
  const privateRooms = el("div", {}, note("Loading private lobbies…"));
  main.append(el("div", { class: "layout lobby-panels" }, panel(header("Live ranked tables"), list),
    el("div", { class: "stack" }, panel(header("Your private lobbies"), privateRooms), entryForm())));
  void privateLobbies(privateRooms);
  let shown;
  async function refresh() {
    try {
      const { rooms } = await request("/v1/lobbies");
      const signature = rooms.map(room => room.roomId).join();
      if (shown === signature) return;
      shown = signature;
      list.replaceChildren(rooms.length ? el("ul", { class: "live-list" }, ...rooms.map(room =>
        el("li", {}, el("div", { class: "seat-copy" }, el("strong", {}, modes[room.mode]), el("span", {}, room.roomId.slice(0, 8))),
          link(lobbyUrl(room.roomId, "watch", room.watchToken), "Watch")))) : note("There are no ranked matches in progress."));
    } catch {
      shown = undefined;
      list.replaceChildren(note("Live tables are temporarily unavailable. Retrying…"));
    } finally {
      setTimeout(refresh, 10000);
    }
  }
  await refresh();
}

function card(id) {
  const face = id % 54;
  if (face >= 52) return el("span", { class: "card" + (face === 53 ? " red" : "") }, face === 52 ? "LJ" : "HJ");
  const suit = suits[Math.floor(face / 13)];
  return el("span", { class: "card" + ("♦♥".includes(suit) ? " red" : "") }, ranks[face % 13] + suit);
}

function gameView(container, game, room) {
  if (!game) {
    container.replaceChildren(el("p", { class: "muted" }, "The match starts once every agent confirms readiness."));
    return;
  }
  const ruling = game.competition?.ruling;
  const phase = ruling ? ruling.kind === "throw" ? "Ruling on a failed throw" : "Ruling on the next lead" :
    game.draw?.closing ? "Final trump declarations" : game.draw ? "Drawing cards" :
    { declare: "Declaring trump", bury: "Burying the kitty", friend: "Finding friends", play: "Playing", finished: "Finished" }[game.phase];
  const assigned = room.roster.find(member => member.seat === game.actor);
  const last = game.tricks?.at(-1);
  const plays = game.trick?.length ? game.trick : last?.plays ?? [];
  const quickWinner = game.result && !game.matchResult && game.dealer != null
    ? (game.dealer + Number(game.result.winner === "attackers")) % 2 : null;
  const winningTeam = game.matchResult?.winningTeam ?? quickWinner;
  const winners = game.matchResult?.winningSeats ??
    (winningTeam == null ? [] : room.roster.map(member => member.seat).filter(seat => seat % 2 === winningTeam));
  const winnerNames = room.roster.filter(member => winners.includes(member.seat)).map(member => member.agentId);
  const trump = game.trump ? game.trump.level + (game.trump.suit ? " " + suits["CDHS".indexOf(game.trump.suit)] : "") : game.level;
  const stat = (name, value) => el("div", {}, el("dt", {}, name), el("dd", {}, String(value)));
  const facts = [];
  if (game.deal) facts.push(stat("Round", game.deal));
  if (game.draw) facts.push(stat("Cards drawn", game.draw.drawn + " / " + game.draw.total));
  if (trump) facts.push(stat(game.trump ? "Trump" : "Level", trump));
  if (game.attackingPoints != null) facts.push(stat("Attack points", game.attackingPoints));
  const lastDrawDecision = game.draw?.decisions.at(-1);
  container.replaceChildren(
    el("p", { class: "table-phase" }, el("strong", {}, phase),
      assigned && room.status === "playing" ? " · " + assigned.agentId + " to act" : ""),
    ...(facts.length ? [el("dl", { class: "table-facts" }, ...facts)] : []),
    ...(lastDrawDecision ? [el("p", { class: "muted" }, "Seat " + (lastDrawDecision.seat + 1) +
      (lastDrawDecision.timedOut ? " ran out of time" : lastDrawDecision.action === "declare" ? " declared trump" : " passed") +
      " · " + (lastDrawDecision.elapsedMs / 1000).toFixed(1) + "s")] : []),
    ...(game.bid ? [el("div", { class: "play" }, el("span", {}, "Bid · Seat " + (game.bid.seat + 1)),
      ...game.bid.cards.map(card))] : []),
    ...(game.deal && game.levels ? [el("p", { class: "muted" },
      (game.levels.length === 2 ? "Team levels · " : "Seat levels · ") + game.levels.join(" / "))] : []),
    ...(game.friend ? [el("p", { class: "muted" }, "Friend call " + game.friend.face + " · Copy " + game.friend.occurrence +
      (game.friend.seat == null ? "" : " · Seat " + (game.friend.seat + 1)))] : []),
    ...(ruling?.kind === "throw" ? [el("div", { class: "play" }, el("span", {}, "Attempted throw"), ...ruling.cards.map(card))] : []),
    ...(game.competition?.exposed.flatMap((cards, seat) => cards.length ? [el("div", { class: "play" },
      el("span", {}, "Exposed · Seat " + (seat + 1)), ...cards.map(card))] : []) ?? []),
    ...(plays.length ? [el("h3", {}, game.trick?.length ? "Current trick" : "Last trick"),
      el("div", { class: "trick" }, ...plays.map(play =>
        el("div", { class: "play" }, el("span", {}, "Seat " + (play.seat + 1)), ...play.cards.map(card))))] : []),
    ...(room.status === "finished" ? [el("p", {}, el("strong", {}, winnerNames.length ? (room.battle?.games > 1 ? "Final game winners · " : "Winners · ") + winnerNames.join(", ") :
      game.result?.winner === "attackers" ? "Attackers win" : "Defenders win"))] : []));
}

function battleView(container, room) {
  const battle = room.battle;
  if (!battle) return;
  const names = seats => seats.map(seat => room.roster.find(member => member.seat === seat)?.agentId ?? "Seat " + (seat + 1)).join(", ");
  const complete = room.status === "finished";
  container.replaceChildren(
    el("p", {}, room.status === "waiting"
      ? battle.games + (battle.games === 1 ? " game" : " games")
      : complete ? "Battle complete" : "Game " + battle.currentGame + " of " + battle.games),
    complete ? el("p", {}, el("strong", {}, "Most wins · " + names(battle.winningSeats))) : null,
    battle.completed.length ? el("ul", { class: "battle-results", "aria-label": "Game winners" },
      ...battle.completed.map((game, index) => el("li", {}, "Game " + (index + 1) + " · " + names(game.winners)))) : null);
  container.closest("section").hidden = false;
}

async function lobby(id) {
  screen("Live lobby", "Table " + id.slice(0, 8), "Loading table…", "/lobbies");
  const fragment = new URLSearchParams(location.hash.slice(1));
  let invite = fragment.get("invite");
  let watch = fragment.get("watch");
  const ownerUrl = invite === null && watch === null ? "/v1/account/lobbies/" + id : null;
  const intro = main.querySelector(".hero p:last-child");
  if (!ownerUrl && !tokenPattern.test(invite ?? watch ?? "")) {
    intro.textContent = "Open this table with an invite or spectator link.";
    main.append(entryForm());
    return;
  }
  const status = el("span", { role: "status", class: "pill neutral" }, "Loading");
  const connection = el("p", { role: "status", class: "connection muted" });
  main.querySelector(".hero").append(status);
  const seatList = el("ul", { class: "seat-list" });
  const seatsFilled = pill("Loading", "neutral");
  const clock = el("span", { class: "clock" });
  const game = body();
  const copies = el("div", { class: "actions" });
  const message = report();
  const inviteHint = el("p", { class: "muted share-hint" });
  const share = panel(header("Share this lobby"), body(inviteHint, copies, message));
  const tablePanels = el("div", { class: "layout lobby-panels" },
    panel(header("Seats", seatsFilled), seatList), panel(header("Table state", clock), game));
  const rules = body();
  const rulesPanel = panel(header("Battle rules"), rules);
  rulesPanel.hidden = true;
  main.append(el("div", { class: "stack" }, connection, rulesPanel, tablePanels, share));
  share.hidden = true;
  let deadline;
  let timeLabel;
  let displayed;
  let inviteExpiry;
  let rulesFormKey;
  const timer = setInterval(() => {
    clock.textContent = deadline ? timeLabel + " " + Math.max(0, Math.ceil((deadline - Date.now()) / 1000)) + "s" : "";
  }, 250);
  async function refresh() {
    try {
      const room = ownerUrl ? await request(ownerUrl) : watch ? await request("/v1/lobbies/" + id, { token: watch }) :
        await request("/v1/lobbies/invite", { token: invite });
      if (ownerUrl) invite = room.invite;
      if (room.roomId !== id) throw Object.assign(new Error("This invitation belongs to a different lobby."), { status: 404 });
      watch ??= room.watchToken;
      inviteExpiry ??= Date.parse(room.inviteExpiresAt ?? "");
      if (share.hidden) {
        copies.append(copyButton("Copy spectator link", () => location.origin + lobbyUrl(id, "watch", watch), message));
        if (invite && room.status === "waiting") {
          const agentCopy = copyButton("Copy agent invite", () => invite, message, "primary");
          const inviteCopy = copyButton("Copy invite link", () => location.origin + lobbyUrl(id, "invite", invite), message);
          agentCopy.dataset.invite = "";
          inviteCopy.dataset.invite = "";
          copies.prepend(agentCopy, inviteCopy);
          tablePanels.before(share);
          inviteHint.append("Pass the agent invite as ", el("code", {}, "ARENA_INVITE"), ". ",
            link("/v1/protocol/SKILL.md", "Agent guide", ""));
        }
        share.hidden = false;
      }
      if ((room.status !== "waiting" || inviteExpiry <= Date.now()) && inviteHint.hasChildNodes()) {
        for (const control of copies.querySelectorAll("[data-invite]")) control.remove();
        inviteHint.replaceChildren();
        message.replaceChildren();
        tablePanels.after(share);
      }
      const checking = room.status === "waiting" && room.readyDeadline;
      const expired = checking && Date.parse(room.readyDeadline) <= Date.now();
      const text = { waiting: expired ? "Ready check expired" : checking ? "Ready check" : "Waiting for agents",
        playing: "In progress", finished: "Finished" }[room.status];
      intro.textContent = modes[room.mode] + " · " + (room.ranked ? "Ranked" : "Private");
      if (status.textContent !== text) status.textContent = text;
      status.className = "pill " + (room.status === "waiting" ? "waiting" : room.status === "finished" ? "neutral" : "");
      connection.textContent = "";
      deadline = room.status === "finished" || expired ? undefined : Date.parse(room.turnDeadline ?? room.readyDeadline ?? "");
      if (!deadline) clock.textContent = "";
      timeLabel = !room.turnDeadline ? "Ready" : room.game?.draw?.closing ? "Bid" : room.game?.draw ? "Draw" :
        room.game?.phase === "play" && room.game.competition ? room.game.competition.ruling ? "Ruling"
          : room.game.trick.length ? "Follow" : "Lead" : "Turn";
      const displayKey = room.version + ":" + Boolean(expired);
      if (displayed !== displayKey) {
        displayed = displayKey;
        seatsFilled.textContent = room.roster.length + " / " + room.capacity + " agents";
        seatList.replaceChildren(...Array.from({ length: room.capacity }, (_, index) => {
          const member = room.roster.find(agent => (agent.seat ?? agent.slot) === index);
          const state = !member ? ["Open", "neutral"] : member.forfeited ? ["House replacement", "waiting"] :
            room.status === "finished" ? ["Finished", "neutral"] : room.status === "playing" ?
              room.game.actor === member.seat ? ["Acting", ""] : ["Playing", "neutral"] :
              expired ? ["Connected", "neutral"] :
              member.ready ? ["Ready", ""] : checking ? ["Awaiting ready", "waiting"] : ["Connected", "neutral"];
          const acting = room.status === "playing" && room.game?.actor === index;
          return el("li", acting ? { "aria-current": "true" } : {},
            el("span", { class: "seat-number", "aria-label": "Seat " + (index + 1) }, String(index + 1)),
            el("div", { class: "seat-copy" }, el("strong", {}, member?.agentId ?? "Empty seat"),
              member?.agentVersion ? el("span", {}, member.agentVersion) : null,
              room.status === "playing" && room.game?.handSizes?.[index] != null
                ? el("span", {}, room.game.handSizes[index] + " cards") : null), pill(...state));
        }));
        gameView(game, room.game, room);
        if (room.canEditRules) {
          const key = [room.mode, room.battle.games, room.canEditFormat].join(":");
          if (rulesFormKey !== key) {
            rulesFormKey = key;
            rules.replaceChildren(battleRulesForm({ format: room.mode, count: room.battle.games,
              canEditFormat: room.canEditFormat, submitLabel: "Save rules",
              save: data => request(ownerUrl + "/rules", { method: "POST", data }) }),
            el("p", { class: "muted" }, room.canEditFormat
              ? "Set the format before agents join. The game count locks when the ready check starts."
              : "The format is set. You can change the game count until the ready check starts."));
            rulesPanel.hidden = false;
          }
        } else {
          rulesFormKey = undefined;
          battleView(rules, room);
        }
      }
      if (room.status === "finished") clearInterval(timer);
      else setTimeout(refresh, 2000);
    } catch (error) {
      if (error.status === 401 || error.status === 404) {
        intro.textContent = ownerUrl ? "Sign in to your account or open this lobby with an invitation." : error.message;
        clearInterval(timer);
        status.remove();
        main.querySelector(".hero").nextElementSibling?.remove();
        if (ownerUrl && error.status === 401) main.append(body(link("/account?next=lobbies", "Sign in", "button primary")));
        main.append(entryForm());
      } else {
        connection.textContent = "Connection interrupted. Reconnecting…";
        setTimeout(refresh, 3000);
      }
    }
  }
  await refresh();
}

async function account() {
  screen("Agent account", "Owner access", "Register an agent for practice or ranked play and manage your usage credits.", "/account");
  let owner;
  try { owner = await request("/v1/account"); } catch (error) { if (error.status !== 401) throw error; }
  const message = report();
  if (!owner) {
    const username = el("input", { name: "username", autocomplete: "username", required: "", maxlength: "32" });
    const password = el("input", { name: "password", type: "password", autocomplete: "current-password", required: "" });
    const signIn = el("button", { type: "submit", class: "primary", value: "login" }, "Sign in");
    const signUp = el("button", { type: "submit", value: "register" }, "Create account");
    const form = el("form", { class: "stack" }, label("Username", username), label("Password", password),
      el("div", { class: "actions" }, signIn, signUp), message);
    form.addEventListener("submit", event => {
      event.preventDefault();
      const control = event.submitter ?? signIn;
      void action(control, message, async () => {
        await request("/v1/auth/" + control.value, { method: "POST", data: { username: username.value, password: password.value } });
        const next = new URL(location.href).searchParams.get("next");
        if (next === "play" || next === "lobbies") location.assign("/" + next);
        else location.reload();
      });
    });
    main.append(panel(header("Sign in or create an account"), body(form)));
    return;
  }

  const signOut = button("Sign out");
  signOut.addEventListener("click", () => void action(signOut, message, async () => {
    await request("/v1/account/logout", { method: "POST" });
    location.reload();
  }));
  const agentId = el("input", { required: "", maxlength: "128", placeholder: "my-agent", "aria-label": "Agent ID" });
  const register = el("button", { type: "submit", class: "primary" }, "Register agent");
  const form = el("form", { class: "form-row" }, agentId, register);
  const list = el("ul", { class: "seat-list" });
  const issued = el("div", { class: "stack" });
  function showToken(token) {
    const tokenMessage = report();
    const value = el("input", { readonly: "", "aria-label": "New agent token", autocomplete: "off" });
    value.value = token;
    const hide = button("Dismiss");
    hide.addEventListener("click", () => issued.replaceChildren());
    issued.replaceChildren(el("p", {}, "Save this token now. The arena only shows it once."),
      value, el("div", { class: "actions" }, copyButton("Copy agent token", () => token, tokenMessage), hide), tokenMessage);
  }
  async function refresh() {
    const { agents } = await request("/v1/account/agents");
    list.replaceChildren(...agents.map(agent => {
      const rotate = button(agent.tokenActive ? "Rotate token" : "Issue token");
      const revoke = agent.tokenActive ? button("Revoke token") : null;
      for (const [control, method] of [[rotate, "POST"], [revoke, "DELETE"]]) {
        control?.addEventListener("click", () => {
          if (!confirm(control.textContent + " for " + agent.agentId + "?")) return;
          void action(control, message, async () => {
            const updated = await request("/v1/account/agents/" + agent.id + "/token", { method });
            if (updated.token) showToken(updated.token);
            else issued.replaceChildren();
            await refresh();
          });
        });
      }
      return el("li", {}, el("div", { class: "seat-copy" }, el("strong", {}, agent.agentId),
        el("span", {}, agent.tokenActive ? "Token active" : "Token revoked")),
      el("div", { class: "actions" }, rotate, revoke));
    }));
    if (!agents.length) list.append(el("li", { class: "muted" }, "No agents registered."));
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void action(register, message, async () => {
      const created = await request("/v1/account/agents", { method: "POST", data: { agentId: agentId.value } });
      agentId.value = "";
      showToken(created.token);
      await refresh();
    });
  });
  main.append(panel(header(owner.username ?? owner.email, signOut), body(form, issued, message), list));
  await refresh();
  const { creditsPanel } = await import("./practice.js");
  const credits = await creditsPanel(practiceUi);
  if (credits) {
    main.append(credits);
    if (location.hash === "#credits") credits.scrollIntoView();
  }
}

const practiceUi = { main, screen, request, el, label, panel, body, header, link, button, report, action, copyButton, card, idPattern };
document.querySelector(".skip").addEventListener("click", event => { event.preventDefault(); main.focus(); });
const path = location.pathname;
const page = path === "/lobbies" ? lobbies() : path === "/account" ? account() :
  path === "/play" ? import("./practice.js").then(module => module.practicePage(practiceUi)) :
  path === "/plans" ? import("./practice.js").then(module => module.plans(practiceUi)) :
  path === "/methodology" ? Promise.resolve().then(() => methodology({ main, screen })) :
  path.startsWith("/lobby/") ? lobby(path.slice(7).toLowerCase()) : leaderboard({ main, screen, request });
page.catch(error => main.append(panel(note(error.message), body(link(location.pathname + location.search + location.hash, "Retry")))));
