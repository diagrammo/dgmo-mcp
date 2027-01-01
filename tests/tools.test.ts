// ============================================================
// tools.test.ts — MCP tool-contract harness.
//
// Drives the REAL wired server over an in-memory transport (the same protocol
// path a client uses) and asserts each tool's contract: it exists, accepts its
// schema, and returns the right shape. This is the deterministic Layer-1 guard
// — it validates the server's PLUMBING against its declared @diagrammo/dgmo
// dep (what users actually install), so it stays tolerant of dgmo-version-
// specific behavior (exact suggest rankings / anchored slices depend on the
// not-yet-released dgmo and are covered by reference.test.ts + the workspace
// scorecard instead).
//
// Browser-opening tools are not exercised here: open_in_app and
// preview_diagram run in open-command.test.ts with the opener stubbed;
// generate_report w/ open is not covered.
// ============================================================

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { chartTypes } from '@diagrammo/dgmo';
import { RECOGNIZED_COLOR_NAMES } from '@diagrammo/dgmo/advanced';
import { server, formatSuggestions } from '../src/index.js';
import { internalChartTypeIds } from '../src/internal-flag.js';
import { UNGROUPED_LABEL } from '../src/chart-families.js';
import familyJson from '../src/chart-families.json';
import { spawnSync } from 'node:child_process';

/** Types that route but are never OFFERED — see src/internal-flag.ts. */
const internalIds = internalChartTypeIds(chartTypes);

const here = dirname(fileURLToPath(import.meta.url));

// #3030: the 20-character comment rule is dgmo 3a62b6c0 (#2895), which is in no
// release tag yet: the published 0.105.0 still says 40 characters. The 20-character
// test reads the reference that ships inside the installed @diagrammo/dgmo, so it
// waits for the first release after 0.105.0. The skip is a version tripwire, not a
// content check: from the next dgmo release on the test runs again, and if that
// release lacks the rule it fails loudly. An unreadable version never skips it.
// Assertions unchanged; the skip lifts itself once the dep is bumped.
function dgmoLacksTwentyCharCommentRule(): boolean {
  try {
    const { version } = JSON.parse(
      readFileSync(
        join(here, '..', 'node_modules', '@diagrammo', 'dgmo', 'package.json'),
        'utf8'
      )
    ) as { version: string };
    const [major = 0, minor = 0, patch = 0] = version.split(/[.-]/).map(Number);
    return major === 0 && minor <= 105 && (minor < 105 || patch < 1);
  } catch {
    return false;
  }
}
const lacksTwentyCharCommentRule = dgmoLacksTwentyCharCommentRule();
const client = new Client({ name: 'tool-contract-test', version: '1.0.0' });

let toolNames: string[] = [];

beforeAll(async () => {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  toolNames = (await client.listTools()).tools.map((t) => t.name);
});

afterAll(async () => {
  await client.close();
});

/** Call a tool and return its concatenated text + isError flag. */
async function call(name: string, args: Record<string, unknown>) {
  const res = (await client.callTool({ name, arguments: args })) as {
    content: { type: string; text?: string }[];
    isError?: boolean;
  };
  const text = res.content
    .filter((c) => c.type === 'text')
    .map((c) => c.text ?? '')
    .join('\n');
  return { text, isError: res.isError === true };
}

describe('server exposes the expected tool set', () => {
  const EXPECTED = [
    'render_diagram',
    'share_diagram',
    'open_in_app',
    'list_chart_types',
    'get_language_reference',
    'preview_diagram',
    'generate_report',
    'validate_diagram',
    'suggest_chart_type',
    'get_examples',
    'check_app_installed',
  ];
  it('registers every expected tool (no missing / renamed)', () => {
    for (const name of EXPECTED) expect(toolNames).toContain(name);
  });
});

describe('check_app_installed', () => {
  it('returns a boolean install verdict and machine-readable JSON', async () => {
    const { text, isError } = await call('check_app_installed', {});
    expect(isError).toBe(false);
    // Last text block is JSON with the structured verdict.
    const json = JSON.parse(text.trim().split('\n').pop() ?? '{}') as {
      installed: boolean;
      paths: string[];
      platform: string;
    };
    expect(typeof json.installed).toBe('boolean');
    expect(Array.isArray(json.paths)).toBe(true);
    expect(json.platform).toBe(process.platform);
    // Prose steers the model toward the right default output.
    expect(text).toMatch(/installed|share/i);
  });
});

// A line chart of 20 rows of 400 values under 400 declared series: one line a
// row passed the render gate and took 9-15 s to draw (diagrammo/diagrammo#2813).
const MANY_VALUES = [
  'line',
  'series',
  ...Array.from({ length: 400 }, (_, s) => `  s${s}`),
  ...Array.from(
    { length: 20 },
    (_, r) =>
      `r${r} ${Array.from({ length: 400 }, (_, v) => ((v + r) % 9) + 1).join(' ')}`
  ),
].join('\n');
const MANY_VALUES_REFUSAL =
  'The diagram has more than 1500 data values past the first on each row (counted to line 406). Split it into smaller charts or chart fewer series.';

// A marimekko just past the cell cap: 31 series over 50 rows of `rN 1 1`,
// 1,550 cells (diagrammo/diagrammo#2832). The 1,900-series payload that draws
// 95,000 cells is refused in render-gate.test.ts through inputSizeError(); here
// the input stays small enough that, with the gate reverted, the tool renders
// it in about a second and the test fails instead of hanging.
const MARIMEKKO = [
  'bar',
  'widths',
  '',
  'stack',
  ...Array.from({ length: 31 }, (_, s) => `  s${s}`),
  ...Array.from({ length: 50 }, (_, r) => `r${r} 1 1`),
].join('\n');
const MARIMEKKO_REFUSAL =
  'The marimekko chart draws 1550 cells (31 series × 50 rows); the limit is 1500. Chart fewer series or fewer rows.';

describe('validate_diagram', () => {
  it('passes a valid diagram', async () => {
    const { text, isError } = await call('validate_diagram', {
      dgmo: 'sequence Auth\n\nUser -hi-> API',
    });
    expect(isError).toBe(false);
    expect(text.toLowerCase()).toMatch(/valid|no error|0 error/);
  });

  it('flags a clearly invalid diagram (empty flowchart — no nodes)', async () => {
    const { text } = await call('validate_diagram', {
      dgmo: 'flowchart',
    });
    expect(text.toLowerCase()).toMatch(/error|invalid|no nodes|found/);
  });

  it("refuses a text past the render gate's whole-text cap (#2793)", async () => {
    // Lines of '[' with no ']' and a bare `->`: inference over the whole text is
    // quadratic in its length, so the cap must refuse it first.
    const dgmo = [
      ...Array.from({ length: 222 }, () => 'a ['.repeat(300)),
      '->',
    ].join('\n');
    const { text, isError } = await call('validate_diagram', { dgmo });
    expect(isError).toBe(true);
    expect(text).toBe(
      'The diagram is 200024 characters long; the limit is 50000. Split it into smaller diagrams.'
    );
  });

  it('refuses a line chart whose rows carry too many values (#2813)', async () => {
    const { text, isError } = await call('validate_diagram', {
      dgmo: MANY_VALUES,
    });
    expect(isError).toBe(true);
    expect(text).toBe(MANY_VALUES_REFUSAL);
  });

  it('refuses a marimekko that would draw too many cells (#2832)', async () => {
    const { text, isError } = await call('validate_diagram', {
      dgmo: MARIMEKKO,
    });
    expect(isError).toBe(true);
    expect(text).toBe(MARIMEKKO_REFUSAL);
  });

  it("refuses a line past the render gate's length cap (#1557)", async () => {
    const { text, isError } = await call('validate_diagram', {
      dgmo: `flowchart\n(a) -> (b) ${'['.repeat(5000)}`,
    });
    expect(isError).toBe(true);
    expect(text).toMatch(
      /^Line 2 is 5011 characters long; the limit is 1000\./
    );
  });
});

describe('list_chart_types', () => {
  it('returns every OFFERED chart type (parity with dgmo)', async () => {
    const { text, isError } = await call('list_chart_types', {});
    expect(isError).toBe(false);
    expect(text).toMatch(/sequence/);
    expect(text).toMatch(/flowchart/);
    // every id the bundled dgmo OFFERS should be listed. Internal types
    // (`ChartTypeMeta.internal`, e.g. live-link) route but are never offered —
    // nobody hand-authors one, so listing it would propose a file the user
    // cannot complete. The exclusion is asserted below, not assumed.
    for (const c of chartTypes) {
      if (internalIds.has(c.id)) continue;
      expect(text).toContain(c.id);
    }
  });

  it('never lists an internal chart type', async () => {
    const { text } = await call('list_chart_types', {});
    const internal = [...internalIds];
    if (internal.length === 0) {
      // See suggest.test.ts — the installed dgmo predates the flag, and this
      // guard activates on the dep bump rather than going red before it (F7).
      console.warn(
        'installed @diagrammo/dgmo has no internal chart types — this guard is inert until the dep bump'
      );
      return;
    }
    for (const id of internal) expect(text).not.toContain(id);
  });
});

interface FamilyProjection {
  families: {
    id: string;
    label: string;
    subheads?: { label: string; intents: string[] }[];
  }[];
  types: Record<string, { family: string; intent: string | null } | undefined>;
}
const familyProjection = familyJson as FamilyProjection;

// The listing groups types by the registry's families and sub-heads
// (diagrammo/diagrammo#1970). Read the tool's text back into id → place.
function placements(text: string) {
  const at = new Map<string, { family: string; subhead: string | null }>();
  const families: string[] = [];
  let family = '';
  let subhead: string | null = null;
  for (const raw of text.split('\n')) {
    if (raw.startsWith('## ')) {
      family = raw.slice(3);
      subhead = null;
      families.push(family);
    } else if (raw.startsWith('### ')) {
      subhead = raw.slice(4);
    } else {
      const m = /^- ([a-z0-9-]+)/.exec(raw);
      if (m) at.set(m[1], { family, subhead });
    }
  }
  return { at, families };
}

describe('list_chart_types grouping', () => {
  const registryPath = join(here, '../../dgmo-content/registry.json');

  it('lists families in the registry projection order, with its labels', async () => {
    const { text } = await call('list_chart_types', {});
    const { at, families } = placements(text);
    const used = new Set([...at.values()].map((p) => p.family));
    const expected = familyProjection.families
      .map((f) => f.label)
      .filter((label) => used.has(label));
    expect(families).toEqual(expected);
    expect(families).not.toContain(UNGROUPED_LABEL);
  });

  it('puts each data and business type under the sub-head holding its first intent', async () => {
    const { text } = await call('list_chart_types', {});
    const { at } = placements(text);
    let checked = 0;
    for (const [id, place] of at) {
      const t = familyProjection.types[id];
      const fam = familyProjection.families.find((f) => f.id === t?.family);
      if (!fam?.subheads) continue;
      const sub = fam.subheads.find((s) => s.intents.includes(t?.intent ?? ''));
      expect(place, id).toEqual({ family: fam.label, subhead: sub?.label });
      checked++;
    }
    expect(checked).toBeGreaterThan(10);
  });

  it('lists sankey, map and word cloud under Data', async () => {
    const { text } = await call('list_chart_types', {});
    const { at } = placements(text);
    for (const id of ['sankey', 'map', 'wordcloud'])
      expect(at.get(id)?.family, id).toBe('Data');
  });

  it.skipIf(!existsSync(registryPath))(
    'the committed projection matches dgmo-content/registry.json',
    () => {
      const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as Pick<
        FamilyProjection,
        'families'
      >;
      expect(familyProjection.families.map((f) => [f.id, f.label])).toEqual(
        registry.families.map((f) => [f.id, f.label])
      );
      const r = spawnSync(
        process.execPath,
        [join(here, '../scripts/project-families.mjs'), '--check'],
        { encoding: 'utf8' }
      );
      expect(r.status, r.stderr).toBe(0);
    }
  );
});

describe('suggest_chart_type', () => {
  it('returns a ranked suggestion naming a real chart type', async () => {
    const { text, isError } = await call('suggest_chart_type', {
      prompt:
        'show the steps of an OAuth login between a user, app, and auth server',
    });
    expect(isError).toBe(false);
    // tolerant: assert it surfaces at least one real chart-type id (ranking
    // exactness depends on the unreleased dgmo trigger set).
    expect(chartTypes.some((c) => text.includes(c.id))).toBe(true);
  });
});

describe('get_language_reference', () => {
  it('returns the full reference when no type is given', async () => {
    const { text, isError } = await call('get_language_reference', {});
    expect(isError).toBe(false);
    expect(text.length).toBeGreaterThan(500);
  });

  it('per-type call is graceful (slice if the bundle is anchored, else a clear miss)', async () => {
    const { text, isError } = await call('get_language_reference', {
      chart_type: 'sequence',
    });
    // Either a real slice (anchored bundle, post-release) or the documented
    // not-found message (pre-anchor bundle) — never a crash/empty.
    expect(text.length).toBeGreaterThan(0);
    if (!isError) expect(text.toLowerCase()).toMatch(/sequence/);
  });

  // #2387: the comment-width rule rides every per-type slice, not just the
  // STYLING core, so a model wraps long `//` comments in any chart type.
  it.skipIf(lacksTwentyCharCommentRule)(
    'per-type slice carries the 20-character comment rule',
    async () => {
      const { text, isError } = await call('get_language_reference', {
        chart_type: 'flowchart',
      });
      if (!isError)
        expect(text).toMatch(/comment line to 20 characters or fewer/);
    }
  );

  it('rejects an unknown chart type at the schema layer', async () => {
    const { text, isError } = await call('get_language_reference', {
      chart_type: 'not-a-real-type',
    });
    expect(isError).toBe(true);
    // The valid ids are in the message, so a model can correct itself.
    expect(text).toMatch(/Unknown chart type 'not-a-real-type'\. Valid: .*pie/);
  });
});

describe('get_examples', () => {
  it('returns example content for a known type', async () => {
    const { text, isError } = await call('get_examples', {
      chart_type: 'sequence',
    });
    expect(isError).toBe(false);
    expect(text.length).toBeGreaterThan(20);
  });

  // The gallery files some types in a directory named for the type
  // (gallery/fixtures/raci/…); a top-level read made them invisible (#854).
  it('returns examples filed in a directory named for the chart type', async () => {
    const { text, isError } = await call('get_examples', {
      chart_type: 'raci',
    });
    expect(isError).toBe(false);
    expect(text).toMatch(/^## raci\//m);
  });

  it('lists nested examples alongside top-level ones', async () => {
    const { text, isError } = await call('get_examples', {});
    expect(isError).toBe(false);
    const listed = text.split('\n').filter((l) => l.startsWith('- '));
    expect(text).toContain(`Available examples (${listed.length})`);
    expect(listed).toContain('- raci/minimal');
    expect(listed).toContain('- sequence');
  });
});

// A suggestion must never tell a model to make a call that can only answer
// with an error — 8 of 50 types used to (#854).
describe('suggest_chart_type → get_examples pointers', () => {
  const offered = chartTypes.filter((c) => !internalIds.has(c.id));
  const pointers = (out: string) =>
    [...out.matchAll(/get_examples\('([^']*)'\)/g)].map((m) => m[1]);
  const score = (type: (typeof chartTypes)[number]) => ({
    type,
    score: 200,
    matched: [type.id],
    breakdown: { contig: 200, idf: 0, desc: 0, prior: 0 },
  });

  it('every pointer in a confident suggestion answers without error', async () => {
    const failing: string[] = [];
    for (const t of offered) {
      for (const id of pointers(formatSuggestions([score(t)], false, 'high'))) {
        const { isError } = await call('get_examples', { chart_type: id });
        if (isError) failing.push(id);
      }
    }
    expect(failing).toEqual([]);
  });

  it('an ambiguous suggestion names real ids, never a placeholder', async () => {
    const failing: string[] = [];
    for (let i = 0; i + 1 < offered.length; i += 2) {
      const out = formatSuggestions(
        [score(offered[i]), score(offered[i + 1])],
        false,
        'ambiguous'
      );
      expect(out).toContain('ASK THE USER');
      for (const id of pointers(out)) {
        const { isError } = await call('get_examples', { chart_type: id });
        if (isError) failing.push(id);
      }
    }
    expect(failing).toEqual([]);
  });
});

describe('render_diagram', () => {
  it('renders a valid diagram to SVG', async () => {
    const { text, isError } = await call('render_diagram', {
      dgmo: 'bar Revenue\n\nNorth 850\nSouth 620',
      format: 'svg',
    });
    expect(isError).toBe(false);
    expect(text).toMatch(/<svg/);
  });

  it('refuses a line chart whose rows carry too many values, drawing nothing (#2813)', async () => {
    for (const format of ['svg', 'png']) {
      const { text, isError } = await call('render_diagram', {
        dgmo: MANY_VALUES,
        format,
      });
      expect(isError).toBe(true);
      expect(text).toBe(MANY_VALUES_REFUSAL);
    }
  });

  it('refuses a marimekko that would draw too many cells, drawing nothing (#2832)', async () => {
    for (const format of ['svg', 'png']) {
      const { text, isError } = await call('render_diagram', {
        dgmo: MARIMEKKO,
        format,
      });
      expect(isError).toBe(true);
      expect(text).toBe(MARIMEKKO_REFUSAL);
    }
  });

  it('refuses a canvas side past the cap before rasterising it (#1501)', async () => {
    for (const size of [{ width: 4097 }, { height: 1_000_000 }]) {
      const { text, isError } = await call('render_diagram', {
        dgmo: 'bar Revenue\n\nNorth 850\nSouth 620',
        format: 'png',
        ...size,
      });
      expect(isError).toBe(true);
      expect(text).toMatch(/4096/);
    }
  });

  // The width/height cap above bounds only the tool parameters. A `size` line
  // in the diagram sized the SVG past it and Resvg rasterised whatever it was
  // given at 2x: a 12000x12000 PNG took the process to 1.4 GB (#2791).
  describe('bounds the PNG a size line asks for (#2791)', () => {
    /** The PNG's own width and height, read from its IHDR chunk. */
    async function pngSize(args: Record<string, unknown>) {
      const res = (await client.callTool({
        name: 'render_diagram',
        arguments: { format: 'png', ...args },
      })) as {
        content: { type: string; text?: string; data?: string }[];
        isError?: boolean;
      };
      const image = res.content.find((c) => c.type === 'image');
      const text = res.content
        .filter((c) => c.type === 'text')
        .map((c) => c.text ?? '')
        .join('\n');
      if (!image?.data) return { isError: res.isError === true, text };
      const png = Buffer.from(image.data, 'base64');
      return {
        isError: res.isError === true,
        text,
        width: png.readUInt32BE(16),
        height: png.readUInt32BE(20),
      };
    }

    it('draws a size line past 4096 px within 8192 px a side', async () => {
      const r = await pngSize({
        dgmo: 'size 4500x200\nbar Revenue\n\nNorth 850\nSouth 620',
      });
      expect(r.isError).toBe(false);
      expect(r.width).toBeLessThanOrEqual(8192);
      expect(r.height).toBeLessThanOrEqual(8192);
      // Lowered zoom, not cropped: the whole 4500 px side is drawn, at 8192.
      expect(r.width).toBe(8192);
    });

    it('refuses a size line that would need under half scale, drawing nothing', async () => {
      const r = await pngSize({
        dgmo: 'size 17000x100\nbar Revenue\n\nNorth 850\nSouth 620',
      });
      expect(r.isError).toBe(true);
      expect(r.width).toBeUndefined();
      expect(r.text).toMatch(/17000x100 px/);
      expect(r.text).toMatch(/8192/);
    });

    it('still draws an ordinary diagram at 2x', async () => {
      const r = await pngSize({
        dgmo: 'size 400x300\nbar Revenue\n\nNorth 850\nSouth 620',
      });
      expect(r.isError).toBe(false);
      expect([r.width, r.height]).toEqual([800, 600]);
    });
  });

  it('refuses a multi-line or over-long highlight in the schema (#2791)', async () => {
    for (const highlight of ['a\nN0 -> N1', 'a'.repeat(1001)]) {
      const res = (await client.callTool({
        name: 'render_diagram',
        arguments: { dgmo: 'boxes-and-lines\na -> b', highlight },
      })) as { content: { type: string; text?: string }[]; isError?: boolean };
      expect(res.isError).toBe(true);
      expect(res.content.some((c) => c.type === 'image')).toBe(false);
      expect(res.content.some((c) => (c.text ?? '').includes('<svg'))).toBe(
        false
      );
    }
  });

  it('returns an error for an invalid diagram instead of rendering', async () => {
    const { text } = await call('render_diagram', {
      dgmo: 'flowchart',
      format: 'svg',
    });
    expect(text.toLowerCase()).toMatch(/error/);
  });

  it('surfaces the palette fallback warning instead of dropping it (110.2 AC3)', async () => {
    const { text, isError } = await call('render_diagram', {
      dgmo: 'bar Revenue\n\nNorth 850\nSouth 620',
      format: 'svg',
      palette: 'totally-not-a-real-palette',
    });
    // Still renders (fallback to default), but the warning is now visible.
    expect(isError).toBe(false);
    expect(text).toMatch(/<svg/);
    expect(text.toLowerCase()).toContain('not registered');
    expect(text).toContain('slate');
  });
});

// --- Drift guard: tool descriptions point at the reference, never restate it --
// A description says what a tool does and when to call it; DGMO syntax lives in
// the language reference alone (diagrammo/diagrammo#855). A copied rule drifts
// from the spec with nothing to catch it, and the one that was copied here was
// the trailing color token — so a DGMO color name in any tool or parameter
// description is the tell.
describe('tool descriptions teach no DGMO syntax', () => {
  /** Every `description` in a JSON schema, however deeply nested. */
  function schemaDescriptions(node: unknown): string[] {
    if (Array.isArray(node)) return node.flatMap(schemaDescriptions);
    if (!node || typeof node !== 'object') return [];
    return Object.entries(node).flatMap(([key, value]) =>
      key === 'description' && typeof value === 'string'
        ? [value]
        : schemaDescriptions(value)
    );
  }

  it('no tool or parameter description names a DGMO color', async () => {
    const colorWord = new RegExp(
      `\\b(${RECOGNIZED_COLOR_NAMES.join('|')})\\b`,
      'i'
    );
    const offenders = (await client.listTools()).tools.flatMap((t) =>
      [t.description ?? '', ...schemaDescriptions(t.inputSchema)]
        .filter((d) => colorWord.test(d))
        .map((d) => `${t.name}: ${d}`)
    );
    expect(offenders).toEqual([]);
  });

  it('the rendering tools still point at get_language_reference', async () => {
    const { tools } = await client.listTools();
    for (const name of ['render_diagram', 'preview_diagram', 'generate_report'])
      expect(tools.find((t) => t.name === name)?.description).toContain(
        'get_language_reference'
      );
  });
});

// --- Drift guard: instruction surfaces must only reference real tools --------
describe('no stale MCP tool references in the dgmo instruction surfaces', () => {
  const SURFACES = [
    'SKILL.md',
    '.claude/commands/dgmo.md',
    '.claude/commands/dgmo-diagram-this.md',
    '.claude/commands/dgmo-document-project.md',
  ];
  it('every `mcp__dgmo__<tool>` mentioned is a registered tool', () => {
    const dgmoRoot = join(here, '..', '..', 'dgmo');
    const referenced = new Set<string>();
    for (const rel of SURFACES) {
      const p = join(dgmoRoot, rel);
      if (!existsSync(p)) continue;
      const content = readFileSync(p, 'utf8');
      for (const m of content.matchAll(/mcp__dgmo__([a-z_]+)/g))
        referenced.add(m[1]);
    }
    const unknown = [...referenced].filter((t) => !toolNames.includes(t));
    expect(
      unknown,
      `surfaces reference non-existent tool(s): ${unknown.join(', ')}`
    ).toEqual([]);
  });
});
