// The Ear condom's graph in the hub: how loud the stream was over the last seconds, the limit as a line across it,
// and what went over it (what the limiter turned down) in the accent colour. Drawn on a canvas that's sized from the
// space it has, at the screen's own pixel density.
"use strict";

const GuardGraph = (() => {
  const SPAN_MS = 8000; // the seconds shown, newest at the right
  const TOP_DB = 0;
  const BOTTOM_DB = -60;
  const KEPT = 400; // levels kept (20 a second: more than SPAN_MS of them)

  // Where a level sits, top (0) to bottom (height).
  function yOf(db, height) {
    const clamped = Math.min(TOP_DB, Math.max(BOTTOM_DB, db));
    return ((TOP_DB - clamped) / (TOP_DB - BOTTOM_DB)) * height;
  }

  // The levels within the span as points [x, y], oldest first; the newest at the right edge.
  function points(levels, now, width, height) {
    const out = [];
    for (const { t, level } of levels) {
      const x = width - ((now - t) / SPAN_MS) * width;
      if (x >= -width / 20) out.push([x, yOf(level, height)]);
    }
    return out;
  }

  class Graph {
    constructor(canvas) {
      this.canvas = canvas;
      this.levels = []; // {t (performance.now() when it came), level (dB)}
      this.limitDb = -20;
      this.colors = null;
    }

    add(level, t) {
      this.levels.push({ t, level });
      if (this.levels.length > KEPT) this.levels.splice(0, this.levels.length - KEPT);
    }

    clear() { this.levels = []; }

    draw(now) {
      const canvas = this.canvas;
      const ratio = window.devicePixelRatio || 1;
      const width = Math.max(1, Math.round(canvas.clientWidth * ratio));
      const height = Math.max(1, Math.round(canvas.clientHeight * ratio));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      if (!this.colors) {
        const style = getComputedStyle(canvas);
        this.colors = { level: style.getPropertyValue("--graph-level").trim() || "#5c5c66",
          over: style.getPropertyValue("--accent").trim() || "#9146ff",
          line: style.getPropertyValue("--text").trim() || "#efeff1" };
      }
      const g = canvas.getContext("2d");
      g.clearRect(0, 0, width, height);
      const limitY = yOf(this.limitDb, height);
      const shown = points(this.levels, now, width, height);
      if (shown.length > 1) {
        const area = new Path2D();
        area.moveTo(shown[0][0], height);
        for (const [x, y] of shown) area.lineTo(x, y);
        area.lineTo(shown[shown.length - 1][0], height);
        area.closePath();
        // under the limit, as it was heard; over it, what the limiter took off
        for (const [color, top, bottom] of [[this.colors.level, limitY, height], [this.colors.over, 0, limitY]]) {
          g.save();
          g.beginPath();
          g.rect(0, top, width, bottom - top);
          g.clip();
          g.fillStyle = color;
          g.fill(area);
          g.restore();
        }
      }
      // (the line wholly inside the graph, at the top and bottom too; light, to stand out from the purple)
      const thick = Math.max(1, Math.round(1.5 * ratio));
      g.fillStyle = this.colors.line;
      g.fillRect(0, Math.min(height - thick, Math.max(0, Math.round(limitY - thick / 2))), width, thick);
    }
  }

  return { Graph, points, yOf, SPAN_MS, TOP_DB, BOTTOM_DB };
})();

if (typeof module !== "undefined") module.exports = GuardGraph;
