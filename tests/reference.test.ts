// ============================================================
// reference.test.ts — the dgmo-mcp test harness.
//
// Guards the reworked per-type slicer (F4): the old heading-regex slicer
// resolved only 16/45 ids (every hyphenated + grouped data-chart id failed).
// Two layers:
//   1. Unit tests on a small fixture — exact slicing / alias / boundary logic.
//   2. An integration test against the WORKSPACE language-reference.md
//      (dgmo/docs/...) asserting all 45 chart-type ids resolve. (The published
//      node_modules copy lags until a dgmo release + dep bump — AC15 — so the
//      contract is verified against the source of truth, not the stale bundle.)
// ============================================================

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { chartTypes } from '@diagrammo/dgmo';
import {
  extractSection,
  parseTypeAliases,
  extractColorRule,
  extractTitleRule,
  extractCategorizeRule,
  extractCommentRule,
} from '../src/reference.js';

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

const FIXTURE = `# Ref

<!-- TYPE-ALIASES: line=bar pie=bar polar-area=bar -->

## 1. Intro

text

## 3. Sequence

<!-- TYPE:sequence -->

Sequence body.

## 16. Data Charts

<!-- TYPE:bar -->

Bar body across simple charts.

<!-- TYPE:scatter -->

Scatter body.

## 22. Journey Map

<!-- TYPE:journey-map -->

Journey body.

## 26. Colon Summary

Trailing section with no TYPE marker.
`;

describe('parseTypeAliases', () => {
  it('parses the alias map', () => {
    const m = parseTypeAliases(FIXTURE);
    expect(m.get('line')).toBe('bar');
    expect(m.get('pie')).toBe('bar');
    expect(m.get('polar-area')).toBe('bar');
    expect(m.size).toBe(3);
  });

  it('returns an empty map when no alias comment exists', () => {
    expect(parseTypeAliases('# nothing here').size).toBe(0);
  });
});

describe('extractSection (anchor-based slicer)', () => {
  it('slices a literal TYPE block, ending at the next TYPE marker', () => {
    const block = extractSection(FIXTURE, 'bar');
    expect(block).toContain('Bar body across simple charts.');
    expect(block).not.toContain('Scatter body.');
    expect(block).not.toContain('Sequence body.');
  });

  it('resolves a hyphenated id (the old slicer failed these)', () => {
    const block = extractSection(FIXTURE, 'journey-map');
    expect(block).toContain('Journey body.');
    // ends at the next H2 (no trailing TYPE marker)
    expect(block).not.toContain('Trailing section');
  });

  it('resolves grouped aliases to the shared block', () => {
    const bar = extractSection(FIXTURE, 'bar');
    expect(extractSection(FIXTURE, 'line')).toBe(bar);
    expect(extractSection(FIXTURE, 'pie')).toBe(bar);
  });

  it('ends a block at the next H2 when no further TYPE marker follows', () => {
    const block = extractSection(FIXTURE, 'journey-map');
    expect(block?.trimEnd().endsWith('Journey body.')).toBe(true);
  });

  it('returns null for an id with neither marker nor alias', () => {
    expect(extractSection(FIXTURE, 'nonexistent')).toBeNull();
  });

  // #2795: the id is caller-supplied (tool argument, studio GET query) and
  // went into the RegExp unescaped.
  it('matches the id literally, never as a pattern', () => {
    expect(extractSection(FIXTURE, 'b.r')).toBeNull();
    expect(extractSection(FIXTURE, 'ba[rz]')).toBeNull();
    expect(extractSection(FIXTURE, 'sequence|bar')).toBeNull();
    expect(() => extractSection(FIXTURE, '(')).not.toThrow();
    expect(extractSection(FIXTURE, '(')).toBeNull();
  });

  it('finds a marker whose id holds regex metacharacters', () => {
    const md = '<!-- TYPE:a.b+(c) -->\n\nOdd body.\n';
    expect(extractSection(md, 'a.b+(c)')).toBe('Odd body.');
  });
});

describe('extractColorRule', () => {
  it('extracts the text between the COLORS markers', () => {
    const md = `pre\n<!-- COLORS start -->\nonly 11 colors\n<!-- COLORS end -->\npost`;
    expect(extractColorRule(md)).toBe('only 11 colors');
  });

  it('returns null when the markers are absent', () => {
    expect(extractColorRule('no markers here')).toBeNull();
  });
});

describe('color rule rides every per-type slice (closed-set contract)', () => {
  const ref = workspaceReference();
  const anchored = ref != null && /<!--\s*TYPE:/.test(ref);

  it('the real reference defines the COLORS block with the closed 11-name list', () => {
    if (!anchored) return;
    const rule = extractColorRule(ref);
    expect(rule).toBeTruthy();
    for (const name of [
      'red',
      'orange',
      'yellow',
      'green',
      'blue',
      'purple',
      'teal',
      'cyan',
      'gray',
      'black',
      'white',
    ]) {
      expect(rule).toContain(`\`${name}\``);
    }
    // explicitly names CSS colors as INVALID so the model stops emitting them
    expect(rule).toMatch(/crimson/);
    expect(rule).toMatch(/royalblue/);
    expect(rule).toMatch(/hex/i);
  });
});

describe('title rule rides every per-type slice (always-title contract)', () => {
  const ref = workspaceReference();
  const anchored = ref != null && /<!--\s*TYPE:/.test(ref);

  it('the real reference defines the TITLE block', () => {
    if (!anchored) return;
    const rule = extractTitleRule(ref);
    expect(rule).toBeTruthy();
    expect(rule).toMatch(/title/i);
    expect(rule).not.toMatch(/<!--/); // markers stripped from the extracted rule
  });
});

describe('categorize rule rides every per-type slice (color-by-grouping push)', () => {
  const ref = workspaceReference();
  const anchored = ref != null && /<!--\s*TYPE:/.test(ref);

  it('the real reference defines the CATEGORIZE block', () => {
    if (!anchored) return;
    const rule = extractCategorizeRule(ref);
    expect(rule).toBeTruthy();
    expect(rule).toMatch(/tag group/i);
    expect(rule).not.toMatch(/<!--/); // markers stripped from the extracted rule
  });
});

describe('comment rule rides every per-type slice (narrow-comment contract)', () => {
  const ref = workspaceReference();
  const anchored = ref != null && /<!--\s*TYPE:/.test(ref);

  it.skipIf(lacksTwentyCharCommentRule)(
    'the real reference defines the COMMENTS block with the 20-char limit',
    () => {
      if (!anchored) return;
      const rule = extractCommentRule(ref);
      expect(rule).toBeTruthy();
      expect(rule).toMatch(/20 characters/);
      expect(rule).not.toMatch(/<!--/); // markers stripped from the extracted rule
    }
  );
});

// Resolve the workspace reference (source of truth with the new anchors).
function workspaceReference(): string | null {
  const candidates = [
    join(here, '..', '..', 'dgmo', 'docs', 'language-reference.md'),
    join(
      here,
      '..',
      'node_modules',
      '@diagrammo',
      'dgmo',
      'docs',
      'language-reference.md'
    ),
  ];
  for (const p of candidates) if (existsSync(p)) return readFileSync(p, 'utf8');
  return null;
}

describe('integration — all 45 chart-type ids resolve against the real reference (F4/AC6)', () => {
  const ref = workspaceReference();
  const anchored = ref != null && /<!--\s*TYPE:/.test(ref);

  it('found a reference with TYPE anchors', () => {
    // If this fails in a published-only checkout, the dgmo dep predates the
    // anchor rework (AC15) — the workspace source is the contract here.
    expect(
      anchored,
      'no anchored language-reference.md found (workspace dgmo expected)'
    ).toBe(true);
  });

  for (const c of chartTypes) {
    it(`resolves ${c.id}`, () => {
      if (!anchored) return; // guarded by the assertion above
      const block = extractSection(ref, c.id);
      expect(block, `no TYPE block for "${c.id}"`).toBeTruthy();
      expect((block ?? '').length).toBeGreaterThan(20);
    });
  }
});

// The slice EXCLUDES the structural opening TYPE marker — it is a doc anchor, not
// DGMO syntax, and the model would echo it verbatim as the first line of output.
describe('extractSection excludes the structural TYPE marker', () => {
  it('a sliced block does not contain a <!-- TYPE:id --> anchor', () => {
    const block = extractSection(FIXTURE, 'bar') ?? '';
    expect(block).toContain('Bar body across simple charts.');
    expect(block).not.toMatch(/<!--\s*TYPE:/);
  });
});

// AC11: authored TIPS reach the per-type MCP slice automatically. This asserts the
// delivery channel for the seed tranche; aliased ids (line→bar) inherit it.
describe('per-type TIPS ride along the MCP slice (AC11)', () => {
  const ref = workspaceReference();
  const anchored = ref != null && /<!--\s*TYPE:/.test(ref);
  // A few seed types known to be authored in this spec + an alias (pie→bar).
  const seededWithTips = ['flowchart', 'map', 'bar', 'sequence', 'gantt'];

  for (const id of seededWithTips) {
    it(`get_language_reference slice for ${id} includes its TIPS block`, () => {
      if (!anchored) return;
      const block = extractSection(ref, id) ?? '';
      expect(block).toMatch(/<!--\s*TIPS start\s*-->/);
      expect(block).toMatch(/<!--\s*TIPS end\s*-->/);
    });
  }

  it('an aliased id (pie→bar) inherits the parent block TIPS', () => {
    if (!anchored) return;
    const block = extractSection(ref, 'pie') ?? '';
    expect(block).toMatch(/<!--\s*TIPS start\s*-->/);
  });
});
