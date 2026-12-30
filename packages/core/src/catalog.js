// packages/core/src/catalog.js
// Deduplicated, bounded 3D model catalog with migration, search, filtering, sorting, and origin grouping.

import { normalizeExtension } from './formats.js';
import {
  deriveFilename,
  extractOriginHostname,
  formatBytes,
  isInspectableUrl
} from './metadata.js';

export const DEFAULT_MAX_CATALOG_ENTRIES = 500;

/**
 * Normalizes a current or legacy v1.0 stored model record into the canonical shape.
 * Returns `null` for corrupted or non-inspectable entries.
 */
export function normalizeCatalogRecord(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.url !== 'string') {
    return null;
  }
  if (!isInspectableUrl(raw.url)) {
    return null;
  }

  const normalizedType = normalizeExtension(raw.type) || String(raw.type || '').toLowerCase();
  if (!normalizedType) return null;

  const sizeBytes =
    typeof raw.sizeBytes === 'number' && Number.isFinite(raw.sizeBytes) && raw.sizeBytes >= 0
      ? raw.sizeBytes
      : null;

  const size =
    sizeBytes !== null
      ? formatBytes(sizeBytes)
      : typeof raw.size === 'string' && raw.size.trim()
        ? raw.size.trim()
        : 'Unknown';

  const origin = typeof raw.origin === 'string' ? raw.origin : '';
  const hostname =
    typeof raw.hostname === 'string' && raw.hostname.trim() && raw.hostname !== 'Unknown Origin'
      ? raw.hostname.trim()
      : extractOriginHostname(origin, raw.url);

  const filename =
    typeof raw.filename === 'string' && raw.filename.trim()
      ? raw.filename.trim()
      : deriveFilename({ url: raw.url, type: normalizedType });

  const timestamp =
    typeof raw.timestamp === 'number' && Number.isFinite(raw.timestamp)
      ? raw.timestamp
      : Date.now();

  const tabId = typeof raw.tabId === 'number' && raw.tabId >= 0 ? raw.tabId : null;
  const frameId = typeof raw.frameId === 'number' && raw.frameId >= 0 ? raw.frameId : null;
  const detectionSource =
    typeof raw.detectionSource === 'string' && raw.detectionSource.trim()
      ? raw.detectionSource.trim()
      : 'url';

  return {
    id: raw.url,
    url: raw.url,
    filename,
    type: normalizedType,
    origin,
    hostname,
    sizeBytes,
    size,
    detectionSource,
    tabId,
    frameId,
    timestamp
  };
}

export class ModelCatalog {
  constructor(options = {}) {
    this._maxEntries = options.maxEntries ?? DEFAULT_MAX_CATALOG_ENTRIES;
    this._items = new Map();
  }

  get size() {
    return this._items.size;
  }

  has(url) {
    return this._items.has(url);
  }

  get(url) {
    return this._items.get(url) || null;
  }

  /**
   * Adds a new model or enriches an existing entry's metadata (e.g. resolving
   * previously unknown byte size or associating the latest tab/frame). Enforces
   * `maxEntries` by evicting the oldest items.
   */
  add(rawRecord) {
    const record = normalizeCatalogRecord(rawRecord);
    if (!record) {
      return { added: false, updated: false, model: null };
    }

    const existing = this._items.get(record.url);
    if (existing) {
      let updated = false;
      const merged = { ...existing };

      if (merged.sizeBytes === null && record.sizeBytes !== null) {
        merged.sizeBytes = record.sizeBytes;
        merged.size = record.size;
        updated = true;
      }
      if (merged.hostname === 'Unknown' && record.hostname !== 'Unknown') {
        merged.hostname = record.hostname;
        merged.origin = record.origin;
        updated = true;
      }
      if (record.tabId !== null && merged.tabId !== record.tabId) {
        merged.tabId = record.tabId;
        merged.frameId = record.frameId;
        updated = true;
      } else if (merged.frameId === null && record.frameId !== null) {
        merged.frameId = record.frameId;
        updated = true;
      }
      if (
        merged.filename.startsWith('model.') &&
        !record.filename.startsWith('model.')
      ) {
        merged.filename = record.filename;
        updated = true;
      }

      if (updated) {
        this._items.set(record.url, merged);
      }
      return { added: false, updated, model: merged };
    }

    this._items.set(record.url, record);
    this._enforceLimit();
    return { added: true, updated: false, model: record };
  }

  remove(url) {
    return this._items.delete(url);
  }

  clear() {
    if (this._items.size === 0) return false;
    this._items.clear();
    return true;
  }

  hydrate(rawItems) {
    if (!Array.isArray(rawItems)) return 0;
    let count = 0;
    for (const raw of rawItems) {
      const result = this.add(raw);
      if (result.added) count++;
    }
    return count;
  }

  toJSON() {
    return this.getAll();
  }

  getAll() {
    return Array.from(this._items.values()).sort((a, b) => b.timestamp - a.timestamp);
  }

  _enforceLimit() {
    if (this._items.size <= this._maxEntries) return;
    const sortedOldestFirst = Array.from(this._items.values()).sort(
      (a, b) => a.timestamp - b.timestamp
    );
    const excess = this._items.size - this._maxEntries;
    for (let i = 0; i < excess; i++) {
      this._items.delete(sortedOldestFirst[i].url);
    }
  }
}

/**
 * Pure filtering and sorting query helper usable by both background and UI layers.
 */
export function queryModels(models, options = {}) {
  if (!Array.isArray(models)) return [];

  const {
    search = '',
    types = null,
    hostname = null,
    tabId = null,
    frameId = null,
    sortBy = 'timestamp',
    sortDir = 'desc'
  } = options;

  const trimmedQuery = typeof search === 'string' ? search.trim().toLowerCase() : '';
  const typeSet =
    types && (types instanceof Set ? types : Array.isArray(types) ? new Set(types) : null);

  const filtered = models.filter((model) => {
    if (!model) return false;

    if (typeSet && typeSet.size > 0 && !typeSet.has(model.type)) {
      return false;
    }

    if (hostname && model.hostname !== hostname) {
      return false;
    }

    if (typeof tabId === 'number' && model.tabId !== tabId) {
      return false;
    }

    if (typeof frameId === 'number' && model.frameId !== frameId) {
      return false;
    }

    if (trimmedQuery) {
      const haystack = `${model.filename} ${model.hostname} ${model.type} ${model.url}`.toLowerCase();
      if (!haystack.includes(trimmedQuery)) {
        return false;
      }
    }

    return true;
  });

  const dir = sortDir === 'asc' ? 1 : -1;

  return filtered.slice().sort((a, b) => {
    let cmp = 0;
    if (sortBy === 'name') {
      cmp = a.filename.localeCompare(b.filename);
    } else if (sortBy === 'size') {
      const sa = a.sizeBytes ?? -1;
      const sb = b.sizeBytes ?? -1;
      cmp = sa - sb;
    } else if (sortBy === 'type') {
      cmp = a.type.localeCompare(b.type);
    } else {
      cmp = a.timestamp - b.timestamp;
    }
    if (cmp !== 0) return cmp * dir;
    return b.timestamp - a.timestamp;
  });
}

/**
 * Groups models by origin hostname, ordered by the most recent capture in each group.
 */
export function groupModelsByOrigin(models) {
  if (!Array.isArray(models) || models.length === 0) return [];

  const groups = new Map();
  for (const model of models) {
    const host = model.hostname || 'Unknown';
    let group = groups.get(host);
    if (!group) {
      group = {
        hostname: host,
        files: [],
        latestTimestamp: 0,
        totalBytes: 0,
        hasUnknownSize: false
      };
      groups.set(host, group);
    }
    group.files.push(model);
    if (model.timestamp > group.latestTimestamp) {
      group.latestTimestamp = model.timestamp;
    }
    if (typeof model.sizeBytes === 'number') {
      group.totalBytes += model.sizeBytes;
    } else {
      group.hasUnknownSize = true;
    }
  }

  return Array.from(groups.values()).sort((a, b) => b.latestTimestamp - a.latestTimestamp);
}

/**
 * Computes per-format counts for filter chips/badges.
 */
export function getFormatCounts(models) {
  const counts = {};
  if (!Array.isArray(models)) return counts;
  for (const model of models) {
    if (!model || !model.type) continue;
    counts[model.type] = (counts[model.type] || 0) + 1;
  }
  return counts;
}
