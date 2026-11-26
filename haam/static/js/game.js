// Game page: five events, the player pins where each happened.
// Daily mode: the same five for everyone each day; progress and the streak live in
// localStorage, so a reload keeps the game. Practice mode (?mode=practice): random
// sets of five, optionally from one era or category; nothing is stored.
// Hard mode (&hard=1, either mode): the year is hidden and guessed too; the daily
// hard game has five other events, with its own progress and streak.
// Practice can come from one collection (&collection=<token>) or one tag (&tag=<id>,
// with a best score per tag kept in localStorage), or be a shared set
// (&seed=..., "Challenge a friend"). "Which came first?" (?mode=pairs): ten pairs of
// events with hidden years; the player picks the earlier one, the server checks.
/* global L */
import { addBasemapSwitcher } from "./basemaps.js";

const STORAGE_KEY = "haam-game-v1";
const KEEP_DAYS = 60; // played days kept in localStorage; the streaks are kept regardless
const ROOT = document.getElementById("game");
const $ = (id) => document.getElementById(id);

const CATEGORY_LABELS = {
  military: "Military",
  diplomatic: "Diplomatic",
  naval: "Naval",
  scientific: "Scientific",
  natural: "Natural",
  disaster: "Disaster",
  other: "Other",
};

// ---------------------------------------------------------------- storage

function loadStore() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (parsed && typeof parsed === "object" && parsed.days) {
      parsed.streak = parsed.streak || { current: 0, best: 0, last: null };
      parsed.hardStreak = parsed.hardStreak || { current: 0, best: 0, last: null };
      if (!parsed.practiceBest || typeof parsed.practiceBest !== "object") parsed.practiceBest = {};
      pruneDays(parsed);
      return parsed;
    }
  } catch (e) { /* storage blocked or corrupt */ }
  return {
    days: {},
    streak: { current: 0, best: 0, last: null },
    hardStreak: { current: 0, best: 0, last: null },
    practiceBest: {}, // best practice total per tag: { "<tag id>" or "<tag id>:hard": points }
  };
}

/** Drop the progress of days older than KEEP_DAYS (keys are "YYYY-MM-DD" or "YYYY-MM-DD:hard"). */
function pruneDays(data) {
  const oldest = addDays(new Date().toISOString().slice(0, 10), -(KEEP_DAYS - 1));
  for (const key of Object.keys(data.days)) {
    const day = key.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < oldest) delete data.days[key];
  }
}

function saveStore(store) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch (e) { /* storage blocked or full: the game still works without it */ }
}

// ---------------------------------------------------------------- helpers

function formatKm(km) {
  if (km < 1) return "less than 1 km";
  return `${Math.round(km).toLocaleString("en")} km`;
}

const formatPoints = (n) => n.toLocaleString("en");

function emojiFor(points, max) {
  const share = points / max;
  if (share >= 0.8) return "🟩";
  if (share >= 0.5) return "🟨";
  if (share >= 0.2) return "🟧";
  return "🟥";
}

function addDays(iso, days) {
  const [y, m, d] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return date.toISOString().slice(0, 10);
}

function formatDay(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB", {
    day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
  });
}

function safeWikipediaUrl(url) {
  return /^https:\/\/en\.wikipedia\.org\/wiki\//.test(url || "") ? url : null;
}

function safeLocalUrl(url) {
  return /^\/(?!\/)/.test(url || "") ? url : null;
}

function cssVar(name, fallback) {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

const PARAMS = new URLSearchParams(window.location.search);
const PRACTICE = PARAMS.get("mode") === "practice";
const PAIRS = PARAMS.get("mode") === "pairs";
const HARD = PARAMS.get("hard") === "1" && !PAIRS;
const COLLECTION = PRACTICE ? PARAMS.get("collection") : null;
const SEED_PATTERN = /^[0-9a-f]{32}$/;
const TAG_SELECT = $("practice-tag"); // only in practice mode, when some tag has enough events

/** The game page URL for a mode, day and difficulty; without a mode argument, the current one. */
function pageUrl({ practice, pairs, hard = HARD, day = null } = {}) {
  if (practice === undefined && pairs === undefined) {
    practice = PRACTICE;
    pairs = PAIRS;
  }
  const params = new URLSearchParams();
  if (pairs) params.set("mode", "pairs");
  else if (practice) params.set("mode", "practice");
  if (practice && COLLECTION) params.set("collection", COLLECTION);
  if (practice && TAG_SELECT && TAG_SELECT.value) params.set("tag", TAG_SELECT.value);
  if (day && !practice && !pairs) params.set("date", day);
  if (hard && !pairs) params.set("hard", "1");
  const query = params.toString();
  return ROOT.dataset.pageUrl + (query ? `?${query}` : "");
}

const dayUrl = (day) => pageUrl({ day });

// ---------------------------------------------------------------- years

function formatYear(year) {
  if (year === null || year === undefined) return "";
  if (year < 0) return `${-year} BC`;
  if (year < 1000) return `AD ${year}`;
  return String(year);
}

/** "1066", "-44", "44 BC", "AD 9", "9 CE" → a year (negative = BC), else null. */
function parseYear(text) {
  const m = /^\s*(?:(AD|CE)\s*)?(-)?(\d{1,5})\s*(BCE|BC|AD|CE)?\s*$/i.exec(text || "");
  if (!m || (m[2] && (m[1] || m[4]))) return null;
  let year = Number(m[3]);
  if (m[2] || /^BC/i.test(m[4] || "")) year = -year;
  if (year === 0 || year < SLIDER_FROM || year > CURRENT_YEAR) return null;
  return year;
}

// The slider is not linear: recent centuries get more room than antiquity.
const CURRENT_YEAR = new Date().getUTCFullYear();
const SLIDER_FROM = -3000;
const SLIDER_MAX = 1000;
const SLIDER_SPAN = CURRENT_YEAR - SLIDER_FROM;

function sliderToYear(value) {
  const t = 1 - value / SLIDER_MAX;
  const year = Math.round(CURRENT_YEAR - SLIDER_SPAN * t * t);
  return year === 0 ? 1 : year;
}

function yearToSlider(year) {
  const t = Math.sqrt(Math.max(0, Math.min(1, (CURRENT_YEAR - year) / SLIDER_SPAN)));
  return Math.round((1 - t) * SLIDER_MAX);
}

function plural(n, word) {
  return `${n.toLocaleString("en")} ${word}${n === 1 ? "" : "s"}`;
}

// ---------------------------------------------------------------- state

const store = loadStore();
let puzzle = null;
let record = null; // this day's progress: { rounds, guesses }
let showingResult = false; // the last guess is revealed, waiting for "Next"
let pin = null; // [lat, lng] the player picked for the current round
let yearGuess = null; // hard mode: the year the player picked for the current round

const streakOf = () => (HARD ? store.hardStreak : store.streak);
const storeKey = (day) => (HARD ? `${day}:hard` : day);
const canConfirm = () => Boolean(pin) && (!HARD || yearGuess !== null);

function updateConfirm() {
  const ready = canConfirm();
  $("guess-btn").disabled = !ready;
  $("guess-btn-map").hidden = !ready || showingResult;
  let hint;
  if (!HARD) hint = pin ? "Tap again to move your pin." : "Tap the map to place your pin, then confirm.";
  else if (!pin && yearGuess === null) hint = "Tap the map to place your pin and pick a year.";
  else if (!pin) hint = "Now click the map to place your pin.";
  else if (yearGuess === null) hint = "Now pick a year: type it or use the slider.";
  else hint = "Tap again to move your pin, or change the year.";
  $("round-hint").textContent = hint;
}

function setYear(year, { fromSlider = false, fromInput = false } = {}) {
  yearGuess = year;
  $("year-shown").textContent = year === null ? "" : formatYear(year);
  if (year !== null && !fromSlider) $("year-slider").value = yearToSlider(year);
  if (year !== null && !fromInput) $("year-input").value = formatYear(year);
  $("year-input").classList.toggle("year-input-invalid", fromInput && year === null && $("year-input").value.trim() !== "");
  updateConfirm();
}

function resetYear() {
  yearGuess = null;
  $("year-input").value = "";
  $("year-slider").value = yearToSlider(1500);
  $("year-shown").textContent = "";
  $("year-input").classList.remove("year-input-invalid");
}

$("year-input").addEventListener("input", () => setYear(parseYear($("year-input").value), { fromInput: true }));
$("year-slider").addEventListener("input", () => setYear(sliderToYear(Number($("year-slider").value)), { fromSlider: true }));

// ---------------------------------------------------------------- map

const map = L.map("game-map", { worldCopyJump: true, minZoom: 2, maxZoom: 16 }).setView([30, 10], 2);

// Only base maps without place names, so zooming in does not reveal the answer:
// Esri's gray canvas (follows the theme) or satellite imagery.
addBasemapSwitcher(map, { choices: ["plain", "satellite"], storageKey: "basemap-game" });

// The pin line takes the theme's text colour.
new MutationObserver(() => {
  layer.eachLayer((item) => {
    if (item instanceof L.Polyline && !(item instanceof L.CircleMarker)) item.setStyle(lineStyle());
  });
}).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

const layer = L.layerGroup().addTo(map);
let guessMarker = null;

function guessStyle() {
  return { radius: 9, weight: 3, color: "#fff", fillColor: cssVar("--accent", "#3182ce"), fillOpacity: 1 };
}

function answerStyle() {
  return { radius: 9, weight: 3, color: "#fff", fillColor: cssVar("--cat-military", "#e53e3e"), fillOpacity: 1 };
}

function lineStyle() {
  return { color: cssVar("--text-strong", "#1a202c"), weight: 3, opacity: 0.85, dashArray: "8 6" };
}

function drawResult(guess, focus) {
  const from = [guess.lat, guess.lon];
  // Draw the answer on the copy of the world nearest the guess, so the line is short.
  let lon = guess.answer.lon;
  while (lon - guess.lon > 180) lon -= 360;
  while (guess.lon - lon > 180) lon += 360;
  const to = [guess.answer.lat, lon];
  L.circleMarker(from, guessStyle()).bindTooltip("Your guess").addTo(layer);
  L.circleMarker(to, answerStyle()).bindTooltip(guess.answer.title).addTo(layer);
  L.polyline([from, to], lineStyle()).addTo(layer);
  if (focus) map.fitBounds(L.latLngBounds([from, to]), { padding: [40, 40], maxZoom: 7 });
}

map.on("click", (e) => {
  if (!record || showingResult || record.guesses.length >= record.rounds.length) return;
  pin = [e.latlng.lat, e.latlng.lng];
  if (guessMarker) guessMarker.setLatLng(e.latlng);
  else guessMarker = L.circleMarker(e.latlng, guessStyle()).addTo(layer);
  updateConfirm();
});

// ---------------------------------------------------------------- rendering

function renderProgress() {
  const list = $("game-progress");
  list.replaceChildren();
  record.rounds.forEach((round, i) => {
    const guess = record.guesses[i];
    const item = el("li", "game-step figure");
    if (guess) {
      item.classList.add("done");
      item.textContent = emojiFor(guess.points, puzzle.max_points);
      item.title = `${round.title}: ${formatPoints(guess.points)} points`;
    } else {
      item.textContent = String(i + 1);
      if (i === record.guesses.length) item.classList.add("current");
    }
    list.append(item);
  });
}

/** Hints bought for a round: {1: description, 2: place}. The second one costs 50% of the round in total. */
const HINT_COSTS = { 1: "20%", 2: "50%" };

function hintsOf(index) {
  const stored = (record.hints && record.hints[index]) || {};
  return stored.kind ? { [stored.level || 2]: stored } : stored; // an older save held one country hint
}

function hintLevel(index) {
  const hints = hintsOf(index);
  return hints[2] ? 2 : hints[1] ? 1 : 0;
}

function renderHint(index) {
  const hints = hintsOf(index);
  const level = hintLevel(index);
  const box = $("hint-text");
  box.replaceChildren();
  if (hints[1]) {
    // A round saved before the description moved into the hint still holds its excerpt, and the hint only the rest.
    const lead = record.rounds[index].excerpt && hints[1].kind === "description" ? `${record.rounds[index].excerpt} ` : "";
    const line = hints[1].kind === "region" ? `Hint: it happened in ${hints[1].text}.` : `Hint: ${lead}${hints[1].text}`;
    box.append(el("span", "game-hint-line", line));
  }
  if (hints[2]) {
    // Newer saves hold a phrase ("in modern-day Algeria"), older ones and regions a bare name ("Algeria").
    const where = hints[2].kind === "country" && /^in /.test(hints[2].text) ? hints[2].text : `in ${hints[2].text}`;
    box.append(el("span", "game-hint-line", `Second hint: it happened ${where}.`));
  }
  box.hidden = !level;
  const button = $("hint-btn");
  button.hidden = level >= 2;
  $("hint-label").textContent = level === 0 ? "Hint: the description" : "Second hint: the country";
  $("hint-cost").textContent = `(−${HINT_COSTS[level + 1] || ""} of this round${level ? " in total" : ""})`;
}

async function requestHint() {
  if (!record || showingResult || record.guesses.length >= record.rounds.length) return;
  const index = record.guesses.length;
  const level = hintLevel(index) + 1;
  if (level > 2) return;
  const button = $("hint-btn");
  button.disabled = true;
  $("game-message").textContent = "";
  try {
    const body = PRACTICE
      ? { index, level, ...practiceFilters() }
      : { index, level, date: puzzle.date, hard: HARD };
    const response = await fetch(ROOT.dataset.hintUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const hint = await response.json();
    record.hints = { ...(record.hints || {}), [index]: { ...hintsOf(index), [level]: hint } };
    if (!PRACTICE) saveStore(store);
    renderHint(index);
  } catch (e) {
    $("game-message").textContent = "Could not load the hint. Please try again.";
  } finally {
    button.disabled = false;
  }
}

function renderRound() {
  const index = showingResult ? record.guesses.length - 1 : record.guesses.length;
  const round = record.rounds[index];
  $("game-round").hidden = false;
  $("game-summary").hidden = true;
  $("round-num").textContent = `Event ${index + 1} of ${record.rounds.length}`;
  // In hard mode the result shows the real title (the clue's has its year hidden).
  const revealed = showingResult ? record.guesses[index].answer : null;
  $("round-title").textContent = HARD && revealed ? revealed.title : round.title;
  $("round-date").textContent = round.date || (revealed ? revealed.date : "Year hidden");
  const category = $("round-category");
  category.firstElementChild.className = `dot dot-${round.category}`;
  category.lastElementChild.textContent = CATEGORY_LABELS[round.category] || round.category;
  renderHint(index);

  $("round-guess").hidden = showingResult;
  $("round-year").hidden = !HARD;
  $("round-result").hidden = !showingResult;
  if (!showingResult) {
    updateConfirm();
    return;
  }
  $("guess-btn-map").hidden = true;
  const guess = record.guesses[index];
  $("result-points").textContent = formatPoints(guess.points);
  $("result-distance").textContent = `Your pin was ${formatKm(guess.km)} away.`;
  $("result-hint").hidden = !guess.hint;
  if (guess.hint) {
    const share = HINT_COSTS[guess.hint] || "20%";
    const what = guess.hint === 2 ? "both hints" : "the hint";
    $("result-hint").textContent = guess.hintPenalty
      ? `You used ${what}: it cost ${formatPoints(guess.hintPenalty)} points (${share}).`
      : `You used ${what}: it costs ${share} of a round's points.`;
  }
  $("result-breakdown").hidden = !HARD;
  $("result-year").hidden = !HARD;
  if (HARD) {
    $("result-breakdown").textContent = `${formatPoints(guess.locationPoints)} for the place`
      + ` + ${formatPoints(guess.yearPoints)} for the year`;
    $("result-year").textContent = guess.yearError === 0
      ? `Your year ${formatYear(guess.year)} was exactly right.`
      : `Your year ${formatYear(guess.year)} was ${plural(guess.yearError, "year")} off: `
        + `it was ${guess.answer.date}.`;
  }
  // Older saves have the country but no phrase.
  const place = guess.answer.place || (guess.answer.country ? `in ${guess.answer.country}` : null);
  $("result-answer").textContent = place
    ? `${guess.answer.title} took place ${place}.`
    : `The red dot marks where ${guess.answer.title} took place.`;
  const wiki = safeWikipediaUrl(guess.answer.wiki_url);
  $("result-wiki").hidden = !wiki;
  if (wiki) $("result-wiki").href = wiki;
  const onMap = safeLocalUrl(guess.answer.map_url);
  $("result-map").hidden = !onMap;
  if (onMap) $("result-map").href = onMap;
  const last = record.guesses.length >= record.rounds.length;
  $("next-btn").textContent = last ? "See your score" : "Next event";
  $("next-btn").focus({ preventScroll: true });
}

function total() {
  return record.guesses.reduce((sum, g) => sum + g.points, 0);
}

function shareText() {
  const max = puzzle.max_points * record.rounds.length;
  const squares = record.guesses.map((g) => emojiFor(g.points, puzzle.max_points)).join("");
  const hints = record.guesses.filter((g) => g.hint).length;
  const url = new URL(dayUrl(puzzle.date), window.location.origin).href;
  return [
    `History As A Map · Game #${puzzle.number}${HARD ? " (Hard)" : ""}`,
    `${squares} ${formatPoints(total())} / ${formatPoints(max)}${hints ? ` · 💡${hints}` : ""}`,
    url,
  ].join("\n");
}

let countdownTimer = null;

/** "tomorrow at 01:00 CET": the next game's start in the player's own time zone. */
function localUnlock(target) {
  const when = new Date(target);
  const options = { hour: "2-digit", minute: "2-digit", timeZoneName: "short" };
  try {
    const time = new Intl.DateTimeFormat(undefined, options).format(when);
    const sameDay = when.toDateString() === new Date().toDateString();
    const day = sameDay ? "today" : "tomorrow";
    return `${day} at ${time}`;
  } catch (e) {
    return "at midnight UTC";
  }
}

function renderCountdown() {
  if (PRACTICE || PAIRS || !puzzle) return;
  const target = new Date(puzzle.next_game_at).getTime();
  const spots = [$("summary-countdown"), $("game-next")];
  const tick = () => {
    const left = Math.max(0, target - Date.now());
    if (left === 0) {
      clearInterval(countdownTimer);
      for (const spot of spots) {
        const link = el("a", null, "A new game is ready – play it");
        link.href = pageUrl({ practice: false });
        spot.replaceChildren(link);
      }
      return;
    }
    const s = Math.floor(left / 1000);
    const hms = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60]
      .map((n) => String(n).padStart(2, "0")).join(":");
    // Days still change at midnight UTC; this only shows when that is on the player's clock.
    const text = `Next game in ${hms} · unlocks ${localUnlock(target)} (your time; new days start at midnight UTC)`;
    for (const spot of spots) spot.textContent = text;
  };
  $("game-next").hidden = false;
  clearInterval(countdownTimer);
  tick();
  countdownTimer = setInterval(tick, 1000);
}

// ---------------------------------------------------------------- archive

let archiveMonth = null; // "YYYY-MM" shown in the archive calendar

function dayFinished(day, hard) {
  const saved = store.days[hard ? `${day}:hard` : day];
  return Boolean(saved && Array.isArray(saved.rounds) && Array.isArray(saved.guesses)
    && saved.rounds.length > 0 && saved.guesses.length >= saved.rounds.length);
}

function shiftMonth(month, by) {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + by, 1)).toISOString().slice(0, 7);
}

function renderArchive() {
  if (PRACTICE || PAIRS || !puzzle || !puzzle.first) return;
  $("game-archive").hidden = false;
  const firstMonth = puzzle.first.slice(0, 7);
  const lastMonth = puzzle.today.slice(0, 7);
  if (!archiveMonth) archiveMonth = puzzle.date.slice(0, 7);
  archiveMonth = archiveMonth < firstMonth ? firstMonth : archiveMonth > lastMonth ? lastMonth : archiveMonth;
  const [y, m] = archiveMonth.split("-").map(Number);
  $("archive-month").textContent = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-GB", {
    month: "long", year: "numeric", timeZone: "UTC",
  });
  $("archive-prev").disabled = archiveMonth <= firstMonth;
  $("archive-next").disabled = archiveMonth >= lastMonth;
  $("archive-legend").textContent = `Showing ${HARD ? "hard" : "easy"} games. ✓ = finished on this device`
    + " (the last 60 days are remembered). Days follow UTC.";

  const grid = $("archive-grid");
  grid.replaceChildren();
  const lead = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7; // Monday first
  for (let i = 0; i < lead; i++) grid.append(el("li", "archive-pad"));
  const count = new Date(Date.UTC(y, m, 0)).getUTCDate();
  for (let d = 1; d <= count; d++) {
    const iso = `${archiveMonth}-${String(d).padStart(2, "0")}`;
    const item = el("li", "archive-day");
    const playable = iso >= puzzle.first && iso <= puzzle.today;
    const easy = dayFinished(iso, false);
    const hard = dayFinished(iso, true);
    const done = HARD ? hard : easy;
    if (!playable) {
      item.classList.add("disabled");
      item.append(el("span", null, String(d)));
      item.setAttribute("aria-hidden", "true");
    } else {
      const number = Math.round((Date.parse(iso) - Date.parse(puzzle.first)) / 86400000) + 1;
      const link = el("a", null);
      link.href = iso === puzzle.today ? pageUrl({ practice: false }) : dayUrl(iso);
      link.append(el("span", null, String(d)));
      if (done) link.append(el("span", "archive-check", "✓"));
      link.setAttribute("aria-label", `${formatDay(iso)}, game ${number}: `
        + `easy ${easy ? "finished" : "not finished"}, hard ${hard ? "finished" : "not finished"}`
        + (iso === puzzle.date ? ", currently open" : ""));
      if (iso === puzzle.date) {
        link.setAttribute("aria-current", "date");
        item.classList.add("current");
      }
      if (done) item.classList.add("done");
      item.append(link);
    }
    grid.append(item);
  }
}

$("archive-prev").addEventListener("click", () => {
  archiveMonth = shiftMonth(archiveMonth, -1);
  renderArchive();
});
$("archive-next").addEventListener("click", () => {
  archiveMonth = shiftMonth(archiveMonth, 1);
  renderArchive();
});

let scoreSending = false;

let percentile = null;

function renderStats() {
  const stats = puzzle.stats;
  const line = $("summary-stats");
  line.hidden = !stats || !stats.count;
  if (line.hidden) return;
  line.textContent = `Your score ${formatPoints(total())} vs ${puzzle.is_today ? "today's" : "that day's"}`
    + ` average ${formatPoints(stats.average)} (${plural(stats.count, "player")})`;
  // Only with enough scores today (the server sends null otherwise).
  if (typeof percentile === "number") line.textContent += ` · you beat ${percentile}% of players`;
}

/** Report the finished daily game's total once (anonymous); the answer carries the new average. */
async function sendScore() {
  if (PRACTICE || !puzzle.is_today || record.scoreSent || scoreSending) return;
  const tokens = record.guesses.map((g) => g.token);
  if (tokens.some((t) => !t)) return; // a game begun before tokens existed: nothing to report
  scoreSending = true;
  try {
    const response = await fetch(ROOT.dataset.scoreUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date: puzzle.date, hard: HARD, tokens }),
    });
    if (response.status === 429) {
      record.scoreSent = true; // this device already reported its scores today: do not retry
      saveStore(store);
      return;
    }
    // 409: these tokens were already counted; the answer still has the stats.
    if (!response.ok && response.status !== 409) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    record.scoreSent = true;
    saveStore(store);
    puzzle.stats = data.stats;
    percentile = data.percentile;
    renderStats();
  } catch (e) { /* the summary works without the average */ } finally {
    scoreSending = false;
  }
}

function currentStreak() {
  const { current, last } = streakOf();
  // A streak survives until the day after its last game ends.
  return last === puzzle.today || last === addDays(puzzle.today, -1) ? current : 0;
}

function renderSummary() {
  $("game-round").hidden = true;
  $("game-summary").hidden = false;
  $("guess-btn-map").hidden = true;
  $("summary-total").textContent = formatPoints(total());
  $("summary-max").textContent = `/ ${formatPoints(puzzle.max_points * record.rounds.length)}`;

  const list = $("summary-list");
  list.replaceChildren();
  record.rounds.forEach((round, i) => {
    const guess = record.guesses[i];
    const item = el("li");
    item.append(
      el("span", "game-summary-emoji", emojiFor(guess.points, puzzle.max_points)),
      el("span", "game-summary-title", HARD ? guess.answer.title : round.title),
      el("span", "game-summary-points", `${formatPoints(guess.points)} · ${formatKm(guess.km)}`
        + (guess.hint ? " · hint" : "")
        + (HARD ? ` · ${guess.yearError === 0 ? "exact year" : `${plural(guess.yearError, "year")} off`}` : "")),
    );
    list.append(item);
  });

  $("summary-daily").hidden = PRACTICE;
  $("practice-again").hidden = !PRACTICE;
  renderTagBest();
  if (PRACTICE) {
    $("practice-again").focus({ preventScroll: true });
    return;
  }
  $("share-text").value = shareText();
  const streak = currentStreak();
  $("summary-streak").textContent = `${HARD ? "Hard streak" : "Streak"}: ${streak} ${streak === 1 ? "day" : "days"}`
    + ` · best ${streakOf().best}`;
  renderCountdown();
  renderStats();
  sendScore();
}

function render() {
  renderProgress();
  const finished = record.guesses.length >= record.rounds.length;
  if (finished && !showingResult) renderSummary();
  else renderRound();
}

function showAllResults() {
  layer.clearLayers();
  guessMarker = null;
  record.guesses.forEach((g) => drawResult(g, false));
  const points = record.guesses.flatMap((g) => [[g.lat, g.lon], [g.answer.lat, g.answer.lon]]);
  if (points.length) map.fitBounds(L.latLngBounds(points), { padding: [30, 30], maxZoom: 5 });
}

// ---------------------------------------------------------------- actions

function finishDay() {
  if (PRACTICE || !puzzle.is_today) return;
  const streak = streakOf();
  if (streak.last === puzzle.date) return;
  streak.current = streak.last === addDays(puzzle.date, -1) ? streak.current + 1 : 1;
  streak.best = Math.max(streak.best || 0, streak.current);
  streak.last = puzzle.date;
}

async function submitGuess() {
  if (!canConfirm()) return;
  const button = $("guess-btn");
  button.disabled = true;
  $("guess-btn-map").hidden = true;
  $("game-message").textContent = "";
  try {
    const guessed = { index: record.guesses.length, lat: pin[0], lon: pin[1] };
    const used = hintLevel(guessed.index);
    if (used) guessed.hint = used;
    if (HARD) Object.assign(guessed, { hard: true, year: yearGuess });
    const body = PRACTICE
      ? { ...guessed, ...practiceFilters() }
      : { ...guessed, date: puzzle.date };
    const response = await fetch(PRACTICE ? ROOT.dataset.practiceCheckUrl : ROOT.dataset.checkUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const result = await response.json();
    const guess = {
      lat: pin[0], lon: pin[1], km: result.km, points: result.points, answer: result.answer,
      hint: Number(result.hint) || 0, hintPenalty: result.hint_penalty || 0,
      token: result.token || null, // signed receipt of a daily round; the score is totalled from these
    };
    if (HARD) {
      Object.assign(guess, {
        year: yearGuess,
        yearError: result.year_error,
        yearPoints: result.year_points,
        locationPoints: result.location_points,
      });
    }
    record.guesses.push(guess);
    if (record.guesses.length >= record.rounds.length) {
      finishDay();
      saveTagBest();
    }
    if (!PRACTICE) saveStore(store);
    if (record.guesses.length >= record.rounds.length) renderArchive();
    if (guessMarker) {
      layer.removeLayer(guessMarker);
      guessMarker = null;
    }
    pin = null;
    resetYear();
    showingResult = true;
    drawResult(guess, true);
    render();
    if (window.matchMedia("(max-width: 768px)").matches) {
      $("round-result").scrollIntoView({ block: "center" });
    }
  } catch (e) {
    updateConfirm();
    $("game-message").textContent = "Could not check your guess. Please try again.";
  }
}

function nextRound() {
  showingResult = false;
  if (record.guesses.length >= record.rounds.length) {
    showAllResults();
  } else {
    layer.clearLayers();
    map.setView([30, 10], 2);
  }
  render();
}

$("guess-btn").addEventListener("click", submitGuess);
$("guess-btn-map").addEventListener("click", submitGuess);
$("next-btn").addEventListener("click", nextRound);
$("hint-btn").addEventListener("click", requestHint);

// ---------------------------------------------------------------- start

function sameRounds(a, b) {
  return Array.isArray(a) && a.length === b.length && a.every((r, i) => r.title === b[i].title);
}

function renderHeader() {
  const label = puzzle.is_today ? "Today" : formatDay(puzzle.date);
  $("game-meta").textContent = `Game #${puzzle.number}${HARD ? " · Hard" : ""} · ${label}`
    + (puzzle.is_today ? ` · ${formatDay(puzzle.date)}` : "");
  $("game-archive-note").hidden = puzzle.is_today;
  const links = [["day-prev", puzzle.previous], ["day-next", puzzle.next]];
  for (const [id, day] of links) {
    $(id).hidden = !day;
    if (day) $(id).href = day === puzzle.today ? pageUrl({ practice: false }) : dayUrl(day);
  }
  $("day-today").hidden = puzzle.is_today;
}

function renderModes() {
  $("mode-daily").classList.toggle("active", !PRACTICE && !PAIRS);
  $("mode-practice").classList.toggle("active", PRACTICE);
  $("mode-pairs").classList.toggle("active", PAIRS);
  $(PAIRS ? "mode-pairs" : PRACTICE ? "mode-practice" : "mode-daily").setAttribute("aria-current", "page");
  $("mode-daily").href = pageUrl({ practice: false });
  $("mode-practice").href = pageUrl({ practice: true });
  $("mode-pairs").href = pageUrl({ pairs: true });
  $("hard-label").hidden = PAIRS;
  $("day-today").href = pageUrl({ practice: false });
  $("practice-filters").hidden = !PRACTICE;
  $("hard-toggle").checked = HARD;
}

// Switching difficulty reloads the page: the clues differ (years hidden or not).
$("hard-toggle").addEventListener("change", () => {
  const day = PRACTICE || !puzzle || puzzle.is_today ? null : puzzle.date;
  window.location.href = pageUrl({ hard: $("hard-toggle").checked, day });
});

function resetBoard() {
  showingResult = false;
  pin = null;
  resetYear();
  guessMarker = null;
  layer.clearLayers();
  map.setView([30, 10], 2);
}

let sharedSeed = SEED_PATTERN.test(PARAMS.get("seed") || "") ? PARAMS.get("seed") : null;
// A link may name a tag the picker does not offer (too few events): ask once anyway, the server says why.
let linkTag = PRACTICE && /^\d+$/.test(PARAMS.get("tag") || "") ? PARAMS.get("tag") : null;

/** The seed and filters a practice set was drawn with: the server draws it again to check a guess. */
function practiceFilters() {
  return {
    seed: puzzle.seed, era: puzzle.era, category: puzzle.category, collection: COLLECTION,
    tag: puzzle.tag ? puzzle.tag.id : null,
  };
}

const tagBestKey = () => `${puzzle.tag.id}${HARD ? ":hard" : ""}`;

/** At the end of a tag game: remember the best total for the tag (and difficulty) on this device. */
function saveTagBest() {
  if (!PRACTICE || !puzzle.tag) return;
  const previous = store.practiceBest[tagBestKey()];
  record.previousBest = typeof previous === "number" ? previous : null;
  if (record.previousBest === null || total() > record.previousBest) {
    store.practiceBest[tagBestKey()] = total();
    saveStore(store);
  }
}

function renderTagBest() {
  const line = $("practice-best");
  line.hidden = !PRACTICE || !puzzle.tag;
  if (line.hidden) return;
  const name = `${puzzle.tag.name}${HARD ? " (hard)" : ""}`;
  const before = record.previousBest;
  if (before === null || before === undefined) line.textContent = `Your first score for ${name} on this device.`;
  else if (total() > before) line.textContent = `New best for ${name}! Previous best ${formatPoints(before)}.`;
  else line.textContent = `Your best for ${name}: ${formatPoints(before)}.`;
}

async function loadPractice() {
  const params = new URLSearchParams();
  if ($("practice-era").value) params.set("era", $("practice-era").value);
  if ($("practice-category").value) params.set("category", $("practice-category").value);
  const tag = linkTag || (TAG_SELECT ? TAG_SELECT.value : "");
  if (tag) params.set("tag", tag);
  linkTag = null;
  if (HARD) params.set("hard", "1");
  if (COLLECTION) params.set("collection", COLLECTION);
  // A shared link plays its set once; "New set" and filter changes draw a new one.
  if (sharedSeed) params.set("seed", sharedSeed);
  sharedSeed = null;
  $("challenge-btn").hidden = true;
  $("game-message").textContent = "";
  $("game-meta").textContent = "Loading a practice set…";
  try {
    const query = params.toString();
    const response = await fetch(ROOT.dataset.practiceUrl + (query ? `?${query}` : ""));
    if (response.status === 404 && COLLECTION) {
      $("game-meta").textContent = "That collection is not available for a quiz.";
      return;
    }
    if (response.status === 404 && tag) {
      $("game-meta").textContent = "That tag does not exist (any more). Pick another one.";
      return;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    puzzle = await response.json();
  } catch (e) {
    $("game-meta").textContent = "The practice set could not be loaded. Please try again.";
    return;
  }
  const source = puzzle.tag ? puzzle.tag.name : COLLECTION ? "quiz from a collection" : "random events";
  $("game-meta").textContent = `Practice${HARD ? " · Hard" : ""} · ${source}, not counted for your streak`;
  resetBoard();
  if (!puzzle.rounds.length) {
    record = null;
    $("game-progress").replaceChildren();
    $("game-round").hidden = true;
    $("game-summary").hidden = true;
    $("guess-btn-map").hidden = true;
    $("game-message").textContent = puzzle.message || "No events match these filters. Try another era or category.";
    return;
  }
  $("challenge-btn").hidden = false;
  record = { rounds: puzzle.rounds, guesses: [] };
  render();
}

$("practice-filters").addEventListener("submit", (e) => {
  e.preventDefault();
  loadPractice();
});
$("practice-era").addEventListener("change", loadPractice);
$("practice-category").addEventListener("change", loadPractice);
if (TAG_SELECT) TAG_SELECT.addEventListener("change", loadPractice); // tag-combobox.js fires it on a pick
$("practice-again").addEventListener("click", loadPractice);

/** A link to the page with this practice set's seed and filters, for a friend to play the same five. */
function challengeUrl() {
  const url = new URL(pageUrl({ practice: true }), window.location.origin);
  url.searchParams.set("seed", puzzle.seed);
  if (HARD) url.searchParams.set("hard", "1"); // the same five events are drawn in hard mode only
  if (puzzle.era !== null && puzzle.era !== undefined) url.searchParams.set("era", String(puzzle.era));
  if (puzzle.category) url.searchParams.set("category", puzzle.category);
  if (puzzle.tag) url.searchParams.set("tag", String(puzzle.tag.id));
  else url.searchParams.delete("tag");
  return url.href;
}

$("challenge-btn").addEventListener("click", async () => {
  if (!puzzle || !puzzle.seed) return;
  const label = $("challenge-btn").lastElementChild;
  const url = challengeUrl();
  let copied = false;
  try {
    await navigator.clipboard.writeText(url);
    copied = true;
  } catch (e) { /* no clipboard access: show the link instead */ }
  if (!copied) window.prompt("Send this link to a friend:", url);
  label.textContent = copied ? "Link copied" : "Challenge a friend";
  setTimeout(() => { label.textContent = "Challenge a friend"; }, 2500);
});

// ---------------------------------------------------------------- which came first

let pairsPuzzle = null; // { seed, rounds: [{ index, a, b }] }
let pairsGuesses = []; // { choice, correct, answer }
let pairsShowing = false; // the last pick is revealed, waiting for "Next"

const pairsCard = (side) => $(side === 0 ? "pairs-a" : "pairs-b");
const pairsCorrect = () => pairsGuesses.filter((g) => g.correct).length;

function renderPairsProgress() {
  const list = $("game-progress");
  list.replaceChildren();
  pairsPuzzle.rounds.forEach((round, i) => {
    const guess = pairsGuesses[i];
    const item = el("li", "game-step figure");
    if (guess) {
      item.classList.add("done");
      item.textContent = guess.correct ? "🟩" : "🟥";
    } else {
      item.textContent = String(i + 1);
      if (i === pairsGuesses.length) item.classList.add("current");
    }
    list.append(item);
  });
}

function renderPairs() {
  renderPairsProgress();
  const total = pairsPuzzle.rounds.length;
  const finished = pairsGuesses.length >= total && !pairsShowing;
  $("pairs-cards").hidden = finished;
  $("pairs-question").hidden = finished;
  $("pairs-num").hidden = finished;
  $("pairs-summary").hidden = !finished;
  $("pairs-result").hidden = !pairsShowing;
  if (finished) {
    renderPairsSummary();
    return;
  }
  const index = pairsShowing ? pairsGuesses.length - 1 : pairsGuesses.length;
  const round = pairsPuzzle.rounds[index];
  $("pairs-num").textContent = `Pair ${index + 1} of ${total}`;
  const guess = pairsShowing ? pairsGuesses[index] : null;
  [0, 1].forEach((side) => {
    const clue = side === 0 ? round.a : round.b;
    const card = pairsCard(side);
    card.querySelector(".pairs-title").textContent = clue.title;
    card.querySelector(".pairs-excerpt").textContent = clue.excerpt;
    card.disabled = pairsShowing;
    card.classList.toggle("chosen", Boolean(guess) && guess.choice === side);
    card.classList.toggle("earlier", Boolean(guess) && guess.answer.earlier === side);
    const date = card.querySelector(".pairs-date");
    date.hidden = !guess;
    date.textContent = guess ? (side === 0 ? guess.answer.a : guess.answer.b).date : "";
  });
  if (!guess) return;
  const letter = guess.answer.earlier === 0 ? "A" : "B";
  $("pairs-verdict").textContent = guess.correct ? "Correct!" : `Not quite: ${letter} came first.`;
  for (const [id, side] of [["pairs-wiki-a", guess.answer.a], ["pairs-wiki-b", guess.answer.b]]) {
    const wiki = safeWikipediaUrl(side.wiki_url);
    $(id).hidden = !wiki;
    if (wiki) $(id).href = wiki;
  }
  $("pairs-next").textContent = pairsGuesses.length >= total ? "See your score" : "Next pair";
  $("pairs-next").focus({ preventScroll: true });
}

/** Personal records on this device: sets, best and average score, longest run of correct answers across sets. */
const PAIRS_KEY = "haam-pairs-v1";

function loadPairsRecords() {
  const empty = { sets: 0, best: 0, sum: 0, run: 0, longest: 0, lastSeed: null };
  try {
    const parsed = JSON.parse(localStorage.getItem(PAIRS_KEY));
    if (parsed && typeof parsed === "object") return { ...empty, ...parsed };
  } catch (e) { /* storage blocked or corrupt */ }
  return empty;
}

/** Count the finished set once: showing its summary again (same seed) must not add it twice. */
function updatePairsRecords() {
  const records = loadPairsRecords();
  if (records.lastSeed !== pairsPuzzle.seed) {
    records.sets += 1;
    records.sum += pairsCorrect();
    records.best = Math.max(records.best, pairsCorrect());
    for (const g of pairsGuesses) {
      records.run = g.correct ? records.run + 1 : 0;
      records.longest = Math.max(records.longest, records.run);
    }
    records.lastSeed = pairsPuzzle.seed;
    try {
      localStorage.setItem(PAIRS_KEY, JSON.stringify(records));
    } catch (e) { /* storage blocked or full: the game still works without it */ }
  }
  return records;
}

function renderPairsSummary() {
  const records = updatePairsRecords();
  $("pairs-records").hidden = false;
  $("pairs-records").textContent = `Your records on this device: ${plural(records.sets, "set")} played · best ${records.best}/${pairsPuzzle.rounds.length}`
    + ` · average ${(records.sum / records.sets).toFixed(1)} · longest run ${records.longest} correct`;
  $("pairs-total").textContent = String(pairsCorrect());
  $("pairs-max").textContent = `/ ${pairsPuzzle.rounds.length} correct`;
  const list = $("pairs-list");
  list.replaceChildren();
  pairsGuesses.forEach((g) => {
    const first = g.answer.earlier === 0 ? g.answer.a : g.answer.b;
    const second = g.answer.earlier === 0 ? g.answer.b : g.answer.a;
    const item = el("li");
    item.append(
      el("span", "game-summary-emoji", g.correct ? "🟩" : "🟥"),
      el("span", "game-summary-title", `${first.title} (${first.date}) before ${second.title} (${second.date})`),
    );
    list.append(item);
  });
  $("pairs-again").focus({ preventScroll: true });
}

async function pickPair(choice) {
  if (pairsShowing || !pairsPuzzle || pairsGuesses.length >= pairsPuzzle.rounds.length) return;
  $("game-message").textContent = "";
  try {
    const response = await fetch(ROOT.dataset.pairsCheckUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seed: pairsPuzzle.seed, index: pairsGuesses.length, choice }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const answer = await response.json();
    pairsGuesses.push({ choice, correct: answer.correct, answer });
    pairsShowing = true;
    renderPairs();
  } catch (e) {
    $("game-message").textContent = "Could not check your answer. Please try again.";
  }
}

async function loadPairs() {
  $("game-message").textContent = "";
  $("game-meta").textContent = "Loading ten pairs…";
  $("pairs").hidden = true;
  try {
    const response = await fetch(ROOT.dataset.pairsUrl);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    pairsPuzzle = await response.json();
  } catch (e) {
    $("game-meta").textContent = "The pairs could not be loaded. Please try again.";
    return;
  }
  pairsGuesses = [];
  pairsShowing = false;
  if (!pairsPuzzle.rounds.length) {
    $("game-progress").replaceChildren();
    $("game-meta").textContent = "Which came first?";
    $("game-message").textContent = "There are not enough events for pairs yet.";
    return;
  }
  $("game-meta").textContent = "Which came first? · pick the earlier event of each pair, years hidden";
  $("pairs").hidden = false;
  renderPairs();
}

async function initPairs() {
  ROOT.classList.add("game-layout-pairs");
  $("game-archive-note").hidden = true;
  [0, 1].forEach((side) => pairsCard(side).addEventListener("click", () => pickPair(side)));
  $("pairs-next").addEventListener("click", () => {
    pairsShowing = false;
    renderPairs();
  });
  $("pairs-again").addEventListener("click", loadPairs);
  await loadPairs();
}

async function init() {
  renderModes();
  if (PAIRS) {
    await initPairs();
    return;
  }
  if (PRACTICE) {
    const era = PARAMS.get("era");
    const category = PARAMS.get("category");
    if (era !== null && [...$("practice-era").options].some((o) => o.value === era)) $("practice-era").value = era;
    if (category !== null && [...$("practice-category").options].some((o) => o.value === category)) {
      $("practice-category").value = category;
    }
    await loadPractice();
    return;
  }
  const requested = new URLSearchParams(window.location.search).get("date");
  const day = requested && /^\d{4}-\d{2}-\d{2}$/.test(requested) ? requested : "today";
  try {
    const response = await fetch(ROOT.dataset.puzzleUrl.replace("DAY", day) + (HARD ? "?hard=1" : ""));
    if (response.status === 404) {
      $("game-meta").textContent = "There is no game for that day.";
      const link = el("a", null, "Play today's game");
      link.href = pageUrl({ practice: false });
      $("game-message").replaceChildren(link);
      return;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    puzzle = await response.json();
  } catch (e) {
    $("game-meta").textContent = "The game could not be loaded. Please reload the page.";
    return;
  }

  renderHeader();
  renderCountdown();
  renderArchive();
  if (!puzzle.rounds.length) {
    $("game-message").textContent = "There are no events to play yet.";
    return;
  }

  const saved = store.days[storeKey(puzzle.date)];
  // Keep saved progress unless the day's events changed since it was played.
  if (saved && sameRounds(saved.rounds, puzzle.rounds) && Array.isArray(saved.guesses)) {
    record = saved;
  } else {
    record = { rounds: puzzle.rounds, guesses: [] };
    store.days[storeKey(puzzle.date)] = record;
  }
  if (record.guesses.length >= record.rounds.length) showAllResults();
  render();
}

init();
