// Every network call gets a deadline: a stalled API must not leave the tab
// on the loading text forever. A timeout rejects like a network error.
const FETCH_TIMEOUT_MS = 8000;

function fetchWithTimeout(url, ms = FETCH_TIMEOUT_MS) {
  return fetch(url, { signal: AbortSignal.timeout(ms) });
}

// Local date, not UTC: midnight rollover should follow the user's clock
function localDateStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Several new tabs can open at once (session restore, a burst of Cmd+T).
// Picking and saving today's artwork runs under a lock shared by every
// Dart tab, so the first tab picks and the rest reuse its choice.
const PICK_LOCK = "dart-pick";

async function init() {
  const todayStr = localDateStr();
  let today;
  try {
    const item = await navigator.locks.request(PICK_LOCK, async () => {
      ({ today } = await chrome.storage.local.get(["today"]));
      if (today?.date === todayStr) return today.item;
      return pickAndSave(todayStr);
    });
    await prepareAndShow(item);
  } catch (err) {
    console.error("Failed to pick today's artwork:", err);
    // Fallback: show yesterday's item if we have one, otherwise the error state
    if (today?.item) {
      swapTo(today.item);
    } else {
      showError();
    }
  }
}

// Picks a new artwork, stores it as today's item and shows it.
// Used by the refresh button.
async function loadFresh() {
  const todayStr = localDateStr();
  const item = await navigator.locks.request(PICK_LOCK, () => pickAndSave(todayStr));
  await prepareAndShow(item);
}

// Call with PICK_LOCK held
async function pickAndSave(todayStr) {
  let { seenIds = [] } = await chrome.storage.local.get(["seenIds"]);

  let item;
  try {
    item = await pickItemForDate(todayStr, seenIds);
  } catch (err) {
    // Every artwork in the pool has been shown: start the cycle over
    if (err.message === "No unseen artworks left") {
      seenIds = [];
      item = await pickItemForDate(todayStr, seenIds);
    } else {
      throw err;
    }
  }
  await chrome.storage.local.set({
    today: { date: todayStr, item },
    seenIds: [...seenIds, item.id],
  });
  return item;
}

// Everything that changes the layout (image, story) is ready before the
// artwork is swapped in, so the page changes once instead of growing and
// shrinking as pieces arrive. A slow source gets a deadline: what's late is
// saved for the next tab rather than shown mid-view, except the colors,
// which fade in without moving anything. Each piece is looked up once per
// artwork and saved with it.
const PREPARE_DEADLINE_MS = 4000;

async function prepareAndShow(item) {
  const blurbTask = needsBlurb(item) ? fetchBlurb(item).then((b) => applyBlurb(item, b)) : null;
  const paletteTask = hasCurrentPalette(item)
    ? null
    : extractPalette(item.image).then((p) => {
        if (p) item.palette = p;
      });
  const all = Promise.all([blurbTask, paletteTask, preloadImage(item.image)]);

  await Promise.race([all, sleep(PREPARE_DEADLINE_MS)]);
  // Render from a snapshot: a story that lands after this must not appear
  // under an artwork the reader is already looking at
  await swapTo({ ...item });

  all.then(async () => {
    if (currentItemId === item.id) {
      if (hasCurrentPalette(item)) applyPalette(item.palette);
      // Never leave the previous artwork's colors around this one
      else resetPalette();
    }
    await saveIfStillToday(item);
  });
}

function needsBlurb(item) {
  // A museum's own text is English; in a supported UI language a localized
  // Wikipedia summary is still worth a try
  const wantsLocal = item.fact && item.factLang !== UI_LANG && SUMMARY_LANGS.includes(UI_LANG);
  return (!item.fact || wantsLocal) && !item.blurbTried;
}

function applyBlurb(item, blurb) {
  item.blurbTried = true;
  // A one-line local stub ("French painter.") doesn't beat a museum's
  // paragraph, even in the reader's own language
  const beatsMuseumText = blurb?.lang === UI_LANG && blurb.text.length >= 120;
  if (blurb && (!item.fact || beatsMuseumText)) {
    item.fact = blurb.text;
    item.factUrl = blurb.url;
    item.factSource = "wikipedia";
    item.factLang = blurb.lang;
  }
}

// Write back only if this is still today's artwork: a refresh in this or
// another tab may have replaced it while we were fetching
async function saveIfStillToday(item) {
  await navigator.locks.request(PICK_LOCK, async () => {
    const { today } = await chrome.storage.local.get(["today"]);
    if (today?.item?.id === item.id) {
      await chrome.storage.local.set({ today: { date: today.date, item } });
    }
  });
}

// Resolves once the image is downloaded and decoded, so swapping it in
// shows it at its final size at once. A broken image resolves too; the
// <img> error handler deals with it after the swap.
function preloadImage(url) {
  const img = new Image();
  img.src = url;
  return img.decode().catch(() => {});
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Fades the current artwork out, renders the new one and fades it in
const FADE_MS = 250;

async function swapTo(item) {
  const artwork = document.getElementById("artwork");
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!artwork.hidden && !reduceMotion) {
    artwork.classList.add("fading");
    await sleep(FADE_MS);
  }
  render(item);
  // Let the hidden→shown change paint at opacity 0 before fading in
  requestAnimationFrame(() => requestAnimationFrame(() => artwork.classList.remove("fading")));
}

// Browser UI language decides the summary language; en is the fallback
const UI_LANG = (chrome.i18n?.getUILanguage?.() || "en").slice(0, 2).toLowerCase();
const SUMMARY_LANGS = ["tr", "nl"];

// Short factual blurb from Wikipedia: the artwork's own page if it has one,
// otherwise the artist's page. Fails silently: a missing blurb is fine.
async function fetchBlurb(item) {
  // artistKnown is false when the artist line is really a culture ("China"),
  // which would look up the country; older items don't carry the flag
  const rawArtist =
    item.artist && item.artist !== "Unknown artist" && item.artistKnown !== false
      ? item.artist
      : null;
  // The Met often appends a parenthetical ("Lippo Vanni (Lippo Vanni di
  // Giovanni)") that breaks exact-title lookups; search with the clean name
  const cleanArtist = rawArtist
    ? rawArtist.replace(/\s*\(.*?\)\s*/g, " ").trim()
    : null;
  // "French Painter" is an attribution, not a person: looking it up finds
  // "List of French painters", and its "surname" matches any art article
  const artist = cleanArtist && !isAnonymousArtist(cleanArtist) ? cleanArtist : null;

  // Try the artwork title first (strip any parenthetical, Met titles are long)
  const cleanTitle = item.title.replace(/\s*\(.*?\)\s*/g, " ").trim();
  const artworkSummary = await wikiSummary(cleanTitle);
  if (artworkSummary && isRelevant(artworkSummary.text, artist)) {
    return localizedSummary(artworkSummary);
  }

  // Exact route: the Met often gives us the artist's Wikidata ID, which maps
  // straight to the right Wikipedia page (immune to name ambiguity)
  if (item.wikidata) {
    const viaWikidata = await wikidataArtistSummary(item.wikidata);
    if (viaWikidata) return localizedSummary(viaWikidata);
  }

  if (artist) {
    const artistSummary = await wikiSummary(artist);
    if (artistSummary && isAboutArtist(artistSummary)) return localizedSummary(artistSummary);
  }
  return null;
}

async function wikidataArtistSummary(wikidataUrl) {
  try {
    const qid = wikidataUrl.match(/Q\d+/)?.[0];
    if (!qid) return null;
    const res = await fetchWithTimeout(
      "https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&origin=*" +
        `&ids=${qid}&props=sitelinks&sitefilter=enwiki`
    );
    if (!res.ok) return null;
    const data = await res.json();
    const title = data.entities?.[qid]?.sitelinks?.enwiki?.title;
    if (!title) return null;
    return wikiSummary(title);
  } catch {
    return null;
  }
}

// If the browser runs in a supported language, look up the English page's
// counterpart via langlinks and take the summary from that edition instead.
// Any failure falls back to the English summary.
async function localizedSummary(enSummary) {
  if (!SUMMARY_LANGS.includes(UI_LANG)) return enSummary;
  try {
    const res = await fetchWithTimeout(
      "https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*" +
        `&prop=langlinks&lllang=${UI_LANG}&redirects=1&titles=${encodeURIComponent(enSummary.title)}`
    );
    if (!res.ok) return enSummary;
    const data = await res.json();
    const page = Object.values(data.query?.pages || {})[0];
    const localTitle = page?.langlinks?.[0]?.["*"];
    if (!localTitle) return enSummary;

    const local = await wikiSummary(localTitle, UI_LANG);
    return local || enSummary;
  } catch {
    return enSummary;
  }
}

// A summary found by artwork title should mention the artist's surname,
// otherwise it's probably an unrelated page that happens to share the name
// Met attributions for unnamed makers: "French Painter", "Netherlandish
// Painter", "Italian (Florentine) Painter" (parenthetical already stripped),
// "Unknown", "Anonymous". Named masters ("Master of the …") are real pages.
function isAnonymousArtist(name) {
  return /(^|\s)(painter|artist|sculptor|maker|school)s?$/i.test(name) ||
    /^(unknown|anonymous)\b/i.test(name);
}

// A plain name lookup can land on a namesake ("Nicholas Dixon" the
// miniaturist → Nick Dixon the TV presenter): the page must be about a
// maker of art. Wikidata's short description ("English portrait painter")
// or the opening sentence tells.
function isAboutArtist(summary) {
  const ART_WORDS = /\b(paint|artist|sculpt|engrav|draughts|drafts|illustrat|printmak|miniatur|etcher|calligraph|potter|art\b)/i;
  const firstSentence = summary.text.split(/(?<=[.!?])\s/)[0];
  return ART_WORDS.test(summary.description || "") || ART_WORDS.test(firstSentence);
}

function isRelevant(text, artist) {
  if (!artist) return false;
  const parts = artist.trim().split(/\s+/);
  const surname = parts[parts.length - 1];
  return text.toLowerCase().includes(surname.toLowerCase());
}

async function wikiSummary(term, lang = "en") {
  try {
    const res = await fetchWithTimeout(
      `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(term)}`
    );
    if (!res.ok) return null;
    const data = await res.json();
    // "standard" filters out disambiguation and missing pages; list pages
    // are "standard" too but never tell a story
    if (data.type !== "standard" || !data.extract) return null;
    if (/^(list|lists|index) of\b/i.test(data.title)) return null;
    return {
      title: data.title,
      text: smartTruncate(data.extract),
      url: data.content_urls?.desktop?.page || "",
      description: data.description || "",
      lang,
    };
  } catch {
    return null;
  }
}

// Sentence-aware truncation: accumulates whole sentences up to ~maxChars,
// never cuts mid-sentence. Masks common abbreviations (ca. 1810, St. Peter)
// so their periods aren't mistaken for sentence ends.
function smartTruncate(text, maxChars = 340) {
  const ABBR = /\b(ca|c|cf|St|Mr|Mrs|Ms|Dr|Prof|Jr|Sr|no|vol|ed|b|d|r)\.(?=\s)/g;
  const masked = text.replace(ABBR, (m) => m.replace(".", "\u0001"));
  const sentences = masked.match(/[^.!?]*[.!?]+(?:\s+|$)/g) || [masked];

  let out = "";
  for (const s of sentences) {
    if (out && (out + s).trim().length > maxChars) break;
    out += s;
  }
  return (out || masked).trim().replace(/\u0001/g, ".");
}

async function pickItemForDate(dateStr, seenIds) {
  // Phase 3: try date-based content first (Wikipedia "on this day")
  const dateBased = await pickDateBased(dateStr, seenIds);
  if (dateBased) return dateBased;

  // Otherwise a random artwork from one of the museum shelves (sources.js)
  return pickFromShelves(seenIds);
}

// TODO Phase 3: filter art-related events from the Wikipedia REST
// "on this day" endpoint. Always falls through to random for now.
async function pickDateBased(dateStr, seenIds) {
  return null;
}

// --- Palette: derive page colors from the painting itself ---

function hasCurrentPalette(item) {
  return item.palette?.v === PALETTE_VERSION;
}

// Bump when extractPalette changes, so cached items get recomputed
const PALETTE_VERSION = 2;

// The painting's own color: coarse RGB buckets on a downscaled copy, where
// grey, near-white and near-black pixels (paper, backdrops, dark varnish)
// don't count and more saturated buckets weigh more. A painting that is
// almost all neutral (an ink drawing) falls back to its plain dominant tone.
// We only keep hue and saturation; lightness is fixed per role.
async function extractPalette(imageUrl) {
  try {
    const res = await fetchWithTimeout(imageUrl);
    if (!res.ok) return null;
    const bitmap = await createImageBitmap(await res.blob());

    const size = 48;
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0, size, size);
    const { data } = ctx.getImageData(0, 0, size, size);

    const all = new Map();
    const colorful = new Map();
    let colorfulCount = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const key = `${r >> 5}-${g >> 5}-${b >> 5}`;
      addToBucket(all, key, r, g, b, 1);

      const { s, l } = rgbToHsl(r, g, b);
      if (s >= 12 && l >= 6 && l <= 90) {
        addToBucket(colorful, key, r, g, b, s / 100);
        colorfulCount++;
      }
    }

    const pixels = data.length / 4;
    const buckets = colorfulCount >= pixels * 0.03 ? colorful : all;
    let best = null;
    for (const e of buckets.values()) {
      if (!best || e.w > best.w) best = e;
    }
    const { h, s } = rgbToHsl(best.r / best.n, best.g / best.n, best.b / best.n);
    return { h: Math.round(h), s: Math.round(s), v: PALETTE_VERSION };
  } catch {
    return null;
  }
}

function addToBucket(buckets, key, r, g, b, weight) {
  const e = buckets.get(key) || { r: 0, g: 0, b: 0, n: 0, w: 0 };
  e.r += r;
  e.g += g;
  e.b += b;
  e.n++;
  e.w += weight;
  buckets.set(key, e);
}

function rgbToHsl(r, g, b) {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l: l * 100 };

  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
  else if (max === g) h = ((b - r) / d + 2) * 60;
  else h = ((r - g) / d + 4) * 60;
  return { h, s: s * 100, l: l * 100 };
}

// Same hue everywhere: dark wall, a slightly lighter dark placard, pale ink
const PALETTE_VARS = ["--wall", "--placard", "--ink", "--ink-soft", "--accent", "--rule"];

// Back to the neutral gallery colors from newtab.css
function resetPalette() {
  for (const v of PALETTE_VARS) document.documentElement.style.removeProperty(v);
}

function applyPalette({ h, s }) {
  const root = document.documentElement.style;
  root.setProperty("--wall", `hsl(${h} ${Math.min(s, 40)}% 12%)`);
  root.setProperty("--placard", `hsl(${h} ${Math.min(s, 30)}% 18%)`);
  root.setProperty("--ink", `hsl(${h} 12% 88%)`);
  root.setProperty("--ink-soft", `hsl(${h} 8% 62%)`);
  root.setProperty("--accent", `hsl(${h} 45% 68%)`);
  root.setProperty("--rule", `hsl(${h} 12% 30%)`);
}

// Id of the artwork on screen, so late async work can tell if it's stale
let currentItemId = null;

function render(item) {
  currentItemId = item.id;
  if (hasCurrentPalette(item)) applyPalette(item.palette);
  document.getElementById("loading").hidden = true;
  document.getElementById("error").hidden = true;

  hideNotice();
  const img = document.getElementById("art-image");
  img.classList.remove("broken");
  img.src = item.image;
  img.alt = `${item.title}, ${item.artist}`;

  document.getElementById("art-title").textContent = item.title;
  document.getElementById("art-artist").textContent = item.artist;
  document.getElementById("art-meta").textContent = [item.date, item.medium, item.museum]
    .filter(Boolean)
    .join(" · ");
  document.getElementById("art-fact").textContent = item.fact || "";

  const source = document.getElementById("fact-source");
  // Only Wikipedia text needs a credit; a museum's own text is covered by
  // the museum link (items from before v0.3 have no factSource)
  if (item.fact && item.factUrl && item.factSource !== "museum") {
    source.href = item.factUrl;
    source.hidden = false;
  } else {
    source.hidden = true;
  }

  const link = document.getElementById("art-link");
  if (item.url) {
    link.href = item.url;
    link.hidden = false;
  } else {
    link.hidden = true;
  }

  document.getElementById("artwork").hidden = false;
}

function showError() {
  document.getElementById("loading").hidden = true;
  document.getElementById("error").hidden = false;
}

// Refresh guard: a generous daily cap so the button can't be used to
// hammer the Met and Wikipedia APIs
const DAILY_REFRESH_LIMIT = 25;

async function refreshCountToday() {
  const { refreshes } = await chrome.storage.local.get(["refreshes"]);
  return refreshes?.date === localDateStr() ? refreshes.count : 0;
}

async function applyRefreshLimitState() {
  if ((await refreshCountToday()) >= DAILY_REFRESH_LIMIT) {
    const btn = document.getElementById("refresh");
    btn.disabled = true;
    btn.title = chrome.i18n.getMessage("limitReached");
  }
}

// Runs a pick with the refresh button showing its spinner
async function withRefreshSpinner(task) {
  const btn = document.getElementById("refresh");
  btn.disabled = true;
  btn.classList.add("loading");
  try {
    await task();
  } finally {
    btn.classList.remove("loading");
    btn.disabled = false;
    await applyRefreshLimitState();
  }
}

document.getElementById("refresh").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  const count = await refreshCountToday();
  if (count >= DAILY_REFRESH_LIMIT) {
    btn.disabled = true;
    btn.title = chrome.i18n.getMessage("limitReached");
    return;
  }
  await chrome.storage.local.set({
    refreshes: { date: localDateStr(), count: count + 1 },
  });

  try {
    await withRefreshSpinner(loadFresh);
  } catch (err) {
    console.error("Failed to fetch another artwork:", err);
    showNotice("refreshFailed");
  }
});

// A dead image link (moved file, CDN hiccup) gets replaced by another
// artwork automatically, a couple of times per page at most, without
// counting against the refresh limit
const MAX_AUTO_REPLACEMENTS = 2;
let autoReplacements = 0;

document.getElementById("art-image").addEventListener("error", async (e) => {
  e.currentTarget.classList.add("broken");
  if (autoReplacements >= MAX_AUTO_REPLACEMENTS) {
    showNotice("imageFailed");
    return;
  }
  autoReplacements++;
  try {
    await withRefreshSpinner(loadFresh);
  } catch (err) {
    console.error("Failed to replace a broken image:", err);
    showNotice("imageFailed");
  }
});

function showNotice(key) {
  const notice = document.getElementById("notice");
  notice.textContent = chrome.i18n.getMessage(key);
  notice.hidden = false;
}

function hideNotice() {
  document.getElementById("notice").hidden = true;
}

// UI strings from _locales, following the browser language
function localize() {
  const t = (key) => chrome.i18n.getMessage(key);
  document.getElementById("loading").textContent = t("loading");
  document.querySelector("#error p").textContent = t("errorText");
  document.getElementById("fact-source").textContent = t("fromWikipedia");
  document.getElementById("art-link").textContent = t("viewAtMuseum");
  const btn = document.getElementById("refresh");
  btn.title = t("showAnother");
  btn.setAttribute("aria-label", t("showAnother"));
}

localize();
// v0.2 cached a single Met pool under this key; v0.3 keeps one per department
chrome.storage.local.remove("metPool");
init();
applyRefreshLimitState();
