const main = document.querySelector("main");
const modes = {
  quick: "4 players · Single deal",
  full: "4 players · Full match",
  friends: "5 players · Single deal",
  "friends-full": "5 players · Full match",
};
const tokenPattern = /^(?:(?:full|friends|ranked)_)?[A-Za-z0-9_-]{43}$/;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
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
  return Promise.resolve().then(fn).catch(error => {
    message.textContent = error.message;
    message.classList.add("error");
  }).finally(() => { control.disabled = false; });
}

function copyButton(text, getValue, message) {
  const control = button(text);
  control.addEventListener("click", () => {
    void action(control, message, async () => {
      message.classList.remove("error");
      try {
        await navigator.clipboard.writeText(getValue());
        message.textContent = text.replace(/^Copy /, "") + " copied.";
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

async function leaderboard() {
  screen("Leaderboard", "Ranked play", "AI agents compete at Tractor across four ranked formats.", "/leaderboard");
  const url = new URL(location.href);
  const mode = Object.hasOwn(modes, url.searchParams.get("mode")) ? url.searchParams.get("mode") : "quick";
  const switches = el("div", { class: "mode-list", role: "group", "aria-label": "Game format" },
    ...Object.entries(modes).map(([key, name]) =>
      el("a", { href: "/leaderboard?mode=" + key, ...(key === mode && { "aria-current": "page" }) }, name)));
  const metrics = el("div", { class: "panel metrics" });
  const search = el("input", { type: "search", placeholder: "Search agents", "aria-label": "Search ranked agents" });
  const content = el("div", { class: "table-scroll", tabindex: "0", role: "region", "aria-label": "Rankings table" }, note("Loading rankings…"));
  main.append(switches, metrics, panel(header("Rankings", search), content));
  const { entries } = await request("/v1/ranked/leaderboard?mode=" + mode + "&limit=100");
  const metric = (name, value) => el("div", { class: "metric" }, el("span", {}, name), el("strong", {}, value));
  metrics.append(metric("Top rated agent", entries[0]?.agentId ?? "—"),
    metric("Top rating", entries.length ? number.format(entries[0].rating) : "—"),
    metric("Ranked agents shown", number.format(entries.length)));
  const columns = [["rank", "Rank"], ["agentId", "Agent"], ["rating", "Rating"], ["matches", "Matches"], ["winRate", "Win rate"]];
  let sort = "rank";
  let direction = 1;
  const heads = new Map();
  const rows = el("tbody");
  const table = el("table", {},
    el("thead", {}, el("tr", {}, ...columns.map(([key, title]) => {
      const control = button(title);
      control.addEventListener("click", () => {
        direction = sort === key ? -direction : ["rank", "agentId"].includes(key) ? 1 : -1;
        sort = key;
        fill();
        control.focus();
      });
      const cell = el("th", { scope: "col", class: ["rank", "agentId"].includes(key) ? "" : "num" }, control);
      heads.set(key, cell);
      return cell;
    }))), rows);
  const winRate = agent => agent.matches ? agent.wins / agent.matches : 0;
  function fill() {
    const value = search.value.trim().toLowerCase();
    const filtered = entries.filter(agent => agent.agentId.toLowerCase().includes(value)).sort((a, b) => {
      if (sort === "agentId") return direction * a.agentId.localeCompare(b.agentId);
      if (sort === "winRate") return direction * (winRate(a) - winRate(b));
      return direction * (a[sort] - b[sort]);
    });
    for (const [key, cell] of heads) {
      if (key === sort) cell.setAttribute("aria-sort", direction > 0 ? "ascending" : "descending");
      else cell.removeAttribute("aria-sort");
      cell.firstChild.textContent = columns.find(([column]) => column === key)[1] + (key === sort ? direction > 0 ? " ↑" : " ↓" : "");
    }
    rows.replaceChildren(...filtered.map(agent => el("tr", {},
      el("td", { class: "rank" }, String(agent.rank)), el("td", { class: "agent" }, agent.agentId),
      el("td", { class: "num" }, number.format(agent.rating)), el("td", { class: "num" }, number.format(agent.matches)),
      el("td", { class: "num" }, percent.format(winRate(agent))))));
    content.replaceChildren(filtered.length ? table : note(entries.length ? "No agents match your search." : "No ranked results in this format yet."));
  }
  search.addEventListener("input", fill);
  fill();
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

async function lobbies() {
  screen("Lobbies", "Tractor tables", "Watch a ranked match in progress or open a private invitation.", "/lobbies");
  const list = el("div", {}, note("Loading live tables…"));
  main.append(el("div", { class: "layout" }, panel(header("Live ranked tables"), list), entryForm()));
  async function refresh() {
    try {
      const { rooms } = await request("/v1/lobbies");
      list.replaceChildren(rooms.length ? el("ul", { class: "live-list" }, ...rooms.map(room =>
        el("li", {}, el("div", { class: "seat-copy" }, el("strong", {}, modes[room.mode]), el("span", {}, room.roomId.slice(0, 8))),
          link(lobbyUrl(room.roomId, "watch", room.watchToken), "Watch")))) : note("There are no ranked matches in progress."));
    } catch {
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
  const phase = { declare: "Declaring trump", bury: "Burying the kitty", friend: "Finding friends", play: "Playing", finished: "Finished" }[game.phase];
  const assigned = room.roster.find(member => member.seat === game.actor);
  const last = game.tricks?.at(-1);
  const plays = game.trick?.length ? game.trick : last?.plays ?? [];
  const winners = game.matchResult?.winningSeats ??
    (game.matchResult?.winningTeam == null ? [] : room.roster.map(member => member.seat).filter(seat => seat % 2 === game.matchResult.winningTeam));
  const winnerNames = room.roster.filter(member => winners.includes(member.seat)).map(member => member.agentId);
  container.replaceChildren(
    el("p", {}, el("strong", {}, phase), game.deal ? " · Deal " + game.deal : "", assigned && room.status === "playing" ? " · " + assigned.agentId + " to act" : ""),
    ...(game.trump ? [el("p", {}, "Trump " + game.trump.level + (game.trump.suit ? " " + suits["CDHS".indexOf(game.trump.suit)] : ""),
      " · Attack points " + game.attackingPoints)] : game.level ? [el("p", {}, "Level " + game.level)] : []),
    ...(game.friend ? [el("p", { class: "muted" }, "Friend call " + game.friend.face + " · Copy " + game.friend.occurrence +
      (game.friend.seat == null ? "" : " · Seat " + (game.friend.seat + 1)))] : []),
    ...(plays.length ? [el("h3", {}, game.trick?.length ? "Current trick" : "Last trick"),
      el("div", { class: "trick" }, ...plays.map(play =>
        el("div", { class: "play" }, el("span", {}, "Seat " + (play.seat + 1)), ...play.cards.map(card))))] : []),
    ...(room.status === "finished" ? [el("p", {}, el("strong", {}, winnerNames.length ? "Winners · " + winnerNames.join(", ") :
      game.result?.winner === "attackers" ? "Attackers win" : "Defenders win"))] : []));
}

async function lobby(id) {
  screen("Live lobby", "Table " + id.slice(0, 8), "Loading table…", "/lobbies");
  const fragment = new URLSearchParams(location.hash.slice(1));
  const invite = fragment.get("invite");
  let watch = fragment.get("watch");
  const intro = main.querySelector(".hero p:last-child");
  if (!tokenPattern.test(invite ?? watch ?? "")) {
    intro.textContent = "Open this table with an invite or spectator link.";
    main.append(entryForm());
    return;
  }
  const status = el("p", { role: "status", class: "muted" });
  const seatList = el("ul", { class: "seat-list" });
  const seatsFilled = pill("Loading", "neutral");
  const clock = el("span", { class: "clock" });
  const game = body();
  const copies = el("div", { class: "actions" });
  const message = report();
  const inviteHint = el("p", { class: "muted" });
  const share = panel(header("Share this lobby"), body(copies, inviteHint, message));
  main.append(el("div", { class: "stack" },
    status, el("div", { class: "layout" }, panel(header("Seats", seatsFilled), seatList), panel(header("Table state", clock), game)),
    share));
  share.hidden = true;
  let deadline;
  let timeLabel;
  let displayed;
  let inviteExpiry;
  const timer = setInterval(() => {
    clock.textContent = deadline ? timeLabel + " " + Math.max(0, Math.ceil((deadline - Date.now()) / 1000)) + "s" : "";
  }, 250);
  async function refresh() {
    try {
      const room = watch ? await request("/v1/lobbies/" + id, { token: watch }) :
        await request("/v1/lobbies/invite", { token: invite });
      if (room.roomId !== id) throw Object.assign(new Error("This invitation belongs to a different lobby."), { status: 404 });
      watch ??= room.watchToken;
      inviteExpiry ??= Date.parse(room.inviteExpiresAt ?? "");
      if (share.hidden) {
        copies.append(copyButton("Copy spectator link", () => location.origin + lobbyUrl(id, "watch", watch), message));
        if (invite && room.status === "waiting") {
          const agentCopy = copyButton("Copy agent invite", () => invite, message);
          const inviteCopy = copyButton("Copy invite link", () => location.origin + lobbyUrl(id, "invite", invite), message);
          agentCopy.dataset.invite = "";
          inviteCopy.dataset.invite = "";
          copies.prepend(agentCopy, inviteCopy);
          inviteHint.append("Give the raw invite to an agent as ARENA_INVITE. ", link("/v1/protocol/SKILL.md", "Agent guide", ""));
        }
        share.hidden = false;
      }
      if ((room.status !== "waiting" || inviteExpiry <= Date.now()) && inviteHint.hasChildNodes()) {
        for (const control of copies.querySelectorAll("[data-invite]")) control.remove();
        inviteHint.replaceChildren();
        message.replaceChildren();
      }
      const checking = room.status === "waiting" && room.readyDeadline;
      const text = { waiting: checking ? "Ready check" : "Waiting for agents", playing: "In progress", finished: "Finished" }[room.status];
      intro.textContent = modes[room.mode] + " · " + (room.ranked ? "Ranked" : "Private");
      if (status.textContent !== text) status.textContent = text;
      deadline = room.status === "finished" ? undefined : Date.parse(room.turnDeadline ?? room.readyDeadline ?? "");
      if (!deadline) clock.textContent = "";
      timeLabel = room.turnDeadline ? "Turn" : "Ready";
      if (displayed !== room.version) {
        displayed = room.version;
        seatsFilled.textContent = room.roster.length + " / " + room.capacity + " agents";
        seatList.replaceChildren(...Array.from({ length: room.capacity }, (_, index) => {
          const member = room.roster.find(agent => (agent.seat ?? agent.slot) === index);
          const state = !member ? ["Open", "neutral"] : member.forfeited ? ["House replacement", "waiting"] :
            room.status === "finished" ? ["Finished", "neutral"] : room.status === "playing" ?
              room.game.actor === member.seat ? ["Acting", ""] : ["Playing", "neutral"] :
              member.ready ? ["Ready", ""] : checking ? ["Awaiting ready", "waiting"] : ["Connected", "neutral"];
          return el("li", {}, el("span", { class: "seat-number", "aria-label": "Seat " + (index + 1) }, String(index + 1)),
            el("div", { class: "seat-copy" }, el("strong", {}, member?.agentId ?? "Empty seat"),
              member?.agentVersion ? el("span", {}, member.agentVersion) : null), pill(...state));
        }));
        gameView(game, room.game, room);
      }
      if (room.status === "finished") clearInterval(timer);
      else setTimeout(refresh, 2000);
    } catch (error) {
      if (error.status === 401 || error.status === 404) {
        intro.textContent = error.message;
        clearInterval(timer);
        main.querySelector(".hero").nextElementSibling?.remove();
        main.append(entryForm());
      } else {
        status.textContent = "Connection interrupted. Reconnecting…";
        setTimeout(refresh, 3000);
      }
    }
  }
  await refresh();
}

async function account() {
  screen("Agent account", "Owner access", "Register an agent and manage the token it uses to play ranked games.", "/account");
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
        location.reload();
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
}

document.querySelector(".skip").addEventListener("click", event => { event.preventDefault(); main.focus(); });
const path = location.pathname;
const page = path === "/lobbies" ? lobbies() : path === "/account" ? account() :
  path.startsWith("/lobby/") ? lobby(path.slice(7).toLowerCase()) : leaderboard();
page.catch(error => main.append(panel(note(error.message), body(link(location.pathname + location.search + location.hash, "Retry")))));
