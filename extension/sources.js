// Where artworks come from. Each pick draws a shelf at random (by weight),
// falls back to the other shelves if that one fails, and returns an item in
// the shape render() expects. Item ids carry a source prefix ("met:436348")
// so seen lists from different museums never collide.

const MET_BASE = "https://collectionapi.metmuseum.org/public/collection/v1";
const CMA_BASE = "https://openaccess-api.clevelandart.org/api/artworks/";
const AIC_BASE = "https://api.artic.edu/api/v1/artworks/search";
const AIC_IIIF = "https://www.artic.edu/iiif/2";

// Met department lists aren't filterable by type, so only departments that
// are mostly paintings are used, and each object's classification is checked
// (the Lehman Collection also holds drawings and decorative arts). Asian and
// Islamic art at the Met is mostly objects (ceramics, textiles, snuff
// bottles); their paintings come from Cleveland instead, whose API filters
// by type on the server.
const SHELVES = [
  { source: "met", dept: 11, weight: 3 }, // European Paintings
  { source: "met", dept: 15, weight: 1 }, // The Robert Lehman Collection
  { source: "cma", weight: 3 }, // Cleveland Museum of Art, paintings of every region
  { source: "aic", weight: 2 }, // Art Institute of Chicago, paintings of every region
];

const PICKERS = {
  met: (shelf, seen) => pickMet(shelf.dept, seen),
  cma: (shelf, seen) => pickCleveland(seen),
  aic: (shelf, seen) => pickChicago(seen),
};

class PoolExhausted extends Error {}

async function pickFromShelves(seenIds) {
  const seen = new Set(seenIds.map(String));
  let exhausted = 0;
  let lastError;
  for (const shelf of weightedOrder(SHELVES)) {
    try {
      const item = await PICKERS[shelf.source](shelf, seen);
      if (item) return item;
    } catch (err) {
      if (err instanceof PoolExhausted) exhausted++;
      lastError = err;
      console.warn(`Shelf ${shelf.source}${shelf.dept ?? ""} failed:`, err);
    }
  }
  if (exhausted === SHELVES.length) throw new Error("No unseen artworks left");
  throw lastError || new Error("No suitable artwork found");
}

// All shelves in a random order where heavier shelves tend to come first
function weightedOrder(shelves) {
  return shelves
    .map((s) => ({ s, key: Math.random() ** (1 / s.weight) }))
    .sort((a, b) => b.key - a.key)
    .map(({ s }) => s);
}

// --- The Met ---

// A department's object-ID list changes slowly and can be large (Lehman
// alone is ~2.6k ids), so it's cached for a week rather than refetched daily
const MET_POOL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

async function getMetPool(dept) {
  const { metPools = {} } = await chrome.storage.local.get(["metPools"]);
  const cached = metPools[dept];
  if (cached?.ids?.length && Date.now() - cached.fetchedAt < MET_POOL_MAX_AGE_MS) {
    return cached.ids;
  }

  // /objects lists a department's ids directly; /search returns HTTP 410
  const res = await fetchWithTimeout(`${MET_BASE}/objects?departmentIds=${dept}`, 15000);
  if (!res.ok) throw new Error(`Met /objects: ${res.status}`);
  const { objectIDs } = await res.json();
  if (!objectIDs?.length) throw new Error("Met returned no object IDs");

  metPools[dept] = { fetchedAt: Date.now(), ids: objectIDs };
  await chrome.storage.local.set({ metPools });
  return objectIDs;
}

async function pickMet(dept, seen) {
  const objectIDs = await getMetPool(dept);
  // Seen lists from before v0.3 hold bare Met ids
  const candidates = objectIDs.filter((id) => !seen.has(`met:${id}`) && !seen.has(String(id)));
  if (!candidates.length) throw new PoolExhausted(`Met department ${dept}`);

  // Look up a few random objects at once until one is a public-domain object
  // with an image. Pools are unfiltered, so expect several misses; batches
  // keep the worst case at a few timeouts instead of fifteen in a row.
  const BATCH = 3;
  const ROUNDS = 5;
  for (let round = 0; round < ROUNDS; round++) {
    const ids = Array.from({ length: BATCH }, () =>
      candidates[Math.floor(Math.random() * candidates.length)]
    );
    const objects = await Promise.all(ids.map(fetchMetObject));
    const hit = objects.find(
      (obj) => obj?.isPublicDomain && obj.primaryImageSmall && isMetPainting(obj)
    );
    if (hit) return metItem(hit);
  }
  return null;
}

function isMetPainting(obj) {
  // Some paintings only have an old black-and-white photo ("ep87.2.bw.R.jpg")
  if (/\.bw\./i.test(obj.primaryImageSmall)) return false;
  // Portrait miniatures are thumbnail-sized ovals on a white backdrop
  return /^paintings$/i.test(obj.classification || "") ||
    /^painting$/i.test(obj.objectName || "");
}

// One object lookup; a slow or failed object counts as a miss, not an error
async function fetchMetObject(id) {
  try {
    const res = await fetchWithTimeout(`${MET_BASE}/objects/${id}`);
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

function metItem(obj) {
  return {
    id: `met:${obj.objectID}`,
    museum: "The Met",
    title: obj.title || "Untitled",
    // Works without a named maker are better described by their culture
    // than by "Unknown artist"
    artist: obj.artistDisplayName || obj.culture || "Unknown artist",
    artistKnown: Boolean(obj.artistDisplayName),
    wikidata: obj.artistWikidata_URL || "",
    date: obj.objectDate || "",
    medium: obj.medium || "",
    department: obj.department || "",
    image: obj.primaryImageSmall,
    url: obj.objectURL || "",
    fact: "", // filled from Wikipedia after the artwork is shown
  };
}

// --- Cleveland Museum of Art ---

// Open Access API: CC0 paintings with an image. The total is cached so a
// random offset can be drawn without an extra request.
const CMA_QUERY = "cc0=1&has_image=1&type=Painting";

async function pickCleveland(seen) {
  const { cmaTotal = 3900 } = await chrome.storage.local.get(["cmaTotal"]);

  for (let attempt = 0; attempt < 5; attempt++) {
    const skip = Math.floor(Math.random() * cmaTotal);
    const res = await fetchWithTimeout(`${CMA_BASE}?${CMA_QUERY}&limit=1&skip=${skip}`);
    if (!res.ok) throw new Error(`Cleveland: ${res.status}`);
    const { info, data } = await res.json();
    if (info?.total && info.total !== cmaTotal) {
      await chrome.storage.local.set({ cmaTotal: info.total });
    }
    const art = data?.[0];
    if (art && isGoodCleveland(art) && !seen.has(`cma:${art.id}`)) return clevelandItem(art);
  }
  return null;
}

// "Painting" also covers manuscript pages that are only script, such as
// palm-leaf sutra folios: skip text pages and long strips that would show
// as a thin band across the screen
function isGoodCleveland(art) {
  const web = art.images?.web;
  if (!web?.url) return false;
  if (/^text\b/i.test(art.title || "")) return false;
  return hasScreenFriendlyShape(web.width, web.height);
}

// Long scrolls and strips would show as a thin band across the screen
function hasScreenFriendlyShape(width, height) {
  const ratio = Number(width) / Number(height);
  return ratio >= 1 / 3 && ratio <= 3;
}

function clevelandItem(art) {
  // "Claude Monet (French, 1840–1926)" → "Claude Monet"; anonymous works
  // have no creators and are described by their culture instead
  const creator = art.creators?.[0]?.description?.replace(/\s*\(.*\)\s*$/, "").trim();
  const story = plainText(art.description) || plainText(art.did_you_know);
  return {
    id: `cma:${art.id}`,
    museum: "Cleveland Museum of Art",
    title: art.title || "Untitled",
    artist: creator || art.culture?.[0] || "Unknown artist",
    artistKnown: Boolean(creator),
    wikidata: "",
    date: art.creation_date || "",
    medium: art.technique || "",
    department: art.department || "",
    image: art.images.web.url,
    url: art.url || "",
    // The museum's own text beats a Wikipedia guess
    fact: story ? smartTruncate(story) : "",
    factSource: story ? "museum" : undefined,
    factLang: story ? "en" : undefined,
  };
}

function plainText(html) {
  if (!html) return "";
  return new DOMParser().parseFromString(html, "text/html").body.textContent.trim();
}

// --- Art Institute of Chicago ---

// The search API filters on the server, but won't page past the first 1000
// hits. Sorting by id in either direction reaches every hit: a random index
// in the first 1000 is read from the front, any other from the back.
const AIC_QUERY = JSON.stringify({
  query: {
    bool: {
      filter: [
        { term: { is_public_domain: true } },
        { term: { "artwork_type_title.keyword": "Painting" } },
        { exists: { field: "image_id" } },
      ],
    },
  },
});
const AIC_FIELDS = [
  "id", "title", "artist_title", "place_of_origin", "date_display",
  "medium_display", "department_title", "image_id", "thumbnail", "description",
].join(",");
const AIC_MAX_OFFSET = 1000;

async function pickChicago(seen) {
  const { aicTotal = 1935 } = await chrome.storage.local.get(["aicTotal"]);

  for (let attempt = 0; attempt < 5; attempt++) {
    const index = Math.floor(Math.random() * aicTotal);
    const fromFront = index < AIC_MAX_OFFSET;
    const params = JSON.parse(AIC_QUERY);
    params.sort = [{ id: fromFront ? "asc" : "desc" }];
    const page = fromFront ? index + 1 : aicTotal - index;
    const url = `${AIC_BASE}?params=${encodeURIComponent(JSON.stringify(params))}` +
      `&fields=${AIC_FIELDS}&limit=1&page=${Math.min(page, AIC_MAX_OFFSET)}`;

    const res = await fetchWithTimeout(url);
    if (!res.ok) throw new Error(`Chicago: ${res.status}`);
    const { pagination, data } = await res.json();
    if (pagination?.total && pagination.total !== aicTotal) {
      await chrome.storage.local.set({ aicTotal: pagination.total });
    }
    const art = data?.[0];
    if (art && isGoodChicago(art) && !seen.has(`aic:${art.id}`)) return chicagoItem(art);
  }
  return null;
}

function isGoodChicago(art) {
  if (!art.image_id) return false;
  const { width, height } = art.thumbnail || {};
  return !width || !height || hasScreenFriendlyShape(width, height);
}

function chicagoItem(art) {
  // The museum's descriptions are CC BY; the museum name and the link to
  // its page are shown with every artwork, which credits them
  const story = plainText(art.description);
  return {
    id: `aic:${art.id}`,
    museum: "Art Institute of Chicago",
    title: art.title || "Untitled",
    artist: art.artist_title || art.place_of_origin || "Unknown artist",
    artistKnown: Boolean(art.artist_title),
    wikidata: "",
    date: art.date_display || "",
    medium: art.medium_display || "",
    department: art.department_title || "",
    // 843px wide is the size the museum recommends and caches
    image: `${AIC_IIIF}/${art.image_id}/full/843,/0/default.jpg`,
    url: `https://www.artic.edu/artworks/${art.id}`,
    fact: story ? smartTruncate(story) : "",
    factSource: story ? "museum" : undefined,
    factLang: story ? "en" : undefined,
  };
}
