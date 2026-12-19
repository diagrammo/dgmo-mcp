// ============================================================
// suggest.test.ts — the chart-type SELECTION gate (moved here from dgmo).
//
// Selection is AI-authoring functionality owned by this server, so its tests
// live here too. Covers: trigger-id integrity against the dgmo registry, the
// hybrid scorer's contiguous-dominance + confidence rules, and selection
// accuracy on a representative natural-language set.
// ============================================================

import { describe, it, expect } from 'vitest';
import { chartTypes } from '@diagrammo/dgmo';
import {
  suggestChartTypes,
  scoreChartType,
  confidence,
  matchesContiguously,
  normalize,
  CONTIGUITY_DOMINANCE,
  MIN_PRIMARY_SCORE,
} from '../src/suggest/scoring';
import { TRIGGERS, VARIANTS } from '../src/suggest/triggers';
import familyJson from '../src/chart-families.json';
import { internalChartTypeIds } from '../src/internal-flag';

const validIds = new Set(chartTypes.map((c) => c.id));

/**
 * Types that route but are never OFFERED (`ChartTypeMeta.internal`).
 *
 * 🔴 If the "every chart type has at least one trigger" check below fails on
 * one of these, adding a trigger phrase is EXACTLY the wrong fix. It is the
 * path of least resistance and it would make the assistant start proposing
 * `live-link` pointers to users who asked for a diagram — a file needing an id
 * only its publisher can hand out. The suggester drops these from its candidate
 * pool (src/suggest/scoring.ts), and the test below asserts it.
 */
const internalIds = internalChartTypeIds(chartTypes);
const offeredIds = new Set(
  chartTypes.map((c) => c.id).filter((id) => !internalIds.has(id))
);

describe('trigger vocabulary integrity (keyed by the dgmo registry)', () => {
  it('every TRIGGERS key is a real chart-type id', () => {
    // A type new in the next dgmo is in the registry before it is in the
    // INSTALLED package. Its phrases must land first: the release gate runs
    // against the new dgmo, where the test below wants them.
    const known = new Set([...validIds, ...Object.keys(familyJson.types)]);
    const bad = Object.keys(TRIGGERS).filter((id) => !known.has(id));
    expect(bad, `unknown ids: ${bad.join(', ')}`).toEqual([]);
  });
  it('every OFFERED chart type has at least one trigger', () => {
    const missing = [...offeredIds].filter((id) => !TRIGGERS[id]?.length);
    expect(missing, `types with no triggers: ${missing.join(', ')}`).toEqual(
      []
    );
  });

  it('no internal type is in the suggester candidate pool', () => {
    const internal = [...internalIds];
    if (internal.length === 0) {
      // The INSTALLED @diagrammo/dgmo predates the `internal` flag. This guard
      // goes live by itself on the next dep bump — F7: mcp reads the installed
      // package, so its exceptions land before or with the dgmo publish, never
      // after, and a guard that cannot see the flag yet must not be red.
      console.warn(
        'installed @diagrammo/dgmo has no internal chart types — this guard is inert until the dep bump'
      );
      return;
    }
    for (const id of internal) {
      // Neither reachable by trigger…
      expect(TRIGGERS[id], `'${id}' has a trigger phrase`).toBeUndefined();
      // …nor by any prompt at all, since it is filtered from the pool.
      expect(
        suggestChartTypes(`draw me a ${id}`).ranked.some(
          (r) => r.type.id === id
        ),
        `'${id}' can be suggested`
      ).toBe(false);
    }
  });
  it('no trigger phrase belongs to more than one type', () => {
    const seen = new Map<string, string>();
    const collisions: string[] = [];
    for (const [id, ts] of Object.entries(TRIGGERS))
      for (const t of ts) {
        if (seen.has(t)) collisions.push(`"${t}": ${seen.get(t)} vs ${id}`);
        else seen.set(t, id);
      }
    expect(collisions).toEqual([]);
  });
  // A variant keyword picks its BASE type, so it may repeat its own base's
  // phrase ("fundraising thermometer" on goal) but never another type's
  // (diagrammo/diagrammo#1945).
  it('no variant keyword points at a type other than its base', () => {
    const owner = new Map<string, string>();
    for (const [id, ts] of Object.entries(TRIGGERS))
      for (const t of ts) owner.set(t, id);
    const collisions: string[] = [];
    for (const [base, list] of Object.entries(VARIANTS))
      for (const v of list)
        for (const t of v.phrases) {
          const other = owner.get(t);
          if (other !== undefined && other !== base)
            collisions.push(`"${t}": ${other} vs ${v.id}`);
          else owner.set(t, base);
        }
    expect(collisions).toEqual([]);
  });
  it('every variant is keyed by a real chart type', () => {
    const bad = Object.keys(VARIANTS).filter((id) => !validIds.has(id));
    expect(bad).toEqual([]);
  });
});

describe('a variant keyword picks the base type and names the variant', () => {
  const pick = (prompt: string, suggest = suggestChartTypes) => {
    const top = suggest(prompt).ranked[0];
    return { type: top?.type.id, variants: top?.variants ?? [] };
  };

  it('"doughnut chart of budget" → pie, the donut variant, `hole`', () => {
    const { type, variants } = pick('doughnut chart of budget');
    expect(type).toBe('pie');
    expect(variants).toContainEqual(
      expect.objectContaining({ id: 'pie-donut', produces: 'hole' })
    );
  });
  it('"c4 level 2 for our app" → c4, the containers variant', () => {
    const { type, variants } = pick('c4 level 2 for our app');
    expect(type).toBe('c4');
    expect(variants.map((v) => v.id)).toEqual(['c4-containers']);
  });
  it('"critical path gantt" → gantt, the critical-path variant', () => {
    const { type, variants } = pick('critical path gantt');
    expect(type).toBe('gantt');
    expect(variants.map((v) => v.id)).toEqual(['gantt-critical-path']);
  });
  it('"a BPMN process for insurance claims" → swimlane, the BPMN variant (diagrammo/diagrammo#1874)', () => {
    const { type, variants } = pick('a BPMN process for insurance claims');
    expect(type).toBe('swimlane');
    expect(variants.map((v) => v.id)).toEqual(['swimlane-bpmn']);
  });
  it('"fundraising thermometer" → goal, the thermometer variant', () => {
    const { type, variants } = pick('fundraising thermometer');
    expect(type).toBe('goal');
    expect(variants.map((v) => v.id)).toEqual(['goal-thermometer']);
  });
  it('"a marimekko chart of market share by region" → bar, the Marimekko variant, `widths` (diagrammo/diagrammo#1872)', () => {
    // "market share" is a pie phrase; "marimekko" is distinctive and wins.
    const { type, variants } = pick(
      'a marimekko chart of market share by region'
    );
    expect(type).toBe('bar');
    expect(variants).toContainEqual(
      expect.objectContaining({ id: 'bar-marimekko', produces: 'widths' })
    );
  });
  it('"mekko" and "mosaic" name it too', () => {
    expect(
      pick('a mekko of revenue by segment').variants.map((v) => v.id)
    ).toContain('bar-marimekko');
  });
  it('a keyword another type shares needs the base type in the prompt', () => {
    // "critical path" alone stays with pert's "critical path method".
    expect(pick('critical path method for the launch').type).toBe('pert');
    // "ring chart" (pie-donut) shares "ring" with the ring type.
    expect(pick('ring diagram of concentric rings').type).toBe('ring');
    expect(
      scoreChartType('a ring chart of teams', {
        id: 'pie',
        description: '',
      }).variants
    ).toEqual([]);
  });
});

describe('hybrid scorer mechanics', () => {
  it('a contiguous trigger phrase dominates loose token overlap', () => {
    const org = chartTypes.find((c) => c.id === 'org')!;
    const { score } = scoreChartType('org chart for the team', org);
    expect(score).toBeGreaterThanOrEqual(CONTIGUITY_DOMINANCE);
  });
  it('matchesContiguously is token-based, not substring', () => {
    expect(
      matchesContiguously(normalize('water diagram'), normalize('er'))
    ).toBe(false);
  });
  it('confidence: below floor → ambiguous; uncontested → high', () => {
    expect(confidence(0.5, 0)).toBe('ambiguous');
    expect(confidence(MIN_PRIMARY_SCORE, 0)).toBe('high');
    expect(confidence(4, 2)).toBe('high');
    expect(confidence(3, 2)).toBe('medium');
  });
});

// diagrammo#1286: "create a high level block diagram" answered boxes-and-lines,
// because its incidental `high level` phrase outscored `block diagram` on IDF.
describe('a prompt that names a type gets that type', () => {
  const top = (prompt: string) => {
    const r = suggestChartTypes(prompt);
    return { id: r.ranked[0]?.type.id, confidence: r.confidence };
  };
  it.each([
    [
      'analyze the code in this repo and create a high level block diagram',
      'block',
    ],
    ['make a pie chart of revenue by region', 'pie'],
    ['convert this flowchart into a sequence diagram', 'sequence'],
  ])('"%s" → %s, high confidence', (prompt, id) => {
    expect(top(prompt)).toEqual({ id, confidence: 'high' });
  });
  it.each([
    ['a mind map diagram of my ideas', 'mindmap'],
    ['customer journey map diagram', 'journey-map'],
    ['tech radar chart for our stack', 'tech-radar'],
  ])(
    'a longer name that overlaps it wins: "%s" → %s, not the shorter name',
    (prompt, id) => {
      expect(top(prompt).id).toBe(id);
    }
  );
  it('the name is a whole-token match, not a substring', () => {
    // "timeline chart" must not name `line`.
    expect(top('a timeline chart of releases').id).toBe('timeline');
  });
  it('"high level" and "connect" are no boxes-and-lines trigger phrase', () => {
    // No contiguous phrase fires; "connect" keeps only its token-overlap
    // credit from "how they connect".
    const bnl = chartTypes.find((c) => c.id === 'boxes-and-lines')!;
    for (const prompt of [
      'a high level overview of the system',
      'connect my services',
    ])
      expect(scoreChartType(prompt, bnl).breakdown.contig).toBe(0);
  });
  it('"high level" is not a pyramid "level" either', () => {
    const pyramid = chartTypes.find((c) => c.id === 'pyramid')!;
    expect(
      scoreChartType('a high level overview of the system', pyramid).score
    ).toBeLessThan(CONTIGUITY_DOMINANCE);
    expect(
      top('levels of the food chain from producers up to apex predators').id
    ).toBe('pyramid');
  });
  it('an architecture diagram is boxes-and-lines, high level or not', () => {
    for (const prompt of [
      'create a high level architecture diagram',
      'draw an architecture diagram of the backend',
    ])
      expect(top(prompt)).toEqual({
        id: 'boxes-and-lines',
        confidence: 'high',
      });
  });
  // Owner's rule, diagrammo/diagrammo#1447: "architecture" alone is
  // boxes-and-lines; an ask that also names traffic infrastructure — a load
  // balancer, a WAF, a firewall, requests per second — is infra.
  it('a plain architecture ask is boxes-and-lines, even naming a message queue', () => {
    for (const prompt of [
      'an architecture diagram of a small web app',
      // The first-try probe's architecture prompt (scripts/first-try-probe.py
      // in diagrammo/diagrammo), which answered infra on 3 of 4 runs.
      'Draw an architecture diagram of a small web app: a React single-page app talks to an ' +
        'API gateway, which routes to an auth service and an orders service; the orders service ' +
        'uses a Postgres database and publishes events to a message queue that a notification ' +
        'worker consumes to send email. Group the backend services together.',
    ])
      expect(top(prompt).id, prompt).toBe('boxes-and-lines');
  });
  it('an architecture ask naming traffic infrastructure is infra', () => {
    for (const prompt of [
      'architecture with a load balancer and WAF at 5000 RPS',
      'an architecture diagram with a load balancer in front of the web app',
      'architecture diagram of the web app behind a WAF and a firewall',
      'architecture for a service handling 2000 requests per second',
    ])
      expect(top(prompt).id, prompt).toBe('infra');
  });
  // Each signal ALONE beats "architecture diagram", a longer phrase match: the
  // signal is precedence, not one more phrase (SIGNAL_DOMINANCE).
  it('one traffic-infrastructure signal alone makes an architecture diagram infra', () => {
    for (const prompt of [
      'an architecture diagram of a small web app behind a WAF',
      'an architecture diagram of a web app with a firewall',
      'architecture diagram of a web app handling 5000 RPS',
      'an architecture diagram of a web app serving 300 requests per second',
      'an architecture diagram with load balancers in front of the web app',
      'an architecture diagram of an internet-facing web app',
      'an architecture diagram of our network infrastructure',
    ])
      expect(top(prompt).id, prompt).toBe('infra');
  });
  it('a type named outright still beats a signal', () => {
    expect(top('a sequence diagram of a request through the WAF').id).toBe(
      'sequence'
    );
  });
  // Bare "network" is no signal: other types own "general-purpose network",
  // "project network" and "task dependency network".
  it('a network that is not traffic infrastructure is not infra', () => {
    for (const prompt of [
      'an architecture diagram of a general-purpose network of services',
      'a task dependency network for the launch plan',
    ])
      expect(top(prompt).id, prompt).not.toBe('infra');
  });
});

describe('selection accuracy — natural language', () => {
  const cases: { prompt: string; accept: string[] }[] = [
    { prompt: 'who reports to whom', accept: ['org'] },
    { prompt: 'most common words in customer reviews', accept: ['wordcloud'] },
    { prompt: 'the lifecycle of an order', accept: ['state'] },
    { prompt: 'office locations worldwide of Chevron', accept: ['map'] },
    { prompt: 'who is responsible for each task', accept: ['raci'] },
    { prompt: 'database tables for a blog', accept: ['er'] },
    {
      prompt: 'system architecture of our microservices',
      accept: ['c4', 'infra', 'boxes-and-lines'],
    },
    { prompt: 'gantt chart for the Q3 launch', accept: ['gantt'] },
    {
      prompt: 'feature comparison of three vendors with harvey balls',
      accept: ['comparison'],
    },
    { prompt: 'pugh matrix for build vs buy', accept: ['comparison'] },
    {
      prompt: 'layers of needs from basic to self-actualization',
      accept: ['pyramid'],
    },
    { prompt: 'ring diagram of concentric rings', accept: ['ring'] },
  ];
  for (const { prompt, accept } of cases) {
    it(`"${prompt.slice(0, 42)}" → ${accept.join('/')}`, () => {
      const top1 = suggestChartTypes(prompt).ranked[0]?.type.id;
      expect(accept, `got ${top1}`).toContain(top1);
    });
  }
});

// A request for a QR code — Wi-Fi, contact, event, place or link — is a `qr`
// card, whatever else the prompt names (a calendar, a map, a website).
describe('QR code requests suggest qr (#3057)', () => {
  for (const prompt of [
    'make a QR code for our guest Wi-Fi',
    'a QR code people can scan to save my contact details',
    'QR code for the conference event so guests can add it to their calendar',
    'make a QR code that opens our office location on a map',
    'generate a QR code linking to our website',
  ]) {
    it(prompt, () => {
      const top1 = suggestChartTypes(prompt).ranked[0]?.type.id;
      expect(top1, prompt).toBe('qr');
    });
  }
});

describe('a prompt repeating a type name costs time in proportion to its length (#2793)', () => {
  // Each occurrence of '<type> <noun>' used to rescan the whole prompt for
  // every other type's phrases, so four times the prompt took about fourteen
  // times as long. Compared as a ratio of the fastest of several runs, never
  // against a wall-clock deadline. A fresh prompt each run, since the names a
  // prompt holds are kept for the next call with the same prompt.
  const fastest = (chars: number) => {
    let best = Infinity;
    for (let run = 0; run < 5; run++) {
      const prompt = `run ${run} ${chars} ${'er chart '.repeat(chars / 9)}`;
      const t = performance.now();
      suggestChartTypes(prompt.slice(0, chars));
      best = Math.min(best, performance.now() - t);
    }
    return best;
  };

  it('four times the prompt takes under eight times as long', () => {
    fastest(1250); // warm the scorer's tables
    const ratio = fastest(5000) / fastest(1250);
    expect(ratio).toBeLessThan(8);
  });

  it('still names a repeated type', () => {
    expect(suggestChartTypes('er chart '.repeat(555)).ranked[0]?.type.id).toBe(
      'er'
    );
  });
});
