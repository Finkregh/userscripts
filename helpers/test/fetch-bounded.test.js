import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Load the helper UMD module in a sandbox. */
function loadHelper() {
  const scriptPath = resolve(__dirname, '..', 'fetch-bounded.user.js');
  const code = readFileSync(scriptPath, 'utf-8');
  const exports = {};
  const module = { exports };
  const sandbox = {
    globalThis: {},
    console,
    module,
    exports,
    define: undefined,
    // Browser globals the helper relies on (absent from the bare VM context).
    TextDecoder,
    TextEncoder,
  };
  vm.runInContext(code, vm.createContext(sandbox), { filename: 'fetch-bounded.user.js' });
  return sandbox.module.exports;
}

const { fetchBounded, DEFAULT_MAX_BYTES } = loadHelper();

function streamResponse(chunks, headers = {}) {
  const encoder = new TextEncoder();
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  if (!headers['content-length']) {
    // No Content-Length: force the streamed path.
  }
  return { response: new Response(stream, { headers }), wasCancelled: () => cancelled };
}

describe('fetchBounded', () => {
  it('exposes the default cap', () => {
    expect(DEFAULT_MAX_BYTES).toBe(1024 * 1024);
  });

  it('returns the decoded text and byte count below the limit', async () => {
    const response = new Response('hello');
    const result = await fetchBounded('https://example.test/x', {
      maxBytes: 1024,
      fetchImpl: vi.fn().mockResolvedValue(response),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.bytes).toBe(5);
      // Body is consumed by the cap check, so the helper must return the text.
      expect(result.text).toBe('hello');
      await expect(result.response.text()).rejects.toThrow();
    }
  });

  it('rejects from Content-Length without reading the body', async () => {
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    const response = {
      ok: true,
      status: 200,
      headers: { get: () => String(5 * 1024 * 1024) },
      body: { cancel: cancelSpy, getReader: () => ({}) },
    };
    const result = await fetchBounded('https://example.test/big', {
      maxBytes: 1024,
      fetchImpl: vi.fn().mockResolvedValue(response),
    });
    expect(result).toMatchObject({ ok: false, reason: 'too-large', limit: 1024 });
    expect(cancelSpy).toHaveBeenCalled();
  });

  it('cancels the stream once the running total crosses the limit', async () => {
    const { response, wasCancelled } = streamResponse(['x'.repeat(4096), 'y'.repeat(4096)]);
    const result = await fetchBounded('https://example.test/stream', {
      maxBytes: 1024,
      fetchImpl: vi.fn().mockResolvedValue(response),
    });
    expect(result).toMatchObject({ ok: false, reason: 'too-large' });
    expect(wasCancelled()).toBe(true);
    // Partial salvage is opt-in: no prefix by default.
    expect(result).not.toHaveProperty('partialText');
  });

  it('returns the decoded prefix of an oversized stream when partial is set', async () => {
    const { response } = streamResponse(['x'.repeat(512), 'y'.repeat(4096)]);
    const result = await fetchBounded('https://example.test/stream', {
      maxBytes: 1024,
      partial: true,
      fetchImpl: vi.fn().mockResolvedValue(response),
    });
    expect(result).toMatchObject({
      ok: false,
      reason: 'too-large',
      limit: 1024,
      partialText: 'x'.repeat(512),
      partialBytes: 512,
    });
  });

  it('reads the body for a prefix even when Content-Length is over the cap', async () => {
    const { response } = streamResponse(['a'.repeat(100), 'b'.repeat(200)], {
      'content-length': '5000000',
    });
    const result = await fetchBounded('https://example.test/big', {
      maxBytes: 150,
      partial: true,
      fetchImpl: vi.fn().mockResolvedValue(response),
    });
    expect(result).toMatchObject({ ok: false, reason: 'too-large', bytes: 300 });
    expect(result.partialText).toBe('a'.repeat(100));
    expect(result.partialBytes).toBe(100);
  });

  it('returns no prefix when the salvaged body is empty', async () => {
    const { response } = streamResponse(['x'.repeat(4096)]);
    const result = await fetchBounded('https://example.test/stream', {
      maxBytes: 1024,
      partial: true,
      fetchImpl: vi.fn().mockResolvedValue(response),
    });
    expect(result).toMatchObject({ ok: false, reason: 'too-large' });
    expect(result).not.toHaveProperty('partialText');
  });

  it('reports HTTP failures without throwing', async () => {
    const response = new Response('nope', { status: 500, statusText: 'Server Error' });
    const result = await fetchBounded('https://example.test/err', {
      fetchImpl: vi.fn().mockResolvedValue(response),
    });
    expect(result).toMatchObject({ ok: false, reason: 'http', status: 500 });
  });

  it('reports network failures without throwing', async () => {
    const result = await fetchBounded('https://example.test/offline', {
      fetchImpl: vi.fn().mockRejectedValue(new Error('offline')),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('network');
      expect(result.error.message).toBe('offline');
    }
  });
});
