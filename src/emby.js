'use strict';
// VideoItem / episodeItems -> Emby Item 映射。短剧以剧集为主，季固定第 1 季（模块自带 season 时尊重）。
const crypto = require('crypto');
const { placeholderTag } = require('./cover');

const TICKS = 10000000;
const sha = (s, n = 24) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, n);

// 同剧跨库同一 ID：只由 widgetId+link 决定，与所在库无关
const seriesId = (widgetId, link) => 'sd-' + sha(widgetId + '|' + link);
const seasonId = (sid, season = 1) => sid + '-s' + season;
// 季号进 ID：多季剧各季集号都从 1 起、epLink 又常与剧 link 相同，不带季号
// 会撞 ID（进度/预加载下一集全乱）。第一季保持旧形态，已有进度 ID 不失效。
const episodeId = (widgetId, seriesLink, epLink, epNumber, season = 1) =>
  'sd-ep-' + sha(widgetId + '|' + seriesLink + '|' + (epLink || '') + '|' +
    (season > 1 ? 's' + season + ':' : '') + epNumber);
const libraryId = key => 'sd-lib-' + sha(key, 16);
const genreId = (paramName, value) =>
  'sd-genre-' + Buffer.from(JSON.stringify({ p: paramName, v: value })).toString('base64url');
function parseGenreId(id) {
  try {
    const o = JSON.parse(Buffer.from(String(id).replace(/^sd-genre-/, ''), 'base64url').toString('utf8'));
    return o && o.p ? o : null;
  } catch { return null; }
}

const clean = v => String(v == null ? '' : v).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
function posterOf(item) {
  const u = item && (item.posterPath || item.posterUrl || item.coverUrl || item.cover || item.detailPoster || item.image);
  if (!u) return '';
  const s = String(u);
  return s.startsWith('//') ? 'https:' + s : s;
}
function backdropOf(item) {
  const u = item && (item.backdropPath || item.backdropUrl ||
    (Array.isArray(item.backdropPaths) && item.backdropPaths[0]));
  if (!u) return posterOf(item);
  const s = String(u);
  return s.startsWith('//') ? 'https:' + s : s;
}
function genresOf(item) {
  const out = [];
  if (Array.isArray(item.genreItems)) out.push(...item.genreItems.map(g => g && (g.title || g.name)).filter(Boolean));
  if (item.genreTitle) out.push(...String(item.genreTitle).split(/[,/、|]/).map(s => s.trim()).filter(Boolean));
  if (Array.isArray(item.genres)) out.push(...item.genres.filter(Boolean));
  return [...new Set(out.map(String))];
}
function yearOf(item) {
  const m = /(\d{4})/.exec(String((item && (item.releaseDate || item.year || item.airDate)) || ''));
  return m ? Number(m[1]) : undefined;
}
function runtimeTicksOf(item) {
  if (!item) return undefined;
  if (item.durationSeconds) return Math.round(Number(item.durationSeconds) * TICKS);
  if (item.runtimeMinutes) return Math.round(Number(item.runtimeMinutes) * 60 * TICKS);
  const m = /(\d{1,3})\s*分/.exec(String(item.duration || item.runtime || ''));
  return m ? Number(m[1]) * 60 * TICKS : undefined;
}

function userDataOf(store, userId, itemId, map) {
  // map 为整请求预加载的 userdata 表，避免选集列表逐集查库（500 集=500 次查询）
  const d = (map ? map.get(itemId) : (store && userId && store.getUserData(userId, itemId))) || {};
  const pos = Number(d.PlaybackPositionTicks || 0);
  const runtime = Number(d.RunTimeTicks || 0);
  return {
    PlaybackPositionTicks: pos,
    PlayCount: Number(d.PlayCount || 0),
    IsFavorite: !!d.IsFavorite,
    Played: !!d.Played,
    ...(runtime > 0 && pos > 0 ? { PlayedPercentage: Math.min(100, pos / runtime * 100) } : {}),
    ...(d.LastActivityDate ? { LastPlayedDate: new Date(d.LastActivityDate).toISOString() } : {}),
  };
}

function baseFields(item, ctx, lite = false) {
  const poster = posterOf(item);
  const backdrop = backdropOf(item);
  const overview = clean(item.description || item.overview);
  return {
    Name: clean(item.title || item.name) || '未命名',
    ServerId: ctx.serverId,
    // 列表简介截断：全文在详情页给。长简介是列表体积大头（50 条 45KB+）
    Overview: overview ? overview.slice(0, lite ? 120 : 800) : undefined,
    ProductionYear: yearOf(item),
    PremiereDate: item.releaseDate && /^\d{4}-\d{2}-\d{2}/.test(item.releaseDate) ? item.releaseDate : undefined,
    CommunityRating: item.rating ? Number(item.rating) || undefined : undefined,
    Genres: genresOf(item),
    // 无海报也给 Primary tag，图片端点回退生成图，保证不空封面
    ImageTags: { Primary: poster ? sha(poster, 12) : placeholderTag(clean(item.title || item.name) || '短剧') },
    BackdropImageTags: backdrop ? [sha(backdrop, 12)] : [],
    RunTimeTicks: runtimeTicksOf(item),
  };
}

// 列表/搜索结果 -> Series（短剧默认剧集；mediaType=movie 时 Movie）
// withSource：客户端在 Fields 里要了 MediaSources 时给合成源。NextSee 等
// 客户端详情页直接看条目 MediaSources 判定「可播放源」，没有就报暂无源，
// 不会再去调 PlaybackInfo（SenPlayer/Infuse 走 PlaybackInfo 所以一直正常）。
function seriesItem(item, rec, ctx, { lite = false, withSource = false } = {}) {
  const fields = baseFields(item, ctx, lite);
  const isMovie = String(item.mediaType || '').toLowerCase() === 'movie';
  const out = {
    ...fields,
    Id: rec.id,
    Type: isMovie ? 'Movie' : 'Series',
    MediaType: 'Video',
    IsFolder: !isMovie,
    ParentId: rec.libraryId || undefined,
    Status: 'Continuing',
    LocationType: 'FileSystem',
    CanDelete: false, CanDownload: false,
    UserData: userDataOf(ctx.store, ctx.userId, rec.id, ctx.userDataMap),
  };
  if (Array.isArray(item.episodeItems) && item.episodeItems.length) {
    out.ChildCount = item.episodeItems.length;
    out.RecursiveItemCount = item.episodeItems.length;
    out.UserData.UnplayedItemCount = item.episodeItems.length;
  }
  if (rec.platform) out.Overview = [fields.Overview, '来源：' + rec.platform].filter(Boolean).join('\n');
  if (lite) { delete out.Status; }
  if ((isMovie || withSource) && ctx.token && ctx.serverUrl) {
    attachSource(out, rec.id, ctx, ctx.containerFor && ctx.containerFor(rec.widgetId));
  }
  return out;
}

function seasonItem(seriesRec, detail, ctx, season = 1) {
  const fields = baseFields(detail || {}, ctx);
  const count = Array.isArray(detail && detail.episodeItems) ? detail.episodeItems.length : 0;
  const userData = userDataOf(ctx.store, ctx.userId, seasonId(seriesRec.id, season), ctx.userDataMap);
  if (count) userData.UnplayedItemCount = count;
  return {
    Name: '第 ' + season + ' 季',
    ServerId: ctx.serverId,
    Id: seasonId(seriesRec.id, season),
    Type: 'Season', MediaType: 'Video', IsFolder: true,
    IndexNumber: season,
    ParentId: seriesRec.id, SeriesId: seriesRec.id, SeriesName: fields.Name,
    ChildCount: count, RecursiveItemCount: count,
    LocationType: 'FileSystem',
    ProductionYear: fields.ProductionYear,
    ImageTags: fields.ImageTags, BackdropImageTags: fields.BackdropImageTags,
    Overview: fields.Overview,
    UserData: userData,
  };
}

function episodeItem(seriesRec, detail, ep, index, ctx) {
  const season = Number(ep.season || ep.seasonNumber || (detail && detail.season) || 1) || 1;
  const epNumber = Number(ep.episode || ep.episodeNumber || index + 1) || index + 1;
  const id = episodeId(seriesRec.widgetId, seriesRec.link, ep.link || ep.id, epNumber, season);
  const paid = !!(ep.paid || ep.locked || ep.isPaid || ep.vip);
  const title = clean(ep.title) && !/^第\s*\d+\s*集$/.test(clean(ep.title))
    ? clean(ep.title) : '第 ' + epNumber + ' 集';
  // 不要 spread detail：里面带 episodeItems 全数组，500 集逐集拷贝是 O(n^2)。
  // 选集字段精简：不带 Genres/Backdrop/评分等剧级字段，列表体积减半以上。
  const epPoster = posterOf(ep) || posterOf(detail || {});
  const primaryTag = epPoster ? sha(epPoster, 12)
    : placeholderTag(clean(detail && detail.title) || title);
  const out = {
    Name: paid ? title + '（付费）' : title,
    ServerId: ctx.serverId,
    Id: id,
    Type: 'Episode', MediaType: 'Video', IsFolder: false,
    IndexNumber: epNumber, ParentIndexNumber: season,
    ParentId: seasonId(seriesRec.id, season),
    SeasonId: seasonId(seriesRec.id, season),
    SeriesId: seriesRec.id, SeriesName: clean(detail && detail.title),
    ImageTags: { Primary: primaryTag },
    SeriesPrimaryImageTag: primaryTag,
    RunTimeTicks: runtimeTicksOf(ep) || runtimeTicksOf(detail),
    ProductionYear: yearOf(ep) || yearOf(detail),
    LocationType: 'FileSystem',
    CanDelete: false, CanDownload: false,
    Overview: [clean(ep.description), paid ? '付费/锁定剧集' : ''].filter(Boolean).join('\n') || undefined,
    UserData: userDataOf(ctx.store, ctx.userId, id, ctx.userDataMap),
    _ep: { id, epNumber, season, epLink: ep.link || ep.id || seriesRec.link, index, paid },
  };
  // 选集列表也带合成源：NextSee 从 Episodes 条目的 MediaSources 判定
  // 可播放源，缺了整剧显示「暂无可播放源」。内部注册路径 ctx 无 token
  // 不带（只用 _ep），不污染落库数据。体积靠 gzip/brotli 压。
  if (ctx.token && ctx.serverUrl) {
    attachSource(out, id, ctx, ctx.containerFor && ctx.containerFor(seriesRec.widgetId));
  }
  return out;
}

function containerOf(url) {
  if (/mpegurl|\.m3u8/i.test(String(url || ''))) return 'm3u8';
  const m = /\.([a-z0-9]{2,5})(?:\?|#|$)/i.exec(String(url || ''));
  const ext = m ? m[1].toLowerCase() : '';
  if (['mp4', 'm4v', 'mov', 'mkv', 'webm', 'ts', 'flv', 'm3u8'].includes(ext)) return ext;
  return 'mp4'; // 短剧多为 MP4，不写死 m3u8
}

function mediaSource(itemId, stream, index, ctx) {
  // DirectStreamUrl 必须带 api_key：SenPlayer 等播放器拉 stream 时不带鉴权头，
  // 不带 key 会 401 播放失败（真 Emby 同样把 api_key 拼进 DirectStreamUrl）。
  const streamUrl = ctx.serverUrl + '/emby/Videos/' + itemId + '/stream?MediaSourceId=' + itemId + '-src-' + index +
    (ctx.token ? '&api_key=' + encodeURIComponent(ctx.token) : '');
  return {
    Id: itemId + '-src-' + index,
    Name: stream.name || ('线路 ' + (index + 1)),
    ItemId: itemId,
    Protocol: 'Http', Type: 'Default',
    Container: stream.container || containerOf(stream.url),
    IsRemote: true,
    Path: streamUrl, DirectStreamUrl: streamUrl, TranscodingUrl: streamUrl,
    SupportsDirectPlay: true, SupportsDirectStream: true, SupportsTranscoding: false,
    IsInfiniteStream: false, RequiresOpening: false, RequiresClosing: false, RequiresLooping: false,
    SupportsProbing: true, VideoType: 'VideoFile',
    ...(stream.bitrate ? { Bitrate: stream.bitrate } : {}),
    ...(stream.size ? { Size: stream.size } : {}),
    ...(stream.runtimeTicks ? { RunTimeTicks: stream.runtimeTicks } : {}),
    RequiredHttpHeaders: {},
    MediaStreams: [
      { Index: 0, Type: 'Video', IsDefault: true, IsInterlaced: false,
        DisplayTitle: stream.width && stream.height
          ? Math.min(stream.width, stream.height) + 'p' : '视频',
        ...(stream.width ? { Width: stream.width } : {}),
        ...(stream.height ? { Height: stream.height } : {}),
        ...(stream.bitrate ? { BitRate: stream.bitrate } : {}) },
      { Index: 1, Type: 'Audio', IsDefault: true, DisplayTitle: '音频', Language: 'chi' },
    ],
    DefaultAudioStreamIndex: 1,
    DefaultSubtitleStreamIndex: -1,
    Formats: [],
  };
}

// 合成源：还没解析出真实线路时先给客户端一个可播放源占位，stream 端点
// 现解析下发。详情/选集条目带它，NextSee 才认有源；容器用平台记忆值，
// 标错容器会让播放器选错解析器（红果 mp4 / 火龙 m3u8）。
function syntheticSource(itemId, ctx, container) {
  const c = container || 'mp4';
  return mediaSource(itemId, { name: '在线播放', url: 'x.' + c, container: c }, 0, ctx);
}

// 给条目挂 MediaSources + 条目级 Path/MediaStreams/Container（真 Emby
// Episode/Movie 详情三处都有，客户端取哪处都能判定有源）。
function attachSource(item, itemId, ctx, container) {
  const ms = syntheticSource(itemId, ctx, container);
  item.MediaSources = [ms];
  item.Path = ms.Path;
  item.MediaStreams = ms.MediaStreams;
  item.Container = ms.Container;
  return item;
}

module.exports = {
  TICKS, seriesId, seasonId, episodeId, libraryId, genreId, parseGenreId,
  clean, posterOf, backdropOf, genresOf, userDataOf,
  seriesItem, seasonItem, episodeItem, mediaSource, syntheticSource, attachSource, containerOf,
};
