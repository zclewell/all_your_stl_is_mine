// packages/extension-ui/popup/popup.js
// Browser-agnostic popup and full-page inspector UI controller.

import {
  MESSAGE_TYPES,
  formatBytes,
  getFormatCounts,
  groupModelsByOrigin,
  isPreviewableFormat,
  normalizeCatalogRecord,
  queryModels
} from './core/index.js';
import { createWebExtensionUIAdapter } from './adapter/ui-adapter.js';

const ui = createWebExtensionUIAdapter();

const params = new URLSearchParams(window.location.search);
const isFullPage = params.get('mode') === 'full';
if (isFullPage) {
  document.body.classList.add('full-page');
}

const fileListContainer = document.getElementById('fileListContainer');
const searchInput = document.getElementById('searchInput');
const clearSearchBtn = document.getElementById('clearSearchBtn');
const openTabBtn = document.getElementById('openTabBtn');
const formatFilters = document.getElementById('formatFilters');
const groupToggleBtn = document.getElementById('groupToggleBtn');
const sortSelect = document.getElementById('sortSelect');
const totalCountEl = document.getElementById('totalCount');
const clearBtn = document.getElementById('clearBtn');
const viewportOverlayToggle = document.getElementById('viewportOverlayToggle');
const notifyToggle = document.getElementById('notifyToggle');
const deepScanToggle = document.getElementById('deepScanToggle');
const toastEl = document.getElementById('toast');

if (isFullPage && openTabBtn) {
  openTabBtn.classList.add('hidden');
}

const state = {
  filesByUrl: new Map(),
  search: '',
  activeFormat: null,
  groupByOrigin: isFullPage,
  sortBy: 'timestamp'
};

let renderScheduled = false;
let toastTimer = null;

function showToast(message, isError = false) {
  if (!toastEl) return;
  toastEl.textContent = message;
  toastEl.classList.remove('hidden', 'toast-error');
  if (isError) {
    toastEl.classList.add('toast-error');
    toastEl.setAttribute('role', 'alert');
  } else {
    toastEl.setAttribute('role', 'status');
  }

  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.add('hidden');
    toastTimer = null;
  }, 2600);
}

function scheduleRender() {
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderScheduled = false;
    render();
  });
}

function createSvgIcon(pathsMarkup, size = 18) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = pathsMarkup;
  return svg;
}

const ICONS = Object.freeze({
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline>',
  view: '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>',
  remove: '<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>'
});

function syncGroupButton() {
  if (!groupToggleBtn) return;
  groupToggleBtn.classList.toggle('active', state.groupByOrigin);
  groupToggleBtn.setAttribute('aria-pressed', String(state.groupByOrigin));
}

function renderFormatFilters(allFiles) {
  if (!formatFilters) return;
  const counts = getFormatCounts(allFiles);
  const formats = Object.keys(counts).sort();

  // Reset active format if no items of that format remain
  if (state.activeFormat && !counts[state.activeFormat]) {
    state.activeFormat = null;
  }

  formatFilters.textContent = '';

  const allBtn = document.createElement('button');
  allBtn.type = 'button';
  allBtn.className = `filter-chip${state.activeFormat === null ? ' active' : ''}`;
  allBtn.textContent = `All (${allFiles.length})`;
  allBtn.addEventListener('click', () => {
    state.activeFormat = null;
    scheduleRender();
  });
  formatFilters.appendChild(allBtn);

  for (const ext of formats) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `filter-chip${state.activeFormat === ext ? ' active' : ''}`;
    btn.textContent = `${ext.replace('.', '').toUpperCase()} (${counts[ext]})`;
    btn.addEventListener('click', () => {
      state.activeFormat = state.activeFormat === ext ? null : ext;
      scheduleRender();
    });
    formatFilters.appendChild(btn);
  }
}

function buildFileRow(file) {
  const li = document.createElement('li');
  li.className = 'file-item';

  const iconDiv = document.createElement('div');
  iconDiv.className = 'file-icon';
  iconDiv.appendChild(createSvgIcon(ICONS.file, 18));

  const detailsDiv = document.createElement('div');
  detailsDiv.className = 'file-details';

  const nameSpan = document.createElement('div');
  nameSpan.className = 'file-name';
  nameSpan.textContent = file.filename;
  nameSpan.title = file.url;

  const metaDiv = document.createElement('div');
  metaDiv.className = 'file-meta';

  const hostSpan = document.createElement('span');
  hostSpan.className = 'file-host';
  hostSpan.textContent = file.hostname;
  metaDiv.appendChild(hostSpan);

  if (file.detectionSource === 'magic-bytes' || file.detectionSource === 'stream-tap') {
    const badge = document.createElement('span');
    badge.className = 'source-badge';
    badge.textContent = file.detectionSource === 'stream-tap' ? 'stream' : 'sniffed';
    badge.title = 'Detected via binary/header stream inspection';
    metaDiv.appendChild(badge);
  }

  detailsDiv.appendChild(nameSpan);
  detailsDiv.appendChild(metaDiv);

  const sizeSpan = document.createElement('div');
  sizeSpan.className = 'file-size';
  sizeSpan.textContent = file.size || 'Unknown';

  const typeBadge = document.createElement('div');
  typeBadge.className = 'file-type-badge';
  typeBadge.textContent = file.type.replace('.', '').toUpperCase();

  const actionsDiv = document.createElement('div');
  actionsDiv.className = 'file-actions';

  const canPreview = isPreviewableFormat(file.type);
  const previewBtn = document.createElement('button');
  previewBtn.type = 'button';
  previewBtn.className = `action-btn${canPreview ? '' : ' action-btn-muted'}`;
  previewBtn.title = canPreview
    ? 'Inspect 3D Model'
    : `Open details (3D preview unavailable for ${file.type.toUpperCase()})`;
  previewBtn.setAttribute('aria-label', `Inspect ${file.filename}`);
  previewBtn.appendChild(createSvgIcon(ICONS.view, 17));
  const viewLabel = document.createElement('span');
  viewLabel.className = 'action-label';
  viewLabel.textContent = 'View';
  previewBtn.appendChild(viewLabel);
  previewBtn.addEventListener('click', () => openPreview(file));

  const downloadBtn = document.createElement('button');
  downloadBtn.type = 'button';
  downloadBtn.className = 'action-btn';
  downloadBtn.title = `Save ${file.filename}`;
  downloadBtn.setAttribute('aria-label', `Save ${file.filename}`);
  downloadBtn.appendChild(createSvgIcon(ICONS.download, 17));
  const saveLabel = document.createElement('span');
  saveLabel.className = 'action-label';
  saveLabel.textContent = 'Save';
  downloadBtn.appendChild(saveLabel);
  downloadBtn.addEventListener('click', () => handleDownload(file));

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'icon-only-btn';
  copyBtn.title = 'Copy model URL';
  copyBtn.setAttribute('aria-label', `Copy URL for ${file.filename}`);
  copyBtn.appendChild(createSvgIcon(ICONS.copy, 14));
  copyBtn.addEventListener('click', () => handleCopyUrl(file.url));

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'icon-only-btn danger-btn';
  removeBtn.title = 'Remove from list';
  removeBtn.setAttribute('aria-label', `Remove ${file.filename}`);
  removeBtn.appendChild(createSvgIcon(ICONS.remove, 14));
  removeBtn.addEventListener('click', () => handleRemove(file.url));

  actionsDiv.appendChild(previewBtn);
  actionsDiv.appendChild(downloadBtn);
  actionsDiv.appendChild(copyBtn);
  actionsDiv.appendChild(removeBtn);

  li.appendChild(iconDiv);
  li.appendChild(detailsDiv);
  li.appendChild(sizeSpan);
  li.appendChild(typeBadge);
  li.appendChild(actionsDiv);

  return li;
}

function updateFooter(shownCount, totalCount) {
  if (!totalCountEl) return;
  const isFiltered = Boolean(state.search.trim() || state.activeFormat);
  const noun = totalCount === 1 ? 'file' : 'files';
  if (isFiltered) {
    totalCountEl.textContent = `Showing ${shownCount} of ${totalCount} ${noun}`;
  } else {
    totalCountEl.textContent = `Total intercepted: ${totalCount} ${noun}`;
  }

  if (clearBtn) {
    clearBtn.disabled = totalCount === 0;
  }
}

function render() {
  const allFiles = Array.from(state.filesByUrl.values());
  syncGroupButton();
  renderFormatFilters(allFiles);

  const filtered = queryModels(allFiles, {
    search: state.search,
    types: state.activeFormat ? [state.activeFormat] : null,
    sortBy: state.sortBy,
    sortDir: state.sortBy === 'name' || state.sortBy === 'type' ? 'asc' : 'desc'
  });

  updateFooter(filtered.length, allFiles.length);

  fileListContainer.textContent = '';

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent =
      allFiles.length === 0
        ? 'No 3D files detected yet. Browse a page with 3D models to capture them.'
        : 'No models match your current filter.';
    fileListContainer.appendChild(empty);
    return;
  }

  const fragment = document.createDocumentFragment();

  if (state.groupByOrigin) {
    const groups = groupModelsByOrigin(filtered);
    for (const group of groups) {
      const section = document.createElement('section');
      section.className = 'origin-group';

      const header = document.createElement('div');
      header.className = 'origin-group-header';

      const title = document.createElement('span');
      title.className = 'origin-group-host';
      title.textContent = group.hostname;

      const meta = document.createElement('span');
      meta.className = 'origin-group-meta';
      const countText = `${group.files.length} ${group.files.length === 1 ? 'model' : 'models'}`;
      const sizeText =
        group.totalBytes > 0
          ? ` · ${formatBytes(group.totalBytes)}${group.hasUnknownSize ? '+' : ''}`
          : '';
      meta.textContent = `${countText}${sizeText}`;

      header.appendChild(title);
      header.appendChild(meta);

      const ul = document.createElement('ul');
      for (const file of group.files) {
        ul.appendChild(buildFileRow(file));
      }

      section.appendChild(header);
      section.appendChild(ul);
      fragment.appendChild(section);
    }
  } else {
    const ul = document.createElement('ul');
    for (const file of filtered) {
      ul.appendChild(buildFileRow(file));
    }
    fragment.appendChild(ul);
  }

  fileListContainer.appendChild(fragment);
}

function openPreview(file) {
  const qs = new URLSearchParams({
    url: file.url,
    type: file.type,
    filename: file.filename
  });
  ui.openPage(`preview.html?${qs.toString()}`).catch((err) => {
    showToast(err?.message || 'Failed to open preview tab.', true);
  });
}

async function handleDownload(file) {
  try {
    await ui.downloadFile({
      url: file.url,
      filename: file.filename,
      fileType: file.type
    });
    showToast(`Downloading ${file.filename}`);
  } catch (err) {
    showToast(err?.message || 'Download failed.', true);
  }
}

async function handleCopyUrl(url) {
  try {
    await navigator.clipboard.writeText(url);
    showToast('Copied model URL to clipboard');
  } catch {
    showToast('Could not copy URL to clipboard', true);
  }
}

async function handleRemove(url) {
  try {
    await ui.sendMessage({ type: MESSAGE_TYPES.REMOVE_FILE, url });
    state.filesByUrl.delete(url);
    scheduleRender();
  } catch (err) {
    showToast(err?.message || 'Failed to remove item.', true);
  }
}

async function loadInitialState() {
  if (!ui.isExtensionContext()) {
    // Allow standalone previewing / UI testing without extension runtime
    if (Array.isArray(window.__MOCK_MODELS__)) {
      for (const item of window.__MOCK_MODELS__) {
        const normalized = normalizeCatalogRecord(item);
        if (normalized) state.filesByUrl.set(normalized.url, normalized);
      }
    }
    scheduleRender();
    return;
  }

  try {
    const response = await ui.sendMessage({ type: MESSAGE_TYPES.GET_STATE });
    if (response?.ok) {
      state.filesByUrl.clear();
      for (const file of response.files || []) {
        const normalized = normalizeCatalogRecord(file);
        if (normalized) state.filesByUrl.set(normalized.url, normalized);
      }
      if (viewportOverlayToggle) {
        viewportOverlayToggle.checked = response.settings?.viewportOverlayEnabled !== false;
      }
      if (notifyToggle) {
        notifyToggle.checked = Boolean(response.settings?.notificationsEnabled);
      }
      if (deepScanToggle) {
        deepScanToggle.checked = Boolean(response.settings?.deepScanEnabled);
      }
    }
  } catch (err) {
    showToast(err?.message || 'Failed to connect to background service.', true);
  }

  scheduleRender();
}

// Event bindings
searchInput.addEventListener('input', () => {
  state.search = searchInput.value;
  clearSearchBtn.classList.toggle('hidden', state.search.length === 0);
  scheduleRender();
});

clearSearchBtn.addEventListener('click', () => {
  searchInput.value = '';
  state.search = '';
  clearSearchBtn.classList.add('hidden');
  searchInput.focus();
  scheduleRender();
});

if (openTabBtn) {
  openTabBtn.addEventListener('click', () => {
    ui.openPage('popup.html?mode=full').catch(() => {});
  });
}

groupToggleBtn.addEventListener('click', () => {
  state.groupByOrigin = !state.groupByOrigin;
  scheduleRender();
});

sortSelect.addEventListener('change', () => {
  state.sortBy = sortSelect.value;
  scheduleRender();
});

clearBtn.addEventListener('click', async () => {
  try {
    if (ui.isExtensionContext()) {
      await ui.sendMessage({ type: MESSAGE_TYPES.CLEAR_FILES });
    }
    state.filesByUrl.clear();
    scheduleRender();
    showToast('Cleared intercepted models');
  } catch (err) {
    showToast(err?.message || 'Failed to clear files.', true);
  }
});

if (viewportOverlayToggle) {
  viewportOverlayToggle.addEventListener('change', () => {
    if (!ui.isExtensionContext()) return;
    ui.sendMessage({
      type: MESSAGE_TYPES.UPDATE_SETTINGS,
      settings: { viewportOverlayEnabled: viewportOverlayToggle.checked }
    }).catch(() => {});
  });
}

if (notifyToggle) {
  notifyToggle.addEventListener('change', () => {
    if (!ui.isExtensionContext()) return;
    ui.sendMessage({
      type: MESSAGE_TYPES.UPDATE_SETTINGS,
      settings: { notificationsEnabled: notifyToggle.checked }
    }).catch(() => {});
  });
}

if (deepScanToggle) {
  deepScanToggle.addEventListener('change', () => {
    if (!ui.isExtensionContext()) return;
    ui.sendMessage({
      type: MESSAGE_TYPES.UPDATE_SETTINGS,
      settings: { deepScanEnabled: deepScanToggle.checked }
    }).catch(() => {});
  });
}

// Incremental updates from background engine (no N+1 GET_FILES round-trip!)
ui.onMessage((message) => {
  if (!message || typeof message.type !== 'string') return;

  if (message.type === MESSAGE_TYPES.NEW_FILE || message.type === MESSAGE_TYPES.FILE_UPDATED) {
    const normalized = normalizeCatalogRecord(message.file);
    if (normalized) {
      state.filesByUrl.set(normalized.url, normalized);
      scheduleRender();
    }
  } else if (message.type === MESSAGE_TYPES.FILE_REMOVED && message.url) {
    if (state.filesByUrl.delete(message.url)) {
      scheduleRender();
    }
  } else if (message.type === MESSAGE_TYPES.FILES_CLEARED) {
    state.filesByUrl.clear();
    scheduleRender();
  } else if (message.type === MESSAGE_TYPES.SETTINGS_UPDATED && message.settings) {
    if (viewportOverlayToggle && typeof message.settings.viewportOverlayEnabled === 'boolean') {
      viewportOverlayToggle.checked = message.settings.viewportOverlayEnabled;
    }
    if (notifyToggle && typeof message.settings.notificationsEnabled === 'boolean') {
      notifyToggle.checked = message.settings.notificationsEnabled;
    }
    if (deepScanToggle && typeof message.settings.deepScanEnabled === 'boolean') {
      deepScanToggle.checked = message.settings.deepScanEnabled;
    }
  }
});

loadInitialState();
