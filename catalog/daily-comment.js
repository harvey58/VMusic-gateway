// 网易云「每日热评」：匿名首页接口里的 NEW_HOT_COMMENT 区块（“热评歌曲”）。
// 每个自然日只有一条，按本地日期缓存一天，首页卡片与详情页共用同一份数据。
import { api, fail } from "./client.js";
import * as model from "./models.js";
import { t } from "../i18n.js";

const KEY = "dailyHotComment";
const BLOCK = "HOMEPAGE_BLOCK_NEW_HOT_COMMENT";
const CARD_ID = "hotcomment:daily";
const QUOTE_MAX = 42;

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
  if (!raw.comment || !raw.track?.id) return null;
  return raw;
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

async function fetchDaily() {
  const data = await api("/api/homepage/block/page", { refresh: false, cursor: "" });
  const block = (data?.data?.blocks || []).find((item) => item.blockCode === BLOCK);
  const creative = block?.creatives?.[0];
  const resource = creative?.resources?.[0] || {};
  const ext = resource.resourceExtInfo || {};
  const comment = String(creative?.uiElement?.mainTitle?.titleDesc || "").trim();
  const song = ext.songData;
  if (!comment || !song?.id) return null;
  const track = model.track(song);
  if (!track?.id) return null;
  return remember({
    day: dayKey(),
    comment,
    user: String(ext.users?.[0]?.nickname || ""),
    track,
  });
}

async function daily() {
  if (current?.day === dayKey()) return current;
  const cached = fromStore();
  if (cached) return (current = cached);
  try {
    return await fetchDaily();
  } catch (error) {
    console.warn("[switch] daily hot comment failed:", error?.message || error);
    return null;
  }
}

const short = (value, max) => {
  const chars = Array.from(String(value || "").replace(/\s+/g, " ").trim());
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join("");
};

const songLine = (track) => {
  const artists = (track.artists || []).map((artist) => artist?.name).filter(Boolean).join("、");
  return [track.name, artists].filter(Boolean).join(" - ");
};

function card(value) {
  const track = value.track;
  return {
    id: CARD_ID,
    // 卡片标题就是热评本身，过长的在宿主里两行截断。
    name: short(value.comment, QUOTE_MAX),
    imageUrl: track.album?.imageUrl || "",
    description: [value.comment, value.user ? `—— ${value.user}` : "", t("网易云每日热评")].filter(Boolean).join("\n"),
    owner: t("网易云音乐"),
    subtitle: songLine(track),
    trackCount: 1,
    plays: 0,
    mine: false,
    saved: false,
    fixed: true,
  };
}

export function isDailyHotCommentId(value) {
  return String(value ?? "") === CARD_ID;
}

/** 首页「每日热评」卡片；接口失败或当天没有内容时返回 null，不影响首页其余部分。 */
export async function dailyHotCommentCard() {
  const value = await daily();
  return value ? card(value) : null;
}

/** 点开卡片后的详情：一条热评 + 它对应的歌曲。 */
export async function dailyHotCommentPlaylist() {
  const value = await daily();
  if (!value) fail("unavailable", "每日热评暂不可用");
  return {
    ...card(value),
    owner: value.user ? `${t("网易云音乐")} · ${value.user}` : t("网易云音乐"),
    tracks: [value.track],
  };
}
