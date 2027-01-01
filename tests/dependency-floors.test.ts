import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The `.mcpb` bundle installs FROZEN from pnpm-lock.yaml (scripts/bundle.sh), so
 * a flawed version resolved there is a flawed version shipped
 * (diagrammo/diagrammo#3130). Each row is the first fixed version of a production
 * dependency that had a known flaw; raise a row when a newer advisory lands.
 */
const FLOORS: Record<string, string> = {
  '@hono/node-server': '2.1.3',
  'body-parser': '2.4.0',
  'cross-spawn': '7.1.1',
  'fast-uri': '3.1.9',
  hono: '4.13.16',
  'ip-address': '10.7.4',
  'proxy-addr': '2.0.8',
  qs: '6.16.1',
  'source-map-js': '1.2.2',
  undici: '7.30.1',
};

/**
 * Dev-only dependencies are not in the `.mcpb`, but Dependabot alerts on them all
 * the same, because it reads the whole lockfile. The fix is an override in
 * pnpm-workspace.yaml, and this check keeps the version pinned once the override
 * is there. node-forge comes in under @anthropic-ai/mcpb, the .mcpb packer
 * (diagrammo/diagrammo#3586).
 */
const DEV_FLOORS: Record<string, string> = {
  'node-forge': '1.5.0',
};

/**
 * A dev-only floor that holds one major line only, for a package the lockfile
 * resolves on several lines where the advisory covers one. minimatch 11.x comes in
 * under eslint and typescript-eslint; GHSA-p9q2-3w37-w9wr covers >=11.0.0 <11.0.25
 * (diagrammo/diagrammo#3640). Its 3.x and 7.x copies are outside that range.
 */
const DEV_LINE_FLOORS: Record<string, string> = {
  minimatch: '11.0.25',
};

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p: string) => readFileSync(resolve(root, p), 'utf8');

// The `packages:` block alone: `overrides:` holds selectors, not versions.
const packages = read('pnpm-lock.yaml')
  .split(/^packages:\s*$/m)[1]
  .split(/^snapshots:\s*$/m)[0];

function resolved(name: string): string[] {
  const escaped = name.replace(/[/\\.]/g, '\\$&');
  return [
    ...packages.matchAll(new RegExp(`^  '?${escaped}@(\\d[^:'(]*)`, 'gm')),
  ].map((m) => m[1]);
}

function atLeast(version: string, floor: string): boolean {
  const a = version.split('.').map(Number);
  const b = floor.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

describe('production dependency floors', () => {
  it.each(Object.entries(FLOORS))('%s resolves at %s or newer', (name, min) => {
    const versions = resolved(name);
    expect(versions, `${name} in pnpm-lock.yaml`).not.toEqual([]);
    expect(versions.filter((v) => !atLeast(v, min))).toEqual([]);
  });

  it.each(Object.entries(DEV_FLOORS))(
    'dev-only %s resolves at %s or newer',
    (name, min) => {
      const versions = resolved(name);
      expect(versions, `${name} in pnpm-lock.yaml`).not.toEqual([]);
      expect(versions.filter((v) => !atLeast(v, min))).toEqual([]);
    }
  );

  it.each(Object.entries(DEV_LINE_FLOORS))(
    'dev-only %s resolves at %s or newer on that major line',
    (name, min) => {
      const major = min.split('.')[0];
      const versions = resolved(name).filter((v) => v.split('.')[0] === major);
      expect(versions, `${name}@${major}.x in pnpm-lock.yaml`).not.toEqual([]);
      expect(versions.filter((v) => !atLeast(v, min))).toEqual([]);
    }
  );

  it('declares zod at 4.6.6 or newer, which npm installs resolve from', () => {
    const pkg = JSON.parse(read('package.json')) as {
      dependencies: Record<string, string>;
    };
    const range = pkg.dependencies['zod'];
    expect(range).toMatch(/^\^4\./);
    expect(atLeast(range.slice(1), '4.6.6')).toBe(true);
  });
});
