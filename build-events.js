'use strict';
// fre-memory rebuild — Gogs 커밋 → events(id, title, summary, event_ts, recorded_ts, repo, author)
// asset-identity fre-memory-read.js 스키마 호환

const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');

const GOGS_BASE = 'http://127.0.0.1:3300/api/v1';
const GOGS_TOKEN = process.env.GOGS_TOKEN || '5a88ec3f09f866cd41537738934751791bc2aa3a';
const DB_PATH = path.join(__dirname, 'data', 'fre-memory.db');

// asset-identity fre-memory-read.js 기대 스키마
const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id          TEXT PRIMARY KEY,   -- commit hash (full)
  title       TEXT NOT NULL,      -- 첫 줄 (커밋 메시지)
  summary     TEXT,               -- 전체 메시지
  event_ts    INTEGER NOT NULL,   -- unix sec (커밋 시각)
  recorded_ts INTEGER NOT NULL,   -- 수집 시각
  repo        TEXT NOT NULL,      -- kim/repo-name
  author      TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_repo    ON events(repo);
CREATE INDEX IF NOT EXISTS idx_events_ts      ON events(event_ts);
CREATE INDEX IF NOT EXISTS idx_events_repo_ts ON events(repo, event_ts);
`;

// fre-memory가 다루는 핵심 repo 목록
const REPOS = [
  // FreeLang 계보
  'FreeLang-main',
  'v2-freelang-ai',
  'freelang-v2',
  'freelang-v4',
  'freelang-v6',
  'freelang-v8-ml',
  'freelang-v9',
  'freelang-v10',
  'freelang-v11',
  'freelang-v11-1',
  'freelang-v12',
  // 능력 증명 repo
  'freelang-llc',
  'freelang-os-kernel',
  'dclub-base',
  'Hive',
  'tool-registry',
  'asset-identity',
  'freelang-to-zlang',
  'akl-aws',
  'fre-memory',
  'fl-conformance',
];

async function gogsGet(path) {
  const r = await fetch(`${GOGS_BASE}${path}`, {
    headers: { Authorization: `token ${GOGS_TOKEN}` },
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) return null;
  return r.json();
}

const PAGE_LIMIT = 30; // Gogs 최대 30

async function fetchCommits(repo, page = 1) {
  const data = await gogsGet(`/repos/kim/${repo}/commits?limit=${PAGE_LIMIT}&page=${page}`);
  if (!data || !Array.isArray(data)) return [];
  return data;
}

async function ingestRepo(db, repo) {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO events (id, title, summary, event_ts, recorded_ts, repo, author)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  let total = 0;
  let page = 1;

  while (true) {
    const commits = await fetchCommits(repo, page);
    if (commits.length === 0) break;

    for (const c of commits) {
      const msg    = c.commit?.message || '';
      const lines  = msg.split('\n');
      const title  = lines[0].trim().slice(0, 200);
      const sum    = msg.trim().slice(0, 500);
      const ts     = Math.floor(new Date(c.commit?.author?.date || c.commit?.committer?.date || Date.now()).getTime() / 1000);
      const author = c.commit?.author?.name || c.author?.login || '';
      const id     = c.sha;
      if (!id) continue;
      stmt.run(id, title, sum, ts, Math.floor(Date.now() / 1000), `kim/${repo}`, author);
      total++;
    }

    if (commits.length < PAGE_LIMIT) break; // 마지막 페이지
    page++;
    if (page > 50) break; // 최대 1500 커밋
  }

  return total;
}

async function main() {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);

  const now = Date.now();
  let totalEvents = 0;

  for (const repo of REPOS) {
    process.stdout.write(`  ${repo.padEnd(30)}`);
    try {
      const n = await ingestRepo(db, repo);
      totalEvents += n;
      console.log(`${n} events`);
    } catch (e) {
      console.log(`ERROR: ${e.message.slice(0, 60)}`);
    }
  }

  const elapsed = ((Date.now() - now) / 1000).toFixed(1);
  const stats = db.prepare('SELECT repo, COUNT(*) c FROM events GROUP BY repo ORDER BY c DESC').all();

  console.log(`\n=== fre-memory.db 완료 (${elapsed}s) ===`);
  console.log(`총 events: ${totalEvents}`);
  console.log('\nrepo별 event 수:');
  for (const s of stats) console.log(`  ${s.repo.padEnd(40)} ${s.c}`);
  console.log(`\nDB: ${DB_PATH}`);

  db.close();
}

main().catch(e => { console.error(e); process.exit(1); });
