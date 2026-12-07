// ==UserScript==
// @name         fetch-bounded
// @namespace    https://github.com/Finkregh/userscripts
// @version      1.1.0
// @description  Fetch a URL and refuse to buffer bodies larger than a byte limit
// @author       Finkregh
// @license      MIT
// @updateURL    https://raw.githubusercontent.com/Finkregh/userscripts/refs/heads/main/helpers/fetch-bounded.user.js
// @downloadURL  https://raw.githubusercontent.com/Finkregh/userscripts/refs/heads/main/helpers/fetch-bounded.user.js
// @grant        none
// ==/UserScript==

/**
 * fetch-bounded — Byte-capped fetch.
 *
 * Prevents a single oversized response from exhausting browser memory:
 * `Content-Length` is honoured before reading, and streamed bodies are
 * cancelled as soon as the running byte count crosses the configured limit.
 *
 * Callers get a typed result instead of an exception for the expected
 * "too large" case, so they can surface a notice and continue.
 *
 * The body is consumed by the cap check, so the success result carries the
 * decoded `text`; `response.text()` must not be called afterwards.
 *
 * Callers that can do something useful with a truncated document (e.g. parsing
 * HTML where the tail is expendable) may pass `partial: true` to also receive
 * the decoded prefix of an oversized body as `partialText`.
 *
 * License: MIT
 */

// UMD wrapper
(function (root, factory) {
  if (typeof define === 'function' && define.amd) {
    define([], factory);
  } else if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.fetchBounded = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_MAX_BYTES = 1024 * 1024;

  /**
   * @typedef {object} FetchBoundedOptions
   * @property {number} [maxBytes=1048576] - Hard cap for the response body
   * @property {RequestCredentials} [credentials='same-origin']
   * @property {function} [fetchImpl] - Custom fetch (defaults to global fetch)
   * @property {AbortSignal} [signal]
   * @property {object} [headers]
   * @property {string} [method]
   * @property {object} [body]
   * @property {boolean} [partial=false] - Return the decoded prefix of an
   *   oversized body as `partialText` instead of discarding it
   */

  /**
   * Fetch a URL with a byte cap.
   *
   * @param {string} url - URL to fetch
   * @param {FetchBoundedOptions} [options] - Fetch options plus `maxBytes`
   * @returns {Promise<
   *   {ok: true, response: Response, bytes: number, text: string} |
   *   {ok: false, reason: 'too-large', bytes: number, limit: number,
   *    partialText?: string, partialBytes?: number} |
   *   {ok: false, reason: 'http', status: number, statusText: string} |
   *   {ok: false, reason: 'network', error: Error}
   * >} Typed outcome, never throws for oversize responses
   */
  async function fetchBounded(url, options) {
    const {
      maxBytes = DEFAULT_MAX_BYTES,
      credentials = 'same-origin',
      fetchImpl,
      signal,
      headers,
      method,
      body,
      partial = false,
    } = options || {};

    const limit = Math.max(1, Math.floor(maxBytes));
    const wantPartial = partial === true;
    const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch : null);

    if (!doFetch) {
      return { ok: false, reason: 'network', error: new Error('fetch is unavailable') };
    }

    let response;
    try {
      response = await doFetch(url, { credentials, signal, headers, method, body });
    } catch (error) {
      return { ok: false, reason: 'network', error: coerceError(error) };
    }

    if (!response || !response.ok) {
      await cancelBody(response);
      return {
        ok: false,
        reason: 'http',
        status: response ? response.status : 0,
        statusText: response ? response.statusText : '',
      };
    }

    // `partial` opts out of the cheap refusal: the body is read anyway so a
    // prefix can be salvaged. Without it the body is never touched.
    const declared = Number(response.headers?.get?.('content-length') ?? NaN);
    if (Number.isFinite(declared) && declared > limit && !wantPartial) {
      await cancelBody(response);
      return { ok: false, reason: 'too-large', bytes: declared, limit };
    }

    const stream = response.body;
    if (stream && typeof stream.getReader === 'function') {
      const read = await readBodyText(stream, limit);
      if (!read.ok) return tooLarge(read.bytes, limit, wantPartial ? read : null);
      return { ok: true, response, bytes: read.bytes, text: read.text };
    }

    // Fallback for fetch polyfills without a readable stream. The body is
    // buffered by the polyfill regardless; we still refuse oversized payloads.
    if (Number.isFinite(declared) && declared > limit && !wantPartial) {
      return { ok: false, reason: 'too-large', bytes: declared, limit };
    }
    const text = await response.text();
    const bytes = new TextEncoder().encode(text).byteLength;
    if (bytes > limit) {
      // The polyfill already buffered everything; hand back a prefix bounded by
      // the limit in characters (never more bytes than the cap for ASCII).
      const prefix = text.slice(0, limit);
      return tooLarge(bytes, limit, wantPartial ? { text: prefix, partialBytes: limit } : null);
    }
    return { ok: true, response, bytes, text };
  }

  /**
   * Build the `too-large` result, attaching the salvaged prefix when the caller
   * asked for it and there is anything to attach.
   */
  function tooLarge(bytes, limit, partialRead) {
    const result = { ok: false, reason: 'too-large', bytes, limit };
    if (partialRead && typeof partialRead.text === 'string' && partialRead.text.length > 0) {
      result.partialText = partialRead.text;
      if (typeof partialRead.partialBytes === 'number') {
        result.partialBytes = partialRead.partialBytes;
      }
    }
    return result;
  }

  /**
   * Read the body up to `limit` and decode it. The body is consumed here, so
   * the success result carries `text`; callers must not call response.text().
   *
   * On overflow the chunk that crosses the limit is dropped (the cap is a hard
   * stop) and the decoded prefix is returned so callers can salvage it.
   */
  async function readBodyText(stream, limit) {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const next = bytes + value.byteLength;
        if (next > limit) {
          await reader.cancel();
          // Flush the decoder so a multi-byte character split at the cap does
          // not leave a dangling sequence; truncated HTML still parses.
          return { ok: false, bytes: next, partialBytes: bytes, text: text + decoder.decode() };
        }
        bytes = next;
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      return { ok: true, bytes, text };
    } finally {
      if (typeof reader.releaseLock === 'function') reader.releaseLock();
    }
  }

  async function cancelBody(response) {
    if (!response || !response.body || typeof response.body.cancel !== 'function') return;
    try {
      await response.body.cancel();
    } catch {
      // Already consumed/closed; the cap still holds.
    }
  }

  function coerceError(error) {
    // Duck-type instead of `instanceof`: userscripts and tests can receive
    // errors from another realm (iframe/VM), where `instanceof Error` is false.
    if (error && typeof error === 'object' && typeof error.message === 'string') return error;
    return new Error(String(error));
  }

  return { fetchBounded, DEFAULT_MAX_BYTES };
});
