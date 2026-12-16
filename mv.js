// 「播放 MV」：用 B 站公开搜索找这首歌的视频，解析出带 Referer 的直链交给宿主播放。
// 应用内有视频画面时就地播放（host 的 mv 接口 / 右键用外部播放器）；只读公开接口，不需要登录；
// 搜索走 WBI 签名，密钥由 nav 接口每天下发。
import { t } from "./i18n.js";
import { fail } from "./catalog/client.js";

const API = "https://api.bilibili.com";
const REFERER = "https://www.bilibili.com";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// nav 给的两个密钥按这张表重排成 mixinKey，B 站每天换一次。
const MIXIN = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41,
  13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34,
  44, 52,
];

let mixin = null; // { value, day }

const nameOf = (url) => String(url || "").split("/").pop().split(".")[0];

// 匿名访问就能搜；只有被 B 站机器人校验时才需要一个访客身份。
// 访客 ID 会绑定网络环境，存久了反而会让搜索返回空列表，所以超过 6 小时就换新的。
async function cookie() {
  const kept = host.storage.get("biliCookie");
  if (kept) {
    const at = Number(/b_nut=(\d+)/.exec(String(kept))?.[1] || 0) * 1000;
    if (!at || Date.now() - at < 6 * 3600 * 1000) return String(kept);
  }
  const res = await fetch(`${API}/x/frontend/finger/spi`, {
    headers: { "User-Agent": UA, Referer: REFERER },
    signal: AbortSignal.timeout(12000),
  });
  const data = (await res.json().catch(() => null))?.data || {};
  if (!data.b_3) return "";
  const value = `buvid3=${data.b_3}; b_nut=${Math.floor(Date.now() / 1000)}`;
  try {
    host.storage.set("biliCookie", value);
  } catch {
    // 存储写不进去也照样能搜，只是下次再取一份访客 ID
  }
  return value;
}

async function headers(withCookie = false) {
  const base = { "User-Agent": UA, Referer: REFERER };
  if (!withCookie) return base;
  const value = await cookie();
  return value ? { ...base, Cookie: value } : base;
}

async function mixinKey(fresh) {
  const day = new Date().toISOString().slice(0, 10);
  if (!fresh && mixin && mixin.day === day) return mixin.value;
  const res = await fetch(`${API}/x/web-interface/nav`, {
    headers: await headers(),
    signal: AbortSignal.timeout(12000),
  });
  const img = (await res.json().catch(() => null))?.data?.wbi_img;
  if (!img?.img_url || !img?.sub_url) throw new Error(t("B 站没有返回签名密钥，请稍后重试"));
  const raw = nameOf(img.img_url) + nameOf(img.sub_url);
  const value = MIXIN.map((i) => raw[i]).join("").slice(0, 32);
  mixin = { value, day };
  return value;
}

function query(params) {
  return Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]).replace(/[!'()*]/g, ""))}`)
    .join("&");
}

async function signed(params, fresh) {
  const key = await mixinKey(fresh);
  const plain = query({ ...params, wts: Math.floor(Date.now() / 1000) });
  return `${plain}&w_rid=${host.crypto.md5(plain + key)}`;
}

async function search(keyword) {
  const params = { search_type: "video", keyword, page: 1, page_size: 20 };
  // 先用匿名身份；空结果或被机器人校验（-352 / 412）时换新密钥重试，最后一次带上访客 Cookie。
  for (let attempt = 0; attempt < 3; attempt++) {
    const q = await signed(params, attempt > 0);
    const res = await fetch(`${API}/x/web-interface/wbi/search/type?${q}`, {
      headers: await headers(attempt === 2),
      signal: AbortSignal.timeout(15000),
    });
    const body = await res.json().catch(() => null);
    if (body?.code === 0) {
      const list = body.data?.result || [];
      if (!list.length && attempt < 2) continue;
      return list;
    }
    // 密钥过期与机器人校验一样会被拒一次，换新密钥重试。
    if (attempt < 2 && (body?.code === -352 || res.status === 412)) continue;
    throw new Error(body?.message || `B 站搜索失败（HTTP ${res.status}）`);
  }
  return [];
}

const plain = (text) =>
  String(text || "")
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();

function seconds(text) {
  const m = /^(\d+):(\d+)$/.exec(String(text || ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
}

// 结果按「标题里有歌名」「有歌手名」「像官方 MV」「时长像一支 MV」加权，取分最高的。
// 现场/翻唱会被扣分，避免搜《海阔天空》先给一首别的歌的 Live。
const norm = (text) =>
  plain(text)
    .toLowerCase()
    .replace(/[\s《》〈〉"'“”‘’·,，.。!！?？()（）[\]【】\-_/+&]/g, "");

function best(list, track) {
  const song = norm(track?.name);
  const artists = (track?.artists || []).map((a) => norm(a?.name || a)).filter(Boolean);
  const scored = list
    .filter((v) => v && v.bvid)
    .map((v) => {
      const title = plain(v.title);
      const flat = norm(title);
      let score = 0;
      if (song && flat.includes(song)) score += 6;
      for (const artist of artists) if (artist && flat.includes(artist)) score += 4;
      if (/MV|Official/i.test(title) || /官方|正式版/.test(title)) score += 4;
      if (/音质|无损|纯音乐|伴奏|歌词|KTV|翻唱|cover|现场|live|琴谱|演奏|钢琴|吉他|教程/i.test(title)) score -= 3;
      const length = seconds(v.duration);
      if (length >= 90 && length <= 600) score += 1;
      return { v, score, length };
    });
  scored.sort((a, b) => b.score - a.score || b.length - a.length);
  return scored[0]?.v || null;
}

export function mvKeyword(track) {
  const name = plain(track?.name);
  const artists = (track?.artists || []).map((a) => plain(a?.name || a)).filter(Boolean);
  return [name, ...artists].filter(Boolean).join(" ").trim();
}

const json = async (url) => {
  // 视频信息与播放地址匿名就能取，不带可能失效的访客 Cookie。
  const res = await fetch(url, { headers: await headers(), signal: AbortSignal.timeout(15000) });
  return (await res.json().catch(() => null)) || {};
};

// 先用「歌名 歌手」搜，再用「歌名」搜一遍合并：后者更容易命中官方 MV。
async function candidates(track) {
  const song = plain(track?.name);
  const queries = [mvKeyword(track), song].filter((q, i, all) => q && all.indexOf(q) === i);
  const found = [];
  for (const keyword of queries) {
    try {
      found.push(...(await search(keyword)));
    } catch (error) {
      if (!found.length) throw error;
    }
  }
  const seen = new Set();
  return found.filter((v) => {
    if (!v?.bvid || seen.has(v.bvid)) return false;
    seen.add(v.bvid);
    return true;
  });
}

// 视频页 → cid → playurl：fnval=1 给的是带音轨的 mp4（低清也能看），不需要登录。
async function mvStream(bvid) {
  const view = await json(`${API}/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`);
  const cid = view?.data?.cid;
  if (!cid) throw new Error(view?.message || t("B 站没有给出这个视频的播放信息"));
  const params = { bvid, cid, qn: 16, fnval: 1, fnver: 0, fourk: 0 };
  for (let attempt = 0; attempt < 2; attempt++) {
    const q = await signed(params, attempt > 0);
    const body = await json(`${API}/x/player/wbi/playurl?${q}`);
    if (body?.code === 0) {
      const url = body.data?.durl?.[0]?.url;
      if (!url) throw new Error(t("B 站没有给出这个视频的直链"));
      // 直链要 Referer 才放行，缺了会 403。
      return { url, headers: { Referer: REFERER, "User-Agent": UA } };
    }
    if (attempt === 0 && (body?.code === -352 || body?.code === -400)) continue;
    throw new Error(body?.message || t("B 站拒绝提供播放地址"));
  }
  throw new Error(t("B 站拒绝提供播放地址"));
}

// 榜单曲目 id 形如 bili:BV1xx411c7mD：已有 bvid 时跳过搜索直接取址。
export function bvidOf(value) {
  return /^bili:(BV[0-9A-Za-z]+)$/.exec(String(value ?? ""))?.[1] || "";
}

// 音源播放只取 DASH 的纯音频流：带画面的 mp4 会让播放器多解码一路视频，
// 核显机器上容易把渲染线程拖到 GPU 复位（表现为界面卡死后闪退）。
async function audioStream(bvid) {
  const view = await json(`${API}/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`);
  const cid = view?.data?.cid;
  if (!cid) throw new Error(view?.message || t("B 站没有给出这个视频的播放信息"));
  const params = { bvid, cid, qn: 0, fnval: 16, fnver: 0, fourk: 0 };
  for (let attempt = 0; attempt < 2; attempt++) {
    const q = await signed(params, attempt > 0);
    const body = await json(`${API}/x/player/wbi/playurl?${q}`);
    if (body?.code === 0) {
      const dash = Array.isArray(body.data?.dash?.audio) ? body.data.dash.audio : [];
      const audio = [...dash].sort((a, b) => (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0))[0];
      const urls = [
        audio?.baseUrl,
        audio?.base_url,
        ...(Array.isArray(audio?.backupUrl) ? audio.backupUrl : []),
        ...(Array.isArray(audio?.backup_url) ? audio.backup_url : []),
      ].filter(Boolean);
      // P2P / 边缘节点（*.edge.*、mcdn）经常 404，优先普通 CDN 地址。
      const rank = (url) => (/\.(bilivideo\.com|bilivideo\.cn|szbdyd\.com)\//.test(url) ? 0 : /edge\.|mcdn/i.test(url) ? 2 : 1);
      const best = [...urls].sort((a, b) => rank(a) - rank(b))[0] || "";
      if (best) {
        const mime = String(audio.mimeType || audio.mime_type || "");
        return {
          url: best,
          // 备用 CDN 交给网关逐个探测，某个边缘节点挂了不至于整首无源。
          alternates: urls.filter((value) => value !== best).slice(0, 2),
          headers: { Referer: REFERER, "User-Agent": UA },
          type: /mp4|m4a/i.test(mime) ? "m4a" : "mp3",
        };
      }
      // 少数老视频没有 DASH 音轨，只能退回带画面的 durl。
      const durl = body.data?.durl?.[0];
      if (durl?.url) {
        return {
          url: durl.url,
          alternates: (Array.isArray(durl.backup_url) ? durl.backup_url : []).slice(0, 2),
          headers: { Referer: REFERER, "User-Agent": UA },
          type: "mp4",
        };
      }
      throw new Error(t("B 站没有给出这个视频的直链"));
    }
    if (attempt === 0 && (body?.code === -352 || body?.code === -400)) continue;
    throw new Error(body?.message || t("B 站拒绝提供播放地址"));
  }
  throw new Error(t("B 站拒绝提供播放地址"));
}

export async function audioForBvid(bvid) {
  return audioStream(bvid);
}

// 关键词音源：先搜到最像这首歌的视频，再取它的纯音频流。
export async function bvidForTrack(track) {
  const keyword = mvKeyword(track);
  if (!keyword) return "";
  const hit = best(await candidates(track), track);
  return hit?.bvid || "";
}

// 榜单等 web 接口需要访客身份，否则会被 B 站机器人校验（-352）。
export async function biliHeaders() {
  return headers(true);
}

// 找到并解析出这首歌的 MV 直链，给「复制」和外部播放器用。
export async function resolveMv(track) {
  const keyword = mvKeyword(track);
  if (!keyword) fail("unsupported", "这首歌没有歌名，无法搜索 MV");
  const hit = best(await candidates(track), track);
  if (!hit) fail("unavailable", t("没找到「{name}」的 MV", { name: keyword }));
  const stream = await mvStream(hit.bvid);
  return { ...stream, bvid: hit.bvid, title: plain(hit.title), page: `https://www.bilibili.com/video/${hit.bvid}` };
}

