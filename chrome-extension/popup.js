const state = {
  tab: null
};

const MAX_FULL_PAGE_TILES = 80;

const els = {};

document.addEventListener('DOMContentLoaded', init);

async function init() {
  els.tabMeta = document.getElementById('tabMeta');
  els.status = document.getElementById('status');
  els.captureButton = document.getElementById('captureButton');
  els.includeEditable = document.getElementById('includeEditable');
  els.captureMode = document.querySelectorAll('input[name="captureMode"]');

  els.captureButton.addEventListener('click', createH2DFromCurrentTab);

  try {
    state.tab = await getCurrentTab();
    els.tabMeta.textContent = tabLabel(state.tab);
  } catch (error) {
    setStatus(error.message || String(error), true);
    els.captureButton.disabled = true;
  }
}

async function createH2DFromCurrentTab() {
  const tab = state.tab || await getCurrentTab();
  if (!tab || typeof tab.id !== 'number') {
    setStatus('No active browser tab was found.', true);
    return;
  }

  els.captureButton.disabled = true;
  const mode = selectedCaptureMode();
  setStatus(mode === 'full' ? 'Capturing full scroll page' : 'Capturing visible viewport');

  try {
    const capture = mode === 'full'
      ? await captureFullPage(tab)
      : await captureViewport(tab);
    const pageData = capture.pageData;
    const viewport = capture.viewport;
    const includeEditable = Boolean(els.includeEditable.checked);
    const layers = includeEditable && pageData.layers ? pageData.layers : [];
    const fileBaseName = safeFileName(pageData.title || tab.title || 'browser-capture');

    const packageData = {
      format: 'h2d',
      version: 2,
      kind: 'html',
      name: fileBaseName,
      createdAt: new Date().toISOString(),
      source: {
        title: pageData.title || tab.title || '',
        url: pageData.url || tab.url || '',
        capture: capture.source,
        devicePixelRatio: pageData.devicePixelRatio || window.devicePixelRatio || 1
      },
      viewport: viewport,
      preview: capture.preview,
      editable: {
        width: viewport.width,
        height: viewport.height,
        background: pageData.background || whiteColor(),
        layers: layers
      },
      diagnostics: {
        warnings: pageData.warnings || [],
        notes: pageData.notes || []
      }
    };

    await downloadH2D(packageData, fileBaseName + '.h2d');
    setStatus(`Created ${fileBaseName}.h2d (${capture.label}) with ${layers.length} editable layers`);
  } catch (error) {
    setStatus(readableCaptureError(error), true);
  } finally {
    els.captureButton.disabled = false;
  }
}

function getCurrentTab() {
  return new Promise((resolve, reject) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }
      if (!tabs || !tabs.length) {
        reject(new Error('No active tab is available.'));
        return;
      }
      resolve(tabs[0]);
    });
  });
}

async function captureViewport(tab) {
  const pageData = await collectPageData(tab.id, {
    mode: 'visible'
  });
  const screenshotDataUrl = await captureVisibleTab(tab.windowId);
  const previewSize = await imageSizeFromDataUrl(screenshotDataUrl);
  const viewport = normalizeViewport(pageData.viewport, previewSize);

  return {
    source: 'chrome-extension-visible-viewport',
    label: `${viewport.width} x ${viewport.height} viewport`,
    viewport: viewport,
    pageData: pageData,
    preview: {
      mimeType: 'image/png',
      width: viewport.width,
      height: viewport.height,
      pixelWidth: previewSize.width,
      pixelHeight: previewSize.height,
      data: dataUrlToBase64(screenshotDataUrl)
    }
  };
}

async function captureFullPage(tab) {
  let metrics = null;

  try {
    metrics = await runScript(tab.id, prepareFullPageCapture);
    const rows = buildFullPageRows(metrics);
    const tiles = [];

    if (rows.length > MAX_FULL_PAGE_TILES) {
      throw new Error(`This page needs ${rows.length} captures. Resize the browser taller or capture a shorter page section.`);
    }

    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      setStatus(`Capturing full page ${index + 1} of ${rows.length}`);
      await runScript(tab.id, scrollToForCapture, [0, row.scrollY]);
      await delay(220);
      const screenshotDataUrl = await captureVisibleTab(tab.windowId);
      const tile = await cropScreenshotTile(screenshotDataUrl, row, metrics);
      tiles.push(tile);
    }

    const pageData = await collectPageData(tab.id, {
      mode: 'full',
      viewportWidth: metrics.captureWidth,
      pageHeight: metrics.pageHeight
    });
    const viewport = {
      width: metrics.captureWidth,
      height: metrics.pageHeight
    };

    if (metrics.documentWidth > metrics.captureWidth + 2) {
      pageData.warnings = pageData.warnings || [];
      pageData.warnings.push('Horizontal overflow exists; full-page capture used the current browser width.');
    }

    return {
      source: 'chrome-extension-full-page',
      label: `${viewport.width} x ${viewport.height} full page, ${tiles.length} tiles`,
      viewport: viewport,
      pageData: pageData,
      preview: {
        mimeType: 'image/png',
        width: viewport.width,
        height: viewport.height,
        pixelRatio: metrics.devicePixelRatio,
        tiled: true,
        tiles: tiles
      }
    };
  } finally {
    if (tab && typeof tab.id === 'number') {
      try {
        await runScript(tab.id, restoreFullPageCapture);
      } catch (error) {
        // The page may have navigated during capture. The H2D export can still report the original error.
      }
    }
  }
}

function buildFullPageRows(metrics) {
  const rows = [];
  const viewportHeight = Math.max(1, Math.round(metrics.viewportHeight || 1));
  const pageHeight = Math.max(1, Math.round(metrics.pageHeight || viewportHeight));
  const maxScrollY = Math.max(0, pageHeight - viewportHeight);

  for (let y = 0; y < pageHeight; y += viewportHeight) {
    const remaining = pageHeight - y;
    const isLast = remaining <= viewportHeight;
    const scrollY = isLast ? maxScrollY : y;
    rows.push({
      y: y,
      scrollY: scrollY,
      sliceTop: Math.max(0, y - scrollY),
      sliceHeight: Math.min(viewportHeight, remaining)
    });
  }

  return rows;
}

async function cropScreenshotTile(dataUrl, row, metrics) {
  const image = await loadImage(dataUrl);
  const scaleX = image.naturalWidth / Math.max(1, metrics.viewportWidth);
  const scaleY = image.naturalHeight / Math.max(1, metrics.viewportHeight);
  const sourceX = 0;
  const sourceY = Math.max(0, Math.round(row.sliceTop * scaleY));
  const sourceWidth = Math.min(image.naturalWidth, Math.max(1, Math.round(metrics.captureWidth * scaleX)));
  const sourceHeight = Math.min(
    image.naturalHeight - sourceY,
    Math.max(1, Math.round(row.sliceHeight * scaleY))
  );
  const canvas = document.createElement('canvas');
  canvas.width = sourceWidth;
  canvas.height = sourceHeight;
  const context = canvas.getContext('2d');
  context.drawImage(
    image,
    sourceX,
    sourceY,
    sourceWidth,
    sourceHeight,
    0,
    0,
    sourceWidth,
    sourceHeight
  );
  const tileDataUrl = canvas.toDataURL('image/png');

  return {
    mimeType: 'image/png',
    x: 0,
    y: row.y,
    width: metrics.captureWidth,
    height: row.sliceHeight,
    pixelWidth: sourceWidth,
    pixelHeight: sourceHeight,
    data: dataUrlToBase64(tileDataUrl)
  };
}

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Could not load a captured page tile.'));
    image.src = dataUrl;
  });
}

function collectPageData(tabId, options) {
  return runScript(tabId, collectVisiblePageData, [options || {}]);
}

function runScript(tabId, func, args) {
  return new Promise((resolve, reject) => {
    chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: func,
      args: args || []
    }, (results) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }
      if (!results || !results.length || !results[0].result) {
        reject(new Error('Could not read the current page.'));
        return;
      }
      resolve(results[0].result);
    });
  });
}

function captureVisibleTab(windowId) {
  return new Promise((resolve, reject) => {
    chrome.tabs.captureVisibleTab(windowId, { format: 'png' }, (dataUrl) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }
      if (!dataUrl) {
        reject(new Error('Chrome did not return a screenshot.'));
        return;
      }
      resolve(dataUrl);
    });
  });
}

function downloadH2D(packageData, filename) {
  return new Promise((resolve, reject) => {
    const blob = new Blob([JSON.stringify(packageData, null, 2)], {
      type: 'application/json'
    });
    const url = URL.createObjectURL(blob);

    chrome.downloads.download({
      url: url,
      filename: filename,
      saveAs: true,
      conflictAction: 'uniquify'
    }, (downloadId) => {
      const error = chrome.runtime.lastError;
      window.setTimeout(() => URL.revokeObjectURL(url), 30000);
      if (error) {
        reject(new Error(error.message));
        return;
      }
      if (!downloadId) {
        reject(new Error('The H2D download was cancelled.'));
        return;
      }
      resolve(downloadId);
    });
  });
}

function imageSizeFromDataUrl(dataUrl) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve({
      width: image.naturalWidth || image.width || 1,
      height: image.naturalHeight || image.height || 1
    });
    image.onerror = () => reject(new Error('Could not measure the captured preview.'));
    image.src = dataUrl;
  });
}

function selectedCaptureMode() {
  const checked = document.querySelector('input[name="captureMode"]:checked');
  return checked && checked.value === 'viewport' ? 'viewport' : 'full';
}

function normalizeViewport(viewport, previewSize) {
  const width = Math.max(1, Math.round(Number(viewport && viewport.width) || previewSize.width || 1440));
  const height = Math.max(1, Math.round(Number(viewport && viewport.height) || previewSize.height || 900));
  return { width: width, height: height };
}

function dataUrlToBase64(dataUrl) {
  const commaIndex = String(dataUrl || '').indexOf(',');
  return commaIndex === -1 ? '' : dataUrl.slice(commaIndex + 1);
}

function safeFileName(value) {
  const cleaned = String(value || 'browser-capture')
    .trim()
    .replace(/\.[a-z0-9]{1,8}$/i, '')
    .replace(/[^a-z0-9._-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return cleaned || 'browser-capture';
}

function tabLabel(tab) {
  if (!tab) {
    return 'Current tab';
  }
  try {
    const url = new URL(tab.url || '');
    return `${tab.title || url.hostname} - ${url.hostname}`;
  } catch (error) {
    return tab.title || 'Current tab';
  }
}

function readableCaptureError(error) {
  const message = error && error.message ? error.message : String(error);
  if (/Cannot access|chrome:\/\/|extensions gallery|restricted/i.test(message)) {
    return 'Chrome will not allow capture on this page. Open your frontend page in a normal tab and try again.';
  }
  if (/file:\/\//i.test(message)) {
    return 'For local files, enable file URL access for this extension or run the frontend on localhost.';
  }
  return message;
}

function setStatus(message, isError) {
  els.status.textContent = message;
  els.status.classList.toggle('error', Boolean(isError));
}

function whiteColor() {
  return { r: 1, g: 1, b: 1, a: 1 };
}

function delay(ms) {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function prepareFullPageCapture() {
  restoreDomState();

  const doc = document.documentElement;
  const scrollX = Math.round(window.scrollX || window.pageXOffset || 0);
  const scrollY = Math.round(window.scrollY || window.pageYOffset || 0);
  doc.setAttribute('data-h2d-capture-scroll-x', String(scrollX));
  doc.setAttribute('data-h2d-capture-scroll-y', String(scrollY));
  window.__H2D_FULL_PAGE_CAPTURE__ = { active: true };
  window.scrollTo(0, 0);

  const styleElement = document.createElement('style');
  styleElement.setAttribute('data-h2d-full-page-capture', 'true');
  styleElement.textContent = 'html, body, * { scroll-behavior: auto !important; }';
  (document.head || document.documentElement).appendChild(styleElement);

  const elements = document.querySelectorAll('*');
  for (let index = 0; index < elements.length; index += 1) {
    const element = elements[index];
    const style = window.getComputedStyle(element);
    const position = style.position;
    if (position !== 'fixed' && position !== 'sticky') {
      continue;
    }

    const rect = element.getBoundingClientRect();
    const originalStyle = element.getAttribute('style');
    element.setAttribute('data-h2d-capture-touched', 'true');
    if (originalStyle === null || originalStyle === undefined) {
      element.setAttribute('data-h2d-capture-style-missing', 'true');
    } else {
      element.setAttribute('data-h2d-capture-style', originalStyle);
    }

    if (position === 'fixed') {
      element.style.setProperty('position', 'absolute', 'important');
      element.style.setProperty('top', Math.round(rect.top + window.scrollY) + 'px', 'important');
      element.style.setProperty('left', Math.round(rect.left + window.scrollX) + 'px', 'important');
      element.style.setProperty('width', Math.max(1, Math.round(rect.width)) + 'px', 'important');
      element.style.setProperty('height', Math.max(1, Math.round(rect.height)) + 'px', 'important');
      element.style.setProperty('right', 'auto', 'important');
      element.style.setProperty('bottom', 'auto', 'important');
    } else {
      element.style.setProperty('position', 'relative', 'important');
      element.style.setProperty('top', 'auto', 'important');
    }
  }

  return captureMetrics();

  function restoreDomState() {
    const touched = document.querySelectorAll('[data-h2d-capture-touched="true"]');
    for (let index = touched.length - 1; index >= 0; index -= 1) {
      const element = touched[index];
      if (element.getAttribute('data-h2d-capture-style-missing') === 'true') {
        element.removeAttribute('style');
      } else {
        element.setAttribute('style', element.getAttribute('data-h2d-capture-style') || '');
      }
      element.removeAttribute('data-h2d-capture-touched');
      element.removeAttribute('data-h2d-capture-style');
      element.removeAttribute('data-h2d-capture-style-missing');
    }

    const styleElements = document.querySelectorAll('style[data-h2d-full-page-capture="true"]');
    for (let index = 0; index < styleElements.length; index += 1) {
      styleElements[index].parentNode.removeChild(styleElements[index]);
    }
  }

  function captureMetrics() {
    const doc = document.documentElement;
    const body = document.body;
    const viewportWidth = Math.max(1, Math.round(window.innerWidth || doc.clientWidth || 1440));
    const viewportHeight = Math.max(1, Math.round(window.innerHeight || doc.clientHeight || 900));
    const documentWidth = Math.max(
      viewportWidth,
      Math.round(doc.scrollWidth || 0),
      body ? Math.round(body.scrollWidth || 0) : 0,
      Math.round(doc.offsetWidth || 0),
      body ? Math.round(body.offsetWidth || 0) : 0
    );
    const pageHeight = Math.max(
      viewportHeight,
      Math.round(doc.scrollHeight || 0),
      body ? Math.round(body.scrollHeight || 0) : 0,
      Math.round(doc.offsetHeight || 0),
      body ? Math.round(body.offsetHeight || 0) : 0
    );

    return {
      viewportWidth: viewportWidth,
      viewportHeight: viewportHeight,
      captureWidth: viewportWidth,
      documentWidth: documentWidth,
      pageHeight: pageHeight,
      devicePixelRatio: window.devicePixelRatio || 1
    };
  }
}

function scrollToForCapture(x, y) {
  window.scrollTo(Math.max(0, Math.round(x || 0)), Math.max(0, Math.round(y || 0)));
  return {
    x: Math.round(window.scrollX || window.pageXOffset || 0),
    y: Math.round(window.scrollY || window.pageYOffset || 0)
  };
}

function restoreFullPageCapture() {
  const doc = document.documentElement;
  const scrollX = Number(doc.getAttribute('data-h2d-capture-scroll-x') || 0);
  const scrollY = Number(doc.getAttribute('data-h2d-capture-scroll-y') || 0);
  const touched = document.querySelectorAll('[data-h2d-capture-touched="true"]');

  for (let index = touched.length - 1; index >= 0; index -= 1) {
    const element = touched[index];
    if (element.getAttribute('data-h2d-capture-style-missing') === 'true') {
      element.removeAttribute('style');
    } else {
      element.setAttribute('style', element.getAttribute('data-h2d-capture-style') || '');
    }
    element.removeAttribute('data-h2d-capture-touched');
    element.removeAttribute('data-h2d-capture-style');
    element.removeAttribute('data-h2d-capture-style-missing');
  }

  const styleElements = document.querySelectorAll('style[data-h2d-full-page-capture="true"]');
  for (let index = 0; index < styleElements.length; index += 1) {
    styleElements[index].parentNode.removeChild(styleElements[index]);
  }

  doc.removeAttribute('data-h2d-capture-scroll-x');
  doc.removeAttribute('data-h2d-capture-scroll-y');
  window.scrollTo(Number.isFinite(scrollX) ? scrollX : 0, Number.isFinite(scrollY) ? scrollY : 0);
  window.__H2D_FULL_PAGE_CAPTURE__ = { active: false };
  return true;
}

function collectVisiblePageData(options) {
  options = options || {};
  const MAX_LAYERS = 1400;
  const MAX_TEXT_LENGTH = 1200;
  const skippedTags = {
    SCRIPT: true,
    STYLE: true,
    META: true,
    LINK: true,
    TITLE: true,
    HEAD: true,
    NOSCRIPT: true,
    TEMPLATE: true
  };
  const isFullPage = options.mode === 'full';
  const metrics = isFullPage ? localFullPageMetrics() : null;
  const viewport = isFullPage
    ? {
        width: Math.max(1, Math.round(options.viewportWidth || metrics.captureWidth || window.innerWidth || 1440)),
        height: Math.max(1, Math.round(options.pageHeight || metrics.pageHeight || window.innerHeight || 900))
      }
    : {
        width: Math.max(1, Math.round(window.innerWidth || document.documentElement.clientWidth || 1440)),
        height: Math.max(1, Math.round(window.innerHeight || document.documentElement.clientHeight || 900))
      };
  const layers = [];
  const warnings = [];
  const notes = [];
  const counters = {
    remoteImages: 0,
    remoteBackgrounds: 0,
    gradients: 0
  };

  const root = document.body || document.documentElement;
  const background = pageBackground();
  collectElementLayers();
  collectTextLayers();

  if (layers.length >= MAX_LAYERS) {
    warnings.push('Editable layer collection reached the extension limit; the pixel preview is still complete.');
  }
  if (counters.remoteImages || counters.remoteBackgrounds) {
    notes.push('Remote images are preserved in the pixel preview, but only data URL images become editable image layers.');
  }
  if (counters.gradients) {
    notes.push('Gradient backgrounds are preserved in the pixel preview.');
  }

  return {
    title: document.title || location.hostname || 'browser-capture',
    url: location.href,
    viewport: viewport,
    devicePixelRatio: window.devicePixelRatio || 1,
    scroll: {
      x: Math.round(window.scrollX || window.pageXOffset || 0),
      y: Math.round(window.scrollY || window.pageYOffset || 0)
    },
    background: background,
    layers: layers,
    warnings: warnings,
    notes: notes
  };

  function collectElementLayers() {
    const elements = root ? root.querySelectorAll('*') : [];
    for (let index = 0; index < elements.length; index += 1) {
      if (layers.length >= MAX_LAYERS) {
        return;
      }

      const element = elements[index];
      if (!element || skippedTags[element.tagName]) {
        continue;
      }

      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      if (!isVisible(style, rect)) {
        continue;
      }

      const bounds = rectToBounds(rect);
      if (!bounds) {
        continue;
      }

      if (isInlineSvg(element)) {
        addLayer({
          kind: 'svg',
          name: layerName(element, 'SVG'),
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
          opacity: opacityFromStyle(style),
          svg: new XMLSerializer().serializeToString(element)
        });
        continue;
      }

      if (element instanceof HTMLImageElement) {
        addImageElementLayer(element, style, bounds);
      }

      const bgImage = style.backgroundImage || '';
      if (/gradient\(/i.test(bgImage)) {
        counters.gradients += 1;
      }

      const dataBackground = dataImageFromCss(bgImage);
      if (dataBackground) {
        addDataImageLayer(dataBackground, bounds, layerName(element, 'Background Image'), style, radiusFromStyle(style));
      } else if (/url\(/i.test(bgImage)) {
        counters.remoteBackgrounds += 1;
      }

      const fill = colorFromCss(style.backgroundColor);
      if (fill && fill.a > 0.01 && !isDocumentShell(element)) {
        addLayer({
          kind: 'rect',
          name: layerName(element, 'Element'),
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
          opacity: opacityFromStyle(style),
          fill: fill,
          radius: radiusFromStyle(style)
        });
      }

      addBorderLayers(element, style, bounds);
    }
  }

  function collectTextLayers() {
    if (!root) {
      return;
    }

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function(node) {
        if (layers.length >= MAX_LAYERS) {
          return NodeFilter.FILTER_REJECT;
        }
        if (!node || !node.nodeValue || !node.nodeValue.trim()) {
          return NodeFilter.FILTER_REJECT;
        }
        const parent = node.parentElement;
        if (!parent || skippedTags[parent.tagName]) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    while (layers.length < MAX_LAYERS) {
      const node = walker.nextNode();
      if (!node) {
        break;
      }
      addTextNodeLayer(node);
    }
  }

  function addTextNodeLayer(textNode) {
    const parent = textNode.parentElement;
    if (!parent) {
      return;
    }

    const style = window.getComputedStyle(parent);
    if (!isTextStyleVisible(style)) {
      return;
    }

    const text = textNode.nodeValue.replace(/\s+/g, ' ').trim();
    if (!text) {
      return;
    }

    const range = document.createRange();
    range.selectNodeContents(textNode);
    const rect = range.getBoundingClientRect();
    if (typeof range.detach === 'function') {
      range.detach();
    }
    if (!isVisible(style, rect)) {
      return;
    }

    const bounds = rectToBounds(rect);
    if (!bounds) {
      return;
    }

    const fill = colorFromCss(style.color) || { r: 0, g: 0, b: 0, a: 1 };
    const fontSize = cssNumber(style.fontSize, 16);
    const lineHeight = style.lineHeight === 'normal'
      ? Math.round(fontSize * 1.2)
      : cssNumber(style.lineHeight, Math.round(fontSize * 1.2));

    addLayer({
      kind: 'text',
      name: 'Text',
      x: bounds.x,
      y: bounds.y,
      width: Math.max(bounds.width, 1),
      height: Math.max(bounds.height, lineHeight),
      opacity: opacityFromStyle(style),
      text: text.slice(0, MAX_TEXT_LENGTH),
      fontFamily: firstFontFamily(style.fontFamily),
      fontSize: fontSize,
      fontWeight: numericFontWeight(style.fontWeight),
      fontStyle: style.fontStyle === 'italic' ? 'italic' : 'normal',
      lineHeight: lineHeight,
      letterSpacing: style.letterSpacing === 'normal' ? 0 : cssNumber(style.letterSpacing, 0),
      textAlignHorizontal: textAlign(style.textAlign),
      textDecoration: style.textDecorationLine || style.textDecoration || '',
      fill: fill
    });
  }

  function addImageElementLayer(element, style, bounds) {
    const source = element.currentSrc || element.src || '';
    if (/^data:image\//i.test(source)) {
      addDataImageLayer(source, bounds, layerName(element, 'Image'), style, radiusFromStyle(style));
      return;
    }
    if (source) {
      counters.remoteImages += 1;
    }
  }

  function addDataImageLayer(dataUrl, bounds, name, style, radius) {
    if (/^data:image\/svg\+xml/i.test(dataUrl)) {
      addLayer({
        kind: 'svg',
        name: name,
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        opacity: opacityFromStyle(style),
        dataUrl: dataUrl,
        mimeType: 'image/svg+xml'
      });
      return;
    }

    addLayer({
      kind: 'image',
      name: name,
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      opacity: opacityFromStyle(style),
      dataUrl: dataUrl,
      mimeType: mimeTypeFromDataUrl(dataUrl),
      radius: radius
    });
  }

  function addBorderLayers(element, style, bounds) {
    const sides = [
      ['Top', 'Top', bounds.x, bounds.y, bounds.width, cssNumber(style.borderTopWidth, 0), style.borderTopStyle, style.borderTopColor],
      ['Right', 'Right', bounds.x + bounds.width - cssNumber(style.borderRightWidth, 0), bounds.y, cssNumber(style.borderRightWidth, 0), bounds.height, style.borderRightStyle, style.borderRightColor],
      ['Bottom', 'Bottom', bounds.x, bounds.y + bounds.height - cssNumber(style.borderBottomWidth, 0), bounds.width, cssNumber(style.borderBottomWidth, 0), style.borderBottomStyle, style.borderBottomColor],
      ['Left', 'Left', bounds.x, bounds.y, cssNumber(style.borderLeftWidth, 0), bounds.height, style.borderLeftStyle, style.borderLeftColor]
    ];

    for (let index = 0; index < sides.length; index += 1) {
      const side = sides[index];
      const color = colorFromCss(side[7]);
      const borderStyle = String(side[6] || '').toLowerCase();
      if (!color || color.a <= 0.01 || !side[4] || !side[5] || borderStyle === 'none' || borderStyle === 'hidden') {
        continue;
      }
      addLayer({
        kind: 'line',
        name: layerName(element, 'Border ' + side[0]),
        x: side[2],
        y: side[3],
        width: Math.max(0.5, side[4]),
        height: Math.max(0.5, side[5]),
        opacity: opacityFromStyle(style),
        fill: color
      });
    }
  }

  function addLayer(layer) {
    if (layers.length >= MAX_LAYERS) {
      return;
    }
    if (!isFiniteLayer(layer)) {
      return;
    }
    layers.push(layer);
  }

  function isFiniteLayer(layer) {
    return Number.isFinite(layer.x) &&
      Number.isFinite(layer.y) &&
      Number.isFinite(layer.width) &&
      Number.isFinite(layer.height) &&
      layer.width > 0 &&
      layer.height > 0;
  }

  function isVisible(style, rect) {
    if (!style || !rect) {
      return false;
    }
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
      return false;
    }
    if (opacityFromStyle(style) <= 0.01) {
      return false;
    }
    if (rect.width <= 0.5 || rect.height <= 0.5) {
      return false;
    }
    if (isFullPage) {
      const left = rect.left + (window.scrollX || window.pageXOffset || 0);
      const top = rect.top + (window.scrollY || window.pageYOffset || 0);
      const right = rect.right + (window.scrollX || window.pageXOffset || 0);
      const bottom = rect.bottom + (window.scrollY || window.pageYOffset || 0);
      return right >= 0 &&
        bottom >= 0 &&
        left <= viewport.width &&
        top <= viewport.height;
    }

    return rect.right >= 0 &&
      rect.bottom >= 0 &&
      rect.left <= viewport.width &&
      rect.top <= viewport.height;
  }

  function isTextStyleVisible(style) {
    return style &&
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      style.visibility !== 'collapse' &&
      opacityFromStyle(style) > 0.01;
  }

  function rectToBounds(rect) {
    if (!rect) {
      return null;
    }
    const offsetX = isFullPage ? (window.scrollX || window.pageXOffset || 0) : 0;
    const offsetY = isFullPage ? (window.scrollY || window.pageYOffset || 0) : 0;
    const left = rect.left + offsetX;
    const top = rect.top + offsetY;
    const right = rect.right + offsetX;
    const bottom = rect.bottom + offsetY;
    const x1 = clamp(left, -viewport.width, viewport.width);
    const y1 = clamp(top, -viewport.height, viewport.height);
    const x2 = clamp(right, 0, viewport.width * 2);
    const y2 = clamp(bottom, 0, viewport.height * 2);
    return {
      x: round(x1),
      y: round(y1),
      width: round(Math.max(0.5, x2 - x1)),
      height: round(Math.max(0.5, y2 - y1))
    };
  }

  function pageBackground() {
    const bodyStyle = document.body ? window.getComputedStyle(document.body) : null;
    const htmlStyle = document.documentElement ? window.getComputedStyle(document.documentElement) : null;
    return colorFromCss(bodyStyle && bodyStyle.backgroundColor) ||
      colorFromCss(htmlStyle && htmlStyle.backgroundColor) ||
      { r: 1, g: 1, b: 1, a: 1 };
  }

  function colorFromCss(value) {
    const text = String(value || '').trim();
    if (!text || text === 'transparent') {
      return null;
    }

    const match = text.match(/^rgba?\((.+)\)$/i);
    if (!match) {
      return null;
    }

    const parts = match[1].split(',').map(function(part) {
      return part.trim();
    });
    if (parts.length < 3) {
      return null;
    }

    const r = colorChannel(parts[0]);
    const g = colorChannel(parts[1]);
    const b = colorChannel(parts[2]);
    const a = parts.length > 3 ? alphaChannel(parts[3]) : 1;
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
      return null;
    }
    return {
      r: clamp(r / 255, 0, 1),
      g: clamp(g / 255, 0, 1),
      b: clamp(b / 255, 0, 1),
      a: clamp(a, 0, 1)
    };
  }

  function colorChannel(value) {
    if (String(value).indexOf('%') !== -1) {
      return clamp(parseFloat(value) * 2.55, 0, 255);
    }
    return clamp(parseFloat(value), 0, 255);
  }

  function alphaChannel(value) {
    if (String(value).indexOf('%') !== -1) {
      return clamp(parseFloat(value) / 100, 0, 1);
    }
    return clamp(parseFloat(value), 0, 1);
  }

  function radiusFromStyle(style) {
    return {
      topLeft: cssNumber(style.borderTopLeftRadius, 0),
      topRight: cssNumber(style.borderTopRightRadius, 0),
      bottomRight: cssNumber(style.borderBottomRightRadius, 0),
      bottomLeft: cssNumber(style.borderBottomLeftRadius, 0)
    };
  }

  function dataImageFromCss(value) {
    const match = String(value || '').match(/url\(\s*(["']?)(data:image\/.+?)\1\s*\)/i);
    return match ? match[2] : '';
  }

  function mimeTypeFromDataUrl(dataUrl) {
    const match = String(dataUrl || '').match(/^data:([^;,]+)/i);
    return match ? match[1].toLowerCase() : '';
  }

  function isInlineSvg(element) {
    return typeof SVGSVGElement !== 'undefined' && element instanceof SVGSVGElement;
  }

  function isDocumentShell(element) {
    return element === document.body || element === document.documentElement;
  }

  function layerName(element, fallback) {
    const tag = element && element.tagName ? element.tagName.toLowerCase() : fallback;
    const id = element && element.id ? '#' + element.id : '';
    let classLabel = '';
    if (element && typeof element.className === 'string' && element.className.trim()) {
      classLabel = '.' + element.className.trim().split(/\s+/).slice(0, 2).join('.');
    }
    return (tag + id + classLabel).slice(0, 80) || fallback;
  }

  function firstFontFamily(value) {
    const first = String(value || 'Inter').split(',')[0].trim().replace(/^["']|["']$/g, '');
    return first || 'Inter';
  }

  function numericFontWeight(value) {
    if (value === 'bold') {
      return 700;
    }
    if (value === 'normal') {
      return 400;
    }
    return Math.max(100, Math.min(900, Math.round((parseFloat(value) || 400) / 100) * 100));
  }

  function textAlign(value) {
    const align = String(value || '').toLowerCase();
    if (align === 'center') return 'CENTER';
    if (align === 'right' || align === 'end') return 'RIGHT';
    if (align === 'justify') return 'JUSTIFIED';
    return 'LEFT';
  }

  function opacityFromStyle(style) {
    return clamp(parseFloat(style && style.opacity), 0, 1, 1);
  }

  function cssNumber(value, fallback) {
    const number = parseFloat(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function round(value) {
    return Math.round(value * 100) / 100;
  }

  function clamp(value, min, max, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number)) {
      return fallback === undefined ? min : fallback;
    }
    return Math.max(min, Math.min(max, number));
  }

  function localFullPageMetrics() {
    const doc = document.documentElement;
    const body = document.body;
    const viewportWidth = Math.max(1, Math.round(window.innerWidth || doc.clientWidth || 1440));
    const viewportHeight = Math.max(1, Math.round(window.innerHeight || doc.clientHeight || 900));
    const pageHeight = Math.max(
      viewportHeight,
      Math.round(doc.scrollHeight || 0),
      body ? Math.round(body.scrollHeight || 0) : 0,
      Math.round(doc.offsetHeight || 0),
      body ? Math.round(body.offsetHeight || 0) : 0
    );

    return {
      captureWidth: viewportWidth,
      pageHeight: pageHeight
    };
  }
}
