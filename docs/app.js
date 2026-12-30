import { WEB_VERSION } from './version.js?v=1.10.8';
import { bindBugReport } from './js/bug-report.js';
import { formatDistance, formatDuration, previewInfoText } from './js/preview-meta.js';
import {
  compareTracks,
  normalizePreviewView,
  panPreviewView,
  renderTrackPreview,
  roadPreviewPoints,
  zoomPreviewView
} from './js/preview.js?v=1.10.8-preview1';
import {
  drawMapFrame,
  fitMapView,
  mapViewChanged,
  mapZoomPercent,
  normalizeMapView,
  panMapView,
  resetMapView,
  zoomMapView
} from './js/map-preview.js?v=1.10.8-map1';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const FIX_WARNING_TEXT = {
  LARGE_CHANGES: 'Исправлено больше половины точек. Проверьте, что эталон действительно соответствует этой тренировке.',
  NO_REFERENCE_COVERAGE: 'Часть проблемных точек не удалось исправить: эталон не покрывает этот участок.',
  REFERENCE_SEGMENTS: 'В эталонном файле несколько несвязанных сегментов. Корректность стыков проверена приблизительно.',
  NO_GPS_RECONSTRUCTED: 'В исходном файле не было GPS-координат. Маршрут восстановлен по эталону: дистанция распределена по времени движения без пауз. Проверьте результат.',
  NOTHING_TO_FIX: 'Проблемных координат не найдено. Трек оставлен без изменений.'
};

const state = {
  fix: { output: null, name: null },
  merge: { output: null, name: null },
  photo: {
    track: null,
    stats: null,
    image: null,
    imageUrl: null,
    canvas: null
  },
  files: {
    original: null,
    reference: null,
    merge: [],
    photoTrack: null,
    photoImage: null
  }
};

let toastTimer = null;

const THEME_KEY = 'trackfix-theme';
const previews = new Map();
const previewViews = new WeakMap();
const previewTokens = new WeakMap();
const mapViews = new WeakMap();
const mapTiles = new Map();
const mapRedrawWaiting = new WeakSet();
const MAP_TILE_CACHE_LIMIT = 400;

function storedTheme() {
  try {
    return window.localStorage.getItem(THEME_KEY);
  } catch (error) {
    return null;
  }
}

function cssVariable(name, fallback) {
  const value = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

function previewPalette() {
  return {
    surface: cssVariable('--preview-surface', 'transparent'),
    before: cssVariable('--preview-before', '#7e8b85'),
    after: cssVariable('--preview-after', '#0b6e4f'),
    changed: cssVariable('--preview-changed', '#e8a317'),
    start: cssVariable('--preview-start', '#127a55'),
    finish: cssVariable('--preview-finish', '#b3261e'),
    roads: cssVariable('--preview-roads', '#3f6fb5'),
    mapBackground: cssVariable('--map-background', '#e7ebee'),
    mapHalo: 'rgba(255,255,255,0.92)'
  };
}

function previewViewFor(canvas, width, height) {
  const hasControls = canvas && canvas.hasAttribute('data-preview-zoom');
  if (!hasControls) return null;
  return normalizePreviewView(previewViews.get(canvas), width, height);
}

function updatePreviewZoomUi(canvas, view) {
  if (!canvas) return;
  const panel = canvas.closest('.preview-panel');
  const controls = panel && panel.querySelector('[data-preview-controls]');
  if (!controls) return;
  const value = controls.querySelector('[data-zoom-value]');
  if (value) value.textContent = `${Math.round(view.zoom * 100)}%`;
  const out = controls.querySelector('[data-zoom-action="out"]');
  const reset = controls.querySelector('[data-zoom-action="reset"]');
  if (out) out.disabled = view.zoom <= 1;
  if (reset) reset.disabled = view.zoom <= 1 && view.panX === 0 && view.panY === 0;
  canvas.classList.toggle('is-zoomed', view.zoom > 1);
}

function mapFitPoints(layers) {
  const points = [];
  for (const layer of layers || []) {
    if (!layer || !Array.isArray(layer.points)) continue;
    for (const point of layer.points) points.push(point);
  }
  return points;
}

function mapStateFor(canvas, layers, width, height) {
  const fit = fitMapView(mapFitPoints(layers), width, height);
  if (!fit) return null;
  const existing = mapViews.get(canvas);
  if (!existing) {
    const state = { view: fit, touched: false };
    mapViews.set(canvas, state);
    return state;
  }
  if (!existing.touched) {
    existing.view = fit;
    return existing;
  }
  // Keep the user's zoom/center across resizes, refreshing the fit baseline.
  existing.view = normalizeMapView({
    ...existing.view,
    fitZoom: fit.fitZoom,
    fitCenterX: fit.fitCenterX,
    fitCenterY: fit.fitCenterY,
    maxZoom: fit.maxZoom
  });
  return existing;
}

function pruneMapTiles() {
  if (mapTiles.size <= MAP_TILE_CACHE_LIMIT) return;
  for (const [url, entry] of mapTiles) {
    if (mapTiles.size <= MAP_TILE_CACHE_LIMIT - 80) break;
    if (entry.status === 'loading') continue;
    mapTiles.delete(url);
  }
}

function scheduleMapRedraw(canvas) {
  if (!canvas || mapRedrawWaiting.has(canvas)) return;
  mapRedrawWaiting.add(canvas);
  const run = () => {
    mapRedrawWaiting.delete(canvas);
    if (previews.has(canvas)) drawPreview(canvas);
  };
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(run);
  } else {
    run();
  }
}

function resolveMapTile(canvas, url) {
  let entry = mapTiles.get(url);
  if (!entry) {
    if (typeof Image === 'undefined') return null;
    const image = new Image();
    entry = { image, status: 'loading', waiters: new Set() };
    image.onload = () => {
      entry.status = 'loaded';
      mapTiles.delete(url);
      mapTiles.set(url, entry);
      const waiters = Array.from(entry.waiters);
      entry.waiters.clear();
      waiters.forEach(scheduleMapRedraw);
    };
    image.onerror = () => {
      entry.status = 'error';
      entry.waiters.clear();
    };
    image.decoding = 'async';
    image.src = url;
    mapTiles.set(url, entry);
    pruneMapTiles();
  }
  if (entry.status === 'loaded') return entry.image;
  if (entry.status === 'loading' && canvas) entry.waiters.add(canvas);
  return null;
}

function updateMapZoomUi(canvas, view) {
  if (!canvas) return;
  const panel = canvas.closest('.preview-panel, .track-preview');
  const controls = panel && panel.querySelector('[data-preview-controls]');
  if (!controls) return;
  const value = controls.querySelector('[data-zoom-value]');
  if (value) value.textContent = `${mapZoomPercent(view)}%`;
  const out = controls.querySelector('[data-zoom-action="out"]');
  const reset = controls.querySelector('[data-zoom-action="reset"]');
  const zoomed = view.zoom > view.fitZoom + 1e-9;
  const changed = mapViewChanged(view);
  if (out) out.disabled = !zoomed;
  if (reset) reset.disabled = !changed;
  controls.querySelectorAll('[data-zoom-action^="pan-"]').forEach((button) => {
    button.disabled = !zoomed;
  });
  canvas.classList.toggle('is-zoomed', zoomed);
}

function drawMapCanvas(canvas, ctx, spec, width, height) {
  const layers = (spec.layers || []).map((layer) => ({
    ...layer,
    color: layer.colorVar ? cssVariable(layer.colorVar, layer.color) : layer.color
  }));
  const state = mapStateFor(canvas, layers, width, height);
  if (!state) return;
  drawMapFrame(ctx, {
    width,
    height,
    view: state.view,
    layers,
    palette: previewPalette(),
    resolveTile: (url) => resolveMapTile(canvas, url)
  });
  updateMapZoomUi(canvas, state.view);
}

function drawPreview(canvas) {
  const provider = previews.get(canvas);
  if (!provider) return;
  const spec = provider();
  if (!spec) return;
  const rect = canvas.getBoundingClientRect();
  const width = Math.round(rect.width || canvas.clientWidth || 0);
  const height = Math.round(rect.height || canvas.clientHeight || 0);
  if (width < 2 || height < 2) return;
  const ratio = Math.max(1, window.devicePixelRatio || 1);
  const pixelWidth = Math.round(width * ratio);
  const pixelHeight = Math.round(height * ratio);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  if (canvas.hasAttribute('data-preview-map')) {
    drawMapCanvas(canvas, ctx, spec, width, height);
    return;
  }
  const layers = spec.layers.map((layer) => ({
    ...layer,
    color: layer.colorVar ? cssVariable(layer.colorVar, layer.color) : layer.color
  }));
  const view = previewViewFor(canvas, width, height);
  if (view) previewViews.set(canvas, view);
  renderTrackPreview(ctx, layers, {
    ...spec.options,
    width,
    height,
    palette: previewPalette(),
    view
  });
  if (view) updatePreviewZoomUi(canvas, view);
}

function drawAllPreviews() {
  previews.forEach((provider, canvas) => drawPreview(canvas));
}

function setPreview(canvas, layers, options = {}) {
  if (!canvas) return;
  const box = canvas.closest('.track-preview');
  const pair = canvas.closest('.preview-pair');
  if (box) box.hidden = false;
  if (pair) pair.hidden = false;
  if (canvas.hasAttribute('data-preview-map')) {
    mapViews.delete(canvas);
  } else if (canvas.hasAttribute('data-preview-zoom')) {
    previewViews.set(canvas, { zoom: 1, panX: 0, panY: 0 });
  } else {
    previewViews.delete(canvas);
  }
  previews.set(canvas, () => ({ layers, options }));
  if (options.points) setPreviewMeta(canvas, options.points, options.note);
  drawPreview(canvas);
}

function clearPreview(canvas) {
  if (!canvas) return;
  previews.delete(canvas);
  previewViews.delete(canvas);
  mapViews.delete(canvas);
  setPreviewMeta(canvas, []);
  const box = canvas.closest('.track-preview');
  if (box) box.hidden = true;
  const ctx = canvas.getContext('2d');
  if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
}

function hidePreviewPair(id) {
  const pair = $(`#${id}`);
  if (!pair) return;
  pair.hidden = true;
  const legend = $('[data-preview-legend]', pair);
  if (legend) legend.hidden = true;
  $$('canvas', pair).forEach((canvas) => {
    previews.delete(canvas);
    previewViews.delete(canvas);
    mapViews.delete(canvas);
  });
}

function showPreviewPair(id, before, after, afterNote = '', options = {}) {
  const pair = $(`#${id}`);
  if (!pair || (!before.length && !after.length)) {
    hidePreviewPair(id);
    return;
  }
  const comparison = compareTracks(before, after);
  const canvases = $$('canvas', pair);
  const roadPoints = roadPreviewPoints(options.roadPoints);
  setPreview(canvases[0], [
    { points: before, highlight: comparison.beforeChanged, colorVar: '--preview-before', dashed: true, markers: false }
  ], { points: before });
  const afterLayers = [
    { points: after, highlight: comparison.afterChanged, colorVar: '--preview-after', markers: true }
  ];
  if (roadPoints.length) {
    afterLayers.push({
      points: roadPoints,
      colorVar: '--preview-roads',
      dashed: true,
      markers: false,
      lineWidth: 1.4
    });
  }
  setPreview(canvases[1], afterLayers, { points: after, note: afterNote });
  const legend = canvases[1].closest('.preview-panel')?.querySelector('[data-preview-legend]');
  if (legend) legend.hidden = roadPoints.length === 0;
}

function showSinglePreview(id, points) {
  const box = $(`#${id}`);
  const canvas = box && $('canvas', box);
  if (!canvas || !points || !points.length) {
    hidePreviewPair(id);
    return;
  }
  setPreview(canvas, [
    { points, colorVar: '--preview-after', markers: true }
  ], { points });
}

async function previewPointsFromFile(file, reference = false) {
  if (!file) return [];
  const { parseTrack } = await import('./js/core/fixengine.js?v=1.10.8');
  const parsed = parseTrack(await readBytes(file), file.name, { reference });
  return Array.isArray(parsed.points) ? parsed.points : [];
}

function previewNamespaces(text) {
  if (/xmlns:gpxtpx\s*=/i.test(text)) return text;
  return text.replace(/<gpx\b/i,
    '<gpx xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v2"');
}

async function previewPointsFromText(text, name) {
  if (!text) return [];
  const { parseTrack } = await import('./js/core/fixengine.js?v=1.10.8');
  const parsed = parseTrack(new TextEncoder().encode(previewNamespaces(text)), name);
  return Array.isArray(parsed.points) ? parsed.points : [];
}

function nextPreviewToken(canvas) {
  const token = (previewTokens.get(canvas) || 0) + 1;
  previewTokens.set(canvas, token);
  return token;
}

async function setFilePreview(canvas, file, reference = false) {
  if (!canvas) return;
  const token = nextPreviewToken(canvas);
  if (!file) {
    clearPreview(canvas);
    return;
  }
  try {
    const points = await previewPointsFromFile(file, reference);
    if (previewTokens.get(canvas) !== token) return;
    if (!points.length) {
      clearPreview(canvas);
      return;
    }
    const layer = reference
      ? { points, colorVar: '--preview-roads', dashed: true, markers: true }
      : { points, colorVar: '--preview-after', markers: true };
    setPreview(canvas, [layer], { points });
  } catch (error) {
    if (previewTokens.get(canvas) === token) clearPreview(canvas);
  }
}

function bindMapZoom(canvas) {
  let drag = null;

  const measure = () => {
    const rect = canvas.getBoundingClientRect();
    return {
      width: rect.width || canvas.clientWidth,
      height: rect.height || canvas.clientHeight
    };
  };
  const currentEntry = () => {
    if (!previews.has(canvas)) return null;
    const { width, height } = measure();
    if (width < 2 || height < 2) return null;
    let entry = mapViews.get(canvas);
    if (!entry) {
      drawPreview(canvas);
      entry = mapViews.get(canvas);
    }
    return entry ? { entry, width, height } : null;
  };
  const apply = (view) => {
    mapViews.set(canvas, { view, touched: mapViewChanged(view) });
    drawPreview(canvas);
  };
  const zoomAt = (factor, anchorX, anchorY) => {
    const current = currentEntry();
    if (!current) return;
    apply(zoomMapView(current.entry.view, factor, anchorX, anchorY, current.width, current.height));
  };
  const zoomCenter = (factor) => {
    const { width, height } = measure();
    zoomAt(factor, width / 2, height / 2);
  };
  const reset = () => {
    const current = currentEntry();
    if (!current) return;
    mapViews.set(canvas, { view: resetMapView(current.entry.view), touched: false });
    drawPreview(canvas);
  };
  const panBy = (dx, dy) => {
    const current = currentEntry();
    if (!current) return;
    apply(panMapView(current.entry.view, dx, dy));
  };
  const panStep = () => {
    const { width, height } = measure();
    return Math.max(40, Math.min(width, height) * 0.3);
  };

  canvas.addEventListener('wheel', (event) => {
    if (!previews.has(canvas)) return;
    event.preventDefault();
    const rect = canvas.getBoundingClientRect();
    zoomAt(event.deltaY < 0 ? 1.25 : 0.8, event.clientX - rect.left, event.clientY - rect.top);
  }, { passive: false });

  canvas.addEventListener('pointerdown', (event) => {
    if (!previews.has(canvas)) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const entry = mapViews.get(canvas);
    if (!entry) return;
    const view = normalizeMapView(entry.view);
    if (view.zoom <= view.fitZoom + 1e-9) return;
    drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, view };
    try { canvas.setPointerCapture(event.pointerId); } catch (error) { /* ignore */ }
    canvas.classList.add('is-dragging');
    event.preventDefault();
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const { width, height } = measure();
    if (width < 2 || height < 2) return;
    apply(panMapView(drag.view, event.clientX - drag.x, event.clientY - drag.y));
  });
  const endDrag = (event) => {
    if (!drag || (event.pointerId !== undefined && event.pointerId !== drag.pointerId)) return;
    try { canvas.releasePointerCapture(drag.pointerId); } catch (error) { /* ignore */ }
    drag = null;
    canvas.classList.remove('is-dragging');
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  canvas.addEventListener('keydown', (event) => {
    if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      zoomCenter(1.5);
    } else if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      zoomCenter(1 / 1.5);
    } else if (event.key === '0') {
      event.preventDefault();
      reset();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      panBy(panStep(), 0);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      panBy(-panStep(), 0);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      panBy(0, panStep());
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      panBy(0, -panStep());
    }
  });

  const panel = canvas.closest('.preview-panel, .track-preview');
  const controls = panel && panel.querySelector('[data-preview-controls]');
  if (controls) {
    controls.addEventListener('click', (event) => {
      const target = event.target && typeof event.target.closest === 'function'
        ? event.target.closest('[data-zoom-action]')
        : null;
      if (!target || target.disabled) return;
      const action = target.dataset.zoomAction;
      if (action === 'in') zoomCenter(2);
      else if (action === 'out') zoomCenter(0.5);
      else if (action === 'reset') reset();
      else if (action === 'pan-left') panBy(panStep(), 0);
      else if (action === 'pan-right') panBy(-panStep(), 0);
      else if (action === 'pan-up') panBy(0, panStep());
      else if (action === 'pan-down') panBy(0, -panStep());
    });
  }
}

function bindPreviewZoom(canvas) {
  if (!canvas || canvas.dataset.zoomBound === '1') return;
  canvas.dataset.zoomBound = '1';
  if (canvas.hasAttribute('data-preview-map')) {
    bindMapZoom(canvas);
    return;
  }
  const panel = canvas.closest('.preview-panel');
  const controls = panel && panel.querySelector('[data-preview-controls]');
  let drag = null;

  const measure = () => {
    const rect = canvas.getBoundingClientRect();
    return {
      width: rect.width || canvas.clientWidth,
      height: rect.height || canvas.clientHeight
    };
  };
  const currentView = () => {
    const { width, height } = measure();
    return normalizePreviewView(previewViews.get(canvas), width, height);
  };
  const apply = (next) => {
    const { width, height } = measure();
    previewViews.set(canvas, normalizePreviewView(next, width, height));
    drawPreview(canvas);
  };
  const zoomAt = (factor, anchorX, anchorY) => {
    const { width, height } = measure();
    apply(zoomPreviewView(currentView(), factor, anchorX, anchorY, width, height));
  };
  const zoomCenter = (factor) => {
    const { width, height } = measure();
    zoomAt(factor, width / 2, height / 2);
  };
  const reset = () => {
    previewViews.set(canvas, { zoom: 1, panX: 0, panY: 0 });
    drawPreview(canvas);
  };

  canvas.addEventListener('wheel', (event) => {
    if (!previews.has(canvas)) return;
    event.preventDefault();
    const rect = canvas.getBoundingClientRect();
    zoomAt(event.deltaY < 0 ? 1.25 : 0.8, event.clientX - rect.left, event.clientY - rect.top);
  }, { passive: false });

  canvas.addEventListener('pointerdown', (event) => {
    if (!previews.has(canvas)) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const view = currentView();
    if (view.zoom <= 1) return;
    drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, view };
    try { canvas.setPointerCapture(event.pointerId); } catch (error) { /* ignore */ }
    canvas.classList.add('is-dragging');
    event.preventDefault();
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const { width, height } = measure();
    apply(panPreviewView(drag.view, event.clientX - drag.x, event.clientY - drag.y, width, height));
  });
  const endDrag = (event) => {
    if (!drag || (event.pointerId !== undefined && event.pointerId !== drag.pointerId)) return;
    try { canvas.releasePointerCapture(drag.pointerId); } catch (error) { /* ignore */ }
    drag = null;
    canvas.classList.remove('is-dragging');
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  canvas.addEventListener('keydown', (event) => {
    if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      zoomCenter(1.25);
    } else if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      zoomCenter(0.8);
    } else if (event.key === '0') {
      event.preventDefault();
      reset();
    }
  });

  if (controls) {
    controls.addEventListener('click', (event) => {
      const target = event.target && typeof event.target.closest === 'function'
        ? event.target.closest('[data-zoom-action]')
        : null;
      if (!target || target.disabled) return;
      if (target.dataset.zoomAction === 'in') zoomCenter(1.25);
      else if (target.dataset.zoomAction === 'out') zoomCenter(0.8);
      else if (target.dataset.zoomAction === 'reset') reset();
    });
  }
}

function bindTheme() {
  const toggle = $('#theme-toggle');
  if (!toggle) return;
  const media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  const apply = (theme, persist) => {
    document.documentElement.dataset.theme = theme;
    toggle.checked = theme === 'dark';
    if (persist) {
      try {
        window.localStorage.setItem(THEME_KEY, theme);
      } catch (error) {
        // Storage can be disabled; the in-memory choice still works.
      }
    }
    drawAllPreviews();
  };
  const saved = storedTheme();
  apply(saved === 'dark' || saved === 'light'
    ? saved
    : (media && media.matches ? 'dark' : 'light'), false);
  toggle.addEventListener('change', () => apply(toggle.checked ? 'dark' : 'light', true));
  if (media && typeof media.addEventListener === 'function') {
    media.addEventListener('change', () => {
      const value = storedTheme();
      if (value !== 'dark' && value !== 'light') apply(media.matches ? 'dark' : 'light', false);
    });
  }
}

function fillVersion() {
  $$('[data-version]').forEach((node) => {
    node.textContent = WEB_VERSION;
  });
}

function toast(message, isError = false) {
  const node = $('#toast');
  node.textContent = message;
  node.classList.toggle('is-error', isError);
  node.hidden = false;
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    node.hidden = true;
  }, 4200);
}

function setBusy(button, busy, busyText = 'Обработка…') {
  if (!button) return;
  if (busy) {
    if (button.dataset.busy !== '1') {
      button.dataset.originalText = button.textContent;
      button.dataset.busy = '1';
    }
    button.textContent = busyText;
    button.disabled = true;
  } else {
    if (button.dataset.busy === '1') button.textContent = button.dataset.originalText;
    delete button.dataset.originalText;
    delete button.dataset.busy;
    button.disabled = false;
  }
}

function readBytes(file) {
  return file.arrayBuffer().then((buffer) => new Uint8Array(buffer));
}

function setPreviewMeta(canvas, points, note = '') {
  const root = canvas && canvas.closest('.track-preview, .preview-panel');
  const meta = root && root.querySelector('.preview-meta');
  if (!meta) return;
  const text = previewInfoText(points);
  meta.textContent = text && note ? `${text} \u00b7 ${note}` : text;
  meta.hidden = !meta.textContent;
}

function formatTime(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return '—';
  return new Intl.DateTimeFormat('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  }).format(new Date(ms));
}

function fallbackName(name, suffix) {
  const dot = name.lastIndexOf('.');
  return `${dot > 0 ? name.slice(0, dot) : name}${suffix}.gpx`;
}

function makeCard(label, value) {
  const card = document.createElement('div');
  card.className = 'stat';
  const caption = document.createElement('span');
  caption.textContent = label;
  const text = document.createElement('strong');
  text.textContent = value;
  card.append(caption, text);
  return card;
}

function qualitySpeedValue(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—';
  return `${value.toFixed(1)}×`;
}

function showCards(target, cards, { warnings = [], note = null } = {}) {
  target.hidden = false;
  target.replaceChildren();

  const title = document.createElement('h3');
  title.textContent = 'Результат';
  target.append(title);

  if (cards.length) {
    const grid = document.createElement('div');
    grid.className = 'stat-grid';
    cards.forEach(([label, value]) => grid.append(makeCard(label, value)));
    target.append(grid);
  }

  if (note) {
    const clean = document.createElement('p');
    clean.className = 'hint';
    clean.textContent = note;
    target.append(clean);
  }

  warnings.forEach((text) => {
    const warning = document.createElement('p');
    warning.className = 'warning';
    warning.textContent = text;
    target.append(warning);
  });
}

function showError(target, error) {
  target.hidden = false;
  target.replaceChildren();
  const text = document.createElement('p');
  text.className = 'error-text';
  text.textContent = `Ошибка: ${error && error.message ? error.message : error}`;
  target.append(text);
}

function downloadText(text, name) {
  const blob = new Blob([text], { type: 'application/gpx+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadCanvas(canvas, name) {
  canvas.toBlob((blob) => {
    if (!blob) {
      toast('Не удалось сохранить изображение', true);
      return;
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, 'image/png');
}

function bindTabs() {
  $$('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      const name = tab.dataset.panel;
      $$('.tab').forEach((item) => {
        const active = item === tab;
        item.classList.toggle('is-active', active);
        item.setAttribute('aria-selected', String(active));
      });
      $$('.panel').forEach((panel) => {
        const active = panel.id === `panel-${name}`;
        panel.hidden = !active;
        panel.classList.toggle('is-active', active);
      });
      window.requestAnimationFrame(drawAllPreviews);
    });
  });
}

window.addEventListener('resize', drawAllPreviews);

function bindDialogs() {
  $$('[data-open]').forEach((button) => {
    button.addEventListener('click', () => {
      const dialog = $(`#${button.dataset.open}-dialog`);
      if (!dialog) return;
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    });
  });
}

function bindDrop(dropSelector, inputSelector, onFiles) {
  const drop = $(dropSelector);
  const input = $(inputSelector);
  if (!drop || !input) return;

  input.addEventListener('change', () => {
    onFiles(Array.from(input.files || []));
  });

  ['dragenter', 'dragover'].forEach((event) => {
    drop.addEventListener(event, (e) => {
      e.preventDefault();
      drop.classList.add('is-dragover');
    });
  });
  ['dragleave', 'drop'].forEach((event) => {
    drop.addEventListener(event, (e) => {
      e.preventDefault();
      drop.classList.remove('is-dragover');
    });
  });
  drop.addEventListener('drop', (e) => {
    const files = Array.from(e.dataTransfer?.files || []);
    if (!files.length) return;
    const transfer = new DataTransfer();
    files.forEach((file) => transfer.items.add(file));
    input.files = transfer.files;
    onFiles(files);
  });
}

function renderMergeList() {
  const list = $('#merge-list');
  hidePreviewPair('merge-preview');
  $$('canvas', list).forEach((canvas) => previews.delete(canvas));
  list.replaceChildren();
  state.files.merge.forEach((file, index) => {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = `${index + 1}. ${file.name}`;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Удалить файл ${file.name}`);
    remove.addEventListener('click', () => {
      state.files.merge.splice(index, 1);
      const transfer = new DataTransfer();
      state.files.merge.forEach((entry) => transfer.items.add(entry));
      $('#merge-files').files = transfer.files;
      $('#merge-names').textContent = state.files.merge.length
        ? state.files.merge.map((entry) => entry.name).join(', ')
        : 'Файлы не выбраны';
      renderMergeList();
    });
    const previewBox = document.createElement('div');
    previewBox.className = 'track-preview';
    previewBox.hidden = true;
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    const meta = document.createElement('span');
    meta.className = 'preview-meta';
    meta.hidden = true;
    previewBox.append(canvas, meta);
    item.append(label, remove, previewBox);
    list.append(item);
    void setFilePreview(canvas, file, false);
  });
}

function bindFileInputs() {
  bindDrop('#drop-original', '#original-file', (files) => {
    state.files.original = files[0] || null;
    $('#original-name').textContent = files[0]?.name || 'Файл не выбран';
    $('#drop-original').classList.toggle('has-file', Boolean(files[0]));
    hidePreviewPair('fix-preview');
    void setFilePreview($('[data-preview="original"]'), state.files.original, false);
  });

  bindDrop('#drop-reference', '#reference-file', (files) => {
    state.files.reference = files[0] || null;
    $('#reference-name').textContent = files[0]?.name || 'Файл не выбран';
    $('#drop-reference').classList.toggle('has-file', Boolean(files[0]));
    hidePreviewPair('fix-preview');
    void setFilePreview($('[data-preview="reference"]'), state.files.reference, true);
  });

  bindDrop('#drop-merge', '#merge-files', (files) => {
    state.files.merge = files.filter((file) => /\.(gpx|fit)$/i.test(file.name));
    $('#merge-names').textContent = state.files.merge.length
      ? state.files.merge.map((file) => file.name).join(', ')
      : 'Файлы не выбраны';
    renderMergeList();
  });

  bindDrop('#drop-photo-track', '#photo-track', (files) => {
    state.files.photoTrack = files[0] || null;
    state.photo.stats = null;
    $('#photo-track-name').textContent = files[0]?.name || 'Файл не выбран';
    $('#drop-photo-track').classList.toggle('has-file', Boolean(files[0]));
    void setFilePreview($('[data-preview="photo-track"]'), state.files.photoTrack, false);
    if (files[0]) void refreshPhotoMetrics();
  });

  bindDrop('#drop-photo-image', '#photo-image', (files) => {
    const file = files[0];
    state.files.photoImage = file || null;
    state.photo.image = null;
    if (state.photo.imageUrl) URL.revokeObjectURL(state.photo.imageUrl);
    state.photo.imageUrl = file ? URL.createObjectURL(file) : null;
    $('#photo-image-name').textContent = file?.name || 'Файл не выбран';
    $('#drop-photo-image').classList.toggle('has-file', Boolean(file));
    if (file) {
      void loadImage(state.photo.imageUrl)
        .then((image) => { state.photo.image = image; })
        .catch(() => toast('Не удалось прочитать фотографию', true));
    }
  });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Не удалось загрузить изображение'));
    image.src = src;
  });
}

const ROAD_SNAP_CONSENT_KEY = 'trackfix-road-snap-consent';
const ROAD_SNAP_PROXY_KEY = 'trackfix-road-snap-proxy';

function hasRoadSnapConsent() {
  try { return localStorage.getItem(ROAD_SNAP_CONSENT_KEY) === '1'; } catch { return false; }
}

function roadSnapProxyUrl() {
  try {
    const fromQuery = new URLSearchParams(window.location.search).get('snapProxy');
    if (fromQuery) return fromQuery;
    return localStorage.getItem(ROAD_SNAP_PROXY_KEY) || '';
  } catch {
    return '';
  }
}

function roadSnapErrorText(error) {
  switch (error && error.code) {
    case 'network': return 'Не удалось связаться с сервисом привязки к дорогам. Проверьте подключение к интернету и адрес прокси.';
    case 'timeout': return 'Сервис привязки к дорогам не ответил вовремя. Попробуйте повторить позже.';
    case 'rate_limited': return 'Сервис привязки к дорогам временно ограничил частоту запросов. Попробуйте через минуту.';
    case 'server_error': return 'Сервис привязки к дорогам временно недоступен. Попробуйте позже.';
    case 'bad_request': return 'Сервис привязки к дорогам отклонил запрос.';
    case 'not_enough_points': return 'В треке меньше двух точек с координатами — привязка к дорогам невозможна.';
    case 'invalid_input': return 'В треке нет точек для привязки к дорогам.';
    case 'cancelled': return 'Привязка к дорогам отменена.';
    default: return error && error.message ? error.message : 'Не удалось привязать трек к дорогам.';
  }
}

function rememberRoadSnapConsent() {
  try { localStorage.setItem(ROAD_SNAP_CONSENT_KEY, '1'); } catch { /* ignore */ }
}

async function confirmRoadSnapConsent() {
  if (hasRoadSnapConsent()) return true;
  const message = 'При привязке к дорогам упрощённые координаты трека будут отправлены на сервер TrackFix (хостинг Vercel) и в сервис картографирования valhalla.openstreetmap.de (FOSSGIS, Германия), чтобы сопоставить точки с дорогами OpenStreetMap. Сервисы могут сохранять запросы в технических логах.\n\nПродолжить?';
  const ok = typeof window.confirm === 'function' ? window.confirm(message) : true;
  if (ok) rememberRoadSnapConsent();
  return ok;
}

function syncRoadSnapUi() {
  const enabled = Boolean($('#snap-to-roads') && $('#snap-to-roads').checked);
  const options = $('#road-snap-options');
  if (options) options.hidden = !enabled;
  const refDrop = $('#drop-reference');
  if (refDrop) refDrop.classList.toggle('optional', enabled);
  const refName = $('#reference-name');
  if (refName && enabled && !state.files.reference) {
    refName.textContent = 'Не нужен при привязке к OSM';
  } else if (refName && !enabled && !state.files.reference) {
    refName.textContent = 'Файл не выбран';
  }
}

function bindRoadSnapUi() {
  const toggle = $('#snap-to-roads');
  if (!toggle) return;
  toggle.addEventListener('change', syncRoadSnapUi);
  syncRoadSnapUi();
}

function formatSnapWarning(code) {
  const map = {
    no_road_match: 'Сервис не нашёл подходящие дороги для этого трека. Координаты оставлены без изменений.',
    partial_road_match: 'Часть точек не удалось сопоставить с дорогой. Эти точки оставлены исходными.',
    points_still_off_road: 'Некоторые точки остались дальше допустимого отклонения от дороги.',
    road_service_unavailable: 'Сервис картографирования не обработал запросы для этого трека. Координаты оставлены без изменений.',
    rate_limited: 'Сервис картографирования временно ограничил частоту запросов. Попробуйте ещё раз чуть позже.',
    server_error: 'Сервис картографирования вернул ошибку. Исходный трек не изменён.',
    timeout: 'Сервис картографирования не ответил вовремя. Исходный трек не изменён.',
    network: 'Нет связи с сервисом картографирования. Исходный трек не изменён.',
    cancelled: 'Привязка к дорогам отменена.'
  };
  if (map[code]) return map[code];
  if (typeof code === 'string' && code.startsWith('chunk_') && code.includes('_failed')) {
    const reason = code.split(':')[1] || '';
    const reasonText = map[reason] ? ` (${map[reason].replace(/\.$/, '')})` : '';
    return `Часть трека не удалось привязать: ошибка сервиса на одном из фрагментов${reasonText}.`;
  }
  if (typeof code === 'string' && code.startsWith('chunk_') && code.includes('_partial')) {
    const reason = code.split(':')[1] || '';
    const reasonText = map[reason] ? ` (${map[reason].replace(/\.$/, '')})` : '';
    return `Часть трека привязана не полностью: на одном из фрагментов были ошибки сервиса${reasonText}.`;
  }
  return null;
}


function bindFix() {
  bindRoadSnapUi();
  const button = $('#fix-run');
  button.addEventListener('click', async () => {
    const original = state.files.original;
    const reference = state.files.reference;
    const snapEnabled = Boolean($('#snap-to-roads') && $('#snap-to-roads').checked);
    const resultNode = $('#fix-result');
    if (!original || (!reference && !snapEnabled)) {
      showError(resultNode, new Error(snapEnabled
        ? 'Выберите исходный трек.'
        : 'Выберите исходный трек и эталонный маршрут.'));
      return;
    }

    if (snapEnabled) {
      const consented = await confirmRoadSnapConsent();
      if (!consented) {
        showError(resultNode, new Error('Привязка к дорогам отменена: нужно согласие на передачу координат в сервис картографирования.'));
        return;
      }
    }

    const progressWrap = $('#fix-progress');
    const progressLabel = $('#fix-progress-label');
    const progressBar = $('#fix-progress-bar');
    const showProgress = (label, value = null) => {
      if (!progressWrap) return;
      progressWrap.hidden = false;
      if (progressLabel) progressLabel.textContent = label;
      if (progressBar && value !== null) {
        const pct = Math.max(0, Math.min(100, value));
        progressBar.style.width = pct + '%';
        progressBar.style.opacity = '';
        const track = progressBar.parentElement;
        if (track) track.setAttribute('aria-valuenow', String(Math.round(pct)));
      }
      if (progressBar && value === null) {
        progressBar.style.width = '100%';
        progressBar.style.opacity = '0.35';
        const track = progressBar.parentElement;
        if (track) track.setAttribute('aria-valuenow', '0');
      }
    };
    const hideProgress = () => {
      if (!progressWrap) return;
      progressWrap.hidden = true;
      if (progressBar) { progressBar.style.width = '0%'; progressBar.style.opacity = ''; }
      if (progressLabel) progressLabel.textContent = 'Обработка:';
    };

    setBusy(button, true, snapEnabled ? 'Привязка к дорогам...' : 'Обработка...');
    resultNode.hidden = true;
    hidePreviewPair('fix-preview');
    if (snapEnabled) {
      showProgress('Подготовка запроса к сервису дорог...', null);
    } else {
      hideProgress();
    }
    try {
      const { process, processRoadSnap } = await import('./js/core/fixengine.js?v=1.10.8');
      const { FIX_WARNINGS } = await import('./js/core/trackfixer.js?v=1.10.8');
      const originalBytes = await readBytes(original);
      const settings = {
        maxDeviationMeters: Math.max(1, Number($('#deviation').value) || 30),
        fillMissingElevation: $('#fill-elevation').checked,
        followReference: $('#follow-reference').checked,
        detectPauses: $('#detect-pauses').checked,
        repairAutoPause: Boolean($('#repair-autopause') && $('#repair-autopause').checked),
        maxSpeedMetersPerSecond: 60,
        roadSnapMaxDeviationMeters: Math.max(0, Number($('#road-snap-deviation') ? $('#road-snap-deviation').value : 10) || 0),
        roadSnapProfile: $('#road-snap-profile') ? $('#road-snap-profile').value : 'auto',
        roadSnapReplaceAll: false
      };

      let result;
      if (snapEnabled) {
        result = await processRoadSnap(originalBytes, original.name, settings, {
          proxyUrl: roadSnapProxyUrl() || undefined,
          onProgress: ({ chunkIndex, chunkCount, points }) => {
            const total = Math.max(1, Number(chunkCount) || 1);
            const done = Math.min(total, (Number(chunkIndex) || 0) + 1);
            const pct = (done / total) * 100;
            const pts = Number(points) || 0;
            showProgress(`Привязка к дорогам: фрагмент ${done} из ${total}${pts ? ` (${pts} точек)` : ''}`, pct);
            setBusy(button, true, `Привязка: ${done}/${total}`);
          }
        });
      } else {
        const referenceBytes = await readBytes(reference);
        result = await process(originalBytes, original.name, referenceBytes, reference.name, settings);
      }

      state.fix.output = result.outputText;
      state.fix.name = result.suggestedName || fallbackName(original.name, '_fixed');
      $('#fix-download').disabled = false;

      const stats = result.stats || {};
      const cards = [];
      if (snapEnabled) {
        cards.push(['Исправление точек', 'Дороги OSM (FOSSGIS / OSRM match)']);
        const profileLabels = { pedestrian: 'Пешком / тропинки', bicycle: 'Велосипед', auto: 'Авто' };
        cards.push(['Профиль', profileLabels[result.roadSnapProfile] || result.roadSnapProfile || 'Авто']);
      }
      cards.push(['Эталон', formatDistance(result.referenceLengthMeters)]);
      if (result.snap) {
        cards.push(['Привязанных точек', `${result.snap.matchedCount || 0} из ${result.snap.considered || 0}`]);
        cards.push(['Отклонение до', `ср. ${formatDistance(result.snap.averageDeviationBefore || 0)} / макс. ${formatDistance(result.snap.maxDeviationBefore || 0)}`]);
        cards.push(['Отклонение после', `ср. ${formatDistance(result.snap.averageDeviationAfter || 0)} / макс. ${formatDistance(result.snap.maxDeviationAfter || 0)}`]);
      }
      if (stats.reconstructedCoordinates > 0) {
        cards.push(['Восстановлено из эталона', `${stats.reconstructedCoordinates}`]);
      }
      if (stats.insertedPoints > 0) {
        cards.push(['Добавлено точек в длинных разрывах', `${stats.insertedPoints}`]);
      }
      if (stats.fixedCoordinates > 0 || stats.missingCoordinates > 0 || (Number(result.correctionDurationSeconds) || 0) > 0) {
        cards.push(['Исправлено:', `${formatDuration(result.correctionDurationSeconds || 0)} ${formatDistance(result.correctionDistanceMeters || 0)}`]);
      }
      if (stats.frozenCoordinates > 0) {
        cards.push(['Восстановлено после потери GPS', `${stats.frozenCoordinates} точек / ${stats.frozenRuns || 0} участков`]);
      }
      if (stats.filledElevations > 0) {
        cards.push(['Заполнено высот', `${stats.filledElevations}`]);
      }
      if (stats.pausePointsExcluded > 0) {
        cards.push(['Исключено точек паузы', `${stats.pausePointsExcluded} (${formatDuration(Number(stats.pauseSecondsExcluded) || 0)})`]);
      }
      if (stats.unresolvedPoints > 0) {
        cards.push(['Не удалось исправить точек', `${stats.unresolvedPoints}`]);
      }
      if (result.qualityBefore && result.qualityAfter) {
        cards.push(['Скачок скорости', `${qualitySpeedValue(result.qualityBefore.maxSpeedRatio)} → ${qualitySpeedValue(result.qualityAfter.maxSpeedRatio)}`]);
      }
      if (stats.maxDeviationAfter > 0 || stats.maxDeviationAfterCapped) {
        cards.push(['Максимальное отклонение от эталона', stats.maxDeviationAfterCapped ? `более ${formatDistance(300)}` : formatDistance(stats.maxDeviationAfter)]);
      }

      const names = FIX_WARNINGS || {};
      const warningList = Array.from(result.warnings || []);
      const chunkFailCount = warningList.filter((w) => typeof w === 'string' && w.startsWith('chunk_') && w.includes('_failed')).length;
      const warnings = [];
      const seen = new Set();
      for (const warning of warningList) {
        const key = typeof warning === 'string' ? warning : '';
        let text = formatSnapWarning(key) || FIX_WARNING_TEXT[key] || names[key] || `Предупреждение: ${key}`;
        if (key.startsWith('chunk_') && key.includes('_failed')) {
          if (seen.has('chunk_failed')) continue;
          seen.add('chunk_failed');
          if (chunkFailCount > 1) text = `Часть трека не удалось привязать: ошибки сервиса на ${chunkFailCount} фрагментах.`;
        }
        if (seen.has(text)) continue;
        seen.add(text);
        warnings.push(text);
      }
      const clean = stats.fixedCoordinates === 0 && stats.unresolvedPoints === 0 && !(result.snap && result.snap.changedCount > 0)
        ? FIX_WARNING_TEXT.NOTHING_TO_FIX
        : null;

      showCards(resultNode, cards, { warnings, note: clean });
      void Promise.all([
        previewPointsFromFile(original, false),
        previewPointsFromText(state.fix.output, state.fix.name)
      ]).then(([before, after]) => {
        const pauseSeconds = Number(stats.pauseSecondsExcluded) || 0;
        let note = '';
        if (pauseSeconds > 0 && after.length) {
          const times = after.map((point) => point.timeMs).filter((time) => Number.isFinite(time));
          if (times.length) {
            const elapsed = Math.floor((times[times.length - 1] - times[0]) / 1000);
            note = `без пауз ${formatDuration(Math.max(0, elapsed - pauseSeconds))}`;
          }
        }
        showPreviewPair('fix-preview', before, after, note, {
          roadPoints: result && Array.isArray(result.roadPaths) ? result.roadPaths : []
        });
      }).catch(() => hidePreviewPair('fix-preview'));
      toast(snapEnabled ? 'Трек привязан к дорогам' : 'Трек исправлен');
    } catch (error) {
      const shown = snapEnabled && error && error.name === 'RoadSnapError'
        ? new Error(roadSnapErrorText(error))
        : error;
      showError(resultNode, shown);
      toast(snapEnabled ? 'Не удалось привязать трек к дорогам' : 'Не удалось исправить трек', true);
    } finally {
      hideProgress();
      setBusy(button, false);
    }
  });

  $('#fix-download').addEventListener('click', () => {
    if (state.fix.output) downloadText(state.fix.output, state.fix.name);
  });
}


function bindMerge() {
  const button = $('#merge-run');
  button.addEventListener('click', async () => {
    const resultNode = $('#merge-result');
    if (state.files.merge.length < 2) {
      showError(resultNode, new Error('Добавьте минимум два файла.'));
      return;
    }

    setBusy(button, true, 'Объединение…');
    resultNode.hidden = true;
    hidePreviewPair('merge-preview');
    try {
      const { merge } = await import('./js/core/merge.js');
      const items = await Promise.all(state.files.merge.map(async (file) => ({
        name: file.name,
        bytes: await readBytes(file)
      })));
      const result = await merge(items);

      state.merge.output = result.outputText;
      state.merge.name = result.suggestedName || 'trackfix_merged.gpx';
      $('#merge-download').disabled = false;

      const cards = [
        ['Объединено файлов', `${result.contributedSources} из ${result.inputSourceCount}`],
        ['Точек в результате', `${result.totalPoints}`],
        ['Сегментов в результате', `${result.segmentCount}`],
        ['Удалено пересекающихся точек', `${result.trimmedPoints}`],
        ['Период', `${formatTime(result.startTimeMs)} — ${formatTime(result.endTimeMs)}`],
        ['Дистанция', formatDistance(result.distanceMeters)]
      ];
      const warnings = [];
      if (result.skippedSources?.length) {
        warnings.push(`Полностью перекрыты по времени и пропущены: ${result.skippedSources.join(', ')}.`);
      }
      if (result.contributedSources === 1) {
        warnings.push('После обрезки пересечений остался только один файл. Проверьте порядок и время треков.');
      }

      showCards(resultNode, cards, { warnings });
      void previewPointsFromText(state.merge.output, state.merge.name)
        .then((after) => showSinglePreview('merge-preview', after))
        .catch(() => hidePreviewPair('merge-preview'));
      toast('Треки объединены');
    } catch (error) {
      showError(resultNode, error);
      toast('Не удалось объединить треки', true);
    } finally {
      setBusy(button, false);
    }
  });

  $('#merge-download').addEventListener('click', () => {
    if (state.merge.output) downloadText(state.merge.output, state.merge.name);
  });
}

async function refreshPhotoMetrics() {
  const file = state.files.photoTrack;
  if (!file) return;
  try {
    const { parseTrack } = await import('./js/core/fixengine.js?v=1.10.8');
    const { calculateStats, supports } = await import('./js/core/activity.js');
    const bytes = await readBytes(file);
    const parsed = parseTrack(bytes, file.name);
    const stats = calculateStats(parsed);
    state.photo.stats = stats;
    $$('.metrics input[type="checkbox"]').forEach((box) => {
      const available = supports(stats, box.value);
      box.disabled = !available;
      box.closest('.check')?.classList.toggle('is-disabled', !available);
      if (!available) box.checked = false;
    });
  } catch (error) {
    state.photo.stats = null;
    toast('Не удалось прочитать трек тренировки', true);
  }
}

function bindPhoto() {
  const button = $('#photo-render');
  const iconSelect = $('#photo-icon');
  const customWrap = $('#photo-custom-wrap');

  iconSelect.addEventListener('change', () => {
    customWrap.hidden = iconSelect.value !== 'text';
  });

  button.addEventListener('click', async () => {
    const preview = $('#photo-preview');
    if (!state.files.photoTrack) {
      preview.hidden = false;
      showError(preview, new Error('Сначала выберите трек тренировки.'));
      return;
    }
    if (!state.photo.image) {
      preview.hidden = false;
      showError(preview, new Error('Сначала выберите фотографию.'));
      return;
    }
    const metrics = $$('.metrics input[type="checkbox"]:checked').map((box) => box.value);
    if (!metrics.length) {
      preview.hidden = false;
      showError(preview, new Error('Выберите хотя бы один показатель.'));
      return;
    }

    setBusy(button, true, 'Создание изображения…');
    preview.hidden = true;
    try {
      await refreshPhotoMetrics();
      if (!state.photo.stats) throw new Error('Не удалось прочитать трек тренировки');

      const { renderPhotoCard } = await import('./js/photo.js');
      const { formatMetric } = await import('./js/core/activity.js');

      let typeIcon;
      if (iconSelect.value === 'text') {
        typeIcon = $('#photo-custom').value.trim() || 'ТРЕНИРОВКА';
      } else {
        typeIcon = await loadImage(`assets/ic_activity_${iconSelect.value}.png`);
      }
      const logo = $('#photo-logo').checked ? await loadImage('assets/kr_logo.jpg') : null;

      const canvas = renderPhotoCard({
        image: state.photo.image,
        stats: state.photo.stats,
        metrics,
        typeIcon,
        logo
      });

      state.photo.canvas = canvas;
      canvas.id = 'photo-canvas';
      preview.replaceChildren();
      const summary = document.createElement('div');
      summary.className = 'metric-summary';
      metrics.forEach((metric) => {
        const chip = document.createElement('span');
        chip.textContent = formatMetric(metric, state.photo.stats);
        summary.append(chip);
      });
      preview.append(summary, canvas);
      preview.hidden = false;
      $('#photo-download').disabled = false;
      toast('Карточка готова');
    } catch (error) {
      preview.hidden = false;
      showError(preview, error);
      toast('Не удалось создать изображение', true);
    } finally {
      setBusy(button, false);
    }
  });

  $('#photo-download').addEventListener('click', () => {
    if (!state.photo.canvas) return;
    downloadCanvas(state.photo.canvas, `trackfix_${Date.now()}.png`);
  });
}

fillVersion();
bindTheme();
bindTabs();
bindDialogs();
bindBugReport();
bindFileInputs();
$$('canvas[data-preview-zoom]').forEach(bindPreviewZoom);
bindFix();
bindMerge();
bindPhoto();
