// packages/adapters/webextension/ui-adapter.js
// Browser-agnostic UI bridge for popup and 3D preview pages across Chrome, Firefox, and Safari.

import { callExtensionApi, resolveExtensionApi } from './api.js';

export function createWebExtensionUIAdapter(options = {}) {
  const env = resolveExtensionApi(options);
  const { api } = env;

  return {
    isExtensionContext() {
      return Boolean(api && api.runtime);
    },

    getAssetUrl(path) {
      if (api?.runtime?.getURL) {
        return api.runtime.getURL(path);
      }
      return path;
    },

    async sendMessage(payload) {
      if (!api?.runtime?.sendMessage) {
        throw new Error('Extension messaging API is unavailable.');
      }
      return callExtensionApi(api.runtime, 'sendMessage', [payload], env);
    },

    onMessage(listener) {
      if (!api?.runtime?.onMessage?.addListener) return () => {};
      const wrapped = (message) => {
        listener(message);
      };
      api.runtime.onMessage.addListener(wrapped);
      return () => {
        api.runtime.onMessage.removeListener?.(wrapped);
      };
    },

    async openPage(relativePath) {
      const targetUrl = api?.runtime?.getURL ? api.runtime.getURL(relativePath) : relativePath;
      if (api?.tabs?.create) {
        return callExtensionApi(api.tabs, 'create', [{ url: targetUrl }], env);
      }
      if (typeof globalThis.open === 'function') {
        globalThis.open(targetUrl, '_blank', 'noopener,noreferrer');
      }
      return null;
    },

    async downloadFile({ url, filename, fileType }) {
      // Prefer routing through the background AuditEngine so filenames and errors are uniform
      if (api?.runtime?.sendMessage) {
        const response = await callExtensionApi(
          api.runtime,
          'sendMessage',
          [
            {
              type: 'DOWNLOAD_FILE',
              url,
              filename,
              fileType
            }
          ],
          env
        );
        if (response && response.ok) {
          return response;
        }
        if (response && response.error) {
          throw new Error(response.error);
        }
      }

      // Direct fallback for Safari or standalone preview contexts
      if (api?.downloads?.download) {
        const opts = { url, conflictAction: 'uniquify' };
        if (filename) opts.filename = filename;
        const downloadId = await callExtensionApi(api.downloads, 'download', [opts], env);
        return { ok: true, downloadId };
      }

      // Browser anchor fallback (e.g. Safari iOS or standalone web page)
      if (typeof document !== 'undefined') {
        const anchor = document.createElement('a');
        anchor.href = url;
        if (filename) anchor.download = filename;
        anchor.rel = 'noopener noreferrer';
        anchor.target = '_blank';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        return { ok: true };
      }

      throw new Error('No download mechanism is available.');
    }
  };
}
