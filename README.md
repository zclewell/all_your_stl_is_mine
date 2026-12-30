# All Your STL Are Mine

A cross-browser extension and isolated stream-processing core that intercepts 3D models streamed over the network (`STL`, `OBJ`, `GLB`, `GLTF`, `3MF`, `FBX`, `PLY`, `USDZ`) so you can inspect and download them directly from the 3D viewport or from one consolidated page.

## What It Does

- **Network Stream Capture**: Monitors HTTP responses for 3D assets using explicit 3D MIME types, `Content-Disposition` filenames, URL paths and presigned S3/CDN download parameters, and optional **Deep Scan** magic-byte sniffing.
  - On Chrome and Safari, Deep Scan probes generic binary streams with bounded 2 KB `Range` reads (canceling immediately if a server ignores `Range`).
  - On Firefox, Deep Scan uses `webRequest.filterResponseData` to sniff the first 2 KB passively in-flight and disconnects without issuing a second request.
- **In-Viewport Download Button**: Correlates intercepted models by `(tabId, frameId)` to `<model-viewer>` elements or active WebGL `<canvas>` viewports (including embedded iframes) and places a Download / Inspect control directly on the viewport. Only activates in frames where 3D assets are detected.
- **Consolidated Download Page**: Lists all captured models in the extension popup or expanded full-tab page, grouped by site with format filtering, search, URL copy, and downloads with sanitized filenames.
- **3D Inspection & Binary STL Export**: Previews `.stl`, `.obj`, `.3mf`, `.glb`, and `.gltf` models using a lazy-loaded WebAssembly Web Worker (for Binary/ASCII STL, OBJ, and `.3mf` parsing) and exports any previewed model to Binary `.stl` at its original dimensions.

## Supported Formats

| Format | Header / URL Detection | Magic-Byte / Stream Sniffing | 3D Preview | Export to Binary STL |
| --- | --- | --- | --- | --- |
| `.stl` | Yes | Yes (Binary exact-size + ASCII) | Yes (WASM Worker) | Yes |
| `.obj` | Yes | Yes (Wavefront vertex/face headers) | Yes (WASM Worker) | Yes |
| `.3mf` | Yes | Yes (ZIP `.model` / Content_Types check) | Yes (WASM Worker + native inflate) | Yes |
| `.glb` | Yes | Yes (glTF binary v1/v2 header) | Yes (Three.js) | Yes |
| `.gltf` | Yes | Yes (glTF JSON asset structure) | Yes (Three.js) | Yes |
| `.fbx` | Yes | Yes (Kaydara binary + ASCII header) | Download only | — |
| `.ply` | Yes | Yes (`ply` + `format` header) | Download only | — |
| `.usdz` | Yes | Yes (ZIP `.usd`/`.usda`/`.usdc` check) | Download only | — |

## Build & Install

Requires Node.js 20+ (no `npm install` needed). A prebuilt `geometry.wasm` binary is included under `packages/wasm-geometry/dist/`.

```bash
# Run unit, browser-adapter, and WASM geometry tests
npm test

# Build ready-to-load bundles into dist/chrome, dist/firefox, and dist/safari
npm run build

# Build a single browser target
npm run build:chrome
npm run build:firefox
npm run build:safari

# Recompile packages/wasm-geometry/src/geometry.c -> geometry.wasm (requires clang + wasm-ld)
npm run build:wasm
```

### Chrome / Edge / Brave / Arc
1. Run `npm run build:chrome`.
2. Open `chrome://extensions/` and enable **Developer mode**.
3. Click **Load unpacked** and select `dist/chrome`.

### Firefox
1. Run `npm run build:firefox`.
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on...** and select `dist/firefox/manifest.json`.

### Safari
1. Run `npm run build:safari`.
2. Convert the WebExtension bundle to an Xcode project:
   ```bash
   xcrun safari-web-extension-converter dist/safari
   ```
3. Build and enable the extension in Xcode and Safari Settings.

## Architecture & Reusing the Core

Stream detection, magic-byte sniffing, catalog management, and viewport matching are isolated from browser APIs so Chrome, Firefox, Safari, or custom hosts (Node proxies, Playwright, Electron, CDP) share the same core:

```text
packages/
├── core/               # Browser-agnostic ES modules (formats, headers, metadata, magic, inspector, deep-scanner, catalog, viewport, engine)
├── adapters/
│   ├── webextension/   # Cross-browser bridge normalizing browser.* and chrome.*
│   ├── chrome/         # Chrome MV3 manifest & service worker entrypoint
│   ├── firefox/        # Firefox MV3 manifest & passive filterResponseData entrypoint
│   └── safari/         # Safari Web Extension MV3 manifest & entrypoint
├── wasm-geometry/      # Freestanding C11 -> WebAssembly STL/OBJ/3MF parser & Binary STL exporter
└── extension-ui/       # Shared popup/full-page list, 3D preview + worker, and Shadow DOM viewport overlay
```

To embed `@all-your-stl-is-mine/core` in a non-extension runtime, supply a minimal `HostAdapter`:

```js
import { AuditEngine } from './packages/core/src/index.js';

const engine = new AuditEngine({
  adapter: {
    storage: {
      async get(keys) { /* return stored keys */ },
      async set(items) { /* persist items */ }
    },
    network: {
      onHeadersReceived(listener) { /* emit normalized response events */ },
      onStreamSample(listener) { /* optional: emit initial stream bytes */ }
    }
  }
});

engine.start();
```

## Permissions

- `webRequest` + `<all_urls>`: Inspect response headers for 3D model URLs, MIME types, and `Content-Disposition` filenames (plus `webRequestFilterResponse` on Firefox for passive stream sniffing).
- `storage`: Persist captured model lists and user settings across service worker restarts.
- `downloads`: Save captured or exported 3D models to disk.
- `notifications` *(Chrome / Firefox)*: Optional alerts when a 3D model is detected.