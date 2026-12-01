#!/usr/bin/env node
// Skip-Ad-Data ETL —— pull 模式增量拉取主仓库 issue → 结构化 NDJSON
//
// 架构（PAT-free）：
// · 只读主仓库（xiaobaiba999/Skip-Ad，公开）——用本仓库 Actions 自带的 GITHUB_TOKEN
//   认证读（5000 req/h），无需任何 PAT / workflow scope / 跨仓令牌；
// · 只写本仓库（data/*.jsonl + 索引 + 游标），git commit/push 用同一 GITHUB_TOKEN；
// · 绝不对主仓库做任何写操作（评论/关闭/打标一律不发生——主仓库侧治理由
//   主仓库既有 issue-gardener 负责，职责分离）。
// · 幂等：月度分片按 issue number 整行替换重写；无变化零 commit。
// · 增量：data/state.json 游标（lastSeenUpdated）+ ?since= 过滤 + sort=updated&desc
//   翻页早停；首次运行（无游标）自动全量回填（state=all，含 closed）。
//
// 用法：
//   node scripts/etl.mjs            增量同步
//   node scripts/etl.mjs --weekly   汇总本周报表 → data/reports/YYYY-Www.md
//
// 零第三方依赖（Node >= 18 自带 fetch）。

import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** 主模块检测——被 import 做单测时不触发任何网络/git 副作用。
 *  注意：fileURLToPath 只接受 file:// URL；argv[1] 是普通路径，必须 path.resolve 后比较。 */
const isMain =
  process.argv[1] && process.argv[1].endsWith('etl.mjs') &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

const MAIN_REPO = process.env.MAIN_REPO || 'xiaobaiba999/Skip-Ad';
const TOKEN = process.env.GITHUB_TOKEN || '';
const DATA = 'data';
const STATE_FILE = `${DATA}/state.json`;
const DEDUP_FILE = `${DATA}/dedup-index.json`;
const ISSUES_DIR = `${DATA}/issues`;
const REPORTS_DIR = `${DATA}/reports`;
const API = `https://api.github.com/repos/${MAIN_REPO}/issues`;

const WEEKLY = process.argv.includes('--weekly');

// ---------- 小工具 ----------

function norm(s) {
  return String(s || '')
    .replace(/\[.*?\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function sha1(s) {
  return createHash('sha1').update(s).digest('hex');
}

function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function monthOf(iso) {
  return String(iso || '').slice(0, 7) || '1970-01';
}

// ---------- 解析 ----------

/** GitHub Issue Forms 渲染正文：`### label` 行 + 内容（至下一锚点行首）。 */
function parseFormAnchors(body) {
  const fields = {};
  if (!body) return fields;
  const re = /^### (.+)$/gm;
  const marks = [];
  let m;
  while ((m = re.exec(body)) !== null) {
    marks.push({ label: m[1].trim().replace(/[:：]\s*$/, ''), matchStart: m.index, start: m.index + m[0].length });
  }
  for (let i = 0; i < marks.length; i++) {
    const end = i + 1 < marks.length ? marks[i + 1].matchStart : body.length;
    let content = body.slice(marks[i].start, end).trim();
    if (content === '_No response_') content = '';
    fields[marks[i].label] = content;
  }
  return fields;
}

/** 机器上报正文（开屏卫士「上传日志报告」）：`- 应用: ...` / `- 上传设备号: ...` 等行。 */
function parseMachineMeta(body) {
  const meta = {};
  if (!body) return meta;
  const grab = (re) => {
    const m = body.match(re);
    return m ? m[1].trim() : '';
  };
  meta.appVersion = grab(/^- 应用:.*?v(\d+\.\d+\.\d+)\s*\((\d+)\)/m);
  meta.appVersionCode = grab(/^- 应用:.*?v\d+\.\d+\.\d+\s*\((\d+)\)/m);
  meta.deviceId = grab(/^- 上传设备号:\s*(\S+?)（/m);
  meta.deviceModel = grab(/^- 设备:\s*(.+)$/m);
  return meta;
}

function parseIssue(it) {
  const isPR = Boolean(it.pull_request);
  const body = it.body || '';
  const anchors = parseFormAnchors(body);
  const machine = parseMachineMeta(body);
  const title = String(it.title || '');
  let source = 'manual';
  if (/^\[引擎日志\]|^\[自动日志\]/.test(title)) source = 'machine';
  else if (Object.keys(anchors).length > 0) source = 'form';
  const targetApp = norm(anchors['目标应用'] || machineFromTitle(title));
  const fields = {};
  for (const [k, v] of Object.entries(anchors)) if (v) fields[k] = v.slice(0, 200);
  const record = {
    schema: 1,
    number: it.number,
    isPR,
    title: title.slice(0, 200),
    state: it.state,
    created: it.created_at,
    updated: it.updated_at,
    closed: it.closed_at || null,
    source,
    fields,
    machine,
    labels: (it.labels || []).map((l) => l.name),
    comments: it.comments || 0,
  };
  record.dedup = sha1(`${norm(title)}|${targetApp}`);
  return record;
}

/** 标题里的目标应用线索（机器日志标题常见 `... · com.xxx` / 应用名）。 */
function machineFromTitle(title) {
  const m = title.match(/[·|]\s*([A-Za-z0-9._]{3,})\s*$/);
  return m ? m[1] : '';
}

// ---------- 拉取 ----------

async function gh(path) {
  // 兼容两种入参：完整 URL（API 常量）或纯路径（/repos/…）——避免双重拼接出畸形 URL。
  const url = path.startsWith('http') ? path : `https://api.github.com${path}`;
  const res = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: TOKEN ? `Bearer ${TOKEN}` : '',
      'User-Agent': 'skip-ad-data-etl',
    },
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status}: ${url}`);
  return res;
}

async function fetchChanged(sinceIso) {
  const out = [];
  let page = 1;
  for (;;) {
    const q = new URLSearchParams({
      state: 'all',
      sort: 'updated',
      direction: 'desc',
      per_page: '100',
      page: String(page),
    });
    if (sinceIso) q.set('since', sinceIso);
    const res = await gh(`${API}?${q}`);
    const items = await res.json();
    if (!Array.isArray(items) || items.length === 0) break;
    let oldest = '';
    for (const it of items) {
      oldest = it.updated_at;
      out.push(it);
    }
    if (items.length < 100) break;
    if (sinceIso && oldest && oldest <= sinceIso) break; // sort=desc 翻页早停
    page++;
    if (page > 50) break; // 硬上限（5000 条）——防御性
  }
  return out;
}

// ---------- 落盘（幂等） ----------

function monthFilePath(ym) {
  return `${ISSUES_DIR}/${ym}.jsonl`;
}

function loadMonth(ym) {
  const file = monthFilePath(ym);
  if (!existsSync(file)) return new Map();
  const map = new Map();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      map.set(rec.number, rec);
    } catch {
      // 损坏行丢弃（月分片全量重建自愈）
    }
  }
  return map;
}

function writeMonth(ym, map) {
  const rows = [...map.values()].sort((a, b) => a.number - b.number);
  writeFileSync(monthFilePath(ym), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

function upsertRecord(rec) {
  const ym = monthOf(rec.created);
  const map = loadMonth(ym);
  map.set(rec.number, rec);
  writeMonth(ym, map);
}

// ---------- git ----------

function gitHasChanges() {
  const s = execSync('git status --porcelain -- data', { encoding: 'utf8' });
  return s.trim().length > 0;
}

function gitCommit(message) {
  execSync('git add -- data', { encoding: 'utf8' });
  execSync(`git -c user.name=etl-bot -c user.email=etl-bot@users.noreply.github.com commit -m ${JSON.stringify(message)} -- data`, {
    encoding: 'utf8',
  });
  if (process.env.GITHUB_TOKEN) {
    execSync('git push', { encoding: 'utf8', stdio: 'pipe' });
  }
}

// ---------- 主流程 ----------

async function sync() {
  mkdirSync(ISSUES_DIR, { recursive: true });
  const state = readJson(STATE_FILE, null);
  const sinceIso = state ? state.lastSeenUpdated : null;
  const items = await fetchChanged(sinceIso);
  console.log(`ETL: fetched ${items.length} updated issues${sinceIso ? ` since ${sinceIso}` : ' (full backfill)'}`);

  const dedup = readJson(DEDUP_FILE, {});
  const counter = new Map();
  let newest = sinceIso || '';

  for (const it of items) {
    if (it.pull_request) continue; // PR 不是反馈
    const rec = parseIssue(it);
    upsertRecord(rec);
    if (!dedup[rec.dedup]) dedup[rec.dedup] = { number: rec.number, title: rec.title, count: 0 };
    counter.set(rec.dedup, (counter.get(rec.dedup) || 0) + 1);
    if (rec.updated > newest) newest = rec.updated;
  }
  for (const [hash, n] of counter) dedup[hash].count += n;

  writeFileSync(DEDUP_FILE, JSON.stringify(dedup, null, 1) + '\n');
  writeFileSync(
    STATE_FILE,
    JSON.stringify({ lastRun: new Date().toISOString(), lastSeenUpdated: newest || null, repo: MAIN_REPO }, null, 1) + '\n',
  );

  if (gitHasChanges()) {
    const msg = items.length
      ? `etl: sync ${items.length} issue(s)${sinceIso ? ' (incremental)' : ' (backfill)'}`
      : 'etl: refresh indexes';
    gitCommit(msg);
    console.log(`ETL: committed -> ${msg}`);
  } else {
    console.log('ETL: no changes, zero commit');
  }
}

// ---------- 周报 ----------

function weeklyReport() {
  mkdirSync(REPORTS_DIR, { recursive: true });
  const all = [];
  if (existsSync(ISSUES_DIR)) {
    for (const file of execSync(`ls ${ISSUES_DIR}`, { encoding: 'utf8' }).split('\n')) {
      if (!file.endsWith('.jsonl')) continue;
      for (const line of readFileSync(`${ISSUES_DIR}/${file}`, 'utf8').split('\n')) {
        if (line.trim()) {
          try {
            all.push(JSON.parse(line));
          } catch {}
        }
      }
    }
  }
  const now = new Date();
  const jan1 = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((now - jan1) / 86400000 + jan1.getUTCDay() + 1) / 7);
  const id = `${now.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
  const byApp = new Map();
  for (const r of all) {
    if (r.isPR) continue;
    const app = (r.fields && r.fields['目标应用']) || (r.machine && r.machine.deviceModel) || '未标注';
    byApp.set(app, (byApp.get(app) || 0) + 1);
  }
  const top = [...byApp.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  const open = all.filter((r) => !r.isPR && r.state === 'open').length;
  const lines = [
    `# 周报 ${id}`,
    '',
    `- 生成时间: ${now.toISOString()}`,
    `- 反馈总量（issue，不含 PR）: ${all.length}（open ${open}）`,
    '',
    '## Top 10 目标应用',
    '',
    '| 应用 | 反馈数 |',
    '| --- | --- |',
    ...top.map(([app, n]) => `| ${app} | ${n} |`),
    '',
  ];
  writeFileSync(`${REPORTS_DIR}/${id}.md`, lines.join('\n') + '\n');
  if (gitHasChanges()) gitCommit(`report: weekly ${id}`);
  console.log(`REPORT: ${id} written (${all.length} issues)`);
}

// ---------- 入口（仅直接运行时执行；import 测试时零副作用） ----------

if (isMain) {
  const main = WEEKLY ? weeklyReport : sync;
  main().catch((e) => {
    // fetch 的 TypeError 只报 "fetch failed"，真实原因在 e.cause（Invalid URL / DNS / TLS…）。
    const cause = e?.cause ? ` | cause: ${e.cause?.message || e.cause}` : '';
    console.error('ETL failed:', e?.message || e, cause);
    process.exit(1);
  });
}

export { norm, sha1, parseFormAnchors, parseMachineMeta, parseIssue, machineFromTitle, monthOf };
