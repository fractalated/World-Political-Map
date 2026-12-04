// KML/KMZ files. A pane on the right edge of the screen that folds away to a
// small "KML/KMZ" tab. Open a file (button or drag and drop) and its places,
// lines, shapes and pictures are drawn on top of the map; the pane lists what
// is in the file with a checkbox for each, like Google Earth's sidebar.
// Everything for KML lives in this file and kml.css.

const FFLATE = 'https://unpkg.com/fflate@0.8.3/esm/browser.js';
const TOGEOJSON = 'https://unpkg.com/@tmcw/togeojson@7.1.4/dist/togeojson.es.mjs';

const DEFAULT_COLOR = '#b8443a'; // when a file gives no color (KML's own default, white, vanishes on this map)
const MAX_ROWS = 500; // rows shown per folder in the pane
const SRC = 'kml';
const LAYERS = ['kml-fill', 'kml-line', 'kml-point', 'kml-icon', 'kml-label'];
const QUERY_LAYERS = ['kml-label', 'kml-icon', 'kml-point', 'kml-line', 'kml-fill'];

const PANE_HTML = `
  <button id="kml-tab" type="button" aria-expanded="false" aria-controls="kml-body" title="Show the KML/KMZ pane">
    <span>KML/KMZ</span>
  </button>
  <div id="kml-body">
    <div class="kml-head">
      <h2>KML / KMZ</h2>
      <button id="kml-hide" type="button" aria-label="Hide the KML/KMZ pane" title="Hide">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>
      </button>
    </div>
    <div id="kml-empty">
      <p class="kml-note">Open a KML or KMZ file to see it on the map. You can also drag a file onto the map.</p>
    </div>
    <div id="kml-file" hidden>
      <h3 id="kml-title"></h3>
      <p id="kml-status" class="kml-note" role="status" aria-live="polite"></p>
      <ul id="kml-tree" class="kml-list" aria-label="What's in this file"></ul>
    </div>
    <div class="kml-actions">
      <button id="kml-open" type="button">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 19V6a1 1 0 0 1 1-1h4l2 2h8a1 1 0 0 1 1 1v11z"/><path d="M12 10v6M9 13l3-3 3 3"/></svg>
        Open a file…
      </button>
      <button id="kml-fills" type="button" aria-pressed="true" hidden>Fill colors: on</button>
      <button id="kml-close" type="button" hidden>Close file</button>
    </div>
    <input id="kml-input" type="file" accept=".kml,.kmz,application/vnd.google-earth.kml+xml,application/vnd.google-earth.kmz" hidden>
  </div>`;

// A file's own name without .kml or .kmz, for files with no title inside.
export function plainName(fileName) {
  return fileName.replace(/\.(kml|kmz)$/i, '');
}

// True when a KML place, line or shape is drawn at this screen point. Other
// click handlers (land ownership) use it to stay out of the way.
export function isKmlAt(map, point) {
  const layers = QUERY_LAYERS.filter((id) => map.getLayer(id));
  return layers.length > 0 && map.queryRenderedFeatures(point, { layers }).length > 0;
}

// ---------------------------------------------------------------------------
// Reading a file
// ---------------------------------------------------------------------------
let libPromise = null;
function loadLibs() {
  libPromise ||= Promise.all([import(FFLATE), import(TOGEOJSON)])
    .catch((err) => { libPromise = null; throw Object.assign(err, { libs: true }); });
  return libPromise;
}

const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml' };

// Pictures and other files inside a KMZ, turned into URLs the page can use.
function zipFiles(entries) {
  const byName = new Map();
  for (const [name, data] of Object.entries(entries)) byName.set(name.toLowerCase(), data);
  const urls = new Map();
  return {
    url(href) {
      if (!href) return null;
      let key = href.trim().replace(/^\.?\//, '');
      try { key = decodeURIComponent(key); } catch { /* keep as is */ }
      key = key.toLowerCase();
      if (urls.has(key)) return urls.get(key);
      const data = byName.get(key);
      if (!data) return null;
      const ext = key.split('.').pop();
      const u = URL.createObjectURL(new Blob([data], { type: MIME[ext] || 'application/octet-stream' }));
      urls.set(key, u);
      return u;
    },
    revoke() { for (const u of urls.values()) URL.revokeObjectURL(u); urls.clear(); },
  };
}

async function readFile(file) {
  const [{ unzipSync }, togeojson] = await loadLibs();
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text;
  let files = { url: () => null, revoke() {} };
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) { // "PK": a zip, so a KMZ
    const entries = unzipSync(bytes, { filter: (f) => !f.name.endsWith('/') && !/(^|\/)(thumbs\.db|__macosx\/)/i.test(f.name) });
    const kmls = Object.keys(entries).filter((n) => /\.kml$/i.test(n));
    // doc.kml by convention, else the KML nearest the top of the zip.
    const main = kmls.find((n) => /^doc\.kml$/i.test(n))
      || kmls.sort((a, b) => a.split('/').length - b.split('/').length)[0];
    if (!main) throw new Error('No KML inside this KMZ');
    text = new TextDecoder().decode(entries[main]);
    delete entries[main];
    files = zipFiles(entries);
  } else {
    text = new TextDecoder().decode(bytes);
  }
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('Not readable as KML');
  return { doc, files, geojson: togeojson.kml(doc) };
}

// ---------------------------------------------------------------------------
// Turning the file into things to draw and list
// ---------------------------------------------------------------------------
const childEl = (node, tag) => [...node.children].find((c) => c.localName === tag);
const childText = (node, tag) => childEl(node, tag)?.textContent.trim() || '';
const shown = (node) => childText(node, 'visibility') !== '0';

// The file's own title: the first Document or Folder name.
function fileTitle(doc) {
  const top = doc.documentElement;
  const holder = ['Document', 'Folder'].includes(top.localName) ? top
    : [...top.getElementsByTagName('*')].find((n) => n.localName === 'Document' || n.localName === 'Folder');
  return holder ? childText(holder, 'name') : '';
}

// KML 1.0 styles (<geomColor>, <geomScale>) that togeojson doesn't read.
// Colors in KML are written aabbggrr.
function oldStyle(node) {
  const style = childEl(node, 'Style');
  const c = style && childText(style, 'geomColor');
  if (!c || !/^[0-9a-f]{8}$/i.test(c)) return null;
  const width = Number(childText(style, 'geomScale'));
  return {
    stroke: `#${c.slice(6, 8)}${c.slice(4, 6)}${c.slice(2, 4)}`,
    'stroke-opacity': parseInt(c.slice(0, 2), 16) / 255,
    ...(width > 0 ? { 'stroke-width': width } : {}),
  };
}

// Google Earth's look for points: a yellow pushpin unless the style names
// another icon, and no icon at all (just the label) when the style has an
// empty <Icon/> or a scale of 0.
const DEFAULT_ICON = 'https://maps.google.com/mapfiles/kml/pushpin/ylw-pushpin.png';
const DEFAULT_HOTSPOT = { 'icon-offset': [20, 2], 'icon-offset-units': ['pixels', 'pixels'] };
function styleLookup(doc) {
  const byId = new Map();
  for (const n of doc.getElementsByTagName('*')) {
    if ((n.localName === 'Style' || n.localName === 'StyleMap') && n.getAttribute('id')) byId.set(n.getAttribute('id'), n);
  }
  // The <Style> that applies to a placemark: its own, or the one its
  // styleUrl points at (the "normal" half of a StyleMap).
  return function styleOf(node) {
    const own = childEl(node, 'Style');
    if (own && childEl(own, 'IconStyle')) return own;
    let ref = childText(node, 'styleUrl');
    for (let hops = 0; ref && hops < 4; hops++) {
      const el = byId.get(ref.replace(/^.*#/, ''));
      if (!el) return null;
      if (el.localName === 'Style') return el;
      const pair = [...el.children].find((c) => c.localName === 'Pair' && childText(c, 'key') === 'normal');
      if (!pair) return null;
      const inline = childEl(pair, 'Style');
      if (inline) return inline;
      ref = childText(pair, 'styleUrl');
    }
    return null;
  };
}
function iconChoice(node, p, styleOf) {
  if (p['icon-scale'] === 0) return 'none';
  if (p.icon) return p.icon;
  const iconStyle = node && styleOf(node) && childEl(styleOf(node), 'IconStyle');
  const icon = iconStyle && childEl(iconStyle, 'Icon');
  if (icon && !childText(icon, 'href')) return 'none';
  return DEFAULT_ICON;
}

// A guess at a pin's color from its icon's file name (ylw-pushpin.png, etc.),
// for the dot drawn when the icon itself can't be loaded.
const ICON_COLORS = [
  [/ylw|yellow/, '#f2c230'], [/red/, '#d64a3b'], [/blu|blue/, '#3f7fd0'], [/grn|green/, '#3fa34d'],
  [/ltblu|lightblue/, '#6fc3e8'], [/pink/, '#e27ab0'], [/purple/, '#8a5cc2'], [/orange/, '#ee8a2f'], [/wht|white/, '#f7f7f7'],
];
function iconColor(p) {
  if (p['icon-color'] && p['icon-color'] !== '#ffffff') return p['icon-color'];
  const href = (p.icon || '').toLowerCase().split('/').pop();
  for (const [re, c] of ICON_COLORS) if (re.test(href)) return c;
  return p['icon-color'] || DEFAULT_COLOR;
}

function flatten(geometry) {
  if (!geometry) return [];
  if (geometry.type === 'GeometryCollection') return geometry.geometries.flatMap(flatten);
  return [geometry];
}

function kindOf(geoms) {
  const t = new Set(geoms.map((g) => g.type.replace('Multi', '')));
  if (t.size > 1) return 'mixed';
  return { Point: 'point', LineString: 'line', Polygon: 'shape' }[[...t][0]] || 'mixed';
}

function eachCoord(geometry, fn) {
  const walk = (c) => (typeof c[0] === 'number' ? fn(c) : c.forEach(walk));
  for (const g of flatten(geometry)) walk(g.coordinates);
}

// Four corners for a picture overlay, in the order MapLibre wants:
// top left, top right, bottom right, bottom left.
function overlayCorners(feature) {
  const ring = feature.geometry?.coordinates?.[0];
  if (!ring || ring.length < 4) return null;
  const clamp = (c) => [c[0], Math.max(-85.05, Math.min(85.05, c[1]))];
  // togeojson writes a LatLonBox as TL, TR, BR, BL, and a gx:LatLonQuad as
  // the file does: BL, BR, TR, TL.
  const fromQuad = ring[0][1] < ring[3][1];
  const c = fromQuad ? [ring[3], ring[2], ring[1], ring[0]] : ring.slice(0, 4);
  return c.map(clamp);
}

function buildItems(doc, geojson, files) {
  const placemarks = [...doc.getElementsByTagName('Placemark')];
  const overlays = [...doc.getElementsByTagName('GroundOverlay')];
  const features = geojson.features;
  const plain = features.filter((f) => !f.properties['@geometry-type']);
  const ground = features.filter((f) => f.properties['@geometry-type'] === 'groundoverlay');
  // togeojson gives one feature per element, in document order.
  const pairs = [];
  if (plain.length === placemarks.length) plain.forEach((f, i) => pairs.push([placemarks[i], f]));
  else plain.forEach((f) => pairs.push([null, f]));
  if (ground.length === overlays.length) ground.forEach((f, i) => pairs.push([overlays[i], f]));

  const items = [];
  const byNode = new Map();
  const styleOf = styleLookup(doc);
  for (const [node, f] of pairs) {
    const p = { ...f.properties };
    const isOverlay = p['@geometry-type'] === 'groundoverlay';
    let on = node ? shown(node) : p.visibility !== false;
    for (let a = node?.parentElement; a; a = a.parentElement) {
      if ((a.localName === 'Folder' || a.localName === 'Document') && !shown(a)) on = false;
    }
    const item = { id: items.length, node, name: (p.name || '').trim(), on, props: p };
    if (isOverlay) {
      const corners = overlayCorners(f);
      let url = files.url(p.icon) || p.icon || '';
      if (/^http:\/\//i.test(url)) url = url.replace(/^http:/i, 'https:'); // the page is https
      if (!corners || !url) continue;
      Object.assign(item, { kind: 'picture', corners, url, geometry: f.geometry });
    } else {
      const geoms = flatten(f.geometry).filter((g) => g.coordinates?.length);
      if (!geoms.length) continue;
      if (node && !p.stroke) Object.assign(p, oldStyle(node));
      Object.assign(item, { kind: kindOf(geoms), geoms, geometry: f.geometry });
      if (geoms.some((g) => g.type.endsWith('Point'))) {
        const icon = iconChoice(node, p, styleOf);
        if (icon === DEFAULT_ICON && !p['icon-offset']) Object.assign(p, DEFAULT_HOTSPOT);
        p.icon = icon === 'none' ? '' : icon;
        item.noIcon = icon === 'none';
      }
    }
    item.color = item.kind === 'picture' ? null
      : item.kind === 'point' ? iconColor(p)
      : item.kind === 'shape' && (p['fill-opacity'] ?? 1) > 0 && p.fill ? p.fill
      : p.stroke || DEFAULT_COLOR;
    items.push(item);
    if (node) byNode.set(node, item);
  }
  return { items, byNode };
}

// Folders as the file has them. Empty folders are left out.
function buildTree(doc, byNode, items) {
  function walk(node) {
    const out = [];
    for (const c of node.children) {
      if (c.localName === 'Folder' || c.localName === 'Document') {
        const children = walk(c);
        if (children.length) out.push({ folder: true, name: childText(c, 'name') || 'Folder', open: childText(c, 'open') === '1', children });
      } else if (byNode.has(c)) {
        out.push(byNode.get(c));
      }
    }
    return out;
  }
  if (!byNode.size) return items; // couldn't match elements to features: a flat list
  let tree = walk(doc.documentElement);
  // The outermost Document or Folder is the file itself; its name is the title.
  while (tree.length === 1 && tree[0].folder) tree = tree[0].children;
  return tree;
}

// Map features for one item, with its style worked out once.
function mapFeatures(item, icons) {
  const p = item.props;
  const sw = p['stroke-width'];
  const base = {
    _i: item.id,
    _name: item.name,
    _st: p.stroke || DEFAULT_COLOR,
    _so: p['stroke-opacity'] ?? 1,
    _sw: sw == null ? 1.5 : Math.max(Number(sw) || 0, 1), // width 0 drawn at 1 px so it doesn't vanish
    _fc: p.fill || DEFAULT_COLOR,
    _fo: p['fill-opacity'] ?? (p.fill ? 1 : 0.25),
  };
  // A shape with no fill and no outline looks like it never loaded.
  if (item.kind === 'shape' && base._fo === 0 && base._so === 0) base._so = 1;
  const icon = icons.get(p.icon);
  const scale = p['icon-scale'] ?? 1;
  // Label colors in files are usually picked to stand out on satellite
  // photos (white, yellow, cyan), so labels use the map's own dark ink.
  const point = {
    _pc: iconColor(p),
    _ps: item.noIcon ? 0 : Math.max(3, 5 * scale),
    _lbl: p['label-scale'] === 0 ? '' : item.name,
  };
  if (icon && scale > 0) {
    Object.assign(point, { _icon: icon.id, _isz: (32 * scale) / Math.max(icon.w, icon.h), _ioff: icon.offset(p) });
  }
  return item.geoms.map((g) => ({
    type: 'Feature',
    geometry: g,
    properties: g.type.endsWith('Point') ? { ...base, ...point } : base,
  }));
}

// Load each distinct icon once. Icons that can't be loaded (old http-only
// sites, Google Earth's built-in root:// icons) are drawn as dots instead.
async function loadIcons(map, items, files) {
  const hrefs = new Set(items.filter((i) => i.kind === 'point' || i.kind === 'mixed').map((i) => i.props.icon).filter(Boolean));
  const icons = new Map();
  let n = 0;
  await Promise.all([...hrefs].slice(0, 60).map(async (href) => {
    let url = files.url(href) || href.trim();
    if (!/^(https?:|blob:)/i.test(url)) return;
    url = url.replace(/^http:/i, 'https:');
    try {
      const res = await Promise.race([
        map.loadImage(url),
        new Promise((_, no) => setTimeout(() => no(new Error('slow')), 5000)),
      ]);
      const img = res.data;
      const id = `kml-icon-${n++}`;
      map.addImage(id, img);
      const w = img.width;
      const h = img.height;
      icons.set(href, {
        id, w, h,
        // KML's hotSpot is the point of the pin, measured from the bottom left.
        offset(p) {
          const [x, y] = p['icon-offset'] || [];
          const [xu, yu] = p['icon-offset-units'] || [];
          if (x == null || y == null) return [0, 0];
          const hx = xu === 'fraction' ? x * w : xu === 'insetPixels' ? w - x : x;
          const hy = yu === 'fraction' ? y * h : yu === 'insetPixels' ? h - y : y;
          return [w / 2 - hx, hy - h / 2];
        },
      });
    } catch { /* fall back to a dot */ }
  }));
  return icons;
}

// Descriptions are HTML from the file. Strip anything that could run code or
// restyle the page, and point pictures inside a KMZ at their copies.
function cleanHtml(html, files) {
  const t = document.createElement('template');
  t.innerHTML = html;
  t.content.querySelectorAll('script, iframe, object, embed, style, link, meta, base, form, frame, frameset').forEach((n) => n.remove());
  for (const n of t.content.querySelectorAll('*')) {
    for (const a of [...n.attributes]) {
      if (/^on/i.test(a.name) || /^\s*(javascript|vbscript|data:text)/i.test(a.value)) n.removeAttribute(a.name);
    }
    if (n.localName === 'img') {
      const local = files.url(n.getAttribute('src'));
      if (local) n.setAttribute('src', local);
    }
    if (n.localName === 'a') { n.target = '_blank'; n.rel = 'noopener noreferrer'; }
  }
  return t.content;
}

function descriptionHtml(p) {
  const d = p.description;
  if (!d) return '';
  return typeof d === 'string' ? d : d.value || '';
}

// ---------------------------------------------------------------------------
// The pane and the map
// ---------------------------------------------------------------------------
export function initKml(map) {
  const pane = document.createElement('aside');
  pane.id = 'kml-pane';
  pane.setAttribute('aria-label', 'KML and KMZ files');
  pane.innerHTML = PANE_HTML;
  document.body.appendChild(pane);

  const $ = (id) => document.getElementById(id);
  const tab = $('kml-tab');
  const body = $('kml-body');
  const input = $('kml-input');
  const status = $('kml-status');
  const treeEl = $('kml-tree');
  const tip = $('tip');

  // Folded away by default, so the map looks as it always has. The pane
  // remembers being open, like the legend does.
  let open = false;
  try { open = localStorage.getItem('wpm.kml') === '1'; } catch { /* ignore */ }
  function setOpen(v) {
    open = v;
    pane.classList.toggle('open', v);
    tab.setAttribute('aria-expanded', String(v));
    tab.title = v ? 'Hide the KML/KMZ pane' : 'Show the KML/KMZ pane';
    body.inert = !v; // keep Tab-key focus out of the pane while it's hidden
    try { localStorage.setItem('wpm.kml', v ? '1' : '0'); } catch { /* ignore */ }
  }
  setOpen(open);
  tab.addEventListener('click', () => setOpen(!open));
  $('kml-hide').addEventListener('click', () => { setOpen(false); tab.focus(); });
  pane.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && open) { setOpen(false); tab.focus(); }
  });

  $('kml-open').addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    input.value = ''; // so choosing the same file again still counts
    if (file) openFile(file);
  });
  $('kml-close').addEventListener('click', closeFile);

  // Fill colors on or off for every shape. Outlines stay; a shape with no
  // outline of its own gets one in its fill color, so it doesn't vanish.
  let fills = true;
  try { fills = localStorage.getItem('wpm.kmlfill') !== '0'; } catch { /* ignore */ }
  const fillsBtn = $('kml-fills');
  function applyFills() {
    fillsBtn.setAttribute('aria-pressed', String(fills));
    fillsBtn.textContent = `Fill colors: ${fills ? 'on' : 'off'}`;
    fillsBtn.title = fills ? 'Turn off the fill colors in shapes' : 'Turn on the fill colors in shapes';
    if (!map.getLayer('kml-fill')) return;
    map.setLayoutProperty('kml-fill', 'visibility', fills ? 'visible' : 'none');
    const bare = ['all', ['match', ['geometry-type'], ['Polygon', 'MultiPolygon'], true, false], ['==', ['get', '_so'], 0]];
    map.setPaintProperty('kml-line', 'line-opacity', fills ? ['get', '_so'] : ['case', bare, 1, ['get', '_so']]);
    map.setPaintProperty('kml-line', 'line-color', fills ? ['get', '_st'] : ['case', bare, ['get', '_fc'], ['get', '_st']]);
  }
  fillsBtn.addEventListener('click', () => {
    fills = !fills;
    try { localStorage.setItem('wpm.kmlfill', fills ? '1' : '0'); } catch { /* ignore */ }
    applyFills();
  });
  applyFills();

  // Drag a file onto the page to open it.
  const isFileDrag = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  window.addEventListener('dragover', (e) => { if (isFileDrag(e)) e.preventDefault(); });
  window.addEventListener('drop', (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    const file = [...e.dataTransfer.files].find((f) => /\.(kml|kmz)$/i.test(f.name)) || e.dataTransfer.files[0];
    if (file) openFile(file);
  });

  // ---- The open file ----
  let current = null; // { items, files, icons, title }
  let popup = null;
  let token = 0;

  function show(state) {
    $('kml-empty').hidden = state !== 'empty';
    $('kml-file').hidden = state === 'empty';
    $('kml-close').hidden = state !== 'file';
    $('kml-fills').hidden = state !== 'file' || !current?.items.some((i) => i.kind === 'shape' || i.kind === 'mixed');
  }

  async function openFile(file) {
    const my = ++token;
    closeFile();
    setOpen(true);
    show('loading');
    $('kml-title').textContent = plainName(file.name);
    status.textContent = file.size > 5e6 ? 'Opening… Big files can take a minute.' : 'Opening…';
    treeEl.replaceChildren();
    // Let "Opening…" show before the heavy reading starts.
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 30)));
    let read;
    try {
      read = await readFile(file);
    } catch (err) {
      if (my !== token) return;
      console.warn('KML/KMZ could not be opened', err);
      status.textContent = err.libs
        ? 'The tools for reading KML files didn’t load. Check the internet connection and try again.'
        : 'This file couldn’t be opened. It may not be a KML or KMZ file, or it may be damaged.';
      $('kml-close').hidden = false;
      return;
    }
    if (my !== token) { read.files.revoke(); return; }
    const { doc, files, geojson } = read;
    const { items, byNode } = buildItems(doc, geojson, files);
    const title = plainName(fileTitle(doc) || file.name);
    const icons = await loadIcons(map, items, files);
    if (my !== token) { files.revoke(); icons.forEach((i) => map.removeImage(i.id)); return; }
    for (const item of items) if (item.kind !== 'picture') item.features = mapFeatures(item, icons);
    current = { items, files, icons, title };

    $('kml-title').textContent = title;
    status.textContent = summary(doc, items);
    renderTree(buildTree(doc, byNode, items));
    show('file');
    whenStyleReady(() => {
      if (current?.items !== items) return;
      addLayers();
      applyFills();
      refresh();
    });
  }

  function summary(doc, items) {
    if (!items.length) return 'This file has nothing this map can show: no places, lines, shapes or pictures.';
    const count = (k) => items.filter((i) => i.kind === k).length;
    const parts = [];
    const say = (n, one, many) => n && parts.push(`${n.toLocaleString()} ${n === 1 ? one : many}`);
    say(count('point'), 'place', 'places');
    say(count('line'), 'line', 'lines');
    say(count('shape'), 'shape', 'shapes');
    say(count('mixed'), 'group of shapes', 'groups of shapes');
    say(count('picture'), 'picture', 'pictures');
    let text = `${parts.join(', ')}.`;
    const off = items.filter((i) => !i.on).length;
    if (off) text += ` ${off === items.length ? 'Everything' : `${off.toLocaleString()} of them`} start${off === 1 ? 's' : ''} hidden, as the file was saved. Tick a box to show it.`;
    const legends = doc.getElementsByTagName('ScreenOverlay').length;
    const links = doc.getElementsByTagName('NetworkLink').length;
    const skipped = [];
    if (legends) skipped.push(`${legends} on-screen legend${legends === 1 ? '' : 's'}`);
    if (links) skipped.push(`${links} link${links === 1 ? '' : 's'} to other files`);
    if (skipped.length) text += ` Not shown: ${skipped.join(' and ')}.`;
    return text;
  }

  function closeFile() {
    popup?.remove();
    popup = null;
    removeLayers();
    if (current) {
      current.files.revoke();
      current.icons.forEach((i) => map.hasImage(i.id) && map.removeImage(i.id));
    }
    current = null;
    treeEl.replaceChildren();
    show('empty');
  }

  function whenStyleReady(fn) {
    if (map.isStyleLoaded()) fn();
    else map.once('idle', fn);
  }

  // ---- Drawing ----
  // These go on top of everything else on the map, labels included.
  function addLayers() {
    if (map.getSource(SRC)) return;
    map.addSource(SRC, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    const isType = (...t) => ['match', ['geometry-type'], t, true, false];
    map.addLayer({
      id: 'kml-fill', type: 'fill', source: SRC, filter: isType('Polygon', 'MultiPolygon'),
      paint: { 'fill-color': ['get', '_fc'], 'fill-opacity': ['get', '_fo'] },
    });
    // Polygon outlines are a line layer too: fill-outline-color is only 1 px.
    map.addLayer({
      id: 'kml-line', type: 'line', source: SRC,
      filter: isType('LineString', 'MultiLineString', 'Polygon', 'MultiPolygon'),
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': ['get', '_st'], 'line-opacity': ['get', '_so'], 'line-width': ['get', '_sw'] },
    });
    map.addLayer({
      id: 'kml-point', type: 'circle', source: SRC,
      filter: ['all', isType('Point', 'MultiPoint'), ['!', ['has', '_icon']], ['>', ['get', '_ps'], 0]],
      paint: {
        'circle-color': ['get', '_pc'],
        'circle-radius': ['get', '_ps'],
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 1.5,
      },
    });
    map.addLayer({
      id: 'kml-icon', type: 'symbol', source: SRC,
      filter: ['all', isType('Point', 'MultiPoint'), ['has', '_icon']],
      layout: {
        'icon-image': ['get', '_icon'],
        'icon-size': ['get', '_isz'],
        'icon-offset': ['array', 'number', 2, ['get', '_ioff']],
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
      },
    });
    map.addLayer({
      id: 'kml-label', type: 'symbol', source: SRC,
      filter: ['all', isType('Point', 'MultiPoint'), ['!=', ['get', '_lbl'], '']],
      layout: {
        'text-field': ['get', '_lbl'],
        'text-font': ['Noto Sans Regular'],
        'text-size': 12,
        // Beside a pin or dot; centered on the spot when there's no icon.
        'text-anchor': ['case', ['==', ['get', '_ps'], 0], 'center', 'left'],
        'text-offset': ['case', ['==', ['get', '_ps'], 0], ['literal', [0, 0]], ['literal', [0.9, 0]]],
        'text-max-width': 12,
        'text-optional': true,
      },
      paint: { 'text-color': '#2e2833', 'text-halo-color': 'rgba(255,255,255,0.9)', 'text-halo-width': 1.4 },
    });
  }

  function removeLayers() {
    const style = map.getStyle();
    for (const l of style?.layers || []) if (l.id.startsWith('kml-')) map.removeLayer(l.id);
    for (const id of Object.keys(style?.sources || {})) if (id === SRC || id.startsWith('kml-')) map.removeSource(id);
  }

  // Show what's ticked.
  function refresh() {
    if (!current || !map.getSource(SRC)) return;
    const features = [];
    for (const item of current.items) {
      if (item.on && item.features) for (const f of item.features) features.push(f); // some items have 100,000+ pieces
    }
    map.getSource(SRC).setData({ type: 'FeatureCollection', features });
    for (const item of current.items) if (item.kind === 'picture') setPicture(item);
  }

  // Picture overlays sit under the file's shapes, later ones on top.
  function setPicture(item) {
    const id = `kml-pic-${item.id}`;
    if (!item.on) {
      if (map.getLayer(id)) map.removeLayer(id);
      if (map.getSource(id)) map.removeSource(id);
      return;
    }
    if (map.getLayer(id)) return;
    map.addSource(id, { type: 'image', url: item.url, coordinates: item.corners });
    const later = current.items.find((i) => i.kind === 'picture' && i.id > item.id && map.getLayer(`kml-pic-${i.id}`));
    map.addLayer({ id, type: 'raster', source: id, paint: { 'raster-fade-duration': 0 } }, later ? `kml-pic-${later.id}` : 'kml-fill');
  }
  map.on('error', (e) => {
    const m = /^kml-pic-(\d+)$/.exec(e.sourceId || '');
    if (!m || !current) return;
    const row = treeEl.querySelector(`[data-item="${m[1]}"]`);
    if (row && !row.querySelector('.kml-bad')) {
      const bad = document.createElement('small');
      bad.className = 'kml-bad';
      bad.textContent = 'picture didn’t load';
      row.append(bad);
    }
  });

  // ---- Going to things ----
  function bboxOf(items) {
    let w = Infinity; let s = Infinity; let e = -Infinity; let n = -Infinity;
    for (const item of items) {
      const pts = item.kind === 'picture' ? item.corners : null;
      const add = (c) => { w = Math.min(w, c[0]); e = Math.max(e, c[0]); s = Math.min(s, c[1]); n = Math.max(n, c[1]); };
      if (pts) pts.forEach(add);
      else eachCoord(item.geometry, add);
    }
    return Number.isFinite(w) ? [w, Math.max(s, -85), e, Math.min(n, 85)] : null;
  }

  function showPopup(item, lngLat) {
    popup?.remove();
    const box = document.createElement('div');
    box.className = 'kml-pop-body';
    const title = document.createElement('b');
    title.className = 'own-title';
    title.textContent = item.name || 'Unnamed';
    box.append(title);
    const html = descriptionHtml(item.props);
    if (html) {
      const desc = document.createElement('div');
      desc.className = 'kml-desc';
      desc.append(cleanHtml(html, current.files));
      box.append(desc);
    }
    popup = new maplibregl.Popup({ className: 'own-pop kml-pop', maxWidth: '320px', focusAfterOpen: false })
      .setLngLat(lngLat)
      .setDOMContent(box)
      .addTo(map);
    popup.on('close', () => { popup = null; });
  }

  function anchorOf(item) {
    const g = item.geoms?.[0];
    if (g?.type === 'Point') return g.coordinates;
    const b = bboxOf([item]);
    return b && [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
  }

  // Clicking a name in the list opens its popup where it is. The map never
  // moves: no flying or zooming to a file or a place.
  function showItem(item) {
    if (!item.on) setItemOn(item, true);
    if (item.kind === 'picture') return;
    const at = anchorOf(item);
    if (!at) return;
    if (!map.getBounds().contains(at)) {
      status.textContent = `“${item.name || 'That one'}” is outside the part of the map showing now.`;
      return;
    }
    showPopup(item, at);
  }

  map.on('click', (e) => {
    if (!current) return;
    if (e.originalEvent.target.closest?.('.maplibregl-marker, .maplibregl-popup')) return;
    const layers = QUERY_LAYERS.filter((id) => map.getLayer(id));
    const hit = layers.length && map.queryRenderedFeatures(e.point, { layers })[0];
    if (!hit) return;
    const item = current.items[hit.properties._i];
    if (!item) return;
    const at = hit.geometry.type === 'Point' ? hit.geometry.coordinates : e.lngLat;
    showPopup(item, at);
  });

  // Hovering a KML feature shows its name in the tip, in place of the area
  // name, and the pointer shows it can be clicked.
  if (window.matchMedia('(hover: hover)').matches) {
    let over = false;
    map.on('mousemove', (e) => {
      if (!current) return;
      const layers = QUERY_LAYERS.filter((id) => map.getLayer(id));
      const hit = layers.length && map.queryRenderedFeatures(e.point, { layers })[0];
      if (hit) {
        over = true;
        map.getCanvas().style.cursor = 'pointer';
        const name = hit.properties._name;
        if (name && tip) {
          tip.querySelector('b').textContent = name;
          tip.querySelector('small').textContent = 'KML';
          tip.classList.add('show');
        }
      } else if (over) {
        over = false;
        map.getCanvas().style.cursor = '';
      }
    });
  }

  // ---- The list in the pane ----
  function setItemOn(item, v) {
    item.on = v;
    const box = treeEl.querySelector(`[data-item="${item.id}"] input`);
    if (box) box.checked = v;
    syncFolders();
    refresh();
  }

  function leaves(node) {
    return node.folder ? node.children.flatMap(leaves) : [node];
  }

  const folderBoxes = []; // [checkbox, node]
  function syncFolders() {
    for (const [box, node] of folderBoxes) {
      const all = leaves(node);
      const n = all.filter((i) => i.on).length;
      box.checked = n === all.length;
      box.indeterminate = n > 0 && n < all.length;
    }
  }

  function swatch(item) {
    const s = document.createElement('i');
    s.className = `kml-sw kml-sw-${item.noIcon && item.kind === 'point' ? 'label' : item.kind}`;
    if (item.color) s.style.setProperty('--c', item.color);
    s.setAttribute('aria-hidden', 'true');
    return s;
  }

  const KIND_WORD = { point: 'place', line: 'line', shape: 'shape', mixed: 'shapes', picture: 'picture' };

  function renderRows(nodes, ul) {
    const shownNodes = nodes.slice(0, MAX_ROWS);
    for (const node of shownNodes) {
      const li = document.createElement('li');
      const row = document.createElement('div');
      row.className = 'kml-row';
      const box = document.createElement('input');
      box.type = 'checkbox';
      const name = document.createElement('button');
      name.type = 'button';
      name.className = 'kml-name';
      if (node.folder) {
        const twist = document.createElement('button');
        twist.type = 'button';
        twist.className = 'kml-twist';
        twist.setAttribute('aria-expanded', 'false');
        twist.setAttribute('aria-label', `Show what's in ${node.name}`);
        twist.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';
        box.setAttribute('aria-label', `Show ${node.name} on the map`);
        name.textContent = node.name;
        name.title = 'Show or hide what’s in this folder';
        const kids = document.createElement('ul');
        kids.className = 'kml-list';
        kids.hidden = true;
        const toggle = (v) => {
          if (v && !kids.childElementCount) renderRows(node.children, kids);
          kids.hidden = !v;
          twist.setAttribute('aria-expanded', String(v));
        };
        twist.addEventListener('click', () => toggle(kids.hidden));
        box.addEventListener('change', () => {
          for (const i of leaves(node)) i.on = box.checked;
          treeEl.querySelectorAll('[data-item] input').forEach((b) => {
            b.checked = current.items[b.closest('[data-item]').dataset.item].on;
          });
          syncFolders();
          refresh();
        });
        name.addEventListener('click', () => toggle(kids.hidden));
        row.append(twist, box, name);
        li.append(row, kids);
        folderBoxes.push([box, node]);
        if (node.open) toggle(true);
      } else {
        row.dataset.item = node.id;
        box.checked = node.on;
        box.setAttribute('aria-label', `Show ${node.name || KIND_WORD[node.kind]} on the map`);
        box.addEventListener('change', () => setItemOn(node, box.checked));
        name.textContent = node.name || `Unnamed ${KIND_WORD[node.kind]}`;
        if (!node.name) name.classList.add('kml-unnamed');
        name.title = 'Show its details';
        name.addEventListener('click', () => showItem(node));
        const gap = document.createElement('span');
        gap.className = 'kml-gap';
        row.append(gap, box, swatch(node), name);
        li.append(row);
      }
      ul.append(li);
    }
    if (nodes.length > shownNodes.length) {
      const more = document.createElement('li');
      more.className = 'kml-note kml-more';
      more.textContent = `…and ${(nodes.length - shownNodes.length).toLocaleString()} more, not listed here but drawn on the map.`;
      ul.append(more);
    }
    syncFolders();
  }

  function renderTree(tree) {
    folderBoxes.length = 0;
    treeEl.replaceChildren();
    renderRows(tree, treeEl);
  }

  return { open: () => setOpen(true), close: () => setOpen(false), openFile, closeFile };
}
