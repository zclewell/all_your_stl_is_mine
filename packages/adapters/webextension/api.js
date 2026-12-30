// packages/adapters/webextension/api.js
// Zero-dependency normalizer bridging Promise-based `browser.*` (Firefox/Safari)
// and callback-based `chrome.*` (Chrome/Chromium) WebExtension APIs.

export function resolveExtensionApi(options = {}) {
  if (options.api) {
    return {
      api: options.api,
      isPromiseBased: Boolean(options.isPromiseBased)
    };
  }

  if (typeof globalThis.browser !== 'undefined' && globalThis.browser?.runtime) {
    return { api: globalThis.browser, isPromiseBased: true };
  }

  if (typeof globalThis.chrome !== 'undefined' && globalThis.chrome?.runtime) {
    return { api: globalThis.chrome, isPromiseBased: false };
  }

  return { api: null, isPromiseBased: false };
}

/**
 * Invokes a WebExtension API method uniformly as a Promise across both
 * Promise-returning (`browser.*`) and callback-style (`chrome.*`) namespaces.
 */
export function callExtensionApi(ctx, methodName, args, { api, isPromiseBased }) {
  const fn = ctx?.[methodName];
  if (typeof fn !== 'function') {
    return Promise.reject(new Error(`Extension API method "${methodName}" is unavailable.`));
  }

  if (isPromiseBased) {
    try {
      return Promise.resolve(fn.apply(ctx, args));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const callback = (result) => {
      if (settled) return;
      settled = true;
      const lastError = api?.runtime?.lastError;
      if (lastError) {
        reject(new Error(lastError.message || 'Unknown extension runtime error.'));
      } else {
        resolve(result);
      }
    };

    try {
      const maybePromise = fn.apply(ctx, [...args, callback]);
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(
          (res) => {
            if (!settled) {
              settled = true;
              resolve(res);
            }
          },
          (err) => {
            if (!settled) {
              settled = true;
              reject(err);
            }
          }
        );
      }
    } catch (err) {
      if (!settled) {
        settled = true;
        reject(err);
      }
    }
  });
}
