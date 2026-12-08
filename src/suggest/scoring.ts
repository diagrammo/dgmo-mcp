// ============================================================
// Chart-type SELECTION engine (moved out of the dgmo render library).
// ============================================================
//
// "Given a plain-English prompt, which chart type?" is AI-authoring
// functionality — only this MCP server (and the eval harness) needs it, so it
// lives here, NOT in @diagrammo/dgmo, which every renderer (Obsidian, Astro,
// the desktop/online apps) bundles and would otherwise ship NLP trigger vocab
// it never invokes. The dgmo library still owns the chart-type REGISTRY
// (ids / descriptions / fallback flag — used by its parser, router, CLI); we
// import that and pair it with the local TRIGGERS vocabulary.
//
// Algorithm: a hybrid of two signals so we get both precision and recall:
//   PRIMARY (precise)   contiguous trigger-phrase matches, weighted by token
//                       count and multiplied by CONTIGUITY_DOMINANCE so a real
//                       phrase always wins (keeps trigger-word prompts at #1).
//   SECONDARY (recall)  IDF-weighted token-subset overlap (stopword-stripped,
//                       plural-stemmed, non-contiguous) — rescues natural-
//                       language paraphrases that miss every exact phrase.
//   TIEBREAK            description-word overlap at 0.25x.
//   PRECEDENCE          a prompt that NAMES a type — its id followed by
//                       "diagram"/"chart" ("block diagram", "pie chart") —
//                       gets NAMED_TYPE_DOMINANCE on top, so a named type beats
//                       any sum of incidental phrases (diagrammo#1286).
//
// The scorer is built by `createSuggester(triggers)` so a caller (the eval
// harness's curation UI) can score a *live-edited* vocabulary without a
// rebuild. The module-level exports (`suggestChartTypes`, `scoreChartType`) are
// the instances bound to the committed `TRIGGERS`.

import { chartTypes } from '@diagrammo/dgmo/advanced';
import { TRIGGERS, PRIORS, SIGNALS, VARIANTS } from './triggers.js';
import type { VariantEntry } from './triggers.js';

/** The registry shape we depend on (dgmo owns this; triggers are local). */
interface RegistryType {
  readonly id: string;
  readonly description: string;
  readonly fallback?: boolean;
  /** Routable but never OFFERED — see the filter below. */
  readonly internal?: boolean;
}

/**
 * The candidate pool, with internal types removed.
 *
 * 🔴 An internal type is one nobody hand-authors — `live-link` needs a diagram
 * id only its publisher can hand out. Leaving it in the pool would let the
 * assistant propose a pointer to someone who asked for a diagram, which is
 * worse than useless: the result is a file the user cannot complete.
 *
 * If `suggest.test.ts`'s "every type has a trigger phrase" check ever fails on
 * one of these, adding a trigger is the wrong fix — the exception there names
 * the type and says so.
 */
const REGISTRY: readonly RegistryType[] = (
  chartTypes as readonly RegistryType[]
).filter((t) => !t.internal);

/** The trigger vocabulary shape a suggester scores against. */
export type TriggerMap = Record<string, readonly string[]>;

/** Per-type popularity prior: "when a prompt is ambiguous, how typically does a
 *  user mean THIS chart?" 0 = no bias (default). A small integer (0–PRIOR_MAX). */
export type PriorMap = Record<string, number>;

/** Keyword-bearing variants per base type id (diagrammo#1945). */
type VariantMap = Record<string, readonly VariantEntry[]>;

/** A variant the prompt asked for, by one of its keywords. */
type VariantHit = Omit<VariantEntry, 'phrases'>;

const TYPOGRAPHIC_REPLACEMENTS: [RegExp, string][] = [
  [/[‘’]/g, "'"], // curly single quotes
  [/[“”]/g, '"'], // curly double quotes
  [/[–—]/g, '-'], // en/em dash
  [/×/g, 'x'], // unicode multiplication → ASCII (for "2×2" vs "2x2")
];

/** Normalize a string to lowercase ASCII-ish tokens for matching. */
export function normalize(s: string): string[] {
  let out = s.normalize('NFKD').toLowerCase();
  for (const [re, repl] of TYPOGRAPHIC_REPLACEMENTS)
    out = out.replace(re, repl);
  return out.split(/[^a-z0-9]+/).filter(Boolean);
}

/** Every index at which `triggerTokens` starts as a contiguous slice of
 *  `promptTokens`. */
function contiguousStarts(
  promptTokens: readonly string[],
  triggerTokens: readonly string[]
): number[] {
  const starts: number[] = [];
  if (triggerTokens.length === 0 || triggerTokens.length > promptTokens.length)
    return starts;
  outer: for (let i = 0; i <= promptTokens.length - triggerTokens.length; i++) {
    for (let j = 0; j < triggerTokens.length; j++) {
      if (promptTokens[i + j] !== triggerTokens[j]) continue outer;
    }
    starts.push(i);
  }
  return starts;
}

/** True if `triggerTokens` appears as a contiguous slice of `promptTokens`. */
export function matchesContiguously(
  promptTokens: readonly string[],
  triggerTokens: readonly string[]
): boolean {
  return contiguousStarts(promptTokens, triggerTokens).length > 0;
}

/** The three already-computed score components, surfaced so a UI can explain
 *  *why* a type scored: contiguous-phrase, IDF token-overlap, description. */
export interface ScoreBreakdown {
  /** Contiguous-phrase score, plus NAMED_TYPE_DOMINANCE when the prompt names
   *  the type ("block diagram") and SIGNAL_DOMINANCE when it holds one of the
   *  type's signals ("waf"). */
  readonly contig: number;
  readonly idf: number;
  readonly desc: number;
  /** Popularity-prior contribution (0 unless the type has a prior AND match
   *  signal). `score = contig + idf + desc + prior`; match = score - prior. */
  readonly prior: number;
}

export interface ChartTypeScore {
  readonly type: RegistryType;
  readonly score: number;
  readonly matched: string[];
  readonly breakdown?: ScoreBreakdown;
  /** The variants of this type whose keywords the prompt holds. */
  readonly variants?: readonly VariantHit[];
}

// Generic English function words + generic chart vocabulary, stripped before
// token-overlap matching ("chart"/"diagram" match nothing — every type is one).
const STOPWORDS = new Set([
  'of',
  'the',
  'a',
  'an',
  'our',
  'their',
  'your',
  'my',
  'with',
  'and',
  'to',
  'for',
  'in',
  'on',
  'by',
  'from',
  'how',
  'what',
  'show',
  'me',
  'us',
  'we',
  'i',
  'is',
  'are',
  'do',
  'does',
  'each',
  'between',
  'across',
  'over',
  'per',
  'that',
  'this',
  'they',
  'them',
  'take',
  'through',
  'works',
  'work',
  'about',
  'into',
  'as',
  'it',
  'its',
  'chart',
  'diagram',
  'graph',
  'plot',
  'view',
  'display',
  'visualize',
  'yesterday',
  'using',
  'need',
  'want',
  'use',
  'create',
  'make',
  'give',
  'help',
]);

/** Conservative plural stemmer (plurals only — NOT -ing/-ed). Exported so
 *  external word-tuning tools (console AI Board) stay stem-consistent. */
export function stemPlural(t: string): string {
  if (t.length > 4 && t.endsWith('ies')) return t.slice(0, -3) + 'y';
  // "-es" plural ONLY after a sibilant (boxes→box, watches→watch, dishes→dish,
  // buzzes→buzz, classes→class). For everything else ending in "es" the 'e' is
  // part of the stem (moves, states, names, files, phases, cases) → fall through
  // to the plain "-s" rule below so they stem to move/state/name/… not mov/stat.
  if (t.length > 4 && /(x|z|ch|sh|ss)es$/.test(t)) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss'))
    return t.slice(0, -1);
  return t;
}

/** Tokens for overlap matching: normalized, plural-stemmed, stopword-stripped. */
function matchTokens(s: string): string[] {
  return normalize(s)
    .map(stemPlural)
    .filter((t) => !STOPWORDS.has(t));
}

/** Contiguous matches outrank loose token overlap (larger than any realistic
 *  overlap sum), so a real trigger phrase always wins. */
export const CONTIGUITY_DOMINANCE = 100;

/** A prompt that names a type ("block diagram", "pie chart") asked for THAT
 *  type: this sits far above any realistic sum of contiguous phrases, so
 *  "a high level block diagram" is `block`, not the `high level` phrase on
 *  boxes-and-lines (diagrammo#1286). Credited inside `breakdown.contig`. */
const NAMED_TYPE_DOMINANCE = 10_000;
/** A prompt holding one of a type's SIGNAL phrases ("waf", "firewall", "rps"
 *  on infra) wants that type even when another type's phrase is longer:
 *  "an architecture diagram of a web app behind a WAF" is infra, though
 *  "architecture diagram" (200) outscores "waf" (100) as plain phrases
 *  (diagrammo#1447). Above any realistic sum of contiguous phrases, below
 *  NAMED_TYPE_DOMINANCE so a named type still wins. Credited inside
 *  `breakdown.contig`. */
const SIGNAL_DOMINANCE = 1_000;
/** Variant keywords no other type uses but which are everyday words, so they
 *  pick their variant only when the prompt also names the base type
 *  (diagrammo#1945). Measured on the prompts in the change: as signals,
 *  "an architecture of clustered services" went to bar, "a left to right
 *  timeline of releases" to flowchart, and "gauge customer sentiment over
 *  time" (the verb) to goal. */
const GENERIC_VARIANT_KEYWORDS = new Set([
  'clustered',
  'left to right',
  'gauge',
]);
/** The nouns that turn a type id into a request for it. */
const NAMING_NOUNS = ['diagram', 'diagrams', 'chart', 'charts'];

/** Popularity-prior calibration — a TIE-BREAKER, not a thumb on the scale. A
 *  type's prior contributes `prior * PRIOR_SCALE` to its score, but ONLY when the
 *  type already has match signal (so a prior never resurrects a no-match type or
 *  fakes a confident suggestion). The max contribution (PRIOR_MAX * PRIOR_SCALE)
 *  is the TIE-BREAK MARGIN: a prior can only re-order candidates whose match
 *  scores fall within that margin of each other. It's held ≤ 1 — below a single
 *  distinctive idf token (~1) and far below a contiguous phrase match (100) — so
 *  genuine signal always wins and the prior only settles near-ties. Raise
 *  PRIOR_SCALE to widen the margin (make priors break wider gaps); lower it to
 *  approach a pure exact-tie break. */
export const PRIOR_MAX = 10;
export const PRIOR_SCALE = 0.1; // margin = PRIOR_MAX * PRIOR_SCALE = 1.0

/** A result below this floor means no real trigger phrase fired. */
export const MIN_PRIMARY_SCORE = 1.0;
/** Min absolute score gap before a match is non-ambiguous. */
export const AMBIGUITY_THRESHOLD = 0.5;

export type Confidence = 'high' | 'medium' | 'ambiguous';

export function confidence(top: number, second: number): Confidence {
  if (top < MIN_PRIMARY_SCORE) return 'ambiguous';
  if (second === 0) return 'high';
  if (top >= second * 2) return 'high';
  if (top - second < AMBIGUITY_THRESHOLD) return 'ambiguous';
  return 'medium';
}

export interface SuggestionResult {
  readonly ranked: readonly ChartTypeScore[];
  readonly fallback: readonly RegistryType[];
  readonly confidence: Confidence;
  readonly fellBack: boolean;
}

/** One type's score against one prompt. */
interface TypeScore {
  score: number;
  matched: string[];
  breakdown: ScoreBreakdown;
  variants: VariantHit[];
}

export interface Suggester {
  scoreChartType(prompt: string, type: RegistryType): TypeScore;
  suggestChartTypes(prompt: string): SuggestionResult;
}

/**
 * Build a scorer bound to a specific trigger vocabulary. The IDF document
 * frequency is computed once from `triggers` here, so passing a live-edited map
 * scores exactly as a rebuilt engine would — no rebuild needed to preview edits.
 */
export function createSuggester(
  triggers: TriggerMap,
  priors: PriorMap = {},
  signals: TriggerMap = {},
  variants: VariantMap = {}
): Suggester {
  const triggersFor = (id: string): readonly string[] => triggers[id] ?? [];
  // Signals match plural-stemmed, so "load balancers" holds "load balancer".
  // Tokenized once per vocabulary, as the IDF table below is.
  const signalTokens = new Map(
    Object.entries(signals).map(([id, list]) => [
      id,
      list.map((text) => ({ text, tokens: normalize(text).map(stemPlural) })),
    ])
  );
  /** Clamped prior contribution for a type, before the match-signal gate. */
  const priorBonus = (id: string): number =>
    Math.max(0, Math.min(priors[id] ?? 0, PRIOR_MAX)) * PRIOR_SCALE;

  // IDF: how many chart types use a token in any trigger. Distinctive tokens
  // ("sankey", "raci", "venn") weigh full; generic ones ("flow", "structure")
  // decay. Built once from this vocabulary.
  const triggerDocFreq = ((): Map<string, number> => {
    const df = new Map<string, number>();
    for (const type of REGISTRY) {
      const seen = new Set<string>();
      for (const trigger of triggersFor(type.id))
        for (const tok of matchTokens(trigger)) seen.add(tok);
      for (const tok of seen) df.set(tok, (df.get(tok) ?? 0) + 1);
    }
    return df;
  })();

  const tokenWeight = (tok: string): number => {
    const d = triggerDocFreq.get(tok) ?? 1;
    return d <= 2 ? 1 : 1 / Math.sqrt(d - 1);
  };

  // VARIANT KEYWORDS (diagrammo#1945). A variant keyword picks its BASE type
  // and names the variant. Two strengths, decided per keyword by one rule:
  //   • DISTINCTIVE — none of its tokens appears in any OTHER type's phrases,
  //     signals, variant keywords or id ("doughnut", "marimekko", "rasci").
  //     It names a chart form outright, so it acts as a signal for the base
  //     type (SIGNAL_DOMINANCE): "a marimekko of market share" is bar, though
  //     "market share" is a pie phrase.
  //   • SHARED — a token belongs to another type too ("horizontal", "area",
  //     "critical path", "c4 level 2" via pyramid's "levels"). It counts as an
  //     ordinary phrase, and ONLY when the prompt already matches the base type
  //     some other way ("critical path gantt" is gantt; "critical path" alone
  //     is left to pert's "critical path method").
  //   • GENERIC_VARIANT_KEYWORDS below are treated as SHARED although the rule
  //     calls them distinctive: everyday words that ask for no chart form.
  // Variant keywords are not in the IDF table, so they move no type-phrase score.
  const tokensOutside = (base: string): Set<string> => {
    const out = new Set<string>();
    const add = (text: string) => {
      for (const tok of matchTokens(text)) out.add(tok);
    };
    for (const type of REGISTRY) {
      if (type.id === base) continue;
      add(type.id);
      for (const t of triggersFor(type.id)) add(t);
      for (const t of signals[type.id] ?? []) add(t);
      for (const v of variants[type.id] ?? [])
        for (const t of v.phrases) add(t);
    }
    return out;
  };
  const variantPhrases = new Map(
    Object.entries(variants).map(([base, list]) => {
      const outside = tokensOutside(base);
      return [
        base,
        list.flatMap(({ phrases, ...hit }) =>
          phrases.map((text) => {
            const own = matchTokens(text);
            return {
              text,
              tokens: normalize(text),
              hit,
              distinctive:
                own.length > 0 &&
                own.every((tok) => !outside.has(tok)) &&
                !GENERIC_VARIANT_KEYWORDS.has(text),
            };
          })
        ),
      ];
    })
  );

  // The phrases that can SHADOW a type's name: every type's triggers plus its
  // own id. "mind map diagram" holds "map diagram", but mindmap's "mind map"
  // starts earlier and overlaps it, so the prompt names mindmap, not map.
  const shadowPhrases = REGISTRY.map((type) => ({
    id: type.id,
    phrases: [...triggersFor(type.id), type.id].map(normalize),
  }));

  /** The phrase naming each type the prompt names (`id → "block diagram"`). */
  function namedTypes(promptTokens: readonly string[]): Map<string, string> {
    const named = new Map<string, string>();
    // The types whose phrases start before each token and run over it. Found
    // once a prompt, on the first name occurrence: scanning the prompt for
    // every phrase again at every occurrence made a prompt repeating a name
    // quadratic (diagrammo/diagrammo#2793).
    let coveredBy: Map<number, Set<string>> | undefined;
    const shadowersAt = (start: number): ReadonlySet<string> | undefined => {
      if (coveredBy === undefined) {
        coveredBy = new Map();
        for (const other of shadowPhrases)
          for (const phrase of other.phrases)
            for (const s of contiguousStarts(promptTokens, phrase))
              for (let at = s + 1; at < s + phrase.length; at++) {
                let ids = coveredBy.get(at);
                if (ids === undefined) coveredBy.set(at, (ids = new Set()));
                ids.add(other.id);
              }
      }
      return coveredBy.get(start);
    };
    for (const type of REGISTRY) {
      const name = normalize(type.id);
      for (const noun of NAMING_NOUNS) {
        if (named.has(type.id)) break;
        for (const start of contiguousStarts(promptTokens, [...name, noun])) {
          const shadowers = shadowersAt(start);
          const shadowed =
            shadowers !== undefined &&
            [...shadowers].some((id) => id !== type.id);
          if (!shadowed) {
            named.set(type.id, [...name, noun].join(' '));
            break;
          }
        }
      }
    }
    return named;
  }
  // suggestChartTypes scores every type against one prompt: name it once.
  let lastNamed: { prompt: string; named: Map<string, string> } | undefined;
  const namedFor = (prompt: string): Map<string, string> => {
    if (lastNamed?.prompt !== prompt)
      lastNamed = { prompt, named: namedTypes(normalize(prompt)) };
    return lastNamed.named;
  };

  function scoreChartType(prompt: string, type: RegistryType): TypeScore {
    const promptTokensArr = normalize(prompt);
    const promptMatchTokens = new Set(matchTokens(prompt));
    const matched: string[] = [];
    const triggerList = triggersFor(type.id);

    // PRIMARY: contiguous trigger-phrase matches (precise).
    let contig = 0;
    for (const trigger of triggerList) {
      const triggerTokens = normalize(trigger);
      if (matchesContiguously(promptTokensArr, triggerTokens)) {
        matched.push(trigger);
        contig += triggerTokens.length;
      }
    }

    // SECONDARY: IDF-weighted token-subset overlap (recall).
    const triggerTokenUnion = new Set<string>();
    for (const trigger of triggerList) {
      let hit = false;
      for (const tok of matchTokens(trigger)) {
        triggerTokenUnion.add(tok);
        if (promptMatchTokens.has(tok)) hit = true;
      }
      if (hit && !matched.includes(trigger)) matched.push(trigger);
    }
    let idf = 0;
    for (const tok of promptMatchTokens)
      if (triggerTokenUnion.has(tok)) idf += tokenWeight(tok);

    // TIEBREAK: description overlap (tokens not already credited).
    const descTokens = new Set(matchTokens(type.description));
    let desc = 0;
    for (const tok of promptMatchTokens)
      if (descTokens.has(tok) && !triggerTokenUnion.has(tok)) desc += 0.25;

    // PRECEDENCE: the prompt names this type.
    const namedAs = namedFor(prompt).get(type.id);
    if (namedAs !== undefined && !matched.includes(namedAs))
      matched.unshift(namedAs);

    // PRECEDENCE: the prompt holds one of this type's signals.
    const promptStemmed = promptTokensArr.map(stemPlural);
    const signal = signalTokens
      .get(type.id)
      ?.find(({ tokens }) => matchesContiguously(promptStemmed, tokens));
    let signalled = signal !== undefined;
    if (signal !== undefined && !matched.includes(signal.text))
      matched.push(signal.text);

    // VARIANT KEYWORDS: distinctive ones first, since a hit counts as base
    // evidence for the shared ones.
    const hits: VariantHit[] = [];
    const phrases = variantPhrases.get(type.id) ?? [];
    const credit = (p: (typeof phrases)[number]) => {
      if (!matched.includes(p.text)) {
        matched.push(p.text);
        contig += p.tokens.length;
      }
      if (!hits.some((h) => h.id === p.hit.id)) hits.push(p.hit);
    };
    for (const p of phrases) {
      if (!p.distinctive || !matchesContiguously(promptTokensArr, p.tokens))
        continue;
      credit(p);
      signalled = true;
    }
    const evidenced =
      contig > 0 || idf > 0 || desc > 0 || namedAs !== undefined || signalled;
    if (evidenced)
      for (const p of phrases)
        if (!p.distinctive && matchesContiguously(promptTokensArr, p.tokens))
          credit(p);

    const contigScore =
      contig * CONTIGUITY_DOMINANCE +
      (namedAs !== undefined ? NAMED_TYPE_DOMINANCE : 0) +
      (signalled ? SIGNAL_DOMINANCE : 0);
    const match = contigScore + idf + desc;
    // Popularity prior: a near-tie BREAKER, applied ONLY to types that already
    // have match signal. Its max (the tie-break margin, ≤ 1) is below a single
    // idf token, so it settles candidates that match scores leave near-tied
    // without overriding any real idf/desc/contiguity separation (see above).
    const prior = match > 0 ? priorBonus(type.id) : 0;
    return {
      score: match + prior,
      matched,
      breakdown: { contig: contigScore, idf, desc, prior },
      variants: hits,
    };
  }

  function suggestChartTypes(prompt: string): SuggestionResult {
    const scored: ChartTypeScore[] = [];
    for (const type of REGISTRY) {
      const {
        score,
        matched,
        breakdown,
        variants: hit,
      } = scoreChartType(prompt, type);
      if (score > 0)
        scored.push({ type, score, matched, breakdown, variants: hit });
    }
    scored.sort((a, b) => b.score - a.score);

    const fallback = REGISTRY.filter((c) => c.fallback);
    const topScore = scored[0]?.score ?? 0;
    const secondScore = scored[1]?.score ?? 0;
    // fellBack keys off MATCH strength (prior stripped) — a popularity prior must
    // never make a no-real-match prompt look like a confident suggestion.
    const topMatch = topScore - (scored[0]?.breakdown?.prior ?? 0);
    const fellBack = topMatch < MIN_PRIMARY_SCORE;

    return {
      ranked: scored,
      fallback,
      confidence: confidence(topScore, secondScore),
      fellBack,
    };
  }

  return { scoreChartType, suggestChartTypes };
}

// Default instances bound to the committed TRIGGERS vocabulary + PRIORS +
// SIGNALS + VARIANTS.
const defaultSuggester = createSuggester(TRIGGERS, PRIORS, SIGNALS, VARIANTS);

export function scoreChartType(prompt: string, type: RegistryType): TypeScore {
  return defaultSuggester.scoreChartType(prompt, type);
}

export function suggestChartTypes(prompt: string): SuggestionResult {
  return defaultSuggester.suggestChartTypes(prompt);
}
