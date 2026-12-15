/* ============================================================
   星汇 · 轻量采集器（纯 HTTP + Cookie，无需浏览器）
   ------------------------------------------------------------
   这是「电脑关机也能更新」的关键：不依赖本机、不启动浏览器，
   任何能跑 Node 的地方（云服务器 / GitHub Actions / Cloudflare
   Workers）都能执行，因此可以把采集搬到云端常驻。
   登录 Cookie 存放在 data/cookies.json（由 export_cookies.js
   从你本机已登录的浏览器导出），过期后重新导出即可。
   ============================================================ */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const OUT_FILE = process.env.STARHUB_OUT || path.join(ROOT, 'data', 'posts.json');
const COOKIE_FILE = process.env.STARHUB_COOKIE || path.join(ROOT, 'data', 'cookies.json');

/* Cookie 也可通过环境变量注入（云端部署时用 secret，不落盘） */
function getCookie() {
  if (process.env.WEIBO_COOKIE) return process.env.WEIBO_COOKIE;
  try { return JSON.parse(fs.readFileSync(COOKIE_FILE, 'utf8')).cookie; } catch (e) { return ''; }
}

/* 把 Cookie 字符串拆成键值表：既用于提取 x-xsrf-token，也用于健康报告里
   列出「关键登录字段是否存在」（不泄露值，只报字段名），方便判断是 cookie 值
   失效还是缺少 x-xsrf-token 头。 */
function parseCookieMap(cookie) {
  const m = {};
  String(cookie || '').split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) { const k = p.slice(0, i).trim(); const v = p.slice(i + 1).trim(); if (k) m[k] = v; }
  });
  return m;
}
/* 健康报告里记录的关键登录字段（有值才列出名字） */
const CK_KEYS = ['SUB', 'SUBP', 'SSOLoginState', 'ALF', 'XSRF-TOKEN', 'SUS'];

const TARGETS = JSON.parse(process.env.STARHUB_TARGETS || JSON.stringify([
  { star: 'hmh', name: '侯明昊', uid: '1831550987', kind: 'own', tag: '本人' },
  { star: 'hmh', name: '侯明昊工作室', uid: '5763552342', kind: 'related', tag: '工作室' },
  { star: 'hmh', name: '侯明昊全球后援会', uid: '5702872851', kind: 'related', tag: '全球后援会' },
  { star: 'hmh', name: '侯明昊的桃园杂货铺', uid: '7821215116', kind: 'related', tag: '桃园杂货铺' },
  { star: 'hmh', name: '侯会有期-昊友汇', uid: '2125740311', kind: 'related', tag: '昊友汇' },
  { star: 'hmh', name: '桃圈播报员', uid: '7845560949', kind: 'related', tag: '桃圈' },
  { star: 'hmh', name: '桃园云包小分队1', uid: '8321117094', kind: 'related', tag: '桃园杂货铺' },
  { star: 'lyx', name: '卢昱晓', uid: '5503575607', kind: 'own', tag: '本人' },
  { star: 'lyx', name: '卢昱晓工作室', uid: '7879051570', kind: 'related', tag: '工作室' },
  { star: 'lyx', name: '卢昱晓官方粉丝后援会', uid: '7339071023', kind: 'related', tag: '后援会' },
  { star: 'lyx', name: '噜噜哈嘿', uid: '7876084880', kind: 'related', tag: '粉丝号' },
  { star: 'lyx', name: '鲈鱼烧小卖部', uid: '7962719462', kind: 'related', tag: '小卖部' },
  { star: 'lyx', name: '小雨露传声筒', uid: '7793868987', kind: 'related', tag: '传声筒' }
]));

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/* 微博时间同样按「北京时间」显式解析，不依赖运行环境 TZ。
   否则 GitHub Actions(UTC) 会把 +0800 的时间整体偏移 8 小时。 */
const TZ_OFF = 8 * 3600e3;
const shParts = (y, mo, d, h, mi, s) => Date.UTC(y, mo - 1, d, h, mi, s) - TZ_OFF;
function fmtShanghai(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts) + TZ_OFF), p = n => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
    ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds());
}
function parseTime(raw) {
  if (!raw) return 0;
  const raw0 = String(raw).trim();
  const MON = { Jan:0,Feb:1,Mar:2,Apr:3,May:4,Jun:5,Jul:6,Aug:7,Sep:8,Oct:9,Nov:10,Dec:11 };

  /* 微博标准格式 Thu Sep 24 13:58:51 +0800 2026 —— 按串里自带的时区偏移换算成 UTC */
  let m = raw0.match(/^[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+([+-])(\d{2})(\d{2})\s+(\d{4})$/);
  if (m) {
    /* m: 1=月 2=日 3=时 4=分 5=秒 6=± 7=偏移时 8=偏移分 9=年 */
    const sign = m[6] === '-' ? -1 : 1;
    return Date.UTC(+m[9], MON[m[1]], +m[2],
      +m[3] - sign * (+m[7]), +m[4] - sign * (+m[8]), +m[5]);
  }
  /* 同上但没有时区后缀，按北京时间处理 */
  m = raw0.match(/^[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/);
  if (m) return shParts(+m[6], MON[m[1]] + 1, +m[2], +m[3], +m[4], +m[5]);

  m = raw0.match(/(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (m) return shParts(+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] || 0));

  const nb = new Date(Date.now() + TZ_OFF);          /* 当前时刻的北京墙上时间 */
  const nowTs = Date.UTC(nb.getUTCFullYear(), nb.getUTCMonth(), nb.getUTCDate(),
    nb.getUTCHours(), nb.getUTCMinutes(), nb.getUTCSeconds()) - TZ_OFF;
  const dayTs = Date.UTC(nb.getUTCFullYear(), nb.getUTCMonth(), nb.getUTCDate()) - TZ_OFF;

  m = raw0.match(/^(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (m) return shParts(nb.getUTCFullYear(), +m[1], +m[2], +m[3], +m[4], +(m[5] || 0));
  m = raw0.match(/(今天|昨天|前天)\s*(\d{1,2}):(\d{2})/);
  if (m) {
    const back = m[1] === '昨天' ? 1 : m[1] === '前天' ? 2 : 0;
    return dayTs - back * 864e5 + (+m[2]) * 3600e3 + (+m[3]) * 60e3;
  }
  m = raw0.match(/(\d+)\s*(分钟|小时|天)前/);
  if (m) return nowTs - (+m[1]) * (m[2] === '分钟' ? 6e4 : m[2] === '小时' ? 36e5 : 864e5);
  if (/刚刚/.test(raw0)) return nowTs;
  return 0;
}
function strip(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').trim();
}

function norm(mb, target) {
  if (!mb) return null;
  const uid = (mb.user && mb.user.id) ? String(mb.user.id) : target.uid;
  const bid = mb.mblogid || mb.bid || '';
  const id = mb.id || mb.mid || bid;
  const link = bid ? `https://weibo.com/${uid}/${bid}` : (id ? `https://weibo.com/${uid}/${id}` : '');
  let pics = (mb.pics || []).map(p => (p.url || (p.large && p.large.url) || '')).filter(Boolean);
  if (!pics.length && mb.pic_infos) {
    pics = Object.values(mb.pic_infos)
      .map(p => (p.large && p.large.url) || (p.bmiddle && p.bmiddle.url) || (p.original && p.original.url) || '')
      .filter(Boolean);
  }
  pics = pics.slice(0, 4);
  const pg = mb.page_info || {};
  const video = !!pg.media_info || pg.object_type === 'video' || pg.type === '11' || pg.type === 'video';
  let cover = '';
  if (typeof pg.page_pic === 'string') cover = pg.page_pic;
  else if (pg.page_pic && (pg.page_pic.url || pg.page_pic.pic)) cover = pg.page_pic.url || pg.page_pic.pic;
  if (!cover && pg.pic_info && pg.pic_info.url) cover = pg.pic_info.url;
  let text = strip(mb.text || '');
  const rt = mb.retweeted_status;
  if (rt) text += '\n\n转发 @' + ((rt.user && rt.user.screen_name) || '未知') + '：' + strip(rt.text || '');
  return {
    id: String(id), platform: 'weibo',
    account: (mb.user && mb.user.screen_name) || target.name,
    tag: target.tag, kind: target.kind, star: target.star,
    text: text, time: parseTime(mb.created_at), timeRaw: mb.created_at || '',
    link: link, pics: pics, imgs: pics.length ? pics : (cover ? [cover] : []),
    video: !!video, cover: cover || (pics[0] || '')
  };
}

async function fetchMyblog(target, cookie, page) {
  const ck = parseCookieMap(cookie);
  const xsrf = ck['XSRF-TOKEN'] || ck['xsrf-token'] || '';
  const url = `https://weibo.com/ajax/statuses/mymblog?uid=${target.uid}&page=${page || 1}&feature=0`;
  const headers = { Cookie: cookie, 'User-Agent': UA, Referer: `https://weibo.com/u/${target.uid}`,
    Accept: 'application/json, text/plain, */*', 'X-Requested-With': 'XMLHttpRequest',
    Origin: 'https://weibo.com' };
  /* 2026-10 起微博对 mymblog 加强校验：浏览器会自动带 x-xsrf-token（取自 XSRF-TOKEN
     Cookie），缺失时即使 Cookie 有效也返回 {"ok":-100} 被当成未登录 —— 这就是"更新了
     Cookie 仍采不到"的根因。这里补上该请求头。 */
  if (xsrf) headers['x-xsrf-token'] = xsrf;
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const t = await r.text();
  if (!t.trim().startsWith('{')) throw new Error('非 JSON 响应（Cookie 可能已过期）');
  const j = JSON.parse(t);
  /* 把"未登录"响应从静默空结果改成明确报错，避免再出现"12 个账号全空却无错误"的盲区 */
  if (j.ok === -100 || (j && j.ok === 0 && !j.data)) throw new Error('Cookie 未登录(-100)：GitHub Secrets 里的 WEIBO_COOKIE 不是有效登录态（复制时多半被截断，或导出时浏览器未登录）。请用 check_cookie.js 本地验证：两个本人账号都 ok=1 才算有效，再从「已登录」的 mymblog 请求复制完整 cookie');
  if (!j.data) throw new Error('响应缺少 data 字段');
  const list = (j.data && j.data.list) || [];
  return list.map(mb => norm(mb, target)).filter(p => p && p.time);
}

/* 移动端兜底：当 mymblog 返回 0 条或 -100 时，改用 m.weibo.cn 的 container 接口。
   移动端接口对登录态的要求与 PC 端不同，作为第二数据源提高健壮性。 */
async function fetchMobile(target, cookie, page) {
  const MUA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1';
  const mh = { Cookie: cookie, 'User-Agent': MUA, Referer: `https://m.weibo.cn/u/${target.uid}`,
    Accept: 'application/json, text/plain, */*' };
  const r1 = await fetch(`https://m.weibo.cn/api/container/getIndex?type=uid&value=${target.uid}`, { headers: mh });
  if (!r1.ok) throw new Error('mHTTP ' + r1.status);
  const j1 = await r1.json();
  const cid = j1.data && j1.data.cardlistInfo && j1.data.cardlistInfo.containerid;
  if (!cid) return [];
  const r2 = await fetch(`https://m.weibo.cn/api/container/getIndex?containerid=${cid}&page=${page || 1}`, { headers: mh });
  if (!r2.ok) throw new Error('mHTTP ' + r2.status);
  const j2 = await r2.json();
  const cards = (j2.data && j2.data.cards) || [];
  const out = [];
  for (const c of cards) if (c.card_type === 9 && c.mblog) out.push(norm(c.mblog, target));
  return out.filter(p => p && p.time);
}

async function fetchOne(target, cookie, page) {
  let lastErr = '';
  try {
    const list = await fetchMyblog(target, cookie, page);
    if (list.length) return list;
    lastErr = 'mymblog 返回 0 条';
  } catch (e) { lastErr = e.message; }
  /* 兜底移动端：mymblog 失败或为空时再试一次，成功就用移动端数据 */
  try {
    const mlist = await fetchMobile(target, cookie, page);
    if (mlist.length) { console.log(`[${target.name}] 移动端兜底取到 ${mlist.length} 条`); return mlist; }
  } catch (e) { console.log(`[${target.name}] 移动端兜底失败：${e.message}`); }
  if (lastErr) throw new Error(lastErr);
  return [];
}

/* 发现新帖时推送到微信（Server酱）：配置了 SENDKEY 才会启用 */
async function pushNew(fresh) {
  const key = process.env.SENDKEY;
  if (!key || !fresh.length) return;
  for (const p of fresh.slice(0, 3)) {
    const title = `${p.account} 发了新动态`;
    const desp = `${new Date(p.time).toLocaleString('zh-CN')}\n\n${p.text.slice(0, 120)}\n\n[打开原帖](${p.link})`;
    try {
      await fetch(`https://sctapi.ftqq.com/${key}.send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ title, desp }).toString()
      });
      console.log('已推送：' + title);
    } catch (e) { console.log('推送失败：' + e.message); }
  }
}

/* ---------- 图片本地化 ----------
   新浪图床防盗链已收紧：仅放行带 weibo.com/weibo.cn Referer 的请求，
   无 Referer、github.io、127.0.0.1 等一律 403；而浏览器 / WebView 都
   无法为 <img> 伪造跨域 Referer，前端无解。
   所以由采集器（GitHub Actions 云端）代为下载图片存入仓库 data/img/，
   posts.json 改写为仓库内相对路径 —— 任何端都同源直读，永久有效。 */
function imgFileName(u) {
  const m = String(u).match(/\.(jpg|jpeg|png|gif|webp)(\?|$)/i);
  const ext = (m ? m[1] : 'jpg').toLowerCase();
  return crypto.createHash('md5').update(u).digest('hex').slice(0, 16) + '.' + (ext === 'jpeg' ? 'jpg' : ext);
}

async function localizeImages(posts) {
  const jobs = new Map();                     /* 原始 URL -> 文件名（全局去重） */
  const hit = u => typeof u === 'string' && u.indexOf('sinaimg.cn') >= 0;
  for (const p of posts) {
    for (const f of ['imgs', 'pics', 'cover']) {
      const arr = Array.isArray(p[f]) ? p[f] : [p[f]];
      for (const u of arr) if (hit(u) && !jobs.has(u)) jobs.set(u, imgFileName(u));
    }
  }
  if (!jobs.size) return;
  const IMG_DIR = path.join(ROOT, 'data', 'img');
  fs.mkdirSync(IMG_DIR, { recursive: true });
  const list = [...jobs.entries()];
  console.log(`[图片] 需本地化 ${list.length} 张`);
  let ok = 0, fail = 0;
  const CONC = 6;                             /* 并发 6，避免触发风控 */
  for (let i = 0; i < list.length; i += CONC) {
    await Promise.all(list.slice(i, i + CONC).map(async ([u, fn]) => {
      const dest = path.join(IMG_DIR, fn);
      if (fs.existsSync(dest) && fs.statSync(dest).size > 0) { ok++; return; }
      try {
        const r = await fetch(u, {
          headers: { Referer: 'https://weibo.com/', 'User-Agent': UA },
          signal: AbortSignal.timeout(20000)
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length < 1000) throw new Error('too small ' + buf.length);
        fs.writeFileSync(dest, buf);
        ok++;
      } catch (e) { fail++; console.log('  [图片失败] ' + fn + ' ' + e.message); }
    }));
  }
  console.log(`[图片] 成功 ${ok} 失败 ${fail}`);
  /* 只改写下载成功的 URL；失败的保留原直链兜底 */
  const rw = u => {
    if (!hit(u)) return u;
    const dest = path.join(IMG_DIR, jobs.get(u));
    return (fs.existsSync(dest) && fs.statSync(dest).size > 0) ? 'data/img/' + jobs.get(u) : u;
  };
  for (const p of posts) {
    if (Array.isArray(p.imgs)) p.imgs = p.imgs.map(rw);
    if (Array.isArray(p.pics)) p.pics = p.pics.map(rw);
    if (typeof p.cover === 'string') p.cover = rw(p.cover);
  }
}

(async () => {
  let cookie = getCookie();
  if (!cookie) console.log('提示：缺少微博 Cookie（WEIBO_COOKIE），本次跳过微博，仍会保留旧微博动态');
  /* 读取上一次的数据：既用于识别"新帖"，也在微博取空时兜底保留旧动态。
     ⚠ 只认微博：2026-10-18 起抖音采集全链路移除，历史抖音条目在此一次性淘汰，不再回填 */
  let oldPosts = [];
  try {
    const prev = JSON.parse(fs.readFileSync(OUT_FILE, 'utf8'));
    if (prev && Array.isArray(prev.posts)) oldPosts = prev.posts.filter(p => p.platform === 'weibo');
  } catch (e) {}
  let oldIds = new Set(oldPosts.map(p => p.id));
  const all = { updatedAt: Date.now(), posts: [] };
  const emptyTargets = [];              /* 本次没取到任何数据的账号 */
  const targetStats = [];               /* 采集健康报告：每个账号的实时结果 */
  for (const t of TARGETS) {
    if (!t.uid || !cookie) { emptyTargets.push(t); targetStats.push({ name: t.name, count: 0, err: cookie ? '无 uid' : '无 Cookie' }); continue; }
    try {
      const list = await fetchOne(t, cookie, 1);
      console.log(`[${t.name}] 取到 ${list.length} 条`);
      targetStats.push({ name: t.name, count: list.length, err: '' });
      if (list.length) all.posts = all.posts.concat(list); else emptyTargets.push(t);
    } catch (e) {
      console.log(`[${t.name}] 失败：${e.message}`);
      targetStats.push({ name: t.name, count: 0, err: e.message });
      emptyTargets.push(t);
    }
  }
  /* 微博兜底（2026-10-14 新增，教训来自真实事故）：
     Cookie 失效/缺失时，微博接口返回的是登录页 HTML，fetchOne 抛"非 JSON 响应"，
     每个目标都取到 0 条；而旧逻辑是"全量重写 posts.json"——一次失效就把几百条
     历史微博动态全部抹掉（2026-10 实际发生：Cookie 过期数天无人察觉，
     posts.json 被清成 0 条）。
     现在双保险：
     ① 没取到数据的账号，其旧微博动态整段保留；
     ② 无论成功与否，旧微博动态都按 id 回填（mymblog 每页只返回最新若干条，
         不回填的话老帖子会被新帖慢慢挤出去，历史越来越短）。
     回填仍受后面 180 天窗口约束，过期条目会被自然淘汰。 */
  if (emptyTargets.length) {
    if (emptyTargets.length >= TARGETS.length) {
      console.log(`⚠️ 微博全部 ${TARGETS.length} 个目标均未取到数据（Cookie 可能已失效或未配置 WEIBO_COOKIE）—— 已保留旧微博动态，请尽快更新 Cookie`);
    } else {
      console.log(`⚠️ ${emptyTargets.length} 个微博目标未取到数据（${emptyTargets.map(t => t.name).join('、')}），已保留其旧动态`);
    }
  }
  {
    const oldWb = oldPosts.filter(p => p.platform === 'weibo');
    if (oldWb.length) {
      const bare = id => String(id || '').replace(/^(dy_|douyin_)/, '');
      const owned = p => TARGETS.some(t => p.account === t.name ||
        (p.star === t.star && p.kind === t.kind && p.tag === t.tag));
      const has = new Set(all.posts.map(p => bare(p.id)));
      let back = 0;
      for (const p of oldWb) {
        const k = bare(p.id);
        if (has.has(k) || !owned(p)) continue;
        all.posts.push(p); has.add(k); back++;
      }
      if (back) console.log(`[微博兜底] 回填旧微博动态 ${back} 条`);
    }
  }
  /* 最终兜底：按归一化裸 id 去重（同前缀的完全相同 id 也在此清除） */
  {
    const bare = id => String(id || '').replace(/^(dy_|douyin_)/, '');
    const fullness = p => (p.text ? 2 : 0) + ((p.imgs && p.imgs.length) ? 2 : 0) + (p.cover ? 1 : 0) + (p.time ? 1 : 0);
    const best = new Map();
    for (const p of all.posts){
      const k = bare(p.id), cur = best.get(k);
      if (!cur || fullness(p) > fullness(cur)) best.set(k, p);
    }
    all.posts = all.posts.filter(p => { const k = bare(p.id); return best.get(k) === p; });
  }
  /* 时间窗口：写入前剔除超过 180 天的动态（与前端 index.html 的 withinWindow 规则一致），
     避免过期数据持续堆积在数据文件里。
     · 时间缺失（0）→ 保留（无法判定为过期）；
     · 未来时间（时区/服务端误差）→ 保留，避免误删。 */
  {
    const MAX_AGE_MS = 180 * 86400e3;
    const withinWindow = p => {
      const t = Number(p && p.time) || 0;
      if (!t) return true;
      const nowMs = Date.now();
      if (t > nowMs + 86400e3) return true;
      return nowMs - t <= MAX_AGE_MS;
    };
    const beforeWin = all.posts.length;
    all.posts = all.posts.filter(withinWindow);
    const dropWin = beforeWin - all.posts.length;
    if (dropWin > 0) console.log(`[时间窗口] 已剔除 ${dropWin} 条超过 180 天的动态（剩 ${all.posts.length} 条）`);
    /* 只有「本来就没数据」才算采集失败；全部被时间窗口过滤掉属于正常的空结果，照常写入 */
    globalThis.__HAD_POSTS = beforeWin > 0;
  }
  all.posts.sort((a, b) => b.time - a.time);
  /* 统一补上标准日期时间串 YYYY-MM-DD HH:mm:ss（北京时间） */
  all.posts.forEach(p => { p.timeStr = fmtShanghai(p.time); });
  await localizeImages(all.posts);
  if (!all.posts.length && !globalThis.__HAD_POSTS) {
    console.log('未取到微博数据（Cookie 可能过期），且没有外部平台数据');
    process.exit(5);
  }
  fs.mkdirSync(path.dirname(path.resolve(OUT_FILE)), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(all, null, 2), 'utf8');
  const dist = all.posts.reduce((a, p) => { a[p.platform] = (a[p.platform] || 0) + 1; return a; }, {});
  console.log('已写入 ' + OUT_FILE + '，共 ' + all.posts.length + ' 条  ' + JSON.stringify(dist));
  /* 采集健康报告（2026-10-14 新增）：把每个账号的实时采集结果落库，
     网页/App 随时可查，不用再翻 Actions 日志判断"是没发新微博还是采不到" */
  try {
    const status = {
      at: Date.now(),
      atStr: fmtShanghai(Date.now()),
      cookie: !!cookie,
      cookieKeys: CK_KEYS.filter(k => parseCookieMap(cookie)[k]),
      weibo: {
        ok: targetStats.filter(t => t.count > 0).map(t => ({ name: t.name, count: t.count })),
        empty: targetStats.filter(t => t.count === 0 && !t.err).map(t => t.name),
        fail: targetStats.filter(t => t.err).map(t => ({ name: t.name, err: t.err })),
      },
      total: all.posts.length,
      dist: dist,
    };
    fs.writeFileSync(path.join(ROOT, 'data', 'collect_status.json'), JSON.stringify(status, null, 2), 'utf8');
    console.log('[健康报告] 已写入 data/collect_status.json（微博成功 ' + status.weibo.ok.length + '/' + TARGETS.length + '）');
  } catch (e) { console.log('[健康报告] 写入失败：' + e.message); }
  const fresh = oldIds.size ? all.posts.filter(p => !oldIds.has(p.id)) : [];
  if (fresh.length) console.log('发现新帖 ' + fresh.length + ' 条');
  await pushNew(fresh);
  all.posts.slice(0, 3).forEach(p =>
    console.log('  · ' + new Date(p.time).toLocaleString('zh-CN') + ' | ' + p.text.slice(0, 30).replace(/\n/g, ' ')));
})().catch(e => { console.log('异常：' + e.message); process.exit(1); });
