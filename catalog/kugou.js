// 酷狗歌单：榜单之外的「热门歌单」推荐与详情（免登录）。
// 歌单 id 形如 kgpl:<specialid>，曲目 id 形如 kugou:<hash>，播放交给网关的酷狗音源。
import { getJson } from "../gateway/sources/http.js";
import * as model from "./models.js";
import { t } from "../i18n.js";

const LIST = "https://m.kugou.com/plist/index&json=true";
const SONGS = "http://mobilecdn.kugou.com/api/v3/special/song";
const LYRIC_SEARCH = "https://krcs.kugou.com/search";
const LYRIC_DOWNLOAD = "https://lyrics.kugou.com/download";
const META_KEY = "kgPlaylists";
const TRACK_KEY = "kugouTracks";
const TRACK_LIMIT = 300;
const PREFIX = "kgpl:";
const HEADERS = { Referer: "https://m.kugou.com/" };
const LYRIC_HEADERS = { Referer: "https://www.kugou.com/" };
const pageUrl = (base, page) => `${base}${base.includes("?") ? "&" : "?"}page=${page}`;

const text = (value) => String(value == null ? "" : value).trim();

const cover = (value) => text(value)
  .replace(/^http:\/\//i, "https://")
  .replace(/\{size\}/g, "400");

export function isKugouPlaylistId(value) {
  return /^kgpl:\d+$/.test(String(value ?? ""));
}

export function isKugouTrackId(value) {
  return /^kugou:[0-9A-Fa-f]{32}$/.test(String(value ?? ""));
}

function decodeLyric(value) {
  const out = text(value);
  if (!out || out.includes("[") || typeof atob !== "function") return out;
  try {
    const binary = atob(out);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return new TextDecoder("utf-8").decode(bytes);
  } catch (_) {
    // 不是 base64 就原样返回。
    return out;
  }
}

/**
 * 酷狗官方歌词：先按 hash 找候选（krcs），再按 id + accesskey 下载 LRC。
 * 下载回来的 content 是 UTF-8 LRC 的 base64，需要自己解码。
 */
export async function kugouLyrics(value) {
  const hash = text(value).replace(/^kugou:/i, "").toUpperCase();
  if (!/^[0-9A-F]{32}$/.test(hash)) return { lrc: "", translation: "" };
  try {
    const found = await getJson(
      `${LYRIC_SEARCH}?ver=1&man=yes&client=mobi&keyword=&duration=&hash=${hash}`,
      { headers: LYRIC_HEADERS, timeout: 8000, retries: 0 },
    );
    const candidate = (found?.candidates || [])[0];
    if (!candidate?.id || !candidate?.accesskey) return { lrc: "", translation: "" };
    const data = await getJson(
      `${LYRIC_DOWNLOAD}?ver=1&client=pc&id=${encodeURIComponent(candidate.id)}`
        + `&accesskey=${encodeURIComponent(candidate.accesskey)}&fmt=lrc&charset=utf8`,
      { headers: LYRIC_HEADERS, timeout: 8000, retries: 0 },
    );
    const lrc = decodeLyric(data?.content);
    return lrc ? { lrc, translation: "" } : { lrc: "", translation: "" };
  } catch (error) {
    console.warn("[switch] kugou lyric failed:", error?.message || error);
    return { lrc: "", translation: "" };
  }
}

// 歌单标题只有列表接口给，详情接口没有；列表看到过的记下来，重启后仍能显示。
let metas = null;
function loadMetas() {
  if (metas) return metas;
  metas = new Map();
  const raw = host.storage.get(META_KEY);
  if (!raw || typeof raw !== "object") return metas;
  for (const [id, value] of Object.entries(raw)) {
    if (!id || !value) continue;
    metas.set(id, {
      name: String(value.name || ""),
      imageUrl: String(value.imageUrl || ""),
      trackCount: Number(value.trackCount) || 0,
    });
  }
  return metas;
}

function rememberMeta(id, meta) {
  const store = loadMetas();
  if (!id) return;
  store.delete(id);
  store.set(id, meta);
  while (store.size > 200) store.delete(store.keys().next().value);
  try {
    host.storage.set(META_KEY, Object.fromEntries(store));
  } catch (_) {
    // 存储满时不影响浏览。
  }
}

export async function kugouPlaylistCards({ page = 1, limit = 10 } = {}) {
  const data = await getJson(pageUrl(LIST, Math.max(1, Number(page) || 1)), {
    headers: HEADERS,
    timeout: 8000,
    retries: 0,
  });
  const info = data?.plist?.list?.info || [];
  return info.slice(0, Math.max(1, Number(limit) || 10)).map((item) => {
    const id = `${PREFIX}${item.specialid}`;
    const card = {
      id,
      name: text(item.specialname) || t("未命名歌单"),
      imageUrl: cover(item.imgurl),
      description: text(item.intro),
      owner: text(item.username),
      trackCount: Number(item.songcount) || 0,
      plays: Number(item.playcount) || 0,
      mine: false,
      saved: false,
      fixed: false,
    };
    rememberMeta(id, { name: card.name, imageUrl: card.imageUrl, trackCount: card.trackCount });
    return card;
  }).filter((item) => /^\d+$/.test(item.id.slice(PREFIX.length)));
}

// 歌名/歌手只在 filename 里（"歌手 - 歌名"），songname 常为空。
function splitName(item) {
  const filename = text(item.filename);
  const index = filename.indexOf(" - ");
  if (index > 0) {
    return { artist: filename.slice(0, index).trim(), name: filename.slice(index + 3).trim() };
  }
  return { artist: "", name: filename || text(item.songname) };
}

const recent = new Map();
let loaded = false;

function snapshot(track) {
  const art = track.album?.imageUrl ? String(track.album.imageUrl) : "";
  return {
    id: String(track.id),
    name: String(track.name || ""),
    artists: (track.artists || []).map((artist) => ({ id: String(artist?.id || ""), name: String(artist?.name || "") })),
    album: {
      id: String(track.album?.id || ""),
      name: String(track.album?.name || ""),
      ...(art ? { imageUrl: art } : {}),
    },
    duration: Number(track.duration) || 0,
  };
}

function ensureLoaded() {
  if (loaded) return;
  loaded = true;
  const raw = host.storage.get(TRACK_KEY);
  if (!raw || !Array.isArray(raw.items)) return;
  for (const item of raw.items) {
    if (!item || !/^kugou:[0-9A-Fa-f]{32}$/.test(String(item.id || ""))) continue;
    const track = snapshot({
      id: item.id,
      name: item.name || t("未知歌曲"),
      artists: item.artists || [],
      album: item.album || {},
      duration: item.duration,
    });
    recent.set(track.id, track);
    model.rememberMeta(track);
  }
}

function remember(tracks) {
  ensureLoaded();
  for (const track of tracks) {
    recent.delete(track.id);
    recent.set(track.id, track);
    model.rememberMeta(track);
  }
  while (recent.size > TRACK_LIMIT) recent.delete(recent.keys().next().value);
  try {
    host.storage.set(TRACK_KEY, { items: [...recent.values()].reverse().map(snapshot) });
  } catch (_) {
    // 存储满时不影响播放。
  }
}

export function kugouTrackById(value) {
  ensureLoaded();
  const id = String(value ?? "");
  return recent.get(id) || model.cachedMeta(id) || null;
}

function mapSong(item) {
  const hash = text(item.hash).toUpperCase();
  if (!/^[0-9A-F]{32}$/.test(hash)) return null;
  const { artist, name } = splitName(item);
  const union = item.trans_param?.union_cover || "";
  const albumCover = cover(union);
  const albumId = text(item.album_id);
  return {
    id: `kugou:${hash}`,
    name: name || t("未知歌曲"),
    artists: [{ id: "", name: artist || t("未知歌手") }],
    album: {
      id: /^\d+$/.test(albumId) ? `kg-album:${albumId}` : "",
      name: t("未知专辑"),
      ...(albumCover ? { imageUrl: albumCover } : {}),
    },
    duration: Number(item.duration) > 0 ? Number(item.duration) * 1000 : 0,
  };
}

export async function kugouPlaylistDetail(value) {
  const id = String(value ?? "");
  if (!isKugouPlaylistId(id)) throw new Error(t("歌单暂不可用"));
  const specialid = id.slice(PREFIX.length);
  const data = await getJson(`${SONGS}?specialid=${specialid}&page=1&pagesize=500&plat=0&version=8000`, {
    headers: HEADERS,
    timeout: 10000,
    retries: 0,
  });
  const rows = data?.data?.info || [];
  const tracks = rows.map(mapSong).filter(Boolean);
  if (!tracks.length) throw new Error(t("歌单暂不可用"));
  remember(tracks);
  const meta = loadMetas().get(id) || {};
  return {
    id,
    name: meta.name || t("酷狗歌单"),
    imageUrl: meta.imageUrl || "",
    description: "",
    owner: "",
    trackCount: meta.trackCount || tracks.length,
    plays: 0,
    mine: false,
    saved: false,
    fixed: false,
    tracks,
  };
}
