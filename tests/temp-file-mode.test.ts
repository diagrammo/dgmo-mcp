// ============================================================
// temp-file-mode.test.ts — the temp files the stdio tools write are owner-only.
//
// render_diagram (format png) and generate_report write the caller's diagram
// into the shared temp directory. Created with no mode, a file is 0666 less the
// umask, so another local user could read it (diagrammo/diagrammo#2794). The
// umask is opened to 000 here so the mode the code asks for is the mode that
// lands: under the usual 022 a missing mode still reads 0644.
// ============================================================

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { statSync, unlinkSync } from 'node:fs';
import { server } from '../src/index.js';

const client = new Client({ name: 'temp-file-mode-test', version: '1.0.0' });
let savedUmask = 0;

beforeAll(async () => {
  savedUmask = process.umask(0);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
});

afterAll(async () => {
  process.umask(savedUmask);
  await client.close();
});

/** Call a tool and return the path its text reports after `marker`. */
async function savedPath(
  name: string,
  args: Record<string, unknown>,
  marker: RegExp
): Promise<string> {
  const res = (await client.callTool({ name, arguments: args })) as {
    content: { type: string; text?: string }[];
    isError?: boolean;
  };
  const text = res.content
    .filter((c) => c.type === 'text')
    .map((c) => c.text ?? '')
    .join('\n');
  expect(res.isError ?? false).toBe(false);
  const m = text.match(marker);
  expect(m, text).not.toBeNull();
  return m![1].trim();
}

/** The permission bits of the file at `path`, then remove it. */
function modeAndRemove(path: string): number {
  try {
    return statSync(path).mode & 0o777;
  } finally {
    unlinkSync(path);
  }
}

const DIAGRAM = 'bar Revenue\n\nNorth 850\nSouth 620';

describe.skipIf(process.platform === 'win32')(
  'temp output files are owner-only (#2794)',
  () => {
    it('render_diagram writes its PNG 0600 under umask 000', async () => {
      const path = await savedPath(
        'render_diagram',
        { dgmo: DIAGRAM, format: 'png' },
        /PNG saved to: (.+)/
      );
      expect(modeAndRemove(path).toString(8)).toBe('600');
    });

    it('generate_report writes its HTML 0600 under umask 000', async () => {
      const path = await savedPath(
        'generate_report',
        {
          title: 'Mode check',
          sections: [{ title: 'One', dgmo: DIAGRAM }],
          open: false,
        },
        /Report saved to: (\S+)/
      );
      expect(modeAndRemove(path).toString(8)).toBe('600');
    });
  }
);
