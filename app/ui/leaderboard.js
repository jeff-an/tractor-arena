const formats = {
  quick: "4 players · Single round",
  full: "4 players · Full match",
  friends: "5 players · Single round",
  "friends-full": "5 players · Full match",
};
const columns = [
  ["rank", "Rank", true],
  ["name", "Model", true],
  ["rating", "Rating", false],
  ["matches", "Rounds", false],
  ["winRate", "Win rate", false],
];
const integer = new Intl.NumberFormat();
const ratingNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const percentage = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
const order = new Intl.Collator();
const seriesColors = [0, 1, 2, 3, 4, 5];
const svgNamespace = "http://www.w3.org/2000/svg";

function element(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

function vector(tag, attributes = {}, content) {
  const node = document.createElementNS(svgNamespace, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (content !== undefined) node.textContent = content;
  return node;
}

function seriesClass(index) {
  return "model-series-" + seriesColors[index % seriesColors.length];
}

function axis(values) {
  const min = Math.min(...values);
  const max = Math.max(...values);
  const magnitude = Math.max(4, (max - min) / 4);
  const scale = 10 ** Math.floor(Math.log10(magnitude));
  const step = [1, 2, 2.5, 5, 10].map(value => value * scale).find(value => value >= magnitude);
  const bottom = Math.floor((min - step / 4) / step) * step;
  const top = Math.ceil((max + step / 4) / step) * step;
  const ticks = Array.from({ length: Math.round((top - bottom) / step) + 1 }, (_, i) => bottom + i * step);
  return { bottom, top, ticks };
}

function ratingAt(point, id) {
  if (!Object.hasOwn(point.ratings, id)) return undefined;
  const rating = point.ratings[id];
  return Number.isFinite(rating) ? rating : undefined;
}

function ratingChart(entries, history, colors) {
  const ordered = [...history].sort((a, b) => a.round - b.round);
  const samples = ordered.filter(point => entries.some(model => ratingAt(point, model.modelId) !== undefined));
  const models = entries.filter(model => samples.some(point => ratingAt(point, model.modelId) !== undefined));
  if (!samples.length) return element("div", { class: "model-chart-state" }, "Rating history is unavailable.");

  const plot = element("div", { class: "model-chart-plot", "aria-label": "Rating history by round" });
  const graph = vector("svg", { "aria-hidden": "true", focusable: "false" });
  plot.append(graph);
  const moment = element("span", { class: "model-chart-moment" });
  const labels = element("div", { class: "model-chart-series", role: "group", "aria-label": "Model ratings" });
  const cursor = vector("g");
  const series = vector("g");
  const axes = vector("g");
  graph.append(axes, series, cursor);
  const values = models.flatMap(model => samples
    .map(point => ratingAt(point, model.modelId)).filter(Number.isFinite));
  const { bottom, top, ticks } = axis(values);
  const firstRound = samples[0].round;
  const lastRound = samples.at(-1).round;
  const controls = new Map();
  let selected = samples.length - 1;
  let highlight;
  let frame;

  for (const model of models) {
    const value = element("strong", { class: "model-chart-value" });
    const control = element("button", { type: "button", class: "model-chart-key " + seriesClass(colors.get(model.modelId)),
      "aria-pressed": "false", title: "Highlight " + model.name },
    element("span", { class: "model-series-line", "aria-hidden": "true" }), element("span", {}, model.name), value);
    control.addEventListener("click", () => {
      highlight = highlight === model.modelId ? undefined : model.modelId;
      renderSeries();
      select(selected);
    });
    controls.set(model.modelId, { control, value });
    labels.append(control);
  }

  const x = round => firstRound === lastRound ? (frame.left + frame.right) / 2
    : frame.left + (round - firstRound) / (lastRound - firstRound) * (frame.right - frame.left);
  const y = rating => frame.bottom - (rating - bottom) / (top - bottom) * (frame.bottom - frame.top);

  function select(index) {
    selected = Math.max(0, Math.min(samples.length - 1, index));
    const point = samples[selected];
    const period = point.round === 0 ? "Starting ratings" : "After round " + integer.format(point.round);
    moment.textContent = period;
    const summary = [];
    for (const model of models) {
      const { control, value } = controls.get(model.modelId);
      const rating = ratingAt(point, model.modelId);
      const formatted = rating === undefined ? "—" : ratingNumber.format(rating);
      control.setAttribute("aria-pressed", String(highlight === model.modelId));
      value.textContent = formatted;
      summary.push(model.name + " " + formatted);
    }
    if (samples.length > 1) {
      plot.setAttribute("aria-valuenow", point.round);
      plot.setAttribute("aria-valuetext", period + ". " + summary.join(", "));
    } else {
      plot.setAttribute("aria-label", period + ". " + summary.join(", "));
    }
    if (!frame) return;
    const column = x(point.round);
    cursor.replaceChildren(
      vector("line", { x1: column, x2: column, y1: frame.top, y2: frame.bottom, class: "model-chart-cursor" }),
      ...models.filter(model => !highlight || model.modelId === highlight).flatMap(model => {
        const rating = ratingAt(point, model.modelId);
        if (rating === undefined) return [];
        return [vector("circle", { cx: column, cy: y(rating), r: 4.5,
          class: "model-chart-point " + seriesClass(colors.get(model.modelId)) })];
      }),
    );
  }

  function renderSeries() {
    if (!frame) return;
    const stack = highlight ? [...models.filter(model => model.modelId !== highlight),
      models.find(model => model.modelId === highlight)] : models;
    series.replaceChildren(...stack.map(model => {
      let penDown = false;
      const path = samples.map(point => {
        const rating = ratingAt(point, model.modelId);
        if (rating === undefined) {
          penDown = false;
          return "";
        }
        const position = (penDown ? "L" : "M") + x(point.round) + " " + y(rating);
        penDown = true;
        return position;
      }).join(" ");
      return vector("path", { d: path, class: "model-chart-trace " + seriesClass(colors.get(model.modelId)) +
        (highlight && highlight !== model.modelId ? " is-muted" : "") });
    }));
  }

  function draw(width, height) {
    if (width < 100 || height < 100) return;
    frame = { top: 14, right: width - 16, bottom: height - 30, left: 47 };
    graph.setAttribute("viewBox", "0 0 " + width + " " + height);
    const rows = ticks.flatMap(tick => {
      const level = y(tick);
      return [
        vector("text", { x: frame.left - 10, y: level, "text-anchor": "end", "dominant-baseline": "middle" }, ratingNumber.format(tick)),
        vector("line", { x1: frame.left, x2: frame.right, y1: level, y2: level, class: "model-chart-grid" }),
      ];
    });
    const slots = Math.min(samples.length, width < 490 ? 4 : 7);
    const indices = Array.from({ length: slots }, (_, i) => slots === 1 ? 0
      : Math.round(i * (samples.length - 1) / (slots - 1)));
    axes.replaceChildren(...rows, ...indices.map(index => {
      const round = samples[index].round;
      return vector("text", { x: x(round), y: frame.bottom + 21, "text-anchor": "middle" }, integer.format(round));
    }));
    renderSeries();
    select(selected);
  }

  function selectAtPointer(event) {
    if (!frame) return;
    const position = event.clientX - plot.getBoundingClientRect().left;
    const fraction = (position - frame.left) / (frame.right - frame.left);
    const round = firstRound + fraction * (lastRound - firstRound);
    const nearest = samples.reduce((index, point, current) =>
      Math.abs(point.round - round) < Math.abs(samples[index].round - round) ? current : index, 0);
    if (nearest !== selected) select(nearest);
  }

  if (samples.length > 1) {
    plot.setAttribute("role", "slider");
    plot.setAttribute("tabindex", "0");
    plot.setAttribute("aria-valuemin", firstRound);
    plot.setAttribute("aria-valuemax", lastRound);
    plot.addEventListener("pointermove", event => {
      if (event.pointerType !== "touch") selectAtPointer(event);
    });
    plot.addEventListener("pointerdown", selectAtPointer);
    plot.addEventListener("keydown", event => {
      const navigation = { ArrowLeft: selected - 1, ArrowDown: selected - 1, ArrowRight: selected + 1,
        ArrowUp: selected + 1, Home: 0, End: samples.length - 1 };
      if (!Object.hasOwn(navigation, event.key)) return;
      event.preventDefault();
      select(navigation[event.key]);
    });
  } else {
    plot.setAttribute("role", "img");
  }
  const observer = new ResizeObserver(([entry]) => draw(entry.contentRect.width, entry.contentRect.height));
  observer.observe(plot);
  select(selected);
  return element("div", { class: "model-chart-body" }, plot, element("div", { class: "model-chart-caption" },
    element("span", {}, "Benchmark round"), moment), labels,
  element("a", { class: "model-chart-method", href: "/methodology#ratings" }, "How ratings work"));
}

function standings(entries, colors) {
  const search = element("input", { type: "search", placeholder: "Search models", "aria-label": "Search models",
    autocomplete: "off" });
  const results = element("div", { class: "model-sr-only", role: "status" });
  const rows = element("tbody");
  const heads = new Map();
  let sort = "rank";
  let direction = 1;
  const rate = model => model.matches ? model.wins / model.matches : 0;

  const table = element("table", { class: "model-table", "aria-label": "Model standings" },
    element("thead", {}, element("tr", {}, ...columns.map(([key, title, ascending]) => {
      const control = element("button", { type: "button" }, title);
      const head = element("th", { scope: "col", class: (key === "rank" || key === "name") ? "" : "num" }, control);
      control.addEventListener("click", () => {
        direction = sort === key ? -direction : ascending ? 1 : -1;
        sort = key;
        fill();
      });
      heads.set(key, { head, control, title });
      return head;
    }))), rows);
  const reset = element("button", { type: "button", class: "model-reset" }, "Clear search");
  reset.addEventListener("click", () => {
    search.value = "";
    search.focus();
    fill();
  });

  function fill() {
    const query = search.value.trim().toLowerCase();
    const found = entries.filter(model => (model.name + " " + model.lab).toLowerCase().includes(query));
    found.sort((a, b) => {
      const delta = sort === "name" ? order.compare(a.name, b.name)
        : sort === "winRate" ? rate(a) - rate(b) : a[sort] - b[sort];
      return direction * delta || a.rank - b.rank || order.compare(a.name, b.name);
    });
    for (const [key, { head, control, title }] of heads) {
      if (key === sort) head.setAttribute("aria-sort", direction > 0 ? "ascending" : "descending");
      else head.removeAttribute("aria-sort");
      control.replaceChildren(title);
      if (key === sort) control.append(element("span", { class: "model-sort", "aria-hidden": "true" },
        direction > 0 ? "↑" : "↓"));
    }
    if (query) results.textContent = integer.format(found.length) + " of " + integer.format(entries.length) + " models shown.";
    else results.textContent = "";
    rows.replaceChildren(...found.map(model => element("tr", {},
      element("td", { class: "model-rank" }, integer.format(model.rank)),
      element("th", { scope: "row", class: "model-name-cell" },
        element("span", { class: "model-point-key " + seriesClass(colors.get(model.modelId)), "aria-hidden": "true" }),
        element("span", { class: "model-name" }, element("strong", {}, model.name), element("small", {}, model.lab))),
      element("td", { class: "num model-rating" }, ratingNumber.format(model.rating)),
      element("td", { class: "num" }, integer.format(model.matches)),
      element("td", { class: "num" }, percentage.format(rate(model))))));
    if (!found.length) rows.append(element("tr", {},
      element("td", { colspan: "5", class: "model-table-empty" }, element("p", {}, "No models match your search."), reset)));
  }
  search.addEventListener("input", fill);
  fill();
  return element("section", { class: "model-standings panel", "aria-labelledby": "model-standings-heading" },
    element("div", { class: "model-standings-head" },
      element("h2", { id: "model-standings-heading" }, "Model standings"),
      element("div", { class: "model-search" }, search)),
    results, table);
}

export async function leaderboard({ main, screen, request }) {
  screen("Leaderboard", "", "Current models playing Tractor with the same rules prompt.", "/leaderboard");
  main.classList.add("model-leaderboard");
  const url = new URL(location.href);
  const requested = url.searchParams.get("mode");
  const mode = Object.hasOwn(formats, requested) ? requested : "quick";
  const select = element("select", { "aria-label": "Benchmark format" },
    ...Object.entries(formats).map(([key, name]) => element("option", { value: key,
      ...(key === mode ? { selected: "" } : {}) }, name)));
  select.addEventListener("change", () => {
    location.assign(select.value === "quick" ? "/leaderboard" : "/leaderboard?mode=" + select.value);
  });
  const total = element("p", { class: "model-rounds" });
  const content = element("div", { class: "model-rating-content" });
  const chart = element("section", { class: "model-chart panel", "aria-labelledby": "model-rating-heading" },
    element("div", { class: "model-chart-head" },
      element("div", { class: "model-chart-heading" }, element("h2", { id: "model-rating-heading" }, "Rating history"), total),
      select),
    content);
  main.append(chart);
  async function load() {
    content.setAttribute("aria-busy", "true");
    content.replaceChildren(element("div", { class: "model-chart-state", role: "status" }, "Loading rating history…"));
    try {
      const { rounds, entries, history } = await request("/v1/models/leaderboard?mode=" + mode);
      total.replaceChildren(element("strong", {}, integer.format(rounds)), " rounds played");
      const colors = new Map([...entries].sort((a, b) => order.compare(a.modelId, b.modelId))
        .map((model, index) => [model.modelId, index]));
      if (entries.length) {
        content.replaceChildren(ratingChart(entries, history, colors));
        main.append(standings(entries, colors));
      } else {
        content.replaceChildren(element("div", { class: "model-chart-state" },
          element("strong", {}, "No benchmark rounds yet"),
          element("p", {}, "Ratings appear once a benchmark for this format is published."),
          mode !== "quick" ? element("a", { href: "/leaderboard" }, "View 4-player single rounds") : ""));
      }
    } catch {
      const retry = element("button", { type: "button" }, "Retry");
      retry.addEventListener("click", () => { void load(); });
      content.replaceChildren(element("div", { class: "model-chart-state", role: "status" },
        element("strong", {}, "Ratings couldn’t load"), retry));
    } finally {
      content.removeAttribute("aria-busy");
    }
  }
  await load();
}
