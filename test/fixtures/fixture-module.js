// 自写测试模块：模拟短剧平台形态，不依赖真实平台
const WidgetMetadata = {
  id: 'fixture.shortdrama',
  title: '测试短剧',
  version: '1.0.0',
  author: 'test',
  modules: [
    { id: 'discover', title: '剧场', functionName: 'loadList', params: [
      { name: 'page', title: '页码', type: 'page' },
      { name: 'category', title: '题材', type: 'enum', enumOptions: [
        { title: '全部', value: '' }, { title: '玄幻', value: 'xuanhuan' }, { title: '都市', value: 'dushi' } ] },
    ] },
    { id: 'rank', title: '排行榜', functionName: 'loadRank', params: [ { name: 'page', title: '页码', type: 'page' } ] },
    { id: 'calendar', title: '追剧日历', functionName: 'loadCalendar', params: [] },
  ],
  search: { title: '搜索', functionName: 'search' },
};
const DB = [
  { id: 'a1', title: '万妖图录传', category: 'xuanhuan', eps: 120 },
  { id: 'a2', title: '万妖图录传第二季', category: 'xuanhuan', eps: 80 },
  { id: 'b1', title: '都市逆袭王', category: 'dushi', eps: 60 },
  { id: 'c1', title: '山村小神医', category: 'dushi', eps: 30 },
];
function card(d) {
  return { id: d.id, title: d.title, mediaType: 'tv', link: 'fixture://playlet/' + d.id,
    posterPath: 'https://example.com/poster/' + d.id + '.jpg',
    description: d.title + ' 简介', genreTitle: d.category === 'xuanhuan' ? '玄幻' : '都市' };
}
async function loadList(params = {}) {
  const list = DB.filter(d => !params.category || d.category === params.category);
  return list.map(card);
}
async function loadRank() { return [...DB].reverse().map(card); }
async function loadCalendar() { return []; }
async function search(params = {}) {
  const kw = String(params.keyword || '');
  return DB.filter(d => d.title.includes(kw) || kw.includes(d.title) ||
    [...kw].some(ch => d.title.includes(ch))).map(card);
}
async function loadDetail(link) {
  const id = String(link).split('/').pop();
  const d = DB.find(x => x.id === id);
  if (!d) throw new Error('not found');
  const episodeItems = Array.from({ length: d.eps }, (_, i) => ({
    id: id + ':' + (i + 1), title: '第' + (i + 1) + '集', episode: i + 1, episodeNumber: i + 1,
    season: 1, link: 'fixture://playlet/' + id, mediaType: 'tv',
    paid: i + 1 === d.eps, description: i + 1 === d.eps ? '付费集' : '',
  }));
  return { ...card(d), episodeItems };
}
async function loadResource(params = {}) {
  const ep = params.episode || params.episodeNumber || 1;
  return [{ name: '测试线路', url: 'https://example.com/video/ep' + ep + '.mp4' }];
}
