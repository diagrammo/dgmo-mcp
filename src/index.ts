#!/usr/bin/env node

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { assetRoots } from './asset-roots.js';
import {
  parseDgmo,
  parseDgmoChartType,
  formatDgmoError,
  encodeDiagramUrl,
  getPalette,
  chartTypes,
  CHART_TYPE_DESCRIPTIONS,
  INVALID_COLOR_CODE,
  parseMap,
  resolveMap,
  loadMapData,
  putSpaceDiagram,
  getSpaceDiagram,
  listSpaceDiagrams,
  CloudSpaceError,
  type CloudSpaceTarget,
} from '@diagrammo/dgmo/advanced';
import { betaChartTypeIds, internalChartTypeIds } from './internal-flag.js';
import { groupChartTypes } from './chart-families.js';

// Map name/route resolution needs the bundled gazetteer. `loadMapData` reads it
// via a Node dynamic import; cache the promise so repeated validate calls in one
// session don't re-load it.
let _mapDataPromise: ReturnType<typeof loadMapData> | undefined;
const getMapData = () => (_mapDataPromise ??= loadMapData());
// Render-to-raster path, single-sourced in ./render-helpers so the dev-only
// guidance studio can reuse the EXACT same pipeline (it dynamic-imports the
// built helper). Re-exported below to preserve the prior public surface.
import {
  svgToPngBase64,
  renderPipeline,
  fontCoverageWarning,
  svgBackground,
  inputSizeError,
  textLengthError,
} from './render-helpers.js';
export { renderPipeline } from './render-helpers.js';
import { validateFlowchartStructure } from './flowchart-structure.js';
// Public entry: the shared resolve·fallback·warn seam (Story 110.2). Imported
// here so the MCP layer can surface the palette-fallback warning that render()
// would otherwise swallow.
import { resolvePaletteOrFallback } from '@diagrammo/dgmo';
// Chart-type SELECTION lives HERE, not in the dgmo render library — it is
// AI-authoring functionality only this MCP server (and the eval harness) needs.
import { suggestChartTypes } from './suggest/scoring.js';
import type { ChartTypeScore } from './suggest/scoring.js';
import { buildPreviewHtml, buildReportHtml } from './html-report.js';
import type { ReportSection } from './html-report.js';
import { openInBrowser } from './open-browser.js';
import {
  extractSection,
  extractColorRule,
  extractTitleRule,
  extractCommentRule,
  extractCategorizeRule,
} from './reference.js';
import { version as PACKAGE_VERSION } from '../package.json';
import { parseRuntimeConfig, USAGE } from './runtime-config.js';
import { startHttpServer } from './http-transport.js';

// ---------------------------------------------------------------------------
// Chart-type schema
// ---------------------------------------------------------------------------

// Runtime-safe validator for chart-type ids. Using z.string().refine avoids
// the z.enum([...] as [string, ...string[]]) cast footgun (throws on empty
// arrays, loses literal types) and lets us ship a helpful error message
// that lists every valid id.
const chartTypeIdSet = new Set(chartTypes.map((c) => c.id));
const chartTypeIdSchema = z.string().refine(
  (v) => chartTypeIdSet.has(v),
  (v) => ({
    message: `Unknown chart type '${v}'. Valid: ${[...chartTypeIdSet].join(', ')}`,
  })
);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function resolveLanguageReference(): string {
  // Staged into our own dist/ at build time; see src/asset-roots.ts for why
  // this is no longer a `require.resolve('@diagrammo/dgmo')`.
  let lastErr: unknown;
  for (const root of assetRoots()) {
    try {
      return readFileSync(join(root, 'docs', 'language-reference.md'), 'utf-8');
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    'language-reference.md not found in any asset root. It is staged into ' +
      'dist/ by scripts/stage-assets.mjs — this build is incomplete. ' +
      `(last error: ${lastErr instanceof Error ? lastErr.message : String(lastErr)})`
  );
}

// Per-type reference slicing lives in ./reference.ts (pure + unit-tested).

/**
 * Slice a chart type's reference block and prepend the universal color rule.
 * Per-type slices omit the ANTIPATTERNS core, so without this the model never
 * sees the closed 11-name palette / no-hex / no-CSS-color contract when it
 * fetches (or is handed) a single type. Returns null when the type has no
 * documented block.
 */
function sliceWithColorRule(content: string, chartType: string): string | null {
  const raw = extractSection(content, chartType);
  if (!raw) return null;
  // Strip the TIPS delimiter comments (keep the guidance prose) so no structural
  // HTML-comment scaffolding rides along to the model — it would echo such a
  // comment verbatim into the generated diagram. The opening TYPE marker is
  // already excluded by extractSection.
  const section = raw.replace(
    /[ \t]*<!--\s*TIPS (?:start|end)\s*-->[ \t]*\n?/g,
    ''
  );
  // Universal rules that ride EVERY slice (the STYLING core itself does not):
  // the closed-set color contract, the always-title rule, and the
  // categorize-and-color rule, and the comment-width rule.
  const universal = [
    extractColorRule(content),
    extractTitleRule(content),
    extractCategorizeRule(content),
    extractCommentRule(content),
  ].filter(Boolean);
  return universal.length
    ? `${universal.join('\n\n')}\n\n---\n\n${section}`
    : section;
}

// The temp directory is shared with every other user of the machine, and a
// file created with no mode gets 0666 less the umask — readable by them all
// under the usual 022. The output holds the caller's diagram (and, in HTML, its
// source), so it is created owner-only, and 'wx' refuses a path that already
// exists rather than writing through whatever sits there
// (diagrammo/diagrammo#2794).
const TEMP_FILE_OPTIONS = { mode: 0o600, flag: 'wx' } as const;

/** Write HTML to a temp file and return the path. */
function writeTempHtml(html: string, prefix: string): string {
  const filePath = join(tmpdir(), `${prefix}-${randomUUID()}.html`);
  writeFileSync(filePath, html, { ...TEMP_FILE_OPTIONS, encoding: 'utf-8' });
  return filePath;
}

/** Write PNG buffer to a temp file and return the path. */
function writeTempPng(base64: string): string {
  const filePath = join(tmpdir(), `dgmo-render-${randomUUID()}.png`);
  writeFileSync(filePath, Buffer.from(base64, 'base64'), TEMP_FILE_OPTIONS);
  return filePath;
}

/**
 * Detect the installed Diagrammo desktop app (macOS only — the app ships for
 * macOS). Mirrors the path check baked into the CLI launcher
 * (diagrammo-app/src-tauri/src/lib.rs): the two standard install locations.
 * Returns the bundle paths found so the AI can decide its output strategy:
 * when installed, save the .dgmo source and open THAT file live in the app
 * rather than publishing an online share URL.
 */
function detectDesktopApp(): { installed: boolean; paths: string[] } {
  if (process.platform !== 'darwin') return { installed: false, paths: [] };
  const candidates = [
    '/Applications/Diagrammo.app',
    join(homedir(), 'Applications', 'Diagrammo.app'),
  ];
  const paths = candidates.filter((p) => existsSync(p));
  return { installed: paths.length > 0, paths };
}

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

// Tool definitions are RECORDED rather than registered, because HTTP mode needs
// a fresh McpServer per request (see http-transport.ts) and a definition that
// ran once at import can only ever be attached to one server. `createServer()`
// at the bottom of this file replays them. Recording keeps each call site's
// zod-inferred callback types intact, which a loosely-typed collector would
// lose.
interface RecordedTool {
  name: string;
  description: string;
  paramsSchema: z.ZodRawShape;
  annotations?: ToolAnnotations;
  cb: ToolCallback<z.ZodRawShape>;
}
const RECORDED_TOOLS: RecordedTool[] = [];

function tool<Args extends z.ZodRawShape>(
  name: string,
  description: string,
  paramsSchema: Args,
  annotations: ToolAnnotations,
  cb: ToolCallback<Args>
): void;
function tool<Args extends z.ZodRawShape>(
  name: string,
  description: string,
  paramsSchema: Args,
  cb: ToolCallback<Args>
): void;
function tool<Args extends z.ZodRawShape>(
  name: string,
  description: string,
  paramsSchema: Args,
  fourth: ToolAnnotations | ToolCallback<Args>,
  fifth?: ToolCallback<Args>
): void {
  const recorded = {
    name,
    description,
    paramsSchema,
    ...(fifth ? { annotations: fourth as ToolAnnotations } : {}),
    cb: (fifth ?? fourth) as ToolCallback<Args>,
  };
  RECORDED_TOOLS.push(recorded);
}

/**
 * Tools that act on the machine the server runs on. Over stdio that machine is
 * the user's, so they are the point; over HTTP it is the server's, where
 * opening a browser or launching an app helps nobody and looks broken. They are
 * disabled rather than deleted, so a client that calls one anyway gets a
 * protocol error naming the tool instead of silence.
 */
const MACHINE_LOCAL_TOOLS = [
  'open_in_app',
  'check_app_installed',
  'preview_diagram',
  'generate_report',
] as const;

/**
 * Parsed once: the tools below consult it, and so does the bootstrap.
 *
 * Deliberately NOT exported, and the accessor below spells its mode as a
 * literal union rather than importing `TransportMode`. This file carries the
 * `#!` line for the published binary, and tsup's declaration bundler hoists an
 * import of any module whose TYPES reach the public surface to the very top of
 * the emitted `.d.ts` — above the shebang, which is a syntax error there. Every
 * type in this module's exported signatures therefore stands on its own.
 */
const RUNTIME = parseRuntimeConfig();

/** Which transport this process was started to speak. */
export function transportMode(): 'stdio' | 'http' {
  return RUNTIME.mode;
}

// --- Tool 1: render_diagram ---

// The largest canvas side a caller may ask for. A PNG is rasterised at 2x, so
// an unbounded width or height let one call ask Resvg for a raster of any size
// and take the process's memory with it (diagrammo/diagrammo#1501).
const MAX_CANVAS_PX = 4096;

// The longest per-render highlight: render_diagram's copy of the line cap
// (MAX_LINE_CHARS in render-helpers.ts), so the schema refuses what
// renderPipeline would.
const MAX_HIGHLIGHT_CHARS = 1000;

tool(
  'render_diagram',
  'Render DGMO markup to SVG or PNG. Returns SVG text or base64 PNG image. When format is "png", also saves the image to a temp file and returns the path. For DGMO syntax call get_language_reference.',
  {
    dgmo: z
      .string()
      .describe('DGMO diagram markup. For syntax call get_language_reference.'),
    format: z.enum(['svg', 'png']).default('svg').describe('Output format'),
    theme: z
      .enum(['light', 'dark', 'transparent'])
      .default('light')
      .describe('Color theme'),
    palette: z
      .string()
      .optional()
      .describe(
        "Color palette (slate, atlas, blueprint, tidewater, nord, catppuccin, tokyo-night). Given, it beats the diagram's own palette line; omitted, the diagram's own palette is used, else slate."
      ),
    // One line within renderPipeline's line cap, which enforces the same
    // bound for every caller: render() appends this as a diagram line
    // (diagrammo/diagrammo#2791).
    highlight: z
      .string()
      .max(MAX_HIGHLIGHT_CHARS)
      .regex(/^[^\r\n]*$/, 'highlight must be one line')
      .optional()
      .describe(
        "Story view for this render only: the element names to emphasise. Given, it replaces the diagram's own highlight line; 'none' clears it. Omitted, the diagram's own line is used. Which elements a name matches: get_language_reference."
      ),
    width: z
      .number()
      .int()
      .positive()
      .max(MAX_CANVAS_PX)
      .optional()
      .describe(
        'Canvas width in px. Omit to let the diagram size itself from its content. Honoured exactly by the chart types that lay their content out into the canvas (bar, line, pie and the other data charts). A chart that sizes itself from its own nodes — org, sitemap, class, er, infra and the rest of the structured family — cannot go below its content and will return a wider canvas than asked for.'
      ),
    height: z
      .number()
      .int()
      .positive()
      .max(MAX_CANVAS_PX)
      .optional()
      .describe(
        'Canvas height in px. Most chart types derive height from their content and ignore this; the data charts honour it.'
      ),
  },
  {
    title: 'Render Diagram',
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  },
  async ({ dgmo, format, theme, palette, highlight, width, height }) => {
    // Resolve the palette here (not only inside render) so the fallback warning
    // that render() swallows is surfaced to the caller (Story 110.2 AC3).
    const paletteNotes: { type: 'text'; text: string }[] = [];
    const paletteColors = resolvePaletteOrFallback(
      palette ?? 'slate',
      (message) => paletteNotes.push({ type: 'text' as const, text: message })
    );

    const result = await renderPipeline(dgmo, {
      theme,
      paletteOverride: palette,
      ...(highlight !== undefined && { highlight }),
      ...(width !== undefined && { width }),
      ...(height !== undefined && { height }),
    });
    if (result.error !== null) {
      // Parse errors keep the "Diagram has errors:" lead-in; a render failure
      // (empty svg / thrown) surfaces its raw message.
      const hasParseErrors = result.diagnostics.some(
        (d) => d.severity === 'error'
      );
      return {
        content: [
          {
            type: 'text' as const,
            text: hasParseErrors
              ? 'Diagram has errors:\n' + result.error
              : result.error,
          },
        ],
        isError: true,
      };
    }
    const svg = result.svg;

    // Render warnings were dropped on success until 2026-08-29, so a caller
    // could ask for a 400px canvas, get 672, and never be told. `render()`
    // returns them; pass them on the way palette fallbacks already are.
    const renderNotes = result.diagnostics
      .filter((d) => d.severity === 'warning')
      .map((d) => ({
        type: 'text' as const,
        text: `Warning: ${formatDgmoError(d)}`,
      }));

    if (format === 'png') {
      // The diagram's own palette line can win over the default, so take the
      // background the renderer drew rather than the one the caller named.
      const bg =
        theme === 'transparent'
          ? undefined
          : (svgBackground(svg) ??
            paletteColors[theme === 'dark' ? 'dark' : 'light'].bg);
      // svgToPngBase64 refuses an SVG too large to rasterise within its bound
      // (diagrammo/diagrammo#2791); that is the caller's diagram, so say so.
      let base64: string;
      try {
        base64 = svgToPngBase64(svg, bg);
      } catch (e) {
        return {
          content: [
            {
              type: 'text' as const,
              text: e instanceof Error ? e.message : String(e),
            },
          ],
          isError: true,
        };
      }
      // Rasterising is the only path where a missing glyph is fatal — the SVG
      // branch below hands the text to a viewer that has its own fonts. Say so
      // here rather than dropping it: the image looks fine on this machine and
      // silently loses that text on one without a font for the script.
      const fontNote = fontCoverageWarning(svg);
      // The temp file is a convenience for a caller sitting at this machine.
      // Over HTTP it lands on the server's disk, where the path names nothing
      // the caller can open — so don't write it, and don't report one.
      const pngPath =
        RUNTIME.mode === 'http' ? undefined : writeTempPng(base64);
      return {
        content: [
          ...paletteNotes,
          ...renderNotes,
          ...(fontNote
            ? [{ type: 'text' as const, text: `Warning: ${fontNote}` }]
            : []),
          {
            type: 'image' as const,
            data: base64,
            mimeType: 'image/png' as const,
          },
          ...(pngPath
            ? [{ type: 'text' as const, text: `PNG saved to: ${pngPath}` }]
            : []),
        ],
      };
    }

    return {
      content: [
        ...paletteNotes,
        ...renderNotes,
        { type: 'text' as const, text: svg },
      ],
    };
  }
);

// --- Tool 2: share_diagram ---

tool(
  'share_diagram',
  'Generate a shareable diagrammo.app URL for a DGMO diagram. The source is compressed into the URL fragment (after the #), which a browser never sends to a server, so nothing is uploaded and the link works for anyone who opens it; returns the URL as text. Errors when the compressed source exceeds the URL size limit (the error reports both sizes) — split or simplify the diagram, or use open_in_app / render_diagram instead. The source is not validated here; call validate_diagram first.',
  {
    dgmo: z.string().describe('DGMO diagram markup'),
  },
  {
    title: 'Share Diagram',
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  },
  ({ dgmo }) => {
    const result = encodeDiagramUrl(dgmo);
    if (result.error === 'too-large') {
      return {
        content: [
          {
            type: 'text' as const,
            text: `Diagram is too large to share via URL. Compressed size: ${result.compressedSize} bytes (limit: ${result.limit} bytes). Try simplifying the diagram.`,
          },
        ],
        isError: true,
      };
    }
    // The second item names the Cloud door (#2063): this link is a snapshot,
    // and an agent has no other way to learn a live one exists.
    return {
      content: [
        { type: 'text' as const, text: result.url },
        {
          type: 'text' as const,
          text: 'This link is a snapshot. For a live link that updates as the diagram changes, sign in free at https://online.diagrammo.app.',
        },
      ],
    };
  }
);

// --- Tool 3: open_in_app ---

/**
 * Why `filePath` cannot be handed to `open`, or null when it can. The value is
 * model-supplied, so a prompt-injected document steers it: a leading `-` would
 * reach open(1) as an option, and any other path would open whatever it names.
 * Only an absolute path to an existing .dgmo file passes — and an absolute path
 * cannot start with `-`.
 */
function openInAppPathError(filePath: string): string | null {
  if (!isAbsolute(filePath)) {
    return `filePath must be an absolute path: ${filePath}`;
  }
  if (!filePath.toLowerCase().endsWith('.dgmo')) {
    return `filePath must name a .dgmo file: ${filePath}`;
  }
  if (!existsSync(filePath)) {
    return `filePath does not exist: ${filePath}`;
  }
  return null;
}

tool(
  'open_in_app',
  'Open a DGMO diagram in the Diagrammo desktop app (macOS only). Falls back to browser preview if the app is not installed. Pass `filePath` to open a saved .dgmo file directly — the app opens THAT file, so in-app edits autosave back to it (one editable source of truth, live re-render). This is the preferred path when the app is installed: write the .dgmo source first, then open it here. Omit `filePath` for an ephemeral diagram (sends a deep link; the app creates its own copy).',
  {
    dgmo: z.string().describe('DGMO diagram markup'),
    filePath: z
      .string()
      .optional()
      .describe(
        'Absolute path to an already-saved .dgmo file. When set, the app opens this exact file for live editing instead of receiving a deep-linked copy. Any other value — relative, not .dgmo, or missing — is refused with an error.'
      ),
  },
  {
    title: 'Open in Diagrammo App',
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true,
  },
  async ({ dgmo, filePath }) => {
    // Checked before anything else: a refused path never falls back to the
    // deep link, which would open a diagram the caller did not ask for.
    const pathError =
      filePath === undefined ? null : openInAppPathError(filePath);
    if (pathError) {
      return {
        content: [{ type: 'text' as const, text: pathError }],
        isError: true,
      };
    }

    const result = encodeDiagramUrl(dgmo);
    if (result.error === 'too-large') {
      return {
        content: [
          {
            type: 'text' as const,
            text: `Diagram is too large for URL encoding. Compressed size: ${result.compressedSize} bytes (limit: ${result.limit} bytes).`,
          },
        ],
        isError: true,
      };
    }

    // Extract the hash from the URL and construct a deep link
    const url = result.url;
    const hash = url.split('#')[1] ?? '';
    const deepLink = `diagrammo://open?dgmo=${hash}`;

    // When a saved file path is given, open THAT file in the app (via the .dgmo
    // file association) so it stays the single editable source — in-app edits
    // autosave back to disk. Otherwise hand off the diagram via deep link.
    // argv, never a shell string: filePath is model-supplied, and /bin/sh
    // expands $(...) and backticks even inside JSON.stringify's double quotes.
    const openArgs = filePath ? ['-a', 'Diagrammo', filePath] : [deepLink];
    const successText = filePath
      ? `Opened ${filePath} in Diagrammo app (live editing — in-app changes save back to this file).`
      : 'Opened diagram in Diagrammo app.';

    return new Promise((resolve) => {
      // execFile's callback is sync-typed; wrap the async body in a void IIFE
      // so the Promise return doesn't violate @typescript-eslint/no-misused-promises.
      execFile('open', openArgs, (error) => {
        void (async () => {
          if (error) {
            // Fallback: render to SVG and open in browser
            try {
              const rendered = await renderPipeline(dgmo, {
                theme: 'light',
                palette: 'slate',
              });
              if (!rendered.svg) {
                resolve({
                  content: [
                    {
                      type: 'text' as const,
                      text: `App not installed and render failed: ${rendered.error}`,
                    },
                  ],
                  isError: true,
                });
                return;
              }
              const paletteConfig = getPalette('slate');
              const html = buildPreviewHtml({
                svg: rendered.svg,
                title: 'Diagram Preview',
                dgmoSource: dgmo,
                palette: paletteConfig,
                shareUrl: url,
                theme: 'light',
              });
              const filePath = writeTempHtml(html, 'dgmo-preview');
              await openInBrowser(filePath);
              resolve({
                content: [
                  {
                    type: 'text' as const,
                    text: `Diagrammo app not found — opened preview in browser: ${filePath}`,
                  },
                ],
              });
            } catch (fallbackErr) {
              resolve({
                content: [
                  {
                    type: 'text' as const,
                    text: `Failed to open Diagrammo app and browser fallback failed: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`,
                  },
                ],
                isError: true,
              });
            }
          } else {
            resolve({
              content: [
                {
                  type: 'text' as const,
                  text: successText,
                },
              ],
            });
          }
        })();
      });
    });
  }
);

// --- Tool: check_app_installed ---

tool(
  'check_app_installed',
  'Check whether the Diagrammo desktop app is installed. Returns a sentence naming the output route the product prefers, plus JSON `{ installed, paths, platform }`. Detection is macOS-only; other platforms always report not installed. The answer does not change within a session, so one call is enough before deciding how to show a diagram: when installed, the preferred route is open_in_app with `filePath`; otherwise share_diagram.',
  {},
  {
    title: 'Check Diagrammo App Installed',
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
  () => {
    const { installed, paths } = detectDesktopApp();
    const text = installed
      ? `Diagrammo desktop app IS installed (${paths.join(', ')}). Preferred output: save the .dgmo source, then open that file live with open_in_app({ filePath }). Do not render a PNG or open an online URL unless the user explicitly asks.`
      : process.platform === 'darwin'
        ? 'Diagrammo desktop app is NOT installed. Default output: online share URL (share_diagram + open the URL).'
        : 'Desktop-app detection is macOS-only; assume not installed. Default output: online share URL (share_diagram + open the URL).';
    return {
      content: [
        { type: 'text' as const, text },
        {
          type: 'text' as const,
          text: JSON.stringify({
            installed,
            paths,
            platform: process.platform,
          }),
        },
      ],
    };
  }
);

// --- Tool 4: list_chart_types ---

tool(
  'list_chart_types',
  'List all supported DGMO chart types with descriptions, grouped by family and, in data and business, by purpose.',
  {},
  {
    title: 'List Chart Types',
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  },
  () => {
    // 🔴 `CHART_TYPE_DESCRIPTIONS` is a bare Record and carries no metadata, so
    // the `internal` flag is invisible from here — cross-look-up into
    // `chartTypes`. An internal type routes but is never OFFERED: nobody hand-
    // authors a `live-link`, since it needs a diagram id only its publisher has.
    const internal = internalChartTypeIds(chartTypes);
    const types = Object.keys(CHART_TYPE_DESCRIPTIONS).filter(
      (id) => !internal.has(id)
    );
    // Beta is a MARK, not a filter — the type is still offered and still
    // suggested. It is said out loud so a model choosing one on somebody's
    // behalf can mention that it is unfinished (dgmo issue #221).
    const beta = betaChartTypeIds(chartTypes);
    const line = (id: string) => {
      const desc = CHART_TYPE_DESCRIPTIONS[id];
      const mark = beta.has(id) ? ' [beta — expect rough edges]' : '';
      return desc ? `- ${id}${mark}: ${desc}` : `- ${id}${mark}`;
    };
    // Grouped by the registry's families, and inside data and business by
    // purpose sub-head — the same map as the app's picker and the docs
    // (diagrammo/diagrammo#1970). Only the grouping is new; every type above
    // is still listed.
    const blocks = groupChartTypes(types).map(({ family, groups }) =>
      [
        `## ${family}`,
        ...groups.map(({ subhead, ids }) =>
          [...(subhead ? [`### ${subhead}`] : []), ...ids.map(line)].join('\n')
        ),
      ].join('\n\n')
    );
    return {
      content: [
        {
          type: 'text' as const,
          text: `Supported chart types (${types.length}):\n\n${blocks.join('\n\n')}`,
        },
      ],
    };
  }
);

// --- Tool 5: get_language_reference ---

tool(
  'get_language_reference',
  "Get the DGMO language reference. With `chart_type`, returns that type's section plus the universal rules every diagram follows (the closed color set, titles, categorize-and-color). Without it, returns the entire reference for all chart types, which is very large (hundreds of KB); pass `chart_type` whenever the type is known. Errors when the type has no documented section — call list_chart_types for the valid ids. suggest_chart_type already appends the chosen type's section, so a call here is only needed after the user picks a type or when switching types.",
  {
    chart_type: chartTypeIdSchema
      .optional()
      .describe(
        'Optional chart type to get reference for (e.g. "sequence", "flowchart", "bar")'
      ),
  },
  {
    title: 'Get DGMO Language Reference',
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  },
  ({ chart_type }) => {
    let content: string;
    try {
      content = resolveLanguageReference();
    } catch {
      return {
        content: [
          {
            type: 'text' as const,
            text: 'Could not find language-reference.md. Is @diagrammo/dgmo installed?',
          },
        ],
        isError: true,
      };
    }

    if (chart_type) {
      const section = sliceWithColorRule(content, chart_type);
      if (!section) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `No section found for chart type "${chart_type}". Use list_chart_types to see available types.`,
            },
          ],
          isError: true,
        };
      }
      return { content: [{ type: 'text' as const, text: section }] };
    }

    return { content: [{ type: 'text' as const, text: content }] };
  }
);

// --- Tool 6: preview_diagram ---

tool(
  'preview_diagram',
  'Render one or more DGMO diagrams and open an HTML preview in the browser. Supports theme toggle and optional source display. For DGMO syntax call get_language_reference.',
  {
    diagrams: z
      .array(
        z.object({
          title: z
            .string()
            .optional()
            .describe('Optional title for this diagram'),
          dgmo: z
            .string()
            .describe(
              'DGMO diagram markup. For syntax call get_language_reference.'
            ),
        })
      )
      .min(1)
      .describe('One or more diagrams to preview'),
    // Default aligned with render_diagram and the canonical embed block
    // (BL-114): light across all rendering tools.
    theme: z.enum(['light', 'dark']).default('light').describe('Color theme'),
    palette: z
      .string()
      .optional()
      .describe(
        "Color palette for the page and every diagram. Given, it beats each diagram's own palette line; omitted, each diagram uses its own, and the page uses slate."
      ),
    include_source: z
      .boolean()
      .default(true)
      .describe('Show DGMO source in collapsible blocks'),
  },
  {
    title: 'Preview Diagram',
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true,
  },
  async ({ diagrams, theme, palette, include_source }) => {
    // Surface the palette fallback warning rather than dropping it (110.2 AC3).
    const paletteNotes: string[] = [];
    const paletteConfig = resolvePaletteOrFallback(palette ?? 'slate', (m) =>
      paletteNotes.push(m)
    );
    const results = await Promise.all(
      diagrams.map(async (d) => {
        const { svg, error } = await renderPipeline(d.dgmo, {
          theme,
          paletteOverride: palette,
        });
        return { title: d.title, dgmo: d.dgmo, svg, error };
      })
    );

    const successes = results.filter((r) => r.svg);
    const failures = results.filter((r) => !r.svg);

    if (successes.length === 0) {
      return {
        content: [
          {
            type: 'text' as const,
            text:
              'All diagrams failed to render:\n' +
              failures
                // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- an empty title must still read 'untitled'
                .map((f) => `- ${f.title || 'untitled'}: ${f.error}`)
                .join('\n'),
          },
        ],
        isError: true,
      };
    }

    let html: string;
    if (diagrams.length === 1 && successes.length === 1) {
      // Single diagram → simple preview
      const r = results[0];
      const shareResult = encodeDiagramUrl(r.dgmo);
      const shareUrl = shareResult.error ? undefined : shareResult.url;
      html = buildPreviewHtml({
        svg: r.svg!,
        title: r.title,
        dgmoSource: include_source ? r.dgmo : undefined,
        palette: paletteConfig,
        shareUrl,
        theme,
      });
    } else {
      // Multiple diagrams → report layout
      const sections: ReportSection[] = results.map((r) => ({
        // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- an empty title must still read 'Untitled'
        title: r.title || 'Untitled',
        svg: r.svg,
        dgmoSource: r.dgmo,
        error: r.error ?? undefined,
      }));
      html = buildReportHtml({
        title: 'Diagram Preview',
        sections,
        palette: paletteConfig,
        includeSource: include_source,
        theme,
      });
    }

    const filePath = writeTempHtml(html, 'dgmo-preview');
    await openInBrowser(filePath);

    let message = `Opened preview in browser: ${filePath}`;
    if (failures.length > 0) {
      message +=
        '\n\nWarning — some diagrams failed to render:\n' +
        failures
          // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- an empty title must still read 'untitled'
          .map((f) => `- ${f.title || 'untitled'}: ${f.error}`)
          .join('\n');
    }
    if (paletteNotes.length > 0) {
      message += '\n\n' + paletteNotes.join('\n');
    }

    return {
      content: [{ type: 'text' as const, text: message }],
    };
  }
);

// --- Tool 7: generate_report ---

tool(
  'generate_report',
  'Generate a polished HTML report with multiple DGMO diagrams, table of contents, and optional source blocks. Opens in browser by default. For DGMO syntax call get_language_reference.',
  {
    title: z.string().describe('Report title'),
    subtitle: z.string().optional().describe('Optional subtitle'),
    sections: z
      .array(
        z.object({
          title: z.string().describe('Section title'),
          description: z
            .string()
            .optional()
            .describe('Optional section description'),
          dgmo: z
            .string()
            .describe(
              'DGMO diagram markup. For syntax call get_language_reference.'
            ),
        })
      )
      .min(1)
      .describe('Report sections, each with a diagram'),
    // Default aligned with render_diagram and the canonical embed block
    // (BL-114): light across all rendering tools.
    theme: z.enum(['light', 'dark']).default('light').describe('Color theme'),
    palette: z
      .string()
      .optional()
      .describe(
        "Color palette for the page and every diagram. Given, it beats each diagram's own palette line; omitted, each diagram uses its own, and the page uses slate."
      ),
    include_source: z
      .boolean()
      .default(true)
      .describe('Show DGMO source in collapsible blocks'),
    open: z.boolean().default(true).describe('Open the report in the browser'),
  },
  {
    title: 'Generate Report',
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true,
  },
  async ({
    title,
    subtitle,
    sections: inputSections,
    theme,
    palette,
    include_source,
    open,
  }) => {
    const paletteConfig = getPalette(palette ?? 'slate');
    const results = await Promise.all(
      inputSections.map(async (s) => {
        const { svg, error } = await renderPipeline(s.dgmo, {
          theme,
          paletteOverride: palette,
        });
        return { ...s, svg, error };
      })
    );

    const successes = results.filter((r) => r.svg);
    const failures = results.filter((r) => !r.svg);

    if (successes.length === 0) {
      return {
        content: [
          {
            type: 'text' as const,
            text:
              'All sections failed to render:\n' +
              failures.map((f) => `- ${f.title}: ${f.error}`).join('\n'),
          },
        ],
        isError: true,
      };
    }

    const sections: ReportSection[] = results.map((r) => ({
      title: r.title,
      description: r.description,
      svg: r.svg,
      dgmoSource: r.dgmo,
      error: r.error ?? undefined,
    }));

    const html = buildReportHtml({
      title,
      subtitle,
      sections,
      palette: paletteConfig,
      includeSource: include_source,
      theme,
    });

    const filePath = writeTempHtml(html, 'dgmo-report');

    if (open) {
      await openInBrowser(filePath);
    }

    let message = open
      ? `Opened report in browser: ${filePath}`
      : `Report saved to: ${filePath}`;
    if (failures.length > 0) {
      message +=
        '\n\nWarning — some sections failed to render:\n' +
        failures.map((f) => `- ${f.title}: ${f.error}`).join('\n');
    }

    return {
      content: [{ type: 'text' as const, text: message }],
    };
  }
);

// --- Tool 8: validate_diagram ---

tool(
  'validate_diagram',
  'Validate DGMO markup without rendering. Returns structured parse errors and warnings. Much faster than render_diagram — use this to check syntax before rendering.',
  {
    dgmo: z.string().describe('DGMO diagram markup to validate'),
  },
  async ({ dgmo }) => {
    // The render gate's input caps, so validate and render agree.
    const tooLarge = inputSizeError(dgmo);
    if (tooLarge !== null) {
      return {
        content: [{ type: 'text' as const, text: tooLarge }],
        isError: true,
      };
    }
    const chartType = parseDgmoChartType(dgmo);
    // Maps need the RESOLVER, not just the parser: place names, route/edge
    // endpoints, and `as`/label references are all resolved (and errored) in
    // resolveMap, which the pure parser never runs. Without this, an unknown
    // place or a broken route leg validates clean here yet fails in the app.
    // resolveMap seeds its diagnostics with the parse diagnostics, so its list
    // is the complete set. Fall back to parse-only if the resolver throws.
    let diagnostics;
    if (chartType === 'map') {
      try {
        const data = await getMapData();
        diagnostics = resolveMap(parseMap(dgmo), data).diagnostics.slice();
      } catch {
        diagnostics = parseDgmo(dgmo).diagnostics;
      }
    } else {
      diagnostics = parseDgmo(dgmo).diagnostics;
    }
    // Flowcharts get an extra structural gate (orphan nodes, one-way decisions),
    // mirroring the render gate so validate and render agree.
    if (chartType === 'flowchart') {
      diagnostics.push(...validateFlowchartStructure(dgmo));
    }
    // Invalid colors (hex/CSS) are blocking here even when the library classed
    // them a warning — named palette colors are mandatory (see render gate).
    const isBlocking = (d: (typeof diagnostics)[number]) =>
      d.severity === 'error' || d.code === INVALID_COLOR_CODE;
    const errors = diagnostics.filter(isBlocking);
    const warnings = diagnostics.filter((d) => !isBlocking(d));

    if (errors.length === 0 && warnings.length === 0) {
      const typeLabel = chartType ? `${chartType} diagram` : 'diagram';
      return {
        content: [
          {
            type: 'text' as const,
            text: `Valid ${typeLabel} — no errors or warnings.`,
          },
        ],
      };
    }

    const typeLabel = chartType ? ` in ${chartType} diagram` : '';
    const parts: string[] = [];

    if (errors.length > 0) {
      parts.push(
        `${errors.length} error${errors.length > 1 ? 's' : ''}${warnings.length > 0 ? `, ${warnings.length} warning${warnings.length > 1 ? 's' : ''}` : ''}${typeLabel}\n`
      );
      parts.push('Errors:');
      for (const e of errors) parts.push(`  ${formatDgmoError(e)}`);
    }

    if (warnings.length > 0) {
      if (errors.length === 0) {
        parts.push(
          `Valid with ${warnings.length} warning${warnings.length > 1 ? 's' : ''}${typeLabel}\n`
        );
      } else {
        parts.push('');
      }
      parts.push('Warnings:');
      for (const w of warnings) parts.push(`  ${formatDgmoError(w)}`);
    }

    return {
      content: [{ type: 'text' as const, text: parts.join('\n') }],
      isError: errors.length > 0,
    };
  }
);

// --- Tool 9: suggest_chart_type ---

/** Option labels for the ASK-THE-USER choice lists. */
const OPTION_LETTERS = 'ABCDEFGH';

/**
 * The variants a candidate's prompt asked for, one phrase each: "Donut
 * (pie-donut) — use `hole`". The switch is named when the registry records
 * one; otherwise the variant's id points at its part of the type's reference
 * (diagrammo/diagrammo#1945).
 */
function variantLines(r: ChartTypeScore): string[] {
  return (r.variants ?? []).map(
    (v) => `${v.name} (${v.id})${v.produces ? ` — use \`${v.produces}\`` : ''}`
  );
}

/**
 * Format ranked candidates for Claude. Locked-in layout so the tool output
 * is easy to parse at a glance and remains stable across releases.
 *
 * The output is also the enforcement point for the "ask, don't guess" flow:
 * when the scorer is not confident (no real trigger matched → `fellBack`, or
 * the top two are equally plausible → `ambiguous`) it returns a directive that
 * tells the caller to present the candidates to the user and WAIT, instead of
 * silently picking one. This rides the MCP tool text so it reaches every
 * client, not just surfaces that load the skill.
 */
export function formatSuggestions(
  ranked: readonly ChartTypeScore[],
  fellBack: boolean,
  confidenceBanner: 'high' | 'medium' | 'ambiguous'
): string {
  // No real trigger fired — we genuinely don't know. Ask the user; never guess.
  if (ranked.length === 0 || fellBack) {
    const fallbacks = chartTypes.filter((c) => c.fallback);
    return [
      '⚠️ ASK THE USER — no chart type clearly matches this request.',
      'Do not guess a type. Ask the user which of these general-purpose options fits, or to describe their data/intent in more detail:',
      '',
      ...fallbacks.map(
        (c, i) => `  [${OPTION_LETTERS[i]}] ${c.id} — ${c.description}`
      ),
      '',
      'If none fit, call `mcp__dgmo__list_chart_types` for the full list. Wait for the user to choose before generating any diagram.',
    ].join('\n');
  }

  const top3 = ranked.slice(0, 3);

  // Two or more types are equally plausible — present the choice, don't pick one.
  if (confidenceBanner === 'ambiguous') {
    const lines = [
      '⚠️ ASK THE USER — these chart types are equally plausible; do not pick one yourself.',
      'Present these options to the user and wait for their choice before generating:',
      '',
    ];
    for (const [i, r] of top3.entries()) {
      lines.push(
        `  [${OPTION_LETTERS[i]}] ${r.type.id} — ${r.type.description}`
      );
      if (r.matched.length)
        lines.push(`      matched: ${r.matched.join(', ')}`);
      for (const v of variantLines(r)) lines.push(`      variant: ${v}`);
      if (hasExamples(r.type.id))
        lines.push(
          `      starter template, once chosen: mcp__dgmo__get_examples('${r.type.id}')`
        );
    }
    return lines.join('\n');
  }

  // Confident enough to proceed with the top match.
  const banner =
    confidenceBanner === 'high'
      ? 'Confidence: high — use the top match below.'
      : 'Confidence: medium — use the top match below; the runner-up is also plausible if the context points that way.';

  const lines: string[] = [banner, ''];
  for (const [i, r] of top3.entries()) {
    const label = i === 0 ? 'Top match' : 'Secondary';
    lines.push(`${label}: ${r.type.id}`);
    lines.push(`  Description: ${r.type.description}`);
    lines.push(
      `  Matched triggers: ${r.matched.join(', ') || '(none — secondary score from description)'}`
    );
    for (const v of variantLines(r)) lines.push(`  Variant: ${v}`);
    if (hasExamples(r.type.id))
      lines.push(
        `  For a starter template, call mcp__dgmo__get_examples('${r.type.id}').`
      );
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

tool(
  'suggest_chart_type',
  "Suggest the best DGMO chart type for a user's plain-English diagram request.\n\nCall this first when creating a new diagram: it ranks the chart types against the request and, on a confident pick, appends that type's language-reference section, so no separate get_language_reference call is needed. It is not needed when editing an existing diagram, whose first line already declares its type.\n\nReturns one of two shapes: (1) a confident pick (high/medium) with the top match's syntax, or (2) an '⚠️ ASK THE USER' result when the choice is ambiguous or nothing matched. On an ASK-THE-USER result, present the listed candidates to the user and wait for their choice before generating, because the request alone does not settle which type they want.",
  {
    prompt: z
      .string()
      .trim()
      .min(3)
      .max(5000)
      .describe("User's plain-English diagram request"),
  },
  ({ prompt }) => {
    const { ranked, confidence, fellBack } = suggestChartTypes(prompt);
    let text = formatSuggestions(ranked, fellBack, confidence);

    // Workflow-driven fetch (AC14/ADR-5): since this tool is "ALWAYS CALL
    // FIRST", ride that step to deliver the chosen type's syntax. Append the
    // top match's per-type reference block so the model gets it without a
    // separate get_language_reference round-trip it might skip. Skip it when the
    // choice is ambiguous — we're asking the user to pick, so there is no single
    // "top match" syntax to deliver yet (they fetch it after choosing).
    if (!fellBack && confidence !== 'ambiguous' && ranked.length > 0) {
      try {
        const section = sliceWithColorRule(
          resolveLanguageReference(),
          ranked[0].type.id
        );
        if (section) {
          text += `\n\n---\nLanguage reference for ${ranked[0].type.id} (Tier 1):\n\n${section}`;
        }
      } catch {
        // reference unavailable — suggestions alone are still useful
      }
    }

    return {
      content: [{ type: 'text' as const, text }],
    };
  }
);

// --- Tool 10: get_examples ---

function resolveGalleryPath(): string {
  // Staged into our own dist/ at build time; see src/asset-roots.ts.
  for (const root of assetRoots()) {
    const galleryPath = join(root, 'gallery', 'fixtures');
    try {
      readdirSync(galleryPath); // throws if not found
      return galleryPath;
    } catch {
      /* try the next root */
    }
  }
  throw new Error(
    'gallery/fixtures not found in any asset root. It is staged into dist/ ' +
      'by scripts/stage-assets.mjs — this build is incomplete.'
  );
}

/**
 * Every example in the gallery, as a `/`-separated path relative to it without
 * `.dgmo` — `sequence-basic` at the top level, `raci/minimal` in a directory
 * named for its chart type. Recursive because the gallery files some types one
 * level down, and a top-level read made those invisible (diagrammo/diagrammo#854).
 */
function listExamples(galleryPath: string): string[] {
  return readdirSync(galleryPath, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.dgmo'))
    .map((f) => f.split(sep).join('/').slice(0, -'.dgmo'.length))
    .sort();
}

/**
 * Whether an example belongs to `chartType`: `<type>.dgmo` or `<type>-*.dgmo`
 * at the top level, or anything under a `<type>/` directory.
 */
function isExampleFor(name: string, chartType: string): boolean {
  const slash = name.indexOf('/');
  if (slash !== -1) return name.slice(0, slash) === chartType;
  return name === chartType || name.startsWith(chartType + '-');
}

/**
 * Whether `get_examples(chartType)` has anything to return, so a suggestion
 * never points a caller at a call that can only answer with an error.
 */
function hasExamples(chartType: string): boolean {
  try {
    return listExamples(resolveGalleryPath()).some((n) =>
      isExampleFor(n, chartType)
    );
  } catch {
    return false;
  }
}

tool(
  'get_examples',
  'Get example DGMO diagrams for a chart type. Returns real-world examples from the gallery that demonstrate syntax patterns. Use these as few-shot references when generating new diagrams.',
  {
    chart_type: chartTypeIdSchema
      .optional()
      .describe(
        'Chart type to get examples for (e.g. "sequence", "infra", "bar"). Omit to list all available example names.'
      ),
  },
  ({ chart_type }) => {
    let galleryPath: string;
    try {
      galleryPath = resolveGalleryPath();
    } catch {
      return {
        content: [
          {
            type: 'text' as const,
            text: 'Could not find gallery fixtures. Is @diagrammo/dgmo installed?',
          },
        ],
        isError: true,
      };
    }

    let names: string[];
    try {
      names = listExamples(galleryPath);
    } catch {
      return {
        content: [
          { type: 'text' as const, text: 'Could not read gallery directory.' },
        ],
        isError: true,
      };
    }

    // If no chart_type, return a listing of all available examples
    if (!chart_type) {
      return {
        content: [
          {
            type: 'text' as const,
            text: `Available examples (${names.length}):\n\n${names.map((n) => `- ${n}`).join('\n')}\n\nCall get_examples with a chart_type to see the full DGMO source.`,
          },
        ],
      };
    }

    const matching = names.filter((n) => isExampleFor(n, chart_type));

    if (matching.length === 0) {
      return {
        content: [
          {
            type: 'text' as const,
            text: `No examples found for "${chart_type}". Use get_examples() without arguments to see all available examples.`,
          },
        ],
        isError: true,
      };
    }

    // Cap at 5 examples to avoid overwhelming context
    const toShow = matching.slice(0, 5);
    const parts = toShow.map((n) => {
      const content = readFileSync(join(galleryPath, `${n}.dgmo`), 'utf-8');
      return `## ${n}\n\n\`\`\`dgmo\n${content.trim()}\n\`\`\``;
    });

    let text = parts.join('\n\n---\n\n');
    if (matching.length > 5) {
      text += `\n\n(Showing 5 of ${matching.length} examples)`;
    }

    return {
      content: [{ type: 'text' as const, text }],
    };
  }
);

// --- Space tools: put_space_diagram, get_space_diagram, list_space_diagrams ---
//
// Write and read a diagram in a Diagrammo Cloud space with a space API key
// (#1094), through the same client as `dgmo put` / `get` / `ls` — never a second
// one. The key comes from this server's environment, never a tool argument, so
// it stays out of the transcript.

type ToolResult = {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
};

const errorResult = (text: string): ToolResult => ({
  content: [{ type: 'text' as const, text }],
  isError: true,
});

/** Run `act` against the space, or explain why it cannot run. */
async function withSpace(
  spaceId: string,
  act: (target: CloudSpaceTarget) => Promise<ToolResult>
): Promise<ToolResult> {
  const apiKey = process.env['DGMO_API_KEY']?.trim();
  if (!apiKey)
    return errorResult(
      "DGMO_API_KEY is not set in the MCP server's environment. Sign in at https://online.diagrammo.app/account, make a space API key under API keys, and add it to the server's env config. The panel that shows the new key also shows the space id this tool needs."
    );
  try {
    return await act({ apiKey, spaceId });
  } catch (err) {
    return errorResult(
      err instanceof CloudSpaceError ? err.message : String(err)
    );
  }
}

const jsonResult = (value: unknown): ToolResult => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
});

const SPACE_ID = z
  .string()
  .min(1)
  .describe(
    'The space the API key belongs to (the key does not name it). Shown beside the key when it is made at https://online.diagrammo.app/account.'
  );
const FOLDER = z
  .string()
  .optional()
  .describe(
    'Folder path from the space root, e.g. "docs/architecture". Omit for the root.'
  );

tool(
  'put_space_diagram',
  'Write a DGMO diagram into a Diagrammo Cloud space, by folder and title: updates the diagram with that title in that folder, or creates it (private) when there is none. Re-sending identical source changes nothing. Returns JSON `{ action: "created" | "updated", id, title, folder, version }`. Folders on `folder` that do not exist yet are created; a path past the Cloud\'s folder depth or per-space folder limit is refused, the error names which limit, and none of its folders are created. Needs DGMO_API_KEY (a space API key) in the server environment. Errors name the cause: 400 folder path too deep or a segment that is not a folder name, 401 bad or revoked key, 403 not allowed or the space\'s folder limit reached, 404 no such space, 409 another write landed first (call again). Call validate_diagram first; this does not validate.',
  {
    space_id: SPACE_ID,
    title: z.string().min(1).describe('Diagram title within the folder.'),
    dgmo: z.string().describe('DGMO diagram markup'),
    folder: FOLDER,
  },
  {
    title: 'Put Space Diagram',
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
    idempotentHint: true,
  },
  async ({ space_id, title, dgmo, folder }) => {
    // putSpaceDiagram reads the chart type from the text, which infers it from
    // the whole text when no line names it: hold it to the render gate's
    // length cap first (diagrammo/diagrammo#2793).
    const tooLong = textLengthError(dgmo);
    if (tooLong !== null) return errorResult(tooLong);
    return withSpace(space_id, async (target) =>
      jsonResult(
        await putSpaceDiagram(target, {
          source: dgmo,
          title,
          ...(folder === undefined ? {} : { folder }),
        })
      )
    );
  }
);

tool(
  'get_space_diagram',
  'Read a diagram from a Diagrammo Cloud space, by `id` or by `title` in `folder`. Titles match case-insensitively. Returns JSON `{ id, title, folder, chartType, version, updatedAt, source }`. Needs DGMO_API_KEY (a space API key) in the server environment. Errors when the key is refused (401/403) or nothing matches (404); list_space_diagrams shows what is there.',
  {
    space_id: SPACE_ID,
    id: z
      .string()
      .optional()
      .describe('Diagram id. Takes precedence over title.'),
    title: z
      .string()
      .optional()
      .describe('Diagram title, when no id is given.'),
    folder: FOLDER,
  },
  {
    title: 'Get Space Diagram',
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: true,
    idempotentHint: true,
  },
  async ({ space_id, id, title, folder }) => {
    if (!id && !title) return errorResult('Pass either `id` or `title`.');
    return withSpace(space_id, async (target) =>
      jsonResult(
        await getSpaceDiagram(
          target,
          id
            ? { id }
            : {
                title: title ?? '',
                ...(folder === undefined ? {} : { folder }),
              }
        )
      )
    );
  }
);

tool(
  'list_space_diagrams',
  'List every diagram in a Diagrammo Cloud space. Returns JSON `{ diagrams: [{ id, title, folder, chartType, version, updatedAt }] }`, sorted by folder then title. Needs DGMO_API_KEY (a space API key) in the server environment.',
  { space_id: SPACE_ID },
  {
    title: 'List Space Diagrams',
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: true,
    idempotentHint: true,
  },
  async ({ space_id }) =>
    withSpace(space_id, async (target) =>
      jsonResult({ diagrams: await listSpaceDiagrams(target) })
    )
);

// ---------------------------------------------------------------------------
// Server construction
// ---------------------------------------------------------------------------

/** Resolves once the event loop has gone round: pending I/O, a closed socket among it, is through. */
function afterPendingIo(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Over HTTP one request can batch several calls, and the SDK starts them all
 * at once. Layout is synchronous, so they ran back to back with no turn of the
 * event loop between them: a client that hung up was noticed only after the
 * whole batch had rendered, and every other request waited for it
 * (diagrammo/diagrammo#2795). The wrapper this returns runs one server's calls
 * one after another, lets pending I/O through before each, and skips a call
 * whose request was aborted meanwhile — the SDK aborts every in-flight call's
 * signal when the response closes.
 */
function oneCallAtATime(): (
  cb: ToolCallback<z.ZodRawShape>
) => ToolCallback<z.ZodRawShape> {
  let previous: Promise<unknown> = Promise.resolve();
  return (cb) =>
    ((...args: unknown[]) => {
      // The SDK passes the request's extra last: (args, extra) or (extra).
      const extra = args[args.length - 1] as { signal: AbortSignal };
      const turn = previous.then(async () => {
        await afterPendingIo();
        if (extra.signal.aborted) {
          return {
            content: [
              {
                type: 'text' as const,
                text: 'Request aborted before this call ran.',
              },
            ],
            isError: true,
          };
        }
        return (cb as (...a: unknown[]) => unknown)(...args);
      });
      previous = turn.catch(() => undefined);
      return turn;
    }) as ToolCallback<z.ZodRawShape>;
}

/**
 * Build a server carrying every recorded tool. Call it once for stdio, or once
 * per request for HTTP — nothing is shared between the servers it returns.
 *
 * @param mode  which transport this server will speak, since that decides
 *              whether the machine-local tools are on offer.
 */
export function createServer(mode: 'stdio' | 'http' = RUNTIME.mode): McpServer {
  const server = new McpServer({
    name: 'dgmo',
    version: PACKAGE_VERSION,
  });

  const queued = mode === 'http' ? oneCallAtATime() : undefined;
  const registered = new Map<string, ReturnType<McpServer['tool']>>();
  for (const {
    name,
    description,
    paramsSchema,
    annotations,
    cb: recordedCb,
  } of RECORDED_TOOLS) {
    const cb = queued ? queued(recordedCb) : recordedCb;
    registered.set(
      name,
      annotations
        ? server.tool(name, description, paramsSchema, annotations, cb)
        : server.tool(name, description, paramsSchema, cb)
    );
  }

  if (mode === 'http') {
    for (const name of MACHINE_LOCAL_TOOLS) registered.get(name)?.disable();
  }

  return server;
}

// Exported so the test harness can connect it to an in-memory transport
// (tests/tools.test.ts) instead of stdio. The stdio bootstrap below is guarded
// by DGMO_MCP_TEST so importing this module in Vitest does not grab stdin and
// hang.
export const server = createServer('stdio');

// ---------------------------------------------------------------------------
// Start server
// ---------------------------------------------------------------------------

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(USAGE);
    return;
  }

  if (RUNTIME.mode === 'http') {
    // Anything written to stdout in HTTP mode is just console noise, but in
    // stdio mode stdout IS the protocol — so every line this server prints
    // about itself goes to stderr, in both modes, without exception.
    const handle = await startHttpServer(RUNTIME, () => createServer('http'));
    process.stderr.write(
      `dgmo MCP server listening on http://${RUNTIME.host}:${handle.port}${RUNTIME.path}\n`
    );
    if (RUNTIME.exposedWithoutAllowList) {
      process.stderr.write(
        `dgmo-mcp: warning — bound to ${RUNTIME.host}, which is not loopback, and this server has no ` +
          `authentication of its own. Requests are accepted only for the loopback Host headers ` +
          `until you name others with --allow-host. Put your own auth in front of it.\n`
      );
    }
    return;
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// Skip the stdio bootstrap under test (the harness drives the server over an
// in-memory transport). DGMO_MCP_TEST is set by vitest.config.ts.
if (!process.env['DGMO_MCP_TEST']) {
  main().catch((err) => {
    console.error('Failed to start dgmo MCP server:', err);
    process.exit(1);
  });
}
