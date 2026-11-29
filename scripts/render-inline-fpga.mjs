#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ELK from 'elkjs/lib/elk.bundled.js';
import { build as viteBuild } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(REPO_ROOT, 'node_modules', '.cache', 'fpgagent-inline');
const IIFE_PATH = path.join(CACHE_DIR, 'engine.iife.js');
const ESM_PATH = path.join(CACHE_DIR, 'engine.mjs');

function parseArgs(argv) {
  const opts = {
    file: null,
    code: null,
    vectors: null,
    title: null,
    subtitle: null,
    speed: null,
    out: null,
    checkOnly: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--file' || arg === '-f') opts.file = argv[++i];
    else if (arg === '--code' || arg === '-c') opts.code = argv[++i];
    else if (arg === '--vectors' || arg === '-v') opts.vectors = argv[++i];
    else if (arg === '--title' || arg === '-t') opts.title = argv[++i];
    else if (arg === '--subtitle' || arg === '-s') opts.subtitle = argv[++i];
    else if (arg === '--speed') opts.speed = argv[++i];
    else if (arg === '--out' || arg === '-o') opts.out = argv[++i];
    else if (arg === '--check-only') opts.checkOnly = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/render-inline-fpga.mjs --file <top.v> --out <viz.html> [--title <name>] [--subtitle <hint>] [--vectors <tests.json>] [--speed slow|normal|fast|turbo] [--check-only] [--json]',
      );
      process.exit(0);
    }
  }
  return opts;
}

function newestSourceMtime() {
  const dirs = [
    path.join(REPO_ROOT, 'src', 'engine'),
    path.join(REPO_ROOT, 'src', 'inline'),
  ];
  const files = [
    path.join(REPO_ROOT, 'src', 'types', 'contracts.ts'),
    path.join(REPO_ROOT, 'src', 'services', 'oledGlyphs.ts'),
  ];
  let latest = 0;
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith('.ts')) files.push(path.join(dir, name));
    }
  }
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const mtime = fs.statSync(file).mtimeMs;
    if (mtime > latest) latest = mtime;
  }
  return latest;
}

async function ensureEngineBundle() {
  const latestSrc = newestSourceMtime();
  const hasCache = fs.existsSync(IIFE_PATH) && fs.existsSync(ESM_PATH);
  if (hasCache) {
    const iifeMtime = fs.statSync(IIFE_PATH).mtimeMs;
    const esmMtime = fs.statSync(ESM_PATH).mtimeMs;
    if (iifeMtime >= latestSrc && esmMtime >= latestSrc) {
      return;
    }
  }
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const entry = path.join(REPO_ROOT, 'src', 'inline', 'engineEntry.ts');
  await viteBuild({
    root: REPO_ROOT,
    configFile: false,
    logLevel: 'silent',
    build: {
      outDir: CACHE_DIR,
      emptyOutDir: true,
      minify: true,
      sourcemap: false,
      lib: {
        entry,
        name: 'FPGAgentInlineEngine',
        formats: ['iife', 'es'],
        fileName: (fmt) => (fmt === 'iife' ? 'engine.iife.js' : 'engine.mjs'),
      },
    },
  });
}

function netId(edge) {
  return JSON.stringify([edge.from, edge.fromPin ?? '']);
}

function buildElkInput(netlist) {
  const topologyNodes = [...netlist.nodes]
    .map(({ id, label, kind, width, level, operator }) => ({
      id,
      label,
      kind,
      width,
      level,
      operator,
    }))
    .sort((a, b) => a.level - b.level);
  const topologyEdges = netlist.edges.map(
    ({ id, from, to, signalName, width, fromPin, toPin, activeLow }) => ({
      id,
      from,
      to,
      signalName,
      width,
      fromPin,
      toPin,
      activeLow,
    }),
  );

  const nodeById = new Map(topologyNodes.map((n) => [n.id, n]));
  const groups = new Map();
  const inputs = new Map();
  const outputs = new Map();
  const edgePorts = new Map();

  for (const edge of topologyEdges) {
    if (!nodeById.has(edge.from) || !nodeById.has(edge.to)) continue;
    const group = netId(edge);
    if (!groups.has(group)) {
      groups.set(group, []);
      const sources = outputs.get(edge.from) ?? [];
      sources.push(group);
      outputs.set(edge.from, sources);
    }
    groups.get(group).push(edge);
    const targets = inputs.get(edge.to) ?? [];
    targets.push(edge);
    inputs.set(edge.to, targets);
    edgePorts.set(edge.id, { from: `out:${group}`, to: `in:${edge.id}` });
  }

  const nodes = topologyNodes.map((node) => {
    const incoming = inputs.get(node.id) ?? [];
    const outgoing = (outputs.get(node.id) ?? []).sort((a, b) =>
      (groups.get(b)?.[0].fromPin ?? '').localeCompare(
        groups.get(a)?.[0].fromPin ?? '',
        undefined,
        { numeric: true },
      ),
    );
    const select = node.kind === 'MUX' ? incoming.find((e) => e.toPin === 'S') : undefined;
    const west = incoming.filter((e) => e !== select);
    const terminal = node.kind === 'INPUT' || node.kind === 'OUTPUT' || node.kind === 'CONST';
    const primitive = ['AND', 'OR', 'XOR', 'NOT'].includes(node.kind);
    const bodyHeight = Math.max(
      terminal ? 28 : 34,
      14 * (Math.max(west.length, outgoing.length) + 1),
    );
    const width = primitive
      ? 64
      : Math.min(154, Math.max(terminal ? 82 : 90, node.label.length * 7 + 20));
    const height = bodyHeight + (select ? 37 : 28);
    const pins = [
      ...west.map((edge, index) => ({
        id: `in:${edge.id}`,
        side: 'WEST',
        x: 0,
        y: 8 + (bodyHeight * (index + 1)) / (west.length + 1),
        label: primitive ? undefined : edge.toPin,
        clock: edge.toPin === 'CLK',
        activeLow: edge.activeLow,
      })),
      ...outgoing.map((group, index) => ({
        id: `out:${group}`,
        side: 'EAST',
        x: width,
        y: 8 + (bodyHeight * (index + 1)) / (outgoing.length + 1),
        label: node.kind === 'DFF' ? 'Q' : groups.get(group)?.[0].fromPin,
      })),
    ];
    if (select) {
      pins.push({ id: `in:${select.id}`, side: 'SOUTH', x: width / 2, y: height, label: 'S' });
    }
    return { ...node, width, height, bodyHeight, pins, x: 0, y: 0 };
  });

  const graph = {
    id: 'schematic',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.padding': '[top=20,left=20,bottom=20,right=20]',
      'elk.spacing.nodeNode': '18',
      'elk.layered.spacing.nodeNodeBetweenLayers': '38',
      'elk.layered.spacing.edgeEdgeBetweenLayers': '10',
      'elk.layered.spacing.edgeNodeBetweenLayers': '12',
      'elk.separateConnectedComponents': 'false',
      'elk.layered.feedbackEdges': 'true',
    },
    children: nodes.map((node) => ({
      id: `gate:${node.id}`,
      width: node.width,
      height: node.height,
      layoutOptions: {
        'elk.portConstraints': 'FIXED_POS',
        ...(node.kind === 'INPUT' ? { 'elk.layered.layering.layerConstraint': 'FIRST' } : {}),
        ...(node.kind === 'OUTPUT' ? { 'elk.layered.layering.layerConstraint': 'LAST' } : {}),
      },
      ports: node.pins.map((pin) => ({
        id: pin.id,
        x: pin.x,
        y: pin.y,
        width: 0,
        height: 0,
        layoutOptions: { 'elk.port.side': pin.side },
      })),
    })),
    edges: [...edgePorts].map(([id, ports]) => ({
      id: `wire:${id}`,
      sources: [ports.from],
      targets: [ports.to],
    })),
  };

  return { graph, groups, nodes, nodeById };
}

function buildWirePath(routes) {
  const spans = new Map();
  const paths = [];
  const snap = ({ x, y }) => ({ x: Number(x.toFixed(2)), y: Number(y.toFixed(2)) });

  for (const route of routes) {
    for (const section of route.sections ?? []) {
      const points = [section.startPoint, ...(section.bendPoints ?? []), section.endPoint].map(
        snap,
      );
      for (let i = 1; i < points.length; i++) {
        const first = points[i - 1];
        const last = points[i];
        if (first.x === last.x && first.y === last.y) continue;
        if (first.x !== last.x && first.y !== last.y) {
          paths.push(`M ${first.x} ${first.y} L ${last.x} ${last.y}`);
          continue;
        }
        const horizontal = first.y === last.y;
        const fixed = horizontal ? first.y : first.x;
        const a = horizontal ? first.x : first.y;
        const b = horizontal ? last.x : last.y;
        const key = `${horizontal}:${fixed}`;
        const span = spans.get(key) ?? { horizontal, fixed, ranges: [] };
        span.ranges.push([Math.min(a, b), Math.max(a, b)]);
        spans.set(key, span);
      }
    }
  }

  for (const { horizontal, fixed, ranges } of spans.values()) {
    const [first, ...rest] = ranges.sort((a, b) => a[0] - b[0]);
    let [start, end] = first;
    const append = () => {
      paths.push(horizontal ? `M ${start} ${fixed} H ${end}` : `M ${fixed} ${start} V ${end}`);
    };
    for (const [left, right] of rest) {
      if (left <= end) end = Math.max(end, right);
      else {
        append();
        [start, end] = [left, right];
      }
    }
    append();
  }
  return paths.join(' ');
}

async function computeSchematicLayout(netlist) {
  if (!netlist?.nodes?.length) {
    return { width: 400, height: 180, nodes: [], wires: [] };
  }
  const { graph, groups, nodes, nodeById } = buildElkInput(netlist);
  const elk = new ELK();
  const arranged = await elk.layout(graph);
  const positions = new Map((arranged.children ?? []).map((n) => [n.id, n]));
  const edges = new Map((arranged.edges ?? []).map((e) => [e.id, e]));
  return {
    width: Math.ceil(arranged.width ?? 1),
    height: Math.ceil(arranged.height ?? 1),
    nodes: nodes.map((node) => {
      const placed = positions.get(`gate:${node.id}`);
      return {
        ...node,
        x: Number((placed?.x ?? 0).toFixed(2)),
        y: Number((placed?.y ?? 0).toFixed(2)),
      };
    }),
    wires: [...groups].map(([id, group]) => {
      const routes = group.flatMap((edge) => edges.get(`wire:${edge.id}`) ?? []);
      const points = routes.flatMap((route) => route.junctionPoints ?? []);
      const junctions = [
        ...new Map(
          points.map((pt) => [
            `${pt.x},${pt.y}`,
            { x: Number(pt.x.toFixed(2)), y: Number(pt.y.toFixed(2)) },
          ]),
        ).values(),
      ];
      return {
        id,
        edgeIds: group.map((e) => e.id),
        width: group[0].width ?? nodeById.get(group[0].from)?.width ?? 1,
        path: buildWirePath(routes),
        junctions,
      };
    }),
  };
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeInlineJson(value) {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

function buildHtmlFragment({
  rootId,
  title,
  subtitle,
  code,
  layout,
  usesScreen,
  defaultSpeed,
  selfTestSummary,
  engineIifeSource,
}) {
  const safeEngineCode = engineIifeSource.replaceAll('</script', '<\\/script');
  const payload = safeInlineJson({
    code,
    layout,
    usesScreen,
    defaultSpeed,
  });

  const badgeHtml = selfTestSummary
    ? `<span class="fpga-pill ${selfTestSummary.passed ? 'ok' : 'fail'}">${
        selfTestSummary.passed ? '自测通过' : '自测异常'
      } ${selfTestSummary.passedChecks}/${selfTestSummary.totalChecks}</span>`
    : `<span class="fpga-pill ok">${layout.nodes.length} 节点 · ${layout.wires.length} 连线</span>`;

  const screenSwitchHtml = usesScreen
    ? `<div class="fpga-view-tabs" role="tablist" aria-label="视图切换">
        <button type="button" class="fpga-tab active" data-view="screen" role="tab" aria-selected="true">256色 OLED</button>
        <button type="button" class="fpga-tab" data-view="gate" role="tab" aria-selected="false">门电路图</button>
      </div>`
    : '';

  const oledPanelHtml = usesScreen
    ? `<div class="fpga-oled-panel" data-panel="screen">
        <div class="fpga-oled-bezel">
          <canvas class="fpga-oled-canvas" width="512" height="256" aria-label="16x8 256色 OLED 屏幕"></canvas>
        </div>
        <div class="fpga-dpad-row">
          <div class="fpga-dpad" role="group" aria-label="方向按键">
            <button type="button" class="fpga-key fpga-dpad-up" data-key="0">↑ <kbd>W</kbd></button>
            <button type="button" class="fpga-key fpga-dpad-left" data-key="2">← <kbd>A</kbd></button>
            <button type="button" class="fpga-key fpga-dpad-down" data-key="1">↓ <kbd>S</kbd></button>
            <button type="button" class="fpga-key fpga-dpad-right" data-key="3">→ <kbd>D</kbd></button>
          </div>
          <button type="button" class="fpga-key fpga-rst-btn" data-rst="1">RST <kbd>R</kbd></button>
        </div>
      </div>`
    : '';

  const speedButtons = usesScreen
    ? `<button type="button" class="fpga-spd" data-speed="slow">0.2×</button>
       <button type="button" class="fpga-spd" data-speed="normal">实时</button>
       <button type="button" class="fpga-spd" data-speed="fast">高速</button>
       <button type="button" class="fpga-spd" data-speed="turbo">1 kHz</button>`
    : `<button type="button" class="fpga-spd" data-speed="slow">慢速</button>
       <button type="button" class="fpga-spd" data-speed="normal">实时</button>
       <button type="button" class="fpga-spd" data-speed="fast">高速</button>`;

  return `<div id="${rootId}" class="fpga-root" tabindex="-1">
<style>
#${rootId} {
  --fg: var(--seed-fg, light-dark(#1a1f1b, #e8efe6));
  --muted: var(--seed-muted, light-dark(#566057, #96a496));
  --line: var(--border-standard, light-dark(#d8dfd6, #2b332c));
  --line-soft: var(--border-subtle, light-dark(#e6ece4, #222923));
  --panel: var(--card-bg, light-dark(#ffffff, #151916));
  --inset: var(--inset-bg, light-dark(#f4f7f2, #0f1310));
  --fill: var(--fill-1, light-dark(#eef3ec, #1d231e));
  --fill-hover: var(--fill-2, light-dark(#e4ece1, #262e27));
  --accent: light-dark(#568d00, #76b900);
  --accent-bright: light-dark(#64a300, #88d400);
  --accent-tint: light-dark(rgba(100, 163, 0, 0.13), rgba(118, 185, 0, 0.18));
  --accent-border: light-dark(rgba(86, 141, 0, 0.38), rgba(118, 185, 0, 0.45));
  --wire-low: light-dark(#98a69a, #49564b);
  --gate-stroke: light-dark(#4e5c50, #7e8f80);
  --gate-bg: light-dark(#ffffff, #1b211c);
  --board-bg: light-dark(#181d19, #101411);
  --board-sub: light-dark(#222923, #171c18);
  --board-line: light-dark(#303931, #273028);
  --board-fg: #e7efe5;
  --board-muted: #93a394;
  --mono: var(--font-code, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  --sans: var(--font-sans, system-ui, -apple-system, 'Segoe UI', sans-serif);
  font-family: var(--sans);
  font-size: 13px;
  color: var(--fg);
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 12px;
  overflow: hidden;
  box-sizing: border-box;
}
#${rootId} *, #${rootId} *::before, #${rootId} *::after { box-sizing: border-box; }
#${rootId} .fpga-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--line-soft);
  background: var(--panel);
}
#${rootId} .fpga-title-group {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
  min-width: 0;
}
#${rootId} .fpga-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: var(--accent);
  flex: 0 0 auto;
}
#${rootId} .fpga-title {
  margin: 0;
  font-size: 13px;
  font-weight: 500;
  color: var(--fg);
}
#${rootId} .fpga-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 999px;
  font-family: var(--mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  border: 1px solid var(--accent-border);
  background: var(--accent-tint);
  color: var(--accent);
}
#${rootId} .fpga-pill.fail {
  border-color: rgba(220, 62, 62, 0.45);
  background: rgba(220, 62, 62, 0.12);
  color: light-dark(#b92525, #ff7b7b);
}
#${rootId} .fpga-clock-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
#${rootId} .fpga-seg-group {
  display: inline-flex;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--inset);
  padding: 2px;
  gap: 2px;
}
#${rootId} .fpga-btn, #${rootId} .fpga-spd, #${rootId} .fpga-tab {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted);
  font-family: var(--sans);
  font-size: 12px;
  font-weight: 500;
  padding: 4px 8px;
  min-height: 28px;
  border-radius: 5px;
  cursor: pointer;
  line-height: 1;
  transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
}
#${rootId} .fpga-btn {
  border-color: var(--line);
  background: var(--fill);
  color: var(--fg);
  border-radius: 7px;
}
#${rootId} .fpga-btn:hover, #${rootId} .fpga-spd:hover, #${rootId} .fpga-tab:hover {
  background: var(--fill-hover);
  color: var(--fg);
}
#${rootId} .fpga-btn.active, #${rootId} .fpga-spd.active, #${rootId} .fpga-tab.active {
  background: var(--accent-tint);
  border-color: var(--accent-border);
  color: var(--accent);
}
#${rootId} .fpga-clk-readout {
  font-family: var(--mono);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
  padding: 0 4px;
}
#${rootId} .fpga-stage-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 7px 12px;
  background: var(--inset);
  border-bottom: 1px solid var(--line-soft);
}
#${rootId} .fpga-stage-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--muted);
}
#${rootId} .fpga-view-tabs {
  display: inline-flex;
  gap: 3px;
  padding: 2px;
  border-radius: 7px;
  border: 1px solid var(--line);
  background: var(--panel);
}
#${rootId} .fpga-zoom-bar {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
#${rootId} .fpga-zoom-val {
  font-family: var(--mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
  min-width: 36px;
  text-align: center;
}
#${rootId} .fpga-gate-panel[hidden], #${rootId} .fpga-oled-panel[hidden] {
  display: none;
}
#${rootId} .fpga-viewport {
  position: relative;
  height: 292px;
  width: 100%;
  overflow: hidden;
  cursor: grab;
  user-select: none;
  touch-action: none;
  background-color: var(--inset);
  background-image: radial-gradient(circle, var(--line) 1px, transparent 1px);
  background-size: 18px 18px;
}
#${rootId} .fpga-viewport.dragging { cursor: grabbing; }
#${rootId} .fpga-world {
  position: absolute;
  inset: 0;
  transform-origin: center center;
}
#${rootId} .fpga-svg {
  position: absolute;
  top: 50%;
  left: 50%;
  max-width: none;
  transform: translate(-50%, -50%);
}
#${rootId} .gate-wire, #${rootId} .gate-lead, #${rootId} .gate-detail {
  fill: none;
  stroke-linecap: round;
  stroke-linejoin: round;
}
#${rootId} .gate-wire { stroke: var(--wire-low); stroke-width: 1.5; }
#${rootId} .gate-bus { stroke-width: 2.3; }
#${rootId} .wire-high .gate-wire { stroke: var(--accent); }
#${rootId} .gate-junction { fill: var(--wire-low); }
#${rootId} .wire-high .gate-junction { fill: var(--accent); }
#${rootId} .wire-pulse {
  stroke: var(--accent-bright);
  stroke-width: 2.6;
  stroke-dasharray: 5 9;
  opacity: 0;
  pointer-events: none;
}
#${rootId} .wire-high.wire-changed .wire-pulse {
  opacity: 0.92;
  animation: fpgaPulse-${rootId} 540ms linear infinite;
}
@keyframes fpgaPulse-${rootId} {
  from { stroke-dashoffset: 14; }
  to { stroke-dashoffset: 0; }
}
@media (prefers-reduced-motion: reduce) {
  #${rootId} .wire-high.wire-changed .wire-pulse { animation: none; opacity: 0.65; }
}
#${rootId} .gate-body { stroke: var(--gate-stroke); stroke-width: 1.5; fill: var(--gate-bg); }
#${rootId} .gate-lead, #${rootId} .gate-detail { stroke: var(--gate-stroke); stroke-width: 1.45; }
#${rootId} .gate-node.high .gate-body { fill: var(--accent-tint); stroke: var(--accent); }
#${rootId} .gate-node.high .gate-detail { stroke: var(--accent); }
#${rootId} .gate-node text { font-family: var(--mono); }
#${rootId} .gate-name { fill: var(--fg); font-size: 11.5px; font-weight: 500; }
#${rootId} .gate-operator { fill: var(--fg); font-size: 13px; font-weight: 500; }
#${rootId} .gate-pin-label { fill: var(--muted); font-size: 9px; }
#${rootId} .gate-value { fill: var(--accent); font-size: 11.5px; font-weight: 500; }
#${rootId} .fpga-narration {
  padding: 6px 12px;
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--muted);
  background: var(--panel);
  border-top: 1px solid var(--line-soft);
  border-bottom: 1px solid var(--line-soft);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#${rootId} .fpga-oled-panel {
  padding: 12px;
  background: var(--inset);
  border-bottom: 1px solid var(--line-soft);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}
#${rootId} .fpga-oled-bezel {
  width: 100%;
  max-width: 512px;
  padding: 8px;
  border-radius: 10px;
  background: #060907;
  border: 1px solid var(--board-line);
}
#${rootId} .fpga-oled-canvas {
  display: block;
  width: 100%;
  height: auto;
  image-rendering: pixelated;
  border-radius: 4px;
}
#${rootId} .fpga-dpad-row {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 14px;
  flex-wrap: wrap;
}
#${rootId} .fpga-dpad {
  display: grid;
  grid-template-columns: repeat(3, 62px);
  grid-template-rows: repeat(2, 34px);
  gap: 5px;
}
#${rootId} .fpga-dpad-up { grid-column: 2; grid-row: 1; }
#${rootId} .fpga-dpad-left { grid-column: 1; grid-row: 2; }
#${rootId} .fpga-dpad-down { grid-column: 2; grid-row: 2; }
#${rootId} .fpga-dpad-right { grid-column: 3; grid-row: 2; }
#${rootId} .fpga-board-wrap {
  padding: 12px;
  background: var(--panel);
}
#${rootId} .fpga-board-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 8px;
}
#${rootId} .fpga-board-title {
  font-size: 12px;
  font-weight: 500;
  color: var(--fg);
}
#${rootId} .fpga-board-hint {
  font-size: 11.5px;
  color: var(--muted);
}
#${rootId} .fpga-board {
  background: var(--board-bg);
  color: var(--board-fg);
  border: 1px solid var(--board-line);
  border-radius: 10px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 11px;
}
#${rootId} .fpga-display-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
#${rootId} .fpga-traffic {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 999px;
  background: var(--board-sub);
  border: 1px solid var(--board-line);
}
#${rootId} .fpga-lamp {
  width: 14px;
  height: 14px;
  border-radius: 999px;
  display: inline-block;
  border: 1px solid rgba(255, 255, 255, 0.08);
  transition: background 120ms ease, box-shadow 120ms ease;
}
#${rootId} .fpga-lamp.red { background: #3b1414; }
#${rootId} .fpga-lamp.yellow { background: #3d2c0a; }
#${rootId} .fpga-lamp.green { background: #192b08; }
#${rootId} .fpga-lamp.red[data-on="true"] { background: #ee2b2b; box-shadow: 0 0 9px rgba(238, 43, 43, 0.8); }
#${rootId} .fpga-lamp.yellow[data-on="true"] { background: #f2a200; box-shadow: 0 0 9px rgba(242, 162, 0, 0.8); }
#${rootId} .fpga-lamp.green[data-on="true"] { background: #76b900; box-shadow: 0 0 9px rgba(118, 185, 0, 0.85); }
#${rootId} .fpga-seg {
  font-family: var(--mono);
  font-size: 20px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.14em;
  padding: 4px 12px 4px 14px;
  border-radius: 7px;
  background: #070b06;
  border: 1px solid var(--board-line);
  color: #8ee018;
  text-shadow: 0 0 8px rgba(118, 185, 0, 0.45);
}
#${rootId} .fpga-keybank {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 6px;
}
#${rootId} .fpga-key {
  appearance: none;
  border: 1px solid var(--board-line);
  background: var(--board-sub);
  color: var(--board-fg);
  border-radius: 7px;
  padding: 6px 4px;
  min-height: 34px;
  font-family: var(--mono);
  font-size: 11.5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  cursor: pointer;
  user-select: none;
  transition: background 90ms ease, border-color 90ms ease, transform 90ms ease;
}
#${rootId} .fpga-key:hover { border-color: #4b5c4d; }
#${rootId} .fpga-key[data-pressed="true"] {
  background: rgba(118, 185, 0, 0.24);
  border-color: #76b900;
  color: #b8f24d;
  transform: translateY(1px);
}
#${rootId} .fpga-key kbd {
  font-family: var(--mono);
  font-size: 10px;
  padding: 1px 4px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.08);
  color: var(--board-muted);
}
#${rootId} .fpga-io-grid {
  display: grid;
  grid-template-columns: 56px repeat(8, minmax(0, 1fr));
  gap: 6px 5px;
  align-items: center;
}
#${rootId} .fpga-io-label {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--board-muted);
}
#${rootId} .fpga-led-cell {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
}
#${rootId} .fpga-led {
  width: 12px;
  height: 12px;
  border-radius: 999px;
  background: #232c24;
  border: 1px solid #354036;
  transition: background 100ms ease, box-shadow 100ms ease;
}
#${rootId} .fpga-led[data-on="true"] {
  background: #84d600;
  border-color: #a6f22b;
  box-shadow: 0 0 8px rgba(132, 214, 0, 0.8);
}
#${rootId} .fpga-bit-idx {
  font-family: var(--mono);
  font-size: 10px;
  color: var(--board-muted);
}
#${rootId} .fpga-sw {
  appearance: none;
  width: 100%;
  height: 30px;
  border-radius: 6px;
  border: 1px solid var(--board-line);
  background: var(--board-sub);
  color: var(--board-muted);
  font-family: var(--mono);
  font-size: 11px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: background 100ms ease, border-color 100ms ease, color 100ms ease;
}
#${rootId} .fpga-sw[aria-pressed="true"] {
  background: rgba(118, 185, 0, 0.24);
  border-color: #76b900;
  color: #c2f55d;
}
@media (max-width: 440px) {
  #${rootId} .fpga-viewport { height: 236px; }
  #${rootId} .fpga-keybank { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  #${rootId} .fpga-io-grid { grid-template-columns: 44px repeat(8, minmax(0, 1fr)); gap: 5px 3px; }
  #${rootId} .fpga-key kbd { display: none; }
}
</style>

<div class="fpga-head">
  <div class="fpga-title-group">
    <span class="fpga-dot" aria-hidden="true"></span>
    <h2 class="fpga-title">${escapeHtml(title)}</h2>
    ${badgeHtml}
  </div>
  <div class="fpga-clock-bar">
    <button type="button" class="fpga-btn active" data-action="toggle-run">暂停</button>
    <button type="button" class="fpga-btn" data-action="step">单步</button>
    <div class="fpga-seg-group" role="group" aria-label="仿真时钟频率">
      ${speedButtons}
    </div>
    <span class="fpga-clk-readout">CLK ↑ 0</span>
  </div>
</div>

<div class="fpga-stage-bar">
  <span class="fpga-stage-label">${usesScreen ? '门级原理图与 256 色 OLED' : '门级原理图（拖动平移 · 按钮缩放）'}</span>
  ${screenSwitchHtml}
  <div class="fpga-zoom-bar" role="group" aria-label="画布缩放">
    <button type="button" class="fpga-btn" data-action="zoom-out" aria-label="缩小">−</button>
    <span class="fpga-zoom-val">100%</span>
    <button type="button" class="fpga-btn" data-action="zoom-in" aria-label="放大">+</button>
    <button type="button" class="fpga-btn" data-action="zoom-fit">适应</button>
  </div>
</div>

${oledPanelHtml}

<div class="fpga-gate-panel" data-panel="gate"${usesScreen ? ' hidden' : ''}>
  <div class="fpga-viewport" role="region" aria-label="门级原理图画布">
    <div class="fpga-world">
      <svg class="fpga-svg" role="img" aria-label="电路门级网表"></svg>
    </div>
  </div>
  <div class="fpga-narration" aria-live="polite">正在初始化门级网表…</div>
</div>

<div class="fpga-board-wrap">
  <div class="fpga-board-head">
    <span class="fpga-board-title">虚拟 FPGA 开发板</span>
    <span class="fpga-board-hint">${escapeHtml(subtitle || '点击按键 (1–4 / R) 或拨动 SW[7:0] 观察门电路实时响应')}</span>
  </div>
  <div class="fpga-board">
    <div class="fpga-display-row">
      <div class="fpga-traffic" aria-label="交通信号灯">
        <span class="fpga-lamp red" data-lamp="2" data-on="false" title="红灯 traffic[2]"></span>
        <span class="fpga-lamp yellow" data-lamp="1" data-on="false" title="黄灯 traffic[1]"></span>
        <span class="fpga-lamp green" data-lamp="0" data-on="false" title="绿灯 traffic[0]"></span>
      </div>
      <output class="fpga-seg" aria-label="四位数码管">0000</output>
    </div>

    <div class="fpga-keybank" role="group" aria-label="板卡按键">
      <button type="button" class="fpga-key" data-key="0">KEY0 <kbd>1</kbd></button>
      <button type="button" class="fpga-key" data-key="1">KEY1 <kbd>2</kbd></button>
      <button type="button" class="fpga-key" data-key="2">KEY2 <kbd>3</kbd></button>
      <button type="button" class="fpga-key" data-key="3">KEY3 <kbd>4</kbd></button>
      <button type="button" class="fpga-key" data-rst="1">RST <kbd>R</kbd></button>
    </div>

    <div class="fpga-io-grid">
      <span class="fpga-io-label">LED[7:0]</span>
      ${[7, 6, 5, 4, 3, 2, 1, 0]
        .map(
          (b) =>
            `<div class="fpga-led-cell"><span class="fpga-led" data-led="${b}" data-on="false"></span><span class="fpga-bit-idx">${b}</span></div>`,
        )
        .join('')}
      <span class="fpga-io-label">SW[7:0]</span>
      ${[7, 6, 5, 4, 3, 2, 1, 0]
        .map(
          (b) =>
            `<button type="button" class="fpga-sw" data-sw="${b}" aria-pressed="false" title="SW[${b}]">0</button>`,
        )
        .join('')}
    </div>
  </div>
</div>

<script>
${safeEngineCode}
(function () {
  var root = document.getElementById(${JSON.stringify(rootId)});
  if (!root || !window.FPGAgentInlineEngine) return;
  var E = window.FPGAgentInlineEngine;
  var DATA = ${payload};
  var NS = 'http://www.w3.org/2000/svg';

  var engine = E.createRtlEngine();
  var compiled = engine.compile(DATA.code);
  if (!compiled.ok) return;

  var inputs = { rst_n: 1, key: 0, sw: 0 };
  var heldKeys = 0;
  var latchedKeys = 0;
  var heldRst = false;
  var latchedRst = false;
  var running = true;
  var speed = DATA.defaultSpeed || (DATA.usesScreen ? 'turbo' : 'normal');
  var timerId = null;
  var rafId = null;
  var lastRes = null;
  var activeView = DATA.usesScreen ? 'screen' : 'gate';

  var clkEl = root.querySelector('.fpga-clk-readout');
  var toggleBtn = root.querySelector('[data-action="toggle-run"]');
  var stepBtn = root.querySelector('[data-action="step"]');
  var segEl = root.querySelector('.fpga-seg');
  var narrationEl = root.querySelector('.fpga-narration');
  var svgEl = root.querySelector('.fpga-svg');
  var viewportEl = root.querySelector('.fpga-viewport');
  var worldEl = root.querySelector('.fpga-world');
  var zoomValEl = root.querySelector('.fpga-zoom-val');
  var zoomBarEl = root.querySelector('.fpga-zoom-bar');
  var oledCanvas = root.querySelector('.fpga-oled-canvas');
  var oledCtx = oledCanvas ? oledCanvas.getContext('2d') : null;
  var oledSubstrate = null;

  var lampEls = [0, 1, 2].map(function (b) { return root.querySelector('[data-lamp="' + b + '"]'); });
  var ledEls = [0, 1, 2, 3, 4, 5, 6, 7].map(function (b) { return root.querySelector('[data-led="' + b + '"]'); });
  var swEls = [0, 1, 2, 3, 4, 5, 6, 7].map(function (b) { return root.querySelector('[data-sw="' + b + '"]'); });
  var spdBtns = Array.prototype.slice.call(root.querySelectorAll('.fpga-spd'));
  var tabBtns = Array.prototype.slice.call(root.querySelectorAll('.fpga-tab'));
  var keyBtns = Array.prototype.slice.call(root.querySelectorAll('[data-key]'));
  var rstBtns = Array.prototype.slice.call(root.querySelectorAll('[data-rst]'));

  var wireMap = new Map();
  var nodeMap = new Map();

  function svgTag(tag, attrs) {
    var el = document.createElementNS(NS, tag);
    if (attrs) {
      var keys = Object.keys(attrs);
      for (var i = 0; i < keys.length; i++) {
        el.setAttribute(keys[i], String(attrs[keys[i]]));
      }
    }
    return el;
  }

  function fmtVal(val, width) {
    return width <= 1 ? String(val) : '0x' + val.toString(16).toUpperCase();
  }

  function buildSchematicDom() {
    var layout = DATA.layout;
    svgEl.setAttribute('viewBox', '0 0 ' + layout.width + ' ' + layout.height);
    while (svgEl.firstChild) svgEl.removeChild(svgEl.firstChild);
    wireMap.clear();
    nodeMap.clear();

    for (var wi = 0; wi < layout.wires.length; wi++) {
      var wire = layout.wires[wi];
      var g = svgTag('g');
      var basePath = svgTag('path', {
        d: wire.path,
        class: wire.width > 1 ? 'gate-wire gate-bus' : 'gate-wire',
      });
      var titleEl = svgTag('title');
      basePath.appendChild(titleEl);
      g.appendChild(basePath);
      var pulsePath = svgTag('path', { d: wire.path, class: 'gate-wire wire-pulse' });
      g.appendChild(pulsePath);
      for (var ji = 0; ji < wire.junctions.length; ji++) {
        var pt = wire.junctions[ji];
        g.appendChild(svgTag('circle', {
          class: 'gate-junction',
          cx: pt.x,
          cy: pt.y,
          r: wire.width > 1 ? 3.2 : 2.6,
        }));
      }
      svgEl.appendChild(g);
      wireMap.set(wire.id, { g: g, titleEl: titleEl, wire: wire });
    }

    for (var ni = 0; ni < layout.nodes.length; ni++) {
      var node = layout.nodes[ni];
      var g = svgTag('g', {
        class: 'gate-node',
        transform: 'translate(' + node.x + ' ' + node.y + ')',
      });
      var titleEl = svgTag('title');
      titleEl.textContent = node.label;
      g.appendChild(titleEl);

      var left = 10;
      var right = node.width - 10;
      var top = 8;
      var bottom = top + node.bodyHeight;
      var center = top + node.bodyHeight / 2;
      var middle = node.width / 2;
      var curved = node.kind === 'OR' || node.kind === 'XOR';
      var bow = 21;
      var hasSelect = node.pins.some(function (p) { return p.side === 'SOUTH'; });

      for (var pi = 0; pi < node.pins.length; pi++) {
        var pin = node.pins[pi];
        var d;
        if (pin.side === 'SOUTH') d = 'M ' + pin.x + ' ' + pin.y + ' V ' + (bottom - 4);
        else if (pin.side === 'EAST') d = 'M ' + pin.x + ' ' + pin.y + ' H ' + right;
        else {
          var t = (pin.y - top) / node.bodyHeight;
          var contact = curved ? left + 2 * bow * t * (1 - t) : left;
          d = 'M ' + pin.x + ' ' + pin.y + ' H ' + contact;
        }
        g.appendChild(svgTag('path', { class: 'gate-lead', d: d }));
      }

      var valEl = null;
      if (node.kind === 'AND') {
        g.appendChild(svgTag('path', {
          class: 'gate-body',
          d: 'M ' + left + ' ' + top + ' H ' + middle + ' A ' + (right - middle) + ' ' + (node.bodyHeight / 2) + ' 0 0 1 ' + middle + ' ' + bottom + ' H ' + left + ' Z',
        }));
      } else if (node.kind === 'OR' || node.kind === 'XOR') {
        g.appendChild(svgTag('path', {
          class: 'gate-body',
          d: 'M ' + left + ' ' + top + ' Q ' + (right - 16) + ' ' + top + ' ' + right + ' ' + center + ' Q ' + (right - 16) + ' ' + bottom + ' ' + left + ' ' + bottom + ' Q ' + (left + bow) + ' ' + center + ' ' + left + ' ' + top + ' Z',
        }));
        if (node.kind === 'XOR') {
          g.appendChild(svgTag('path', {
            class: 'gate-detail',
            d: 'M ' + (left - 5) + ' ' + top + ' Q ' + (left + bow - 5) + ' ' + center + ' ' + (left - 5) + ' ' + bottom,
          }));
        }
      } else if (node.kind === 'NOT') {
        g.appendChild(svgTag('path', {
          class: 'gate-body',
          d: 'M ' + left + ' ' + top + ' L ' + (right - 8) + ' ' + center + ' L ' + left + ' ' + bottom + ' Z',
        }));
        g.appendChild(svgTag('circle', { class: 'gate-body', cx: right - 4, cy: center, r: 4 }));
      } else if (node.kind === 'MUX') {
        g.appendChild(svgTag('path', {
          class: 'gate-body',
          d: 'M ' + left + ' ' + top + ' L ' + right + ' ' + (top + 8) + ' V ' + (bottom - 8) + ' L ' + left + ' ' + bottom + ' Z',
        }));
        var muxTxt = svgTag('text', { class: 'gate-operator', x: middle, y: center, 'text-anchor': 'middle', 'dominant-baseline': 'central' });
        muxTxt.textContent = 'MUX';
        g.appendChild(muxTxt);
      } else if (node.kind === 'INPUT' || node.kind === 'OUTPUT' || node.kind === 'CONST') {
        g.appendChild(svgTag('path', {
          class: 'gate-body',
          d: node.kind === 'OUTPUT'
            ? 'M ' + left + ' ' + center + ' L ' + (left + 10) + ' ' + (center - 12) + ' H ' + right + ' V ' + (center + 12) + ' H ' + (left + 10) + ' Z'
            : 'M ' + left + ' ' + (center - 12) + ' H ' + (right - 10) + ' L ' + right + ' ' + center + ' L ' + (right - 10) + ' ' + (center + 12) + ' H ' + left + ' Z',
        }));
        valEl = svgTag('text', { class: 'gate-value', x: middle, y: center, 'text-anchor': 'middle', 'dominant-baseline': 'central' });
        valEl.textContent = node.kind === 'CONST' ? node.label : '0';
        g.appendChild(valEl);
      } else {
        g.appendChild(svgTag('rect', { class: 'gate-body', x: left, y: top, width: right - left, height: node.bodyHeight, rx: 2 }));
        var opTxt = svgTag('text', { class: 'gate-operator', x: middle, y: center, 'text-anchor': 'middle', 'dominant-baseline': 'central' });
        opTxt.textContent = node.operator || node.kind;
        g.appendChild(opTxt);
      }

      for (var pk = 0; pk < node.pins.length; pk++) {
        var p = node.pins[pk];
        if (p.clock) {
          g.appendChild(svgTag('path', { class: 'gate-detail', d: 'M ' + left + ' ' + (p.y - 4) + ' l 6 4 l -6 4' }));
        } else if (p.label) {
          var pTxt = svgTag('text', {
            class: 'gate-pin-label',
            x: p.side === 'SOUTH' ? middle : p.side === 'WEST' ? left + 4 : right - 4,
            y: p.side === 'SOUTH' ? bottom - 11 : p.y,
            'dominant-baseline': 'central',
            'text-anchor': p.side === 'SOUTH' ? 'middle' : p.side === 'WEST' ? 'start' : 'end',
          });
          pTxt.textContent = p.label;
          g.appendChild(pTxt);
        }
        if (p.activeLow) {
          g.appendChild(svgTag('circle', { class: 'gate-body', cx: left - 3.5, cy: p.y, r: 3.5 }));
        }
      }

      if (node.kind !== 'CONST') {
        var maxChars = Math.max(4, Math.floor(node.width / 6.3));
        var shortLabel = node.label.length > maxChars ? node.label.slice(0, maxChars - 1) + '…' : node.label;
        var nameTxt = svgTag('text', {
          class: 'gate-name',
          x: hasSelect ? middle + 10 : middle,
          y: hasSelect ? node.height - 20 : node.height - 6,
          'text-anchor': hasSelect ? 'start' : 'middle',
        });
        nameTxt.textContent = shortLabel;
        g.appendChild(nameTxt);
      }

      svgEl.appendChild(g);
      nodeMap.set(node.id, { g: g, valEl: valEl, titleEl: titleEl, node: node });
    }
  }

  var zoom = 100;
  var panX = 0;
  var panY = 0;
  var dragging = false;
  var dragStart = null;

  function applyCamera() {
    var rect = viewportEl.getBoundingClientRect();
    var vw = Math.max(200, rect.width - 20);
    var vh = Math.max(160, rect.height - 20);
    var baseScale = Math.min(vw / DATA.layout.width, vh / DATA.layout.height, 1.35);
    var scale = baseScale * (zoom / 100);
    svgEl.setAttribute('width', String(Math.max(1, DATA.layout.width * scale)));
    svgEl.setAttribute('height', String(Math.max(1, DATA.layout.height * scale)));
    worldEl.style.transform = 'translate(' + panX + 'px, ' + panY + 'px)';
    zoomValEl.textContent = Math.round(zoom) + '%';
  }

  function fitCamera() {
    zoom = 100;
    panX = 0;
    panY = 0;
    applyCamera();
  }

  viewportEl.addEventListener('pointerdown', function (ev) {
    if (ev.button !== 0) return;
    dragging = true;
    dragStart = { x: ev.clientX - panX, y: ev.clientY - panY };
    viewportEl.classList.add('dragging');
    viewportEl.setPointerCapture(ev.pointerId);
  });
  viewportEl.addEventListener('pointermove', function (ev) {
    if (!dragging || !dragStart) return;
    panX = ev.clientX - dragStart.x;
    panY = ev.clientY - dragStart.y;
    applyCamera();
  });
  function endDrag() {
    dragging = false;
    dragStart = null;
    viewportEl.classList.remove('dragging');
  }
  viewportEl.addEventListener('pointerup', endDrag);
  viewportEl.addEventListener('pointercancel', endDrag);

  root.querySelector('[data-action="zoom-out"]').addEventListener('click', function () {
    zoom = Math.max(60, zoom - 25);
    applyCamera();
  });
  root.querySelector('[data-action="zoom-in"]').addEventListener('click', function () {
    zoom = Math.min(350, zoom + 25);
    applyCamera();
  });
  root.querySelector('[data-action="zoom-fit"]').addEventListener('click', fitCamera);

  function renderOled(buffer) {
    if (!oledCtx || !buffer) return;
    if (!oledSubstrate) {
      oledSubstrate = document.createElement('canvas');
      oledSubstrate.width = 512;
      oledSubstrate.height = 256;
      var sctx = oledSubstrate.getContext('2d');
      sctx.fillStyle = '#060807';
      sctx.fillRect(0, 0, 512, 256);
      sctx.fillStyle = '#121814';
      for (var py = 0; py < 64; py++) {
        for (var px = 0; px < 128; px++) {
          sctx.fillRect(px * 4, py * 4, 3, 3);
        }
      }
    }
    oledCtx.drawImage(oledSubstrate, 0, 0);
    var qOffsets = [[0, 0], [4, 0], [0, 4], [4, 4]];
    for (var row = 0; row < E.BOARD_SCREEN_ROWS; row++) {
      for (var col = 0; col < E.BOARD_SCREEN_COLS; col++) {
        var packed = buffer[row * E.BOARD_SCREEN_COLS + col] || 0;
        if (!packed) continue;
        var quads = E.decodeColorQuadrants(packed);
        if (quads) {
          for (var qi = 0; qi < 4; qi++) {
            var cid = quads[qi];
            if (!cid) continue;
            var palIdx = E.QUADRANT_COLOR_PALETTE[cid] || 0;
            oledCtx.fillStyle = E.SCREEN_PALETTE[palIdx] || '#eff5f1';
            var ox = col * 8 + qOffsets[qi][0];
            var oy = row * 8 + qOffsets[qi][1];
            for (var dy = 0; dy < 4; dy++) {
              for (var dx = 0; dx < 4; dx++) {
                oledCtx.fillRect((ox + dx) * 4, (oy + dy) * 4, 3, 3);
              }
            }
          }
          continue;
        }
        var decoded = E.decodeScreenCell(packed);
        var glyph = E.resolveGlyphBitmap(decoded.code);
        if (!glyph) continue;
        oledCtx.fillStyle = decoded.color === 0 ? '#8ce014' : (E.SCREEN_PALETTE[decoded.color] || '#eff5f1');
        var bx = col * 8;
        var by = row * 8;
        for (var gy = 0; gy < 8; gy++) {
          var bits = glyph[gy];
          if (!bits) continue;
          for (var gx = 0; gx < 8; gx++) {
            if (bits & (0x80 >> gx)) {
              oledCtx.fillRect((bx + gx) * 4, (by + gy) * 4, 3, 3);
            }
          }
        }
      }
    }
  }

  function renderSample(sample, netlist) {
    clkEl.textContent = 'CLK ↑ ' + sample.cycle;
    var out = sample.outputs;
    for (var li = 0; li < 3; li++) {
      if (lampEls[li]) lampEls[li].setAttribute('data-on', String(Boolean(out.traffic & (1 << li))));
    }
    segEl.textContent = (out.seg & 0xffff).toString(16).toUpperCase().padStart(4, '0');
    for (var bi = 0; bi < 8; bi++) {
      if (ledEls[bi]) ledEls[bi].setAttribute('data-on', String(Boolean(out.led & (1 << bi))));
    }

    if (DATA.usesScreen && activeView === 'screen') {
      renderOled(sample.screenBuffer);
    }

    if (netlist && activeView === 'gate') {
      var edgeById = new Map();
      for (var ei = 0; ei < netlist.edges.length; ei++) {
        edgeById.set(netlist.edges[ei].id, netlist.edges[ei]);
      }
      var nodeById = new Map();
      for (var ni = 0; ni < netlist.nodes.length; ni++) {
        nodeById.set(netlist.nodes[ni].id, netlist.nodes[ni]);
      }
      wireMap.forEach(function (entry) {
        var firstEdge = null;
        var changed = false;
        for (var i = 0; i < entry.wire.edgeIds.length; i++) {
          var e = edgeById.get(entry.wire.edgeIds[i]);
          if (e) {
            if (!firstEdge) firstEdge = e;
            if (e.changed) changed = true;
          }
        }
        var high = firstEdge && firstEdge.sampled !== false && firstEdge.value > 0;
        entry.g.setAttribute('class', (high ? 'wire-high' : '') + (high && changed ? ' wire-changed' : ''));
        if (firstEdge) {
          entry.titleEl.textContent = firstEdge.signalName + ' = ' + fmtVal(firstEdge.value, entry.wire.width);
        }
      });
      nodeMap.forEach(function (entry, id) {
        var s = nodeById.get(id);
        var high = s && s.sampled !== false && s.value > 0;
        entry.g.setAttribute('class', high ? 'gate-node high' : 'gate-node');
        if (entry.valEl && entry.node.kind !== 'CONST') {
          entry.valEl.textContent = s && s.sampled !== false ? fmtVal(s.value, s.width) : '–';
        }
        if (s && entry.node.kind !== 'CONST') {
          entry.titleEl.textContent = entry.node.label + ' · ' + entry.node.kind + ' = ' + fmtVal(s.value, s.width);
        }
      });
      var trLabel = [];
      if (out.traffic & 4) trLabel.push('红');
      if (out.traffic & 2) trLabel.push('黄');
      if (out.traffic & 1) trLabel.push('绿');
      narrationEl.textContent =
        'CLK ↑ ' + sample.cycle +
        ' · traffic=' + (trLabel.length ? trLabel.join('+') : '灭') +
        ' · seg=' + (out.seg & 0xffff).toString(16).toUpperCase().padStart(4, '0') +
        ' · led=0x' + (out.led & 0xff).toString(16).toUpperCase().padStart(2, '0') +
        (netlist.narration ? ' · ' + netlist.narration : '');
    }
  }

  function currentInputs() {
    var rstActive = heldRst || latchedRst;
    return {
      rst_n: rstActive ? 0 : 1,
      key: (heldKeys | latchedKeys) & 0xf,
      sw: inputs.sw & 0xff,
    };
  }

  function syncKeyVisuals() {
    var activeKeys = heldKeys | latchedKeys;
    var activeRst = heldRst || latchedRst;
    for (var i = 0; i < keyBtns.length; i++) {
      var idx = Number(keyBtns[i].getAttribute('data-key'));
      keyBtns[i].setAttribute('data-pressed', String(Boolean(activeKeys & (1 << idx))));
    }
    for (var r = 0; r < rstBtns.length; r++) {
      rstBtns[r].setAttribute('data-pressed', String(activeRst));
    }
  }

  function stepOnce(batchCount) {
    var cur = currentInputs();
    var res = batchCount > 1 && engine.stepBatch
      ? engine.stepBatch(cur, batchCount)
      : engine.step(cur);
    lastRes = res;
    latchedKeys = 0;
    latchedRst = false;
    syncKeyVisuals();
    renderSample(res.sample, res.netlist);
  }

  function stopLoop() {
    if (timerId !== null) { clearInterval(timerId); timerId = null; }
    if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
  }

  function startLoop() {
    stopLoop();
    if (!running) return;
    if (speed === 'turbo') {
      var lastTs = performance.now();
      var carry = 0;
      var tick = function (now) {
        if (!running || speed !== 'turbo') return;
        var dt = Math.min(50, Math.max(1, now - lastTs));
        lastTs = now;
        carry += dt;
        var count = Math.floor(carry);
        if (count >= 1) {
          carry -= count;
          stepOnce(Math.min(count, 24));
        }
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    } else {
      var ms = speed === 'slow' ? 500 : speed === 'fast' ? 80 : 240;
      timerId = setInterval(function () { stepOnce(1); }, ms);
    }
  }

  function setSpeed(next) {
    speed = next;
    for (var i = 0; i < spdBtns.length; i++) {
      spdBtns[i].classList.toggle('active', spdBtns[i].getAttribute('data-speed') === speed);
    }
    startLoop();
  }

  toggleBtn.addEventListener('click', function () {
    running = !running;
    toggleBtn.textContent = running ? '暂停' : '运行';
    toggleBtn.classList.toggle('active', running);
    startLoop();
  });

  stepBtn.addEventListener('click', function () {
    if (running) {
      running = false;
      toggleBtn.textContent = '运行';
      toggleBtn.classList.remove('active');
      stopLoop();
    }
    stepOnce(1);
  });

  for (var si = 0; si < spdBtns.length; si++) {
    spdBtns[si].addEventListener('click', function () {
      setSpeed(this.getAttribute('data-speed'));
    });
  }

  for (var ti = 0; ti < tabBtns.length; ti++) {
    tabBtns[ti].addEventListener('click', function () {
      activeView = this.getAttribute('data-view');
      for (var j = 0; j < tabBtns.length; j++) {
        var on = tabBtns[j].getAttribute('data-view') === activeView;
        tabBtns[j].classList.toggle('active', on);
        tabBtns[j].setAttribute('aria-selected', String(on));
      }
      var screenPanel = root.querySelector('[data-panel="screen"]');
      var gatePanel = root.querySelector('[data-panel="gate"]');
      if (screenPanel) screenPanel.hidden = activeView !== 'screen';
      if (gatePanel) gatePanel.hidden = activeView !== 'gate';
      if (zoomBarEl) zoomBarEl.style.visibility = activeView === 'gate' ? 'visible' : 'hidden';
      if (activeView === 'gate') {
        requestAnimationFrame(function () {
          applyCamera();
          if (lastRes) renderSample(lastRes.sample, lastRes.netlist);
        });
      } else if (lastRes) {
        renderSample(lastRes.sample, lastRes.netlist);
      }
    });
  }

  for (var ki = 0; ki < keyBtns.length; ki++) {
    (function (btn) {
      var idx = Number(btn.getAttribute('data-key'));
      var mask = 1 << idx;
      btn.addEventListener('pointerdown', function (ev) {
        if (ev.button !== 0) return;
        btn.setPointerCapture(ev.pointerId);
        heldKeys |= mask;
        latchedKeys |= mask;
        syncKeyVisuals();
      });
      function release() {
        heldKeys &= ~mask;
        syncKeyVisuals();
      }
      btn.addEventListener('pointerup', release);
      btn.addEventListener('pointercancel', release);
    })(keyBtns[ki]);
  }

  for (var ri = 0; ri < rstBtns.length; ri++) {
    (function (btn) {
      btn.addEventListener('pointerdown', function (ev) {
        if (ev.button !== 0) return;
        btn.setPointerCapture(ev.pointerId);
        heldRst = true;
        latchedRst = true;
        syncKeyVisuals();
      });
      function release() {
        heldRst = false;
        syncKeyVisuals();
      }
      btn.addEventListener('pointerup', release);
      btn.addEventListener('pointercancel', release);
    })(rstBtns[ri]);
  }

  for (var wi = 0; wi < swEls.length; wi++) {
    (function (btn) {
      var bit = Number(btn.getAttribute('data-sw'));
      btn.addEventListener('click', function () {
        inputs.sw ^= (1 << bit);
        var on = Boolean(inputs.sw & (1 << bit));
        btn.setAttribute('aria-pressed', String(on));
        btn.textContent = on ? '1' : '0';
        if (!running) stepOnce(1);
      });
    })(swEls[wi]);
  }

  window.addEventListener('keydown', function (ev) {
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    var k = ev.key.toLowerCase();
    var map = DATA.usesScreen
      ? { w: 0, arrowup: 0, s: 1, arrowdown: 1, a: 2, arrowleft: 2, d: 3, arrowright: 3, '1': 0, '2': 1, '3': 2, '4': 3 }
      : { '1': 0, '2': 1, '3': 2, '4': 3 };
    if (k === 'r') {
      heldRst = true;
      latchedRst = true;
      syncKeyVisuals();
    } else if (Object.prototype.hasOwnProperty.call(map, k)) {
      var mask = 1 << map[k];
      heldKeys |= mask;
      latchedKeys |= mask;
      syncKeyVisuals();
    }
  });
  window.addEventListener('keyup', function (ev) {
    var k = ev.key.toLowerCase();
    var map = DATA.usesScreen
      ? { w: 0, arrowup: 0, s: 1, arrowdown: 1, a: 2, arrowleft: 2, d: 3, arrowright: 3, '1': 0, '2': 1, '3': 2, '4': 3 }
      : { '1': 0, '2': 1, '3': 2, '4': 3 };
    if (k === 'r') {
      heldRst = false;
      syncKeyVisuals();
    } else if (Object.prototype.hasOwnProperty.call(map, k)) {
      heldKeys &= ~(1 << map[k]);
      syncKeyVisuals();
    }
  });

  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(applyCamera).observe(viewportEl);
  }

  buildSchematicDom();
  if (zoomBarEl && activeView !== 'gate') zoomBarEl.style.visibility = 'hidden';

  // Initial synchronous reset cycle so FSM & registers start cleanly
  engine.step({ rst_n: 0, key: 0, sw: 0 });
  lastRes = engine.step({ rst_n: 1, key: 0, sw: 0 });
  renderSample(lastRes.sample, lastRes.netlist);
  applyCamera();
  setSpeed(speed);
})();
</script>
</div>`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let verilogCode = opts.code;
  if (!verilogCode && opts.file) {
    verilogCode = fs.readFileSync(path.resolve(opts.file), 'utf8');
  }
  if (!verilogCode) {
    console.error('Error: provide --file <path.v> or --code <verilog>');
    process.exit(2);
  }

  await ensureEngineBundle();
  const engineMod = await import(pathToFileURL(ESM_PATH).href);
  const engine = engineMod.createRtlEngine();
  const compiled = engine.compile(verilogCode);

  if (!compiled.ok) {
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, issues: compiled.issues }, null, 2));
    } else {
      console.error('Verilog compile/lint failed:');
      for (const issue of compiled.issues) {
        console.error(`  Line ${issue.line}: [${issue.code}] ${issue.message}`);
      }
    }
    process.exit(1);
  }

  let selfTest = null;
  if (opts.vectors) {
    const vectors = JSON.parse(fs.readFileSync(path.resolve(opts.vectors), 'utf8'));
    selfTest = engine.runSelfTest(verilogCode, vectors);
  }

  const usedOutputs = compiled.metadata?.usedOutputs ?? [];
  const usesScreen = usedOutputs.includes('screen');

  engine.reset();
  engine.step({ rst_n: 0, key: 0, sw: 0 });
  const initStep = engine.step({ rst_n: 1, key: 0, sw: 0 });
  const layout = await computeSchematicLayout(initStep.netlist);

  const summary = {
    ok: true,
    issues: compiled.issues,
    selfTest: selfTest
      ? {
          passed: selfTest.passed,
          passedChecks: selfTest.passedChecks,
          totalChecks: selfTest.totalChecks,
          failures: selfTest.failures,
        }
      : null,
    usesScreen,
    usedOutputs,
    nodeCount: layout.nodes.length,
    wireCount: layout.wires.length,
  };

  if (opts.checkOnly) {
    console.log(JSON.stringify(summary, null, 2));
    process.exit(selfTest && !selfTest.passed ? 1 : 0);
  }

  if (!opts.out) {
    console.error('Error: --out <output.html> is required unless --check-only is set');
    process.exit(2);
  }

  const engineIifeSource = fs.readFileSync(IIFE_PATH, 'utf8');
  const rootId = `fpga-${crypto.randomBytes(4).toString('hex')}`;
  const title = opts.title || compiled.metadata?.moduleName || 'FPGAgent 门级电路仿真';
  const defaultSpeed = opts.speed || (usesScreen ? 'turbo' : 'normal');

  const html = buildHtmlFragment({
    rootId,
    title,
    subtitle: opts.subtitle || '',
    code: verilogCode,
    layout,
    usesScreen,
    defaultSpeed,
    selfTestSummary: selfTest,
    engineIifeSource,
  });

  const outPath = path.resolve(opts.out);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, html, 'utf8');

  const bytes = Buffer.byteLength(html, 'utf8');
  const result = { ...summary, outPath, bytes, kilobytes: Number((bytes / 1024).toFixed(1)) };
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `Generated ${outPath} (${result.kilobytes} KB, ${result.nodeCount} nodes, ${result.wireCount} wires)`,
    );
  }
  if (selfTest && !selfTest.passed) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
