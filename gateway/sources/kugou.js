// 酷狗：榜单曲目直接按 hash 取址；搜索兜底按「歌名 歌手」找 hash。
// 取址走 m.kugou.com 的 playInfo（匿名可用），高音质优先换 320 / sq hash 再取一次。
// 搜索走 mobilecdn 的 HTTP 入口：这个域名的 HTTPS 证书与 CDN 不匹配，HTTPS 会直接被拒。
import { budget, getJson } from "./http.js";

const SEARCH = "http://mobilecdn.kugou.com/api/v3/search/song";
const INFO = "https://m.kugou.com/app/i/getSongInfo.php";
const HASH = /^kugou:([0-9A-Fa-f]{32})$/;

export function kugouHash(id) {
  return HASH.exec(String(id ?? ""))?.[1] || "";
}

const norm = (text) =>
  String(text ?? "")
    .toLowerCase()
    .replace(/[\s《》〈〉"'“”‘’·,，.。!！?？()（）[\]【】\-_/+&]/g, "");

// 榜单里的 singername / album_name 常为空，统一从 "歌手 - 歌名" 里拆。
function filenameOf(info) {
  return String(info?.filename || "").trim();
}

function songNameOf(info) {
  const fromSong = String(info?.songname || "").trim();
  if (fromSong) return fromSong;
  const file = filenameOf(info);
  return file.includes(" - ") ? file.split(" - ").slice(1).join(" - ") : file;
}

function artistNameOf(info) {
  const fromField = String(info?.singername || "").trim();
  if (fromField) return fromField;
  const file = filenameOf(info);
  return file.includes(" - ") ? file.split(" - ")[0] : "";
}

function durationOf(info) {
  // 搜索接口给秒，playInfo 给 timeLength（秒）。
  return Number(info?.duration ?? info?.timeLength ?? 0) || 0;
}

function score(info, track) {
  const song = norm(track?.name);
  const artists = (track?.artists || []).map((value) => norm(value?.name || value)).filter(Boolean);
  const title = norm(songNameOf(info));
  let value = 0;
  if (song && (title === song || title.includes(song))) value += 6;
  for (const artist of artists) {
    if (artist && norm(artistNameOf(info)).includes(artist)) value += 4;
  }
  const length = durationOf(info) * 1000;
  const wanted = Number(track?.duration) || 0;
  if (length && wanted) {
    if (Math.abs(length - wanted) <= 3000) value += 3;
    else if (Math.abs(length - wanted) <= 10000) value += 1;
  }
  if (/片段|伴奏|翻唱|cover|live|现场|DJ版|铃声/i.test(songNameOf(info))) value -= 4;
  return value;
}

async function findHash(ctx) {
  const track = ctx?.track || {};
  const keyword = [track.name, ...(track.artists || []).map((value) => value?.name || value)].filter(Boolean).join(" ").trim();
  if (!keyword) return "";
  const data = await getJson(
    `${SEARCH}?format=json&keyword=${encodeURIComponent(keyword)}&page=1&pagesize=10&showtype=1`,
    { timeout: budget(ctx), deadline: ctx.deadline },
  );
  const list = (data?.data?.info || []).filter((value) => value?.hash);
  if (!list.length) return "";
  list.sort((a, b) => score(b, track) - score(a, track));
  return String(list[0].hash);
}

// 取址接口调用太频繁会返回「操作太频繁」；同一 hash 的元数据/直链短时间内复用。
const INFO_TTL = 5 * 60 * 1000;
const INFO_LIMIT = 200;
const infoCache = new Map();

async function playInfo(hash, ctx) {
  const key = hash.toUpperCase();
  const hit = infoCache.get(key);
  if (hit && Date.now() - hit.at < INFO_TTL) return hit.info;
  const info = await getJson(`${INFO}?cmd=playInfo&hash=${encodeURIComponent(hash)}`, {
    timeout: budget(ctx),
    deadline: ctx.deadline,
  });
  // 只缓存真正拿到结果的响应，限流/报错的下次还要重试。
  if (info?.url) {
    infoCache.set(key, { at: Date.now(), info });
    while (infoCache.size > INFO_LIMIT) infoCache.delete(infoCache.keys().next().value);
  }
  return info;
}

// 付费 / 下架曲目拿不到直链，但取址接口仍会返回歌名与歌手。
// 宿主只传 id 时（例如应用重启后的播放历史）用它补元数据，网关才能回退到别的音源。
export async function kugouMeta(value) {
  const hash = kugouHash(value);
  if (!hash) return null;
  let info;
  try {
    info = await playInfo(hash, {});
  } catch (error) {
    console.warn("[switch] kugou meta failed:", error?.message || error);
    return null;
  }
  const name = String(info?.songName || "").trim();
  if (!name) return null;
  const singer = String(info?.author_name || "").trim();
  return {
    id: `kugou:${hash.toUpperCase()}`,
    name,
    artists: singer ? [{ id: "", name: singer }] : [],
    album: { id: "", name: String(info?.albumName || "").trim() },
    duration: Math.max(0, Math.round(Number(info?.timeLength) || 0)) * 1000,
    url: `https://www.kugou.com/song/#hash=${hash.toUpperCase()}`,
  };
}

export default {
  id: "kugou",
  family: "kugou",
  label: "酷狗",
  kind: "keyword",
  sample: {
    id: "kugou:1F534AA9C430706E9A7D252FE4CE11D9",
    name: "小熊",
    artists: [{ id: "", name: "金志文" }],
    duration: 228000,
    album: { id: "", name: "" },
  },

  async resolve(ctx) {
    const track = ctx?.track || {};
    let hash = kugouHash(track.id);
    let info = hash ? await playInfo(hash, ctx) : null;
    if (!info?.url) {
      const found = await findHash(ctx);
      if (!found) return null;
      hash = found;
      info = await playInfo(hash, ctx);
    }
    if (!info?.url) return null;

    // 请求高音质时换 320 / sq hash 再取一次；没有权益就沿用 128k。
    const extra = info.extra || {};
    const better = ctx.quality === "lossless" ? extra.sqhash || extra["320hash"] : ctx.quality === "high" ? extra["320hash"] : "";
    if (better && String(better).toLowerCase() !== String(hash).toLowerCase()) {
      const high = await playInfo(better, ctx).catch(() => null);
      if (high?.url) info = high;
    }

    const url = String(info.url || (info.backup_url || [])[0] || "");
    if (!url) return null;
    // playInfo 通常给 1~2 个备用 CDN，交给网关逐个探测。
    const alternates = [info.url, ...(Array.isArray(info.backup_url) ? info.backup_url : [])]
      .map((value) => String(value || ""))
      .filter((value) => value && value !== url)
      .slice(0, 2);
    return { url, alternates, type: info.extName || "mp3", bitRate: Number(info.bitRate) || 0 };
  },
};
