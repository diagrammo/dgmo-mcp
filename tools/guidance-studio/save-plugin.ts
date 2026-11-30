// ============================================================
// save-plugin.ts — dev-server-only Vite middleware for the guidance studio.
//
// `apply: 'serve'` keeps it out of any production build; it is never imported by
// src/index.ts, and tools/ never ships (package.json files: ["dist"]). All
// handlers run SERVER-SIDE in the Vite Node context — never the browser (F12):
//   GET  /coverage        → has-tips/empty per raw TYPE block (35), live from disk
//   GET  /guidance?type=  → the type's current full TIPS block (or a template)
//   POST /guidance        → validated, atomic write-back to language-reference.md
//   GET  /datasets?type=  → manifest entries (filtered to suitsTypes when ?type=)
//   POST /run             → claude -p → renderPipeline → { dgmo, svg, png, … }
//
// The heavy render path is the EXACT shipped one: we dynamic-import the BUILT
// `dist/render-helpers.js` (F13 — built output, not raw ../../src/*.ts), so
// `require.resolve`/font bundling run in plain Node. `pnpm studio` builds first.
// ============================================================
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import { writeFileSync, readFileSync, existsSync, renameSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { currentTipsBlock, tipsCoverage } from './validate-tips';
import {
  extractSection,
  extractColorRule,
  extractTitleRule,
  extractCategorizeRule,
} from '../../src/reference';
import { assetRoots } from '../../src/asset-roots';
import type * as RenderHelpersModule from '../../src/render-helpers';

const TIPS_BLOCK_RE = /<!--\s*TIPS start\s*-->[\s\S]*?<!--\s*TIPS end\s*-->/;

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(here, '../..'); // dgmo-mcp/
// The language reference, found the way the server finds it (src/asset-roots.ts):
// the sibling dgmo source in the workspace, else the installed devDependency's
// copy — so a checkout with no sibling, like GitHub's CI runner, still has one
// (#1012). Neither present → the sibling path, which the read errors name.
const REF_PATH =
  assetRoots()
    .map((root) => path.join(root, 'docs', 'language-reference.md'))
    .find((p) => existsSync(p)) ??
  path.join(here, '../../../dgmo/docs/language-reference.md');
const DATASETS_DIR = path.join(here, 'datasets');
// Persisted manual runs ("trials"). Survives a browser refresh AND a dev-server
// restart — build-gallery.mjs only ever rewrites gallery.json + gallery/, never
// this file — so a hand-run diagram isn't lost back to the baseline gallery.
// Keyed type → idx → { prompt, sig, result, ts }. The base64 PNG lives inline
// (a disk file, not localStorage), so there are no image files to serve.
const TRIALS_PATH = path.join(here, 'trial-runs.json');
// Target the ESM build (.mjs) explicitly — robust regardless of Node's CJS
// named-export interop. `pnpm studio` runs `pnpm build` first so this exists.
const RENDER_HELPERS_PATH = path.join(REPO_ROOT, 'dist/render-helpers.js');
const RENDER_HELPERS = pathToFileURL(RENDER_HELPERS_PATH).href;

type RenderHelpers = typeof RenderHelpersModule;
let helpersPromise: Promise<RenderHelpers> | null = null;
/** Load the built render helpers once (dynamic import → plain Node runtime). */
function loadHelpers(): Promise<RenderHelpers> {
  if (!helpersPromise) {
    if (!existsSync(RENDER_HELPERS_PATH))
      throw new Error(
        'dist/render-helpers.js missing — run `pnpm build` first'
      );
    helpersPromise = import(RENDER_HELPERS) as Promise<RenderHelpers>;
  }
  return helpersPromise;
}

const EMPTY_TIPS_TEMPLATE =
  '<!-- TIPS start -->\n**Styling tips:** \n<!-- TIPS end -->';

interface Dataset {
  id: string;
  label: string;
  suitsTypes: string[];
  data: unknown;
}

function readTrials(): Record<string, Record<string, unknown>> {
  if (!existsSync(TRIALS_PATH)) return {};
  try {
    return JSON.parse(readFileSync(TRIALS_PATH, 'utf8'));
  } catch {
    return {}; // corrupt scratch file — start fresh rather than crash the studio
  }
}

function readManifest(): { id: string; label: string; suitsTypes: string[] }[] {
  const p = path.join(DATASETS_DIR, 'manifest.json');
  if (!existsSync(p)) return [];
  return JSON.parse(readFileSync(p, 'utf8'));
}

/** A dataset id is a bare file stem — no separator, no `..` (#1500). */
function isDatasetId(id: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(id);
}

function readDataset(id: string): Dataset | null {
  if (!isDatasetId(id)) return null;
  // Belt and braces: the resolved file must still sit inside DATASETS_DIR.
  const p = path.resolve(DATASETS_DIR, `${id}.json`);
  if (!p.startsWith(DATASETS_DIR + path.sep) || !existsSync(p)) return null;
  return JSON.parse(readFileSync(p, 'utf8'));
}

/** Pull the prose body out of a full TIPS block (anchors stripped). */
function tipsBody(block: string | null): string {
  if (!block) return '';
  return block
    .replace(/<!--\s*TIPS start\s*-->/, '')
    .replace(/<!--\s*TIPS end\s*-->/, '')
    .trim();
}

/** Build the exact prompt sent to the model, so the UI can display it (F2/F6). */
function buildResolvedPrompt(
  type: string,
  userPrompt: string,
  tips: string,
  dataset: Dataset | null,
  reference: string
): string {
  const parts = [
    `Produce a Diagrammo (DGMO) "${type}" diagram for the request below.`,
    'Output ONLY the DGMO source — no prose, no explanation. A ```dgmo fence is fine.',
  ];
  // Mirror real MCP usage: give the model the same per-type syntax reference an
  // agent would fetch via get_language_reference, so generated syntax is
  // faithful and the tips are judged on a realistic base (not naïve syntax).
  if (reference)
    parts.push(`DGMO syntax reference for "${type}":\n${reference}`);
  // Same framing the MCP slice gives these tips, so a studio run measures
  // what a real client sees rather than an emphasis production never applies.
  if (tips) parts.push(`**Styling tips:** ${tips}`);
  if (dataset)
    parts.push(
      `Use EXACTLY this data — do not invent, round, or drop any values:\n` +
        JSON.stringify(dataset.data, null, 2)
    );
  parts.push(`Request: ${userPrompt}`);
  return parts.join('\n\n');
}

/** Extract DGMO source from a claude completion (strip an optional fence). */
function extractDgmo(out: string): string {
  const fence = out.match(/```(?:dgmo)?\s*\n([\s\S]*?)```/);
  return (fence ? fence[1] : out).trim();
}

function runClaude(
  prompt: string
): Promise<{ out: string; error: string | null }> {
  return new Promise((resolve) => {
    execFile(
      'claude',
      [
        '-p',
        prompt,
        '--tools',
        '',
        '--strict-mcp-config',
        '--disable-slash-commands',
      ],
      { timeout: 120_000, maxBuffer: 4 << 20 },
      (err, stdout) =>
        resolve({
          out: (stdout || '').trim(),
          error: err
            ? err instanceof Error
              ? err.message
              : String(err)
            : null,
        })
    );
  });
}

function sendJson(res: ServerResponse, code: number, body: unknown): void {
  res.statusCode = code;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

/** True when the request has no Origin, or one naming the Host it was sent to. */
function isOwnOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false; // `null` (a sandboxed frame, a file: page) or malformed
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => resolve(b));
  });
}

export function savePlugin(): Plugin {
  return {
    name: 'guidance-studio-save',
    apply: 'serve',
    configureServer(server) {
      // Every write here, and every metered `claude -p` run, is a POST. Any web
      // page open in the same browser can send one blind — a `text/plain` body
      // needs no preflight — so a POST whose Origin is not the studio's own is
      // refused. Registered first, so it runs before every handler below. A
      // request with no Origin is not a browser's cross-site one (#1501).
      server.middlewares.use('/studio', (req, res, next) => {
        if (req.method === 'POST' && !isOwnOrigin(req)) {
          sendJson(res, 403, { error: 'cross-origin request refused' });
          return;
        }
        next();
      });

      // Live coverage — fresh from disk so a save flips the marker immediately.
      server.middlewares.use('/studio/coverage', (req, res, next) => {
        if (req.method !== 'GET') return next();
        try {
          const md = readFileSync(REF_PATH, 'utf8');
          sendJson(res, 200, { types: tipsCoverage(md) });
        } catch (err) {
          sendJson(res, 500, { error: String(err) });
        }
      });

      // Current TIPS block for a type (or an empty starter template).
      server.middlewares.use('/studio/guidance', (req, res, next) => {
        const url = new URL(req.url ?? '', 'http://localhost');
        if (req.method === 'GET') {
          try {
            const type = url.searchParams.get('type') ?? '';
            const md = readFileSync(REF_PATH, 'utf8');
            const block = currentTipsBlock(md, type);
            sendJson(res, 200, {
              type,
              hasTips: block != null,
              block: block ?? EMPTY_TIPS_TEMPLATE,
            });
          } catch (err) {
            sendJson(res, 500, { error: String(err) });
          }
          return;
        }
        if (req.method === 'POST') {
          // Guidance is now single-sourced in dgmo-content/registry.json
          // (entity.guidance) and PROJECTED into language-reference.md's TIPS
          // blocks by dgmo-content/scripts/project-guidance-to-reference.mjs.
          // Writing TIPS here would be silently reverted by the next projection
          // (and check-all's drift guard would fail CI), so the write-back is
          // disabled — edit guidance in the Diagrammo Console instead. GET
          // /studio/guidance still serves the current (projected) TIPS read-only.
          sendJson(res, 409, {
            ok: false,
            reason:
              'Guidance is single-sourced in the registry (dgmo-content/registry.json → entity.guidance) and projected into language-reference.md. Edit it in the Diagrammo Console; run scripts/project-guidance-to-reference.mjs to regenerate the TIPS.',
          });
          return;
        }
        next();
      });

      // Persisted manual runs. GET returns the whole store (the UI hydrates its
      // in-memory run cache from it on load); POST upserts one (type, idx) trial.
      server.middlewares.use('/studio/trials', (req, res, next) => {
        if (req.method === 'GET') {
          sendJson(res, 200, readTrials());
          return;
        }
        if (req.method === 'POST') {
          readBody(req).then((body) => {
            try {
              const { type, idx, prompt, sig, result } = JSON.parse(body) as {
                type: string;
                idx: number;
                prompt: string;
                sig: string;
                result: unknown;
              };
              if (!type || idx == null)
                throw new Error('type and idx are required');
              const all = readTrials();
              (all[type] ??= {})[String(idx)] = {
                prompt,
                sig,
                result,
                ts: Date.now(),
              };
              const tmp = `${TRIALS_PATH}.tmp-${process.pid}`;
              writeFileSync(tmp, JSON.stringify(all, null, 2) + '\n');
              renameSync(tmp, TRIALS_PATH); // atomic on the same filesystem
              sendJson(res, 200, { ok: true });
            } catch (err) {
              sendJson(res, 400, { ok: false, reason: String(err) });
            }
          });
          return;
        }
        next();
      });

      // Datasets for the dropdown; ?type= filters to suitsTypes (Phase-2 default
      // is applied browser-side, the filter is the data behind it).
      server.middlewares.use('/studio/datasets', (req, res, next) => {
        if (req.method !== 'GET') return next();
        try {
          const type = new URL(
            req.url ?? '',
            'http://localhost'
          ).searchParams.get('type');
          const all = readManifest();
          const fitting = type
            ? all.filter((d) => d.suitsTypes.includes(type))
            : all;
          sendJson(res, 200, { all, fitting });
        } catch (err) {
          sendJson(res, 500, { error: String(err) });
        }
      });

      // A single dataset's full payload — so the UI can show the literal data
      // that will be injected, before a run.
      server.middlewares.use('/studio/dataset', (req, res, next) => {
        if (req.method !== 'GET') return next();
        try {
          const id = new URL(
            req.url ?? '',
            'http://localhost'
          ).searchParams.get('id');
          if (id && !isDatasetId(id)) {
            sendJson(res, 400, { error: 'invalid dataset id' });
            return;
          }
          const ds = id ? readDataset(id) : null;
          if (!ds) {
            sendJson(res, 404, { error: 'dataset not found' });
            return;
          }
          sendJson(res, 200, ds);
        } catch (err) {
          sendJson(res, 500, { error: String(err) });
        }
      });

      // Pre-rendered gallery (gallery.json) — the persisted DGMO + render for
      // every type × starter prompt, so the UI can show output WITHOUT a live
      // run. Built by build-gallery.mjs; the PNGs are served as static files
      // from the Vite root (/gallery/<type>-<idx>.png).
      server.middlewares.use('/studio/gallery', (req, res, next) => {
        if (req.method !== 'GET') return next();
        try {
          const p = path.join(here, 'gallery.json');
          if (!existsSync(p)) {
            sendJson(res, 200, {});
            return;
          }
          sendJson(res, 200, JSON.parse(readFileSync(p, 'utf8')));
        } catch (err) {
          sendJson(res, 500, { error: String(err) });
        }
      });

      // Add a new starter prompt for a type. Appends to prompts.json (so the
      // studio sees it immediately) AND prompts-extra.json (so a build.mjs
      // regen preserves it). New prompts are unvalidated (no gallery render)
      // until validated — the UI flags them.
      server.middlewares.use('/studio/prompts', (req, res, next) => {
        if (req.method !== 'POST') return next();
        readBody(req).then((body) => {
          try {
            const { type, prompt } = JSON.parse(body) as {
              type: string;
              prompt: string;
            };
            if (!type || !prompt || !prompt.trim())
              throw new Error('type and a non-empty prompt are required');
            const text = prompt.trim();
            const promptsPath = path.join(here, 'prompts.json');
            const extraPath = path.join(here, 'prompts-extra.json');
            const prompts = JSON.parse(
              readFileSync(promptsPath, 'utf8')
            ) as Record<string, string[]>;
            if (!prompts[type]) throw new Error(`unknown chart type: ${type}`);
            if (prompts[type].includes(text)) {
              sendJson(res, 200, {
                ok: true,
                prompts: prompts[type],
                added: false,
              });
              return;
            }
            prompts[type] = [...prompts[type], text];
            writeFileSync(promptsPath, JSON.stringify(prompts, null, 2) + '\n');
            // Mirror to prompts-extra.json (survives build.mjs regeneration).
            const extra = existsSync(extraPath)
              ? (JSON.parse(readFileSync(extraPath, 'utf8')) as Record<
                  string,
                  string[]
                >)
              : {};
            extra[type] = [...(extra[type] ?? []), text];
            writeFileSync(extraPath, JSON.stringify(extra, null, 2) + '\n');
            sendJson(res, 200, {
              ok: true,
              prompts: prompts[type],
              added: true,
            });
          } catch (err) {
            sendJson(res, 400, { ok: false, reason: String(err) });
          }
        });
      });

      // One run: claude -p → renderPipeline → source + image (+ proof of inputs).
      server.middlewares.use('/studio/run', (req, res, next) => {
        if (req.method !== 'POST') return next();
        readBody(req).then(async (body) => {
          try {
            const {
              type,
              prompt: userPrompt,
              datasetId,
              tips,
            } = JSON.parse(body) as {
              type: string;
              prompt: string;
              datasetId?: string;
              tips?: string;
            };
            if (!type || !userPrompt)
              throw new Error('type and prompt are required');
            const md = readFileSync(REF_PATH, 'utf8');
            // Use the editor's live tips if provided (so a run reflects an
            // unsaved edit — F2), else the on-disk block.
            const injectedTips =
              tips != null ? tips.trim() : tipsBody(currentTipsBlock(md, type));
            const dataset = datasetId ? readDataset(datasetId) : null;
            // Per-type syntax reference (the get_language_reference slice), minus
            // its TIPS block — the live tips are injected separately above, so
            // this avoids double-sending them. Prepend the universal color rule
            // exactly as MCP's sliceWithColorRule does, so a studio run sees the
            // same closed-11-color / no-hex contract a real client gets (else the
            // model invents hex colors the reference never sanctioned).
            const section = (extractSection(md, type) ?? '')
              .replace(TIPS_BLOCK_RE, '')
              .trim();
            // Mirror sliceWithColorRule: the same universal rules (color contract,
            // always-title, categorize-and-color) ride every real MCP slice, so a
            // studio run sees them.
            const universal = [
              extractColorRule(md),
              extractTitleRule(md),
              extractCategorizeRule(md),
            ].filter(Boolean);
            const reference =
              section && universal.length
                ? `${universal.join('\n\n')}\n\n---\n\n${section}`
                : section;
            const resolvedPrompt = buildResolvedPrompt(
              type,
              userPrompt,
              injectedTips,
              dataset,
              reference
            );
            const { out, error: claudeErr } = await runClaude(resolvedPrompt);
            // Any claude error fails the run, stdout or not: a `claude -p` killed
            // at its 120 s timeout still hands back whatever it had printed, and
            // rendering that partial output would store a truncated answer as a
            // clean `rendered` trial. The partial source is kept for inspection.
            if (claudeErr) {
              sendJson(res, 200, {
                dgmo: out ? extractDgmo(out) : '',
                svg: null,
                pngBase64: null,
                resolvedPrompt,
                injectedTips,
                diagnostics: [],
                error: `claude failed: ${claudeErr}`,
              });
              return;
            }
            const dgmo = extractDgmo(out);
            const helpers = await loadHelpers();
            // renderPipeline parses internally — do NOT parse separately (F4).
            const result = await helpers.renderPipeline(dgmo, {
              theme: 'light',
              palette: 'slate',
            });
            const svg = result.error ? null : result.svg;
            const pngBase64 = svg
              ? helpers.svgToPngBase64(svg, '#ffffff')
              : null;
            sendJson(res, 200, {
              dgmo,
              svg,
              pngBase64,
              resolvedPrompt,
              injectedTips,
              diagnostics: result.diagnostics,
              error: result.error,
            });
          } catch (err) {
            sendJson(res, 400, { error: String(err) });
          }
        });
      });
    },
  };
}
