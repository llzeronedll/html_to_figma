figma.showUI(__html__, {
  width: 440,
  height: 640,
  themeColors: true
});

const FALLBACK_FONT = { family: 'Inter', style: 'Regular' };
const LOADED_FONTS = {};

figma.ui.onmessage = async (message) => {
  try {
    if (message.type === 'import-h2d') {
      await importH2d(message.package, message.options || {});
      return;
    }

    if (message.type === 'import-image') {
      await importImage(message);
      return;
    }

    if (message.type === 'import-svg') {
      await importSvg(message);
      return;
    }

    if (message.type === 'import-html') {
      await importHtml(message);
      return;
    }

    if (message.type === 'notify') {
      figma.notify(message.message || 'Done');
    }
  } catch (error) {
    const messageText = error && error.message ? error.message : String(error);
    figma.notify(messageText, { error: true });
    figma.ui.postMessage({ type: 'error', message: messageText });
  }
};

async function importH2d(packageData, options) {
  if (packageData && Number(packageData.version) === 2) {
    await importH2dV2(packageData, options || {});
    return;
  }

  const normalized = normalizeH2dPackage(packageData);

  if (normalized.kind === 'html') {
    await importHtml({
      payload: normalized.payload,
      source: 'h2d'
    });
    return;
  }

  if (normalized.kind === 'image') {
    await importImage({
      name: normalized.name,
      bytes: base64ToBytes(normalized.data)
    });
    return;
  }

  if (normalized.kind === 'svg') {
    await importSvg({
      name: normalized.name,
      svg: normalized.svg
    });
    return;
  }

  throw new Error('Unsupported H2D package type.');
}

async function importH2dV2(packageData, options) {
  if (!packageData || packageData.format !== 'h2d') {
    throw new Error('This is not a valid .h2d file.');
  }

  if (packageData.kind !== 'html') {
    throw new Error('Only H2D v2 HTML packages are supported.');
  }

  const preview = packageData.preview || {};
  const editable = packageData.editable || {};
  if (!hasPreviewImage(preview)) {
    throw new Error('H2D v2 package is missing its pixel preview.');
  }

  const frameWidth = clampNumber(
    packageData.viewport && packageData.viewport.width,
    1,
    10000,
    preview.width || editable.width || 1440
  );
  const frameHeight = clampNumber(
    packageData.viewport && packageData.viewport.height,
    1,
    100000,
    preview.height || editable.height || 900
  );

  const editableVisible = Boolean(options && options.editableVisible);

  const frame = figma.createFrame();
  frame.name = cleanName(packageData.name || 'Imported H2D');
  frame.resize(frameWidth, frameHeight);
  frame.clipsContent = false;
  frame.fills = editable.background
    ? [solidPaint(editable.background)]
    : [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }];

  enableAutoLayoutFrame(frame);

  placeNode(frame);

  const pixelPreview = createPixelPreview(preview, frameWidth, frameHeight);
  pixelPreview.visible = !editableVisible;
  appendAbsoluteChild(frame, pixelPreview);

  const editableFrame = figma.createFrame();
  editableFrame.name = 'Editable Layers';
  editableFrame.x = 0;
  editableFrame.y = 0;
  editableFrame.resize(frameWidth, frameHeight);
  editableFrame.clipsContent = false;
  editableFrame.visible = editableVisible;
  editableFrame.fills = editable.background
    ? [solidPaint(editable.background)]
    : [];
  appendAbsoluteChild(frame, editableFrame);

  const payload = normalizeHtmlPayload({
    name: packageData.name || 'Editable Layers',
    width: frameWidth,
    height: frameHeight,
    background: editable.background,
    layers: editable.layers || []
  });
  await appendEditableLayers(editableFrame, payload.layers);

  const warnings = packageData.diagnostics && Array.isArray(packageData.diagnostics.warnings)
    ? packageData.diagnostics.warnings
    : [];
  const actionableWarnings = warnings.filter((warning) => !isRemoteSkippedWarning(warning));
  const remoteSkippedCount = warnings.length - actionableWarnings.length;
  const warningLabel = actionableWarnings.length
    ? ` with ${actionableWarnings.length} warning${actionableWarnings.length === 1 ? '' : 's'}`
    : remoteSkippedCount
      ? ' with remote assets skipped'
      : '';
  const modeLabel = editableVisible ? 'editable layers visible' : 'pixel preview visible';

  figma.currentPage.selection = [frame];
  figma.viewport.scrollAndZoomIntoView([frame]);
  figma.notify(`Imported H2D (${modeLabel})${warningLabel}`);
  figma.ui.postMessage({ type: 'done', message: `Imported H2D (${modeLabel})${warningLabel}` });

  if (warnings.length) {
    figma.ui.postMessage({ type: 'diagnostics', warnings: warnings.slice(0, 8) });
  }
}

function isRemoteSkippedWarning(warning) {
  return /^Remote .* was not fetched:/i.test(String(warning || ''));
}

function hasPreviewImage(preview) {
  if (!preview) {
    return false;
  }
  if (preview.data) {
    return true;
  }
  if (!Array.isArray(preview.tiles)) {
    return false;
  }
  for (const tile of preview.tiles) {
    if (tile && tile.data) {
      return true;
    }
  }
  return false;
}

function createPixelPreview(preview, frameWidth, frameHeight) {
  const tiles = Array.isArray(preview.tiles) ? preview.tiles : [];
  if (tiles.length) {
    const previewFrame = figma.createFrame();
    previewFrame.name = 'Pixel Preview - Preserved';
    previewFrame.x = 0;
    previewFrame.y = 0;
    previewFrame.resize(frameWidth, frameHeight);
    previewFrame.clipsContent = true;
    previewFrame.fills = [];

    for (const tile of tiles) {
      if (!tile || !tile.data) {
        continue;
      }
      const image = figma.createImage(base64ToBytes(tile.data));
      const node = figma.createRectangle();
      node.name = 'Preview Tile';
      node.x = clampNumber(tile.x, -100000, 100000, 0);
      node.y = clampNumber(tile.y, -100000, 100000, 0);
      node.resize(
        clampNumber(tile.width, 0.1, 100000, frameWidth),
        clampNumber(tile.height, 0.1, 100000, frameHeight)
      );
      node.fills = [{ type: 'IMAGE', imageHash: image.hash, scaleMode: 'FILL' }];
      node.strokes = [];
      node.locked = true;
      previewFrame.appendChild(node);
    }

    previewFrame.locked = true;
    return previewFrame;
  }

  const image = figma.createImage(base64ToBytes(preview.data));
  const pixelPreview = figma.createRectangle();
  pixelPreview.name = 'Pixel Preview - Preserved';
  pixelPreview.resize(frameWidth, frameHeight);
  pixelPreview.fills = [{ type: 'IMAGE', imageHash: image.hash, scaleMode: 'FILL' }];
  pixelPreview.locked = true;
  return pixelPreview;
}

async function importImage(message) {
  const bytes = imageBytesFromSource(message);
  const image = figma.createImage(bytes);
  const size = await image.getSizeAsync();
  const scale = Math.min(1, 1200 / Math.max(size.width, size.height));
  const width = Math.max(1, Math.round(size.width * scale));
  const height = Math.max(1, Math.round(size.height * scale));

  const node = figma.createRectangle();
  node.name = cleanName(message.name || 'Uploaded design');
  node.resize(width, height);
  node.fills = [{ type: 'IMAGE', imageHash: image.hash, scaleMode: 'FILL' }];
  placeNode(node);

  figma.currentPage.selection = [node];
  figma.viewport.scrollAndZoomIntoView([node]);
  figma.notify('Imported design image');
  figma.ui.postMessage({ type: 'done', message: 'Imported design image' });
}

async function importSvg(message) {
  const svgText = String(message.svg || '').trim();
  if (!svgText) {
    throw new Error('SVG file is empty.');
  }

  const node = figma.createNodeFromSvg(svgText);
  node.name = cleanName(message.name || 'Uploaded SVG');
  placeNode(node);

  figma.currentPage.selection = [node];
  figma.viewport.scrollAndZoomIntoView([node]);
  figma.notify('Imported SVG design');
  figma.ui.postMessage({ type: 'done', message: 'Imported SVG design' });
}

async function importHtml(message) {
  const payload = normalizeHtmlPayload(message.payload);
  if (!payload || !payload.layers || !payload.layers.length) {
    throw new Error('No visible HTML layers found.');
  }

  const frameWidth = clampNumber(payload.width, 1, 10000, 1440);
  const frameHeight = clampNumber(payload.height, 1, 20000, 900);

  const frame = figma.createFrame();
  frame.name = cleanName(payload.name || 'Imported HTML');
  frame.resize(frameWidth, frameHeight);
  frame.clipsContent = false;
  frame.fills = payload.background
    ? [solidPaint(payload.background)]
    : [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }];
  enableAutoLayoutFrame(frame);

  placeNode(frame);
  await appendEditableLayers(frame, payload.layers);

  figma.currentPage.selection = [frame];
  figma.viewport.scrollAndZoomIntoView([frame]);
  const label = message.source === 'h2d' ? 'H2D' : 'HTML';
  figma.notify(`Imported ${payload.layers.length} ${label} layers`);
  figma.ui.postMessage({
    type: 'done',
    message: `Imported ${payload.layers.length} ${label} layers`
  });
}

async function appendEditableLayers(parent, layers) {
  for (const layer of layers) {
    if (layer.kind === 'rect') {
      createRectLayer(parent, layer);
      continue;
    }

    if (layer.kind === 'line') {
      createLineLayer(parent, layer);
      continue;
    }

    if (layer.kind === 'image') {
      createImageLayer(parent, layer);
      continue;
    }

    if (layer.kind === 'svg') {
      createSvgLayer(parent, layer);
      continue;
    }

    if (layer.kind === 'text') {
      await createTextLayer(parent, layer);
    }
  }
}

function createRectLayer(parent, layer) {
  const width = clampNumber(layer.width, 0.1, 10000, 1);
  const height = clampNumber(layer.height, 0.1, 10000, 1);
  const node = figma.createRectangle();
  node.name = layer.name || 'Element';
  node.x = layer.x || 0;
  node.y = layer.y || 0;
  node.resize(width, height);
  node.opacity = clampNumber(layer.opacity, 0, 1, 1);

  const fills = [];
  if (layer.fill) {
    fills.push(solidPaint(layer.fill));
  }
  node.fills = fills;

  if (layer.stroke) {
    node.strokes = [solidPaint(layer.stroke)];
    node.strokeWeight = clampNumber(layer.strokeWeight, 0, 50, 1);
  } else {
    node.strokes = [];
  }

  applyRadius(node, layer.radius);
  appendAbsoluteChild(parent, node);
}

function createLineLayer(parent, layer) {
  const node = figma.createRectangle();
  node.name = layer.name || 'Line';
  node.x = layer.x || 0;
  node.y = layer.y || 0;
  node.resize(
    clampNumber(layer.width, 0.1, 10000, 1),
    clampNumber(layer.height, 0.1, 10000, 1)
  );
  node.opacity = clampNumber(layer.opacity, 0, 1, 1);
  node.fills = layer.fill
    ? [solidPaint(layer.fill)]
    : [{ type: 'SOLID', color: { r: 0, g: 0, b: 0 } }];
  node.strokes = [];
  appendAbsoluteChild(parent, node);
}

function createImageLayer(parent, layer) {
  if (isSvgLayer(layer)) {
    createSvgLayer(parent, layer);
    return;
  }

  const bytes = layerImageBytes(layer);
  if (!bytes || !bytes.length) {
    return;
  }

  const image = figma.createImage(bytes);
  const node = figma.createRectangle();
  node.name = layer.name || 'Image';
  node.x = layer.x || 0;
  node.y = layer.y || 0;
  node.resize(
    clampNumber(layer.width, 0.1, 10000, 1),
    clampNumber(layer.height, 0.1, 10000, 1)
  );
  node.opacity = clampNumber(layer.opacity, 0, 1, 1);
  node.fills = [{ type: 'IMAGE', imageHash: image.hash, scaleMode: 'FILL' }];
  applyRadius(node, layer.radius);
  appendAbsoluteChild(parent, node);
}

function createSvgLayer(parent, layer) {
  const svgText = layer.svg || svgTextFromLayer(layer);
  if (!svgText) {
    return;
  }

  const node = figma.createNodeFromSvg(svgText);
  node.name = layer.name || 'SVG';
  node.x = layer.x || 0;
  node.y = layer.y || 0;
  node.opacity = clampNumber(layer.opacity, 0, 1, 1);

  const width = clampNumber(layer.width, 0.1, 10000, node.width || 1);
  const height = clampNumber(layer.height, 0.1, 10000, node.height || 1);
  if (typeof node.resize === 'function') {
    try {
      node.resize(width, height);
    } catch (error) {
      // Some imported SVG nodes are not directly resizable.
    }
  }

  appendAbsoluteChild(parent, node);
}

function isSvgLayer(layer) {
  return layer.kind === 'svg' || layer.mimeType === 'image/svg+xml';
}

function normalizeH2dPackage(packageData) {
  if (!packageData || packageData.format !== 'h2d') {
    throw new Error('This is not a valid .h2d file.');
  }

  if (Number(packageData.version) !== 1) {
    throw new Error('This .h2d version is not supported yet.');
  }

  const kind = packageData.kind || (packageData.payload ? 'html' : '');
  const name = cleanName(packageData.name || 'Imported H2D');

  if (kind === 'html') {
    if (!packageData.payload) {
      throw new Error('H2D HTML package is missing its payload.');
    }
    const payload = copyObject(packageData.payload);
    payload.name = packageData.payload.name || name;

    return {
      kind: kind,
      name: name,
      payload: normalizeHtmlPayload(payload)
    };
  }

  if (kind === 'image') {
    if (!packageData.data) {
      throw new Error('H2D image package is missing image data.');
    }
    return {
      kind: kind,
      name: name,
      data: packageData.data
    };
  }

  if (kind === 'svg') {
    if (!packageData.svg) {
      throw new Error('H2D SVG package is missing SVG content.');
    }
    return {
      kind: kind,
      name: name,
      svg: packageData.svg
    };
  }

  throw new Error('Unsupported H2D package type.');
}

function normalizeHtmlPayload(payload) {
  if (!payload) {
    return payload;
  }

  const normalized = copyObject(payload);
  normalized.layers = Array.isArray(payload.layers)
    ? payload.layers.map((layer) => copyObject(layer))
    : [];
  return normalized;
}

function copyObject(source) {
  const result = {};
  for (const key in source) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      result[key] = source[key];
    }
  }
  return result;
}

async function createTextLayer(parent, layer) {
  const characters = normalizeText(layer.text || '');
  if (!characters) {
    return;
  }

  const node = figma.createText();
  node.name = layer.name || 'Text';
  node.opacity = clampNumber(layer.opacity, 0, 1, 1);

  const font = await loadReadableFont(layer);
  node.fontName = font;
  node.fontSize = clampNumber(layer.fontSize, 1, 300, 16);

  // Set characters in the default WIDTH_AND_HEIGHT mode first.
  node.characters = characters;

  // Apply styling before resize so Figma accounts for them in HEIGHT mode.
  node.fills = layer.fill
    ? [solidPaint(layer.fill)]
    : [{ type: 'SOLID', color: { r: 0, g: 0, b: 0 } }];

  if (layer.lineHeight) {
    const cssLineH = clampNumber(layer.lineHeight, 1, 500, layer.fontSize || 16);
    node.lineHeight = { unit: 'PIXELS', value: cssLineH };
  }

  if (layer.letterSpacing) {
    node.letterSpacing = {
      unit: 'PIXELS',
      value: clampNumber(layer.letterSpacing, -50, 200, 0)
    };
  }

  if (layer.textAlignHorizontal) {
    node.textAlignHorizontal = layer.textAlignHorizontal;
  }

  if (layer.textDecoration) {
    const dec = String(layer.textDecoration).toLowerCase();
    try {
      if (dec.includes('underline')) {
        node.textDecoration = 'UNDERLINE';
      } else if (dec.includes('line-through')) {
        node.textDecoration = 'STRIKETHROUGH';
      }
    } catch (e) {}
  }

  // Let Figma auto-calculate height by wrapping at the target width.
  // HEIGHT mode means we set the width and Figma computes the exact height.
  const targetWidth = clampNumber(layer.width, 1, 10000, 100);
  node.textAutoResize = 'HEIGHT';
  node.resize(targetWidth, node.height);

  node.x = layer.x || 0;
  node.y = layer.y || 0;
  appendAbsoluteChild(parent, node);
}

function enableAutoLayoutFrame(frame) {
  try {
    frame.layoutMode = 'VERTICAL';
    frame.primaryAxisSizingMode = 'FIXED';
    frame.counterAxisSizingMode = 'FIXED';
    frame.itemSpacing = 0;
    frame.paddingTop = 0;
    frame.paddingRight = 0;
    frame.paddingBottom = 0;
    frame.paddingLeft = 0;
  } catch (error) {
    // Older Figma runtimes may reject auto-layout properties.
  }
}

function appendAbsoluteChild(parent, node) {
  try {
    node.layoutPositioning = 'ABSOLUTE';
  } catch (error) {
    // Absolute positioning only applies inside auto-layout frames.
  }
  parent.appendChild(node);
  try {
    node.layoutPositioning = 'ABSOLUTE';
  } catch (error) {
    // Keep the layer even if the runtime does not support this property.
  }
}

const WEIGHT_STYLES = {
  100: ['Thin', 'Hairline', 'ExtraThin'],
  200: ['ExtraLight', 'Extra Light', 'UltraLight', 'Ultra Light'],
  300: ['Light'],
  400: ['Regular', 'Normal', 'Book'],
  500: ['Medium'],
  600: ['SemiBold', 'Semi Bold', 'DemiBold', 'Demi Bold'],
  700: ['Bold'],
  800: ['ExtraBold', 'Extra Bold', 'UltraBold', 'Ultra Bold'],
  900: ['Black', 'Heavy', 'ExtraBlack'],
};

function getStyleCandidates(weight, italic) {
  const w = Math.min(900, Math.max(100, Math.round(weight / 100) * 100));
  const bases = WEIGHT_STYLES[w] || ['Regular'];
  const candidates = [];
  if (italic) {
    for (const base of bases) {
      candidates.push(base === 'Regular' ? 'Italic' : base + ' Italic');
    }
    candidates.push('Regular Italic');
    candidates.push(...bases);
  } else {
    candidates.push(...bases);
  }
  return candidates;
}

async function loadReadableFont(layer) {
  const weight = Number(layer.fontWeight || 400);
  const italic = layer.fontStyle === 'italic';
  const styleCandidates = getStyleCandidates(weight, italic);

  const familiesToTry = [];
  if (layer.fontFamily && layer.fontFamily !== 'Inter') {
    familiesToTry.push(layer.fontFamily);
  }
  familiesToTry.push('Inter');

  for (const family of familiesToTry) {
    for (const style of styleCandidates) {
      const key = family + ':' + style;
      if (LOADED_FONTS[key]) return LOADED_FONTS[key];
      try {
        const font = { family, style };
        await figma.loadFontAsync(font);
        LOADED_FONTS[key] = font;
        return font;
      } catch (e) {
        // Style variant not available, try next
      }
    }
  }

  const fallbackKey = FALLBACK_FONT.family + ':' + FALLBACK_FONT.style;
  if (!LOADED_FONTS[fallbackKey]) {
    await figma.loadFontAsync(FALLBACK_FONT);
    LOADED_FONTS[fallbackKey] = FALLBACK_FONT;
  }
  return FALLBACK_FONT;
}

function placeNode(node) {
  const viewport = figma.viewport.center;
  node.x = Math.round(viewport.x - node.width / 2);
  node.y = Math.round(viewport.y - node.height / 2);
  figma.currentPage.appendChild(node);
}

function applyRadius(node, radius) {
  if (!radius) {
    return;
  }

  const topLeft = clampNumber(radius.topLeft, 0, 10000, 0);
  const topRight = clampNumber(radius.topRight, 0, 10000, 0);
  const bottomRight = clampNumber(radius.bottomRight, 0, 10000, 0);
  const bottomLeft = clampNumber(radius.bottomLeft, 0, 10000, 0);

  if (
    topLeft === topRight &&
    topRight === bottomRight &&
    bottomRight === bottomLeft
  ) {
    node.cornerRadius = topLeft;
    return;
  }

  node.topLeftRadius = topLeft;
  node.topRightRadius = topRight;
  node.bottomRightRadius = bottomRight;
  node.bottomLeftRadius = bottomLeft;
}

function solidPaint(color) {
  return {
    type: 'SOLID',
    color: {
      r: clampNumber(color.r, 0, 1, 0),
      g: clampNumber(color.g, 0, 1, 0),
      b: clampNumber(color.b, 0, 1, 0)
    },
    opacity: clampNumber(color.a, 0, 1, 1)
  };
}

function imageBytesFromSource(source) {
  if (source.bytes) {
    return asUint8Array(source.bytes);
  }

  if (source.data) {
    return base64ToBytes(source.data);
  }

  if (source.dataUrl) {
    return dataUrlToBytes(source.dataUrl);
  }

  return new Uint8Array();
}

function layerImageBytes(layer) {
  if (layer.bytes) {
    return asUint8Array(layer.bytes);
  }

  if (layer.data) {
    return base64ToBytes(layer.data);
  }

  if (layer.dataUrl) {
    return dataUrlToBytes(layer.dataUrl);
  }

  return new Uint8Array();
}

function asUint8Array(value) {
  if (!value) {
    return new Uint8Array();
  }

  if (value instanceof Uint8Array) {
    return value;
  }

  if (Array.isArray(value)) {
    return new Uint8Array(value);
  }

  if (value.buffer) {
    return new Uint8Array(value.buffer);
  }

  return new Uint8Array(value);
}

function dataUrlToBytes(dataUrl) {
  const base64 = String(dataUrl || '').split(',')[1];
  return base64ToBytes(base64);
}

function svgTextFromLayer(layer) {
  if (layer.dataUrl) {
    return dataUrlToText(layer.dataUrl);
  }

  if (layer.data) {
    return base64ToText(layer.data);
  }

  return '';
}

function dataUrlToText(dataUrl) {
  const value = String(dataUrl || '');
  const commaIndex = value.indexOf(',');
  if (commaIndex === -1) {
    return '';
  }

  const header = value.slice(0, commaIndex);
  const body = value.slice(commaIndex + 1);
  if (/;base64/i.test(header)) {
    return base64ToText(body);
  }

  try {
    return decodeURIComponent(body);
  } catch (error) {
    return body;
  }
}

function base64ToBytes(base64) {
  const clean = String(base64 || '')
    .replace(/^data:[^,]+,/i, '')
    .replace(/\s/g, '');
  if (!clean) {
    return new Uint8Array();
  }

  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const outputLength = Math.floor((clean.length * 3) / 4)
    - (clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0);
  const bytes = new Uint8Array(Math.max(0, outputLength));
  let buffer = 0;
  let bits = 0;
  let offset = 0;

  for (let index = 0; index < clean.length; index += 1) {
    const character = clean[index];
    if (character === '=') {
      break;
    }

    const value = alphabet.indexOf(character);
    if (value === -1) {
      continue;
    }

    buffer = (buffer << 6) | value;
    bits += 6;

    if (bits >= 8) {
      bits -= 8;
      if (offset < bytes.length) {
        bytes[offset] = (buffer >> bits) & 255;
        offset += 1;
      }
    }
  }

  return bytes;
}

function base64ToText(base64) {
  const bytes = base64ToBytes(base64);
  if (!bytes.length) {
    return '';
  }

  if (typeof TextDecoder !== 'undefined') {
    return new TextDecoder('utf-8').decode(bytes);
  }

  let escaped = '';
  for (let index = 0; index < bytes.length; index += 1) {
    const hex = bytes[index].toString(16);
    escaped += '%' + (hex.length === 1 ? '0' + hex : hex);
  }

  try {
    return decodeURIComponent(escaped);
  } catch (error) {
    let text = '';
    for (let index = 0; index < bytes.length; index += 1) {
      text += String.fromCharCode(bytes[index]);
    }
    return text;
  }
}

function normalizeText(value) {
  return String(value)
    .replace(/\s+/g, ' ')
    .trim();
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }

  return Math.min(max, Math.max(min, number));
}

function cleanName(name) {
  return String(name)
    .replace(/\.[^.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .trim()
    .slice(0, 80) || 'Imported design';
}
