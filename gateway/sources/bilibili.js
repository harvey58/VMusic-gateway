// 哔哩哔哩音源：榜单曲目直接按 bvid 取纯音频流；普通曲目按「歌名 歌手」搜视频。
// 直链必须带 Referer，交给网关时一并返回。
import { audioForBvid, bvidForTrack, bvidOf } from "../../mv.js";

export default {
  id: "bilibili",
  family: "bilibili",
  label: "哔哩哔哩",
  kind: "keyword",
  sample: {
    id: "",
    name: "起风了",
    artists: [{ id: "", name: "买辣椒也用券" }],
    duration: 325000,
    album: { id: "", name: "" },
  },

  async resolve(ctx) {
    const track = ctx?.track || {};
    const bvid = bvidOf(track.id) || await bvidForTrack(track);
    if (!bvid) return null;
    // 只取 DASH 音轨，播放器不再解码视频画面。
    const stream = await audioForBvid(bvid);
    if (!stream?.url) return null;
    return { url: stream.url, headers: stream.headers, type: stream.type || "m4a" };
  },
};
