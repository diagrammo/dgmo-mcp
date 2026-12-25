// ============================================================
// render-gate.test.ts — the hard color gate behind every output tool.
//
// renderPipeline() is the single parse→render path under render_diagram,
// preview_diagram, share_diagram and generate_report. It must REFUSE any
// diagram whose colors aren't one of the 11 named palette colors — both hex
// (an `error` in the library, E_INVALID_COLOR) and CSS color names like
// `crimson` (a `warning` in the library, blocked here via INVALID_COLOR_CODE,
// which is W_INVALID_COLOR from the dgmo release after 0.106, #3426) — so an authoring
// LLM is forced to correct rather than silently getting an auto-color fallback.
// ============================================================

import { describe, it, expect, vi } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderPipeline, inputSizeError } from '../src/render-helpers.js';
import { assetRoots } from '../src/asset-roots.js';
import { parseDataRowValues } from '@diagrammo/dgmo/advanced';
import type * as Dgmo from '@diagrammo/dgmo';

const opts = { theme: 'light' as const, palette: 'slate' };

// A pass-through spy on the math rewrite, so a test can tell whether the gate
// rewrote a text it should have refused first (diagrammo/diagrammo#2798).
const rewriteSpy = vi.hoisted(() => ({ calls: 0 }));
vi.mock('@diagrammo/dgmo', async (importOriginal) => {
  const real = await importOriginal<typeof Dgmo>();
  return {
    ...real,
    rewriteMathText: (content: string) => {
      rewriteSpy.calls++;
      return real.rewriteMathText(content);
    },
  };
});

describe('color hard-gate in renderPipeline', () => {
  it('blocks hex colors with line + nearest-named hint', async () => {
    const src = `scatter\nno-name\n\n[North America] #e6194b\n  US 76300 12700\n\n[Caribbean] #4363d8\n  JM 6050 1250`;
    const r = await renderPipeline(src, opts);
    expect(r.svg).toBeNull();
    expect(r.error).toMatch(/#e6194b/);
    expect(r.error).toMatch(/Nearest: red/);
    expect(r.error).toMatch(/Nearest: blue/);
  });

  it('blocks CSS color names (crimson/royalblue) even though the library warns', async () => {
    const src = `scatter\n\n[NA] crimson\n  US 100 200\n\n[SA] royalblue\n  BR 50 60`;
    const r = await renderPipeline(src, opts);
    expect(r.svg).toBeNull();
    expect(r.error).toMatch(/crimson/);
    expect(r.error).toMatch(/royalblue/);
    expect(r.error).toMatch(/only these 11 named colors/);
  });

  it('renders cleanly when every color is a named palette color', async () => {
    const src = `scatter\n\n[NA] red\n  US 100 200\n\n[SA] blue\n  BR 50 60`;
    const r = await renderPipeline(src, opts);
    expect(r.error).toBeNull();
    expect(r.svg).toBeTruthy();
  });

  it('renders cleanly when no color is specified (auto palette)', async () => {
    const src = `scatter\n\n[NA]\n  US 100 200\n\n[SA]\n  BR 50 60`;
    const r = await renderPipeline(src, opts);
    expect(r.error).toBeNull();
    expect(r.svg).toBeTruthy();
  });
});

// One node line and one edge connector per line, in a chart type dagre lays out
// (boxes-and-lines) and in one it does not (sequence).
const chain = (edges: number) =>
  [
    'boxes-and-lines',
    ...Array.from({ length: edges }, (_, i) => `n${i} -> n${i + 1}`),
  ].join('\n');
const messages = (count: number) =>
  ['sequence', ...Array.from({ length: count }, (_, i) => `A -m${i}-> B`)].join(
    '\n'
  );

describe('input caps in renderPipeline, before parse and layout (#1557)', () => {
  it('refuses a line past the length cap, naming the line', async () => {
    const src = `flowchart\n(a) -> (b) ${'[]('.repeat(2000)}`;
    const r = await renderPipeline(src, opts);
    expect(r.svg).toBeNull();
    expect(r.error).toMatch(
      /^Line 2 is 6011 characters long; the limit is 1000\./
    );
  });

  it('accepts a line at the length cap', () => {
    expect(
      inputSizeError(`flowchart\n(a) -> (${'b'.repeat(1000 - 9)})`)
    ).toBeNull();
  });

  it('refuses a dagre-laid-out graph past the graph cap, before layout', async () => {
    // The chart-type line plus 150 lines of one node and one connector: 301.
    const r = await renderPipeline(chain(150), opts);
    expect(r.svg).toBeNull();
    expect(r.error).toBe(
      'The boxes-and-lines diagram has 301 nodes and edges; the limit for this chart type is 300. Split it into smaller diagrams.'
    );
  });

  it('accepts a dagre-laid-out graph at the graph cap', () => {
    expect(inputSizeError(chain(149))).toBeNull();
  });

  it('counts every connector on a line toward the graph cap', () => {
    // 51 nodes and 50 connectors a line, so 51 a line: five lines and the
    // chart-type line are 256, six are 307.
    const line = Array.from({ length: 51 }, (_, i) => `n${i}`).join(' -> ');
    const src = (n: number) =>
      ['boxes-and-lines', ...Array.from({ length: n }, () => line)].join('\n');
    expect(inputSizeError(src(5))).toBeNull();
    expect(inputSizeError(src(6))).toMatch(
      /has 307 nodes and edges; the limit for this chart type is 300/
    );
  });

  it('counts an edge written with no arrow — an ER relationship, a sitemap child', () => {
    const er = [
      'er',
      ...Array.from({ length: 30 }, (_, t) => [
        `t${t}`,
        ...Array.from({ length: 9 }, () => `  1-has-* t${(t + 1) % 30}`),
      ]).flat(),
    ];
    expect(er.length).toBe(301);
    expect(inputSizeError(er.join('\n'))).toMatch(
      /^The er diagram has 301 nodes and edges/
    );
    const sitemap = [
      'sitemap',
      ...Array.from({ length: 300 }, (_, i) => `${i ? '  ' : ''}Page ${i}`),
    ];
    expect(inputSizeError(sitemap.join('\n'))).toMatch(
      /^The sitemap diagram has 301 nodes and edges/
    );
  });

  it('holds a chart type dagre does not lay out to the node and edge cap only', async () => {
    // The chart-type line plus 999 lines of one node and one connector each.
    expect(inputSizeError(messages(999))).toBeNull();
    const r = await renderPipeline(messages(1001), opts);
    expect(r.svg).toBeNull();
    expect(r.error).toMatch(
      /more than 2000 nodes and edges \(counted to line 1001\)/
    );
  });

  it('lets every gallery fixture through every cap', () => {
    const dir = assetRoots()
      .map((root) => join(root, 'gallery', 'fixtures'))
      .find((d) => existsSync(d));
    expect(dir).toBeDefined();
    const files = readdirSync(dir!).filter((f) => f.endsWith('.dgmo'));
    expect(files.length).toBeGreaterThan(50);
    const refused = files.filter(
      (f) => inputSizeError(readFileSync(join(dir!, f), 'utf8')) !== null
    );
    expect(refused).toEqual([]);
  });

  describe('reads the chart type past a leading palette line, as parseDgmo does (#1663)', () => {
    const GRAPH_TYPES = [
      'boxes-and-lines',
      'flowchart',
      'er',
      'class',
      'state',
      'c4',
      'infra',
      'pert',
      'sitemap',
    ];
    // The chart-type line plus 150 lines of one node and one connector: 301
    // without the palette line, 302 with it — both past MAX_GRAPH_COUNT.
    const arrows = Array.from({ length: 150 }, (_, i) => `a${i} -> b${i}`);
    for (const type of GRAPH_TYPES) {
      it(`refuses a ${type} graph past the graph cap with or without a palette line`, () => {
        const bare = [type, ...arrows].join('\n');
        const withPalette = `palette nord\n${bare}`;
        expect(inputSizeError(bare)).toBe(
          `The ${type} diagram has 301 nodes and edges; the limit for this chart type is 300. Split it into smaller diagrams.`
        );
        expect(inputSizeError(withPalette)).toBe(
          `The ${type} diagram has 302 nodes and edges; the limit for this chart type is 300. Split it into smaller diagrams.`
        );
      });
    }

    it('refuses the 2000-count palette payload before renderPipeline lays it out', async () => {
      const src = [
        'palette nord',
        'boxes-and-lines',
        ...Array.from({ length: 999 }, (_, i) => `a${i} -> b${i}`),
      ].join('\n');
      const r = await renderPipeline(src, opts);
      expect(r.svg).toBeNull();
      expect(r.error).toMatch(
        /^The boxes-and-lines diagram has 2000 nodes and edges; the limit for this chart type is 300\./
      );
    });

    it('still passes a small diagram with a palette line', () => {
      expect(
        inputSizeError('palette nord\nboxes-and-lines\na -> b\nb -> c')
      ).toBeNull();
    });
  });

  describe('reads the chart type past a leading size or aspect line, as render() does (#2791)', () => {
    const GRAPH_TYPES = [
      'boxes-and-lines',
      'flowchart',
      'er',
      'class',
      'state',
      'c4',
      'infra',
      'pert',
      'sitemap',
    ];
    const CANVAS_LINES = ['size 1200x675', 'aspect 16:9'];
    // The chart-type line plus 150 lines of one node and one connector: 301
    // without the canvas line, 302 with it — both past MAX_GRAPH_COUNT.
    const arrows = Array.from({ length: 150 }, (_, i) => `a${i} -> b${i}`);
    for (const line of CANVAS_LINES) {
      for (const type of GRAPH_TYPES) {
        it(`refuses a ${type} graph past the graph cap behind a leading \`${line}\` line`, () => {
          const src = [line, type, ...arrows].join('\n');
          expect(inputSizeError(src)).toBe(
            `The ${type} diagram has 302 nodes and edges; the limit for this chart type is 300. Split it into smaller diagrams.`
          );
        });
      }
    }

    // The audit's payload: 400 edges behind a size line, 801 nodes and edges.
    for (const line of CANVAS_LINES) {
      it(`refuses the 400-edge \`${line}\` payload before renderPipeline lays it out`, async () => {
        const src = [
          line,
          'boxes-and-lines',
          ...Array.from({ length: 400 }, (_, i) => `N${i} -> N${i + 1}`),
        ].join('\n');
        const r = await renderPipeline(src, opts);
        expect(r.svg).toBeNull();
        expect(r.error).toMatch(
          /^The boxes-and-lines diagram has 802 nodes and edges; the limit for this chart type is 300\./
        );
      });
    }

    it('still passes a small diagram with a leading size line', () => {
      expect(
        inputSizeError('size 1200x675\nboxes-and-lines\na -> b\nb -> c')
      ).toBeNull();
    });
  });

  // render() appends the highlight option to the diagram as a line, inner line
  // breaks intact, and parses the result: a multi-line highlight carried a
  // graph past every cap the dgmo argument is held to (#2791).
  describe('holds the highlight option to one line within the line cap (#2791)', () => {
    const small = 'boxes-and-lines\na -> b';
    // Over MAX_GRAPH_COUNT once appended, as the audit's payload was (it was
    // 400 edges); 160 keeps a base-side red run's layout short.
    const edges = Array.from({ length: 160 }, (_, i) => `N${i} -> N${i + 1}`);

    it('refuses a highlight carrying graph lines, before render() lays them out', async () => {
      expect(inputSizeError([small, ...edges].join('\n'))).toMatch(
        /the limit for this chart type is 300/
      );
      const r = await renderPipeline(small, {
        ...opts,
        highlight: ['a', ...edges].join('\n'),
      });
      expect(r.svg).toBeNull();
      expect(r.error).toBe(
        'highlight must be one line; it contains a line break.'
      );
    });

    it('refuses a carriage return in the highlight', async () => {
      const r = await renderPipeline(small, { ...opts, highlight: 'a\rb' });
      expect(r.svg).toBeNull();
      expect(r.error).toMatch(/^highlight must be one line/);
    });

    it('refuses a highlight past the line cap', async () => {
      const r = await renderPipeline(small, {
        ...opts,
        highlight: 'a'.repeat(1001),
      });
      expect(r.svg).toBeNull();
      expect(r.error).toBe(
        'highlight is 1001 characters long; the limit is 1000.'
      );
    });

    it('still draws a one-line highlight, and none', async () => {
      for (const highlight of ['a', 'none', 'a'.repeat(1000)]) {
        const r = await renderPipeline(small, { ...opts, highlight });
        expect(r.error).toBeNull();
        expect(r.svg).toContain('<svg');
      }
    });
  });
});

// The payload of diagrammo/diagrammo#2793: no line names the chart type, so
// reading it infers one from the whole text, and lines of '[' with no ']' plus a
// bare `->` make that inference quadratic in the text's length. Each line is
// within the line cap and the whole is within the node and edge cap.
const unclosed = (lines: number) =>
  [...Array.from({ length: lines }, () => 'a ['.repeat(300)), '->'].join('\n');

/** A text of exactly `total` characters that every other cap lets through. */
const textOf = (total: number) => {
  const lines = ['pie'];
  let length = 3;
  while (length < total) {
    const n = Math.min(999, total - length - 1);
    lines.push('x'.repeat(n));
    length += n + 1;
  }
  return lines.join('\n');
};

describe('holds the whole text to a length cap before reading its chart type (#2793)', () => {
  it('refuses the inference payload before inferring anything', async () => {
    const src = unclosed(222);
    expect(src.length).toBe(200_024);
    expect(inputSizeError(src)).toBe(
      'The diagram is 200024 characters long; the limit is 50000. Split it into smaller diagrams.'
    );
    const r = await renderPipeline(src, opts);
    expect(r.svg).toBeNull();
    expect(r.error).toMatch(/^The diagram is 200024 characters long/);
  });

  it('accepts a text at the cap, and refuses one character more', () => {
    expect(textOf(50_000).length).toBe(50_000);
    expect(inputSizeError(textOf(50_000))).toBeNull();
    expect(inputSizeError(textOf(50_001))).toBe(
      'The diagram is 50001 characters long; the limit is 50000. Split it into smaller diagrams.'
    );
  });
});

// The payloads of diagrammo/diagrammo#2798: the library rewrites `$...$` math
// before it parses, and render() lays out text rewritten twice, so connectors
// and a chart type's name the raw text does not show appear after the gate.
describe('holds every cap on the math-rewritten text too (#2798)', () => {
  // `-$^{}$>` is `->` after one rewrite; the escaped span is still literal
  // after one and becomes `->` after the second.
  const HIDDEN = '-$^{}$>';
  const TWO_PASS = '$^{}-\\$\\_\\{\\}\\$>$';
  const graph = (header: string, connector: string, edges: number) =>
    [
      header,
      ...Array.from(
        { length: edges },
        (_, i) => `N${i} ${connector} N${i + 1}`
      ),
    ].join('\n');

  it('refuses connectors hidden in a math span, before renderPipeline lays them out', async () => {
    const src = graph('boxes-and-lines', HIDDEN, 160);
    expect(inputSizeError(src)).toBe(
      'The boxes-and-lines diagram has 321 nodes and edges; the limit for this chart type is 300. Split it into smaller diagrams.'
    );
    const r = await renderPipeline(src, opts);
    expect(r.svg).toBeNull();
    expect(r.error).toMatch(/^The boxes-and-lines diagram has 321 nodes/);
  });

  it('refuses a chart-type header split by a math span', () => {
    expect(inputSizeError(graph('flow$^{}$chart', HIDDEN, 160))).toBe(
      'The flowchart diagram has 321 nodes and edges; the limit for this chart type is 300. Split it into smaller diagrams.'
    );
  });

  it('refuses connectors that only the second rewrite reveals', async () => {
    const src = graph('boxes-and-lines', TWO_PASS, 160);
    expect(src).not.toMatch(/->/);
    expect(inputSizeError(src)).toBe(
      'The boxes-and-lines diagram has 321 nodes and edges; the limit for this chart type is 300. Split it into smaller diagrams.'
    );
    const r = await renderPipeline(src, opts);
    expect(r.svg).toBeNull();
    expect(r.error).toMatch(/^The boxes-and-lines diagram has 321 nodes/);
  });

  it('holds the node-and-edge cap on the rewritten text in any chart type', () => {
    const src = [
      'sequence',
      ...Array.from({ length: 1100 }, () => `A ${HIDDEN} B`),
    ].join('\n');
    expect(inputSizeError(src)).toMatch(
      /^The diagram has more than 2000 nodes and edges \(counted to line \d+\)\./
    );
  });

  // The rewrite scans each line quadratically and recurses per nested `^{`,
  // so the raw line cap must refuse these before any rewrite runs.
  it('refuses an over-long line of math openers by the line cap, before rewriting it', () => {
    const src = 'boxes-and-lines\n' + '$1'.repeat(24_990);
    rewriteSpy.calls = 0;
    expect(inputSizeError(src)).toBe(
      'Line 2 is 49980 characters long; the limit is 1000. Split it or shorten it.'
    );
    expect(rewriteSpy.calls).toBe(0);
  });

  it('refuses a deeply nested math line by the line cap, without throwing', () => {
    const src = '$' + '^{'.repeat(12_000) + '1' + '}'.repeat(12_000) + '$';
    rewriteSpy.calls = 0;
    expect(() => inputSizeError(src)).not.toThrow();
    expect(rewriteSpy.calls).toBe(0);
    expect(inputSizeError(src)).toBe(
      `Line 1 is ${src.length} characters long; the limit is 1000. Split it or shorten it.`
    );
  });

  it('still passes a small diagram with math in it', async () => {
    const src = 'boxes-and-lines\na -$^{}$> b\n$x^2$ -> c';
    expect(inputSizeError(src)).toBeNull();
    const r = await renderPipeline(src, opts);
    expect(r.error).toBeNull();
    expect(r.svg).toContain('<svg');
  });
});

// The payload of diagrammo/diagrammo#2813: a data row is one line however many
// values it holds, and `line` draws every value of every series. Twenty rows
// of 400 values under 400 declared series passed every cap and took 9-15 s.
function manyValues(rows: number, values: number): string {
  return [
    'line',
    'series',
    ...Array.from({ length: values }, (_, s) => `  s${s}`),
    ...Array.from(
      { length: rows },
      (_, r) =>
        `r${r} ${Array.from({ length: values }, (_, v) => ((v + r) % 9) + 1).join(' ')}`
    ),
  ].join('\n');
}

// The ways a data row writes one value: sign, decimal, exponent, hex and both
// digit-group separators. (A marimekko row's `40%` counts too.)
const VALUE_FORMS = ['1', '-2.5', '+3', '.5', '1e3', '0x10', '1,000', '1_000'];
const formsRow = (n: number) =>
  `r ${Array.from({ length: n }, (_, i) => VALUE_FORMS[i % VALUE_FORMS.length]).join(' ')}`;

describe('holds the data values a row carries to a cap (#2813)', () => {
  it('refuses the many-series line chart before render', async () => {
    const src = manyValues(20, 400);
    // 399 values past the first a row: the fourth row passes 1500, on line
    // 1 (type) + 1 (series) + 400 (names) + 4.
    const expected =
      'The diagram has more than 1500 data values past the first on each row (counted to line 406). Split it into smaller charts or chart fewer series.';
    expect(inputSizeError(src)).toBe(expected);
    const r = await renderPipeline(src, opts);
    expect(r.svg).toBeNull();
    expect(r.error).toBe(expected);
  });

  it('counts every value form the library reads', () => {
    const parsed = parseDataRowValues(formsRow(VALUE_FORMS.length), {
      multiValue: true,
    });
    expect(parsed?.values.length).toBe(VALUE_FORMS.length);
  });

  it('accepts 1500 values past the first on each row, and refuses 1501', () => {
    // Fifteen rows of 101 values: 100 past the first each.
    const rows = Array.from({ length: 15 }, () => formsRow(101));
    expect(inputSizeError(['line', ...rows].join('\n'))).toBeNull();
    expect(inputSizeError(['line', ...rows, formsRow(2)].join('\n'))).toBe(
      'The diagram has more than 1500 data values past the first on each row (counted to line 17). Split it into smaller charts or chart fewer series.'
    );
  });

  it('counts a true-minus value, as the dot and waterfall parsers read it', () => {
    // A dot chart of 300 series and 50 rows of `−1` (U+2212): 15,000 values
    // the dot parser reads, none of them a JavaScript number as written.
    const src = [
      'dot',
      'series',
      ...Array.from({ length: 300 }, (_, s) => `  s${s}`),
      ...Array.from(
        { length: 50 },
        (_, r) => `r${r} ${Array.from({ length: 300 }, () => '−1').join(' ')}`
      ),
    ].join('\n');
    expect(inputSizeError(src)).toBe(
      'The diagram has more than 1500 data values past the first on each row (counted to line 308). Split it into smaller charts or chart fewer series.'
    );
  });

  it('counts comma-joined values, as boxplot and histogram rows read them', () => {
    // `boxplot` with `points` draws every value; a row may join them with
    // commas. Thirty rows of 60 comma-joined values: 59 past the first each.
    const row = Array.from({ length: 60 }, (_, v) => (v % 9) + 1).join(',');
    const src = [
      'boxplot',
      'points',
      ...Array.from({ length: 30 }, () => row),
    ].join('\n');
    // 59 a row: the 26th row (line 28) passes 1500.
    expect(inputSizeError(src)).toBe(
      'The diagram has more than 1500 data values past the first on each row (counted to line 28). Split it into smaller charts or chart fewer series.'
    );
    // A thousands group is still one value, as the library reads it.
    const groups = `r ${Array.from({ length: 101 }, () => '1,000').join(' ')}`;
    expect(
      inputSizeError(
        ['line', ...Array.from({ length: 10 }, () => groups)].join('\n')
      )
    ).toBeNull();
  });

  it('does not count a word, a date or a duration as a value', () => {
    const row = `r ${'Q1 2024-01-01 10d v2.0 '.repeat(40).trim()}`;
    expect(
      inputSizeError(
        ['line', ...Array.from({ length: 20 }, () => row)].join('\n')
      )
    ).toBeNull();
  });
});

// The payload of diagrammo/diagrammo#2832: a marimekko row keeps its column
// however few values it carries and draws one rect per declared series, so
// 1,900 series over 50 rows of `rN 1 1` (50 values past the first) drew 95,000.
function marimekko(series: number, rows: number, head: string[] = []): string {
  return [
    ...head,
    'bar',
    'widths',
    '',
    'stack',
    ...Array.from({ length: series }, (_, s) => `  s${s}`),
    ...Array.from({ length: rows }, (_, r) => `r${r} 1 1`),
  ].join('\n');
}

describe('holds a marimekko to the cells it draws (#2832)', () => {
  it('refuses the padded marimekko before render', async () => {
    const src = marimekko(1900, 50);
    const expected =
      'The marimekko chart draws 95000 cells (1900 series × 50 rows); the limit is 1500. Chart fewer series or fewer rows.';
    expect(inputSizeError(src)).toBe(expected);
    const r = await renderPipeline(src, opts);
    expect(r.svg).toBeNull();
    expect(r.error).toBe(expected);
  });

  it('accepts 1500 cells, and refuses 1550', () => {
    expect(inputSizeError(marimekko(30, 50))).toBeNull();
    expect(inputSizeError(marimekko(31, 50))).toBe(
      'The marimekko chart draws 1550 cells (31 series × 50 rows); the limit is 1500. Chart fewer series or fewer rows.'
    );
  });

  it('reads the chart past a leading palette or size line', () => {
    for (const head of [['palette nord'], ['size 800x600']]) {
      expect(inputSizeError(marimekko(31, 50, head))).toMatch(
        /^The marimekko chart draws 1550 cells/
      );
    }
  });

  it('holds only a marimekko to it: a stack drops the short rows', () => {
    const stack = [
      'bar',
      '',
      'stack',
      ...Array.from({ length: 400 }, (_, s) => `  s${s}`),
      ...Array.from({ length: 50 }, (_, r) => `r${r} 1 1`),
    ].join('\n');
    expect(inputSizeError(stack)).toBeNull();
  });
});

// dgmo's line fixtures carrying 1,057 values past the first on each row, copied
// from dgmo/tests/fixtures: the value cap must let them render (#2832).
describe('lets the dense line fixtures through every cap (#2832)', () => {
  const dir = fileURLToPath(new URL('./fixtures/dense-line/', import.meta.url));
  for (const f of [
    'line-notes-2390.dgmo',
    'line-note-tips-2555.dgmo',
    'line-facet-notes-2491.dgmo',
  ]) {
    it(f, () => {
      expect(inputSizeError(readFileSync(join(dir, f), 'utf8'))).toBeNull();
    });
  }
});
