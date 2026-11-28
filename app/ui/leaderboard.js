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
const displayedRating = rating => 1500 + 2 * (rating - 1500);
const seriesColors = [0, 1, 2, 3, 4, 5, 6, 7, 8];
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

function effortLabel(effort) {
  return effort ? effort[0].toUpperCase() + effort.slice(1) : "";
}

function modelLabel(model) {
  return model.effort ? model.name + " (" + effortLabel(model.effort) + ")" : model.name;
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
  return Number.isFinite(rating) ? displayedRating(rating) : undefined;
}

function ratingSnapshot(entries, colors) {
  const ordered = [...entries].sort((a, b) => a.rank - b.rank);
  const baseline = 1500;
  const { bottom, top, ticks } = axis([baseline, ...ordered.map(model => model.rating)]);
  const scale = (rating, width) => 7 + (rating - bottom) / (top - bottom) * (width - 14);
  const graphs = [];
  const rows = element("ol", { class: "snapshot-models", "aria-label": "Current ranking by Elo" },
    ...ordered.map(model => {
      const graph = vector("svg", { "aria-hidden": "true", focusable: "false",
        class: "snapshot-track " + seriesClass(colors.get(model.modelId)) });
      graphs.push({ graph, rating: model.rating });
      return element("li", { class: "snapshot-row" },
        element("span", { class: "snapshot-label" },
          element("span", { class: "snapshot-rank", "aria-label": "Rank " + model.rank }, integer.format(model.rank)),
          element("strong", {}, modelLabel(model))),
        graph, element("strong", { class: "snapshot-rating" }, ratingNumber.format(model.rating)));
    }));
  const tickGraph = vector("svg", { "aria-hidden": "true", focusable: "false", class: "snapshot-ticks" });
  const axisRow = element("div", { class: "snapshot-row snapshot-axis", "aria-hidden": "true" },
    element("span", {}, "Model"), element("div", { class: "snapshot-tick-plot" }, tickGraph), element("span", {}, "Elo"));
  const leaders = ordered.filter(model => model.rank === 1);
  const margin = ordered.length > 1 ? ordered[0].rating - ordered[1].rating : 0;
  const annotation = leaders.length > 1
    ? leaders.length + " models share first place"
    : margin > 0 ? modelLabel(leaders[0]) + " leads by " + ratingNumber.format(margin) + " Elo"
      : modelLabel(leaders[0]) + " leads";
  const footer = element("div", { class: "snapshot-footer" },
    element("span", { class: "snapshot-annotation" }, annotation),
    element("a", { class: "model-chart-method", href: "/methodology#ratings" }, "How ratings work"));
  const snapshot = element("div", { class: "snapshot-chart" }, axisRow, rows, footer);
  const draw = width => {
    if (width < 16) return;
    tickGraph.setAttribute("viewBox", "0 0 " + width + " 24");
    const labelled = width < 240 ? [bottom, top] : ticks;
    const labels = [...labelled, baseline].filter((tick, index, all) => all.indexOf(tick) === index &&
      (tick === baseline || Math.abs(scale(tick, width) - scale(baseline, width)) >= 26));
    tickGraph.replaceChildren(...labels.map(tick => {
      const anchor = tick === bottom ? "start" : tick === top ? "end" : "middle";
      return vector("text", { x: scale(tick, width), y: 15, "text-anchor": anchor,
        class: tick === baseline ? "snapshot-baseline-label" : "" }, integer.format(tick));
    }));
    for (const { graph, rating } of graphs) {
      graph.setAttribute("viewBox", "0 0 " + width + " 38");
      graph.replaceChildren(
        ...ticks.map(tick => vector("line", { x1: scale(tick, width), x2: scale(tick, width),
          y1: 0, y2: 38, class: "snapshot-grid" })),
        vector("line", { x1: scale(baseline, width), x2: scale(baseline, width), y1: 0, y2: 38,
          class: "snapshot-baseline" }),
        vector("line", { x1: scale(bottom, width), x2: scale(top, width), y1: 19, y2: 19,
          class: "snapshot-grid" }),
        vector("circle", { cx: scale(rating, width), cy: 19, r: 5.5, class: "snapshot-dot" }));
    }
  };
  const observer = new ResizeObserver(([entry]) => draw(entry.contentRect.width));
  observer.observe(tickGraph.parentElement);
  return snapshot;
}

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 });
const seconds = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

function frontierChart(entries, measurements, colors, metric, playUnit) {
  const isCost = metric === "cost";
  const metricName = isCost ? "Cost" : "Decision time";
  const unit = isCost ? value => dollars.format(value) : value => seconds.format(value) + "s";
  const points = entries.flatMap(model => {
    const measured = measurements.get(model.modelId);
    const x = isCost ? measured?.medianCost : measured?.averageTurnSeconds;
    return Number.isFinite(x) && x >= 0 ? [{ ...model, x, samples: isCost ? measured.sampleRounds : measured.measuredTurns }] : [];
  }).sort((a, b) => a.x - b.x || b.rating - a.rating);
  let best = -Infinity;
  const frontier = points.filter(point => {
    if (point.rating <= best) return false;
    best = point.rating;
    return true;
  });
  const frontierIds = new Set(frontier.map(model => model.modelId));
  const byRank = [...points].sort((a, b) => a.rank - b.rank);
  const minSamples = Math.min(...points.map(model => model.samples));
  const maxSamples = Math.max(...points.map(model => model.samples));
  const sampleCopy = minSamples === maxSamples ? String(minSamples) : minSamples + "–" + maxSamples;
  const usingLog = isCost && points.every(point => point.x > 0);
  const position = usingLog ? value => Math.log10(value) : value => value;
  const xValues = points.map(point => position(point.x));
  const xMin = xValues[0];
  const xMax = xValues.at(-1);
  const xPad = Math.max((xMax - xMin) * 0.10, usingLog ? 0.10 : 0.1);
  const xRange = [usingLog ? xMin - xPad : Math.max(0, xMin - xPad), xMax + xPad];
  const yAxis = axis(points.map(point => point.rating));
  const xTicks = usingLog ? Array.from({ length: Math.ceil(xRange[1]) - Math.floor(xRange[0]) + 1 }, (_, index) =>
    10 ** (Math.floor(xRange[0]) + index)).flatMap(power => [power, power * 2, power * 5])
    : axis(points.map(point => point.x)).ticks;
  const graph = vector("svg", { "aria-hidden": "true", focusable: "false" });
  const plot = element("div", { class: "frontier-plot" }, graph);
  const notes = element("div", { class: "frontier-notes" });
  let selected;
  let width = 0;
  const controls = new Map();
  for (const model of byRank) {
    const control = element("button", { type: "button", "aria-pressed": "false",
      class: "frontier-key " + seriesClass(colors.get(model.modelId)),
      "aria-label": modelLabel(model) + ", " + ratingNumber.format(model.rating) + " Elo, " +
        (isCost ? "median " : "average ") + metricName.toLowerCase() + " " + unit(model.x) },
    element("span", { class: "model-point-key", "aria-hidden": "true" }),
    element("span", { class: "frontier-key-name" }, modelLabel(model)),
    element("strong", {}, unit(model.x)));
    controls.set(model.modelId, control);
    control.addEventListener("click", () => {
      selected = selected === model.modelId ? undefined : model.modelId;
      for (const [id, item] of controls) item.setAttribute("aria-pressed", String(id === selected));
      draw(width);
    });
    notes.append(control);
  }
  const leader = [...entries].sort((a, b) => a.rank - b.rank)[0];
  const efficiencyLeader = points[0];
  const region = element("div", { class: "frontier-chart-body" },
    element("div", { class: "frontier-callouts" },
      element("p", {}, element("span", {}, "Highest Elo"), element("strong", {}, modelLabel(leader)),
        element("small", {}, ratingNumber.format(leader.rating) + " Elo")),
      element("p", {}, element("span", {}, isCost ? "Lowest cost" : "Fastest average turn"),
        element("strong", {}, modelLabel(efficiencyLeader)), element("small", {}, unit(efficiencyLeader.x) +
          (isCost ? " per " + playUnit : " per turn")))),
    element("div", { class: "frontier-chart-grid" }, plot,
      element("div", { class: "frontier-legend" },
        element("div", { class: "frontier-legend-head" }, element("span", {}, "Models"),
          element("span", {}, isCost ? "Median cost / " + playUnit : "Avg. time / turn")),
        notes)),
    element("div", { class: "frontier-footer" },
      element("span", {}, element("span", { class: "frontier-line-key", "aria-hidden": "true" }),
        "Best Elo for the " + metricName.toLowerCase()),
      element("span", {}, sampleCopy + (isCost ? " measured " + playUnit + "s per model" : " measured decisions per model")),
      ...(isCost ? [] : [element("span", {}, "60s turn clock")]),
      element("a", { class: "model-chart-method", href: "/methodology#ratings" }, "How ratings work")));
  function draw(nextWidth) {
    if (nextWidth < 60) return;
    width = nextWidth;
    const height = (width < 500 ? 260 : 285) + Math.max(0, points.length - 6) * 14;
    graph.setAttribute("viewBox", "0 0 " + width + " " + height);
    const frame = { left: width < 360 ? 35 : 49, right: width - 14, top: 20, bottom: height - 44 };
    const x = value => frame.left + (position(value) - xRange[0]) / (xRange[1] - xRange[0]) * (frame.right - frame.left);
    const y = rating => frame.bottom - (rating - yAxis.bottom) / (yAxis.top - yAxis.bottom) * (frame.bottom - frame.top);
    const grid = vector("g");
    for (const tick of yAxis.ticks) {
      const row = y(tick);
      grid.append(vector("line", { x1: frame.left, y1: row, x2: frame.right, y2: row, class: "snapshot-grid" }),
        vector("text", { x: frame.left - 7, y: row + 3.5, "text-anchor": "end" }, integer.format(tick)));
    }
    let lastLabel = -Infinity;
    for (const tick of xTicks) {
      const column = x(tick);
      if (column < frame.left || column > frame.right || column - lastLabel < (width < 420 ? 63 : 59)) continue;
      lastLabel = column;
      grid.append(vector("text", { x: column, y: frame.bottom + 16,
        "text-anchor": column > frame.right - 18 ? "end" : "middle" }, unit(tick)));
    }
    grid.append(vector("text", { x: frame.left, y: 11, class: "frontier-axis-label" }, "Elo"),
      vector("text", { x: (frame.left + frame.right) / 2, y: height - 6, "text-anchor": "middle",
        class: "frontier-axis-label" }, isCost ? "Median gateway cost per model per " + playUnit : "Average decision time per turn"));
    const path = vector("polyline", { class: "frontier-trace",
      points: frontier.map(model => x(model.x) + "," + y(model.rating)).join(" ") });
    const marked = vector("g");
    const annotations = vector("g");
    const occupied = points.map(model => ({ x: x(model.x) - 7, y: y(model.rating) - 7, w: 14, h: 14 }));
    const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    const ordered = [...byRank].sort((a, b) => Number(b.modelId === selected) - Number(a.modelId === selected));
    for (const model of ordered) {
      const px = x(model.x);
      const py = y(model.rating);
      const highlighted = selected === model.modelId;
      const pointClass = seriesClass(colors.get(model.modelId)) + (highlighted ? " is-selected" : "");
      const marker = vector("circle", { class: "frontier-point " + pointClass, cx: px, cy: py,
        r: highlighted ? 7 : frontierIds.has(model.modelId) ? 5.3 : 4.5 });
      marker.append(vector("title", {}, modelLabel(model) + " · " + ratingNumber.format(model.rating) + " Elo · " + unit(model.x)));
      marked.append(marker);
      const text = modelLabel(model);
      const boxWidth = text.length * (width < 440 ? 5.55 : 6.4) + 10;
      const clampX = column => Math.max(frame.left - 2, Math.min(width - boxWidth - 4, column));
      const columns = [...new Set([px + 9, px - boxWidth - 9, px - boxWidth / 2].map(clampX))];
      const offsets = [-25, 7, -44, 26, -63, 45, -82, 64, -101, 83];
      const options = offsets.flatMap(offset => columns.map(column =>
        ({ x: column, y: py + offset, w: boxWidth, h: 19 })));
      const box = options.find(option => option.x >= frame.left - 2 && option.x + option.w < width - 2 &&
        option.y >= 12 && option.y + option.h <= frame.bottom && !occupied.some(other => overlap(option, other)));
      if (!box) continue;
      occupied.push(box);
      const edgeX = Math.max(box.x, Math.min(px, box.x + box.w));
      const edgeY = py < box.y ? box.y : box.y + box.h;
      annotations.append(vector("line", { x1: px, y1: py, x2: edgeX, y2: edgeY, class: "frontier-connector " + pointClass }),
        vector("rect", { x: box.x, y: box.y, width: box.w, height: box.h, rx: 4, class: "frontier-label-bg" }),
        vector("text", { x: box.x + 5, y: box.y + 13, class: "frontier-label" }, text));
    }
    graph.replaceChildren(grid, path, marked, annotations);
  }
  const observer = new ResizeObserver(([entry]) => draw(entry.contentRect.width));
  observer.observe(plot);
  return region;
}

function smoothTrace(points) {
  if (!points.length) return "";
  const slopes = points.slice(1).map(([x, y], index) =>
    (y - points[index][1]) / (x - points[index][0]));
  const tangents = points.map((_, index) => {
    const before = slopes[index - 1];
    const after = slopes[index];
    if (before === undefined || after === undefined) return before ?? after ?? 0;
    // A zero tangent at direction changes avoids inventing peaks and valleys.
    return Math.sign(before) === Math.sign(after) ? Math.sign(before) * Math.min(Math.abs(before), Math.abs(after)) : 0;
  });
  return "M" + points[0].join(" ") + points.slice(1).map(([x, y], index) => {
    const [previousX, previousY] = points[index];
    const offset = (x - previousX) / 3;
    return " C" + (previousX + offset) + " " + (previousY + offset * tangents[index]) +
      " " + (x - offset) + " " + (y - offset * tangents[index + 1]) + " " + x + " " + y;
  }).join("");
}

function ratingChart(entries, history, colors, mode, playUnit) {
  const ordered = history.filter(point => mode !== "quick" || point.round % 4 === 0 || point.round === history.at(-1)?.round)
    .sort((a, b) => a.round - b.round);
  const samples = ordered.filter(point => entries.some(model => ratingAt(point, model.modelId) !== undefined));
  const models = entries.filter(model => samples.some(point => ratingAt(point, model.modelId) !== undefined));
  if (!samples.length) return element("div", { class: "model-chart-state" }, "Rating history is unavailable.");

  const plot = element("div", { class: "model-chart-plot", "aria-label": "Rating history by " + playUnit });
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
      "aria-pressed": "false", title: "Highlight " + modelLabel(model) },
    element("span", { class: "model-series-line", "aria-hidden": "true" }), element("span", {}, modelLabel(model)), value);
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
    const period = point.round === 0 ? "Starting ratings" : "After " + playUnit + " " + integer.format(point.round);
    moment.textContent = period;
    const summary = [];
    for (const model of models) {
      const { control, value } = controls.get(model.modelId);
      const rating = ratingAt(point, model.modelId);
      const formatted = rating === undefined ? "—" : ratingNumber.format(rating);
      control.setAttribute("aria-pressed", String(highlight === model.modelId));
      value.textContent = formatted;
      summary.push(modelLabel(model) + " " + formatted);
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
      const segments = [[]];
      for (const point of samples) {
        const rating = ratingAt(point, model.modelId);
        if (rating === undefined) {
          if (segments.at(-1).length) segments.push([]);
        } else {
          segments.at(-1).push([x(point.round), y(rating)]);
        }
      }
      const path = segments.map(smoothTrace).join(" ");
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
    element("span", {}, mode === "quick" ? "After every four rounds" : "After each " + playUnit), moment), labels,
  element("a", { class: "model-chart-method", href: "/methodology#ratings" }, "How ratings work"));
}

function standings(entries, colors, playUnit) {
  const search = element("input", { type: "search", placeholder: "Search models", "aria-label": "Search models",
    autocomplete: "off" });
  const results = element("div", { class: "model-sr-only", role: "status" });
  const rows = element("tbody");
  const heads = new Map();
  let sort = "rank";
  let direction = 1;
  const rate = model => model.matches ? model.wins / model.matches : 0;

  const table = element("table", { class: "model-table", "aria-label": "Model standings" },
    element("thead", {}, element("tr", {}, ...columns.map(([key, label, ascending]) => {
      const title = key === "matches" && playUnit === "match" ? "Matches" : label;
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
    const found = entries.filter(model => (modelLabel(model) + " " + model.lab).toLowerCase().includes(query));
    found.sort((a, b) => {
      const delta = sort === "name" ? order.compare(modelLabel(a), modelLabel(b))
        : sort === "winRate" ? rate(a) - rate(b) : a[sort] - b[sort];
      return direction * delta || a.rank - b.rank || order.compare(modelLabel(a), modelLabel(b));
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
      element("td", { class: "model-rank" }, element("span", { class: "model-rank-badge", "data-rank": model.rank },
        integer.format(model.rank))),
      element("th", { scope: "row", class: "model-name-cell" },
        element("span", { class: "model-point-key " + seriesClass(colors.get(model.modelId)), "aria-hidden": "true" }),
        element("span", { class: "model-name" }, element("strong", {}, model.name),
          element("small", { "data-effort": model.effort ?? "" },
            model.lab + (model.effort ? " · " + effortLabel(model.effort) : "")))),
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
  screen("Leaderboard", "Sheng Ji · 升级", "Frontier models compete at Tractor, the Chinese trick-taking game.", "/leaderboard");
  main.classList.add("model-leaderboard");
  const hero = main.querySelector(".hero");
  hero.append(element("div", {}, ...hero.children), element("div", { class: "tractor-hand", "aria-hidden": "true" },
    ...["8", "8", "9", "9"].map(rank => element("span", { class: "card" },
      element("span", {}, rank), element("span", {}, "♠")))));
  const url = new URL(location.href);
  const requested = url.searchParams.get("mode");
  const mode = Object.hasOwn(formats, requested) ? requested : "quick";
  const playUnit = mode.endsWith("full") ? "match" : "round";
  const select = element("select", { "aria-label": "Benchmark format" },
    ...Object.entries(formats).map(([key, name]) => element("option", { value: key,
      ...(key === mode ? { selected: "" } : {}) }, name)));
  select.addEventListener("change", () => {
    location.assign(select.value === "quick" ? "/leaderboard" : "/leaderboard?mode=" + select.value);
  });
  const total = element("p", { class: "model-rounds" });
  const content = element("div", { class: "model-rating-content" });
  const heading = element("h2", { id: "model-rating-heading" }, "Current ratings");
  const chart = element("section", { class: "model-chart panel", "aria-labelledby": "model-rating-heading" },
    element("div", { class: "model-chart-head" },
      element("div", { class: "model-chart-heading" }, heading, total), select),
    content);
  main.append(chart);
  async function load() {
    content.setAttribute("aria-busy", "true");
    content.replaceChildren(element("div", { class: "model-chart-state", role: "status" }, "Loading ratings…"));
    try {
      const { rounds, entries: rows, history, requestedReasoningEffort, reasoningEfforts, measurements = [], pilot } =
        await request("/v1/models/standings?time=turn&variants=1&pilot=1&mode=" + mode)
        .catch(error => {
          if (error.status !== 404) throw error;
          return request("/v1/models/leaderboard?mode=" + mode);
        });
      const entries = rows.map(model => ({
        ...model, rating: displayedRating(model.rating),
        effort: reasoningEfforts?.[model.modelId] ?? requestedReasoningEffort,
      }));
      total.replaceChildren(element("strong", {}, integer.format(rounds)), " " + playUnit + "s played");
      const colors = new Map([...entries].sort((a, b) => order.compare(a.modelId, b.modelId))
        .map((model, index) => [model.modelId, index]));
      if (entries.length) {
        const measured = new Map(measurements.map(item => [item.modelId, item]));
        const withMeasurements = entries.filter(model => measured.has(model.modelId));
        const hasFrontier = withMeasurements.length >= 2;
        if (hasFrontier) {
          const controls = element("div", { class: "snapshot-controls", role: "group", "aria-label": "Frontier metric" });
          const panels = new Map();
          const canShowTime = withMeasurements.filter(model =>
            Number.isFinite(measured.get(model.modelId).averageTurnSeconds)).length >= 2;
          const views = canShowTime ? [["cost", "Cost"], ["time", "Time"]] : [["cost", "Cost"]];
          for (const [kind, label] of views) {
            const control = element("button", { type: "button", "aria-pressed": "false" }, label);
            const panel = element("div", { hidden: "" });
            panels.set(kind, { control, panel });
            controls.append(control);
            control.addEventListener("click", () => show(kind));
          }
          function show(kind) {
            for (const [id, { control, panel }] of panels) {
              control.setAttribute("aria-pressed", String(kind === id));
              panel.hidden = kind !== id;
            }
            const { panel } = panels.get(kind);
            if (!panel.firstChild) panel.append(frontierChart(entries, measured, colors, kind, playUnit));
          }
          content.replaceChildren(controls, ...[...panels.values()].map(({ panel }) => panel));
          heading.textContent = "Performance frontier";
          show("cost");
        } else {
          content.replaceChildren(ratingSnapshot(entries, colors));
        }
        if (pilot?.fallbackTurns) total.title = integer.format(pilot.fallbackTurns) + " of " +
          integer.format(pilot.decisions) + " decisions used a reference move after a gateway failure";
        main.append(standings(entries, colors, playUnit), element("section",
          { class: "model-chart model-history panel", id: "history", "aria-labelledby": "model-history-heading" },
          element("div", { class: "model-chart-head" }, element("h2", { id: "model-history-heading" }, "Ratings over time")),
          ratingChart(entries, history, colors, mode, playUnit)));
      } else {
        content.replaceChildren(element("div", { class: "model-chart-state" },
          element("strong", {}, "No benchmark " + playUnit + "s yet"),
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
