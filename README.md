# All Your STL Are Mine

A cross-browser 3D model network stream auditor with an isolated, zero-dependency processing core. Automatically captures streamed 3D models (`STL`, `OBJ`, `GLB`, `GLTF`, `3MF`, `FBX`, `PLY`, `USDZ`) as you browse and groups them on one page for 3D inspection and download.

## Architecture

The codebase separates 3D stream processing from browser-specific extension APIs so Chrome, Firefox, Safari, or custom host runtimes (Node proxies, Playwright, Electron, CDP) all share the same core engine:

```text
packages/
├── core/                    # Zero-dependency, browser-agnostic ES module core
│   └── src/
│       ├── formats.js       # Supported 3D formats, MIME maps, preview metadata
│       ├── headers.js       # HTTP header parsing (Content-Type, Content-Disposition, Content-Range)
│       ├── metadata.js      # Safe URL validation, strict extension parsing, filename sanitization
│       ├── magic.js         # Binary & text magic-byte sniffing (GLB, glTF, ASCII+Binary STL, OBJ, FBX, PLY, USDZ, 3MF)
│       ├── inspector.js     # Pure passive response header & stream-sample classification
│       ├── deep-scanner.js  # Loop-safe streaming Range prober (bounded reads, concurrency cap, negative cache)
│       ├── catalog.js       # Bounded deduplicated catalog, search/filter/sort, and origin grouping
│       ├── viewport.js      # Pure 3D viewport scoring & model-to-viewport matching (<model-viewer> & WebGL canvases)
│       └── engine.js        # AuditEngine orchestrator with MV3-safe hydration, frame tracking & HostAdapter contract
├── adapters/
│   ├── webextension/        # Thin cross-browser WebExtension bridge (`browser.*` / `chrome.*`)
│   ├── chrome/              # Chrome / Edge / Brave MV3 manifest & service worker entrypoint
│   ├── firefox/             # Firefox MV3 manifest & entrypoint (supports passive `filterResponseData` stream tap)
│   └── safari/              # Safari Web Extension MV3 manifest & entrypoint
├── wasm-geometry/           # Lazy-loaded C11 -> WebAssembly geometry parser (STL, OBJ, 3MF) & Binary STL exporter
└── extension-ui/            # Shared Popup, Full-Page Inspector, Three.js 3D Preview + Worker, and Shadow DOM viewport overlay
```

### Supported Formats

| Format | URL / Header Detection | Deep Scan / Stream Sniffing | Built-in 3D Preview | Export to STL |
| --- | --- | --- | --- | --- |
| `.glb` | Yes | Yes (glTF binary v1/v2 header) | Yes (Three.js) | Yes (WASM Worker) |
| `.gltf` | Yes | Yes (glTF JSON asset structure) | Yes (Three.js) | Yes (WASM Worker) |
| `.stl` | Yes | Yes (Binary exact-size + ASCII structure) | Yes (WASM Worker) | Yes (WASM Worker) |
| `.obj` | Yes | Yes (Wavefront vertex/face directives) | Yes (WASM Worker) | Yes (WASM Worker) |
| `.3mf` | Yes | Yes (ZIP local entry & Content_Types check) | Yes (WASM Worker + native inflate) | Yes (WASM Worker) |
| `.fbx` | Yes | Yes (Kaydara binary + ASCII header) | Download only | — |
| `.ply` | Yes | Yes (`ply` + `format` header) | Download only | — |
| `.usdz` | Yes | Yes (ZIP `.usd`/`.usda`/`.usdc` entry check) | Download only | — |

## Building & Testing

No `npm install` is required—everything uses Node.js built-ins (Node 20+). A prebuilt `geometry.wasm` binary is committed under `packages/wasm-geometry/dist/`, and can be recompiled from C11 anytime with Clang + `wasm-ld`.

```bash
# Run unit, adapter, and WASM geometry tests
npm test

# Build Chrome, Firefox, and Safari bundles into dist/
npm run build

# Recompile packages/wasm-geometry/src/geometry.c -> geometry.wasm (requires clang + wasm-ld)
npm run build:wasm

# Or build a single browser target
npm run build:chrome
npm run build:firefox
npm run build:safari
```

## Installing in Browsers

### Chrome / Edge / Brave / Arc
1. Run `npm run build:chrome`.
2. Open `chrome://extensions/` and enable **Developer mode**.
3. Click **Load unpacked** and select `dist/chrome`.

### Firefox
1. Run `npm run build:firefox`.
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on...** and select `dist/firefox/manifest.json`.

> When Deep Scan is enabled on Firefox, the adapter uses `webRequest.filterResponseData` to inspect the first 2 KB of candidate streams passively in-flight and immediately disconnects, avoiding extra `Range` fetches.

### Safari
1. Run `npm run build:safari`.
2. Convert the WebExtension bundle into a Safari App Extension project:
   ```bash
   xcrun safari-web-extension-converter dist/safari
   ```
3. Build and enable the extension in Xcode and Safari Settings.

## Embedding the Core in Arbitrary Hosts

`@all-your-stl-is-mine/core` has zero browser globals and can be wired into any custom host (Node MITM proxy, DevTools CDP script, Electron, etc.) by implementing a small `HostAdapter`:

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