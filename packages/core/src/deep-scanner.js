// packages/core/src/deep-scanner.js
// Bounded, loop-safe streaming Range prober for identifying 3D models without extensions.

import { getFormatByMime } from './formats.js';
import {
  getHeader,
  normalizeHeaders,
  parseContentDispositionFilename,
  parseContentLength,
  parseContentRangeTotal,
  parseContentType
} from './headers.js';
import { createDetectedModelRecord } from './inspector.js';
import { sniffModelFormat } from './magic.js';
import { extractExtensionFromFilename, isInspectableUrl } from './metadata.js';

const DEFAULT_PROBE_BYTES = 2048;
const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_MAX_QUEUE_SIZE = 64;
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_NEGATIVE_CACHE_MAX = 500;
const DEFAULT_NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * Reads at most `maxBytes` from a Fetch Response without downloading the full body.
 * Immediately cancels the stream and aborts the underlying request once enough bytes arrive,
 * preventing OOM/bandwidth blowup when servers ignore HTTP Range requests.
 */
async function readBoundedBytes(response, maxBytes, controller) {
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const buffer = new Uint8Array(maxBytes);
    let offset = 0;

    try {
      while (offset < maxBytes) {
        const { done, value } = await reader.read();
        if (done || !value) break;

        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        const remaining = maxBytes - offset;
        const copyLen = Math.min(chunk.length, remaining);
        buffer.set(chunk.subarray(0, copyLen), offset);
        offset += copyLen;
      }
    } catch (err) {
      // If we already collected bytes before cancellation/abort, return what we have
      if (offset === 0) throw err;
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancel failures on already-closed streams
      }
      if (controller && !controller.signal.aborted) {
        try {
          controller.abort();
        } catch {
          // Ignore abort errors
        }
      }
    }

    return buffer.subarray(0, offset);
  }

  // Fallback for environments/mocks without ReadableStream body
  const arrayBuffer = await response.arrayBuffer();
  const full = new Uint8Array(arrayBuffer);
  return full.length > maxBytes ? full.subarray(0, maxBytes) : full;
}

export class DeepScanner {
  constructor(options = {}) {
    this._fetchFn = options.fetchFn || ((...args) => globalThis.fetch(...args));
    this._probeBytes = options.probeBytes ?? DEFAULT_PROBE_BYTES;
    this._maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
    this._maxQueueSize = options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
    this._timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this._negativeCacheMax = options.negativeCacheMaxSize ?? DEFAULT_NEGATIVE_CACHE_MAX;
    this._negativeCacheTtlMs = options.negativeCacheTtlMs ?? DEFAULT_NEGATIVE_CACHE_TTL_MS;
    this._credentials = options.credentials ?? 'include';
    this._now = options.now || (() => Date.now());
    this._onError = options.onError || null;

    // Active probe URLs (ref-counted) prevent self-interception infinite loops
    this._activeProbeCounts = new Map();
    // In-flight deduplication map: url -> Promise<DetectedModel | null>
    this._inFlight = new Map();
    // Negative LRU cache: url -> expiresAtMs
    this._negativeCache = new Map();
    // Concurrency queue
    this._runningCount = 0;
    this._queue = [];
  }

  /**
   * Returns true while this scanner has an active outbound fetch for `url`.
   * Network listeners MUST check this to avoid re-triggering deep scans on their own probes.
   */
  isActiveProbe(url) {
    return (this._activeProbeCounts.get(url) || 0) > 0;
  }

  isNegativelyCached(url) {
    const expiresAt = this._negativeCache.get(url);
    if (expiresAt === undefined) return false;
    if (this._now() >= expiresAt) {
      this._negativeCache.delete(url);
      return false;
    }
    return true;
  }

  clearNegativeCache() {
    this._negativeCache.clear();
  }

  getStats() {
    return {
      running: this._runningCount,
      queued: this._queue.length,
      inFlight: this._inFlight.size,
      negativeCacheSize: this._negativeCache.size
    };
  }

  _rememberNegative(url) {
    if (this._negativeCacheMax <= 0) return;
    if (this._negativeCache.has(url)) {
      this._negativeCache.delete(url);
    }
    this._negativeCache.set(url, this._now() + this._negativeCacheTtlMs);
    while (this._negativeCache.size > this._negativeCacheMax) {
      const oldestKey = this._negativeCache.keys().next().value;
      this._negativeCache.delete(oldestKey);
    }
  }

  _markProbeStart(url) {
    this._activeProbeCounts.set(url, (this._activeProbeCounts.get(url) || 0) + 1);
  }

  _markProbeEnd(url) {
    const next = (this._activeProbeCounts.get(url) || 1) - 1;
    if (next <= 0) {
      this._activeProbeCounts.delete(url);
    } else {
      this._activeProbeCounts.set(url, next);
    }
  }

  /**
   * Probes a candidate URL by fetching at most `probeBytes` via HTTP Range
   * and running `sniffModelFormat`. Deduplicates concurrent scans, limits
   * concurrency, caches negative results, and guards against self-interception.
   */
  scan(candidate) {
    if (!candidate || !isInspectableUrl(candidate.url)) {
      return Promise.resolve(null);
    }

    const { url } = candidate;

    if (this.isNegativelyCached(url)) {
      return Promise.resolve(null);
    }

    const existing = this._inFlight.get(url);
    if (existing) {
      return existing;
    }

    if (this._runningCount >= this._maxConcurrent && this._queue.length >= this._maxQueueSize) {
      return Promise.resolve(null);
    }

    const promise = new Promise((resolve) => {
      const task = async () => {
        this._runningCount++;
        try {
          const result = await this._executeProbe(candidate);
          resolve(result);
        } catch (err) {
          if (this._onError) this._onError(err, candidate);
          resolve(null);
        } finally {
          this._runningCount--;
          this._inFlight.delete(url);
          this._drainQueue();
        }
      };

      if (this._runningCount < this._maxConcurrent) {
        task();
      } else {
        this._queue.push(task);
      }
    });

    this._inFlight.set(url, promise);
    return promise;
  }

  _drainQueue() {
    while (this._runningCount < this._maxConcurrent && this._queue.length > 0) {
      const nextTask = this._queue.shift();
      nextTask();
    }
  }

  async _executeProbe(candidate) {
    const { url } = candidate;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timedOut = false;
    const timer =
      controller && this._timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              controller.abort();
            } catch {
              // Ignore abort errors
            }
          }, this._timeoutMs)
        : null;

    this._markProbeStart(url);
    try {
      const response = await this._fetchFn(url, {
        method: 'GET',
        headers: { Range: `bytes=0-${this._probeBytes - 1}` },
        credentials: this._credentials,
        signal: controller ? controller.signal : undefined
      });

      if (!response || (!response.ok && response.status !== 206)) {
        this._rememberNegative(url);
        return null;
      }

      const headers = normalizeHeaders(response.headers);
      const { mime } = parseContentType(getHeader(headers, 'content-type') || candidate.contentType || '');
      const cdFilename =
        parseContentDispositionFilename(getHeader(headers, 'content-disposition')) ||
        candidate.contentDispositionFilename ||
        null;

      // Resolve full entity size accurately even on 206 Partial Content
      const rangeTotal = parseContentRangeTotal(getHeader(headers, 'content-range'));
      const fullHeaderLen = response.status === 200 ? parseContentLength(headers, { preferContentRange: false }) : null;
      const totalSize = rangeTotal ?? fullHeaderLen ?? candidate.sizeBytes ?? null;

      // Fast-path: probe response headers directly identify a 3D MIME or Content-Disposition filename
      const mimeFormat = getFormatByMime(mime);
      if (mimeFormat) {
        if (controller && !controller.signal.aborted) {
          try {
            controller.abort();
          } catch {
            // Ignore
          }
        }
        return createDetectedModelRecord({
          url,
          type: mimeFormat.ext,
          initiator: candidate.initiator,
          sizeBytes: totalSize,
          tabId: candidate.tabId,
          frameId: candidate.frameId,
          timestamp: candidate.timestamp,
          contentDispositionFilename: cdFilename,
          detectionSource: 'magic-bytes'
        });
      }

      if (cdFilename) {
        const cdExt = extractExtensionFromFilename(cdFilename);
        if (cdExt) {
          if (controller && !controller.signal.aborted) {
            try {
              controller.abort();
            } catch {
              // Ignore
            }
          }
          return createDetectedModelRecord({
            url,
            type: cdExt,
            initiator: candidate.initiator,
            sizeBytes: totalSize,
            tabId: candidate.tabId,
            frameId: candidate.frameId,
            timestamp: candidate.timestamp,
            contentDispositionFilename: cdFilename,
            detectionSource: 'content-disposition'
          });
        }
      }

      const bytes = await readBoundedBytes(response, this._probeBytes, controller);
      const sniffed = sniffModelFormat(bytes, {
        totalSize,
        contentType: mime
      });

      if (!sniffed) {
        this._rememberNegative(url);
        return null;
      }

      return createDetectedModelRecord({
        url,
        type: sniffed.format,
        initiator: candidate.initiator,
        sizeBytes: totalSize,
        tabId: candidate.tabId,
        frameId: candidate.frameId,
        timestamp: candidate.timestamp,
        contentDispositionFilename: cdFilename,
        detectionSource: 'magic-bytes'
      });
    } catch (err) {
      if (!timedOut) {
        this._rememberNegative(url);
      }
      if (this._onError) this._onError(err, candidate);
      return null;
    } finally {
      if (timer !== null) clearTimeout(timer);
      this._markProbeEnd(url);
    }
  }
}
