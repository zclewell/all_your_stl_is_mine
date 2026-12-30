// packages/core/src/viewport.js
// Pure, platform-agnostic 3D viewport identification and model-to-viewport matching.

import { extractExtensionFromUrl, isInspectableUrl } from './metadata.js';

export const MIN_VIEWPORT_WIDTH = 150;
export const MIN_VIEWPORT_HEIGHT = 120;
export const MIN_VIEWPORT_SCORE = 60;

const THREE_D_ENGINE_REGEX = /\b(three\.?js|babylon\.?js|playcanvas|filament|model-viewer|aframe|xeokit|cesium|sketchfab|potree)\b/i;
const VIEWER_HINT_REGEX = /\b(3d|webgl|three|babylon|model[-_]?viewer|viewer|viewport|scene|render(?:er)?|orbit|stl|gltf|glb|obj|sketchfab|cad|mesh|canvas[-_]?(?:wrap|container|stage)|preview)\b/i;
const NEGATIVE_HINT_REGEX = /\b(captcha|recaptcha|hcaptcha|chart|graph|sparkline|confetti|snow|particle|ad[-_]?slot|banner|minimap|waveform|equalizer|signature)\b/i;

function normalizeComparableUrl(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr.trim()) return '';
  try {
    const parsed = new URL(urlStr);
    // Strip hash fragment when comparing model URLs
    parsed.hash = '';
    return parsed.href;
  } catch {
    return urlStr.trim();
  }
}

function sameOriginAndPath(urlA, urlB) {
  try {
    const a = new URL(urlA);
    const b = new URL(urlB);
    return a.origin === b.origin && a.pathname === b.pathname;
  } catch {
    return false;
  }
}

/**
 * Scores a serialized DOM viewport candidate for likelihood of being an active 3D viewport.
 * Never mutates DOM or WebGL contexts; operates solely on plain descriptors so it can be
 * unit-tested in Node and shared across Chrome, Firefox, Safari, or custom hosts.
 *
 * Candidate shape:
 * `{
 *   id: string,
 *   tagName: 'canvas' | 'model-viewer' | 'a-scene' | string,
 *   src?: string,
 *   iosSrc?: string,
 *   width: number,
 *   height: number,
 *   visible: boolean,
 *   inViewport?: boolean,
 *   touchAction?: string,
 *   dataEngine?: string,
 *   hintText?: string,
 *   cursor?: string
 * }`
 */
export function scoreViewportCandidate(candidate, models = []) {
  if (!candidate || typeof candidate !== 'object') return null;

  const width = Number(candidate.width) || 0;
  const height = Number(candidate.height) || 0;
  if (!candidate.visible || width < MIN_VIEWPORT_WIDTH || height < MIN_VIEWPORT_HEIGHT) {
    return null;
  }

  const tag = String(candidate.tagName || '').toLowerCase();
  const hintText = String(candidate.hintText || '');
  const dataEngine = String(candidate.dataEngine || '');
  const touchAction = String(candidate.touchAction || '').toLowerCase();
  const cursor = String(candidate.cursor || '').toLowerCase();

  // Direct <model-viewer> element (highest confidence, deterministic URL mapping)
  if (tag === 'model-viewer') {
    const directUrls = [candidate.src, candidate.iosSrc]
      .filter((u) => typeof u === 'string' && isInspectableUrl(u));

    const matched = [];
    for (const model of models) {
      if (
        directUrls.some(
          (u) =>
            normalizeComparableUrl(u) === normalizeComparableUrl(model.url) ||
            sameOriginAndPath(u, model.url)
        )
      ) {
        matched.push(model);
      }
    }

    return {
      score: 1000 + Math.min(200, Math.round(Math.log2(Math.max(1, width * height)) * 5)),
      tier: 'exact',
      confidence: 'high',
      matchedModels: matched,
      directUrls
    };
  }

  // Only inspect <canvas> and <a-scene> elements beyond <model-viewer>
  if (tag !== 'canvas' && tag !== 'a-scene') {
    return null;
  }

  let score = 0;

  // Reject extreme banner/strip aspect ratios unless explicitly tagged with a 3D engine
  const aspectRatio = width / height;
  const hasKnownEngine = THREE_D_ENGINE_REGEX.test(dataEngine);
  if ((aspectRatio > 6 || aspectRatio < 1 / 6) && !hasKnownEngine) {
    return null;
  }

  // Strong 3D engine markers (Three.js, Babylon.js, PlayCanvas, etc.)
  if (tag === 'a-scene') {
    score += 320;
  }
  if (hasKnownEngine) {
    score += 300;
  }

  // OrbitControls / interactive camera controllers set touch-action: none and grab cursors
  if (touchAction === 'none') {
    score += 120;
  }
  if (cursor === 'grab' || cursor === 'grabbing' || cursor === 'move') {
    score += 35;
  }

  // Container/element class, id, and aria-label cues
  if (VIEWER_HINT_REGEX.test(hintText)) {
    score += 90;
  }
  if (NEGATIVE_HINT_REGEX.test(hintText) && !hasKnownEngine) {
    score -= 220;
  }

  // Area bonus: main 3D viewports are typically substantial regions of the page
  const area = width * height;
  if (area >= 400 * 300) {
    score += 80;
  } else if (area >= 240 * 180) {
    score += 55;
  } else {
    score += 30;
  }

  if (candidate.inViewport === false) {
    score -= 15;
  }

  if (score < MIN_VIEWPORT_SCORE) {
    return null;
  }

  const confidence =
    hasKnownEngine || tag === 'a-scene' || score >= 180
      ? 'high'
      : score >= 110
        ? 'medium'
        : 'low';

  return {
    score,
    tier: 'heuristic',
    confidence,
    matchedModels: [],
    directUrls: []
  };
}

/**
 * Extracts discoverable model URLs from `<model-viewer>` candidates (useful when a
 * page loads a model from HTTP cache or before background webRequest wakes up).
 */
export function extractDomModelHints(candidates) {
  if (!Array.isArray(candidates)) return [];
  const hints = [];
  const seen = new Set();

  for (const candidate of candidates) {
    if (!candidate || String(candidate.tagName || '').toLowerCase() !== 'model-viewer') {
      continue;
    }
    for (const rawUrl of [candidate.src, candidate.iosSrc]) {
      if (!rawUrl || !isInspectableUrl(rawUrl) || seen.has(rawUrl)) continue;
      seen.add(rawUrl);
      const extMatch = extractExtensionFromUrl(rawUrl);
      hints.push({
        url: rawUrl,
        type: extMatch?.ext || (rawUrl === candidate.iosSrc ? '.usdz' : '.glb'),
        filenameHint: extMatch?.filenameHint || null
      });
    }
  }

  return hints;
}

/**
 * Binds intercepted 3D models in a frame to the most likely visible 3D viewport element(s).
 *
 * Rules:
 * 1. `<model-viewer>` elements bind deterministically to their own `src` / `ios-src` models.
 * 2. Remaining intercepted models in the frame bind to the single highest-scoring eligible
 *    3D `<canvas>` / `<a-scene>` viewport (avoiding duplicate buttons across auxiliary canvases).
 * 3. If no confident viewport candidate exists, returns `[]` rather than attaching to random DOM.
 */
export function matchModelsToViewports(candidates, models) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  const modelList = Array.isArray(models) ? models.filter((m) => m && m.url) : [];

  const bindings = [];
  const assignedUrls = new Set();
  const heuristicCandidates = [];

  // Pass 1: Bind exact <model-viewer> elements first
  for (const candidate of candidates) {
    const evaluated = scoreViewportCandidate(candidate, modelList);
    if (!evaluated) continue;

    if (evaluated.tier === 'exact') {
      if (evaluated.matchedModels.length > 0) {
        for (const m of evaluated.matchedModels) assignedUrls.add(m.url);
        bindings.push({
          candidateId: candidate.id,
          models: evaluated.matchedModels,
          confidence: evaluated.confidence,
          tier: evaluated.tier,
          score: evaluated.score
        });
      }
    } else {
      heuristicCandidates.push({ candidate, evaluated });
    }
  }

  // Pass 2: Bind remaining intercepted models to the top-ranked 3D canvas viewport
  const remainingModels = modelList.filter((m) => !assignedUrls.has(m.url));
  if (remainingModels.length > 0 && heuristicCandidates.length > 0) {
    heuristicCandidates.sort((a, b) => b.evaluated.score - a.evaluated.score);
    const best = heuristicCandidates[0];
    bindings.push({
      candidateId: best.candidate.id,
      models: remainingModels,
      confidence: best.evaluated.confidence,
      tier: best.evaluated.tier,
      score: best.evaluated.score
    });
  }

  return bindings;
}
