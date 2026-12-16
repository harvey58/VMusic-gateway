// stream() 入口：先用匿名歌曲详情补全曲名/歌手/时长，再交给网关选音源。
import { api, fail } from "./catalog/client.js";
import { t } from "./i18n.js";
import * as model from "./catalog/models.js";
import { resolveStream } from "./gateway/index.js";
import { isKuwoTrackId, kuwoTrackById } from "./catalog/kuwo.js";
import { isQqTrackId, qqTrackById } from "./catalog/qq.js";
import { kugouHash, kugouMeta } from "./gateway/sources/kugou.js";
import { bvidOf } from "./mv.js";

async function trackOf(value) {
  const songId = String(value ?? "");
  if (!/^\d+$/.test(songId)) fail("unavailable", "无效的网易云资源编号");
  const cached = model.cachedMeta(songId);
  if (cached) return cached;
  try {
    const data = await api("/api/v3/song/detail", { c: JSON.stringify([{ id: songId }]) });
    const song = data.songs?.[0];
    if (song) return model.track(song);
  } catch (error) {
    // 详情失败不阻断播放：按 ID 取址的音源仍然能工作，只是关键词音源拿不到歌名。
    console.warn("[switch] track detail failed:", error?.message || error);
  }
  return { id: songId, name: "", artists: [], album: {}, duration: 0 };
}

export async function stream({ id, quality = "high" } = {}) {
  const raw = String(id ?? "");
  // 酷我搜索兜底的曲目已经带 rid，不需要（也不能）再查网易云歌曲详情。
  if (isKuwoTrackId(raw)) {
    const known = kuwoTrackById(raw);
    return resolveStream({
      track: known || { id: raw, name: "", artists: [], album: {}, duration: 0 },
      quality,
    });
  }
  // 酷狗 / B 站榜单曲目：id 里已经带 hash / bvid，优先按 id 取址。
  // 酷狗付费曲目按 hash 拿不到直链，必须带着歌名/歌手才能回退到酷我 / GDStudio。
  // 宿主可能只传 id（榜单页来自缓存、或应用重启后从历史点播），所以内存里没有
  // 元数据时向酷狗取址接口要一次歌名，再交给网关。
  if (kugouHash(raw) || bvidOf(raw)) {
    let known = model.cachedMeta(raw);
    if (!known && kugouHash(raw)) {
      known = await kugouMeta(raw);
      if (known) model.rememberMeta(known);
    }
    return resolveStream({
      track: known || { id: raw, name: "", artists: [], album: {}, duration: 0 },
      quality,
    });
  }
  // QQ 专辑曲目：元数据来自 QQ，播放交给网关的关键词链路（酷我 / GDStudio）。
  if (isQqTrackId(raw)) {
    const known = await qqTrackById(raw);
    if (!known) fail("unavailable", t("歌曲暂不可用"));
    return resolveStream({ track: known, quality });
  }
  const track = await trackOf(id);
  return resolveStream({ track, quality });
}
