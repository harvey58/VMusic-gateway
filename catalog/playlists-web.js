// 跨平台歌单聚合：发现页的分类歌单、首页每日推荐，以及 qqpl/kwpl/kgpl 详情路由。
import { t } from "../i18n.js";
import {
  isQqPlaylistId,
  qqPlaylistCards,
  qqPlaylistDetail,
} from "./qq.js";
import {
  isKuwoPlaylistId,
  kuwoPlaylistCards,
  kuwoPlaylistDetail,
} from "./kuwo.js";
import {
  isKugouPlaylistId,
  kugouPlaylistCards,
  kugouPlaylistDetail,
} from "./kugou.js";

const DAILY_KEY = "dailyPlaylists3";

export function isWebPlaylistId(value) {
  const id = String(value ?? "");
  return isQqPlaylistId(id) || isKuwoPlaylistId(id) || isKugouPlaylistId(id);
}

export async function webPlaylistDetail(value) {
  const id = String(value ?? "");
  if (isQqPlaylistId(id)) return qqPlaylistDetail(id);
  if (isKuwoPlaylistId(id)) return kuwoPlaylistDetail(id);
  if (isKugouPlaylistId(id)) return kugouPlaylistDetail(id);
  throw new Error(t("歌单暂不可用"));
}

const settled = (result) => (result.status === "fulfilled" && Array.isArray(result.value) ? result.value : []);

// 酷我 / 酷狗的歌单接口没有分类参数，只有热门推荐；发现页按平台分区展示。
export async function discoverPlaylists({ category = "全部", offset = 0, limit = 10 } = {}) {
  const page = Math.floor(Math.max(0, Number(offset) || 0) / Math.max(1, limit)) + 1;
  const [qq, kuwo, kugou] = await Promise.allSettled([
    qqPlaylistCards({ category, offset, limit }),
    kuwoPlaylistCards({ page, limit }),
    kugouPlaylistCards({ page, limit }),
  ]);
  for (const [name, result] of [["qq", qq], ["kuwo", kuwo], ["kugou", kugou]]) {
    if (result.status === "rejected") {
      console.warn(`[switch] ${name} playlists failed:`, result.reason?.message || result.reason);
    }
  }
  return { qq: settled(qq), kuwo: settled(kuwo), kugou: settled(kugou) };
}

const dateKey = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const dayIndex = () => {
  const now = new Date();
  const start = new Date(now.getFullYear(), 0, 1);
  return Math.floor((now - start) / 86400000) + 1;
};

// 每天取不同的「最新推荐」：三个平台各自按天轮换一页，结果按日期缓存一整天。
export async function dailyPlaylistCards() {
  const today = dateKey();
  const cached = host.storage.get(DAILY_KEY);
  if (cached && cached.date === today && cached.cards) return cached.cards;
  const day = dayIndex();
  const [qq, kuwo, kugou] = await Promise.allSettled([
    qqPlaylistCards({ category: "全部", offset: (day % 20) * 10, limit: 10 }),
    kuwoPlaylistCards({ page: (day % 10) + 1, limit: 10 }),
    kugouPlaylistCards({ page: (day % 10) + 1, limit: 10 }),
  ]);
  for (const [name, result] of [["qq", qq], ["kuwo", kuwo], ["kugou", kugou]]) {
    if (result.status === "rejected") {
      console.warn(`[switch] daily ${name} failed:`, result.reason?.message || result.reason);
    }
  }
  const cards = {
    qq: settled(qq),
    kuwo: settled(kuwo),
    kugou: settled(kugou),
  };
  const any = cards.qq.length || cards.kuwo.length || cards.kugou.length;
  if (any) {
    try {
      host.storage.set(DAILY_KEY, { date: today, cards });
    } catch (_) {
      // 存储满时不影响首页。
    }
    return cards;
  }
  // 今天全部失败时退回上次的缓存，至少首页还有内容。
  return cached?.cards || cards;
}
