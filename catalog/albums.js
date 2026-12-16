// 音乐库「专辑」：把资料库里的歌按专辑归类。
// 资料库 = 我喜欢的音乐 + 我自建的歌单 + 收藏的网易云歌单。前两者是本地快照，直接分组；
// 收藏歌单只存了卡片元数据，曲目要现拉，所以按歌单缓存一次，并限制第一次等待多久。
import { flag, t } from "../i18n.js";
import { playlist } from "./library.js";
import { albumSources, savedAlbumSources } from "./playlists.js";

const PAGE = 50;

/// 第一次用到收藏歌单时最多等这么久；其余在后台继续拉，下次宿主刷新资料库时补上。
const WARM_BUDGET_MS = 8000;

/// 同时拉几个收藏歌单。
const WARM_CONCURRENCY = 3;

/// 快照存活时间：宿主会按 offset 连续取好几页，这期间必须返回同一份顺序，否则会重复或漏歌。
const SNAPSHOT_TTL_MS = 15000;

/// 收藏歌单 id → { trackCount, albums }，进程内有效。
const savedAlbumsByPlaylist = new Map();

/// 专辑范围：`all`（默认，含收藏歌单）或 `mine`（插件设置「专辑页只包含我的歌单」：喜欢的音乐 + 自建歌单）。
const scope = () => (flag("mineOnly") ? "mine" : "all");

let snapshot = { at: 0, scope: "", cards: [] };
let building = null;

/// 宿主的 `savedAlbums`：音乐库「专辑」页一页一页取。
export async function savedAlbums({ offset = 0 } = {}) {
  const cards = await albumCards();
  const start = Math.max(0, Math.floor(Number(offset) || 0));
  return cards.slice(start, start + PAGE);
}

async function albumCards() {
  const current = scope();
  if (building) return building;
  // 设置改了立刻重建，不等快照过期。
  if (snapshot.scope === current && Date.now() - snapshot.at < SNAPSHOT_TTL_MS) {
    return snapshot.cards;
  }
  building = build(current).finally(() => {
    building = null;
  });
  return building;
}

async function build(current) {
  const { liked, local } = albumSources();
  const savedLists = current === "mine" ? [] : savedAlbumSources();
  if (savedLists.length) await warmSavedPlaylists();
  const cards = mergeAlbums([
    albumsOfTracks(liked),
    ...local.map(albumsOfTracks),
    ...savedLists.map((card) => savedAlbumsByPlaylist.get(card.id)?.albums ?? []),
  ]);
  snapshot = { at: Date.now(), scope: current, cards };
  return cards;
}

/// 拉还没有缓存（或曲目数变了）的收藏歌单；只等 [WARM_BUDGET_MS]，剩下的在后台继续。
async function warmSavedPlaylists() {
  const pending = savedAlbumSources().filter((card) => {
    const hit = savedAlbumsByPlaylist.get(card.id);
    return !hit || hit.trackCount !== card.trackCount;
  });
  if (!pending.length) return;
  await Promise.race([warm(pending), sleep(WARM_BUDGET_MS)]);
}

async function warm(cards) {
  let index = 0;
  const worker = async () => {
    while (index < cards.length) {
      const card = cards[index++];
      try {
        const detail = await playlist({ id: card.id });
        savedAlbumsByPlaylist.set(card.id, {
          trackCount: Number(detail.trackCount) || card.trackCount,
          albums: albumsOfTracks(detail.tracks || []),
        });
      } catch (error) {
        // 网络失败不缓存，下一次刷新再试。
        // 日志保持纯 ASCII，避免进入本地化词表。
        console.warn("[switch] saved playlist albums failed:", card.id, error?.message || error);
      }
    }
  };
  const workers = Array.from({ length: Math.min(WARM_CONCURRENCY, cards.length) }, worker);
  await Promise.all(workers);
}

/// 歌曲 → 专辑卡片。曲目快照里的专辑没有艺人，用歌曲的艺人补（同一张专辑取第一首的）。
function albumsOfTracks(tracks) {
  const cards = new Map();
  for (const track of tracks) {
    const album = track?.album || {};
    const id = String(album.id || "");
    if (!id) continue;
    let card = cards.get(id);
    if (!card) {
      card = {
        id,
        name: String(album.name || t("未知专辑")),
        imageUrl: String(album.imageUrl || ""),
        artists: (track.artists || []).map((artist) => ({
          id: String(artist?.id || ""),
          name: String(artist?.name || ""),
        })),
        trackCount: 0,
      };
      cards.set(id, card);
    }
    card.trackCount += 1;
  }
  return [...cards.values()];
}

/// 先出现的来源优先：喜欢的歌 → 自建歌单 → 收藏歌单。同一张专辑只留一张，曲目数累加。
function mergeAlbums(groups) {
  const merged = new Map();
  for (const group of groups) {
    for (const card of group) {
      const hit = merged.get(card.id);
      if (!hit) {
        merged.set(card.id, { ...card });
        continue;
      }
      hit.trackCount += card.trackCount;
      if (!hit.imageUrl && card.imageUrl) hit.imageUrl = card.imageUrl;
      if (!hit.artists.length && card.artists.length) hit.artists = card.artists;
    }
  }
  return [...merged.values()];
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
