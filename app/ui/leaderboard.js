const formats = {
  quick: "4 players",
  full: "4 players · Full match",
  friends: "5 players",
  "friends-full": "5 players · Full match",
};
const columns = [
  ["rank", "Rank", true],
  ["name", "Model", true],
  ["rating", "Rating", false],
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

function plotPosition(graph, event) {
  const matrix = graph.getScreenCTM();
  return matrix && new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
}

function revealOnScroll(target, lifetime) {
  if (!("IntersectionObserver" in window) || matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return () => {};
  }
  const reveal = () => {
    target.classList.remove("awaiting-reveal");
    observer.disconnect();
  };
  const observer = new IntersectionObserver(([entry]) => {
    if (entry.isIntersecting) reveal();
  }, { threshold: 0.2 });
  target.classList.add("awaiting-reveal");
  observer.observe(target);
  lifetime?.addEventListener("abort", () => observer.disconnect(), { once: true });
  return reveal;
}

function observeSize(target, draw, lifetime) {
  const observer = new ResizeObserver(([entry]) => draw(entry.contentRect.width, entry.contentRect.height));
  observer.observe(target);
  lifetime.addEventListener("abort", () => observer.disconnect(), { once: true });
}

function crosshair() {
  const vertical = vector("line", { class: "model-chart-cursor" });
  const horizontal = vector("line", { class: "model-chart-cursor" });
  const group = vector("g", { class: "chart-crosshair", visibility: "hidden" });
  group.append(vertical, horizontal);
  return {
    group,
    move({ x, y }, frame) {
      for (const [line, coordinates] of [
        [vertical, { x1: x, x2: x, y1: frame.top, y2: frame.bottom }],
        [horizontal, { x1: frame.left, x2: frame.right, y1: y, y2: y }],
      ]) {
        for (const [name, value] of Object.entries(coordinates)) line.setAttribute(name, value);
      }
      group.setAttribute("visibility", "visible");
    },
    hide() {
      group.setAttribute("visibility", "hidden");
    },
  };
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

function ratingSnapshot(entries, colors, lifetime) {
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
  observeSize(tickGraph.parentElement, draw, lifetime);
  return snapshot;
}

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 });
const seconds = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

function frontierChart(entries, measurements, colors, metric, playUnit, lifetime) {
  const isCost = metric === "cost";
  const metricName = isCost ? "Cost" : "Decision time";
  const unit = isCost ? value => dollars.format(value) : value => seconds.format(value) + "s";
  const points = entries.flatMap(model => {
    const measured = measurements.get(model.modelId);
    const x = isCost ? measured?.medianCost : measured?.averageTurnSeconds;
    return Number.isFinite(x) && x >= 0 ? [{ ...model, x }] : [];
  }).sort((a, b) => a.x - b.x || b.rating - a.rating);
  let best = -Infinity;
  const frontier = points.filter(point => {
    if (point.rating <= best) return false;
    best = point.rating;
    return true;
  });
  const frontierIds = new Set(frontier.map(model => model.modelId));
  const byRank = [...points].sort((a, b) => a.rank - b.rank);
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
  const guides = crosshair();
  let selected;
  let width = 0;
  let frame;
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
      element("span", {}, element("span", { class: "frontier-line-key", "aria-hidden": "true" }), "Pareto frontier"),
      ...(isCost ? [] : [element("span", {}, "60s turn clock")]),
      element("a", { class: "model-chart-method", href: "/methodology#ratings" }, "How ratings work")));
  function draw(nextWidth) {
    if (nextWidth < 60) return;
    width = nextWidth;
    const height = (width < 500 ? 260 : 285) + Math.max(0, points.length - 6) * 14;
    graph.setAttribute("viewBox", "0 0 " + width + " " + height);
    frame = { left: width < 360 ? 51 : 60, right: width - 14, top: 20, bottom: height - 44 };
    guides.hide();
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
    grid.append(vector("text", { transform: "translate(11 " + (frame.top + frame.bottom) / 2 + ") rotate(-90)",
      "text-anchor": "middle", class: "frontier-axis-label" }, "Elo"),
      vector("text", { x: (frame.left + frame.right) / 2, y: height - 6, "text-anchor": "middle",
        class: "frontier-axis-label" }, isCost ? "Median cost per " + playUnit : "Average decision time per turn"));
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
    graph.replaceChildren(grid, path, guides.group, marked, annotations);
  }
  graph.addEventListener("pointermove", event => {
    if (!frame || event.pointerType === "touch") return;
    const position = plotPosition(graph, event);
    if (!position || position.x < frame.left || position.x > frame.right ||
        position.y < frame.top || position.y > frame.bottom) {
      guides.hide();
      return;
    }
    guides.move(position, frame);
  });
  graph.addEventListener("pointerleave", guides.hide);
  observeSize(plot, draw, lifetime);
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

function ratingChart(entries, history, colors, lifetime) {
  const ordered = [...history].sort((a, b) => a.round - b.round);
  const samples = ordered.filter(point => entries.some(model => ratingAt(point, model.modelId) !== undefined));
  const models = entries.filter(model => samples.some(point => ratingAt(point, model.modelId) !== undefined));
  const head = element("div", { class: "model-chart-head" },
    element("h2", { id: "model-history-heading" }, "Ratings over time"));
  const section = element("section",
    { class: "model-chart model-history panel", id: "history", "aria-labelledby": "model-history-heading" }, head);
  if (!samples.length) {
    section.append(element("div", { class: "model-chart-state" }, "Rating history is unavailable."));
    return section;
  }

  const plot = element("div", { class: "model-chart-plot", "aria-label": "Rating history" });
  const graph = vector("svg", { "aria-hidden": "true", focusable: "false" });
  plot.append(graph);
  const moment = element("span", { class: "model-chart-moment" });
  const labels = element("div", { class: "model-history-legend", role: "group", "aria-label": "Highlight a model" });
  const cursor = vector("g", { class: "model-history-cursor" });
  const series = vector("g", { class: "model-history-lines" });
  const axes = vector("g");
  graph.append(axes, series, cursor);
  const values = models.flatMap(model => samples
    .map(point => ratingAt(point, model.modelId)).filter(Number.isFinite));
  const { bottom, top, ticks } = axis(values);
  const firstRound = samples[0].round;
  const lastRound = samples.at(-1).round;
  const readouts = new Map();
  const latest = samples.length - 1;
  let selected = latest;
  let highlight;
  let frame;

  for (const model of models) {
    const value = element("span", { class: "model-chart-value" });
    const row = element("button", { type: "button", "aria-pressed": "false",
      class: "model-history-reading " + seriesClass(colors.get(model.modelId)) },
      element("span", { class: "model-history-name" }, element("span", { class: "model-series-line", "aria-hidden": "true" }),
        element("span", {}, modelLabel(model))), value);
    row.addEventListener("click", () => {
      highlight = highlight === model.modelId ? undefined : model.modelId;
      finishDraw();
      renderSeries();
      select(selected);
    });
    readouts.set(model.modelId, { row, value });
    labels.append(row);
  }

  const resetReveal = revealOnScroll(plot, lifetime);
  const finishDraw = () => {
    resetReveal();
    plot.classList.add("skip-reveal");
  };
  const x = round => firstRound === lastRound ? (frame.left + frame.right) / 2
    : frame.left + (round - firstRound) / (lastRound - firstRound) * (frame.right - frame.left);
  const y = rating => frame.bottom - (rating - bottom) / (top - bottom) * (frame.bottom - frame.top);

  function select(index) {
    selected = Math.max(0, Math.min(latest, index));
    const point = samples[selected];
    const period = selected === latest ? "Latest ratings" : selected === 0 ? "Starting ratings" : "Historical ratings";
    moment.textContent = period;
    const summary = [];
    for (const model of models) {
      const { row, value } = readouts.get(model.modelId);
      row.setAttribute("aria-pressed", String(highlight === model.modelId));
      const rating = ratingAt(point, model.modelId);
      value.textContent = rating === undefined ? "—" : ratingNumber.format(rating);
      if (!highlight || highlight === model.modelId) {
        summary.push(modelLabel(model) + " " + (rating === undefined ? "unrated" : value.textContent));
      }
    }
    if (latest > 0) {
      plot.setAttribute("aria-valuenow", (point.round - firstRound) / (lastRound - firstRound) * 100);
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
    frame = { top: 14, right: width - 12, bottom: height - 30, left: 56 };
    graph.setAttribute("viewBox", "0 0 " + width + " " + height);
    const rows = ticks.flatMap(tick => {
      const level = y(tick);
      return [
        vector("text", { x: frame.left - 10, y: level, "text-anchor": "end", "dominant-baseline": "middle" }, ratingNumber.format(tick)),
        vector("line", { x1: frame.left, x2: frame.right, y1: level, y2: level, class: "model-chart-grid" }),
      ];
    });
    const periods = latest ? [[frame.left, "start", "Beginning"], [frame.right, "end", "Latest"]]
      : [[x(firstRound), "middle", "Latest"]];
    axes.replaceChildren(...rows,
      vector("text", { transform: "translate(11 " + (frame.top + frame.bottom) / 2 + ") rotate(-90)",
        "text-anchor": "middle", class: "model-history-axis" }, "Elo"),
      ...periods.map(([position, anchor, label]) =>
        vector("text", { x: position, y: frame.bottom + 21, "text-anchor": anchor }, label)));
    renderSeries();
    select(selected);
  }

  function selectAtPointer(event) {
    if (!frame) return;
    const position = plotPosition(graph, event);
    if (!position) return;
    const fraction = (position.x - frame.left) / (frame.right - frame.left);
    const round = firstRound + fraction * (lastRound - firstRound);
    const nearest = samples.reduce((index, point, current) =>
      Math.abs(point.round - round) < Math.abs(samples[index].round - round) ? current : index, 0);
    if (nearest !== selected) select(nearest);
  }

  if (latest > 0) {
    plot.setAttribute("role", "slider");
    plot.setAttribute("tabindex", "0");
    plot.setAttribute("aria-valuemin", "0");
    plot.setAttribute("aria-valuemax", "100");
    plot.addEventListener("pointermove", event => {
      if (event.pointerType !== "touch") selectAtPointer(event);
    });
    plot.addEventListener("pointerdown", event => {
      finishDraw();
      selectAtPointer(event);
    });
    plot.addEventListener("focus", finishDraw);
    plot.addEventListener("keydown", event => {
      const navigation = { ArrowLeft: selected - 1, ArrowDown: selected - 1, ArrowRight: selected + 1,
        ArrowUp: selected + 1, Home: 0, End: latest };
      if (!Object.hasOwn(navigation, event.key)) return;
      event.preventDefault();
      select(navigation[event.key]);
    });
  } else {
    plot.setAttribute("role", "img");
  }
  observeSize(plot, draw, lifetime);
  select(selected);
  section.append(element("div", { class: "model-chart-body" }, plot,
    element("div", { class: "model-chart-caption" }, moment,
      element("a", { class: "model-chart-method", href: "/methodology#ratings" }, "How ratings work")),
    labels));
  return section;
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

  const table = element("table", { class: "model-table", "aria-label": "Standings" },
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
      element("td", { class: "num" }, percentage.format(rate(model))))));
    if (!found.length) rows.append(element("tr", {},
      element("td", { colspan: columns.length, class: "model-table-empty" }, element("p", {}, "No models match your search."), reset)));
  }
  search.addEventListener("input", fill);
  fill();
  return element("section", { class: "model-standings panel", "aria-labelledby": "model-standings-heading" },
    element("div", { class: "model-standings-head" },
      element("h2", { id: "model-standings-heading" }, "Standings"),
      element("div", { class: "model-search" }, search)),
    results, table);
}

function arenaStory() {
  const section = element("section", { class: "arena-story", "aria-labelledby": "arena-story-heading" },
    element("div", { class: "arena-story-intro" },
      element("h2", { id: "arena-story-heading" }, "Ever wonder if you play optimally?"),
      element("p", {}, "We put frontier AI models at the same Tractor tables and measure how well they play. Let the agents sit through the endless Jack-downs.")),
    element("div", { class: "arena-story-values" },
      element("div", {},
        element("h3", {}, "See which models can play"),
        element("p", {}, "Changing trump and hidden partners put frontier models’ planning and teamwork to the test.")),
      element("div", {},
        element("h3", {}, "Weigh skill against cost"),
        element("p", {}, "Compare Elo, cost, and turn time to see what you get for the extra spend."),
        element("a", { href: "/methodology" }, "Read the methodology")),
      element("div", {},
        element("h3", {}, "Bring your own strategy"),
        element("p", {}, "Run your agent in a private lobby today. Custom harness submissions for the public benchmark are coming."),
        element("a", { href: "/lobbies" }, "Explore private lobbies"))));
  revealOnScroll(section);
  return section;
}

const cardRanks = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];
const cardSuits = ["♠", "♥", "♣", "♦"];
const pipRows = {
  "2": { 1: [2], 9: [2] },
  "3": { 1: [2], 5: [2], 9: [2] },
  "4": { 1: [1, 3], 9: [1, 3] },
  "5": { 1: [1, 3], 5: [2], 9: [1, 3] },
  "6": { 1: [1, 3], 5: [1, 3], 9: [1, 3] },
  "7": { 1: [1, 3], 3: [2], 5: [1, 3], 9: [1, 3] },
  "8": { 1: [1, 3], 3: [2], 5: [1, 3], 7: [2], 9: [1, 3] },
  "9": { 1: [1, 3], 4: [1, 3], 5: [2], 6: [1, 3], 9: [1, 3] },
  "10": { 1: [1, 3], 2: [2], 4: [1, 3], 6: [1, 3], 8: [2], 9: [1, 3] },
};
const courtSymbols = { J: "♞", Q: "♛", K: "♚" };

function drawCardFace(face, rank, suit) {
  const corner = className => element("span", { class: className }, element("b", {}, rank), element("span", {}, suit));
  const rows = pipRows[rank];
  const center = rows ? element("span", { class: "tractor-pips" },
    ...Object.entries(rows).flatMap(([row, columns]) => columns.map(column => {
      const pip = element("span", {}, suit);
      pip.style.gridRow = row;
      pip.style.gridColumn = column;
      pip.classList.toggle("is-inverted", Number(row) > 5);
      return pip;
    }))) : element("span", { class: rank === "A" ? "tractor-ace" : "tractor-court" }, courtSymbols[rank] ?? suit);
  face.classList.toggle("is-red", suit === "♥" || suit === "♦");
  face.replaceChildren(corner("tractor-card-index"), center, corner("tractor-card-index opposite"));
}

function heroHand() {
  const faces = ["8", "8", "9", "9"].map(rank => {
    const face = element("span", { class: "tractor-card-face tractor-card-front" });
    drawCardFace(face, rank, "♠");
    return face;
  });
  const hand = element("div", { class: "tractor-hand", "aria-hidden": "true" },
    ...faces.map(face => element("span", { class: "tractor-card" },
      element("span", { class: "tractor-card-turn" },
        element("span", { class: "tractor-card-face tractor-card-back" }), face))));
  hand.lastElementChild.firstElementChild.addEventListener("animationiteration", event => {
    if (event.animationName !== "arena-card-cycle") return;
    // The latest flip starts its next cycle while the whole hand is still face down.
    const deckSize = cardRanks.length * cardSuits.length;
    const deck = Array.from({ length: deckSize * 2 }, (_, index) => index % deckSize);
    for (const face of faces) {
      const [card] = deck.splice(Math.floor(Math.random() * deck.length), 1);
      drawCardFace(face, cardRanks[card % cardRanks.length], cardSuits[Math.floor(card / cardRanks.length)]);
    }
  });
  return hand;
}

function addBackgroundSpotlight(main) {
  if (!matchMedia("(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)").matches) return;
  const light = element("div", { class: "arena-pointer-light", "aria-hidden": "true" });
  main.prepend(light);
  let frame = 0;
  function hide() {
    cancelAnimationFrame(frame);
    light.classList.remove("is-tracking");
  }
  window.addEventListener("pointermove", event => {
    if (event.pointerType === "touch") return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      light.style.setProperty("--spotlight-x", event.clientX + "px");
      light.style.setProperty("--spotlight-y", event.clientY + "px");
      light.classList.add("is-tracking");
    });
  }, { passive: true });
  document.documentElement.addEventListener("pointerleave", hide);
  window.addEventListener("blur", hide);
}

export async function leaderboard({ main, screen, request }) {
  screen("Leaderboard", "", "Frontier models play Tractor, a competitive trick-taking card game.", "/leaderboard");
  main.classList.add("model-leaderboard");
  const hero = main.querySelector(".hero");
  hero.append(element("div", { class: "leaderboard-hero-copy" }, ...hero.children), heroHand());
  addBackgroundSpotlight(main);
  function modeFromUrl() {
    const requested = new URL(location.href).searchParams.get("mode");
    return Object.hasOwn(formats, requested) ? requested : "quick";
  }
  const select = element("select", { "aria-label": "Benchmark format" });
  const metrics = element("div", { class: "snapshot-controls", role: "tablist", "aria-label": "Performance chart metric" });
  const status = element("span", { class: "model-sr-only", role: "status" });
  const content = element("div", { class: "model-rating-content" });
  const chart = element("section", { class: "model-chart panel", "aria-label": "Current model performance" },
    element("div", { class: "model-chart-head model-rating-toolbar" }, metrics,
      element("div", { class: "model-chart-picker" }, select), status),
    content);
  main.append(chart, arenaStory());
  let update = 0;
  let preferredMetric = "cost";
  let view;
  let sections = [];

  function clearView() {
    view?.abort();
    metrics.replaceChildren();
    chart.removeAttribute("title");
    for (const section of sections) section.remove();
    sections = [];
  }

  function switchMode(mode) {
    const url = new URL(location.href);
    if (mode === "quick") url.searchParams.delete("mode");
    else url.searchParams.set("mode", mode);
    window.history.pushState(null, "", url);
    void load(mode);
  }
  select.addEventListener("change", () => switchMode(select.value));
  window.addEventListener("popstate", () => {
    const mode = modeFromUrl();
    if (mode !== select.value) void load(mode);
  });

  async function load(mode) {
    const requestNumber = ++update;
    const playUnit = mode.endsWith("full") ? "match" : "round";
    select.replaceChildren(...Object.entries(formats).filter(([key]) => !key.endsWith("full") || key === mode)
      .map(([key, name]) => element("option", { value: key }, name)));
    select.value = mode;
    content.setAttribute("aria-busy", "true");
    status.textContent = "Loading " + formats[mode] + " ratings.";
    if (!content.firstChild) content.append(element("div", { class: "model-chart-state" }, "Loading ratings…"));
    try {
      const { entries: rows, history, requestedReasoningEffort, reasoningEfforts, measurements = [], pilot } =
        await request("/v1/models/standings?time=turn&variants=1&pilot=1&mode=" + mode)
        .catch(error => {
          if (error.status !== 404) throw error;
          return request("/v1/models/leaderboard?mode=" + mode);
        });
      if (requestNumber !== update) return;
      clearView();
      view = new AbortController();
      const lifetime = view.signal;
      const entries = rows.map(model => ({
        ...model, rating: displayedRating(model.rating),
        effort: reasoningEfforts?.[model.modelId] ?? requestedReasoningEffort,
      }));
      const colors = new Map([...entries].sort((a, b) => order.compare(a.modelId, b.modelId))
        .map((model, index) => [model.modelId, index]));
      if (entries.length) {
        const measured = new Map(measurements.map(item => [item.modelId, item]));
        const withMeasurements = entries.filter(model => Number.isFinite(measured.get(model.modelId)?.medianCost));
        if (withMeasurements.length >= 2) {
          const panels = new Map();
          const canShowTime = withMeasurements.filter(model =>
            Number.isFinite(measured.get(model.modelId).averageTurnSeconds)).length >= 2;
          const views = canShowTime ? [["cost", "Cost"], ["time", "Time"]] : [["cost", "Cost"]];
          for (const [kind, label] of views) {
            const control = element("button", { type: "button", role: "tab", id: "frontier-tab-" + kind,
              "aria-controls": "frontier-panel-" + kind, "aria-selected": "false", tabindex: "-1" }, label);
            const panel = element("div", { role: "tabpanel", id: "frontier-panel-" + kind,
              "aria-labelledby": control.id, hidden: "" });
            panels.set(kind, { control, panel });
            metrics.append(control);
            control.addEventListener("click", () => {
              preferredMetric = kind;
              show(kind);
            });
            control.addEventListener("keydown", event => {
              const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
              if (!keys.includes(event.key)) return;
              event.preventDefault();
              const index = views.findIndex(([id]) => id === kind);
              const next = event.key === "Home" ? 0 : event.key === "End" ? views.length - 1
                : (index + (event.key === "ArrowLeft" ? -1 : 1) + views.length) % views.length;
              const tab = panels.get(views[next][0]).control;
              tab.click();
              tab.focus();
            });
          }
          function show(kind) {
            for (const [id, { control, panel }] of panels) {
              control.setAttribute("aria-selected", String(kind === id));
              control.tabIndex = kind === id ? 0 : -1;
              panel.hidden = kind !== id;
            }
            const { panel } = panels.get(kind);
            if (!panel.firstChild) panel.append(frontierChart(entries, measured, colors, kind, playUnit, lifetime));
          }
          content.replaceChildren(...[...panels.values()].map(({ panel }) => panel));
          show(panels.has(preferredMetric) ? preferredMetric : "cost");
        } else {
          content.replaceChildren(ratingSnapshot(entries, colors, lifetime));
        }
        if (pilot?.fallbackTurns) chart.title = integer.format(pilot.fallbackTurns) + " of " +
          integer.format(pilot.decisions) + " decisions used a reference move after a gateway failure";
        sections = [standings(entries, colors), ratingChart(entries, history, colors, lifetime)];
        main.append(...sections);
      } else {
        content.replaceChildren(element("div", { class: "model-chart-state" },
          element("strong", {}, "No benchmark " + playUnit + "s yet"),
          element("p", {}, "Ratings appear once a benchmark for this format is published."),
          mode !== "quick" ? element("a", { href: "/leaderboard" }, "View 4-player standings") : ""));
      }
      status.textContent = formats[mode] + " ratings loaded.";
    } catch {
      if (requestNumber !== update) return;
      clearView();
      const retry = element("button", { type: "button" }, "Retry");
      retry.addEventListener("click", () => { void load(mode); });
      content.replaceChildren(element("div", { class: "model-chart-state", role: "status" },
        element("strong", {}, "Ratings couldn’t load"), retry));
      status.textContent = "";
    } finally {
      if (requestNumber === update) content.removeAttribute("aria-busy");
    }
  }
  await load(modeFromUrl());
}
