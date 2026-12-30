// packages/extension-ui/preview/preview.js
// 3D preview renderer powered by a lazy Web Worker + WebAssembly geometry engine
// (STL, OBJ, 3MF parsing + Binary STL export), with fixed normalization math,
// demand-driven rendering, and full WebGL resource disposal.

import {
  deriveFilename,
  formatBytes,
  isPreviewableFormat,
  isPreviewableUrl,
  normalizeExtension,
  sanitizeFilename,
  sniffModelFormat
} from './core/index.js';
import { createWebExtensionUIAdapter } from './adapter/ui-adapter.js';

const THREE = globalThis.THREE;
const ui = createWebExtensionUIAdapter();

const urlParams = new URLSearchParams(window.location.search);
const fileUrl = urlParams.get('url');
const initialType = normalizeExtension(urlParams.get('type')) || urlParams.get('type') || '';
const providedFilename = urlParams.get('filename');

const fileNameEl = document.getElementById('fileName');
const fileTypeEl = document.getElementById('fileType');
const meshStatsEl = document.getElementById('meshStats');
const loadingDiv = document.getElementById('loading');
const loadingText = document.getElementById('loadingText');
const errorDiv = document.getElementById('error');
const errorTitle = document.getElementById('errorTitle');
const errorText = document.getElementById('errorText');
const errorDownloadBtn = document.getElementById('errorDownloadBtn');
const resetViewBtn = document.getElementById('resetViewBtn');
const wireframeBtn = document.getElementById('wireframeBtn');
const autoRotateBtn = document.getElementById('autoRotateBtn');
const exportStlBtn = document.getElementById('exportStlBtn');
const downloadBtn = document.getElementById('downloadBtn');
const canvas = document.getElementById('canvas');

let resolvedType = initialType;
let resolvedFilename =
  providedFilename || deriveFilename({ url: fileUrl || '', type: resolvedType });

fileNameEl.textContent = resolvedFilename;
fileTypeEl.textContent = resolvedType ? resolvedType.replace('.', '').toUpperCase() : 'UNKNOWN';

// Lazy Web Worker + WASM client (never instantiated until needed)
let geometryWorker = null;
let nextWorkerReqId = 1;
const pendingWorkerReqs = new Map();

function getGeometryWorker() {
  if (geometryWorker) return geometryWorker;
  if (typeof Worker === 'undefined' || typeof WebAssembly === 'undefined') {
    return null;
  }
  const workerUrl = new URL('./geometry-worker.js', import.meta.url);
  geometryWorker = new Worker(workerUrl, { type: 'module' });
  geometryWorker.addEventListener('message', (event) => {
    const { id, ok, result, error } = event.data || {};
    const pending = pendingWorkerReqs.get(id);
    if (!pending) return;
    pendingWorkerReqs.delete(id);
    if (ok) pending.resolve(result);
    else pending.reject(new Error(error || 'Geometry worker failed.'));
  });
  geometryWorker.addEventListener('error', (event) => {
    const err = new Error(event.message || 'Geometry worker encountered an error.');
    for (const pending of pendingWorkerReqs.values()) {
      pending.reject(err);
    }
    pendingWorkerReqs.clear();
    geometryWorker.terminate();
    geometryWorker = null;
  });
  return geometryWorker;
}

function callGeometryWorker(op, buffer, transfer = []) {
  const worker = getGeometryWorker();
  if (!worker) {
    return Promise.reject(new Error('WebAssembly Worker is unavailable in this environment.'));
  }
  return new Promise((resolve, reject) => {
    const id = nextWorkerReqId++;
    pendingWorkerReqs.set(id, { resolve, reject });
    worker.postMessage({ id, op, buffer }, transfer);
  });
}

// Adaptive Light / Dark 3D Scene Theme (follows browser/system prefers-color-scheme)
const colorSchemeQuery = window.matchMedia
  ? window.matchMedia('(prefers-color-scheme: dark)')
  : null;

const SCENE_THEMES = Object.freeze({
  light: Object.freeze({
    bg: 0xf0ecf4,
    gridCenter: 0x9e99ad,
    gridLines: 0xd5d0df,
    hemiSky: 0xffffff,
    hemiGround: 0xc9c4d4,
    defaultMesh: 0x5b4bc4
  }),
  dark: Object.freeze({
    bg: 0x131318,
    gridCenter: 0x524f61,
    gridLines: 0x2a292f,
    hemiSky: 0xffffff,
    hemiGround: 0x3b3b4f,
    defaultMesh: 0x9e8cff
  })
});

function getCurrentSceneTheme() {
  const isDark = colorSchemeQuery ? colorSchemeQuery.matches : true;
  return isDark ? SCENE_THEMES.dark : SCENE_THEMES.light;
}

// Scene setup
const scene = new THREE.Scene();
let gridHelper = null;
const hemiLight = new THREE.HemisphereLight(0xffffff, 0x3b3b4f, 0.75);
scene.add(hemiLight);

const keyLight = new THREE.DirectionalLight(0xffffff, 0.9);
keyLight.position.set(6, 10, 8);
scene.add(keyLight);

const fillLight = new THREE.DirectionalLight(0xc4b5fd, 0.35);
fillLight.position.set(-6, 4, -6);
scene.add(fillLight);

function applySceneTheme() {
  const theme = getCurrentSceneTheme();
  scene.background = new THREE.Color(theme.bg);
  hemiLight.color.setHex(theme.hemiSky);
  hemiLight.groundColor.setHex(theme.hemiGround);

  if (gridHelper) {
    scene.remove(gridHelper);
    gridHelper.geometry?.dispose();
    if (Array.isArray(gridHelper.material)) {
      gridHelper.material.forEach((m) => m.dispose());
    } else {
      gridHelper.material?.dispose();
    }
  }
  gridHelper = new THREE.GridHelper(12, 12, theme.gridCenter, theme.gridLines);
  scene.add(gridHelper);

  if (activeModelGroup) {
    activeModelGroup.traverse((child) => {
      if (child.isMesh && child.material?.userData?.aysimAdaptiveTint) {
        child.material.color.setHex(theme.defaultMesh);
      }
    });
  }
  requestRender();
}

const camera = new THREE.PerspectiveCamera(
  50,
  window.innerWidth / Math.max(1, window.innerHeight),
  0.01,
  1000
);
camera.position.set(3.5, 2.5, 3.5);

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

// Controls
const controls = new THREE.OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.autoRotate = false;
controls.autoRotateSpeed = 1.5;

let activeModelGroup = null;
let loadedModelRoot = null;
let preNormalizeTransform = null; // Preserves true original CAD scale for STL export
let defaultCameraPos = new THREE.Vector3(3.5, 2.5, 3.5);
let defaultTarget = new THREE.Vector3(0, 1, 0);
let wireframeEnabled = false;
let rafId = null;
let idleFrames = 0;
const prevCameraPos = new THREE.Vector3();
const prevTarget = new THREE.Vector3();
let abortController = null;

function showOverlayError(title, detail, { allowDownload = false } = {}) {
  loadingDiv.classList.add('hidden');
  errorDiv.classList.remove('hidden');
  errorTitle.textContent = title;
  errorText.textContent = detail;
  errorDownloadBtn.classList.toggle('hidden', !allowDownload);
}

function hideOverlays() {
  loadingDiv.classList.add('hidden');
  errorDiv.classList.add('hidden');
}

// Demand-driven + visibility-aware render loop to eliminate idle GPU burn
function requestRender() {
  if (document.hidden) return;
  idleFrames = 0;
  if (rafId === null) {
    rafId = requestAnimationFrame(renderFrame);
  }
}

function renderFrame() {
  rafId = null;
  if (document.hidden) return;

  prevCameraPos.copy(camera.position);
  prevTarget.copy(controls.target);

  controls.update();
  renderer.render(scene, camera);

  const moved =
    prevCameraPos.distanceToSquared(camera.position) > 1e-8 ||
    prevTarget.distanceToSquared(controls.target) > 1e-8;

  if (controls.autoRotate || moved) {
    idleFrames = 0;
    rafId = requestAnimationFrame(renderFrame);
  } else if (idleFrames < 3) {
    idleFrames++;
    rafId = requestAnimationFrame(renderFrame);
  }
}

controls.addEventListener('change', requestRender);

document.addEventListener('visibilitychange', () => {
  if (document.hidden && rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  } else if (!document.hidden) {
    requestRender();
  }
});

canvas.addEventListener('webglcontextlost', (event) => {
  event.preventDefault();
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  showOverlayError(
    'WebGL context lost',
    'The graphics context was interrupted. Reload the tab to restore the 3D preview.',
    { allowDownload: Boolean(fileUrl && isPreviewableUrl(fileUrl)) }
  );
});

canvas.addEventListener('webglcontextrestored', () => {
  hideOverlays();
  requestRender();
});

/**
 * Normalizes any loaded THREE.Object3D so it scales cleanly to targetSize,
 * centers on X=0, Z=0, and rests flush on the grid plane Y=0, while recording
 * the original pre-normalized transform so Export STL preserves true CAD units.
 */
function normalizeAndMountModel(object, { targetSize = 3.5, byteLength = null, wasmMeta = null } = {}) {
  const wrapper = new THREE.Group();
  wrapper.add(object);
  wrapper.updateMatrixWorld(true);

  preNormalizeTransform = {
    scale: object.scale.clone(),
    position: object.position.clone()
  };

  const rawBox = new THREE.Box3().setFromObject(object);
  if (rawBox.isEmpty()) {
    throw new Error('Model contains no renderable geometry.');
  }

  const rawSize = rawBox.getSize(new THREE.Vector3());
  const maxDim = Math.max(rawSize.x, rawSize.y, rawSize.z);
  if (!Number.isFinite(maxDim) || maxDim <= 0) {
    throw new Error('Model has degenerate zero-size geometry.');
  }

  // Scale first, then recompute world bounds and translate to sit centered on y=0
  const scale = targetSize / maxDim;
  object.scale.multiplyScalar(scale);
  wrapper.updateMatrixWorld(true);

  const scaledBox = new THREE.Box3().setFromObject(object);
  const scaledCenter = scaledBox.getCenter(new THREE.Vector3());
  const scaledSize = scaledBox.getSize(new THREE.Vector3());

  object.position.x -= scaledCenter.x;
  object.position.z -= scaledCenter.z;
  object.position.y -= scaledBox.min.y;
  wrapper.updateMatrixWorld(true);

  const finalBox = new THREE.Box3().setFromObject(wrapper);
  const sphere = finalBox.getBoundingSphere(new THREE.Sphere());
  const radius = Math.max(sphere.radius, 0.5);
  const fovRad = (camera.fov * Math.PI) / 180;
  const dist = (radius / Math.sin(fovRad / 2)) * 1.2;

  defaultTarget = new THREE.Vector3(0, scaledSize.y / 2, 0);
  defaultCameraPos = new THREE.Vector3(
    dist * 0.72,
    defaultTarget.y + dist * 0.45,
    dist * 0.72
  );

  camera.near = Math.max(0.005, dist / 200);
  camera.far = Math.max(100, dist * 20);
  camera.updateProjectionMatrix();

  resetCamera();

  scene.add(wrapper);
  activeModelGroup = wrapper;
  loadedModelRoot = object;
  exportStlBtn.classList.remove('hidden');
  updateMeshStats(wrapper, rawSize, byteLength, wasmMeta);
  requestRender();
}

function resetCamera() {
  camera.position.copy(defaultCameraPos);
  controls.target.copy(defaultTarget);
  controls.update();
  requestRender();
}

function computeMeshCounts(root) {
  let vertices = 0;
  let triangles = 0;
  root.traverse((child) => {
    if (!child.isMesh || !child.geometry) return;
    const pos = child.geometry.attributes?.position;
    if (pos) {
      vertices += pos.count;
      if (child.geometry.index) {
        triangles += Math.floor(child.geometry.index.count / 3);
      } else {
        triangles += Math.floor(pos.count / 3);
      }
    }
  });
  return { vertices, triangles };
}

function updateMeshStats(root, rawSize, byteLength = null, wasmMeta = null) {
  const { vertices, triangles } = computeMeshCounts(root);
  const parts = [];
  if (triangles > 0) parts.push(`${triangles.toLocaleString()} tris`);
  if (vertices > 0) parts.push(`${vertices.toLocaleString()} verts`);
  if (rawSize) {
    parts.push(`${rawSize.x.toFixed(1)} × ${rawSize.y.toFixed(1)} × ${rawSize.z.toFixed(1)}`);
  }
  if (typeof byteLength === 'number') {
    parts.push(formatBytes(byteLength));
  }
  if (wasmMeta && typeof wasmMeta.parseMs === 'number') {
    parts.push(`WASM ${wasmMeta.parseMs < 1 ? '<1' : Math.round(wasmMeta.parseMs)}ms`);
  }
  meshStatsEl.textContent = parts.join(' · ');
}

function setWireframe(enabled) {
  wireframeEnabled = enabled;
  wireframeBtn.classList.toggle('active', enabled);
  wireframeBtn.setAttribute('aria-pressed', String(enabled));
  if (!activeModelGroup) return;

  activeModelGroup.traverse((child) => {
    if (!child.isMesh || !child.material) return;
    const materials = Array.isArray(child.material) ? child.material : [child.material];
    for (const mat of materials) {
      if ('wireframe' in mat) {
        mat.wireframe = enabled;
      }
    }
  });
  requestRender();
}

function disposeObject(root) {
  if (!root) return;
  root.traverse((child) => {
    if (child.geometry) {
      child.geometry.dispose();
    }
    if (child.material) {
      const materials = Array.isArray(child.material) ? child.material : [child.material];
      for (const mat of materials) {
        for (const value of Object.values(mat)) {
          if (value && typeof value.dispose === 'function') {
            value.dispose();
          }
        }
        mat.dispose();
      }
    }
  });
}

async function fetchModelBuffer(url, signal) {
  const response = await fetch(url, {
    credentials: 'include',
    signal
  });

  if (!response.ok) {
    const hint =
      response.status === 401 || response.status === 403
        ? 'The remote server denied access (signed URL may have expired or requires authentication).'
        : response.status === 404
          ? 'The model URL returned 404 Not Found.'
          : `HTTP ${response.status} ${response.statusText || ''}`.trim();
    throw new Error(hint);
  }

  const totalHeader = Number.parseInt(response.headers.get('content-length') || '', 10);
  const totalBytes = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : null;

  if (!response.body || typeof response.body.getReader !== 'function') {
    return response.arrayBuffer();
  }

  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      loaded += value.byteLength;
      if (totalBytes) {
        const pct = Math.min(100, Math.round((loaded / totalBytes) * 100));
        loadingText.textContent = `Loading Model... ${pct}% (${formatBytes(loaded)} / ${formatBytes(totalBytes)})`;
      } else {
        loadingText.textContent = `Loading Model... ${formatBytes(loaded)}`;
      }
    }
  }

  const merged = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

function ensureValidNormals(geometry) {
  if (!geometry) return;
  const normalAttr = geometry.attributes?.normal;
  if (!normalAttr || normalAttr.count === 0) {
    geometry.computeVertexNormals();
    return;
  }
  const sampleCount = Math.min(normalAttr.count, 64);
  const step = Math.max(1, Math.floor(normalAttr.count / sampleCount));
  for (let i = 0; i < normalAttr.count; i += step) {
    const nx = normalAttr.getX(i);
    const ny = normalAttr.getY(i);
    const nz = normalAttr.getZ(i);
    if (nx * nx + ny * ny + nz * nz > 1e-6) {
      return;
    }
  }
  geometry.computeVertexNormals();
}

function buildMeshFromWasmBuffers(parsed) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(parsed.positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(parsed.normals, 3));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  const material = new THREE.MeshStandardMaterial({
    color: getCurrentSceneTheme().defaultMesh,
    roughness: 0.45,
    metalness: 0.12,
    side: THREE.DoubleSide
  });
  material.userData.aysimAdaptiveTint = true;
  return new THREE.Mesh(geometry, material);
}

function parseGltfAsync(loader, buffer, resourcePath) {
  return new Promise((resolve, reject) => {
    loader.parse(buffer, resourcePath, resolve, reject);
  });
}

async function loadModel() {
  if (!fileUrl) {
    showOverlayError('No model URL provided', 'Open this preview from an intercepted file in the extension.');
    return;
  }

  if (!isPreviewableUrl(fileUrl)) {
    showOverlayError(
      'Unsupported URL protocol',
      'Only http(s) and blob URLs can be loaded in the 3D preview.'
    );
    return;
  }

  if (resolvedType && !isPreviewableFormat(resolvedType)) {
    showOverlayError(
      `Preview unavailable for ${resolvedType.replace('.', '').toUpperCase()}`,
      'This format can still be saved directly to your computer and opened in a desktop 3D viewer or slicer.',
      { allowDownload: true }
    );
    return;
  }

  abortController = new AbortController();

  try {
    loadingText.textContent = 'Downloading model...';
    const buffer = await fetchModelBuffer(fileUrl, abortController.signal);
    const byteLength = buffer.byteLength;

    if (!resolvedType || !normalizeExtension(resolvedType)) {
      const sniffed = sniffModelFormat(new Uint8Array(buffer), { totalSize: byteLength });
      if (sniffed) {
        resolvedType = sniffed.format;
        fileTypeEl.textContent = resolvedType.replace('.', '').toUpperCase();
        resolvedFilename = providedFilename || deriveFilename({ url: fileUrl, type: resolvedType });
        fileNameEl.textContent = resolvedFilename;
      }
    }

    if (!isPreviewableFormat(resolvedType)) {
      showOverlayError(
        `Preview unavailable for ${resolvedType ? resolvedType.replace('.', '').toUpperCase() : 'unknown format'}`,
        'Download the file to inspect it in a desktop 3D tool.',
        { allowDownload: true }
      );
      return;
    }

    loadingText.textContent = 'Parsing 3D geometry...';

    let loadedObject = null;
    let wasmMeta = null;

    if (resolvedType === '.glb' || resolvedType === '.gltf') {
      const loader = new THREE.GLTFLoader();
      let basePath = '';
      try {
        basePath = new URL('.', fileUrl).href;
      } catch {
        basePath = '';
      }
      const gltf = await parseGltfAsync(loader, buffer, basePath);
      loadedObject = gltf.scene || (gltf.scenes && gltf.scenes[0]);
      if (!loadedObject) {
        throw new Error('glTF file contained no scene.');
      }
    } else if (resolvedType === '.3mf') {
      loadingText.textContent = 'Decoding 3MF in WASM worker...';
      const parsed = await callGeometryWorker('parse-3mf', buffer, [buffer]);
      loadedObject = buildMeshFromWasmBuffers(parsed);
      wasmMeta = parsed;
    } else if (resolvedType === '.stl') {
      loadingText.textContent = 'Parsing STL in WASM worker...';
      const copyForFallback = buffer.byteLength <= 16 * 1024 * 1024 ? buffer.slice(0) : null;
      try {
        const parsed = await callGeometryWorker('parse-stl', buffer, [buffer]);
        loadedObject = buildMeshFromWasmBuffers(parsed);
        wasmMeta = parsed;
      } catch (workerErr) {
        if (!copyForFallback) throw workerErr;
        const loader = new THREE.STLLoader();
        const geometry = loader.parse(copyForFallback);
        ensureValidNormals(geometry);
        const hasVertexColors = Boolean(geometry.attributes?.color);
        const material = new THREE.MeshStandardMaterial({
          color: hasVertexColors ? 0xffffff : getCurrentSceneTheme().defaultMesh,
          vertexColors: hasVertexColors,
          roughness: 0.45,
          metalness: 0.12,
          side: THREE.DoubleSide
        });
        if (!hasVertexColors) material.userData.aysimAdaptiveTint = true;
        loadedObject = new THREE.Mesh(geometry, material);
      }
    } else if (resolvedType === '.obj') {
      loadingText.textContent = 'Parsing OBJ in WASM worker...';
      const copyForFallback = buffer.byteLength <= 16 * 1024 * 1024 ? buffer.slice(0) : null;
      try {
        const parsed = await callGeometryWorker('parse-obj', buffer, [buffer]);
        loadedObject = buildMeshFromWasmBuffers(parsed);
        wasmMeta = parsed;
      } catch (workerErr) {
        if (!copyForFallback) throw workerErr;
        const loader = new THREE.OBJLoader();
        const text = new TextDecoder('utf-8').decode(copyForFallback);
        loadedObject = loader.parse(text);
        loadedObject.traverse((child) => {
          if (child.isMesh) {
            ensureValidNormals(child.geometry);
            if (!child.material || child.material.type === 'MeshPhongMaterial') {
              const mat = new THREE.MeshStandardMaterial({
                color: getCurrentSceneTheme().defaultMesh,
                roughness: 0.5,
                metalness: 0.1,
                side: THREE.DoubleSide
              });
              mat.userData.aysimAdaptiveTint = true;
              child.material = mat;
            }
          }
        });
      }
    }

    normalizeAndMountModel(loadedObject, { byteLength, wasmMeta });
    hideOverlays();
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    console.error('3D preview error:', err);
    showOverlayError(
      'Failed to load 3D model',
      err instanceof Error ? err.message : 'An unexpected error occurred while loading the model.',
      { allowDownload: true }
    );
  }
}

/**
 * Extracts world-space triangle positions from the loaded scene at its TRUE original
 * pre-normalized scale (undoing preview viewport scaling/centering).
 */
function extractOriginalTrianglesFloat32() {
  if (!loadedModelRoot || !preNormalizeTransform) return null;

  const savedScale = loadedModelRoot.scale.clone();
  const savedPos = loadedModelRoot.position.clone();

  loadedModelRoot.scale.copy(preNormalizeTransform.scale);
  loadedModelRoot.position.copy(preNormalizeTransform.position);
  loadedModelRoot.updateMatrixWorld(true);

  let totalTriangles = 0;
  loadedModelRoot.traverse((child) => {
    if (!child.isMesh || !child.geometry) return;
    const pos = child.geometry.attributes?.position;
    if (!pos) return;
    totalTriangles += child.geometry.index
      ? Math.floor(child.geometry.index.count / 3)
      : Math.floor(pos.count / 3);
  });

  if (totalTriangles === 0) {
    loadedModelRoot.scale.copy(savedScale);
    loadedModelRoot.position.copy(savedPos);
    loadedModelRoot.updateMatrixWorld(true);
    return null;
  }

  const out = new Float32Array(totalTriangles * 9);
  const v = new THREE.Vector3();
  let offset = 0;

  loadedModelRoot.traverse((child) => {
    if (!child.isMesh || !child.geometry) return;
    const pos = child.geometry.attributes?.position;
    if (!pos) return;
    const index = child.geometry.index;
    const mat = child.matrixWorld;

    if (index) {
      const count = Math.floor(index.count / 3) * 3;
      for (let i = 0; i < count; i++) {
        v.fromBufferAttribute(pos, index.getX(i)).applyMatrix4(mat);
        out[offset++] = v.x;
        out[offset++] = v.y;
        out[offset++] = v.z;
      }
    } else {
      const count = Math.floor(pos.count / 3) * 3;
      for (let i = 0; i < count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(mat);
        out[offset++] = v.x;
        out[offset++] = v.y;
        out[offset++] = v.z;
      }
    }
  });

  loadedModelRoot.scale.copy(savedScale);
  loadedModelRoot.position.copy(savedPos);
  loadedModelRoot.updateMatrixWorld(true);

  return out;
}

async function triggerExportStl() {
  if (!loadedModelRoot) return;
  const prevLabel = exportStlBtn.textContent;
  exportStlBtn.disabled = true;
  exportStlBtn.textContent = 'Exporting...';

  try {
    const positions = extractOriginalTrianglesFloat32();
    if (!positions) {
      throw new Error('No triangle geometry available to export.');
    }

    const { buffer: stlBuffer } = await callGeometryWorker('export-stl', positions.buffer, [
      positions.buffer
    ]);

    const stem = resolvedFilename.replace(/\.[^.]+$/, '') || 'model';
    const stlName = sanitizeFilename(stem, '.stl');

    const blob = new Blob([stlBuffer], { type: 'model/stl' });
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = stlName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);

    exportStlBtn.textContent = 'Exported!';
    setTimeout(() => {
      exportStlBtn.textContent = prevLabel;
      exportStlBtn.disabled = false;
    }, 1500);
  } catch (err) {
    console.error('STL export failed:', err);
    exportStlBtn.textContent = 'Export Failed';
    setTimeout(() => {
      exportStlBtn.textContent = prevLabel;
      exportStlBtn.disabled = false;
    }, 1800);
  }
}

async function triggerDownload() {
  if (!fileUrl || !isPreviewableUrl(fileUrl)) return;
  try {
    await ui.downloadFile({
      url: fileUrl,
      filename: resolvedFilename,
      fileType: resolvedType
    });
  } catch (err) {
    console.error('Download failed:', err);
  }
}

resetViewBtn.addEventListener('click', resetCamera);

wireframeBtn.addEventListener('click', () => {
  setWireframe(!wireframeEnabled);
});

autoRotateBtn.addEventListener('click', () => {
  controls.autoRotate = !controls.autoRotate;
  autoRotateBtn.classList.toggle('active', controls.autoRotate);
  autoRotateBtn.setAttribute('aria-pressed', String(controls.autoRotate));
  requestRender();
});

exportStlBtn.addEventListener('click', triggerExportStl);
downloadBtn.addEventListener('click', triggerDownload);
errorDownloadBtn.addEventListener('click', triggerDownload);

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / Math.max(1, window.innerHeight);
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  requestRender();
});

window.addEventListener('beforeunload', () => {
  if (abortController) abortController.abort();
  if (rafId !== null) cancelAnimationFrame(rafId);
  if (geometryWorker) {
    geometryWorker.terminate();
    geometryWorker = null;
  }
  if (activeModelGroup) {
    scene.remove(activeModelGroup);
    disposeObject(activeModelGroup);
    activeModelGroup = null;
  }
  controls.dispose();
  renderer.dispose();
});

if (colorSchemeQuery) {
  colorSchemeQuery.addEventListener('change', applySceneTheme);
}

applySceneTheme();
loadModel();
