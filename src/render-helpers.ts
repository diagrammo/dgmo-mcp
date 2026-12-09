// ============================================================
// render-helpers.ts — the parse → render → raster path, single-sourced.
//
// Extracted from index.ts (Story: AI authoring-guidance harness, T2) so the
// dev-only guidance studio middleware can reuse the EXACT render path the
// shipped MCP server uses, without duplicating it. index.ts re-imports these;
// the studio middleware dynamic-imports the BUILT `dist/render-helpers.js`
// (never the raw source — keeps `require.resolve`/font bundling running in
// plain Node, not an esbuild config bundle or the browser; F13).
// ============================================================

import {
  render,
  parseChart,
  parseDgmo,
  parseDgmoChartType,
  formatDgmoError,
  loadMapData,
  INVALID_COLOR_CODE,
  textFromSvg,
  uncoveredCharacters,
  fontPortabilityWarning,
  type FontCoverage,
} from '@diagrammo/dgmo/advanced';
import { validateFlowchartStructure } from './flowchart-structure.js';
import { rewriteMathText } from '@diagrammo/dgmo';
import { Resvg } from '@resvg/resvg-js';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assetRoots } from './asset-roots.js';
import { emojiOmittedWarning, stripEmojiFromSvg } from './emoji-strip.js';

const DEFAULT_FONT_NAME = 'Inter';

/**
 * The Inter TTFs resvg rasterises with. They ship in our own `dist/fonts/`,
 * staged there at build time — see src/asset-roots.ts for why this is no longer
 * a `require.resolve('@diagrammo/dgmo')`.
 *
 * Falls back to system fonts if the TTFs aren't found (e.g. in an odd
 * install layout) — resvg will then use whatever sans-serif it finds.
 */
function resolveBundledFonts(): string[] {
  for (const root of assetRoots()) {
    const candidates = [
      join(root, 'fonts', 'Inter-Regular.ttf'),
      join(root, 'fonts', 'Inter-Bold.ttf'),
    ];
    const found = candidates.filter((f) => existsSync(f));
    if (found.length > 0) {
      // Any further face staged beside them — the italic pair, so PNGs draw
      // italic as italic rather than upright (diagrammo/diagrammo#2679).
      const dir = join(root, 'fonts');
      for (const name of readdirSync(dir).sort()) {
        const path = join(dir, name);
        if (/^Inter-.+\.ttf$/.test(name) && !found.includes(path)) {
          found.push(path);
        }
      }
      return found;
    }
  }
  return [];
}

const BUNDLED_FONT_FILES = resolveBundledFonts();

/**
 * The characters the bundled Inter cannot draw, for the caller to report.
 *
 * Returns `undefined` when everything is covered, or when the coverage manifest
 * is missing — an odd install layout is not worth a warning of its own.
 */
export function fontCoverageWarning(svg: string): string | undefined {
  // Emoji never reach resvg (see svgToPngBase64), so they are reported as
  // left out rather than as a coverage gap.
  const emojiNote = emojiOmittedWarning(textFromSvg(svg));
  const portability = glyphCoverageWarning(stripEmojiFromSvg(svg));
  if (emojiNote && portability) return `${emojiNote}\nWarning: ${portability}`;
  return emojiNote ?? portability;
}

function glyphCoverageWarning(svg: string): string | undefined {
  for (const root of assetRoots()) {
    const manifest = join(root, 'fonts', 'coverage.json');
    if (!existsSync(manifest)) continue;
    try {
      const coverage = JSON.parse(
        readFileSync(manifest, 'utf-8')
      ) as FontCoverage;
      return fontPortabilityWarning(
        uncoveredCharacters(textFromSvg(svg), coverage)
      );
    } catch {
      return undefined;
    }
  }
  return undefined;
}

// The largest PNG side svgToPngBase64 will draw: 2 × MAX_CANVAS_PX in
// src/index.ts, the raster the tool's own width and height cap allows at 2x.
// That cap bounds only the tool parameters; a `size` or `aspect` line in the
// diagram sizes the SVG past it, and Resvg then allocated a pixmap of any size
// (a 12000x12000 PNG took the process to 1.4 GB, diagrammo/diagrammo#2791).
// So the bound is applied to the SVG Resvg is about to draw.
const MAX_PNG_SIDE_PX = 8192;
// Below half scale a PNG is too small to read, so a diagram that would need it
// is refused rather than drawn: the SVG format has no raster to bound.
const MIN_PNG_ZOOM = 0.5;

export function svgToPngBase64(svg: string, background?: string): string {
  // Emoji are dropped before resvg sees them — see src/emoji-strip.ts
  // (diagrammo/diagrammo#1423). SVG output never comes through here.
  const source = stripEmojiFromSvg(svg);
  let resvg = newResvg(source, 2, background);
  // `width` and `height` are the SVG's own size; parsing it allocates no
  // pixmap, so this is checked before render() does.
  const side = Math.max(resvg.width, resvg.height);
  if (!(side > 0) || !Number.isFinite(side)) {
    throw new Error('The diagram has no drawable size, so no PNG was made.');
  }
  if (side * 2 > MAX_PNG_SIDE_PX) {
    const zoom = MAX_PNG_SIDE_PX / side;
    if (zoom < MIN_PNG_ZOOM) {
      throw new Error(
        `The diagram is ${Math.ceil(resvg.width)}x${Math.ceil(resvg.height)} px; ` +
          `a PNG must fit in ${MAX_PNG_SIDE_PX} px a side, which would draw it ` +
          `below half scale. Ask for format svg, or give it a smaller size.`
      );
    }
    resvg = newResvg(source, zoom, background);
  }
  const rendered = resvg.render();
  return Buffer.from(rendered.asPng()).toString('base64');
}

function newResvg(svg: string, zoom: number, background?: string): Resvg {
  return new Resvg(svg, {
    fitTo: { mode: 'zoom' as const, value: zoom },
    ...(background ? { background } : {}),
    font: {
      // 🔴 Always on, even when the bundled Inter was found. It used to be
      // `BUNDLED_FONT_FILES.length === 0` — system fonts off precisely BECAUSE
      // we had our own — which made the `system-ui, …, sans-serif` tail of the
      // library's FONT_FAMILY inert, so every script Inter lacks drew NOTHING:
      // no box, no warning. Measured 2026-08-07 through the CLI's identical
      // call site, where 日本語 rasterised the same as an unassigned Private
      // Use codepoint. Latin output is byte-identical across the change,
      // because Inter is still loaded explicitly and named as both the default
      // and the sans-serif family.
      loadSystemFonts: true,
      ...(BUNDLED_FONT_FILES.length > 0
        ? { fontFiles: BUNDLED_FONT_FILES }
        : {}),
      defaultFontFamily: DEFAULT_FONT_NAME,
      sansSerifFamily: DEFAULT_FONT_NAME,
    },
  });
}

// ---------------------------------------------------------------------------
// Render pipeline — the one parse → validate → render → normalize path behind
// every tool (Story 110.3). Tools differ only in how they present the result.
// Palette resolution + its fallback warning stay tool-level (Story 110.2): they
// are a per-request concern, not per-diagram.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Input caps — checked on the raw text, before any parse or layout
// (diagrammo/diagrammo#1557). The HTTP body cap (MAX_BODY_BYTES, 4 MiB) was
// the only bound on what a caller could hand the renderer, and stdio had none.
// Layout is synchronous, so a deadline cannot stop it; refusing the input can.
// ---------------------------------------------------------------------------

// The longest line accepted. The inline-markdown link scan in the inlined
// library is super-linear in the length of one line (fixed in dgmo fdcedbf9,
// not yet released into this package). The gallery's longest line is 85.
const MAX_LINE_CHARS = 1000;

// The most nodes and edges accepted, estimated from the text: every non-blank
// line, plus every edge connector in it, since a chain line declares one node
// per connector. Over-counting refuses early, never late. Measured 2026-10-27
// through renderPipeline, at about this cap: sequence, org, family, gantt,
// mindmap, treemap and swimlane each render in 2.6 s or less.
const MAX_NODES_AND_EDGES = 2000;
const EDGE_CONNECTOR = /->|~>|<-|=>|-{2,}|\.{2,}/g;

// The same count's limit in a chart type laid out by dagre (the chart types
// whose dgmo layout imports it). Their layout grows much faster than the
// count. Edge connectors alone undercount them: an ER relationship is a line
// with no arrow (`1-aboard-* crew_members`) and a sitemap edge is indentation,
// so every line counts. Measured 2026-10-27 through renderPipeline: a
// boxes-and-lines graph of random edges took 8-10 s at 150 edges (300
// counted), 16 s at 200 and 71 s at 300; an ER diagram of 474 lines, 44.8 s.
// The gallery's highest count is the sitemap fixture's, 180.
const MAX_GRAPH_COUNT = 300;
const GRAPH_LAYOUT_TYPES = new Set([
  'boxes-and-lines',
  'c4',
  'class',
  'er',
  'flowchart',
  'infra',
  'pert',
  'sitemap',
  'state',
]);

// The most data values accepted past the first on each line. A data row is
// one line however many values it holds, so the node-and-edge estimate counted
// a 400-value row as 1, and `line` draws a point, a label and a hover target
// for every value of every series. Measured 2026-12-07 through renderPipeline
// on a `line` with as many declared series as values a row: 8,000 values took
// 9-15 s and drew 2.5-2.8 MB of SVG; 2,000 took 1.7-6.1 s; 1,000 (2 rows of
// 499, 10 of 100, 20 of 50, 40 of 25) took 0.5-2.0 s. radar and dot are
// cheaper per value. The gallery's highest is line-dense's, 240
// (diagrammo/diagrammo#2813). Raised to 1,500 so dgmo's line fixtures of
// 1,057 render: measured 2026-12-09 through render(), 1,500 (50 rows of 31,
// 25 of 61, 5 of 301) took 1.1-1.7 s and those fixtures 0.45-1.4 s
// (diagrammo/diagrammo#2832).
const MAX_EXTRA_VALUES = 1500;

// The most cells a marimekko (`bar` + `widths`) may draw: its declared series
// times its rows. A marimekko row keeps its column however few values it
// carries and is drawn with one rect per declared series. Every other layout
// of declared series (stack, group, line) has its short rows dropped by the
// parser, though their renderers would pad them with 0. So
// 1,900 series over 50 rows of `rN 1 1` passed MAX_EXTRA_VALUES at 50 and drew
// 95,000 rects. Measured 2026-12-09 through renderPipeline on 50 such rows:
// 2,000 cells took 4.5 s, 5,000 13.7 s, 10,000 50 s, 20,000 188 s, and 95,000
// ran past 2 GB of memory; 1,500 (30 × 50, 60 × 25) took 1.2-1.3 s through
// render(), as `line` does at MAX_EXTRA_VALUES. A bar draws at most 50 rows
// (diagrammo/diagrammo#2832).
const MAX_MARIMEKKO_CELLS = 1500;

// A thousands group the library reads as one value (`1,000`, `-12,345.5`);
// any other comma separates values, as boxplot and histogram rows read them.
const THOUSANDS_GROUP = /^[-+−]?\d{1,3}(?:,\d{3})+(?:\.\d+)?%?$/;

/**
 * The data values one line could carry. Spaces separate values, and so do
 * commas outside a thousands group (boxplot and histogram rows accept
 * `1,2,3`). Over-counting refuses early.
 */
function countValues(line: string): number {
  let n = 0;
  for (const raw of line.split(/\s+/)) {
    const tok = raw.replace(/^,+|,+$/g, '');
    if (tok === '') continue;
    if (THOUSANDS_GROUP.test(tok)) {
      n += 1;
      continue;
    }
    for (const piece of tok.split(',')) if (isValueToken(piece)) n += 1;
  }
  return n;
}

/**
 * True when a token could be a data value: every value the library reads is a
 * token that is a finite number once a trailing `%` and its `,` or `_` digit
 * groups are dropped and a true minus (U+2212, which the dot and waterfall
 * parsers read as a sign) is made `-`.
 */
function isValueToken(tok: string): boolean {
  const body = (tok.endsWith('%') ? tok.slice(0, -1) : tok)
    .replace(/[,_]/g, '')
    .replace(/−/g, '-');
  return body !== '' && Number.isFinite(Number(body));
}

// The longest text accepted, in characters. Reading the chart type infers it
// from the whole text when no line names it, and the inlined library's
// inference is quadratic in the text's length (looksLikeFlowchart's
// /\[[^\]]+\]/ over many '[' with no ']'), while the line and node caps above
// still let about 2 MB through. Measured 2026-12-07 on lines of 300 unclosed
// '[' and a bare `->`, through inputSizeError before this cap: 0.44 s at
// 25,230 characters, 1.8 s at 50,458 and 6.9 s at 100,013
// (diagrammo/diagrammo#2793). The gallery's longest fixture is 5,649; this is
// 2,000 lines of 25.
const MAX_TEXT_CHARS = 50_000;

/** Why a text is too long to read a chart type from, or null when it is not. */
export function textLengthError(dgmo: string): string | null {
  if (dgmo.length <= MAX_TEXT_CHARS) return null;
  return `The diagram is ${dgmo.length} characters long; the limit is ${MAX_TEXT_CHARS}. Split it into smaller diagrams.`;
}

/** The node-and-edge estimate of one text, or why a line, the total or its data values are over a cap. */
function countError(text: string): { error: string } | { count: number } {
  let count = 0;
  let extraValues = 0;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > MAX_LINE_CHARS) {
      return {
        error: `Line ${i + 1} is ${line.length} characters long; the limit is ${MAX_LINE_CHARS}. Split it or shorten it.`,
      };
    }
    const trimmed = line.trim();
    if (trimmed === '') continue;
    count += 1 + (line.match(EDGE_CONNECTOR)?.length ?? 0);
    if (count > MAX_NODES_AND_EDGES) {
      return {
        error: `The diagram has more than ${MAX_NODES_AND_EDGES} nodes and edges (counted to line ${i + 1}). Split it into smaller diagrams.`,
      };
    }
    const values = countValues(trimmed);
    extraValues += Math.max(0, values - 1);
    if (extraValues > MAX_EXTRA_VALUES) {
      return {
        error: `The diagram has more than ${MAX_EXTRA_VALUES} data values past the first on each row (counted to line ${i + 1}). Split it into smaller charts or chart fewer series.`,
      };
    }
  }
  return { count };
}

/** Why a diagram is too large to lay out, or null when it is within the caps. */
export function inputSizeError(dgmo: string): string | null {
  // First, before any scan of the text: every cap below is per line or counted.
  const tooLong = textLengthError(dgmo);
  if (tooLong !== null) return tooLong;
  // The library rewrites `$...$` math before it parses, and render() lays out
  // text rewritten twice; the inlined rewrite is not idempotent, so an escaped
  // span survives the first pass and becomes math in the second. Either pass
  // can turn text the raw count misses into connectors (`-$^{}$>` is `->`) or
  // into a chart type's name. So every cap holds on the raw text, on the text
  // rewritten once (what parseDgmo parses) and twice (what render() lays out)
  // (diagrammo/diagrammo#2798). Revisit the pass count when the inlined
  // library is upgraded.
  // Each text is held to every cap BEFORE it is rewritten: the rewrite scans
  // each line quadratically and recurses once per nested `^{`, so an unbounded
  // line stalls or overflows it — the line cap is what bounds the rewrite.
  let count = 0;
  let text = dgmo;
  let once = dgmo;
  for (let pass = 0; pass <= 2; pass++) {
    if (pass > 0) {
      text = rewriteMathText(text).content;
      if (pass === 1) once = text;
      const longer = textLengthError(text);
      if (longer !== null) return longer;
    }
    const counted = countError(text);
    if ('error' in counted) return counted.error;
    count = Math.max(count, counted.count);
  }
  // Within every cap above, so each parse below is bounded.
  const cells = marimekkoCellsError([dgmo, once, text]);
  if (cells !== null) return cells;
  if (count <= MAX_GRAPH_COUNT) return null;
  // Only once every line and the total are within their caps, so the parse is
  // bounded. Take the type from parseDgmo itself, the preprocessing render()
  // lays out from: it lifts the leading `palette`, `size` and `aspect` lines
  // before it reads the type. Lifting them here one at a time missed one each
  // time — a leading palette line (diagrammo/diagrammo#1663), then a leading
  // size or aspect line (diagrammo/diagrammo#2791) hid the type, inference
  // took the arrows for a sequence, and a dagre graph skipped MAX_GRAPH_COUNT.
  // parseDgmo rewrites the math itself, so the raw text gives the type after
  // one rewrite and `once` the type after two, the text render() lays out.
  for (const text of [dgmo, once]) {
    const chartType = parseDgmo(text).chartType;
    if (chartType && GRAPH_LAYOUT_TYPES.has(chartType)) {
      return `The ${chartType} diagram has ${count} nodes and edges; the limit for this chart type is ${MAX_GRAPH_COUNT}. Split it into smaller diagrams.`;
    }
  }
  return null;
}

/**
 * Why a marimekko would draw too many cells, or null. Counted from the parsed
 * chart, since a short row's padding is not in the text: on the raw text and
 * on it after one and two math rewrites, as the caps above are.
 */
function marimekkoCellsError(texts: string[]): string | null {
  for (const text of texts) {
    if (parseDgmo(text).chartType !== 'bar') continue;
    const chart = parseChart(text);
    if (chart.widths === undefined) continue;
    const series = Math.max(1, chart.seriesNames?.length ?? 0);
    const cells = series * chart.data.length;
    if (cells > MAX_MARIMEKKO_CELLS) {
      return `The marimekko chart draws ${cells} cells (${series} series × ${chart.data.length} rows); the limit is ${MAX_MARIMEKKO_CELLS}. Chart fewer series or fewer rows.`;
    }
  }
  return null;
}

/** Why a per-render highlight is refused, or null when it is one bounded line. */
function highlightError(highlight: string | undefined): string | null {
  if (highlight === undefined) return null;
  if (/[\r\n]/.test(highlight)) {
    return 'highlight must be one line; it contains a line break.';
  }
  if (highlight.length > MAX_LINE_CHARS) {
    return `highlight is ${highlight.length} characters long; the limit is ${MAX_LINE_CHARS}.`;
  }
  return null;
}

type RenderDiagnostics = ReturnType<typeof parseDgmo>['diagnostics'];

/** Discriminated on `error`: a null error guarantees a non-null svg. */
export type RenderPipelineResult =
  | { svg: string; diagnostics: RenderDiagnostics; error: null }
  | { svg: null; diagnostics: RenderDiagnostics; error: string };

export async function renderPipeline(
  dgmo: string,
  opts: {
    theme: 'light' | 'dark' | 'transparent';
    /** The default palette — a diagram's own `palette` line beats it. */
    palette?: string | undefined;
    /** An explicit caller choice that beats the diagram's own palette. */
    paletteOverride?: string | undefined;
    /** Per-render `highlight`: replaces the diagram's own line; `none` clears it. */
    highlight?: string | undefined;
    /**
     * Canvas width in px. Exact for a chart type that lays its content out
     * into the canvas (the data charts); an upper bound for one that fits a
     * finished layout to it. A chart that sizes itself from its own content —
     * org, sitemap, class, er, infra and the rest of the structured family —
     * cannot go below its content and says so in its diagnostics.
     */
    width?: number | undefined;
    /** Canvas height in px. Most chart types derive it from the content. */
    height?: number | undefined;
  }
): Promise<RenderPipelineResult> {
  const tooLarge = inputSizeError(dgmo);
  if (tooLarge !== null) {
    return { svg: null, diagnostics: [], error: tooLarge };
  }
  // render() appends the highlight to the diagram as one more line, inner line
  // breaks and all, and parses the result — text inputSizeError() never saw.
  // Hold it to one line within the line cap, so the caps above bound what is
  // laid out (diagrammo/diagrammo#2791).
  const badHighlight = highlightError(opts.highlight);
  if (badHighlight !== null) {
    return { svg: null, diagnostics: [], error: badHighlight };
  }
  const { diagnostics } = parseDgmo(dgmo);
  // Flowcharts get an extra structural gate (orphan nodes, one-way decisions);
  // these are warnings in the library but the MCP refuses them so the authoring
  // LLM is forced to produce a valid flow.
  if (parseDgmoChartType(dgmo) === 'flowchart') {
    diagnostics.push(...validateFlowchartStructure(dgmo));
  }
  // Hard gate: block on any error AND on any invalid-color diagnostic, even
  // when the parser classed it a warning (CSS color names like `crimson` are
  // warnings in the library so the app/CLI degrade gracefully, but the MCP
  // refuses them so the authoring LLM is forced to use a named palette color).
  const blocking = diagnostics.filter(
    (d) => d.severity === 'error' || d.code === INVALID_COLOR_CODE
  );
  if (blocking.length > 0) {
    return {
      svg: null,
      diagnostics,
      error: blocking.map(formatDgmoError).join('\n'),
    };
  }
  try {
    const { svg } = await render(dgmo, {
      theme: opts.theme,
      ...(opts.palette !== undefined && { palette: opts.palette }),
      ...(opts.paletteOverride !== undefined && {
        paletteOverride: opts.paletteOverride,
      }),
      ...(opts.highlight !== undefined && { highlight: opts.highlight }),
      // `render()` takes basemaps by dependency injection and draws nothing at
      // all without them — it does not load them itself. Omitting this is why
      // every map chart returned an empty SVG through this path, in every
      // version up to and including 0.19.0: `render_diagram`, `preview_diagram`
      // and `generate_report` all come through here, so the server could not
      // draw a map at all. The CLI passes the same loader (`dgmo/src/cli.ts`).
      // Nothing caught it because no test rendered every chart type.
      mapData: loadMapData,
      ...(opts.width !== undefined && { width: opts.width }),
      ...(opts.height !== undefined && { height: opts.height }),
    });
    if (!svg) {
      return { svg: null, diagnostics, error: 'Render returned empty SVG.' };
    }
    return { svg, diagnostics, error: null };
  } catch (err) {
    return {
      svg: null,
      diagnostics,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * The background the renderer actually drew — the root `<svg>`'s
 * `style="background: …"`. Which palette won (the caller's override, the
 * diagram's own `palette` line, or the default) is decided inside `render()`,
 * so the SVG is the one place that knows it. Undefined when it carries none.
 */
export function svgBackground(svg: string): string | undefined {
  const root = /<svg\b[^>]*>/.exec(svg)?.[0] ?? '';
  return /style="[^"]*\bbackground:\s*([^;"]+)/.exec(root)?.[1]?.trim();
}
