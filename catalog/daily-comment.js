// 云村热评：匿名首页接口的 HOMEPAGE_BLOCK_NEW_HOT_COMMENT 区块。
// cursor 指定该区块时一次返回 6 条「云村星评馆」热评，按本地日期缓存一天。
import { api } from "./client.js";
import * as model from "./models.js";

const KEY = "dailyHotComments";
const BLOCK = "HOMEPAGE_BLOCK_NEW_HOT_COMMENT";
const LIMIT = 6;

const dayKey = () => {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
};

let current = null;

function fromStore() {
  const raw = host.storage.get(KEY);
  if (!raw || typeof raw !== "object") return null;
  if (String(raw.day || "") !== dayKey()) return null;
  return Array.isArray(raw.comments) && raw.comments.length ? raw : null;
}

function remember(value) {
  current = value;
  try {
    host.storage.set(KEY, value);
  } catch (_) {
    // 存储失败只影响下次启动的缓存，本次仍可正常显示。
  }
  return value;
}

function mapCreative(creative) {
  const resource = creative?.resources?.[0] || {};
  const ext = resource.resourceExtInfo || {};
  // 正文在 uiElement 里，偶尔带换行；压成一行更适合首页侧栏。
  const text = String(creative?.uiElement?.mainTitle?.titleDesc || "").replace(/\s+/g, " ").trim();
  const song = ext.songData;
  if (!text || !song?.id) return null;
  return {
    text,
    user: String(ext.users?.[0]?.nickname || ""),
    track: model.track(song),
  };
}

async function fetchComments() {
  const cursor = JSON.stringify({ offset: 0, blockCodeOrderList: [BLOCK], refresh: true });
  const data = await api("/api/homepage/block/page", { cursor });
  const block = (data?.data?.blocks || []).find((item) => item.blockCode === BLOCK);
  const comments = (block?.creatives || []).map(mapCreative).filter(Boolean).slice(0, LIMIT);
  if (!comments.length) return null;
  return remember({ day: dayKey(), comments });
}

async function daily() {
  if (current?.day === dayKey()) return current;
  const cached = fromStore();
  if (cached) return (current = cached);
  try {
    return await fetchComments();
  } catch (error) {
    console.warn("[switch] daily hot comments failed:", error?.message || error);
    return null;
  }
}

/** 首页侧栏的 6 条云村热评：评论正文、用户昵称与对应歌曲；失败时返回空数组。 */
export async function hotComments() {
  const value = await daily();
  return value ? value.comments : [];
}
