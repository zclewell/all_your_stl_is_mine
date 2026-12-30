// packages/extension-ui/content/viewport-overlay.js
// In-page Shadow DOM overlay anchoring a Download / Inspect control onto identified 3D viewports.

import { isPreviewableFormat } from '../../core/src/formats.js';
import {
  extractDomModelHints,
  matchModelsToViewports
} from '../../core/src/viewport.js';
import { callExtensionApi, resolveExtensionApi } from '../../adapters/webextension/api.js';

const OVERLAY_HOST_ATTR = 'data-aysim-viewport-overlay';

const OVERLAY_STYLES = `
  :host {
    all: initial;
    color-scheme: light dark;
    --md-primary: #5B4BC4;
    --md-on-primary: #FFFFFF;
    --md-primary-container: #E5DEFF;
    --md-on-primary-container: #1A0B63;
    --md-secondary-container: #E4DFF9;
    --md-on-secondary-container: #1B192C;
    --md-surface-container-high: rgba(252, 248, 255, 0.92);
    --md-surface-container-solid: #FCF8FF;
    --md-on-surface: #1C1B20;
    --md-on-surface-variant: #484554;
    --md-outline-variant: #C9C4D4;
    --md-error-container: #FFDAD6;
    --md-on-error-container: #410002;
    --md-elevation-3: 0 6px 20px 4px rgba(0, 0, 0, 0.16), 0 2px 6px rgba(0, 0, 0, 0.12);
    --md-state-hover: color-mix(in srgb, var(--md-on-surface) 8%, transparent);
    --md-motion: cubic-bezier(0.2, 0, 0, 1);
  }
  @media (prefers-color-scheme: dark) {
    :host {
      --md-primary: #C8BFFF;
      --md-on-primary: #2D1B87;
      --md-primary-container: #4332A8;
      --md-on-primary-container: #E5DEFF;
      --md-secondary-container: #464459;
      --md-on-secondary-container: #E4DFF9;
      --md-surface-container-high: rgba(32, 31, 37, 0.92);
      --md-surface-container-solid: #201F25;
      --md-on-surface: #E5E1E9;
      --md-on-surface-variant: #C9C4D4;
      --md-outline-variant: #484554;
      --md-error-container: #93000A;
      --md-on-error-container: #FFDAD6;
      --md-elevation-3: 0 8px 24px 4px rgba(0, 0, 0, 0.48), 0 2px 6px rgba(0, 0, 0, 0.38);
    }
  }
  .aysim-layer {
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 2147483647;
    font-family: 'Roboto', system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  .aysim-anchor {
    position: fixed;
    top: 0;
    left: 0;
    pointer-events: auto;
    transform-origin: top right;
  }
  .aysim-pill {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    background: var(--md-surface-container-high);
    border: 1px solid var(--md-outline-variant);
    border-radius: 9999px;
    padding: 3px 4px 3px 6px;
    color: var(--md-on-surface);
    box-shadow: var(--md-elevation-3);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    user-select: none;
    transition: background-color 0.15s var(--md-motion), border-color 0.15s var(--md-motion);
  }
  .aysim-pill:hover {
    background: var(--md-surface-container-solid);
  }
  .aysim-btn {
    all: unset;
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    border-radius: 9999px;
    font-size: 12px;
    font-weight: 500;
    letter-spacing: 0.1px;
    line-height: 1;
    color: var(--md-on-surface);
    cursor: pointer;
    white-space: nowrap;
    transition: background-color 0.15s var(--md-motion), color 0.15s var(--md-motion);
  }
  .aysim-btn:hover {
    background: var(--md-state-hover);
  }
  .aysim-btn:focus-visible {
    outline: 2px solid var(--md-primary);
    outline-offset: 1px;
  }
  .aysim-btn-icon {
    padding: 6px;
    color: var(--md-primary);
  }
  .aysim-btn-dismiss {
    padding: 6px;
    color: var(--md-on-surface-variant);
    font-size: 15px;
  }
  .aysim-btn-dismiss:hover {
    background: var(--md-error-container);
    color: var(--md-on-error-container);
  }
  .aysim-badge {
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.3px;
    text-transform: uppercase;
    padding: 2px 6px;
    border-radius: 6px;
    background: var(--md-primary-container);
    color: var(--md-on-primary-container);
  }
  .aysim-size {
    font-size: 11px;
    font-weight: 400;
    font-variant-numeric: tabular-nums;
    color: var(--md-on-surface-variant);
  }
  .aysim-menu {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    width: 288px;
    max-width: calc(100vw - 24px);
    max-height: 288px;
    overflow-y: auto;
    background: var(--md-surface-container-solid);
    border: 1px solid var(--md-outline-variant);
    border-radius: 12px;
    padding: 8px;
    box-shadow: var(--md-elevation-3);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .aysim-menu-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 4px 6px 8px;
    border-bottom: 1px solid var(--md-outline-variant);
    font-size: 11px;
    font-weight: 500;
    color: var(--md-on-surface-variant);
  }
  .aysim-save-all {
    all: unset;
    font-size: 12px;
    font-weight: 500;
    color: var(--md-primary);
    cursor: pointer;
    padding: 3px 8px;
    border-radius: 9999px;
  }
  .aysim-save-all:hover {
    background: var(--md-state-hover);
  }
  .aysim-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px;
    border-radius: 8px;
    transition: background-color 0.15s var(--md-motion);
  }
  .aysim-row:hover {
    background: var(--md-state-hover);
  }
  .aysim-row-info {
    flex: 1;
    min-width: 0;
  }
  .aysim-row-name {
    font-size: 13px;
    font-weight: 500;
    color: var(--md-on-surface);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .aysim-row-meta {
    margin-top: 2px;
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: var(--md-on-surface-variant);
  }
  .aysim-row-actions {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }
  .aysim-mini-btn {
    all: unset;
    padding: 5px 10px;
    border-radius: 9999px;
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    color: var(--md-on-primary-container);
    background: var(--md-primary-container);
    transition: filter 0.15s var(--md-motion), background-color 0.15s var(--md-motion);
  }
  .aysim-mini-btn:hover {
    background: var(--md-primary);
    color: var(--md-on-primary);
  }
  .aysim-mini-btn.secondary {
    background: var(--md-secondary-container);
    color: var(--md-on-secondary-container);
  }
  .aysim-mini-btn.secondary:hover {
    filter: brightness(0.95);
  }
  .aysim-hidden {
    display: none !important;
  }
`;

function createOverlaySvg(markup, size = 14) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = markup;
  return svg;
}

const OVERLAY_ICON_DOWNLOAD =
  '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line>';
const OVERLAY_ICON_VIEW =
  '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle>';

function resolveAbsoluteAttrUrl(rawValue) {
  if (typeof rawValue !== 'string' || !rawValue.trim()) return '';
  try {
    return new URL(rawValue.trim(), document.baseURI).href;
  } catch {
    return '';
  }
}

function collectHintText(el) {
  const parts = [];
  let node = el;
  for (let depth = 0; depth < 3 && node && node.nodeType === 1; depth++) {
    if (node.id) parts.push(node.id);
    if (typeof node.className === 'string' && node.className) parts.push(node.className);
    const aria = node.getAttribute?.('aria-label');
    if (aria) parts.push(aria);
    const role = node.getAttribute?.('role');
    if (role) parts.push(role);
    node = node.parentElement;
  }
  return parts.join(' ');
}

function describeViewportElement(el, id) {
  const rect = el.getBoundingClientRect();
  const style = window.getComputedStyle(el);
  const opacity = Number.parseFloat(style.opacity || '1');
  const visible =
    style.display !== 'none' &&
    style.visibility !== 'hidden' &&
    opacity > 0.05 &&
    rect.width > 0 &&
    rect.height > 0;

  const inViewport =
    rect.bottom > 0 &&
    rect.right > 0 &&
    rect.top < window.innerHeight &&
    rect.left < window.innerWidth;

  const tagName = el.tagName.toLowerCase();
  return {
    id,
    tagName,
    src: tagName === 'model-viewer' ? resolveAbsoluteAttrUrl(el.getAttribute('src')) : '',
    iosSrc: tagName === 'model-viewer' ? resolveAbsoluteAttrUrl(el.getAttribute('ios-src')) : '',
    width: Math.round(rect.width),
    height: Math.round(rect.height),
    visible,
    inViewport,
    touchAction: style.touchAction || el.style?.touchAction || '',
    dataEngine: el.getAttribute('data-engine') || '',
    hintText: collectHintText(el),
    cursor: style.cursor || ''
  };
}

export function initViewportOverlay(options = {}) {
  if (typeof document === 'undefined' || !document.documentElement) return null;
  if (document.documentElement.hasAttribute(OVERLAY_HOST_ATTR)) return null;

  const env = resolveExtensionApi(options);
  const { api } = env;

  const sendRuntimeMessage = async (payload) => {
    if (typeof options.sendMessage === 'function') {
      return options.sendMessage(payload);
    }
    if (!api?.runtime?.sendMessage) return null;
    return callExtensionApi(api.runtime, 'sendMessage', [payload], env);
  };

  let overlayEnabled = true;
  let frameModels = [];
  const dismissedElements = new WeakSet();
  const elementIds = new WeakMap();
  let nextCandidateId = 1;

  let hostEl = null;
  let layerEl = null;
  const activeWidgets = new Map(); // Element -> { anchorEl, menuOpen, modelsKey }
  let resizeObserver = null;
  let mutationObserver = null;
  let repositionScheduled = false;
  let rescanTimer = null;
  let observersActive = false;

  function getCandidateId(el) {
    let id = elementIds.get(el);
    if (!id) {
      id = `vp-${nextCandidateId++}`;
      elementIds.set(el, id);
    }
    return id;
  }

  function ensureLayer() {
    if (layerEl && hostEl && hostEl.isConnected) return layerEl;

    hostEl = document.createElement('div');
    hostEl.setAttribute(OVERLAY_HOST_ATTR, '1');
    hostEl.style.cssText =
      'position:fixed;top:0;left:0;width:0;height:0;pointer-events:none;z-index:2147483647;';

    const shadow = hostEl.attachShadow({ mode: 'open' });
    const styleEl = document.createElement('style');
    styleEl.textContent = OVERLAY_STYLES;

    layerEl = document.createElement('div');
    layerEl.className = 'aysim-layer';

    shadow.appendChild(styleEl);
    shadow.appendChild(layerEl);
    document.documentElement.appendChild(hostEl);
    document.documentElement.setAttribute(OVERLAY_HOST_ATTR, '1');
    return layerEl;
  }

  function destroyAllWidgets() {
    for (const [el, widget] of activeWidgets.entries()) {
      resizeObserver?.unobserve(el);
      widget.anchorEl.remove();
    }
    activeWidgets.clear();
    if (hostEl) {
      hostEl.remove();
      hostEl = null;
      layerEl = null;
      document.documentElement.removeAttribute(OVERLAY_HOST_ATTR);
    }
    stopTrackingObservers();
  }

  function triggerDownload(model, feedbackBtn = null) {
    const prevText = feedbackBtn ? feedbackBtn.textContent : null;
    if (feedbackBtn) feedbackBtn.textContent = 'Saving...';

    sendRuntimeMessage({
      type: 'DOWNLOAD_FILE',
      url: model.url,
      filename: model.filename,
      fileType: model.type
    })
      .then((res) => {
        if (!res?.ok) {
          throw new Error(res?.error || 'Download failed');
        }
        if (feedbackBtn) {
          feedbackBtn.textContent = 'Saved';
          setTimeout(() => {
            if (feedbackBtn.isConnected && prevText !== null) {
              feedbackBtn.textContent = prevText;
            }
          }, 1500);
        }
      })
      .catch(() => {
        // Fallback: open direct download link
        const a = document.createElement('a');
        a.href = model.url;
        a.download = model.filename || '';
        a.rel = 'noopener noreferrer';
        a.target = '_blank';
        document.body.appendChild(a);
        a.click();
        a.remove();
        if (feedbackBtn && prevText !== null) {
          feedbackBtn.textContent = prevText;
        }
      });
  }

  function triggerPreview(model) {
    sendRuntimeMessage({
      type: 'OPEN_PREVIEW',
      url: model.url,
      filename: model.filename,
      fileType: model.type
    }).catch(() => {});
  }

  function buildWidgetContent(targetEl, models, widgetState) {
    const anchorEl = widgetState.anchorEl;
    anchorEl.textContent = '';

    const pill = document.createElement('div');
    pill.className = 'aysim-pill';

    if (models.length === 1) {
      const model = models[0];
      const extLabel = (model.type || '').replace('.', '').toUpperCase() || '3D';

      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.className = 'aysim-btn';
      dlBtn.title = `Download ${model.filename}`;
      dlBtn.appendChild(createOverlaySvg(OVERLAY_ICON_DOWNLOAD, 14));

      const badge = document.createElement('span');
      badge.className = 'aysim-badge';
      badge.textContent = extLabel;
      dlBtn.appendChild(badge);

      const textSpan = document.createElement('span');
      textSpan.textContent = 'Download';
      dlBtn.appendChild(textSpan);

      if (model.size && model.size !== 'Unknown') {
        const sizeSpan = document.createElement('span');
        sizeSpan.className = 'aysim-size';
        sizeSpan.textContent = model.size;
        dlBtn.appendChild(sizeSpan);
      }

      dlBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        triggerDownload(model, textSpan);
      });
      pill.appendChild(dlBtn);

      if (isPreviewableFormat(model.type)) {
        const viewBtn = document.createElement('button');
        viewBtn.type = 'button';
        viewBtn.className = 'aysim-btn aysim-btn-icon';
        viewBtn.title = `Inspect ${model.filename} in 3D viewer`;
        viewBtn.setAttribute('aria-label', `Inspect ${model.filename}`);
        viewBtn.appendChild(createOverlaySvg(OVERLAY_ICON_VIEW, 14));
        viewBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          triggerPreview(model);
        });
        pill.appendChild(viewBtn);
      }
    } else {
      const menu = document.createElement('div');
      menu.className = `aysim-menu${widgetState.menuOpen ? '' : ' aysim-hidden'}`;

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'aysim-btn';
      toggleBtn.setAttribute('aria-expanded', String(widgetState.menuOpen));
      toggleBtn.title = `${models.length} 3D models detected in this viewport`;
      toggleBtn.appendChild(createOverlaySvg(OVERLAY_ICON_DOWNLOAD, 14));

      const labelSpan = document.createElement('span');
      labelSpan.textContent = `3D Models (${models.length})`;
      toggleBtn.appendChild(labelSpan);

      toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        widgetState.menuOpen = !widgetState.menuOpen;
        toggleBtn.setAttribute('aria-expanded', String(widgetState.menuOpen));
        menu.classList.toggle('aysim-hidden', !widgetState.menuOpen);
      });

      const header = document.createElement('div');
      header.className = 'aysim-menu-header';
      const headerTitle = document.createElement('span');
      headerTitle.textContent = 'Models in this viewport';
      const saveAllBtn = document.createElement('button');
      saveAllBtn.type = 'button';
      saveAllBtn.className = 'aysim-save-all';
      saveAllBtn.textContent = 'Save all';
      saveAllBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        for (const m of models) triggerDownload(m);
      });
      header.appendChild(headerTitle);
      header.appendChild(saveAllBtn);
      menu.appendChild(header);

      for (const model of models) {
        const row = document.createElement('div');
        row.className = 'aysim-row';

        const info = document.createElement('div');
        info.className = 'aysim-row-info';

        const nameEl = document.createElement('div');
        nameEl.className = 'aysim-row-name';
        nameEl.textContent = model.filename;
        nameEl.title = model.url;

        const metaEl = document.createElement('div');
        metaEl.className = 'aysim-row-meta';
        const fmt = document.createElement('span');
        fmt.className = 'aysim-badge';
        fmt.textContent = (model.type || '').replace('.', '').toUpperCase();
        const sz = document.createElement('span');
        sz.textContent = model.size || 'Unknown';
        metaEl.appendChild(fmt);
        metaEl.appendChild(sz);

        info.appendChild(nameEl);
        info.appendChild(metaEl);

        const actions = document.createElement('div');
        actions.className = 'aysim-row-actions';

        if (isPreviewableFormat(model.type)) {
          const viewMini = document.createElement('button');
          viewMini.type = 'button';
          viewMini.className = 'aysim-mini-btn secondary';
          viewMini.textContent = 'View';
          viewMini.addEventListener('click', (e) => {
            e.stopPropagation();
            triggerPreview(model);
          });
          actions.appendChild(viewMini);
        }

        const saveMini = document.createElement('button');
        saveMini.type = 'button';
        saveMini.className = 'aysim-mini-btn';
        saveMini.textContent = 'Save';
        saveMini.addEventListener('click', (e) => {
          e.stopPropagation();
          triggerDownload(model, saveMini);
        });
        actions.appendChild(saveMini);

        row.appendChild(info);
        row.appendChild(actions);
        menu.appendChild(row);
      }

      pill.appendChild(toggleBtn);
      anchorEl.appendChild(menu);
    }

    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'aysim-btn aysim-btn-dismiss';
    dismissBtn.title = 'Hide button for this viewport';
    dismissBtn.setAttribute('aria-label', 'Hide download overlay');
    dismissBtn.textContent = '\u00D7';
    dismissBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      dismissedElements.add(targetEl);
      resizeObserver?.unobserve(targetEl);
      anchorEl.remove();
      activeWidgets.delete(targetEl);
      if (activeWidgets.size === 0 && hostEl) {
        hostEl.remove();
        hostEl = null;
        layerEl = null;
        document.documentElement.removeAttribute(OVERLAY_HOST_ATTR);
      }
    });
    pill.appendChild(dismissBtn);

    anchorEl.prepend(pill);
  }

  function positionWidgets() {
    repositionScheduled = false;
    for (const [targetEl, widget] of activeWidgets.entries()) {
      if (!targetEl.isConnected) {
        resizeObserver?.unobserve(targetEl);
        widget.anchorEl.remove();
        activeWidgets.delete(targetEl);
        continue;
      }

      const rect = targetEl.getBoundingClientRect();
      const offscreen =
        rect.width < 120 ||
        rect.height < 80 ||
        rect.bottom <= 0 ||
        rect.right <= 0 ||
        rect.top >= window.innerHeight ||
        rect.left >= window.innerWidth;

      if (offscreen) {
        widget.anchorEl.classList.add('aysim-hidden');
        continue;
      }

      widget.anchorEl.classList.remove('aysim-hidden');
      const rightEdge = Math.min(window.innerWidth - 10, rect.right - 12);
      const topEdge = Math.max(10, Math.min(window.innerHeight - 48, rect.top + 12));
      widget.anchorEl.style.transform = `translate3d(${Math.round(rightEdge)}px, ${Math.round(topEdge)}px, 0) translateX(-100%)`;
    }
  }

  function scheduleReposition() {
    if (repositionScheduled || activeWidgets.size === 0) return;
    repositionScheduled = true;
    requestAnimationFrame(positionWidgets);
  }

  function handleDocumentClick() {
    for (const widget of activeWidgets.values()) {
      if (widget.menuOpen) {
        widget.menuOpen = false;
        const menu = widget.anchorEl.querySelector('.aysim-menu');
        if (menu) menu.classList.add('aysim-hidden');
      }
    }
  }

  function startTrackingObservers() {
    if (observersActive) return;
    observersActive = true;

    window.addEventListener('scroll', scheduleReposition, { passive: true, capture: true });
    window.addEventListener('resize', scheduleReposition, { passive: true });
    document.addEventListener('click', handleDocumentClick, { passive: true });

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(scheduleReposition);
    }

    if (typeof MutationObserver !== 'undefined') {
      mutationObserver = new MutationObserver(() => {
        scheduleRescan(250);
      });
      mutationObserver.observe(document.documentElement, {
        childList: true,
        subtree: true
      });
    }
  }

  function stopTrackingObservers() {
    if (!observersActive) return;
    observersActive = false;

    window.removeEventListener('scroll', scheduleReposition, { capture: true });
    window.removeEventListener('resize', scheduleReposition);
    document.removeEventListener('click', handleDocumentClick);

    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (mutationObserver) {
      mutationObserver.disconnect();
      mutationObserver = null;
    }
    if (rescanTimer !== null) {
      clearTimeout(rescanTimer);
      rescanTimer = null;
    }
  }

  function scheduleRescan(delayMs = 120) {
    if (rescanTimer !== null) return;
    rescanTimer = setTimeout(() => {
      rescanTimer = null;
      reconcileViewports();
    }, delayMs);
  }

  function collectCandidateElements() {
    const elements = Array.from(
      document.querySelectorAll('model-viewer, canvas, a-scene')
    ).filter((el) => !dismissedElements.has(el));

    const descriptors = [];
    const byId = new Map();

    for (const el of elements) {
      const id = getCandidateId(el);
      byId.set(id, el);
      descriptors.push(describeViewportElement(el, id));
    }

    return { descriptors, byId };
  }

  function reconcileViewports() {
    if (!overlayEnabled || frameModels.length === 0) {
      destroyAllWidgets();
      return;
    }

    startTrackingObservers();

    const { descriptors, byId } = collectCandidateElements();
    const bindings = matchModelsToViewports(descriptors, frameModels);

    if (bindings.length === 0) {
      for (const [el, widget] of activeWidgets.entries()) {
        resizeObserver?.unobserve(el);
        widget.anchorEl.remove();
      }
      activeWidgets.clear();
      return;
    }

    const layer = ensureLayer();
    const matchedElements = new Set();

    for (const binding of bindings) {
      const targetEl = byId.get(binding.candidateId);
      if (!targetEl) continue;
      matchedElements.add(targetEl);

      const modelsKey = binding.models.map((m) => `${m.url}|${m.size}`).join('\n');
      let widget = activeWidgets.get(targetEl);

      if (!widget) {
        const anchorEl = document.createElement('div');
        anchorEl.className = 'aysim-anchor';
        layer.appendChild(anchorEl);
        widget = { anchorEl, menuOpen: false, modelsKey: '' };
        activeWidgets.set(targetEl, widget);
        resizeObserver?.observe(targetEl);
      }

      if (widget.modelsKey !== modelsKey) {
        widget.modelsKey = modelsKey;
        buildWidgetContent(targetEl, binding.models, widget);
      }
    }

    // Remove widgets for elements no longer matched
    for (const [el, widget] of activeWidgets.entries()) {
      if (!matchedElements.has(el)) {
        resizeObserver?.unobserve(el);
        widget.anchorEl.remove();
        activeWidgets.delete(el);
      }
    }

    positionWidgets();
  }

  function applyFrameUpdate(payload) {
    if (!payload) return;
    if (typeof payload.enabled === 'boolean') {
      overlayEnabled = payload.enabled;
    }
    if (Array.isArray(payload.models)) {
      frameModels = payload.models;
    }
    reconcileViewports();
  }

  // Listen for push updates from the background AuditEngine
  let removeMsgListener = null;
  if (api?.runtime?.onMessage?.addListener) {
    const onMessage = (message) => {
      if (message?.type === 'FRAME_MODELS_UPDATED') {
        applyFrameUpdate(message);
      }
    };
    api.runtime.onMessage.addListener(onMessage);
    removeMsgListener = () => api.runtime.onMessage.removeListener?.(onMessage);
  }

  // Bootstrap: discover any <model-viewer> DOM attributes and query frame state
  async function bootstrap() {
    const { descriptors } = collectCandidateElements();
    const domHints = extractDomModelHints(descriptors);

    try {
      if (domHints.length > 0) {
        const res = await sendRuntimeMessage({
          type: 'REPORT_DOM_MODELS',
          models: domHints
        });
        if (res?.ok) {
          applyFrameUpdate(res);
          return;
        }
      }

      const res = await sendRuntimeMessage({ type: 'GET_FRAME_MODELS' });
      if (res?.ok) {
        applyFrameUpdate(res);
      }
    } catch {
      // Extension context may be unavailable in standalone test mode
    }
  }

  bootstrap();

  return {
    applyFrameUpdate,
    reconcileViewports,
    destroy() {
      removeMsgListener?.();
      destroyAllWidgets();
    }
  };
}

// Auto-initialize when loaded as a browser content script
if (typeof window !== 'undefined' && !window.__AYSIM_DISABLE_AUTO_INIT__) {
  initViewportOverlay();
}
