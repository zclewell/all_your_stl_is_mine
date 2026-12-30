import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AuditEngine,
  MESSAGE_TYPES,
  extractDomModelHints,
  matchModelsToViewports,
  scoreViewportCandidate
} from '../src/index.js';

describe('viewport identification & matching', () => {
  it('deterministically binds <model-viewer> elements by src and ios-src', () => {
    const models = [
      { url: 'https://shop.example/shoe.glb', type: '.glb', filename: 'shoe.glb' },
      { url: 'https://shop.example/hat.glb', type: '.glb', filename: 'hat.glb' }
    ];

    const candidates = [
      {
        id: 'mv-1',
        tagName: 'model-viewer',
        src: 'https://shop.example/shoe.glb#camera=front',
        width: 420,
        height: 360,
        visible: true
      },
      {
        id: 'mv-2',
        tagName: 'model-viewer',
        src: 'https://shop.example/hat.glb',
        width: 420,
        height: 360,
        visible: true
      }
    ];

    const bindings = matchModelsToViewports(candidates, models);
    assert.equal(bindings.length, 2);
    assert.equal(bindings[0].candidateId, 'mv-1');
    assert.equal(bindings[0].models[0].filename, 'shoe.glb');
    assert.equal(bindings[1].candidateId, 'mv-2');
    assert.equal(bindings[1].models[0].filename, 'hat.glb');
  });

  it('extracts discoverable DOM model hints from <model-viewer> tags', () => {
    const hints = extractDomModelHints([
      {
        id: 'mv-1',
        tagName: 'model-viewer',
        src: 'https://cdn.example/chair.glb',
        iosSrc: 'https://cdn.example/chair.usdz'
      }
    ]);

    assert.equal(hints.length, 2);
    assert.equal(hints[0].type, '.glb');
    assert.equal(hints[1].type, '.usdz');
  });

  it('prefers Three.js/WebGL interactive 3D canvas over charts, tiny icons, and hidden canvases', () => {
    const models = [
      { url: 'https://cdn.printables.com/benchy.stl', type: '.stl', filename: 'benchy.stl' }
    ];

    const candidates = [
      // Tiny canvas (rejected)
      { id: 'tiny', tagName: 'canvas', width: 64, height: 64, visible: true },
      // Hidden canvas (rejected)
      { id: 'hidden', tagName: 'canvas', width: 800, height: 600, visible: false },
      // Chart canvas (penalized below threshold)
      {
        id: 'chart',
        tagName: 'canvas',
        width: 500,
        height: 300,
        visible: true,
        hintText: 'price-chart-canvas sparkline'
      },
      // Real Three.js 3D viewer canvas (highest score)
      {
        id: 'viewer-3d',
        tagName: 'canvas',
        width: 720,
        height: 480,
        visible: true,
        dataEngine: 'three.js r160',
        touchAction: 'none',
        cursor: 'grab',
        hintText: 'stl-viewer-container'
      },
      // Secondary decorative canvas
      {
        id: 'other-canvas',
        tagName: 'canvas',
        width: 300,
        height: 200,
        visible: true,
        hintText: 'preview-thumb'
      }
    ];

    assert.equal(scoreViewportCandidate(candidates[0], models), null);
    assert.equal(scoreViewportCandidate(candidates[1], models), null);
    assert.equal(scoreViewportCandidate(candidates[2], models), null);

    const bindings = matchModelsToViewports(candidates, models);
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0].candidateId, 'viewer-3d');
    assert.equal(bindings[0].confidence, 'high');
    assert.equal(bindings[0].models.length, 1);
  });

  it('returns no bindings when no plausible 3D viewport exists in the frame', () => {
    const models = [{ url: 'https://cdn.site.com/part.stl', type: '.stl', filename: 'part.stl' }];
    const candidates = [
      { id: 'banner', tagName: 'canvas', width: 900, height: 80, visible: true },
      { id: 'captcha', tagName: 'canvas', width: 300, height: 200, visible: true, hintText: 'recaptcha-canvas' }
    ];
    assert.deepEqual(matchModelsToViewports(candidates, models), []);
  });

  it('pushes frame-scoped model updates and handles REPORT_DOM_MODELS + OPEN_PREVIEW in AuditEngine', async () => {
    const store = {};
    const sentFrames = [];
    const openedPages = [];

    const engine = new AuditEngine({
      persistDelayMs: 0,
      adapter: {
        storage: {
          async get() { return store; },
          async set(items) { Object.assign(store, items); }
        },
        tabs: {
          sendToFrame(tabId, frameId, message) {
            sentFrames.push({ tabId, frameId, message });
          },
          openPage(relPath) {
            openedPages.push(relPath);
          }
        }
      }
    });

    await engine.init();

    // Model captured inside iframe (tabId=7, frameId=3)
    await engine.handleNetworkEvent({
      url: 'https://cdn.sketchfab.example/robot.glb',
      method: 'GET',
      statusCode: 200,
      tabId: 7,
      frameId: 3,
      headers: [{ name: 'Content-Type', value: 'model/gltf-binary' }]
    });

    assert.equal(sentFrames.length, 1);
    assert.equal(sentFrames[0].tabId, 7);
    assert.equal(sentFrames[0].frameId, 3);
    assert.equal(sentFrames[0].message.type, MESSAGE_TYPES.FRAME_MODELS_UPDATED);
    assert.equal(sentFrames[0].message.models.length, 1);

    // Querying from top frame (frameId=0) returns empty; querying frameId=3 returns the model
    const topRes = await engine.handleMessage(
      { type: MESSAGE_TYPES.GET_FRAME_MODELS },
      { tabId: 7, frameId: 0 }
    );
    assert.equal(topRes.models.length, 0);

    const iframeRes = await engine.handleMessage(
      { type: MESSAGE_TYPES.GET_FRAME_MODELS },
      { tabId: 7, frameId: 3 }
    );
    assert.equal(iframeRes.enabled, true);
    assert.equal(iframeRes.models.length, 1);

    // Content script reports <model-viewer> DOM model on tabId=8, frameId=0
    const domRes = await engine.handleMessage(
      {
        type: MESSAGE_TYPES.REPORT_DOM_MODELS,
        models: [{ url: 'https://shop.example/lamp.glb', type: '.glb' }]
      },
      { tabId: 8, frameId: 0, url: 'https://shop.example/product' }
    );
    assert.equal(domRes.ok, true);
    assert.equal(domRes.models.length, 1);
    assert.equal(domRes.models[0].detectionSource, 'dom');

    // Disabling viewport overlay notifies tracked frames
    await engine.updateSettings({ viewportOverlayEnabled: false });
    const lastPush = sentFrames[sentFrames.length - 1];
    assert.equal(lastPush.message.enabled, false);

    // OPEN_PREVIEW opens preview.html with encoded params
    const previewRes = await engine.handleMessage({
      type: MESSAGE_TYPES.OPEN_PREVIEW,
      url: 'https://shop.example/lamp.glb',
      fileType: '.glb',
      filename: 'lamp.glb'
    });
    assert.equal(previewRes.ok, true);
    assert.ok(openedPages[0].startsWith('preview.html?'));

    await engine.stop();
  });
});
