// @ts-check
// Kino plugin: Cuevana Pro -- movies and series in Spanish (Latino, Castilian) or in their original language, from wv3.cuevana3.eu.
// Follows the CloudStream provider "CuevanaProvider": the listing pages, the `__NEXT_DATA__` JSON of a title and the `player.php` pages that name
// each server's video address. StreamWish and VidHide open with plain requests (./extractors); VOE goes through the hidden browser.

import { SITE, GENRES, parseCards, parseTitle, parseServers, parsePlayer } from "./cuevana.js";
import { makeReq, UA } from "./util/http.js";
import { makeStandardScreen } from "./std/index.js";
import { rankServers } from "./std/rank.js";
import { LOGO, LOGO_ASPECT } from "./logo.js";
import { resolveViaHelper, resolverInstalled } from "./resolve-door.js";
import { searchWithTerms } from "./util/terms.js";
import { peek } from "./util/probe.js";

// Kino waits for every request a call left running before it delivers the call's answer (quickjs-kt joins the pending async work), so a Home that
// gave up on a slow row at its own budget was still held until that row's request ended, or retried: measured on users' devices Home ran 21-34 s
// with rows logged as "skipped: its source did not answer in time", and Kino threw the whole answer away at 20 s. Asking Kino to drop what a call
// leaves running (the prelude reads this flag after every call; Kino 0.9.55 and later, an older one ignores it) lets the answer leave at the budget.
globalThis.__kinoDropPendingFetches = true;


const CACHE_MS = 10 * 60 * 1000;
const RESOLVE_MS = 60000;
const CAPTURE_MS = 20000;
const MAX_CAPTURES = 2;

// A WebView capture costs up to 20 s whether or not it finds the video, so the budget is spent on the ATTEMPT, and a capture
// only starts if a whole page still fits before this resolve's deadline (Kino gives a browser plugin 75 s; a resolve that
// chained several failed captures ran past it and the person was left on an endless spinner).
const CAPTURE_PAGE_MS = 23000;
/** Spend one hidden-browser capture if the budget and the clock allow it; asked right before the capture starts. */
function takeCapture(budget) {
  if (!budget || budget.captures <= 0 || budget.deadline - Date.now() < CAPTURE_PAGE_MS) return false;
  budget.captures -= 1;
  return true;
}

const MAX_COPIES = 10;
const PAGE = 24;
const HLS = "application/vnd.apple.mpegurl";

// ---- i18n ----

const STRINGS = {
  es: {
    news: "Novedades", movies: "Películas", series: "Series", genres: "Géneros", premieres: "Estrenos", updatedMovies: "Películas actualizadas", updatedSeries: "Series actualizadas",
    premiereMovies: "Películas estrenos", premiereSeries: "Series estrenos", kids: "Infantil", trendingMovies: "Películas en tendencia", trendingSeries: "Series en tendencia", more: "Más",
    latino: "Latino", spanish: "Castellano", english: "Inglés", japanese: "Japonés", episode: "Episodio",
    heroText: "Películas y series en español latino, con estrenos al día.",
    unavailable: "El servicio no está disponible en este momento.", noEpisodes: "No se encontraron episodios de esta serie.", noStreams: "Ningún servidor de este título abrió. Prueba más tarde.",
    statusLine: "Listas guardadas: {n}", cacheCleared: "Caché vaciada.",
    needResolver: "Para reproducir, abre Cuevana Pro desde el menú e instala el motor de reproducción que te pedirá.",
  },
  en: {
    news: "What's new", movies: "Movies", series: "Series", genres: "Genres", premieres: "Premieres", updatedMovies: "Updated movies", updatedSeries: "Updated series",
    premiereMovies: "Movie premieres", premiereSeries: "Series premieres", kids: "Kids", trendingMovies: "Trending movies", trendingSeries: "Trending series", more: "More",
    latino: "Latino", spanish: "Castilian", english: "English", japanese: "Japanese", episode: "Episode",
    heroText: "Movies and series in Latin American Spanish, with new releases.",
    unavailable: "The service is not available right now.", noEpisodes: "No episodes found for this series.", noStreams: "No server of this title opened. Try again later.",
    statusLine: "Lists kept: {n}", cacheCleared: "Cache cleared.",
    needResolver: "To play, open Cuevana Pro from the menu and install the playback engine it asks for.",
  },
};
const t = (key) => {
  const lang = String(kino.lang || "").toLowerCase().startsWith("es") ? "es" : "en";
  return STRINGS[lang][key] || STRINGS.es[key] || key;
};

// ---- helpers ----

async function getPage(url, headers, ms) {
  const r = await kino.fetch(url, { headers: { "User-Agent": UA, "Accept-Language": "es-MX,es;q=0.9", ...(headers || {}) }, timeoutMs: ms || 15000 });
  if (!r.ok) throw kino.error("unavailable", `Cuevana ${r.status} ${url}`, { userMessage: t("unavailable") });
  return r.text();
}

async function cached(key, fn) {
  try {
    const raw = kino.storage.get("c:" + key);
    const e = raw ? JSON.parse(raw) : null;
    if (e && Date.now() - e.at < CACHE_MS) return e.v;
  } catch (_) { /* no cache */ }
  const v = await fn();
  if (Array.isArray(v) && !v.length) return v; // an empty answer may be a throttle or a hiccup: not kept
  try { kino.storage.set("c:" + key, JSON.stringify({ at: Date.now(), v }), { ttlMs: CACHE_MS }); } catch (_) { /* a full storage only costs a refetch */ }
  return v;
}

const fold = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const hash36 = (s) => { let h = 5381; for (const ch of String(s)) h = ((h * 33) ^ ch.codePointAt(0)) >>> 0; return h.toString(36); };

function toItem(card, genreName) {
  const item = {
    id: "cp-" + (fold(card.slug).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 90) || "t") + "-" + hash36(card.kind + card.slug),
    ref: (card.kind === "movie" ? "m:" : "s:") + card.slug, title: card.title, kind: card.kind,
  };
  if (card.poster) item.poster = card.poster;
  if (card.year) item.year = String(card.year);
  if (card.tmdb) item.ids = { tmdb: card.tmdb };
  if (card.rating) item.rating = card.rating;
  if (genreName) item.genres = [genreName];
  return item;
}

// ---- the lists ----

const LISTS = {
  peliculas: { path: "/peliculas", titleKey: "updatedMovies", genre: "peliculas" },
  estrenos: { path: "/peliculas/estrenos", titleKey: "premiereMovies", genre: "peliculas" },
  tendencias: { path: "/peliculas/tendencias/semana", titleKey: "trendingMovies", genre: "peliculas" },
  series: { path: "/series", titleKey: "updatedSeries", genre: "series" },
  sestrenos: { path: "/series/estrenos", titleKey: "premiereSeries", genre: "series" },
  stendencias: { path: "/series/tendencias/semana", titleKey: "trendingSeries", genre: "series" },
  infantil: { path: "/genero/familia", titleKey: "kids", genre: "infantil" },
};

/** `{ path, title, genre }` for a browse ref ("list:<name>" or "genre:<slug>"); null for anything else. */
function refOf(ref) {
  const m = /^(list|genre):([a-z0-9-]+)$/.exec(String(ref || ""));
  if (!m) return null;
  if (m[1] === "list") { const l = LISTS[m[2]]; return l ? { ...l, title: t(l.titleKey) } : null; }
  const g = GENRES.find((x) => x[0] === m[2]);
  return g ? { path: "/genero/" + g[0], title: g[1], genre: undefined, genreName: g[1] } : null;
}

async function listPage(def, page, ms) {
  const url = SITE + def.path + (page > 1 ? "/page/" + page : "");
  const cards = await cached(`l:${def.path}:${page}`, async () => parseCards(await getPage(url, undefined, ms)));
  return { cards, more: cards.length >= PAGE };
}

const safeRow = async (id, fn) => { try { return await fn(); } catch (e) { kino.log("row " + id + ": " + (e && e.message)); return null; } };

async function rowOf(id, ref, genre, ms) {
  const def = refOf(ref);
  const { cards } = await listPage(def, 1, ms);
  const items = cards.slice(0, 20).map((c) => toItem(c, def.genreName));
  return items.length ? { id, title: def.title, items, ref, genre: genre || def.genre || "peliculas" } : null;
}

// ---- exports ----

// Home has 20 s and the site answers slowly (or not at all) from many devices: before, one slow row held all five until the call
// was cut. Now each request is cut at 8 s, Home answers with the rows that are in by 14 s, and a row that did not arrive (or the
// whole Home when the site is down) comes from the last good copy of that row, kept up to 12 h.
/** The Home's rows (each LISTS entry's `genre` is the type Kino files it under: Películas, Series, Infantil from the Familia genre; the site has no anime section). */
export const HOME_ROWS = ["peliculas", "series", "estrenos", "sestrenos", "tendencias", "infantil"];

/** The type tag each Home row carries, by row id. */
export const homeRowTags = () => Object.fromEntries(HOME_ROWS.map((id) => [id, refOf("list:" + id).genre]));
const HOME_REQUEST_MS = 8000;
const HOME_BUDGET_MS = 14000;
const HOME_KEY = "home1";
const HOME_STALE_MS = 12 * 60 * 60 * 1000;
const HOME_MAX_CHARS = 60000;

/** Resolves when every task is done or after `budgetMs`, whichever is first (kino.sleep takes 5000 ms at most). */
async function settleWithin(tasks, budgetMs) {
  let done = false;
  const all = Promise.all(tasks).then(() => { done = true; });
  const end = Date.now() + budgetMs;
  const clock = (async () => { while (!done && Date.now() < end) await kino.sleep(Math.min(1000, Math.max(1, end - Date.now()))); })();
  await Promise.race([all, clock]);
}

function loadHome() {
  try {
    const store = JSON.parse(kino.storage.get(HOME_KEY) || "null");
    return store && store.rows && typeof store.rows === "object" ? store.rows : {};
  } catch (_) { return {}; }
}

function saveHome(fresh) {
  const now = Date.now();
  const rows = {};
  const old = loadHome();
  for (const id of Object.keys(old)) if (old[id] && now - old[id].at < HOME_STALE_MS) rows[id] = old[id];
  for (const row of fresh) rows[row.id] = { at: now, row };
  try {
    let text = JSON.stringify({ rows });
    if (text.length > HOME_MAX_CHARS) {
      for (const id of Object.keys(rows)) rows[id] = { at: rows[id].at, row: { ...rows[id].row, items: rows[id].row.items.slice(0, 10) } };
      text = JSON.stringify({ rows });
    }
    if (text.length <= HOME_MAX_CHARS) kino.storage.set(HOME_KEY, text, { ttlMs: HOME_STALE_MS });
  } catch (_) { /* a full storage only costs the fallback */ }
}

export async function home() {
  const got = new Array(HOME_ROWS.length).fill(null);
  await settleWithin(HOME_ROWS.map((id, i) => safeRow(id, () => rowOf(id, "list:" + id, undefined, HOME_REQUEST_MS)).then((row) => { got[i] = row; })), HOME_BUDGET_MS);
  const fresh = got.filter(Boolean);
  if (fresh.length) saveHome(fresh);
  const old = loadHome();
  const now = Date.now();
  const rows = [];
  HOME_ROWS.forEach((id, i) => {
    const kept = old[id];
    if (got[i]) rows.push(got[i]);
    else if (kept && kept.row && Array.isArray(kept.row.items) && now - kept.at < HOME_STALE_MS) rows.push(kept.row);
  });
  if (rows.length > fresh.length) kino.log("home: " + (rows.length - fresh.length) + " row(s) from the saved copy");
  return rows;
}

export async function browse(ref, cursor) {
  const def = refOf(ref);
  if (!def) return { items: [] };
  const page = cursor ? Math.max(1, parseInt(cursor, 10) || 1) : 1;
  const { cards, more } = await listPage(def, page);
  return { items: cards.map((c) => toItem(c, def.genreName)), next: more ? String(page + 1) : undefined };
}

async function searchOne(arg, ms) {
  const q = String((typeof arg === "string" ? arg : arg && arg.q) || "").trim();
  const within = typeof arg === "object" && arg && arg.within ? refOf(arg.within) : null;
  if (q.length < 2) return [];
  const cards = await cached("s:" + q.toLowerCase(), async () => parseCards(await getPage(`${SITE}/search?q=${encodeURIComponent(q)}`, undefined, ms)));
  const only = within ? (within.genre === "peliculas" ? "movie" : within.genre === "series" ? "series" : null) : null;
  return cards.filter((c) => !only || c.kind === only).slice(0, 40).map((c) => toItem(c));
}

// A search has 15 s in all and getPage waits 15 s by default, so one slow answer from the site used up the whole call (the field's
// "search timeout"). Each request is cut at 6.5 s, and a next term is only tried while there is time for it.
const SEARCH_REQUEST_MS = 6500;
const SEARCH_BUDGET_MS = 12500;
const SEARCH_MIN_LEFT_MS = 3000;

export async function search(arg) {
  const started = Date.now();
  return searchWithTerms(arg, (a) => {
    const left = SEARCH_BUDGET_MS - (Date.now() - started);
    return left < SEARCH_MIN_LEFT_MS ? [] : searchOne(a, Math.min(SEARCH_REQUEST_MS, left));
  });
}

// ---- the plugin's own section, categories and details ----

export async function section({ tab } = {}) {
  const tabs = [{ id: "novedades", label: t("news") }, { id: "peliculas", label: t("movies") }, { id: "series", label: t("series") }, { id: "estrenos", label: t("premieres") }, { id: "generos", label: t("genres") }];
  const chosen = tabs.some((x) => x.id === tab) ? tab : "novedades";
  const rowsOf = (...names) => Promise.all(names.map((n) => safeRow(n, () => rowOf(n, "list:" + n))));
  let rows = [];
  if (chosen === "novedades") rows = await rowsOf("peliculas", "series", "tendencias");
  else if (chosen === "peliculas") rows = await rowsOf("peliculas", "tendencias", "estrenos");
  else if (chosen === "series") rows = await rowsOf("series", "stendencias", "sestrenos");
  else if (chosen === "estrenos") rows = await rowsOf("estrenos", "sestrenos");
  else rows = await Promise.all(GENRES.slice(0, 6).map(([slug]) => safeRow("g-" + slug, () => rowOf("g-" + slug, "genre:" + slug, slug))));
  rows = rows.filter(Boolean);
  const answer = { tabs, tab: chosen, rows };
  const first = rows.flatMap((r) => r.items).find((i) => i.poster);
  if (first) answer.hero = { title: first.title, text: t("heroText"), image: first.poster };
  return answer;
}

/**
 * One backdrop per Categorías tile: a well-known title of the genre, its TMDB image path at w780 (each checked with a
 * request to image.tmdb.org: 200, image/jpeg). Static on purpose: `categories()` asks nothing of the network. Keys are the
 * site's own slugs; a slug not listed gets no art (Kino draws its plain tile). Kino draws a tile's picture from `art`.
 */
const TILE_ART_SIZE = "w780";
const GENRE_ART = {
  accion: "/gqrnQA6Xppdl8vIb2eJc58VC1tW.jpg", // Mad Max: Fury Road
  animacion: "/g7CHF8gTLGooTbP4GznIGwaqAGL.jpg", // Coco
  aventura: "/zPACwR32amTNvzId9qyapCWXYDJ.jpg", // Raiders of the Lost Ark
  "ciencia-ficcion": "/xJHokMbljvjADYdit5fK5VQsXEG.jpg", // Interstellar
  crimen: "/ejdD20cdHNFAYAN2DlqPToXKyzx.jpg", // The Godfather
  drama: "/pNjh59JSxChQktamG3LMp9ZoQzp.jpg", // The Shawshank Redemption
  familia: "/iJgNOTSBNrC90U2xyYq9ln0b35o.jpg", // Paddington 2
  fantasia: "/oiwc338EoBgS4sEI2ixAny4KQKg.jpg", // The Fellowship of the Ring
  misterio: "/4HWAQu28e2yaWrtupFPGFkdNU7V.jpg", // Knives Out
  romance: "/zdXnJqBaGFVtLoPNuMeKfEYUViZ.jpg", // The Notebook
  suspense: "/iWak7wT0j6ycCc8lKr4NBz9c7n5.jpg", // Gone Girl
  terror: "/nHRUtBwFNnNN70vcQ7lAsjc2T6S.jpg", // A Quiet Place
};
const tileArt = (table, slug) => (table[slug] ? "https://image.tmdb.org/t/p/" + TILE_ART_SIZE + table[slug] : undefined);
const withArt = (tile, art) => (art ? { ...tile, art } : tile);

export async function categories() {
  return GENRES.map(([slug, name]) => (withArt({ id: "g-" + slug, title: name, ref: "genre:" + slug }, tileArt(GENRE_ART, slug))));
}

const slugOf = (ref, prefix) => { const m = new RegExp(`^${prefix}:([a-z0-9-]+)$`).exec(String(ref || "")); return m ? m[1] : null; };
const titlePage = (kind, slug) => cached("p:" + kind + slug, async () => parseTitle(await getPage(`${SITE}/ver-${kind === "movie" ? "pelicula" : "serie"}/${slug}`)));

/** A movie's own page: synopsis, genres, year, runtime, rating and the wide picture. */
export async function details(ref) {
  const slug = slugOf(ref, "m");
  if (!slug) return null;
  const p = await titlePage("movie", slug);
  if (!p) return null;
  const out = { overview: p.overview || undefined, genres: p.genres.length ? p.genres : undefined, poster: p.poster || undefined, backdrop: p.backdrop || undefined, year: p.year ? String(p.year) : undefined, rating: p.rating, runtimeMinutes: p.runtimeMinutes, ids: p.tmdb ? { tmdb: p.tmdb } : undefined };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

export async function episodes(ref) {
  const slug = slugOf(ref, "s");
  if (!slug) throw kino.error("not_found", "unknown ref: " + ref);
  const p = await titlePage("series", slug);
  const list = p ? p.seasons.flatMap((s) => s.episodes.map((e) => ({ ...e, season: s.season }))) : [];
  if (!list.length) throw kino.error("not_found", "no episodes for " + slug, { userMessage: t("noEpisodes") });
  const series = { title: p.title || undefined, poster: p.poster || undefined, backdrop: p.backdrop || undefined, overview: p.overview || undefined, genres: p.genres.length ? p.genres : undefined, year: p.year ? String(p.year) : undefined, rating: p.rating, ids: p.tmdb ? { tmdb: p.tmdb } : undefined };
  for (const k of Object.keys(series)) if (series[k] === undefined) delete series[k];
  return {
    series,
    episodes: list.map((e) => {
      const ep = { season: e.season, number: e.number, ref: `e:${slug}:${e.season}:${e.number}`, title: `${t("episode")} ${e.number}` };
      if (e.thumb) ep.still = e.thumb;
      if (e.date) ep.airDate = e.date;
      return ep;
    }),
  };
}

// ---- resolve ----

const LANGS = ["latino", "spanish", "english", "japanese"];
const SERVER_NAME = { streamwish: "StreamWish", vidhide: "VidHide", voesx: "VOE", doodstream: "DoodStream" };

/** The page of a movie ("m:<slug>") or an episode ("e:<slug>:<season>:<episode>"). */
function pageOf(ref) {
  let m = /^m:([a-z0-9-]+)$/.exec(ref);
  if (m) return `${SITE}/ver-pelicula/${m[1]}`;
  m = /^e:([a-z0-9-]+):(\d+):(\d+)$/.exec(ref);
  return m ? `${SITE}/episodio/${m[1]}-temporada-${m[2]}-episodio-${m[3]}` : null;
}

/** The servers of a page in the order to try them: the preferred language first, then the ones opened with plain requests.
 *  Nothing is dropped up front -- the shared resolver covers DoodStream and many more, and a host it does not know inline
 *  is still handed to the WebView capture. */
async function plan(servers) {
  let pref = "latino";
  try { pref = String(kino.config.get("audio") || "latino"); } catch (_) { pref = "latino"; }
  const lang = (s) => { const i = LANGS.indexOf(s.lang); return s.lang === pref ? -1 : i < 0 ? LANGS.length : i; };
  // Inside a language, the hoster kino-resolver ranks best (its rank call, from the playback audit; Waaw's human check last).
  // `_lt` (the language tier) rides along so resolve can learn a better server order inside each language without disturbing it.
  const ranked = await rankServers(kino, servers, (s) => s.host, lang);
  return ranked.map((s, i) => ({ ...s, i, _lt: lang(s) })).slice(0, MAX_COPIES);
}

// ---- learned server reliability (kept in storage; inside a language, the server that opens for this person is tried first next time) ----
const STATS_KEY = "srvStats";
const STATS_CAP = 24; // halve the counts past this, so a server that recovers climbs back
function readStats() { try { const o = JSON.parse(kino.storage.get(STATS_KEY) || "{}"); return o && typeof o === "object" ? o : {}; } catch (_) { return {}; } }
/** Laplace-smoothed success rate of a server host (unknown = 0.5). */
function scoreOf(id, stats) { const s = stats[id] || { ok: 0, fail: 0 }; return (s.ok + 1) / (s.ok + s.fail + 2); }
/** Record that a server opened (ok=true) or not; never throws. */
function noteServer(id, ok) {
  try {
    const stats = readStats();
    const s = stats[id] || { ok: 0, fail: 0 };
    s[ok ? "ok" : "fail"] += 1;
    if (s.ok + s.fail > STATS_CAP) { s.ok = Math.round(s.ok / 2); s.fail = Math.round(s.fail / 2); }
    stats[id] = s;
    kino.storage.set(STATS_KEY, JSON.stringify(stats));
  } catch (_) { /* the stats are a nicety */ }
}

async function open(server, req, budget) {
  const player = await req(server.url, { headers: { Referer: SITE + "/" } });
  if (!player.ok) return null;
  const embed = parsePlayer(await player.text());
  if (!embed) return null;
  // Every hoster embed goes to the shared kino-resolver (door), with a WebView capture fallback for gated hosts
  // (e.g. VOE) while this call still has capture budget. A `captured` stream skips the playable() probe in resolve().
  const out = await resolveViaHelper(embed, kino, SITE + "/", () => takeCapture(budget));
  return out;
}

const labelOf = (s) => `${t(s.lang)} · ${SERVER_NAME[s.host.toLowerCase()] || s.host}`;

/** `ref` is a movie ("m:<slug>"), an episode ("e:<slug>:<season>:<ep>") or one of their other servers ("c:<ref>@<i>"). */
export async function resolve(ref) {
  const m = /^c:(.+)@(\d+)$/.exec(String(ref || ""));
  const base = m ? m[1] : String(ref || "");
  const only = m ? Number(m[2]) : null;
  const pageUrl = pageOf(base);
  if (!pageUrl) throw kino.error("not_found", "unknown ref: " + ref);
  if (!(await resolverInstalled(kino))) throw kino.error("unavailable", "resolver missing", { userMessage: t("needResolver") });
  const servers = await plan(parseServers(await getPage(pageUrl, { Referer: SITE + "/" })));
  if (!servers.length) throw kino.error("not_found", "no servers on " + pageUrl, { userMessage: t("noStreams") });
  const req = makeReq(kino, { deadline: Date.now() + RESOLVE_MS });
  const budget = { captures: MAX_CAPTURES, deadline: Date.now() + RESOLVE_MS };
  // Auto pick: keep the plan's language tiers, but inside each try the server that has opened for this person first.
  // The cp:<base>@<i> indices and the alternatives stay in the stable plan order, so a saved copy ref always holds.
  const stats = readStats();
  const order = only != null ? [only] : servers.map((_, k) => k).sort((a, b) => servers[a]._lt - servers[b]._lt || scoreOf(servers[b].host, stats) - scoreOf(servers[a].host, stats) || a - b);
  const deliver = (i, out) => {
    const s = servers[i];
    const stream = { url: out.url, mime: out.mime, headers: { "User-Agent": UA, ...(out.headers || {}) }, label: labelOf(s) };
    if (out.subtitles) stream.subtitles = out.subtitles;
    if (out.durationMs) stream.durationMs = out.durationMs;
    if (only == null) {
      const others = servers.map((_, j) => j).filter((j) => j !== i);
      if (others.length) stream.alternatives = others.map((j) => ({ ref: `c:${base}@${j}`, label: labelOf(servers[j]) }));
      try { standard().notePlayed(base); } catch (_) { /* never fails a play */ }
    }
    return stream;
  };
  let slow = null;
  const failures = [];
  for (const i of order) {
    const s = servers[i];
    if (!s) continue;
    try {
      const out = await open(s, req, budget);
      if (!out) { failures.push(`${s.host}: no stream`); noteServer(s.host, false); continue; }
      if (!out.captured) {
        const answer = await peek(kino, { url: out.url, headers: { "User-Agent": UA, ...(out.headers || {}) } });
        // A slow CDN is kept as the last resort: the next server is tried, and only if none answers is this one played.
        if (answer === "slow") { if (!slow) slow = { i, out }; failures.push(`${s.host}: slow`); continue; }
        if (answer !== "ok") { failures.push(`${s.host}: address does not answer`); noteServer(s.host, false); continue; }
      }
      noteServer(s.host, true);
      return deliver(i, out);
    } catch (e) {
      failures.push(`${s.host}: ${(e && e.code) || ""} ${(e && e.message) || e}`.trim());
      noteServer(s.host, false);
    }
  }
  if (slow) {
    kino.log(`resolve ${base}: only a slow server answered (${failures.join("; ")})`);
    return deliver(slow.i, slow.out);
  }
  kino.log(`resolve ${base} failed: ${failures.join("; ")}`);
  throw kino.error("not_found", "no server opened for " + pageUrl, { userMessage: t("noStreams") });
}

// ---- Ajustes ▸ Cuevana Pro ----

export async function settingsStatus() {
  let n = 0;
  try { n = kino.storage.keys().filter((k) => k.startsWith("c:")).length; } catch (_) { /* no storage */ }
  return { info: t("statusLine").replace("{n}", String(n)) };
}

export async function action(key) {
  if (key === "clearCache") {
    try { for (const k of kino.storage.keys()) if (k.startsWith("c:")) kino.storage.remove(k); } catch (_) { /* nothing to clear */ }
    return { message: t("cacheCleared") };
  }
  return { message: "" };
}

// ---- the screen: the standard xuper-plugin screen (src/std) ----

// Cuevana Pro delegates every hoster to kino-resolver (resolve() refuses with needResolver while it is missing), so the screen is the install gate until it is installed.
let std = null;
const standard = () => (std ??= makeStandardScreen({ pluginId: "cuevanapro", snapshot: "xuper-plugin/kino-plugin-cuevanapro",
  kino, name: "Cuevana Pro", logo: LOGO, logoAspect: LOGO_ASPECT, needsResolver: true, hasSettings: true,
  tabs: [
    { id: "novedades", label: "Novedades", labelEn: "What's new" },
    { id: "peliculas", label: "Películas", labelEn: "Movies" },
    { id: "series", label: "Series", labelEn: "Series" },
    { id: "estrenos", label: "Estrenos", labelEn: "Premieres" },
    { id: "generos", label: "Géneros", labelEn: "Genres" },
  ],
  loadTab: async (tabId) => ({ rows: (await section({ tab: tabId })).rows }),
}));

export async function screen(ctx) {
  await null;
  return standard().screen(ctx && typeof ctx === "object" ? ctx : {});
}

export async function screenEvent(ev) {
  await null;
  return standard().screenEvent(ev && typeof ev === "object" ? ev : {});
}

// std 1.7.0: the catalog door -- the author's other plugins (Da-Video) find titles here through Kino, and Kino opens and
// plays what they find in this plugin, with its own resolve.
import { catalogDoor, catalogEpisodesDoor } from "./std/catalog.js";
export const proto_catalog_search = catalogDoor(search);
export const proto_catalog_episodes = catalogEpisodesDoor(episodes);
