// Map page: loads approved events from the API, shows them as clustered markers
// (or a heatmap), filters by year/category/tag/text and lists them below the map.
// The events arrive in chunks (see events-data.js): the first one is drawn at
// once and the others are added as they come in; everything works meanwhile.
/* global L, noUiSlider */
import { createCollectionAdder } from "./collection-add.js";
import { BASEMAPS, addBasemapSwitcher } from "./basemaps.js";
import { createTimeline } from "./timeline.js";
import { branchEventIds, createTagTree, fetchTagTree, findNode, pathTo } from "./tag-tree.js";
import { chunkOrder, compareEvents, decodeCore, formatYear, getJson, getJsonRetry, mergeSorted } from "./events-data.js";

// Map zoom when an event is picked in the search or on the timeline: 9 is twice
// the scale of the earlier 8 (each zoom level doubles it), about a city.
const CLICK_ZOOM = 9;

const CATEGORY_LABELS = {
  military: "Military",
  diplomatic: "Diplomatic",
  naval: "Naval",
  scientific: "Scientific",
  natural: "Natural",
  disaster: "Disaster",
  other: "Other",
};

const state = {
  events: [], // loaded so far, sorted by year and title
  total: 0, // events on the map once every chunk has arrived
  loading: false, // chunks still on their way
  textsLoading: false, // the short descriptions are still on their way
  eventsById: new Map(),
  markersById: new Map(),
  tagsById: new Map(),
  filtered: [],
  yearFrom: -Infinity,
  yearTo: Infinity,
  category: "all",
  tagIds: [], // selected tags (see "tags" below)
  tagMode: "any", // an event needs "any" or "all" of them
  tagCounts: new Map(), // tag id -> events matching the other filters
  // A part of the selected tag picked in its tree (Operation Barbarossa within
  // World War II): { qid, label, path, tagId, ids: Set of event ids } or null.
  part: null,
  query: "",
  heatmap: false,
  major: false, // "Major events": only the most important events for the zoom (see majorMinFor)
  majorMin: 0, // the importance bucket shown at the current zoom while "major" is on
  colorByYear: false,
  // Years the colour scale spans: the earliest and latest event currently shown.
  colorFrom: 0,
  colorTo: 0,
  colorLock: null, // [from, to]: keeps the colours fixed while the time-lapse runs
  openId: null,
};

// ------------------------------------------------------------ year colours

// The scale runs once through the spectrum: red (earliest) → violet (latest). It is not
// linear in years: it has the same breakpoints as the year slider (see sliderRange), so
// the modern centuries, where most events are, get as much of the spectrum as they get
// room on the slider.
const HUE_SPAN = 280;
let colorPoints = [[0, 0], [1, 1]]; // [year, position 0–1 on the scale], ascending

function colorPointsFor(from, to) {
  const range = sliderRange(from, to);
  const points = [[range.min, 0], [range.max, 1]];
  Object.keys(range).forEach((key) => {
    if (key.endsWith("%")) points.push([range[key], parseFloat(key) / 100]);
  });
  return points.sort((a, b) => a[0] - b[0]);
}

/** Where a year sits on the colour scale: 0 (earliest shown) to 1 (latest). */
function yearToPosition(year) {
  const points = colorPoints;
  if (year <= points[0][0]) return 0;
  for (let i = 1; i < points.length; i += 1) {
    if (year <= points[i][0]) {
      const [y0, t0] = points[i - 1];
      const [y1, t1] = points[i];
      return t0 + ((year - y0) / (y1 - y0)) * (t1 - t0);
    }
  }
  return 1;
}

/** The year at a position of the colour scale (for the legend's ticks). */
function positionToYear(t) {
  const points = colorPoints;
  for (let i = 1; i < points.length; i += 1) {
    if (t <= points[i][1]) {
      const [y0, t0] = points[i - 1];
      const [y1, t1] = points[i];
      return y0 + ((t - t0) / (t1 - t0)) * (y1 - y0);
    }
  }
  return points[points.length - 1][0];
}

function hueForYear(year) {
  if (state.colorTo - state.colorFrom <= 0) return 0;
  return Math.round(yearToPosition(year) * HUE_SPAN);
}

const yearColor = (year) => `hsl(${hueForYear(year)} 85% 45%)`;
const hueColor = (hue) => `hsl(${hue} 85% 45%)`;

/** In colour mode a year label gets its year's colour, so the list matches the map. */
function paintYearPill(pill, year) {
  pill.classList.toggle("year-pill-colored", state.colorByYear);
  pill.style.background = state.colorByYear ? yearColor(year) : "";
}

// ------------------------------------------------------------------ helpers

/** Create an element with optional class and text (never parses HTML). */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function safeWikipediaUrl(url) {
  return /^https:\/\/en\.wikipedia\.org\/wiki\//.test(url) ? url : null;
}

function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

// ---------------------------------------------------------------------- map

// A shared link can carry the view: ?view=5/48.2/16.4&base=terrain&heat=1&color=1
// (zoom/latitude/longitude, map style, heatmap on, colour by year on or off).
const urlParams = new URLSearchParams(window.location.search);
const MIN_ZOOM = 2;
const MAX_ZOOM = 18;

function parseView(text) {
  const m = /^(\d{1,2}(?:\.\d+)?)\/(-?\d{1,2}(?:\.\d+)?)\/(-?\d{1,3}(?:\.\d+)?)$/.exec(text || "");
  if (!m) return null;
  const view = { zoom: Number(m[1]), lat: Number(m[2]), lng: Number(m[3]) };
  if (view.zoom < MIN_ZOOM || view.zoom > MAX_ZOOM || Math.abs(view.lat) > 90 || Math.abs(view.lng) > 200) return null;
  return view;
}

const linkedView = parseView(urlParams.get("view"));
// A link's map style applies to this visit only: it is not saved over the visitor's own choice.
const linkedBase = Object.keys(BASEMAPS).includes(urlParams.get("base")) ? urlParams.get("base") : null;
// The embeddable map (/embed): no site around it, just the map and its panels.
const EMBED = document.body.classList.contains("page-embed");

const map = L.map("map", {
  center: linkedView ? [linkedView.lat, linkedView.lng] : [30, 10],
  zoom: linkedView ? linkedView.zoom : 3,
  minZoom: MIN_ZOOM,
  maxZoom: MAX_ZOOM,
  worldCopyJump: true,
  maxBounds: [[-90, -200], [90, 200]],
  maxBoundsViscosity: 0.8,
  zoomControl: false, // re-added bottom-right so the filter panel doesn't cover it
});
// The base map switcher is a segmented pill top right; zoom is a stacked pill bottom right.
addBasemapSwitcher(map, { initial: linkedBase }).setPosition("topright");
L.control.zoom({ position: "bottomright" }).addTo(map);

// Bumped whenever the markers in the clusters change or the colours are re-based, so
// the cached cluster summaries below are never out of date.
let clusterEpoch = 0;
const clusterSummaries = new WeakMap();

/** What a cluster's icon needs, from one pass over its markers (kept while they stay the same). */
function clusterSummary(cluster, count) {
  const cached = clusterSummaries.get(cluster);
  if (cached && cached.count === count && cached.epoch === clusterEpoch) return cached;
  const markers = cluster.getAllChildMarkers();
  const first = markers[0].options.category;
  const byYear = state.colorByYear;
  let single = true;
  let hueSum = 0;
  markers.forEach((m) => {
    if (m.options.category !== first) single = false;
    if (byYear) hueSum += hueForYear(m.options.year);
  });
  const summary = {
    count,
    epoch: clusterEpoch,
    category: single ? first : null, // null = a mix of categories
    hue: Math.round(hueSum / markers.length), // the average colour of the events in it
  };
  clusterSummaries.set(cluster, summary);
  return summary;
}

const clusters = L.markerClusterGroup({
  showCoverageOnHover: false,
  maxClusterRadius: 45,
  spiderfyOnMaxZoom: true,
  chunkedLoading: true,
  iconCreateFunction(cluster) {
    const count = cluster.getChildCount();
    const size = count < 10 ? "small" : count < 100 ? "medium" : "large";
    const summary = clusterSummary(cluster, count);
    if (state.colorByYear) {
      return L.divIcon({
        // Only numbers we computed go into this HTML – safe.
        html: `<span class="cluster-year-fill" style="background:${hueColor(summary.hue)}">${count}</span>`,
        className: `cluster cluster-year cluster-${size}`,
        iconSize: L.point(40, 40),
      });
    }
    // All events of one category: the cluster takes that category's colour.
    // Mixed clusters keep the default colour (which matches no category).
    const catClass = summary.category ? ` cluster-cat cluster-cat-${summary.category}` : "";
    return L.divIcon({
      html: `<span>${count}</span>`, // a number we computed – safe
      className: `cluster cluster-${size}${catClass}`,
      iconSize: L.point(40, 40),
    });
  },
}).addTo(map);

let heatLayer = null;

/**
 * The heatmap's colour ramp from the category tint tokens, resolved for the current theme
 * (canvas cannot read CSS variables). The heat canvas keeps only the colour of each stop,
 * not its alpha, so a tint draws in its category's colour.
 */
function heatGradient() {
  const probe = document.createElement("span");
  probe.hidden = true;
  document.body.append(probe);
  const colour = (name) => {
    probe.style.color = `var(--cat-${name}-tint)`;
    const value = getComputedStyle(probe).color;
    if (value.startsWith("rgb")) return value;
    // color-mix() computes to color(srgb r g b / a) in current browsers: keep its rgb part
    const srgb = value.match(/^color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)/);
    if (srgb) return `rgb(${srgb.slice(1).map((v) => Math.round(Number(v) * 255)).join(", ")})`;
    probe.style.color = `var(--cat-${name})`; // anything else: the solid category colour
    return getComputedStyle(probe).color;
  };
  const gradient = { 0.35: colour("naval"), 0.6: colour("scientific"), 0.8: colour("natural"), 1: colour("military") };
  probe.remove();
  return gradient;
}

// The heatmap has no markers, so a click looks for events right under the pointer:
// one opens it, several close together zoom in, none does nothing.
const HEAT_CLICK_RADIUS = 14; // px

/** Shown events within the click radius of a pixel; only those inside the map's view are projected. */
function heatHitsAt(point, firstOnly = false) {
  const bounds = map.getBounds().pad(0.05);
  const hits = [];
  for (const event of state.filtered) {
    if (!bounds.contains([event.lat, event.lon])) continue;
    const distance = map.latLngToContainerPoint([event.lat, event.lon]).distanceTo(point);
    if (distance > HEAT_CLICK_RADIUS) continue;
    hits.push({ event, distance });
    if (firstOnly) break;
  }
  return hits;
}

map.on("click", (e) => {
  if (!state.heatmap || herePicking) return;
  const hits = heatHitsAt(e.containerPoint);
  if (!hits.length) return;
  hits.sort((a, b) => a.distance - b.distance);
  const sameSpot = hits.every((h) => h.event.lat === hits[0].event.lat && h.event.lon === hits[0].event.lon);
  if (hits.length === 1 || sameSpot || map.getZoom() >= map.getMaxZoom()) {
    showEvent(hits[0].event.id, { zoom: map.getZoom() });
  } else {
    map.flyTo(e.latlng, Math.min(map.getZoom() + 2, map.getMaxZoom()), { duration: 0.6 });
  }
});

// …and the pointer becomes a hand over a spot where clicking does something.
let heatHover = 0;
map.on("mousemove", (e) => {
  if (!state.heatmap || heatHover) return;
  heatHover = requestAnimationFrame(() => {
    heatHover = 0;
    const near = heatHitsAt(e.containerPoint, true).length > 0;
    map.getContainer().classList.toggle("heat-clickable", near);
  });
});

// Pop-out timeline of the events shown (only while there are few of them).
const timeline = createTimeline({
  map,
  limit: 1000, // crowded labels turn into dots, so the timeline stays readable
  onSelect: (id) => showEvent(id, { zoom: CLICK_ZOOM }),
  colorFor: (item) => (state.colorByYear ? yearColor(item.year) : null),
});

const MARKER_ICON = { iconSize: [18, 18], iconAnchor: [9, 9], popupAnchor: [0, -9] };
const categoryIcons = new Map();
const hueIcons = new Map(); // at most HUE_SPAN + 1 icons, shared by all markers

function markerIcon(category) {
  if (!categoryIcons.has(category)) {
    categoryIcons.set(category, L.divIcon({ className: `marker marker-${category}`, ...MARKER_ICON }));
  }
  return categoryIcons.get(category);
}

function yearIcon(year) {
  const hue = hueForYear(year);
  if (!hueIcons.has(hue)) {
    hueIcons.set(hue, L.divIcon({
      className: "marker marker-year",
      html: `<span class="marker-year-fill" style="background:${hueColor(hue)}"></span>`,
      ...MARKER_ICON,
    }));
  }
  return hueIcons.get(hue);
}

// ------------------------------------------------------------ year legend

// Bottom right, above the zoom buttons: the filter panel covers the left side.
const legend = L.control({ position: "bottomright" });
legend.onAdd = () => {
  const box = el("div", "year-legend");
  box.append(el("span", "year-legend-title", "Colour = year"));
  const bar = el("div", "year-legend-bar");
  const stops = Array.from({ length: 8 }, (_, i) => hueColor(Math.round((i / 7) * HUE_SPAN)));
  bar.style.background = `linear-gradient(to right, ${stops.join(", ")})`;
  box.append(bar, el("div", "year-legend-ticks"), el("span", "year-legend-span"));
  L.DomEvent.disableClickPropagation(box);
  return box;
};

function updateLegend() {
  const box = legend.getContainer();
  if (!box) return;
  const { colorFrom: from, colorTo: to } = state;
  const ticks = box.querySelector(".year-legend-ticks");
  const span = box.querySelector(".year-legend-span");
  if (!state.filtered.length) {
    ticks.replaceChildren(el("span", null, "No events"));
    span.textContent = "";
    return;
  }
  const count = to - from >= 4 ? 5 : to > from ? 2 : 1;
  // Ticks at equal steps of the colour scale (not of the years), so each tick sits under its own colour.
  const values = [];
  for (let i = 0; i < count; i += 1) {
    const year = i === 0 ? from : i === count - 1 ? to : Math.round(positionToYear(i / (count - 1)));
    if (!values.length || values[values.length - 1] !== year) values.push(year);
  }
  ticks.replaceChildren(...values.map((year) => {
    const tick = el("span", "year-legend-tick", formatYear(year));
    tick.style.color = yearColor(year);
    return tick;
  }));
  const years = to - from;
  span.textContent = years > 0 ? `${years.toLocaleString()} years, earliest → latest shown` : "All in one year";
}

function updateColorRange() {
  let from = Infinity;
  let to = -Infinity;
  if (state.colorLock) {
    [from, to] = state.colorLock;
  } else {
    state.filtered.forEach((e) => {
      if (e.year < from) from = e.year;
      if (e.year > to) to = e.year;
    });
  }
  const nextFrom = Number.isFinite(from) ? from : 0;
  const nextTo = Number.isFinite(to) ? to : 0;
  if (nextFrom !== state.colorFrom || nextTo !== state.colorTo) clusterEpoch += 1;
  state.colorFrom = nextFrom;
  state.colorTo = nextTo;
  colorPoints = colorPointsFor(nextFrom, nextTo);
}

function popupContent(event) {
  const box = el("div", "popup");
  box.append(el("strong", "popup-title", event.title));
  box.append(el("span", "popup-year", event.date || event.display_year));
  if (event.excerpt) box.append(el("p", "popup-summary", event.excerpt));
  const button = el("button", "popup-btn", "View details →");
  button.type = "button";
  button.addEventListener("click", () => showEvent(event.id));
  box.append(button);
  return box;
}

function createMarker(event) {
  return L.marker([event.lat, event.lon], { icon: markerIcon(event.category), title: event.title, year: event.year, category: event.category })
    .bindPopup(() => popupContent(event), { maxWidth: 300 });
}

// ------------------------------------------------------------------ sidebar

const sidebar = document.getElementById("sidebar");
const sidebarContent = document.getElementById("sidebar-content");

const detailsCache = new Map();

// The data this page shows: every approved event, or one collection's entries
// (whose list already carries the full text, so no details are fetched).
const MAP_ELEMENT = document.getElementById("map");
const EVENTS_URL = MAP_ELEMENT.dataset.eventsUrl;
const FULL_TEXT = MAP_ELEMENT.dataset.fullText === "1";
// "Add to collection": only on the main map (a collection's map has no URL for it).
const collectionAdder = createCollectionAdder(MAP_ELEMENT.dataset.collectionsUrl);

const safeWebUrl = (url) => (/^https?:\/\//.test(url || "") ? url : null);

async function loadDetails(id) {
  if (FULL_TEXT) {
    const event = state.eventsById.get(id);
    return event ? { summary: event.summary || event.excerpt, country: null } : null;
  }
  if (!detailsCache.has(id)) {
    detailsCache.set(id, getJson(`/api/events/${id}`).catch((error) => {
      console.error(error);
      detailsCache.delete(id);
      return null;
    }));
  }
  return detailsCache.get(id);
}

/**
 * Open an event on the right. ``record`` (default): the address gets ``?event=``, as a new
 * history entry when no event was open (so Back returns to the map as it was), else
 * replacing the current one. popstate passes ``record: false``: the address is already right.
 */
function showEvent(id, { fly = true, zoom = 6, record = true } = {}) {
  const event = state.eventsById.get(id);
  if (!event) return;

  const parts = [];
  const pill = el("span", "year-pill", event.date || event.display_year);
  paintYearPill(pill, event.year);
  parts.push(pill);
  parts.push(el("h3", "detail-title", event.title));

  const meta = el("p", "detail-meta");
  const badge = el("span", `badge badge-${event.category}`, CATEGORY_LABELS[event.category]);
  meta.append(badge, ` ${event.lat.toFixed(4)}, ${event.lon.toFixed(4)}`);
  const country = el("span");
  meta.append(country);
  parts.push(meta);

  // The list only carries an excerpt; the full text is fetched on demand.
  const summary = el("p", "detail-summary", event.excerpt);
  parts.push(summary);
  loadDetails(id).then((details) => {
    if (!details || state.openId !== id) return;
    summary.textContent = details.summary;
    if (details.country) country.textContent = ` · ${details.country}`;
  });

  if (event.tags.length) {
    const tags = el("p", "tag-list");
    event.tags.forEach((tagId) => {
      const tag = state.tagsById.get(tagId);
      if (tag) tags.append(tagButton(tag));
    });
    parts.push(tags);
  }

  if (event.note) {
    const note = el("div", "detail-note");
    note.append(el("strong", null, "Note from the collection: "), event.note);
    parts.push(note);
  }
  if (event.moved) parts.push(el("p", "form-hint", "Placed at other coordinates in this collection."));

  const actions = el("div", "detail-actions");
  const wiki = safeWikipediaUrl(event.wiki_url);
  if (wiki) {
    const link = el("a", "btn btn-primary", "Read on Wikipedia");
    link.href = wiki;
    link.target = "_blank";
    link.rel = "noopener";
    actions.append(link);
  }
  const source = !wiki && safeWebUrl(event.link);
  if (source) {
    const link = el("a", "btn btn-primary", "Open the source");
    link.href = source;
    link.target = "_blank";
    link.rel = "noopener noreferrer nofollow ugc";
    actions.append(link);
  }
  const maps = el("a", "btn btn-secondary", "Google Maps");
  maps.href = `https://www.google.com/maps?q=${event.lat},${event.lon}`;
  maps.target = "_blank";
  maps.rel = "noopener";
  actions.append(maps);
  if (!FULL_TEXT) {
    // Main-map events have their own page, the link to share or bookmark.
    const page = el("a", "btn btn-secondary", "Event page");
    page.href = `/event/${encodeURIComponent(id)}`;
    if (EMBED) { page.target = "_blank"; page.rel = "noopener"; } // never inside the frame
    actions.append(page);
  }
  parts.push(actions);
  const adder = collectionAdder.control(id);
  if (adder) parts.push(adder);
  if (!FULL_TEXT) {
    // The form is on the event's page (#report).
    const report = el("p", "detail-report");
    const reportLink = el("a", null, "Report a problem with this event");
    reportLink.href = `/event/${encodeURIComponent(id)}#report`;
    if (EMBED) { reportLink.target = "_blank"; reportLink.rel = "noopener"; }
    report.append(el("i", "fas fa-flag"), " ", reportLink);
    report.firstChild.setAttribute("aria-hidden", "true");
    parts.push(report);
  }

  const newEvent = state.openId !== id;
  state.openId = id;
  lastOpenedId = id;
  showSelection(event);
  sidebarContent.replaceChildren(...parts);
  const wasHidden = sidebar.hidden;
  if (wasHidden) {
    // Remembered to give the focus back on close (a dot's popup button is gone by then: the dot gets it).
    const active = document.activeElement;
    sheetOpener = active && active !== document.body && !active.closest(".leaflet-popup") ? active : null;
  }
  sidebar.hidden = false;
  document.body.classList.add("sidebar-open");
  if (isPhone()) {
    setFiltersOpen(false);
    if (newEvent) sidebarContent.scrollTop = 0;
    openSheet(wasHidden);
  }
  if (wasHidden) sidebar.focus({ preventScroll: true }); // the focus moves into the details

  if (record) {
    const url = new URL(window.location);
    const hadEvent = url.searchParams.has("event");
    url.searchParams.set("event", id);
    if (url.href !== window.location.href) history[hadEvent ? "replaceState" : "pushState"](null, "", url);
  }

  if (fly) {
    map.closePopup();
    flyToVisible([event.lat, event.lon], Math.max(map.getZoom(), zoom), { duration: 0.8 });
  }
  timeline.setActive(id);
}

// The event that is open on the right is marked on whatever shows it right now: while
// it is bundled, the cluster it is in ("3") pulses; once you zoom in far enough to see
// its own dot, that dot gets a ring in the event's colour. The mark is part of that
// cluster or dot, so it moves with it while zooming, and it moves on to the new cluster
// or dot after every zoom or pan. In the heatmap (no markers) the dot is shown on its own.
let selectedId = null;
let lastOpenedId = null; // the last event whose details were open: "What happened here?" starts there
let ringed = null; // the cluster or marker that carries the ring
let standalone = null; // the selected marker, shown outside the clusters (heatmap, filtered out)
let clustersLoading = false; // a chunked addLayers() is still running
let rebuildQueued = false; // the filters changed meanwhile: rebuild once it is done
let lastClusterProgress = 0; // when that batch last reported (to notice one that never finishes)

function dropStandalone() {
  if (standalone) {
    map.removeLayer(standalone);
    standalone = null;
  }
}

function placeRing() {
  if (ringed) {
    const old = ringed.getElement?.();
    old?.classList.remove("marker-selected", "ring-colored", "cluster-selected");
    old?.style.removeProperty("--ring-color");
    ringed = null;
  }
  const marker = selectedId === null ? null : state.markersById.get(selectedId);
  if (standalone && standalone !== marker) dropStandalone();
  if (!marker) return;
  // Decided from the filters, not from clusters.hasLayer(): while the clusters are
  // filling up in chunks that is false for markers not added yet, and a marker put on
  // the map by hand that the clusters then also add would get lost when taken off again.
  const inClusters = !state.heatmap && state.filtered.some((e) => e.id === selectedId);
  let layer;
  if (inClusters) {
    dropStandalone();
    if (clustersLoading) return; // placed again once all markers are in
    layer = clusters.getVisibleParent(marker); // its cluster, or the marker itself
  } else {
    if (!map.hasLayer(marker)) marker.addTo(map);
    standalone = marker;
    layer = marker;
  }
  const element = layer?.getElement?.();
  if (!element) return;
  if (layer === marker) {
    // Its own dot: a ring in the event's colour (category, or year when colouring by year).
    const fill = element.querySelector(".marker-year-fill") || element;
    element.style.setProperty("--ring-color", getComputedStyle(fill).backgroundColor);
    element.classList.add("marker-selected", "ring-colored");
  } else {
    element.classList.add("cluster-selected"); // still bundled: the cluster pulses
  }
  // Raised above the others by CSS (z-index on the class), not setZIndexOffset():
  // that also re-positions the layer, and done right after a zoom it snapped the
  // cluster to a stale place while the cluster group was still animating it, so the
  // selected bundle jumped back and forth between regions.
  ringed = layer;
}

// Clusters change (and their icons are rebuilt) on zoom, pan and spiderfy.
map.on("zoomend moveend", placeRing);
clusters.on("animationend spiderfied unspiderfied", placeRing);
// Large sets go into the clusters in chunks; the last call comes just before the
// clusters are put on the map, so the ring is placed right after it.
clusters.options.chunkProgress = (done, total) => {
  lastClusterProgress = Date.now();
  if (done < total) return;
  setTimeout(() => {
    clustersLoading = false;
    if (rebuildQueued) rebuildMarkers(); // the newest filters, now that the batch is finished
    else placeRing();
  });
};

/**
 * markercluster cannot cancel a chunked addLayers() that is still running, and
 * clearLayers() would let its rest land on top of the new set. So a rebuild never starts
 * while a batch runs: it is queued (only the newest state counts) and runs when the
 * batch reports done. A batch that stops reporting for 10 s is given up on.
 */
function clustersBusy() {
  if (clustersLoading && Date.now() - lastClusterProgress > 10000) clustersLoading = false;
  return clustersLoading;
}

function addToClusters(markers) {
  clusterEpoch += 1;
  clustersLoading = true;
  lastClusterProgress = Date.now();
  clusters.addLayers(markers);
}

// The heatmap colours come from theme tokens: redraw it when the theme changes (nav.js
// dispatches "themechange") or when the OS scheme flips while no explicit theme is set.
document.addEventListener("themechange", () => { if (state.heatmap) rebuildMarkers(); });
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { if (state.heatmap) rebuildMarkers(); });

const heatPeakCache = { events: null, size: 0, peak: 1 };
/** Most events in one 6-degree cell: how crowded the busiest place is. */
function heatPeak(events) {
  if (events === state.events && heatPeakCache.events === events && heatPeakCache.size === events.length) {
    return heatPeakCache.peak;
  }
  const cells = new Map();
  let peak = 1;
  for (const e of events) {
    const key = Math.floor(e.lat / 6) * 1000 + Math.floor(e.lon / 6);
    const n = (cells.get(key) || 0) + 1;
    cells.set(key, n);
    if (n > peak) peak = n;
  }
  if (events === state.events) Object.assign(heatPeakCache, { events, size: events.length, peak });
  return peak;
}

/** Replace everything on the map by the markers (or the heatmap) of the current filters. */
function rebuildMarkers() {
  rebuildQueued = false;
  clusterEpoch += 1;
  dropStandalone(); // it goes back into the clusters below (unless the heatmap is on)
  clusters.clearLayers();
  if (heatLayer) {
    map.removeLayer(heatLayer);
    heatLayer = null;
  }
  if (state.heatmap) {
    // The scale follows the data: the busiest spot of the shown events is always red, however
    // few events there are (a war's 1000 look as strong as all 19000), never beyond the full view.
    const max = Math.min(1, Math.max(0.03, heatPeak(state.filtered) / heatPeak(state.events)));
    heatLayer = L.heatLayer(state.filtered.map((e) => [e.lat, e.lon, 0.6]),
      { radius: 25, blur: 18, maxZoom: 10, max, gradient: heatGradient() });
    heatLayer.addTo(map);
  } else {
    // Markers off the map only store their new icon, so this is cheap.
    state.filtered.forEach((e) => {
      state.markersById.get(e.id).setIcon(state.colorByYear ? yearIcon(e.year) : markerIcon(e.category));
    });
    addToClusters(state.filtered.map((e) => state.markersById.get(e.id)));
  }
  placeRing();
}

function showSelection(event) {
  selectedId = event.id;
  placeRing();
}

function releaseSelection() {
  selectedId = null;
  placeRing();
}

// The element that gets the focus back when the details close: the one that had it when
// they opened (a card in the list, a search result), else the event's dot or cluster.
let sheetOpener = null;

function focusAfterClose(id) {
  const usable = (node) => node && node.isConnected && !node.closest("[hidden]") && node.getClientRects().length > 0;
  let target = usable(sheetOpener) ? sheetOpener : null;
  sheetOpener = null;
  if (!target) {
    const marker = id === null ? null : state.markersById.get(id);
    const layer = marker && (map.hasLayer(marker) ? marker : clusters.getVisibleParent(marker));
    const icon = layer?.getElement?.();
    if (usable(icon)) target = icon;
  }
  if (target) target.focus({ preventScroll: MAP_ELEMENT.contains(target) });
  if (!target || document.activeElement !== target) MAP_ELEMENT.focus({ preventScroll: true });
}

function closeSidebar({ record = true } = {}) {
  const closing = state.openId;
  const hadFocus = sidebar.contains(document.activeElement);
  releaseSelection();
  timeline.setActive(null);
  state.openId = null;
  sidebar.hidden = true;
  document.body.classList.remove("sidebar-open");
  resetSheet();
  if (hadFocus) focusAfterClose(closing);
  else sheetOpener = null;
  if (!record) return; // Back/Forward: the address is already right
  const url = new URL(window.location);
  url.searchParams.delete("event");
  history.replaceState(null, "", url);
}

/** Close the details: on a phone the sheet slides away first. */
function dismissSidebar() {
  if (isPhone() && sheet.state !== "closed") changeSheet("closed");
  else closeSidebar();
}

document.getElementById("sidebar-close").addEventListener("click", () => dismissSidebar());
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.defaultPrevented) return;
  if (herePicking) setHerePicking(false);
  else if (isHereShown()) closeHere();
  else if (isNearOpen()) closeNear();
  else if (isPhone() && document.body.classList.contains("filters-open")) setFiltersOpen(false);
  else if (!sidebar.hidden) dismissSidebar();
});

// ------------------------------------------------------------ phone layout
// Up to 860px wide the filters are a drawer over the map and the details a bottom
// sheet with three detents: "peek" shows the date and title, "half" half the screen,
// "full" the whole text. The sheet has a fixed height and moves with a transform only;
// the map flies so the event lands in the part of the map the sheet leaves free.

const phoneQuery = window.matchMedia("(max-width: 860px)");
const isPhone = () => phoneQuery.matches;
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const FAB_SPACE = 56; // px at the top of the map taken by the floating buttons
const SHEET_MS = 380; // --dur-sheet
const sheet = { state: "closed" }; // "closed" | "peek" | "half" | "full"
let sheetCloseTimer = 0;

const sheetHeight = () => sidebar.offsetHeight;

/** Height of the peek: the sheet down to just below the event's title. */
function peekHeight() {
  const title = sidebarContent.querySelector(".detail-title");
  if (!title) return Math.min(120, sheetHeight());
  const below = title.getBoundingClientRect().bottom - sidebar.getBoundingClientRect().top;
  return Math.min(sheetHeight(), Math.round(below + 12));
}

/** The sheet's translateY at a detent: 0 is full, its own height is off the screen. */
function sheetOffset(stateName) {
  const height = sheetHeight();
  if (stateName === "full") return 0;
  if (stateName === "closed") return height;
  const peek = height - peekHeight();
  if (stateName === "peek") return peek;
  return Math.min(peek, Math.max(0, height - Math.round(window.innerHeight / 2))); // half
}

/** Move the sheet; animated with the sheet curve unless the visitor asked for less motion. */
function placeSheet(y, animate) {
  sidebar.classList.toggle("sheet-animating", animate && !reducedMotion.matches);
  sidebar.style.transform = `translateY(${Math.round(y)}px)`;
}

/** Where the sheet is drawn right now, also halfway through an animation. */
function drawnSheetOffset() {
  const { transform } = getComputedStyle(sidebar);
  return transform && transform !== "none" ? new DOMMatrixReadOnly(transform).m42 : sheetOffset(sheet.state);
}

function setSheet(stateName, { animate = true } = {}) {
  sheet.state = stateName;
  sidebar.classList.toggle("sheet-peek", stateName === "peek");
  sidebar.classList.toggle("sheet-half", stateName === "half");
  placeSheet(sheetOffset(stateName), animate);
  // The zoom buttons and the timeline move up above the peek.
  MAP_ELEMENT.style.setProperty("--sheet-covered", `${peekHeight()}px`);
}

function cancelSheetClose() {
  clearTimeout(sheetCloseTimer);
  sheetCloseTimer = 0;
}

/** Show the sheet for a newly shown event: slide in to the peek, or keep its detent. */
function openSheet(fromClosed) {
  cancelSheetClose();
  if (fromClosed || sheet.state === "closed") {
    placeSheet(sheetHeight(), false);
    void sidebar.offsetHeight; // start the slide from below the screen
    setSheet("peek");
  } else {
    setSheet(sheet.state);
  }
}

function resetSheet() {
  cancelSheetClose();
  sheet.state = "closed";
  sidebar.classList.remove("sheet-peek", "sheet-half", "sheet-animating", "sheet-dragging");
  sidebar.style.transform = "";
  MAP_ELEMENT.style.removeProperty("--sheet-covered");
}

/** Pixels at the bottom of the map hidden by the sheet or the filter drawer. */
function coveredBottom() {
  if (!isPhone()) return 0;
  let visible = 0;
  if (!sidebar.hidden && sheet.state !== "closed") visible = sheetHeight() - sheetOffset(sheet.state);
  if (document.body.classList.contains("filters-open")) {
    visible = Math.max(visible, document.getElementById("filters").offsetHeight);
  }
  const rect = MAP_ELEMENT.getBoundingClientRect();
  const covered = rect.bottom - (window.innerHeight - visible);
  return Math.max(0, Math.min(covered, rect.height - FAB_SPACE - 40));
}

/** flyTo, but on a phone the target lands in the middle of the part of the map that is free. */
function flyToVisible(latlng, zoom, options) {
  const shift = isPhone() ? (coveredBottom() - FAB_SPACE) / 2 : 0;
  if (!shift) {
    map.flyTo(latlng, zoom, options);
    return;
  }
  const point = map.project(latlng, zoom).add([0, shift]);
  map.flyTo(map.unproject(point, zoom), zoom, options);
}

/** After the sheet changed size: pan, if needed, so the open event stays in sight. */
function keepOpenEventVisible() {
  const event = state.openId !== null && state.eventsById.get(state.openId);
  if (!event) return;
  const point = map.latLngToContainerPoint([event.lat, event.lon]);
  const bottom = MAP_ELEMENT.clientHeight - coveredBottom();
  if (point.y >= FAB_SPACE && point.y <= bottom - 24) return;
  map.panBy([0, point.y - (FAB_SPACE + bottom) / 2], { duration: 0.3 });
}

function changeSheet(stateName) {
  cancelSheetClose();
  if (stateName === "closed") {
    const closing = state.openId;
    placeSheet(sheetHeight(), true);
    sheetCloseTimer = setTimeout(() => {
      sheetCloseTimer = 0;
      if (state.openId === closing) closeSidebar();
    }, reducedMotion.matches ? 0 : SHEET_MS);
    return;
  }
  setSheet(stateName);
  keepOpenEventVisible();
}

// Drag the sheet by its handle (or anywhere while it peeks or is half open). On release the
// sheet settles on the detent nearest to where the release velocity would carry it. A
// touch during an animation catches the sheet where it is. A tap on the peek opens it more.
let drag = null;
let suppressClick = false;
const DRAG_START = 6; // px before a touch counts as a drag
const DECELERATION = 0.998; // the usual scroll deceleration rate per ms
const project = (velocity) => (velocity * DECELERATION) / (1 - DECELERATION); // px/ms -> px travelled
const DETENTS = ["full", "half", "peek", "closed"];

/** Past the ends the sheet follows the finger less and less. */
const rubberBand = (overshoot, size) => (1 - 1 / ((overshoot * 0.55) / size + 1)) * size;

sidebar.addEventListener("pointerdown", (e) => {
  if (!isPhone() || sheet.state === "closed" || (e.pointerType === "mouse" && e.button !== 0)) return;
  const onHeader = Boolean(e.target.closest(".sidebar-header"));
  if (!onHeader && sheet.state === "full") return; // the full sheet scrolls its text instead
  if (e.target.closest("button, a, input, select, textarea")) return;
  const frozen = sidebar.classList.contains("sheet-animating") || sheetCloseTimer !== 0;
  const offset = drawnSheetOffset();
  if (frozen) {
    cancelSheetClose();
    placeSheet(offset, false); // caught mid-way
  }
  drag = { id: e.pointerId, startY: e.clientY, offset, y: offset, samples: [{ y: e.clientY, t: e.timeStamp }], moved: false, frozen };
});

window.addEventListener("pointermove", (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  const dy = e.clientY - drag.startY;
  if (!drag.moved) {
    if (Math.abs(dy) < DRAG_START) return;
    drag.moved = true;
    cancelSheetClose();
    sidebar.setPointerCapture(e.pointerId);
    sidebar.classList.add("sheet-dragging");
  }
  drag.samples.push({ y: e.clientY, t: e.timeStamp });
  while (drag.samples.length > 2 && e.timeStamp - drag.samples[0].t > 100) drag.samples.shift();
  const size = sheetHeight();
  let y = drag.offset + dy;
  if (y < 0) y = -rubberBand(-y, size);
  else if (y > size) y = size + rubberBand(y - size, size);
  drag.y = y;
  placeSheet(y, false);
});

function endDrag(e) {
  if (!drag || e.pointerId !== drag.id) return;
  const { moved, frozen, y, samples } = drag;
  drag = null;
  sidebar.classList.remove("sheet-dragging");
  if (!moved && !frozen) return;
  suppressClick = true;
  setTimeout(() => { suppressClick = false; }, 0);
  if (e.type === "pointercancel") {
    setSheet(sheet.state);
    return;
  }
  // Release velocity over the last 100 ms, projected to where the sheet would come to rest.
  samples.push({ y: e.clientY, t: e.timeStamp });
  while (samples.length > 2 && e.timeStamp - samples[0].t > 100) samples.shift();
  const first = samples[0];
  const last = samples[samples.length - 1];
  const velocity = moved && last.t > first.t ? (last.y - first.y) / (last.t - first.t) : 0;
  const rest = y + project(velocity);
  changeSheet(DETENTS.reduce((best, name) =>
    (Math.abs(sheetOffset(name) - rest) < Math.abs(sheetOffset(best) - rest) ? name : best)));
}
// On the window: a mouse that leaves the sheet before the drag starts is not captured yet.
window.addEventListener("pointerup", endDrag);
window.addEventListener("pointercancel", endDrag);

sidebar.addEventListener("click", (e) => {
  if (suppressClick) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (!isPhone() || e.target.closest("button, a, input, select")) return;
  if (sheet.state === "peek") changeSheet(sheetOffset("half") < sheetOffset("peek") ? "half" : "full");
  else if (sheet.state === "half") changeSheet("full");
  else if (sheet.state === "full" && e.target.closest(".sidebar-header")) changeSheet("peek");
}, true);

// The keyboard reaches the whole text: tabbing into a peeking or half-open sheet opens it fully.
sidebar.addEventListener("focusin", (e) => {
  if (!isPhone() || (sheet.state !== "peek" && sheet.state !== "half")) return;
  if (sidebarContent.contains(e.target) && e.target.matches(":focus-visible")) changeSheet("full");
});

function setFiltersOpen(open) {
  document.body.classList.toggle("filters-open", open);
  document.querySelector(".filters-fab")?.setAttribute("aria-expanded", String(open));
}

// A tap on the free part of the map closes the drawer.
map.on("click", () => { if (isPhone()) setFiltersOpen(false); });

// Popups pan clear of the floating buttons (read when a popup opens, from the defaults).
// On a phone that is three rows: Filters, Near here / Today, the base map button.
const POPUP_TOP_PHONE = 144;
function updatePopupPadding() {
  L.Popup.prototype.options.autoPanPaddingTopLeft = isPhone() ? L.point(5, POPUP_TOP_PHONE) : null;
}
updatePopupPadding();

// Turning the phone or resizing the window: put the sheet where it belongs.
phoneQuery.addEventListener("change", () => {
  updatePopupPadding();
  setFiltersOpen(false);
  if (!isPhone()) resetSheet();
  else if (!sidebar.hidden) openSheet(true);
});
window.addEventListener("resize", debounce(() => {
  if (isPhone() && !sidebar.hidden && sheet.state !== "closed") setSheet(sheet.state, { animate: false });
}, 150));

/** The phone's Filters button says how many filters are on; the drawer's button how many events. */
function activeFilterCount() {
  const slider = document.getElementById("year-slider")?.noUiSlider;
  let active = 0;
  if (state.category !== "all") active += 1;
  if (state.tagIds.length) active += 1;
  if (state.queryText) active += 1;
  if (state.major) active += 1;
  if (slider) {
    const { min, max } = slider.options.range;
    if (state.yearFrom > min || state.yearTo < max) active += 1;
  }
  return active;
}

function updateFilterSummary() {
  const active = activeFilterCount();
  const fab = document.querySelector(".filters-fab");
  if (fab) {
    fab.querySelector("[data-filters-label]").textContent = active ? `Filters (${active} active)` : "Filters";
    fab.classList.toggle("has-active", active > 0);
  }
  const count = document.querySelector("[data-filters-done-count]");
  if (count) count.textContent = state.filtered.length === 1 ? "1 event" : `${state.filtered.length} events`;
}

// -------------------------------------------------------------- filtering

// ------------------------------------------------------------------ search

const search = {
  terms: [], // lower-case words and "quoted phrases"
  patterns: [], // one {test, all, whole} per term (see matchRanges)
  in: "all", // "all" = titles and descriptions, "title" = titles only
  match: "all", // every term must match, or "any"
  whole: false, // whole words only
  sort: "best",
};

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function parseQuery(text) {
  const terms = [];
  const re = /"([^"]+)"|(\S+)/g;
  let m;
  while ((m = re.exec(text.toLowerCase()))) {
    const term = (m[1] || m[2]).trim();
    if (term) terms.push(term);
  }
  return terms;
}

function setQuery(text) {
  search.terms = parseQuery(text);
  search.patterns = search.terms.map((term) => {
    const body = escapeRegExp(term).replace(/\s+/g, "\\s+");
    return { test: new RegExp(body, "iu"), all: new RegExp(body, "giu"), whole: search.whole };
  });
  state.query = search.terms.join(" ");
  state.queryText = (text || "").trim(); // as typed, for the page address
}

// "Whole words only" is checked by looking at the characters around a match, not with a
// RegExp lookbehind (which throws on Safari before 16.4).
const WORD_BEFORE = /[\p{L}\p{N}]$/u;
const WORD_AFTER = /^[\p{L}\p{N}]/u;

/** [start, end] of every match in the text; with "whole words only" just those not touching a letter or digit. */
function matchRanges(pattern, text) {
  const ranges = [];
  const re = pattern.all;
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text))) {
    const start = m.index;
    const end = start + m[0].length;
    if (!m[0]) {
      re.lastIndex = start + 1;
    } else if (!pattern.whole || (!WORD_BEFORE.test(text.slice(Math.max(0, start - 2), start))
        && !WORD_AFTER.test(text.slice(end, end + 2)))) {
      ranges.push([start, end]);
    } else {
      re.lastIndex = start + 1; // a later match may overlap this one
    }
  }
  return ranges;
}

function patternMatches(pattern, text) {
  return pattern.whole ? matchRanges(pattern, text).length > 0 : pattern.test.test(text);
}

/** Lower-cased texts to search, built once per event. */
function searchText(event) {
  if (event._title === undefined || event._excerpt !== event.excerpt) {
    event._excerpt = event.excerpt;
    event._title = event.title.toLowerCase();
    event._text = `${event.excerpt} ${event.display_year} ${event.date} ${event.year}`.toLowerCase();
  }
  return event;
}

/** 0 = no match; higher = better (title hits count more than description hits). */
function searchScore(event) {
  if (!search.patterns.length) return 1;
  searchText(event);
  let score = 0;
  let hits = 0;
  search.patterns.forEach((pattern, i) => {
    let s = 0;
    if (patternMatches(pattern, event._title)) s = event._title.startsWith(search.terms[i]) ? 4 : 3;
    else if (search.in === "all" && patternMatches(pattern, event._text)) s = 1;
    if (s) hits += 1;
    score += s;
  });
  if (search.match === "all" ? hits < search.patterns.length : hits === 0) return 0;
  return score;
}

// ------------------------------------------------------------------- tags
// Several tags can be selected (shown as chips); an event needs any or all of
// them. The selection lives in the page address (?tag=12&tag=34&tagmode=all),
// so a filtered map can be shared and the browser's Back button undoes a change.

const hasTags = () => state.tagIds.length > 0;

function tagMatch(event) {
  if (state.part && !state.part.ids.has(event.id)) return false;
  if (!state.tagIds.length) return true;
  return state.tagMode === "all"
    ? state.tagIds.every((id) => event.tags.includes(id))
    : state.tagIds.some((id) => event.tags.includes(id));
}

/** "Napoleonic Wars", "Seven Years' War / American Revolutionary War" or "3 tags". */
function tagNames() {
  const names = state.tagIds.map((id) => state.tagsById.get(id)?.name).filter(Boolean);
  if (state.part) return state.part.label;
  if (names.length > 2) return `${names.length} tags`;
  return names.join(state.tagMode === "all" ? " & " : " / ");
}

// ----------------------------------------------------- filters in the URL
// ?tag=176&tag=179&tagmode=all&cat=naval&q=napoleon&from=1805&to=1812 – so a
// filtered map can be shared or bookmarked. A tag change is a new history entry
// (Back undoes it); typing, dragging the slider or a category only update the
// current one, so Back does not step through every keystroke.

const URL_KEYS = ["tag", "tagmode", "part", "cat", "q", "from", "to", "major"];
let restoringUrl = false; // while a link's filters are applied, do not rewrite it

/** The filter part of an address, to tell whether Back/Forward changed the filters. */
const filterKey = (params) => URL_KEYS.map((key) => params.getAll(key).join(",")).join("|");
let appliedFilterKey = filterKey(urlParams);

function filtersFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const year = (key) => (params.has(key) ? parseYearText(params.get(key)) : null);
  const category = params.get("cat");
  return {
    ids: params.getAll("tag").map(Number).filter((id) => state.tagsById.has(id)),
    mode: params.get("tagmode") === "all" ? "all" : "any",
    part: /^Q\d+$/.test(params.get("part") || "") ? params.get("part") : null,
    category: category && CATEGORY_LABELS[category] ? category : "all",
    q: (params.get("q") || "").slice(0, 200),
    from: year("from"),
    to: year("to"),
    // Only the main map has the importance data, and only when the feed carries it (else hidden).
    major: params.get("major") === "1" && Boolean(majorButton) && !majorButton.hidden,
  };
}

function syncUrl(push = false) {
  if (restoringUrl) return;
  const url = new URL(window.location);
  URL_KEYS.forEach((key) => url.searchParams.delete(key));
  state.tagIds.forEach((id) => url.searchParams.append("tag", id));
  if (state.tagMode === "all" && state.tagIds.length > 1) url.searchParams.set("tagmode", "all");
  if (state.part?.qid) url.searchParams.set("part", state.part.qid);
  if (state.category !== "all") url.searchParams.set("cat", state.category);
  if (state.queryText) url.searchParams.set("q", state.queryText);
  if (state.major) url.searchParams.set("major", "1");
  const slider = document.getElementById("year-slider")?.noUiSlider;
  if (slider) {
    // Only years narrowed by hand: the slider's own range follows the tags and search.
    // Compared with the fitted years: a single fitted year is padded by one on each side of the slider.
    const [min, max] = fittedYears || [slider.options.range.min, slider.options.range.max];
    if (state.yearFrom > min) url.searchParams.set("from", state.yearFrom);
    if (state.yearTo < max) url.searchParams.set("to", state.yearTo);
  }
  appliedFilterKey = filterKey(url.searchParams);
  if (url.href === window.location.href) return;
  history[push ? "pushState" : "replaceState"](null, "", url);
}

/** Apply the filters of a link (on load, and when Back/Forward changes the address). */
function applyUrlFilters(filters) {
  appliedFilterKey = filterKey(new URLSearchParams(window.location.search));
  restoringUrl = true;
  try {
    state.tagIds = filters.ids;
    state.tagMode = filters.mode;
    state.part = null;
    state.category = filters.category;
    markCategory(filters.category);
    state.major = filters.major;
    renderMajorToggle();
    ["search", "search-big"].forEach((id) => {
      const input = document.getElementById(id);
      if (input) input.value = filters.q;
    });
    setQuery(filters.q);
    renderTagChips();
    refilter(); // also fits the year slider to the tags and search
    const slider = document.getElementById("year-slider")?.noUiSlider;
    if (slider && (filters.from !== null || filters.to !== null)) {
      const { min, max } = slider.options.range;
      slider.set([filters.from ?? min, filters.to ?? max]); // values outside the range are clamped
    }
  } finally {
    restoringUrl = false;
  }
  if (filters.part && filters.ids.length === 1) restorePart(filters.ids[0], filters.part);
}

/** ?tag=…&part=Q83055: the part is looked up in the tag's tree once that has loaded. */
async function restorePart(tagId, qid) {
  let root;
  try {
    root = await fetchTagTree(tagId);
  } catch {
    return; // the tag alone is still shown
  }
  const node = findNode(root, qid);
  if (!node || state.tagIds.length !== 1 || state.tagIds[0] !== tagId) return;
  restoringUrl = true;
  try {
    setPart(node, root, { push: false, zoom: false });
  } finally {
    restoringUrl = false;
  }
}

function setTags(ids, { push = true } = {}) {
  state.tagIds = [...new Set(ids)].filter((id) => state.tagsById.has(id));
  state.part = null;
  renderTagChips();
  syncUrl(push);
  refilter();
  zoomToTags();
}

// Choosing a tag flies the map to where its events are – but only for regional
// tags (the Russo-Ukrainian War, the American Civil War), not worldwide ones
// (World War II, the Cold War), where the whole map is the right view.
const REGIONAL_LAT_SPAN = 30; // degrees: about a large country or a small continent
const REGIONAL_LON_SPAN = 45;

function quantile(sorted, q) {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];
}

function zoomToTags() {
  if (!hasTags()) return;
  zoomToEvents(state.events.filter(tagMatch));
}

function zoomToEvents(events) {
  if (!events.length) return;
  // The middle 80% of the events, so a few far-away ones (a strike abroad, an
  // embassy treaty) don't make a regional war look worldwide.
  const lats = events.map((e) => e.lat).sort((a, b) => a - b);
  const lons = events.map((e) => e.lon).sort((a, b) => a - b);
  const south = quantile(lats, 0.1);
  const north = quantile(lats, 0.9);
  const west = quantile(lons, 0.1);
  const east = quantile(lons, 0.9);
  if (north - south > REGIONAL_LAT_SPAN || east - west > REGIONAL_LON_SPAN) return; // worldwide
  flyToEventBounds(south, west, north, east);
}

function flyToEventBounds(south, west, north, east) {
  const filtersShown = !document.body.classList.contains("filters-hidden") && !isPhone();
  map.flyToBounds([[south, west], [north, east]], {
    paddingTopLeft: [filtersShown ? 340 : 40, isPhone() ? FAB_SPACE : 40],
    paddingBottomRight: [40, 60 + coveredBottom()],
    maxZoom: 7, // "vaguely": the region, not a street
    duration: 0.9,
  });
}

// ------------------------------------------------------------ tag trees
// The tree button on a tag chip opens the tag's parts (tag-tree.js). Picking the
// tag itself or another tag in it selects that tag; picking any other part keeps
// the tag and narrows the map to that branch's events (state.part).

const tagTree = createTagTree({
  onPick(node, root) {
    if (node === root || (node.tag !== undefined && state.tagsById.has(node.tag))) {
      setTags([node === root ? root.tag : node.tag]);
    } else if (!node.children && node.event !== undefined && state.eventsById.has(node.event)) {
      showEvent(node.event, { zoom: CLICK_ZOOM }); // a single event: open it
    } else {
      setPart(node, root);
    }
  },
});

function setPart(node, root, { push = true, zoom = true } = {}) {
  if (!state.tagIds.includes(root.tag) || state.tagIds.length !== 1) {
    state.tagIds = [root.tag];
    state.tagMode = "any";
  }
  state.part = {
    qid: node.qid || null,
    label: node.label,
    path: (node.qid && pathTo(root, node.qid)) || [root.label, node.label],
    tagId: root.tag,
    ids: branchEventIds(node),
  };
  renderTagChips();
  syncUrl(push);
  refilter();
  if (zoom) zoomToEvents(state.events.filter(tagMatch));
}

function clearPart() {
  state.part = null;
  renderTagChips();
  syncUrl(true);
  refilter();
}

// A shared search link: when only a few events match, fly to where they are.
const FEW_RESULTS = 100;

function zoomToSearchResults() {
  const events = state.filtered;
  if (!search.terms.length || !events.length || events.length > FEW_RESULTS) return;
  let south = Infinity;
  let north = -Infinity;
  let west = Infinity;
  let east = -Infinity;
  events.forEach((e) => {
    if (e.lat < south) south = e.lat;
    if (e.lat > north) north = e.lat;
    if (e.lon < west) west = e.lon;
    if (e.lon > east) east = e.lon;
  });
  flyToEventBounds(south, west, north, east);
}

const addTag = (id) => setTags([...state.tagIds, id]);
const removeTag = (id) => setTags(state.tagIds.filter((t) => t !== id));
const onlyTag = (id) => setTags([id]);

function setTagMode(mode) {
  if (mode === state.tagMode) return;
  state.tagMode = mode;
  renderTagChips();
  syncUrl(true);
  refilter();
}

// Back/Forward: the filters, the view and the open event all come from the address.
window.addEventListener("popstate", () => {
  const params = new URLSearchParams(window.location.search);
  if (filterKey(params) !== appliedFilterKey) applyUrlFilters(filtersFromUrl());
  const view = parseView(params.get("view"));
  if (view) map.setView([view.lat, view.lng], view.zoom);
  if (hereCard) {
    const linked = parseHere(params.get("here"));
    if (!linked) closeHere({ restoreFocus: false });
    else if (!here || hereText(linked) !== hereText(here)) openHere(linked, { fit: !view });
  }
  const id = Number(params.get("event")) || null;
  if (id === null) {
    if (state.openId !== null || !sidebar.hidden) closeSidebar({ record: false });
  } else if (id !== state.openId) {
    showEvent(id, { record: false, fly: !view });
  }
});

/** A tag as a button: click shows only that tag, Ctrl/Shift-click adds it to the selection. */
function tagButton(tag) {
  const button = el("button", "tag tag-btn", tag.name);
  button.type = "button";
  const selected = state.tagIds.includes(tag.id);
  button.classList.toggle("tag-selected", selected);
  button.setAttribute("aria-pressed", String(selected));
  button.title = `Show only events tagged “${tag.name}” (Ctrl- or Shift-click to add it to the selected tags)`;
  button.addEventListener("click", (e) => {
    e.stopPropagation();
    if (e.ctrlKey || e.metaKey || e.shiftKey) addTag(tag.id);
    else onlyTag(tag.id);
  });
  return button;
}

/** The selected tags as chips (in the filter panel and above the event list). */
function renderTagChips() {
  syncTagSearch();
  document.querySelectorAll("[data-tag-chips]").forEach((box) => {
    box.hidden = !hasTags();
    if (!hasTags()) {
      box.replaceChildren();
      return;
    }
    const chips = state.tagIds.map((id) => {
      const tag = state.tagsById.get(id);
      const chip = el("span", "tag-chip");
      chip.append(el("span", "tag-chip-name", tag.name), el("span", "tag-chip-years", tag.display_range));
      const remove = el("button", "tag-chip-remove", "×");
      remove.type = "button";
      remove.setAttribute("aria-label", `Remove the tag ${tag.name}`);
      remove.addEventListener("click", () => removeTag(id));
      const tree = el("button", "tag-chip-tree");
      tree.type = "button";
      tree.setAttribute("aria-label", `Show the parts of ${tag.name} as a tree`);
      tree.title = `Parts of ${tag.name}, largest first`;
      const icon = el("i", "fas fa-sitemap");
      icon.setAttribute("aria-hidden", "true");
      tree.append(icon);
      tree.addEventListener("click", () => tagTree.open(tag));
      chip.append(tree, remove);
      return chip;
    });
    if (state.part) {
      const part = el("span", "tag-chip tag-chip-part");
      part.title = state.part.path.join(" › ");
      const name = el("span", "tag-chip-name", `› ${state.part.label}`);
      part.append(name, el("span", "tag-chip-years", state.part.ids.size.toLocaleString()));
      const remove = el("button", "tag-chip-remove", "×");
      remove.type = "button";
      remove.setAttribute("aria-label", `Show all of ${state.tagsById.get(state.part.tagId)?.name || "the tag"} again`);
      remove.addEventListener("click", clearPart);
      part.append(remove);
      chips.push(part);
    }
    const tools = el("div", "tag-chip-tools");
    if (state.tagIds.length > 1) {
      const mode = el("div", "tag-mode");
      mode.setAttribute("role", "group");
      mode.setAttribute("aria-label", "How several tags combine");
      [["any", "Any of them"], ["all", "All of them"]].forEach(([value, label]) => {
        const b = el("button", "tag-mode-btn", label);
        b.type = "button";
        b.setAttribute("aria-pressed", String(state.tagMode === value));
        b.classList.toggle("active", state.tagMode === value);
        b.title = value === "any" ? "Events with at least one of the tags" : "Only events that have every tag";
        b.addEventListener("click", () => setTagMode(value));
        mode.append(b);
      });
      tools.append(mode);
    }
    if (state.tagIds.length === 1) tools.append(storyLink(state.tagIds[0]));
    const clear = el("button", "tag-chip-clear", state.tagIds.length > 1 ? "Clear tags" : "Clear tag");
    clear.type = "button";
    clear.addEventListener("click", () => setTags([]));
    tools.append(clear);
    box.replaceChildren(el("div", "tag-chips", null), tools);
    box.firstChild.append(...chips);
  });
}

/** "Play as a story": the tag (and its part and years, as in the address) step by step, oldest first. */
function storyLink(tagId) {
  const link = el("a", "tag-chip-story", " Play as a story");
  const icon = el("i", "fas fa-play");
  icon.setAttribute("aria-hidden", "true");
  link.prepend(icon);
  link.title = "Fly through these events in date order, one at a time";
  // The years can change without the chips being redrawn: read the address when the link is used.
  const update = () => {
    const params = new URLSearchParams(window.location.search);
    const query = new URLSearchParams();
    ["part", "from", "to"].forEach((key) => { if (params.get(key)) query.set(key, params.get(key)); });
    const search = query.toString();
    link.href = `${EMBED ? "/embed" : ""}/story/tag/${tagId}${search ? `?${search}` : ""}`;
  };
  update();
  link.addEventListener("pointerdown", update);
  link.addEventListener("focus", update);
  link.addEventListener("click", update);
  return link;
}

/** The tag menu: counts that follow the other filters; empty and selected tags hidden. */
function updateTagOptions() {
  const select = document.getElementById("tag-filter");
  if (!select) return;
  [...select.options].forEach((option, index) => {
    if (index === 0) {
      option.textContent = hasTags() ? "Add another tag…" : "All tags – choose one…";
      return;
    }
    const id = Number(option.value);
    const tag = state.tagsById.get(id);
    const count = state.tagCounts.get(id) || 0;
    const hide = count === 0 || state.tagIds.includes(id);
    option.hidden = hide;
    option.disabled = hide; // Safari ignores "hidden" on options
    option.textContent = `${tag.name} (${tag.display_range}) – ${count.toLocaleString()}`;
  });
  // Most entries first (the counts follow the other filters), ties alphabetically.
  const options = [...select.options].slice(1);
  options.sort((a, b) => (state.tagCounts.get(Number(b.value)) || 0) - (state.tagCounts.get(Number(a.value)) || 0)
    || state.tagsById.get(Number(a.value)).name.localeCompare(state.tagsById.get(Number(b.value)).name));
  const inOrder = options.every((option, i) => select.options[i + 1] === option);
  if (!inOrder) select.append(...options); // append moves them, in the new order
}

/** Every filter except the tags (their counts are taken from these events). */
function matchesBase(event) {
  if (event.year < state.yearFrom || event.year > state.yearTo) return false;
  if (state.major && (event.imp || 0) < state.majorMin) return false;
  if (state.category !== "all" && event.category !== state.category) return false;
  return searchScore(event) > 0;
}

const matches = (event) => matchesBase(event) && tagMatch(event);

/** With tags selected the timeline spans their years (within the year slider). */
function timelineRange() {
  const tags = state.tagIds.map((id) => state.tagsById.get(id))
    .filter((tag) => tag && tag.start_year !== null && tag.start_year !== undefined);
  if (!tags.length) return null;
  const now = new Date().getFullYear();
  let from = Infinity;
  let to = -Infinity;
  tags.forEach((t) => {
    from = Math.min(from, t.start_year);
    to = Math.max(to, t.end_year ?? now);
  });
  return { from: Math.max(from, state.yearFrom), to: Math.min(to, state.yearTo), label: tagNames() };
}

/**
 * Show the events that match the filters. ``added``: events that just arrived in a
 * chunk while the filters stayed the same, so only their markers are added instead
 * of rebuilding all of them.
 */
function applyFilters({ added = null } = {}) {
  state.majorMin = majorMinFor(map.getZoom());
  // One pass: the events shown, and per tag how many events match the other filters.
  state.tagCounts = new Map();
  state.filtered = [];
  state.events.forEach((event) => {
    if (!matchesBase(event)) return;
    event.tags.forEach((id) => state.tagCounts.set(id, (state.tagCounts.get(id) || 0) + 1));
    if (tagMatch(event)) state.filtered.push(event);
  });
  updateTagOptions();
  syncUrl();

  const colorRange = [state.colorFrom, state.colorTo];
  updateColorRange();
  const sameColors = !state.colorByYear || (colorRange[0] === state.colorFrom && colorRange[1] === state.colorTo);
  if (clustersBusy()) {
    // A batch of markers is still going in: rebuild once it reports done, from the newest filters.
    rebuildQueued = true;
  } else if (added && !state.heatmap && sameColors) {
    const markers = added.filter(matches).map((e) => {
      const marker = state.markersById.get(e.id);
      marker.setIcon(state.colorByYear ? yearIcon(e.year) : markerIcon(e.category));
      return marker;
    });
    addToClusters(markers);
    placeRing(); // the selected event may have arrived in this batch (placed when the batch is done)
  } else {
    rebuildMarkers();
  }
  finishRender();
}

/** Everything around the markers: legend, timeline, count, list and search results. */
function finishRender() {
  const showLegend = state.colorByYear && !state.heatmap;
  if (showLegend && !legend.getContainer()?.parentNode) legend.addTo(map);
  if (!showLegend && legend.getContainer()?.parentNode) legend.remove();
  if (showLegend) updateLegend();

  timeline.update(state.filtered.map((e) => ({
    id: e.id, year: e.year, title: e.title, label: e.date || e.display_year, category: e.category,
  })), timelineRange());

  const total = state.events.length;
  const shown = state.filtered.length.toLocaleString();
  let count = state.filtered.length === total ? `${total.toLocaleString()} events` : `${shown} of ${total.toLocaleString()} events`;
  if (state.major) count += state.majorMin > 0 ? " · major events only, zoom in for more" : " · major events: all at this zoom";
  if (state.loading) count += " (still loading…)";
  document.getElementById("result-count").textContent = count;
  // The figures strip shows the same two numbers (the count above stays the live region).
  const shownFigure = document.querySelector("[data-figure-shown]");
  if (shownFigure) shownFigure.textContent = shown;
  const totalFigure = document.querySelector("[data-figure-total]");
  if (totalFigure) totalFigure.textContent = total.toLocaleString();
  updateFilterSummary();
  updateCollectionFromSearch();
  renderList();
  renderSearchResults();
  if (isNearOpen()) renderNear();
  if (isHereShown()) renderHere();
}

const LIST_PAGE = 60;
let listLimit = LIST_PAGE;

// The list below the map: oldest or newest first (remembered in this browser).
const LIST_SORT_KEY = "haam.listSort";
let listSort = "oldest";
try {
  if (localStorage.getItem(LIST_SORT_KEY) === "newest") listSort = "newest";
} catch { /* storage blocked: oldest first */ }
let sortedCache = { source: null, order: null, events: [] };

/** The shown events in list order; re-sorted only when the filters or the order change. */
function listEvents() {
  if (sortedCache.source !== state.filtered || sortedCache.order !== listSort) {
    const sign = listSort === "newest" ? -1 : 1;
    const events = state.filtered.slice().sort((a, b) =>
      sign * (a.year - b.year) || sign * ((a.md || 9999) - (b.md || 9999)) || a.title.localeCompare(b.title));
    sortedCache = { source: state.filtered, order: listSort, events };
  }
  return sortedCache.events;
}

function setupListSort() {
  const buttons = document.querySelectorAll(".list-sort-btn");
  const render = () => buttons.forEach((b) => {
    const active = b.dataset.sort === listSort;
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", String(active));
  });
  render();
  buttons.forEach((button) => button.addEventListener("click", () => {
    if (button.dataset.sort === listSort) return;
    listSort = button.dataset.sort;
    try { localStorage.setItem(LIST_SORT_KEY, listSort); } catch { /* not remembered */ }
    render();
    listLimit = LIST_PAGE;
    renderList();
  }));
}

function renderList() {
  if (EMBED) return; // the list below the map is not part of the embedded map
  const grid = document.getElementById("events-grid");
  const template = document.getElementById("event-card-template");

  if (!state.filtered.length) {
    const empty = state.loading ? "Loading events…" : state.events.length ? "No events match the filters." : "No events yet.";
    grid.replaceChildren(el("p", "empty-state", empty));
    return;
  }

  const fragment = document.createDocumentFragment();
  listEvents().slice(0, listLimit).forEach((event) => {
    const card = template.content.firstElementChild.cloneNode(true);
    const pill = card.querySelector(".year-pill");
    pill.textContent = event.display_year;
    paintYearPill(pill, event.year);
    const badge = card.querySelector(".badge");
    badge.classList.add(`badge-${event.category}`);
    badge.textContent = CATEGORY_LABELS[event.category];
    card.querySelector(".event-card-title").textContent = event.title;
    card.querySelector(".event-card-summary").textContent = event.excerpt;
    const tags = card.querySelector(".event-card-tags");
    event.tags.forEach((tagId) => {
      const tag = state.tagsById.get(tagId);
      if (tag) tags.append(tagButton(tag));
    });
    card.querySelector(".event-card-main").addEventListener("click", () => {
      showEvent(event.id);
      document.getElementById("map").scrollIntoView({ behavior: "smooth" });
    });
    const link = card.querySelector(".event-card-link");
    const wiki = safeWikipediaUrl(event.wiki_url);
    if (wiki) link.href = wiki; else link.remove();
    fragment.append(card);
  });

  if (state.filtered.length > listLimit) {
    const more = el("button", "btn btn-secondary load-more", `Show more (${state.filtered.length - listLimit} remaining)`);
    more.type = "button";
    more.addEventListener("click", () => { listLimit += LIST_PAGE * 2; renderList(); });
    fragment.append(more);
  }
  grid.replaceChildren(fragment);
}

const refilter = () => {
  listLimit = LIST_PAGE;
  rescaleYears();
  applyFilters();
};

// ---------------------------------------------------------------- controls

/** "1066", "-44", "44 BC", "AD 9", "9 CE" → a year (negative = BC); null if not a year. */
function parseYearText(text) {
  const m = /^\s*(?:(AD|CE)\s*)?(-)?(\d{1,5})\s*(BC|BCE|B\.C\.|AD|CE)?\s*$/i.exec(text || "");
  if (!m || (m[2] && (m[1] || m[4]))) return null;
  let year = Number(m[3]);
  if (m[2] || /^b/i.test(m[4] || "")) year = -year;
  return year || null; // there is no year 0
}

/** [min, max] of a list of years (a loop: Math.min(...years) overflows the stack on very long lists). */
function yearExtent(years) {
  let min = Infinity;
  let max = -Infinity;
  years.forEach((y) => {
    if (y < min) min = y;
    if (y > max) max = y;
  });
  return [min, max];
}

/** Slider range; over long spans modern centuries get more room (most events are recent). */
function sliderRange(min, max) {
  if (min === max) { min -= 1; max += 1; } // noUiSlider needs a non-empty range
  const range = { min, max };
  if (max - min > 1000) {
    const stops = [[0, "35%"], [1500, "65%"], [1900, "85%"]];
    stops.forEach(([year, pos]) => { if (year > min && year < max) range[pos] = year; });
  }
  return range;
}

/** Events that match everything except the year filter. */
function matchesIgnoringYears(event) {
  if (state.category !== "all" && event.category !== state.category) return false;
  if (!tagMatch(event)) return false;
  return searchScore(event) > 0;
}

let refilterSoon = () => {}; // refilter after the slider has settled (set by setupYearSlider)
let yearScopeKey = "";
let yearsNarrowed = false;
let yearsTouched = false; // the years were changed by hand (not by a link or a tag)
let fittedYears = null; // [min, max] the slider was fitted to, before sliderRange pads a single year
let fitPending = false; // a tag or search matched no loaded event yet: fit once its events arrive

/**
 * A chunk arrived while the slider is fitted to a tag or search: widen it to the
 * matching events loaded now, keeping ends someone moved inward by hand.
 */
function widenYearScope() {
  const slider = document.getElementById("year-slider").noUiSlider;
  if (!slider || !yearsNarrowed) return;
  const years = state.events.filter(matchesIgnoringYears).map((e) => e.year);
  if (!years.length) return;
  let min = years[0];
  let max = years[0];
  years.forEach((y) => { if (y < min) min = y; if (y > max) max = y; });
  const what = [hasTags() ? tagNames() : null,
    search.terms.length ? `“${search.terms.join(" ")}”` : null].filter(Boolean).join(" + ");
  document.getElementById("year-scope").textContent =
    `Slider fitted to ${what}: ${years.length.toLocaleString()} event${years.length === 1 ? "" : "s"}`;
  if (fitPending) {
    // The first chunk held none of these events, so the slider still spans everything: fit it now.
    fitPending = false;
    fittedYears = [min, max];
    slider.updateOptions({ range: sliderRange(min, max) }, false);
    slider.set([min, max]);
    return;
  }
  const range = slider.options.range;
  if (min >= range.min && max <= range.max) return;
  const [from, to] = slider.get().map(Number);
  fittedYears = [Math.min(min, range.min), Math.max(max, range.max)];
  slider.updateOptions({ range: sliderRange(fittedYears[0], fittedYears[1]) }, false);
  slider.set([from <= range.min ? min : from, to >= range.max ? max : to]);
}

/**
 * With a tag or a search, the whole slider spans just the years of the matching
 * events (so years can be picked precisely); without them it spans all events.
 * Only acts when the tags or the search changed – not the years or the category.
 */
function rescaleYears() {
  const slider = document.getElementById("year-slider").noUiSlider;
  if (!slider) return;
  // The category is not part of it: switching it keeps the years someone set by hand.
  const key = JSON.stringify([state.tagIds, state.tagMode, state.query, search.in, search.match, search.whole]);
  if (key === yearScopeKey) return;
  yearScopeKey = key;
  const scope = document.getElementById("year-scope");
  const narrowed = hasTags() || search.terms.length > 0;
  const wasNarrowed = yearsNarrowed;
  yearsNarrowed = narrowed;
  // Only the category changed, with no tag or search: keep the years someone set by hand.
  if (!narrowed && !wasNarrowed && slider.options.range.min === state.allYears.min) return;
  const years = narrowed ? state.events.filter(matchesIgnoringYears).map((e) => e.year) : [];
  let min = state.allYears.min;
  let max = state.allYears.max;
  if (years.length) {
    [min, max] = yearExtent(years);
    const what = [hasTags() ? tagNames() : null,
      search.terms.length ? `“${search.terms.join(" ")}”` : null].filter(Boolean).join(" + ");
    scope.textContent = `Slider fitted to ${what}: ${years.length.toLocaleString()} event${years.length === 1 ? "" : "s"}`;
  } else {
    scope.textContent = "";
  }
  fitPending = narrowed && !years.length && state.loading;
  fittedYears = [min, max];
  slider.updateOptions({ range: sliderRange(min, max) }, false);
  slider.set([min, max]);
}

function setupYearSlider(years) {
  const slider = document.getElementById("year-slider");
  const fromInput = document.getElementById("year-from");
  const toInput = document.getElementById("year-to");
  const [min, max] = yearExtent(years);
  state.allYears = { min, max };
  fittedYears = [min, max];
  const range = sliderRange(min, max);

  noUiSlider.create(slider, {
    start: [range.min, range.max],
    connect: true,
    step: 1,
    range,
    format: { to: (v) => Math.round(v), from: (v) => Number(v) },
    handleAttributes: [{ "aria-label": "From year" }, { "aria-label": "To year" }],
  });

  refilterSoon = debounce(refilter, 120);
  const update = refilterSoon;
  slider.noUiSlider.on("start", () => { yearsTouched = true; });
  slider.noUiSlider.on("update", ([from, to]) => {
    if (!lapseSetting) stopLapse(); // any change but the time-lapse's own stops it
    if (document.activeElement !== fromInput) fromInput.value = formatYear(from);
    if (document.activeElement !== toInput) toInput.value = formatYear(to);
    state.yearFrom = from;
    state.yearTo = to;
    update();
  });

  // Typing a year: Enter or leaving the box applies it, a wrong entry goes back.
  const apply = (input, index) => {
    yearsTouched = true;
    const year = parseYearText(input.value);
    const values = slider.noUiSlider.get().map(Number);
    if (year === null) {
      input.value = formatYear(values[index]);
      input.classList.add("year-input-invalid");
      setTimeout(() => input.classList.remove("year-input-invalid"), 900);
      return;
    }
    const { min: low, max: high } = slider.noUiSlider.options.range;
    const clamped = Math.min(Math.max(year, low), high);
    const next = [...values];
    next[index] = clamped;
    if (next[0] > next[1]) next[1 - index] = clamped; // typed past the other end: move both
    slider.noUiSlider.set(next);
    input.value = formatYear(clamped);
  };
  [[fromInput, 0], [toInput, 1]].forEach(([input, index]) => {
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        apply(input, index);
      } else if (e.key === "Escape") {
        input.value = formatYear(Number(slider.noUiSlider.get()[index]));
        input.blur();
      }
    });
    input.addEventListener("change", () => apply(input, index));
    input.addEventListener("focus", () => input.select());
  });
}

function markCategory(category) {
  document.querySelectorAll(".category-btn").forEach((b) => {
    const active = b.dataset.category === category;
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", String(active));
  });
}

function setupCategoryButtons() {
  document.querySelectorAll(".category-btn").forEach((button) => {
    button.addEventListener("click", () => {
      markCategory(button.dataset.category);
      state.category = button.dataset.category;
      refilter();
    });
  });
}

function setupTagFilter(tags) {
  // Every tag: while chunks are loading it is not known yet which ones are used.
  // Tags without matching events are hidden by updateTagOptions anyway.
  const select = document.getElementById("tag-filter");
  tags.forEach((tag) => {
    const option = el("option", null, `${tag.name} (${tag.display_range})`);
    option.value = tag.id;
    select.append(option);
  });
  select.addEventListener("change", () => {
    if (select.value) addTag(Number(select.value));
    select.value = "";
  });
  setupTagSearch(tags);
}

// ------------------------------------------------------------- tag search

const TAG_SUGGESTIONS = 12;
let syncTagSearch = () => {};

const foldText = (text) => text.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** The large "Filter by tag" box above the event list (kept in sync with the tag menu). */
function setupTagSearch(tags) {
  const input = document.getElementById("tag-search");
  const list = document.getElementById("tag-search-list");
  const clear = document.getElementById("tag-search-clear");
  const select = document.getElementById("tag-filter");
  const entries = tags.map((tag) => ({ tag, key: foldText(tag.name) }));
  const countOf = (tag) => state.tagCounts.get(tag.id) || 0;
  let options = [];
  let active = -1;

  function choose(tag) {
    input.value = "";
    close();
    if (tag) addTag(tag.id);
    else setTags([]);
  }

  function close() {
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
    active = -1;
  }

  function show() {
    const query = foldText(input.value.trim());
    const words = query.split(/\s+/).filter(Boolean);
    options = entries
      .filter((e) => words.every((w) => e.key.includes(w)) && countOf(e.tag) > 0 && !state.tagIds.includes(e.tag.id))
      .sort((a, b) => (b.key.startsWith(query) - a.key.startsWith(query)) || countOf(b.tag) - countOf(a.tag)
        || a.tag.name.localeCompare(b.tag.name))
      .slice(0, TAG_SUGGESTIONS);
    active = -1;
    const items = options.map((entry, i) => {
      const li = el("li", "tag-search-option");
      li.id = `tag-option-${i}`;
      li.setAttribute("role", "option");
      li.append(el("span", "tag-search-name", entry.tag.name),
        el("span", "tag-search-meta", `${entry.tag.display_range} · ${countOf(entry.tag).toLocaleString()} events`));
      li.addEventListener("mousedown", (e) => { e.preventDefault(); choose(entry.tag); });
      return li;
    });
    if (!items.length) {
      items.push(el("li", "tag-search-empty",
        "No tag with matching events – try a shorter word, or widen the years, category or search."));
    }
    list.replaceChildren(...items);
    list.hidden = false;
    input.setAttribute("aria-expanded", "true");
  }

  function move(step) {
    if (list.hidden) show();
    if (!options.length) return;
    active = (active + step + options.length) % options.length;
    list.querySelectorAll(".tag-search-option").forEach((li, i) => li.classList.toggle("active", i === active));
    input.setAttribute("aria-activedescendant", `tag-option-${active}`);
    list.children[active].scrollIntoView({ block: "nearest" });
  }

  syncTagSearch = () => {
    clear.hidden = !hasTags();
    input.placeholder = hasTags()
      ? "Add another tag – e.g. Seven Years' War…"
      : "Type a war, era or period – e.g. Napoleonic, Cold War, Crusades…";
  };

  input.addEventListener("input", show);
  input.addEventListener("focus", () => { input.select(); show(); });
  input.addEventListener("blur", () => setTimeout(close, 120));
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
    else if (e.key === "Enter") {
      e.preventDefault();
      if (options.length) choose(options[Math.max(active, 0)].tag);
    } else if (e.key === "Escape") {
      close();
      input.blur();
    }
  });
  clear.addEventListener("click", () => choose(null));
}

const RESULTS_PAGE = 100;
const searchPanel = document.getElementById("search-panel");
const searchResults = document.getElementById("search-results");
let resultsLimit = RESULTS_PAGE;
let activeResult = -1;

/** The text with every matched term wrapped in <mark> (built from text nodes, never HTML). */
function highlighted(text) {
  const box = document.createDocumentFragment();
  if (!search.patterns.length || !text) {
    box.append(text || "");
    return box;
  }
  // Short words ("of", "a") still have to match, but highlighting them everywhere is noise.
  const shown = search.patterns.filter((_, i) => search.terms[i].length >= 3);
  if (!shown.length) {
    box.append(text);
    return box;
  }
  const ranges = shown.flatMap((p) => matchRanges(p, text)).sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let last = 0;
  for (const [start, end] of ranges) {
    if (start < last) continue; // inside an earlier highlight
    box.append(text.slice(last, start), el("mark", null, text.slice(start, end)));
    last = end;
  }
  box.append(text.slice(last));
  return box;
}

function sortedResults() {
  const results = state.filtered.slice();
  // Year, then the date within the year (events without a day last), then title.
  const byYear = (a, b) => a.year - b.year || (a.md || 9999) - (b.md || 9999) || a.title.localeCompare(b.title);
  if (search.sort === "oldest") results.sort(byYear);
  else if (search.sort === "newest") results.sort((a, b) => -byYear(a, b));
  else if (search.sort === "title") results.sort((a, b) => a.title.localeCompare(b.title));
  else {
    const scores = new Map(results.map((e) => [e.id, searchScore(e)]));
    results.sort((a, b) => scores.get(b.id) - scores.get(a.id) || byYear(a, b));
  }
  return results;
}

function renderSearchResults() {
  if (searchPanel.hidden) return;
  const status = document.getElementById("search-status");
  const results = sortedResults();
  const total = state.events.length;
  const loadingNote = state.loading ? " (more are still loading)" : state.textsLoading && search.in === "all"
    ? " (descriptions are still loading)" : "";
  const filtersOn = state.category !== "all" || hasTags() || state.major
    || state.filtered.length < total && !search.terms.length;
  status.textContent = !search.terms.length
    ? `Type to search ${total.toLocaleString()} events${filtersOn ? " (filters apply)" : ""}.`
    : results.length
      ? `${results.length.toLocaleString()} event${results.length === 1 ? "" : "s"} match${loadingNote}`
      : "No events match. Try “Any word”, fewer words, or clear the year, category and tag filters.";

  if (!search.terms.length) {
    searchResults.replaceChildren();
    return;
  }
  const items = results.slice(0, resultsLimit).map((event, index) => {
    const li = el("li");
    const button = el("button", "search-result");
    button.type = "button";
    button.dataset.index = index;
    const meta = el("span", "search-result-meta");
    const pill = el("span", "year-pill", event.date || event.display_year);
    paintYearPill(pill, event.year);
    meta.append(pill, el("span", `badge badge-${event.category}`, CATEGORY_LABELS[event.category]));
    const title = el("span", "search-result-title");
    title.append(highlighted(event.title));
    const excerpt = el("span", "search-result-excerpt");
    excerpt.append(highlighted(event.excerpt));
    button.append(meta, title, excerpt);
    button.addEventListener("click", () => openResult(event.id));
    li.append(button);
    const adder = collectionAdder.control(event.id, { compact: true });
    if (adder) {
      li.className = "search-item";
      li.append(adder);
    }
    return li;
  });
  if (results.length > resultsLimit) {
    const more = el("button", "btn btn-secondary btn-small search-more",
      `Show ${Math.min(RESULTS_PAGE, results.length - resultsLimit)} more (${(results.length - resultsLimit).toLocaleString()} left)`);
    more.type = "button";
    more.addEventListener("click", () => { resultsLimit += RESULTS_PAGE; renderSearchResults(); });
    const li = el("li");
    li.append(more);
    items.push(li);
  }
  searchResults.replaceChildren(...items);
  activeResult = -1;
}

function openResult(id) {
  closeSearchPanel();
  showEvent(id, { zoom: CLICK_ZOOM });
}

function openSearchPanel() {
  const big = document.getElementById("search-big");
  big.value = document.getElementById("search").value;
  searchPanel.hidden = false;
  document.body.classList.add("search-open");
  resultsLimit = RESULTS_PAGE;
  renderSearchResults();
  big.focus();
  big.select();
}

function closeSearchPanel() {
  searchPanel.hidden = true;
  document.body.classList.remove("search-open");
  document.getElementById("search-expand").focus({ preventScroll: true });
}

function moveActive(step) {
  const buttons = [...searchResults.querySelectorAll(".search-result")];
  if (!buttons.length) return;
  activeResult = (activeResult + step + buttons.length) % buttons.length;
  buttons.forEach((b, i) => b.classList.toggle("active", i === activeResult));
  buttons[activeResult].scrollIntoView({ block: "nearest" });
}

function setupSearch() {
  const small = document.getElementById("search");
  const big = document.getElementById("search-big");
  const run = debounce(() => {
    resultsLimit = RESULTS_PAGE;
    refilter();
  }, 200);
  const onInput = (source, other) => () => {
    other.value = source.value;
    setQuery(source.value);
    run();
  };
  small.addEventListener("input", onInput(small, big));
  big.addEventListener("input", onInput(big, small));

  const options = { "search-in": "in", "search-match": "match", "search-sort": "sort" };
  Object.entries(options).forEach(([id, key]) => {
    document.getElementById(id).addEventListener("change", (e) => {
      search[key] = e.target.value;
      setQuery(big.value);
      if (key === "sort") renderSearchResults(); else refilter();
    });
  });
  document.getElementById("search-whole").addEventListener("change", (e) => {
    search.whole = e.target.checked;
    setQuery(big.value);
    refilter();
  });

  document.getElementById("search-expand").addEventListener("click", openSearchPanel);
  document.getElementById("search-close").addEventListener("click", closeSearchPanel);
  searchPanel.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); closeSearchPanel(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); moveActive(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); moveActive(-1); }
    else if (e.key === "Enter" && e.target === big) {
      e.preventDefault();
      const target = searchResults.querySelectorAll(".search-result")[Math.max(activeResult, 0)];
      if (target) target.click();
    }
  });
  // "/" or Ctrl+K opens the large search from anywhere except a text field.
  document.addEventListener("keydown", (e) => {
    // e.key can be undefined (e.g. for the browser's autofill events).
    const key = typeof e.key === "string" ? e.key.toLowerCase() : "";
    const typing = /^(input|textarea|select)$/i.test(e.target?.tagName || "") || e.target?.isContentEditable;
    if ((key === "/" && !typing) || (key === "k" && (e.ctrlKey || e.metaKey))) {
      e.preventDefault();
      openSearchPanel();
    }
  });
}

function setupHeatmapToggle() {
  const button = document.getElementById("heatmap-toggle");
  const render = () => {
    button.classList.toggle("active", state.heatmap);
    button.setAttribute("aria-pressed", String(state.heatmap));
    button.querySelector("span").textContent = state.heatmap ? "Heatmap on" : "Heatmap";
  };
  state.heatmap = urlParams.get("heat") === "1"; // from a shared link
  render();
  button.addEventListener("click", () => {
    state.heatmap = !state.heatmap;
    render();
    if (!state.heatmap) map.getContainer().classList.remove("heat-clickable");
    applyFilters();
    syncView();
  });
}

// "Major events": only events whose importance bucket (0–9 from Wikidata sitelinks, see
// haam/feed.py importance_bucket) reaches a threshold that falls as you zoom in: 7+ (about
// the top 2 %) at world zoom, one bucket lower per zoom level, everything from zoom 10 on.
// A filter like the others (matchesBase), so the count, list, search, tags, heatmap and
// time-lapse all follow it. Off by default; ?major=1 keeps it in a link.
// Not used for ranking search results, the list or the game (yet).
const majorButton = document.getElementById("major-toggle"); // absent on collection maps
const majorMinFor = (zoom) => Math.max(0, Math.min(7, 10 - Math.floor(zoom)));

function renderMajorToggle() {
  if (!majorButton) return;
  majorButton.classList.toggle("active", state.major);
  majorButton.setAttribute("aria-pressed", String(state.major));
  majorButton.querySelector("span").textContent = state.major ? "Major events on" : "Major events";
}

function setupMajorToggle() {
  if (!majorButton) return;
  renderMajorToggle(); // the state itself comes from the address with the other filters
  majorButton.addEventListener("click", () => {
    state.major = !state.major;
    renderMajorToggle();
    listLimit = LIST_PAGE;
    applyFilters();
  });
  // Zooming changes which events count as major: refilter when the threshold moves.
  map.on("zoomend", () => {
    if (state.major && majorMinFor(map.getZoom()) !== state.majorMin) applyFilters();
  });
}

const COLOR_PREF = "haam.colorByYear";

function setupColorToggle() {
  const button = document.getElementById("color-toggle");
  const render = () => {
    button.classList.toggle("active", state.colorByYear);
    button.setAttribute("aria-pressed", String(state.colorByYear));
    button.querySelector("span").textContent = state.colorByYear ? "Colour by year on" : "Colour by year";
  };
  try {
    state.colorByYear = localStorage.getItem(COLOR_PREF) === "1";
  } catch { /* storage blocked: start with the setting off */ }
  if (urlParams.has("color")) state.colorByYear = urlParams.get("color") === "1"; // a shared link says
  render();
  button.addEventListener("click", () => {
    state.colorByYear = !state.colorByYear;
    try {
      localStorage.setItem(COLOR_PREF, state.colorByYear ? "1" : "0");
    } catch { /* not remembered, still works */ }
    render();
    applyFilters();
    syncView();
    if (state.openId !== null && !sidebar.hidden) showEvent(state.openId, { fly: false });
  });
}

function setupFilterPanelToggle() {
  document.querySelectorAll("[data-toggle-filters]").forEach((button) => {
    button.addEventListener("click", () => {
      if (isPhone()) {
        setFiltersOpen(!document.body.classList.contains("filters-open"));
        return;
      }
      document.body.classList.toggle("filters-hidden");
      setTimeout(() => map.invalidateSize(), 310);
    });
  });
}

// ----------------------------------------------------------- shareable view
// The address always says where the map is: ?view=zoom/lat/lng&base=terrain&heat=1&color=1
// next to the filters, so a copied address opens the same map.

// A visitor who has touched the map is not moved again when a late chunk or a link would.
let mapTouched = false;
["wheel", "pointerdown", "keydown"].forEach((type) => {
  map.getContainer().addEventListener(type, () => { mapTouched = true; }, { passive: true });
});

/** The style of the base map now showing: the switcher puts "basemap-<id>" on the map element. */
function currentBase() {
  const name = [...map.getContainer().classList].find((c) => c.startsWith("basemap-"));
  return name ? name.slice("basemap-".length) : null;
}

function writeViewParams(url) {
  const centre = map.getCenter().wrap();
  url.searchParams.set("view", `${+map.getZoom().toFixed(2)}/${centre.lat.toFixed(3)}/${centre.lng.toFixed(3)}`);
  const base = currentBase();
  if (base) url.searchParams.set("base", base);
  if (state.heatmap) url.searchParams.set("heat", "1"); else url.searchParams.delete("heat");
  url.searchParams.set("color", state.colorByYear ? "1" : "0");
}

const syncView = debounce(() => {
  const url = new URL(window.location);
  writeViewParams(url);
  if (url.href !== window.location.href) history.replaceState(null, "", url);
}, 400);

map.on("moveend", syncView);
let lastBase = currentBase();
new MutationObserver(() => {
  const base = currentBase();
  if (base === lastBase) return;
  lastBase = base;
  syncView();
}).observe(map.getContainer(), { attributes: true, attributeFilter: ["class"] });

// ---------------------------------------------------------- embed this map
// "Embed this map": the <iframe> HTML for /embed with this view's address. The element is
// built with DOM calls and serialised, so nothing is ever parsed as HTML.

function embedUrl() {
  const url = new URL(window.location);
  writeViewParams(url);
  return `${url.origin}/embed${url.search}`;
}

function embedSnippet() {
  const frame = document.createElement("iframe");
  frame.src = embedUrl();
  frame.width = "100%";
  frame.height = "520";
  frame.style.border = "0";
  frame.loading = "lazy";
  frame.title = "History As A Map";
  frame.setAttribute("allowfullscreen", "");
  return frame.outerHTML;
}

function setupEmbed() {
  const button = document.getElementById("embed-view");
  if (!button) return;
  const box = document.getElementById("embed-box");
  const code = document.getElementById("embed-code");
  const copy = document.getElementById("embed-copy");
  const refresh = () => { code.value = embedSnippet(); };
  button.addEventListener("click", () => {
    box.hidden = !box.hidden;
    button.setAttribute("aria-expanded", String(!box.hidden));
    if (box.hidden) return;
    refresh();
    code.focus();
    code.select();
  });
  map.on("moveend", () => { if (!box.hidden) refresh(); });
  const label = copy.querySelector("span");
  copy.addEventListener("click", async () => {
    refresh(); // the view may have changed since it was opened
    try {
      await navigator.clipboard.writeText(code.value);
    } catch {
      code.select(); // no clipboard access: leave it selected for Ctrl+C
      label.textContent = "Press Ctrl+C";
      setTimeout(() => { label.textContent = "Copy"; }, 1600);
      return;
    }
    label.textContent = "Copied";
    setTimeout(() => { label.textContent = "Copy"; }, 1600);
  });
}

/** In the embedded map the "History As A Map" link opens the full site with the view as it is now. */
function setupEmbedBrand() {
  const brand = document.getElementById("embed-brand");
  if (!brand) return;
  const refresh = () => { brand.href = `/${window.location.search}`; };
  ["pointerenter", "focus", "click", "auxclick", "contextmenu"].forEach((type) => brand.addEventListener(type, refresh));
}

// ------------------------------------------------------ collection from a search
// "New collection from these N events" (filter panel and big search): sends the shown
// events' ids to /collections/from-search, which shows the form for the new collection.

const COLLECTION_FROM_MAX = 500; // what a collection holds (haam/collections_service.py MAX_ENTRIES)
const FROM_SEARCH_URL = MAP_ELEMENT.dataset.fromSearchUrl;

function suggestedCollectionTitle() {
  const parts = [];
  const tags = tagNames();
  if (tags) parts.push(tags);
  if (state.queryText) parts.push(`“${state.queryText}”`);
  if (state.category !== "all") parts.push(CATEGORY_LABELS[state.category]);
  let title = parts.join(" – ");
  if (!title && Number.isFinite(state.yearFrom) && Number.isFinite(state.yearTo)) {
    title = `Events ${formatYear(state.yearFrom)} to ${formatYear(state.yearTo)}`;
  }
  return (title || "Events from my search").slice(0, 200);
}

function updateCollectionFromSearch() {
  if (!FROM_SEARCH_URL) return;
  const count = state.filtered.length;
  const incomplete = state.loading || (state.textsLoading && search.terms.length > 0 && search.in === "all");
  let hint = "";
  if (incomplete) hint = "Still loading events…";
  else if (!activeFilterCount()) hint = "Search or choose a filter first.";
  else if (count === 0) hint = "No events match.";
  else if (count > COLLECTION_FROM_MAX) hint = `Narrow it to ${COLLECTION_FROM_MAX} events or fewer (now ${count.toLocaleString()}).`;
  const text = `New collection from ${count === 1 ? "this" : "these"} ${count.toLocaleString()} event${count === 1 ? "" : "s"}`;
  document.querySelectorAll("[data-collection-from-search]").forEach((button) => {
    button.disabled = hint !== "";
    button.querySelector("span").textContent = text;
  });
  document.querySelectorAll("[data-collection-from-search-hint]").forEach((node) => { node.textContent = hint; });
}

function startCollectionFromShown() {
  if (state.filtered.length < 1 || state.filtered.length > COLLECTION_FROM_MAX) return;
  const form = document.createElement("form");
  form.method = "post";
  form.action = FROM_SEARCH_URL;
  const field = (name, value) => {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = value;
    form.append(input);
  };
  field("ids", state.filtered.map((event) => event.id).join(","));
  field("title", suggestedCollectionTitle());
  document.body.append(form);
  form.submit();
}

function setupCollectionFromSearch() {
  if (!FROM_SEARCH_URL) return;
  document.querySelectorAll("[data-collection-from-search]").forEach((button) => {
    button.addEventListener("click", startCollectionFromShown);
  });
  updateCollectionFromSearch();
}

// ------------------------------------------------------------- near here
// A card in the place of the welcome card: the loaded events within 50 km of the map
// centre (or of the visitor's location), nearest first. Browser only, no server call;
// the filters apply. Only on the main map (the markup is not on collection maps).

const nearCard = document.getElementById("near");
const nearButton = document.getElementById("near-open");
const NEAR_KM = 50;
const NEAR_MAX = 30;
let nearOrigin = null; // {lat, lng} from "Use my location"; null = the map centre
let nearReturnFocus = null;

const isNearOpen = () => Boolean(nearCard) && !nearCard.hidden;

/** Great-circle distance in km. */
function distanceKm(lat1, lng1, lat2, lng2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(a)));
}

function formatDistance(km) {
  if (km < 0.05) return "here";
  if (km < 1) return `${Math.round(km * 100) * 10} m`;
  return km < 10 ? `${km.toFixed(1)} km` : `${Math.round(km)} km`;
}

/** The events of a list within ``km`` of a point, in the list's order, with their distance. */
function eventsWithin(events, lat, lng, km) {
  const dLat = km / 111;
  const cos = Math.cos((lat * Math.PI) / 180);
  const dLng = cos > 0.01 ? km / (111 * cos) : 360; // near a pole every longitude is close
  const found = [];
  events.forEach((event) => {
    if (Math.abs(event.lat - lat) > dLat) return; // a cheap box test before the trigonometry
    let across = Math.abs(event.lon - lng);
    if (across > 180) across = 360 - across;
    if (across > dLng) return;
    const distance = distanceKm(lat, lng, event.lat, event.lon);
    if (distance <= km) found.push({ event, km: distance });
  });
  return found;
}

function renderNear() {
  const centre = nearOrigin || map.getCenter().wrap();
  document.getElementById("near-intro").textContent =
    `Events within ${NEAR_KM} km of ${nearOrigin ? "your location" : "the centre of the map"}, nearest first.`;
  document.getElementById("near-locate").hidden = !navigator.geolocation;
  document.getElementById("near-centre").hidden = !nearOrigin;

  const found = eventsWithin(state.filtered, centre.lat, centre.lng, NEAR_KM).sort((a, b) => a.km - b.km);
  const filtered = state.filtered.length < state.events.length;
  const more = state.loading ? " More events are still loading." : "";
  const status = document.getElementById("near-status");
  if (!found.length) {
    status.textContent = `No loaded event within ${NEAR_KM} km${filtered ? " that matches the filters" : ""}.${more}`;
  } else {
    const count = `${found.length.toLocaleString()} event${found.length === 1 ? "" : "s"} within ${NEAR_KM} km`;
    status.textContent = `${count}${found.length > NEAR_MAX ? `; the nearest ${NEAR_MAX}` : ""}${filtered ? ", with the filters applied" : ""}.${more}`;
  }
  document.getElementById("near-list").replaceChildren(...found.slice(0, NEAR_MAX).map(({ event, km }) => {
    const item = el("li");
    const button = el("button", "welcome-event");
    button.type = "button";
    button.title = event.excerpt || event.title;
    button.append(
      el("span", "welcome-event-year", event.display_year),
      el("span", `dot dot-${event.category}`),
      el("span", "welcome-event-title", event.title),
      el("span", "near-distance", formatDistance(km)),
    );
    button.addEventListener("click", () => {
      closeNear({ restoreFocus: false });
      document.dispatchEvent(new CustomEvent("haam:show-event", { detail: { id: event.id } }));
    });
    item.append(button);
    return item;
  }));
}

function openNear() {
  nearReturnFocus = document.activeElement;
  nearCard.hidden = false;
  nearButton.setAttribute("aria-expanded", "true");
  document.body.classList.add("near-shown");
  nearCard.focus({ preventScroll: true });
  renderNear();
}

function closeNear({ restoreFocus = true } = {}) {
  if (!isNearOpen()) return;
  const hadFocus = nearCard.contains(document.activeElement);
  nearCard.hidden = true;
  nearButton.setAttribute("aria-expanded", "false");
  document.body.classList.remove("near-shown");
  if (restoreFocus && hadFocus) {
    const target = nearReturnFocus && nearReturnFocus !== document.body && document.contains(nearReturnFocus)
      && !nearReturnFocus.closest("[hidden]") ? nearReturnFocus : nearButton;
    target.focus({ preventScroll: true });
  }
  nearReturnFocus = null;
}

function useMyLocation() {
  const status = document.getElementById("near-status");
  if (!navigator.geolocation) {
    status.textContent = "This browser cannot tell where you are.";
    return;
  }
  status.textContent = "Finding your location…";
  navigator.geolocation.getCurrentPosition((position) => {
    nearOrigin = { lat: position.coords.latitude, lng: position.coords.longitude };
    map.flyTo([nearOrigin.lat, nearOrigin.lng], Math.max(map.getZoom(), 8), { duration: 0.8 });
    renderNear();
  }, (error) => {
    status.textContent = error.code === 1
      ? "Location access was refused. Allow it in the browser to use your location, or move the map instead."
      : "Could not find your location.";
  }, { timeout: 10000, maximumAge: 300000 });
}

function setupNear() {
  if (!nearCard || !nearButton) return; // collection maps have no "Near here"
  nearButton.addEventListener("click", () => (isNearOpen() ? closeNear() : openNear()));
  document.getElementById("near-close").addEventListener("click", () => closeNear());
  document.getElementById("near-locate").addEventListener("click", useMyLocation);
  document.getElementById("near-centre").addEventListener("click", () => {
    nearOrigin = null;
    renderNear();
  });
  // Following the map centre while the card is open.
  map.on("moveend", debounce(() => { if (isNearOpen() && !nearOrigin) renderNear(); }, 250));
  // The card, the welcome card and the event details share one place: whichever opens last wins.
  new MutationObserver(() => {
    const body = document.body.classList;
    if (isNearOpen() && (body.contains("sidebar-open") || body.contains("welcome-shown") || body.contains("here-shown"))) {
      closeNear({ restoreFocus: false });
    }
  }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
}

// ------------------------------------------------------- what happened here
// A pin and a circle on the map, and in a card every loaded event within the circle,
// oldest first and grouped by century, in all years: the year slider does not apply,
// the category, tags and search do (unless "Show them" includes what they hide). The
// view is in the address as ?here=lat,lng,km. Browser only; only on the main map.
// Opening an event hides the card (pin and circle stay); closing the details brings it back.

const hereCard = document.getElementById("here");
const hereButton = document.getElementById("here-open");
const hereBody = document.getElementById("here-body");
const HERE_RADII = [10, 25, 50, 100];
const HERE_KM = 25;
const HERE_STRIP_MAX = 60; // centuries; a longer span shows only the centuries with events
let here = null; // {lat, lng, km, all}: the open view (it stays while the details hide the card)
let hereLayer = null;
let hereCircle = null;
let herePin = null;
let herePicking = false;
let hereReturn = null; // {id, scrollTop}: where the list was when the details took its place
let hereReturnFocus = null;
let hereSeen = { near: false, welcome: false, sidebar: false };

const isHereShown = () => Boolean(hereCard) && !hereCard.hidden;
const hereText = (view) => `${view.lat.toFixed(3)},${view.lng.toFixed(3)},${view.km}`;

/** "31.778,35.229,25" → {lat, lng, km}; null if it is not one. */
function parseHere(text) {
  const m = /^(-?\d{1,2}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?),(\d{1,3})$/.exec(text || "");
  if (!m) return null;
  const view = { lat: Number(m[1]), lng: Number(m[2]), km: Number(m[3]) };
  if (Math.abs(view.lat) > 90 || Math.abs(view.lng) > 200 || !HERE_RADII.includes(view.km)) return null;
  return view;
}

function writeHereUrl() {
  const url = new URL(window.location);
  if (here) url.searchParams.set("here", hereText(here));
  else url.searchParams.delete("here");
  if (url.href !== window.location.href) history.replaceState(history.state, "", url);
}

/** AD 1–100 → 1, 1901–2000 → 20; 100–1 BC → -1 (there is no year 0). */
const centuryOf = (year) => (year > 0 ? Math.ceil(year / 100) : -Math.max(1, Math.ceil(-year / 100)));

function ordinal(n) {
  const v = n % 100;
  const suffix = v >= 11 && v <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th";
  return `${n}${suffix}`;
}

const centuryLabel = (c) => (c > 0 ? `${ordinal(c)} century` : `${ordinal(-c)} century BC`);
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;

/** Bars of events per century, from the first to the last; a bar jumps to its century. */
function renderHereStrip(groups) {
  const strip = document.getElementById("here-strip");
  const centuries = [...groups.keys()];
  strip.hidden = centuries.length < 2;
  if (strip.hidden) {
    strip.replaceChildren();
    return;
  }
  let span = [];
  for (let c = centuries[0]; c <= centuries[centuries.length - 1]; c += 1) if (c !== 0) span.push(c);
  if (span.length > HERE_STRIP_MAX) span = centuries;
  let most = 1;
  groups.forEach((hits) => { most = Math.max(most, hits.length); });
  const bars = el("div", "here-bars");
  bars.setAttribute("role", "group");
  bars.setAttribute("aria-label", "Events per century");
  span.forEach((c) => {
    const count = groups.get(c)?.length || 0;
    if (!count) {
      bars.append(el("span", "here-bar here-bar-empty"));
      return;
    }
    const bar = el("button", "here-bar");
    bar.type = "button";
    bar.style.setProperty("--share", String(Math.max(0.1, count / most)));
    const label = `${centuryLabel(c)}: ${plural(count, "event")}`;
    bar.setAttribute("aria-label", label);
    bar.title = label;
    bar.addEventListener("click", () => {
      const heading = document.getElementById(`here-c${c}`);
      heading.scrollIntoView({ block: "start", behavior: reducedMotion.matches ? "auto" : "smooth" });
      heading.focus({ preventScroll: true });
    });
    bars.append(bar);
  });
  const scale = el("div", "here-scale");
  scale.setAttribute("aria-hidden", "true");
  scale.append(el("span", null, centuryLabel(span[0])), el("span", null, centuryLabel(span[span.length - 1])));
  strip.replaceChildren(bars, scale);
}

function renderHere() {
  if (!here || !isHereShown()) return; // a hidden card is drawn again when it comes back
  const scrollTop = hereBody.scrollTop;
  const focusedId = document.activeElement?.closest?.("#here-list .welcome-event")?.dataset.id;

  document.getElementById("here-intro").textContent =
    `Every event within ${here.km} km of the pin, in all years, oldest first. Drag the pin to move it.`;
  document.querySelectorAll(".here-radius button").forEach((button) => {
    const active = Number(button.dataset.km) === here.km;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });

  // state.events is in date order (compareEvents), so the hits are too.
  const found = eventsWithin(state.events, here.lat, here.lng, here.km);
  const matching = found.filter(({ event }) => matchesIgnoringYears(event));
  const shown = here.all ? found : matching;
  const hidden = found.length - matching.length;

  let status;
  if (!shown.length) {
    status = hidden
      ? `${hidden === 1 ? "The one event" : `None of the ${hidden.toLocaleString()} events`} within ${here.km} km ${hidden === 1 ? "does not match" : "matches"} the filters.`
      : `No event within ${here.km} km yet.`;
    if (!hidden && !state.loading && here.km < HERE_RADII[HERE_RADII.length - 1]) status += " Try a larger radius.";
  } else {
    const first = shown[0].event.display_year;
    const last = shown[shown.length - 1].event.display_year;
    status = `${plural(shown.length, "event")} within ${here.km} km, ${first === last ? first : `${first} – ${last}`}.`;
    if (hidden) {
      status += here.all ? ` ${hidden.toLocaleString()} of them outside the filters.`
        : ` ${hidden.toLocaleString()} more hidden by the filters.`;
    }
  }
  if (state.loading) status += " More events are still loading.";
  document.getElementById("here-status").textContent = status;
  const filtersButton = document.getElementById("here-filters");
  filtersButton.hidden = !hidden;
  filtersButton.textContent = here.all ? "Apply the filters" : `Show ${hidden === 1 ? "it" : "them"}`;

  const groups = new Map(); // century -> hits, oldest first
  shown.forEach((hit) => {
    const c = centuryOf(hit.event.year);
    if (!groups.has(c)) groups.set(c, []);
    groups.get(c).push(hit);
  });
  renderHereStrip(groups);

  const list = document.getElementById("here-list");
  list.replaceChildren(...[...groups].map(([c, hits]) => {
    const section = el("section", "here-group");
    const heading = el("h3", "here-century");
    heading.id = `here-c${c}`;
    heading.tabIndex = -1;
    heading.append(el("span", null, centuryLabel(c)), el("span", "here-century-count", hits.length.toLocaleString()));
    const items = el("ol", "welcome-events near-list");
    hits.forEach(({ event, km }) => {
      const item = el("li");
      const button = el("button", "welcome-event");
      button.type = "button";
      button.dataset.id = event.id;
      button.title = event.excerpt || event.title;
      button.append(
        el("span", "welcome-event-year", event.display_year),
        el("span", `dot dot-${event.category}`),
        el("span", "welcome-event-title", event.title),
        el("span", "near-distance", formatDistance(km)),
      );
      button.addEventListener("click", () => {
        hereReturn = { id: event.id, scrollTop: hereBody.scrollTop };
        showEvent(event.id, { zoom: 7 });
      });
      item.append(button);
      items.append(item);
    });
    section.append(heading, items);
    return section;
  }));

  hereBody.scrollTop = scrollTop;
  if (focusedId) list.querySelector(`.welcome-event[data-id="${CSS.escape(focusedId)}"]`)?.focus({ preventScroll: true });
}

/** Fit the circle into the part of the map that the card and the filter panel leave free. */
function fitHere() {
  if (!hereCircle) return;
  const mapRect = MAP_ELEMENT.getBoundingClientRect();
  const gap = 16;
  let left = gap;
  let right = gap;
  let bottom = gap;
  const top = isPhone() ? FAB_SPACE : gap;
  // The card's layout size, not its on-screen box: it may still be sliding in. On a phone it
  // grows up to its max-height as the events arrive, so that is what it will cover.
  if (isHereShown() && isPhone()) {
    bottom = Math.max(hereCard.offsetHeight, parseFloat(getComputedStyle(hereCard).maxHeight) || 0) + gap;
  } else if (isHereShown()) {
    right = hereCard.offsetWidth + 2 * gap;
  }
  const filters = document.getElementById("filters")?.getBoundingClientRect();
  if (!isPhone() && filters && filters.width && filters.right > mapRect.left && filters.left < mapRect.left + mapRect.width / 2) {
    left = filters.right - mapRect.left + gap;
  }
  map.fitBounds(hereCircle.getBounds(), {
    paddingTopLeft: [left, top],
    paddingBottomRight: [right, bottom],
    maxZoom: 13,
    animate: !reducedMotion.matches,
  });
}

function showHereCard(show) {
  hereCard.hidden = !show;
  hereButton.setAttribute("aria-expanded", String(show));
  document.body.classList.toggle("here-shown", show);
}

function setHerePicking(on, { render = true } = {}) {
  if (!hereCard) return;
  herePicking = on;
  document.body.classList.toggle("here-picking", on);
  const pick = document.getElementById("here-pick");
  pick.setAttribute("aria-pressed", String(on));
  pick.querySelector("span").textContent = on ? "Cancel" : "Pick a point";
  if (on) document.getElementById("here-status").textContent = `${isPhone() ? "Tap" : "Click"} a place on the map. Esc cancels.`;
  else if (render) renderHere();
}

/** Move the pin (after a drag, a pick, "Use the map centre" or the visitor's location). */
function setHerePoint(lat, lng, { fit = false } = {}) {
  if (!here) return;
  here.lat = lat;
  here.lng = lng;
  herePin.setLatLng([lat, lng]);
  hereCircle.setLatLng([lat, lng]);
  if (fit || !map.getBounds().contains(herePin.getLatLng())) fitHere();
  renderHere();
  writeHereUrl();
}

function setHereRadius(km) {
  if (!here || km === here.km) return;
  here.km = km;
  hereCircle.setRadius(km * 1000);
  fitHere();
  renderHere();
  writeHereUrl();
}

function buildHereLayer() {
  hereCircle = L.circle([0, 0], { radius: HERE_KM * 1000, className: "here-circle", interactive: false });
  herePin = L.marker([0, 0], {
    icon: L.divIcon({ className: "here-pin", iconSize: [22, 22], iconAnchor: [11, 11] }),
    draggable: true,
    keyboard: true,
    title: "Drag to move the point",
    alt: "The point of “What happened here?”",
    zIndexOffset: 1000,
  });
  herePin.on("drag", () => hereCircle.setLatLng(herePin.getLatLng()));
  herePin.on("dragend", () => {
    const point = herePin.getLatLng().wrap();
    setHerePoint(point.lat, point.lng);
  });
  hereLayer = L.layerGroup([hereCircle, herePin]);
}

/** Open the view at a point (default: the open event, else Rome) and fit the map to its circle. */
function openHere(view = null, { fit = true } = {}) {
  // Start at the event looked at last (its details hide this button, so it is usually closed
  // by now), else on Rome, rather than wherever the map happens to be.
  const lastEvent = state.eventsById.get(state.openId ?? lastOpenedId);
  const fallback = lastEvent ? { lat: lastEvent.lat, lng: lastEvent.lon } : { lat: 41.893, lng: 12.483 };
  const wasOpen = Boolean(here);
  here = { lat: view?.lat ?? fallback.lat, lng: view?.lng ?? fallback.lng, km: view?.km ?? HERE_KM, all: false };
  hereReturn = null;
  if (!wasOpen) hereReturnFocus = document.activeElement;
  if (!hereLayer) buildHereLayer();
  hereCircle.setLatLng([here.lat, here.lng]).setRadius(here.km * 1000);
  herePin.setLatLng([here.lat, here.lng]);
  hereLayer.addTo(map);
  if (!document.body.classList.contains("sidebar-open")) {
    showHereCard(true);
    hereBody.scrollTop = 0;
    hereCard.focus({ preventScroll: true });
  }
  renderHere();
  if (fit) fitHere();
  writeHereUrl();
}

function closeHere({ restoreFocus = true } = {}) {
  if (!here) return;
  const hadFocus = hereCard.contains(document.activeElement);
  setHerePicking(false, { render: false });
  here = null;
  hereReturn = null;
  hereLayer.remove();
  showHereCard(false);
  writeHereUrl();
  if (restoreFocus && hadFocus) {
    const target = hereReturnFocus && hereReturnFocus !== document.body && document.contains(hereReturnFocus)
      && !hereReturnFocus.closest("[hidden]") ? hereReturnFocus : hereButton;
    target.focus({ preventScroll: true });
  }
  hereReturnFocus = null;
}

function hereLocate() {
  const status = document.getElementById("here-status");
  status.textContent = "Finding your location…";
  navigator.geolocation.getCurrentPosition((position) => {
    setHerePoint(position.coords.latitude, position.coords.longitude, { fit: true });
  }, (error) => {
    status.textContent = error.code === 1
      ? "Location access was refused. Allow it in the browser, or drag the pin instead."
      : "Could not find your location.";
  }, { timeout: 10000, maximumAge: 300000 });
}

/** The details took the card's place and are gone again: back to the list where it was. */
function returnToHere() {
  const back = hereReturn;
  hereReturn = null;
  showHereCard(true);
  renderHere();
  if (back) hereBody.scrollTop = back.scrollTop;
  if (!map.getBounds().contains(herePin.getLatLng())) fitHere();
  const active = document.activeElement;
  if (active && active !== document.body && !MAP_ELEMENT.contains(active) && !sidebar.contains(active)) return;
  const row = back?.id != null && hereCard.querySelector(`.welcome-event[data-id="${back.id}"]`);
  (row || hereCard).focus({ preventScroll: true });
}

function setupHere() {
  if (!hereCard || !hereButton) return; // collection maps and the embed have no "What happened here?"
  hereButton.addEventListener("click", () => (isHereShown() ? closeHere() : openHere()));
  document.getElementById("here-close").addEventListener("click", () => closeHere());
  document.querySelectorAll(".here-radius button").forEach((button) => {
    button.addEventListener("click", () => setHereRadius(Number(button.dataset.km)));
  });
  document.getElementById("here-pick").addEventListener("click", () => setHerePicking(!herePicking));
  const locate = document.getElementById("here-locate");
  locate.hidden = !navigator.geolocation;
  locate.addEventListener("click", hereLocate);
  document.getElementById("here-centre").addEventListener("click", () => {
    const centre = map.getCenter().wrap();
    setHerePoint(centre.lat, centre.lng);
  });
  document.getElementById("here-filters").addEventListener("click", () => {
    here.all = !here.all;
    renderHere();
  });
  // Picking: the next click on the map (not on a dot or a cluster) places the pin.
  map.on("click", (e) => {
    if (!herePicking) return;
    setHerePicking(false, { render: false });
    const point = e.latlng.wrap();
    setHerePoint(point.lat, point.lng);
  });
  // The card shares its place with the welcome card, "Near here" and the event details:
  // whichever opens last wins, except the details, which only hide the card for a while.
  const shownNow = () => {
    const body = document.body.classList;
    return { near: body.contains("near-shown"), welcome: body.contains("welcome-shown"), sidebar: body.contains("sidebar-open") };
  };
  hereSeen = shownNow();
  new MutationObserver(() => {
    const now = shownNow();
    if (here) {
      if ((now.near && !hereSeen.near) || (now.welcome && !hereSeen.welcome)) {
        closeHere({ restoreFocus: false }); // opened last: it wins
      } else if (now.sidebar && !hereSeen.sidebar && isHereShown()) {
        setHerePicking(false, { render: false });
        if (!hereReturn) hereReturn = { id: null, scrollTop: hereBody.scrollTop };
        showHereCard(false);
      } else if (!now.sidebar && hereSeen.sidebar && !isHereShown() && !now.near && !now.welcome) {
        returnToHere();
      }
    }
    hereSeen = now;
  }).observe(document.body, { attributes: true, attributeFilter: ["class"] });

  const linked = parseHere(urlParams.get("here"));
  if (linked) openHere(linked, { fit: !linkedView });
}

// ------------------------------------------------------------- time-lapse
// A window of years (10, or 1/50 of the range if that is smaller) steps forward through
// the slider's range on a timer and stops at the end. Any other change of the slider
// stops it. A step waits while the markers of the previous one are still going in (see
// clustersBusy), so the map never mixes two windows.

const LAPSE_TICK = 600; // ms between steps
const LAPSE_WIDTH = 10; // years in the window
const lapseButton = document.getElementById("timelapse");
let lapse = null; // {from, to, width, next, last}: the range being traversed and where it is
let lapseTimer = null;
let lapseSetting = false; // the time-lapse itself is moving the slider

function setLapseButton() {
  if (!lapseButton) return;
  const running = lapseTimer !== null;
  lapseButton.classList.toggle("active", running);
  lapseButton.setAttribute("aria-pressed", String(running));
  const label = running ? "Pause the time-lapse" : "Play the time-lapse";
  lapseButton.setAttribute("aria-label", label);
  lapseButton.title = running ? label : "Time-lapse: step a window of years through the slider's range";
  const icon = lapseButton.querySelector("i");
  icon.classList.toggle("fa-play", !running);
  icon.classList.toggle("fa-pause", running);
}

function stopLapse() {
  if (lapseTimer === null) return;
  clearInterval(lapseTimer);
  lapseTimer = null;
  if (state.colorLock) {
    state.colorLock = null;
    refilterSoon();
  }
  setLapseButton();
}

function lapseStep() {
  if (clustersBusy() || rebuildQueued) return; // the last window is not all on the map yet
  const slider = document.getElementById("year-slider").noUiSlider;
  const start = lapse.next;
  const end = Math.min(lapse.to, start + lapse.width - 1);
  lapseSetting = true;
  try {
    slider.set([start, end]);
  } finally {
    lapseSetting = false;
  }
  lapse.last = [start, end];
  lapse.next = end + 1;
  if (end >= lapse.to) stopLapse();
}

function startLapse() {
  const slider = document.getElementById("year-slider")?.noUiSlider;
  if (!slider) return;
  const [from, to] = slider.get().map(Number);
  const resuming = lapse && lapse.last && lapse.last[0] === from && lapse.last[1] === to;
  if (resuming) {
    if (lapse.next > lapse.to) lapse.next = lapse.from; // it had reached the end: from the start again
  } else {
    // A new run covers the years the slider spans now.
    lapse = { from, to, width: Math.max(1, Math.min(LAPSE_WIDTH, Math.round((to - from) / 50))), next: from, last: null };
  }
  // One colour scale for the whole run, so the colours do not change from step to step.
  const [lo, hi] = yearExtent(state.events
    .filter((e) => e.year >= lapse.from && e.year <= lapse.to && matchesIgnoringYears(e)).map((e) => e.year));
  state.colorLock = lo <= hi ? [lo, hi] : null;
  lapseTimer = setInterval(lapseStep, LAPSE_TICK);
  setLapseButton();
  lapseStep();
}

function setupTimelapse() {
  if (!lapseButton) return;
  lapseButton.addEventListener("click", () => (lapseTimer === null ? startLapse() : stopLapse()));
}

// -------------------------------------------------------------------- start

const progressBox = document.getElementById("map-progress");

function showProgress(loaded, total, text) {
  if (!progressBox) return;
  progressBox.hidden = false;
  progressBox.querySelector(".map-progress-text").textContent =
    text || `Loading ${loaded.toLocaleString()} of ${total.toLocaleString()} events…`;
  progressBox.querySelector(".map-progress-bar span").style.width = `${total ? Math.round((100 * loaded) / total) : 0}%`;
}

function hideProgress() {
  if (progressBox) progressBox.hidden = true;
}

function loadFailed() {
  hideProgress();
  document.getElementById("events-grid").replaceChildren(
    el("p", "empty-state", "Could not load events. Please reload the page."));
}

/** Add one chunk of events (already in event-object form) to the loaded ones. */
function addEvents(events) {
  events.sort(compareEvents);
  events.forEach((event) => {
    state.eventsById.set(event.id, event);
    state.markersById.set(event.id, createMarker(event));
  });
  state.events = mergeSorted(state.events, events);
}

// ?event=id opens that event as soon as its chunk is there (it is loaded first).
const requestedId = Number(new URLSearchParams(window.location.search).get("event")) || null;
let requestedShown = false;

function openRequested() {
  // An event the welcome card asked for before its chunk had arrived.
  if (pendingShow !== null && state.eventsById.has(pendingShow)) showRequested(pendingShow);
  if (requestedShown || !requestedId || !state.eventsById.has(requestedId)) return;
  requestedShown = true;
  showEvent(requestedId);
}

/** Tags, the year slider and the filters of the link, once the first events are there. */
function start(tags, years) {
  tags.forEach((tag) => state.tagsById.set(tag.id, tag));
  setupTagFilter(tags);
  if (years.length && years[0] !== null) {
    setupYearSlider(years);
  } else {
    document.getElementById("year-slider").replaceChildren(el("p", "form-hint", "No events yet."));
    if (lapseButton) lapseButton.hidden = true;
  }
  // Filters from the page address (?tag=…&q=…&from=…), e.g. a shared link.
  applyUrlFilters(filtersFromUrl());
  openRequested();
}

/** The main map: the chunks listed in the manifest the page carries (haam/feed.py). */
async function loadChunked(manifest) {
  state.total = manifest.total;
  state.loading = true;
  state.textsLoading = true;
  const urlYears = filtersFromUrl();
  const order = chunkOrder(manifest, requestedId);
  showProgress(0, manifest.total);

  // The first chunk alone (so it has the whole connection), then the others together.
  let tags;
  let firstChunk;
  try {
    [tags, firstChunk] = await Promise.all([getJsonRetry(manifest.tags), getJsonRetry(manifest.core[order[0]])]);
  } catch (error) {
    console.error(error);
    loadFailed();
    return;
  }
  addEvents(decodeCore(firstChunk));
  start(tags, manifest.years);
  showProgress(state.events.length, manifest.total);
  performance.mark("haam:first-markers");

  const results = await Promise.allSettled(order.slice(1).map((n) => getJsonRetry(manifest.core[n]).then((chunk) => {
    const events = decodeCore(chunk);
    addEvents(events);
    showProgress(state.events.length, manifest.total);
    if (yearsNarrowed) widenYearScope();
    applyFilters({ added: events });
    openRequested();
  })));
  state.loading = false;
  const failed = results.filter((r) => r.status === "rejected");
  failed.forEach((r) => console.error(r.reason));

  // Years from the link that the first chunk's events could not hold yet.
  const slider = document.getElementById("year-slider").noUiSlider;
  if (slider && !yearsTouched && (urlYears.from !== null || urlYears.to !== null)) {
    const { min, max } = slider.options.range;
    slider.set([urlYears.from ?? min, urlYears.to ?? max]);
  }
  // No importance data in this feed: "Major events" would only empty the map, so hide it.
  // Not after a failed chunk: the missing events may be the ones that carry it.
  if (majorButton && !failed.length && !state.events.some((event) => (event.imp || 0) > 0)) {
    majorButton.hidden = true;
    if (state.major) {
      state.major = false;
      renderMajorToggle();
      listLimit = LIST_PAGE;
      applyFilters();
    }
  }
  finishRender(); // the count without "still loading"
  performance.mark("haam:all-markers");

  // A shared link with tags or a search: fly to where its events are now that all are here
  // (unless the link has its own view or event, or the visitor has already moved the map).
  if (!requestedId && !linkedView && !mapTouched && state.openId === null) {
    if (urlParams.has("tag") && hasTags()) zoomToTags();
    else if (urlParams.has("q")) zoomToSearchResults();
  }

  // The short descriptions: popups, the list and searching in descriptions.
  showProgress(state.events.length, manifest.total, "Loading descriptions…");
  const texts = await Promise.allSettled(manifest.text.map((url) => getJsonRetry(url).then((chunk) => {
    chunk.id.forEach((id, i) => {
      const event = state.eventsById.get(id);
      if (event) event.excerpt = chunk.excerpt[i];
    });
  })));
  state.textsLoading = false;
  texts.filter((r) => r.status === "rejected").forEach((r) => console.error(r.reason));
  if (failed.length) {
    showProgress(state.events.length, manifest.total,
      `Loaded ${state.events.length.toLocaleString()} of ${manifest.total.toLocaleString()} events – reload for the rest`);
  } else {
    hideProgress();
  }
  // A search in descriptions now finds more; the list and popups get their text.
  if (search.terms.length && search.in === "all") {
    if (yearsNarrowed) widenYearScope();
    applyFilters();
  } else {
    renderList();
    renderSearchResults();
  }
  if (state.openId !== null && !sidebar.hidden) showEvent(state.openId, { fly: false });
}

/** A collection's map: one small list that already carries the full text. */
async function loadSingle() {
  let events;
  let tags;
  try {
    [events, tags] = await Promise.all([getJson(EVENTS_URL), getJson("/api/tags")]);
  } catch (error) {
    console.error(error);
    loadFailed();
    return;
  }
  events.forEach((event) => { event.display_year = event.display_year || formatYear(event.year); });
  addEvents(events);
  state.total = events.length;
  const years = events.map((e) => e.year);
  start(tags, years.length ? yearExtent(years) : []);
}

async function init() {
  collectionAdder.load();
  setupCategoryButtons();
  setupSearch();
  setupHeatmapToggle();
  setupMajorToggle();
  setupColorToggle();
  setupListSort();
  setupFilterPanelToggle();
  setupEmbed();
  setupEmbedBrand();
  setupCollectionFromSearch();
  setupNear();
  setupHere();
  setupTimelapse();

  const manifest = MAP_ELEMENT.dataset.manifest ? JSON.parse(MAP_ELEMENT.dataset.manifest) : null;
  if (manifest) await loadChunked(manifest); else await loadSingle();
}

// Other scripts (the welcome card) open an event with
// document.dispatchEvent(new CustomEvent("haam:show-event", { detail: { id } })).
// Before its events have loaded, the last request waits for them (see openRequested).
let pendingShow = null;
function showRequested(id) {
  pendingShow = null;
  if (state.eventsById.has(id)) showEvent(id, { zoom: 7 });
}
document.addEventListener("haam:show-event", (e) => {
  const id = Number(e.detail?.id);
  if (!id) return;
  // With chunked loading the event may not be here yet: it then opens when its chunk arrives.
  if (state.eventsById.has(id)) showRequested(id);
  else pendingShow = id;
});

init();
