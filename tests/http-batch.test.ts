// ============================================================
// http-batch.test.ts — one HTTP request carrying a JSON-RPC batch
// (diagrammo/diagrammo#2795).
//
// Two bounds: a batch longer than MAX_BATCH_MESSAGES is refused before any
// call starts, and the calls of a batch whose client hung up are skipped
// rather than rendered. The second is counted at renderPipeline, which is
// wrapped here so the test can see how many renders actually ran.
// ============================================================

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { request as httpRequest, type ClientRequest } from 'node:http';
import type * as RenderHelpers from '../src/render-helpers.js';

const renders = vi.hoisted(() => ({
  count: 0,
  onRender: undefined as undefined | (() => void),
}));

vi.mock('../src/render-helpers.js', async (importOriginal) => {
  const real = await importOriginal<typeof RenderHelpers>();
  return {
    ...real,
    renderPipeline: (...args: Parameters<typeof real.renderPipeline>) => {
      renders.count += 1;
      renders.onRender?.();
      return real.renderPipeline(...args);
    },
  };
});

import { createServer } from '../src/index.js';
import {
  startHttpServer,
  MAX_BATCH_MESSAGES,
  type HttpServerHandle,
} from '../src/http-transport.js';
import { parseRuntimeConfig } from '../src/runtime-config.js';

function renderCall(id: number) {
  return {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: {
      name: 'render_diagram',
      arguments: { dgmo: `bar Revenue ${id}\n\nNorth 850\nSouth 620` },
    },
  };
}

function listCall(id: number) {
  return { jsonrpc: '2.0', id, method: 'tools/list' };
}

/** Resolves once `renders.count` has not moved for `quietMs`. */
async function settled(quietMs = 400, maxMs = 15000): Promise<void> {
  const start = Date.now();
  let last = renders.count;
  let since = Date.now();
  while (Date.now() - start < maxMs) {
    await new Promise((r) => setTimeout(r, 50));
    if (renders.count !== last) {
      last = renders.count;
      since = Date.now();
    } else if (Date.now() - since >= quietMs) {
      return;
    }
  }
}

describe('a JSON-RPC batch over HTTP (#2795)', () => {
  let handle: HttpServerHandle;
  let path: string;

  beforeAll(async () => {
    const config = parseRuntimeConfig(['--http', '--port', '0'], {});
    handle = await startHttpServer({ ...config, port: 0 }, () =>
      createServer('http')
    );
    path = config.path;
  });

  afterAll(async () => {
    await handle?.close();
  });

  function post(
    payload: unknown,
    onRequest?: (req: ClientRequest) => void
  ): Promise<{ status: number; body: string }> {
    const body = JSON.stringify(payload);
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: handle.port,
          path,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'content-length': Buffer.byteLength(body),
          },
        },
        (res) => {
          let text = '';
          res.setEncoding('utf-8');
          res.on('data', (chunk: string) => (text += chunk));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, body: text })
          );
        }
      );
      req.on('error', reject);
      onRequest?.(req);
      req.end(body);
    });
  }

  it('answers a batch of MAX_BATCH_MESSAGES calls', async () => {
    const batch = Array.from({ length: MAX_BATCH_MESSAGES }, (_, i) =>
      listCall(i + 1)
    );
    const { status, body } = await post(batch);
    expect(status).toBe(200);
    expect(JSON.parse(body)).toHaveLength(MAX_BATCH_MESSAGES);
  });

  it('refuses a longer batch before any call in it runs', async () => {
    const before = renders.count;
    const batch = Array.from({ length: MAX_BATCH_MESSAGES + 1 }, (_, i) =>
      renderCall(i + 1)
    );
    const { status, body } = await post(batch);
    expect(status).toBe(400);
    const refusal = JSON.parse(body) as { error: { message: string } };
    expect(refusal.error.message).toContain(
      `at most ${MAX_BATCH_MESSAGES} messages`
    );
    expect(renders.count).toBe(before);
  });

  it('skips the calls of a batch whose client hung up', async () => {
    let req: ClientRequest | undefined;
    const before = renders.count;
    // Hang up as the first render starts; the rest of the batch is queued.
    renders.onRender = () => {
      renders.onRender = undefined;
      req?.destroy();
    };
    const batch = Array.from({ length: MAX_BATCH_MESSAGES }, (_, i) =>
      renderCall(i + 1)
    );
    await post(batch, (r) => (req = r)).catch(() => undefined);
    await settled();
    renders.onRender = undefined;
    const ran = renders.count - before;
    // The render that saw the hang-up finishes; at most one more starts
    // before the closed socket is read. Without the skip all eight ran.
    expect(ran).toBeGreaterThanOrEqual(1);
    expect(ran).toBeLessThanOrEqual(2);
  });

  it('still serves the next request in full', async () => {
    const before = renders.count;
    const { status, body } = await post([renderCall(1), renderCall(2)]);
    expect(status).toBe(200);
    const results = JSON.parse(body) as { result: { isError?: boolean } }[];
    expect(results).toHaveLength(2);
    for (const r of results) expect(r.result.isError ?? false).toBe(false);
    expect(renders.count - before).toBe(2);
  });
});
