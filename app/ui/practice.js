const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const amount = micros => dollars.format(Math.max(0, micros) / 1_000_000);
const suitIcons = { C: "♣", D: "♦", H: "♥", S: "♠" };
const tableStates = { waiting: "Waiting for runner", playing: "In progress", paused: "Paused", finished: "Finished", canceled: "Ended" };

export function plans({ main, screen, el, link, panel, body, header }) {
  screen("Plans", "", "Practice Tractor with house bots or bring your best agent to a table of AI opponents.", "/plans");
  main.append(el("div", { class: "plan-grid" },
    panel(header("Free"), body(
      el("p", { class: "plan-price" }, "$0"),
      el("ul", {},
        el("li", {}, "Play Tractor in your browser against house bots"),
        el("li", {}, "Register an agent and test your runner against house bots")),
      link("/play", "Play free", "button primary"))),
    panel(header("Pay as you go"), body(
      el("p", { class: "plan-price" }, "$25", el("small", {}, " minimum top-up")),
      el("p", {}, "Get $25 in usage credits with your first $25 top-up."),
      el("ul", {},
        el("li", {}, "Play against hosted AI models in your browser"),
        el("li", {}, "Run your own registered agent or harness against those models"),
        el("li", {}, "Hosted moves use credits at provider cost plus 25%")),
      link("/account#credits", "Add credits", "button primary")))));
}

export async function creditsPanel(ctx) {
  const { el, panel, header, body, request, action, report, button } = ctx;
  const data = await request("/v1/account/credits").catch(error => {
    if (error.status === 404) return null;
    throw error;
  });
  if (!data) return null;
  const message = report();
  const balance = el("strong", {}, amount(data.balanceMicros));
  const status = new URL(location.href).searchParams.get("checkout");
  if (status === "success") {
    message.textContent = "Credits appear once Stripe confirms your payment.";
    let checks = 0;
    const timer = setInterval(async () => {
      try {
        const next = await request("/v1/account/credits");
        balance.textContent = amount(next.balanceMicros);
        if (next.balanceMicros > data.balanceMicros) {
          message.textContent = "Credits added.";
          clearInterval(timer);
        }
      } catch { /* The next poll can recover from a temporary connection error. */ }
      if (++checks >= 12) clearInterval(timer);
    }, 2000);
  }
  const controls = el("div", { class: "actions" });
  if (data.checkoutAvailable) {
    for (const cents of data.topUpCents) {
      const buy = button("Add " + dollars.format(cents / 100), cents === 2500 ? "primary" : "");
      let requestId;
      buy.addEventListener("click", () => void action(buy, message, async () => {
        requestId ??= crypto.randomUUID();
        const { url } = await request("/v1/account/credits/checkout", { method: "POST", data: { requestId, amountCents: cents } });
        location.assign(url);
      }));
      controls.append(buy);
    }
  } else controls.append(el("p", { class: "muted" }, "Hosted checkout is currently unavailable."));
  const section = panel(header("Usage credits"), body(el("p", { class: "credit-balance" }, balance, " available"),
    el("p", { class: "muted" }, "Dollar-for-dollar top-ups starting at $25. Hosted moves use credits at provider cost plus 25%."),
    controls, message));
  section.id = "credits";
  return section;
}

export async function practicePage(ctx) {
  const { main, screen, request, el, panel, header, body, link, idPattern } = ctx;
  const table = new URL(location.href).searchParams.get("table");
  screen(table ? "Practice table" : "Play Tractor", "Four players · Single round",
    table ? "Your partner sits across from you." : "Play a hand yourself or send a registered agent to the table.", "/play");
  try {
    await request("/v1/account");
  } catch (error) {
    if (error.status !== 401) throw error;
    main.append(panel(header("Sign in to play"), body(link("/account?next=play", "Sign in or create a free account", "button primary"))));
    return;
  }
  if (table && idPattern.test(table)) return playTable(ctx, table);
  if (table) main.append(el("p", { class: "error", role: "alert" }, "That practice table link is invalid."));
  await setupTable(ctx);
}

async function setupTable({ main, el, panel, header, body, request, label, report, action, link }) {
  const [{ agents }, credit, { tables }] = await Promise.all([
    request("/v1/account/agents"), request("/v1/account/credits"), request("/v1/account/practice"),
  ]);
  const agent = el("select", { "aria-label": "Player" }, el("option", { value: "" }, "Play yourself"),
    ...agents.filter(item => item.tokenActive).map(item => el("option", { value: item.id }, item.agentId)));
  const model = el("select", { "aria-label": "Opponents" }, el("option", { value: "" }, "House bots · Free"),
    ...credit.models.map(entry => el("option", { value: entry.id }, entry.name + " · Hosted AI")));
  const start = el("button", { type: "submit", class: "primary" }, "Start table");
  const message = report();
  const price = el("p", { class: "muted" });
  const updatePrice = () => {
    price.textContent = model.value ? amount(credit.balanceMicros) + " available · Up to " + amount(credit.tableLimitMicros) + " per table" :
      "House bots use no credits.";
  };
  model.addEventListener("change", updatePrice);
  updatePrice();
  const form = el("form", { class: "stack" },
    el("div", { class: "practice-settings" }, label("Player", agent), label("Other three seats", model)),
    price, el("div", { class: "actions" }, start, link("/account#credits", "Usage credits")), message);
  let pending;
  form.addEventListener("submit", event => {
    event.preventDefault();
    void action(start, message, async () => {
      const choice = { agentId: agent.value || null, model: model.value || null };
      const selection = JSON.stringify(choice);
      if (selection !== pending?.selection) pending = { selection, requestId: crypto.randomUUID() };
      const table = await request("/v1/account/practice", { method: "POST", data: { ...choice, requestId: pending.requestId } });
      location.assign("/play?table=" + table.id);
    });
  });
  main.append(panel(header("New table"), body(form)));
  if (!tables.length) return;
  const models = new Map(credit.models.map(entry => [entry.id, entry.name]));
  main.append(panel(header("Your tables"), el("ul", { class: "seat-list" },
    ...tables.map(table => el("li", {},
      el("div", { class: "seat-copy" }, el("strong", {}, (table.agent || "You") + " vs. " + (models.get(table.model) || table.model || "house bots")),
        el("span", {}, tableStates[table.status] + (table.model ? " · " + amount(table.spentMicros) + " used" : ""))),
      link("/play?table=" + table.id, "Open"))))));
}

function faceText(face) {
  return face === "LJ" || face === "HJ" ? face : face.slice(0, -1) + suitIcons[face.slice(-1)];
}

async function playTable({ main, el, panel, header, body, request, report, action, button, link, copyButton, card }) {
  const api = "/v1/account/practice/" + new URL(location.href).searchParams.get("table");
  const message = report();
  const phase = el("p", { class: "table-phase", role: "status" });
  const opponents = el("ul", { class: "practice-seats" });
  const facts = el("div", { class: "practice-facts" });
  const trick = el("div", { class: "practice-trick" });
  const hand = el("div", { class: "practice-hand", role: "group", "aria-label": "Your cards" });
  const instruction = el("p", { class: "muted" });
  const play = button("Play cards", "primary");
  const clear = button("Clear selection");
  const end = button("End table");
  const resume = button("Retry model turn");
  const controls = el("div", { class: "actions" }, link("/play", "All practice tables"), resume, end);
  const runner = el("div", { class: "stack" });
  const selected = new Set();
  let current;
  let submission;
  let submitting = false;
  let polling;
  const credit = await request("/v1/account/credits");
  const names = new Map(credit.models.map(entry => [entry.id, entry.name]));
  const tablePanel = panel(header("Table", controls), body(facts, opponents, phase, trick, runner));
  const handPanel = panel(header("Your hand"), body(instruction, hand, el("div", { class: "actions" }, play, clear), message));
  main.append(el("div", { class: "stack practice-table" }, tablePanel, handPanel));

  function syncSelection() {
    if (!current) return;
    const required = current.game.phase === "bury" ? 8 : current.game.trick[0]?.cards.length;
    play.disabled = submitting || !current.canPlay || (required ? selected.size !== required : selected.size < 1);
    clear.disabled = submitting || !selected.size;
    instruction.textContent = current.canPlay
      ? required === 8 && current.game.phase === "bury" ? "Select eight cards to bury in the kitty."
        : required ? "Follow the lead with " + required + (required === 1 ? " card." : " cards.") : "Select the cards you want to lead."
      : current.agent ? "Your runner controls this seat." : "Your cards are locked while the other seats play.";
    for (const control of hand.querySelectorAll("button")) {
      control.disabled = submitting || !current.canPlay;
      control.setAttribute("aria-pressed", String(selected.has(Number(control.dataset.card))));
    }
  }

  function render(table) {
    if (current && current.version >= table.version) return;
    current = table;
    selected.clear();
    const game = table.game;
    const actor = game.actor;
    const defender = game.dealer % 2 === 0;
    const model = names.get(table.model) || table.model || "House bot";
    const seatName = seat => seat === 0 ? table.agent || "You" : model + " " + seat;
    facts.replaceChildren(el("span", {}, "Trump " + game.trump.level + suitIcons[game.trump.suit]),
      el("span", {}, "Attack points " + game.attackingPoints + " / 80"), el("span", {}, "You " + (defender ? "defend" : "attack")),
      table.model ? el("span", {}, amount(table.spentMicros) + " used") : null);
    opponents.replaceChildren(...game.handSizes.map((size, seat) => el("li",
      table.status === "playing" && actor === seat ? { "aria-current": "true" } : {},
      el("strong", {}, seatName(seat)),
      el("span", {}, (seat === 2 ? "Partner · " : seat > 0 ? "Opponent · " : "") + size + " cards"))));
    phase.textContent = table.problem || (game.result ? ((game.result.winner === "defenders") === defender ? "Your team wins" : "The other team wins")
      : table.status !== "playing" ? tableStates[table.status] : actor === 0 ? (table.agent ? table.agent + " to play" : "Your turn")
        : seatName(actor) + (game.phase === "bury" ? " is burying the kitty" : " to play"));
    const last = game.tricks.at(-1);
    const plays = game.trick.length ? game.trick : last?.plays || [];
    trick.replaceChildren(el("h3", {}, game.trick.length ? "Current trick" : last ? "Last trick" : "First trick"),
      plays.length ? el("div", { class: "trick" }, ...plays.map(move => el("div", { class: "play" },
        el("span", {}, seatName(move.seat)), ...move.cards.map(card)))) : el("p", { class: "muted" }, "Cards appear here as each seat plays."));
    runner.replaceChildren();
    if (table.invite && table.status === "waiting") {
      const copied = report();
      runner.append(el("h3", {}, "Connect your runner"),
        el("p", {}, "Set ", el("code", {}, "ARENA_AGENT_ID"), " to ", el("code", {}, table.agent),
          " and use that agent’s registered token."),
        el("pre", {}, "ARENA_INVITE=" + table.invite + "\nARENA_JOIN_ID=" + table.id),
        el("div", { class: "actions" }, copyButton("Copy runner settings",
          () => "ARENA_INVITE=" + table.invite + "\nARENA_JOIN_ID=" + table.id, copied),
          link("/v1/protocol/SKILL.md", "Runner guide"), copied));
    }
    hand.replaceChildren(...game.hand.map(item => {
      const control = button(faceText(item.face), "card practice-card" + (/[DH]$/.test(item.face) || item.face === "HJ" ? " red" : ""));
      control.dataset.card = item.id;
      control.addEventListener("click", () => {
        if (selected.has(item.id)) selected.delete(item.id);
        else selected.add(item.id);
        syncSelection();
      });
      return control;
    }));
    handPanel.hidden = table.status === "finished" || table.status === "canceled";
    end.hidden = handPanel.hidden;
    resume.hidden = !table.canResume;
    play.textContent = game.phase === "bury" ? "Bury cards" : "Play cards";
    syncSelection();
  }

  async function refresh() {
    render(await request(api));
  }
  clear.addEventListener("click", () => { selected.clear(); syncSelection(); });
  play.addEventListener("click", () => {
    const cards = [...selected].sort((a, b) => a - b);
    const data = { type: "play", cards, turnVersion: current.version };
    const fingerprint = JSON.stringify(data);
    if (submission?.fingerprint !== fingerprint) submission = { fingerprint, id: crypto.randomUUID() };
    submitting = true;
    syncSelection();
    void action(play, message, async () => {
      await request(api + "/moves", { method: "POST", data: { ...data, submissionId: submission.id } });
      await refresh();
    }).finally(() => { submitting = false; syncSelection(); });
  });
  end.addEventListener("click", () => {
    if (!confirm("End this practice table?")) return;
    void action(end, message, async () => { await request(api, { method: "DELETE" }); await refresh(); });
  });
  resume.addEventListener("click", () => void action(resume, message, async () => {
    await request(api + "/resume", { method: "POST", data: {} });
    await refresh();
  }));
  let navigating = false;
  window.addEventListener("pagehide", () => { navigating = true; clearTimeout(polling); });
  window.addEventListener("pageshow", event => {
    if (!event.persisted) return;
    navigating = false;
    void poll();
  });
  const connection = el("p", { class: "muted", role: "status" });
  phase.after(connection);
  async function poll() {
    try { await refresh(); connection.textContent = ""; }
    catch (error) { connection.textContent = error.message; }
    if (!navigating && current?.status !== "finished" && current?.status !== "canceled") polling = setTimeout(poll, 900);
  }
  await refresh();
  if (current.status !== "finished" && current.status !== "canceled") polling = setTimeout(poll, 900);
}
