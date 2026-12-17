// 首页跨平台排行榜：网易云 / QQ音乐 / 酷狗 / 哔哩哔哩。
// 卡片编号 chart:<平台>:<榜单 id>；曲目沿用各平台既有编号（qq:/kugou:/bili:），
// 点开详情后可以直接播放。卡片缓存 10 分钟，避免每次回到首页都打一堆接口。
import { api, fail } from "./client.js";
import * as model from "./models.js";
import { artistLink } from "./links.js";
import { rememberTracks } from "./qq.js";
import { biliHeaders } from "../mv.js";
import { t } from "../i18n.js";

const PREFIX = "chart:";
const CACHE_MS = 10 * 60 * 1000;
// 宿主播放时只传曲目 id：把榜单曲目的歌名/歌手存一份，应用重启后
// 从榜单/播放历史点播也能带着元数据回退到别的音源。
const TRACKS_KEY = "chartTracks";
const TRACKS_LIMIT = 600;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36";
const QQ_TOP = "https://c.y.qq.com/v8/fcg-bin/fcg_v8_toplist_cp.fcg";
// 酷狗的 mobilecdn HTTPS 证书与 CDN 不匹配，必须走 HTTP；其余接口都是 HTTPS。
const KUGOU_RANK_LIST = "http://mobilecdn.kugou.com/api/v3/rank/list";
const KUGOU_RANK_INFO = "http://mobilecdn.kugou.com/api/v3/rank/info";
const KUGOU_RANK_SONG = "http://mobilecdn.kugou.com/api/v3/rank/song";
const BILI_RANKING = "https://api.bilibili.com/x/web-interface/ranking/v2";

const NETEASE_CHARTS = [
  { id: "19723756", name: "网易云飙升榜" },
  { id: "3779629", name: "网易云新歌榜" },
  { id: "3778678", name: "网易云热歌榜" },
];

const QQ_CHARTS = [
  { topid: "26", name: "QQ音乐热歌榜" },
  { topid: "62", name: "QQ音乐飙升榜" },
  { topid: "27", name: "QQ音乐新歌榜" },
  { topid: "4", name: "QQ音乐流行指数" },
];

const KUGOU_CHARTS = [
  { rankid: "8888", name: "酷狗TOP500" },
  { rankid: "100530", name: "酷狗视频号热歌榜" },
  { rankid: "33162", name: "酷狗ACG新歌榜" },
];

const BILI_RID = "3";
const BILI_NAME = "B站音乐榜";

export function isChartId(value) {
  return String(value ?? "").startsWith(PREFIX);
}

const chartTracks = new Map();
let chartTracksLoaded = false;

function loadChartTracks() {
  if (chartTracksLoaded) return;
  chartTracksLoaded = true;
  const raw = host.storage.get(TRACKS_KEY);
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.items)) return;
  for (const item of raw.items) {
    const id = String(item?.id || "");
    const name = String(item?.name || "").trim();
    if (!id || !name) continue;
    const artists = (Array.isArray(item.artists) ? item.artists : [])
      .map((value) => String(value || "").trim())
      .filter(Boolean);
    model.rememberMeta({
      id,
      name,
      artists: artists.map((value) => ({ id: artistLink(value), name: value })),
      album: {},
      duration: Number(item.duration) || 0,
    });
  }
}

function persistTracks(tracks) {
  loadChartTracks();
  for (const track of tracks) {
    if (!track?.id) continue;
    chartTracks.delete(track.id);
    chartTracks.set(track.id, track);
  }
  while (chartTracks.size > TRACKS_LIMIT) chartTracks.delete(chartTracks.keys().next().value);
  try {
    host.storage.set(TRACKS_KEY, {
      items: [...chartTracks.values()].reverse().map((track) => ({
        id: track.id,
        name: track.name,
        artists: (track.artists || []).map((artist) => artist?.name || "").filter(Boolean),
        duration: Number(track.duration) || 0,
      })),
    });
  } catch (_) {
    // 存储写不进去只影响重启后的冷启动回退，不影响本次点播。
  }
}

loadChartTracks();

const image = (value, size = 400) => String(value || "")
  .replace(/^http:\/\//, "https://")
  .replace("{size}", String(size));

function card(key, name, imageUrl, trackCount, owner) {
  return {
    id: `${PREFIX}${key}`,
    name: t(name),
    imageUrl: image(imageUrl),
    description: "",
    owner: t(owner),
    trackCount: Number(trackCount) || 0,
    plays: 0,
    mine: false,
    saved: false,
    fixed: false,
  };
}

function chartDetail(key, name, imageUrl, tracks, owner) {
  return { ...card(key, name, imageUrl, tracks.length, owner), tracks, trackCount: tracks.length };
}

// 公开 JSON 接口统一带 UA 与来源页，超时 10 秒。
async function remote(url, headers = {}) {
  const response = await fetch(url, {
    headers: { "User-Agent": UA, ...headers },
    redirect: "follow",
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

// ── 网易云 ──

async function neteaseCards() {
  const tops = new Map();
  try {
    const data = await api("/api/toplist");
    for (const item of data?.list || []) tops.set(String(item.id), item);
  } catch (error) {
    console.warn("[switch] netease toplist failed:", error?.message || error);
  }
  return NETEASE_CHARTS.map((chart) => {
    const raw = tops.get(chart.id) || {};
    return card(`netease:${chart.id}`, chart.name, raw.coverImgUrl || "", raw.trackCount || 0, "网易云音乐");
  });
}

async function neteaseDetail(chartId) {
  const data = await api("/api/v6/playlist/detail", { id: chartId, n: 1000, s: 0 });
  const raw = data?.playlist;
  if (!raw) fail("unavailable", "榜单暂不可用");
  const known = new Map((raw.tracks || []).map((value) => [String(value.id), model.track(value)]));
  const ids = (Array.isArray(raw.trackIds) ? raw.trackIds : []).map((entry) => String(entry.id));
  const missing = ids.filter((value) => !known.has(value)).slice(0, 500);
  for (let index = 0; index < missing.length; index += 300) {
    const batch = missing.slice(index, index + 300);
    try {
      const detail = await api("/api/v3/song/detail", { c: JSON.stringify(batch.map((value) => ({ id: value }))) });
      for (const song of detail.songs || []) {
        const track = model.track(song);
        known.set(track.id, track);
      }
    } catch (error) {
      console.warn("[switch] chart track detail failed:", error?.message || error);
    }
  }
  const tracks = (ids.length ? ids : [...known.keys()]).map((value) => known.get(value)).filter(Boolean);
  persistTracks(tracks);
  const meta = NETEASE_CHARTS.find((chart) => chart.id === String(chartId));
  return chartDetail(`netease:${chartId}`, meta?.name || t("网易云榜单"), raw.coverImgUrl || "", tracks, "网易云音乐");
}

// ── QQ 音乐 ──

function qqTrack(raw) {
  const mid = String(raw?.songmid || raw?.mid || "").trim();
  if (!mid) return null;
  const albumMid = String(raw?.albummid || raw?.album?.mid || "").trim();
  const names = (Array.isArray(raw?.singer) ? raw.singer : [])
    .map((item) => String(item?.name || "").trim())
    .filter(Boolean);
  const artists = (names.length ? names : [t("未知歌手")]).map((name) => ({ id: artistLink(name), name }));
  const track = {
    id: `qq:${mid}`,
    name: String(raw?.songname || raw?.name || "").trim() || t("未知歌曲"),
    artists,
    album: {
      id: albumMid ? `qq-album:${albumMid}` : "",
      name: String(raw?.albumname || "").trim() || t("未知专辑"),
      imageUrl: albumMid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albumMid}.jpg` : "",
      artists,
    },
    duration: Math.max(0, Math.round(Number(raw?.interval) || 0)) * 1000,
    url: `https://y.qq.com/n/ryqq/songDetail/${mid}`,
  };
  return track;
}

async function qqCards() {
  return Promise.all(QQ_CHARTS.map(async (chart) => {
    try {
      const data = await remote(
        `${QQ_TOP}?topid=${chart.topid}&format=json&page=detail&tpl=3&type=top&song_begin=0&song_num=1`,
        { Referer: "https://y.qq.com/" },
      );
      const info = data?.topinfo || {};
      const albumMid = String(data?.songlist?.[0]?.data?.albummid || "").trim();
      const cover = info.MacDetailPicUrl || info.headPicUrl || info.pic_album
        || (albumMid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albumMid}.jpg` : "");
      return card(`qq:${chart.topid}`, chart.name, cover, info.songNum || 100, "QQ音乐");
    } catch (error) {
      console.warn("[switch] qq chart card failed:", error?.message || error);
      return card(`qq:${chart.topid}`, chart.name, "", 0, "QQ音乐");
    }
  }));
}

async function qqDetail(topid) {
  const data = await remote(
    `${QQ_TOP}?topid=${encodeURIComponent(topid)}&format=json&page=detail&tpl=3&type=top&song_begin=0&song_num=100`,
    { Referer: "https://y.qq.com/" },
  );
  const rows = Array.isArray(data?.songlist) ? data.songlist : [];
  const tracks = rows.map((row) => qqTrack(row?.data)).filter(Boolean);
  if (!tracks.length) fail("unavailable", "榜单暂不可用");
  // 宿主之后只传 id：把元数据连同存储一起记下来，播放 / 歌词不用再查一次。
  rememberTracks(tracks);
  persistTracks(tracks);
  const meta = QQ_CHARTS.find((chart) => chart.topid === String(topid));
  const info = data?.topinfo || {};
  return chartDetail(
    `qq:${topid}`,
    meta?.name || t("QQ音乐榜单"),
    info.MacDetailPicUrl || tracks[0]?.album?.imageUrl || "",
    tracks,
    "QQ音乐",
  );
}

// ── 酷狗 ──

function kugouTrack(raw) {
  const hash = String(raw?.hash || "").trim().toUpperCase();
  if (!/^[0-9A-F]{32}$/.test(hash)) return null;
  // 榜单里的 singername / album_name 常为空，从 "歌手 - 歌名" 里拆。
  const file = String(raw?.filename || "");
  const cut = file.indexOf(" - ");
  const fileArtist = cut > 0 ? file.slice(0, cut).trim() : "";
  const fileSong = cut > 0 ? file.slice(cut + 3).trim() : file.trim();
  const name = String(raw?.songname || "").trim() || fileSong || t("未知歌曲");
  const singerRaw = raw?.singername;
  const singer = (Array.isArray(singerRaw) ? singerRaw.join("、") : String(singerRaw || "")).trim() || fileArtist;
  const artists = singer
    ? singer.split(/[、,&/]/).map((value) => value.trim()).filter(Boolean)
      .map((value) => ({ id: artistLink(value), name: value }))
    : [];
  const cover = image(raw?.trans_param?.union_cover || raw?.album_cover || "");
  const track = {
    id: `kugou:${hash}`,
    name,
    artists: artists.length ? artists : [{ id: "", name: t("未知歌手") }],
    album: {
      id: "",
      name: String(raw?.album_name || "").trim() || t("未知专辑"),
      ...(cover ? { imageUrl: cover } : {}),
      artists: artists.length ? artists : [{ id: "", name: t("未知歌手") }],
    },
    duration: Math.max(0, Math.round(Number(raw?.duration) || 0)) * 1000,
    url: `https://www.kugou.com/song/#hash=${hash}`,
  };
  model.rememberMeta(track);
  return track;
}

async function kugouCards() {
  let list = [];
  try {
    const data = await remote(`${KUGOU_RANK_LIST}?plat=0&page=1&pagesize=60`, { Referer: "https://www.kugou.com/" });
    list = data?.data?.info || [];
  } catch (error) {
    console.warn("[switch] kugou rank list failed:", error?.message || error);
  }
  const byRank = new Map(list.map((item) => [String(item.rankid), item]));
  return Promise.all(KUGOU_CHARTS.map(async (chart) => {
    let raw = byRank.get(chart.rankid);
    // 榜单列表接口只返回一部分榜（视频号热歌榜不在其中），缺封面时单独查一次详情。
    if (!raw || !(raw.img_cover || raw.imgurl)) {
      try {
        const info = await remote(
          `${KUGOU_RANK_INFO}?rankid=${encodeURIComponent(chart.rankid)}&plat=0&version=8000`,
          { Referer: "https://www.kugou.com/" },
        );
        raw = { ...(raw || {}), ...(info?.data || {}) };
      } catch (error) {
        console.warn("[switch] kugou rank info failed:", error?.message || error);
      }
    }
    return card(
      `kugou:${chart.rankid}`,
      chart.name,
      raw?.img_cover || raw?.imgurl || "",
      100,
      "酷狗音乐",
    );
  }));
}

async function kugouDetail(rankid) {
  const data = await remote(
    `${KUGOU_RANK_SONG}?rankid=${encodeURIComponent(rankid)}&page=1&pagesize=100&plat=0&version=8000`,
    { Referer: "https://www.kugou.com/" },
  );
  const tracks = (data?.data?.info || []).map((row) => kugouTrack(row)).filter(Boolean);
  if (!tracks.length) fail("unavailable", "榜单暂不可用");
  persistTracks(tracks);
  const meta = KUGOU_CHARTS.find((chart) => chart.rankid === String(rankid));
  return chartDetail(
    `kugou:${rankid}`,
    meta?.name || t("酷狗榜单"),
    tracks[0]?.album?.imageUrl || "",
    tracks,
    "酷狗音乐",
  );
}

// ── 哔哩哔哩 ──

function biliTrack(raw) {
  const bvid = String(raw?.bvid || "").trim();
  if (!bvid) return null;
  const owner = String(raw?.owner?.name || "").trim();
  const cover = image(raw?.pic || "");
  const artists = [{ id: artistLink(owner), name: owner || t("未知歌手") }];
  const track = {
    id: `bili:${bvid}`,
    name: String(raw?.title || "").trim() || t("未知歌曲"),
    artists,
    album: {
      id: "",
      name: t("哔哩哔哩"),
      ...(cover ? { imageUrl: cover } : {}),
      artists,
    },
    duration: Math.max(0, Math.round(Number(raw?.duration) || 0)) * 1000,
    url: `https://www.bilibili.com/video/${bvid}`,
  };
  model.rememberMeta(track);
  return track;
}

async function biliCards() {
  try {
    const data = await remote(`${BILI_RANKING}?rid=${BILI_RID}&type=all`, await biliHeaders());
    const list = data?.data?.list || [];
    return [card(`bili:${BILI_RID}`, BILI_NAME, list[0]?.pic || "", list.length, "哔哩哔哩")];
  } catch (error) {
    console.warn("[switch] bilibili ranking failed:", error?.message || error);
    return [card(`bili:${BILI_RID}`, BILI_NAME, "", 0, "哔哩哔哩")];
  }
}

async function biliDetail(rid) {
  const data = await remote(`${BILI_RANKING}?rid=${encodeURIComponent(rid)}&type=all`, await biliHeaders());
  const list = data?.data?.list || [];
  const tracks = list.map((item) => biliTrack(item)).filter(Boolean);
  if (!tracks.length) fail("unavailable", "榜单暂不可用");
  persistTracks(tracks);
  return chartDetail(`bili:${rid}`, BILI_NAME, list[0]?.pic || "", tracks, "哔哩哔哩");
}

// ── 对外接口 ──

let cached = { at: 0, cards: [] };

export async function chartCards() {
  if (cached.cards.length && Date.now() - cached.at < CACHE_MS) return cached.cards;
  const groups = await Promise.allSettled([neteaseCards(), qqCards(), kugouCards(), biliCards()]);
  const cards = [];
  for (const group of groups) {
    if (group.status === "fulfilled") cards.push(...group.value);
    else console.warn("[switch] chart cards failed:", group.reason?.message || group.reason);
  }
  if (cards.length) cached = { at: Date.now(), cards };
  return cards;
}

export async function chartPlaylist(value) {
  const key = String(value ?? "").slice(PREFIX.length);
  const [platform, chartId] = key.split(":");
  if (!platform || !chartId) fail("unavailable", "排行榜暂不可用");
  if (platform === "netease") return neteaseDetail(chartId);
  if (platform === "qq") return qqDetail(chartId);
  if (platform === "kugou") return kugouDetail(chartId);
  if (platform === "bili") return biliDetail(chartId);
  fail("unavailable", "排行榜暂不可用");
}
