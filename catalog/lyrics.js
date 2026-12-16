// 歌词去噪与内建兜底。
//
// 网易云对纯音乐 / 无版权曲目会返回「纯音乐，请欣赏」这类提示语，或者只给时间轴
// 不给正文；把提示语当歌词显示对用户没有意义。这里做两件事：
//   1. 识别占位语与无效歌词；
//   2. 网易云歌词不可用时，用同一首歌在酷我的歌词兜底——严格匹配，宁可没有也不贴错歌。
//
// 外部歌词库（LRCLIB / 酷狗）不在这一版范围内，留待后续单独评估。
import { findKuwoTrack, ridOf } from "../gateway/sources/kuwo-search.js";
import { kuwoLyrics, kuwoTrackId } from "./kuwo.js";

// 占位提示语的常见形态；只有正文极少时才判定为占位，避免误伤真歌词。
const PLACEHOLDER = /^(暂无歌词|无歌词|纯音乐[，,]?\s*请欣赏|该歌曲暂无歌词|此歌曲为纯音乐[，,]?\s*请欣赏)$/;
const STAMP = /\[\d{1,2}:\d{1,2}(?:[.:]\d{1,3})?\]/;
// 兜底整条链路（搜索 + 取歌词）的预算，别让歌词页比播放页还慢。
const FALLBACK_BUDGET_MS = 6000;
// 同一首歌反复打开歌词页时不重复搜索；命中与未命中都缓存。
const FALLBACK_TTL_MS = 10 * 60 * 1000;
const FALLBACK_LIMIT = 128;
const fallbackCache = new Map();

/** 去掉时间轴后的正文行，空行不计。 */
export function lyricBody(lrc) {
  return String(lrc ?? "")
    .split("\n")
    .map((line) => line.replace(/\[[^\]]*\]/g, "").trim())
    .filter(Boolean);
}

/** 空歌词，或「纯音乐，请欣赏」这类占位提示语：对用户没有意义。 */
export function isPlaceholder(lrc) {
  const body = lyricBody(lrc);
  if (!body.length) return true;
  return body.length <= 2 && PLACEHOLDER.test(body.join(""));
}

/** 值得直接交给宿主的歌词：有有效时间轴、正文至少两行、且不是占位语。 */
export function isUsable(lrc) {
  const source = String(lrc ?? "");
  if (!STAMP.test(source)) return false;
  if (isPlaceholder(source)) return false;
  return lyricBody(source).length >= 2;
}

const cacheKey = (track) => `${track?.id || ""}|${track?.name || ""}|${track?.duration || 0}`;

function cachedFallback(key) {
  const hit = fallbackCache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > FALLBACK_TTL_MS) {
    fallbackCache.delete(key);
    return undefined;
  }
  return hit.lyric;
}

function rememberFallback(key, lyric) {
  fallbackCache.delete(key);
  fallbackCache.set(key, { at: Date.now(), lyric });
  while (fallbackCache.size > FALLBACK_LIMIT) fallbackCache.delete(fallbackCache.keys().next().value);
  return lyric;
}

/**
 * 用网易云曲目的元数据去酷我找同一首，取它的歌词。
 * 匹配不到、请求失败一律返回 null——兜底失败绝不能影响主歌词链路。
 */
export async function kuwoFallback(track) {
  if (!track?.name) return null;
  const key = cacheKey(track);
  const cached = cachedFallback(key);
  if (cached !== undefined) return cached;
  const deadline = Date.now() + FALLBACK_BUDGET_MS;
  let row = null;
  try {
    row = await findKuwoTrack(track, { deadline });
  } catch (error) {
    // 失败不写缓存：网络抖动不该让这首歌十分钟内都拿不到歌词。
    console.warn("[switch] lyric fallback search failed:", error?.message || error);
    return null;
  }
  const rid = row ? ridOf(row) : "";
  if (!rid) return rememberFallback(key, null);
  const lyric = await kuwoLyrics(kuwoTrackId(rid));
  return rememberFallback(key, lyric?.lrc ? lyric : null);
}
