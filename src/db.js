'use strict';
// fre-memory v0.1 — DB 레이어
// 결정론·재현·멱등 (SPEC.airc constitution.1)
// node:sqlite 내장 (FTS5 + bm25 검증됨). 외부 의존성 0.

const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');

const DEFAULT_DB = path.join(__dirname, '..', 'data', 'fre-memory.db');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id          TEXT PRIMARY KEY,          -- full commit hash
  title       TEXT NOT NULL,             -- commit subject (첫 줄)
  summary     TEXT,                      -- commit body
  event_ts    INTEGER NOT NULL,          -- 사건 발생 시각 (commit date, unix sec)
  recorded_ts INTEGER NOT NULL,          -- 기록 시각
  origin_type TEXT NOT NULL DEFAULT 'commit',  -- commit | manual
  repo        TEXT,                      -- 컨텍스트: repo full_name
  author      TEXT                       -- 컨텍스트: commit author
);

CREATE TABLE IF NOT EXISTS event_links (
  event_id    TEXT NOT NULL,
  source_type TEXT NOT NULL,             -- commit | blog | airc | guestbook
  source_id   TEXT NOT NULL,
  weight      REAL NOT NULL,
  confidence  REAL NOT NULL,
  link_reason TEXT NOT NULL,             -- constitution.6: reason 필수
  recorded_ts INTEGER NOT NULL,
  evidence_text TEXT,                    -- 소스 본문(FTS evidence 재구성용). 멱등 재빌드.
  PRIMARY KEY (event_id, source_type, source_id)   -- 멱등 upsert 키
);
CREATE INDEX IF NOT EXISTS idx_links_event  ON event_links(event_id);
CREATE INDEX IF NOT EXISTS idx_links_source ON event_links(source_type, source_id);

CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  id UNINDEXED,
  title,
  summary,
  evidence,
  tokenize = 'unicode61'
);

-- 콜렉터 진행 상태 (멱등 incremental 용)
CREATE TABLE IF NOT EXISTS collector_state (
  key   TEXT PRIMARY KEY,
  value TEXT
);
`;

function openDb(dbPath = DEFAULT_DB) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  return db;
}

function initSchema(db) {
  db.exec(SCHEMA);
  // 멱등 마이그레이션: 기존 DB에 evidence_text 없으면 추가
  try { db.exec('ALTER TABLE event_links ADD COLUMN evidence_text TEXT'); }
  catch { /* 이미 존재 */ }
}

// commit → event 1:1 upsert (Rule-001). 이벤트 불변: 이미 있으면 변경하지 않음.
// 반환: 'inserted' | 'exists'
function upsertEvent(db, evt) {
  const exists = db.prepare('SELECT 1 FROM events WHERE id = ?').get(evt.id);
  if (exists) return 'exists';
  db.prepare(`INSERT INTO events
      (id, title, summary, event_ts, recorded_ts, origin_type, repo, author)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(evt.id, evt.title, evt.summary ?? '', evt.event_ts, evt.recorded_ts,
         evt.origin_type ?? 'commit', evt.repo ?? null, evt.author ?? null);
  reindexFts(db, evt.id, { title: evt.title, summary: evt.summary ?? '', evidence: '' });
  return 'inserted';
}

// 이벤트 1행 FTS 재색인 (이벤트 불변이므로 delete+insert). evidence는 누적 텍스트.
function reindexFts(db, id, { title, summary, evidence }) {
  db.prepare('DELETE FROM events_fts WHERE id = ?').run(id);
  db.prepare('INSERT INTO events_fts (id, title, summary, evidence) VALUES (?, ?, ?, ?)')
    .run(id, title ?? '', summary ?? '', evidence ?? '');
}

// 증거 링크 멱등 upsert (constitution.6: link_reason 필수)
function upsertLink(db, link) {
  if (!link.link_reason) throw new Error('link_reason 필수 (constitution.6)');
  db.prepare(`INSERT INTO event_links
      (event_id, source_type, source_id, weight, confidence, link_reason, recorded_ts, evidence_text)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(event_id, source_type, source_id) DO UPDATE SET
        weight=excluded.weight, confidence=excluded.confidence,
        link_reason=excluded.link_reason, evidence_text=excluded.evidence_text`)
    .run(link.event_id, link.source_type, link.source_id,
         link.weight, link.confidence, link.link_reason, link.recorded_ts,
         link.evidence_text ?? null);
}

// 이벤트의 FTS evidence를 모든 링크의 evidence_text로 결정론적 재구성(멱등).
// 이벤트는 불변(title/summary 고정) — evidence만 링크 증거로 갱신.
function rebuildEvidence(db, eventId) {
  const ev = db.prepare('SELECT title, summary FROM events WHERE id = ?').get(eventId);
  if (!ev) return;
  const rows = db.prepare(
    `SELECT evidence_text FROM event_links
     WHERE event_id = ? AND evidence_text IS NOT NULL AND evidence_text <> ''`).all(eventId);
  const evidence = rows.map((r) => r.evidence_text).join('\n');
  reindexFts(db, eventId, { title: ev.title, summary: ev.summary ?? '', evidence });
}

// 해시 토큰(7~40 hex) 프리픽스로 매칭되는 event id 목록 반환. PK 인덱스 prefix 사용.
function matchEventsByHash(db, token) {
  const t = token.toLowerCase();
  return db.prepare('SELECT id FROM events WHERE id LIKE ? LIMIT 5').all(t + '%').map((r) => r.id);
}

function getState(db, key) {
  const r = db.prepare('SELECT value FROM collector_state WHERE key = ?').get(key);
  return r ? r.value : null;
}
function setState(db, key, value) {
  db.prepare(`INSERT INTO collector_state (key, value) VALUES (?, ?)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, String(value));
}

// 검색: FTS5 MATCH → 이벤트 + 링크 + confidence(=max link.confidence, 베이스 1.0) 내림차순
function searchEvents(db, q, limit = 20) {
  // bm25 상위 풀을 넉넉히 가져온 뒤 재구성 신뢰도(confidence)로 재랭킹 → limit.
  // (SQL에서 먼저 limit 하면 evidence로만 매칭된 링크 이벤트가 풀에서 탈락하므로.)
  const pool = Math.max(limit * 20, 300);
  const rows = db.prepare(`
    SELECT e.id, e.title, e.summary, e.event_ts, e.recorded_ts, e.repo, e.author,
           bm25(events_fts) AS rank
    FROM events_fts
    JOIN events e ON e.id = events_fts.id
    WHERE events_fts MATCH ?
    ORDER BY rank
    LIMIT ?`).all(q, pool);

  const linkStmt = db.prepare(
    'SELECT source_type, source_id, weight, confidence, link_reason FROM event_links WHERE event_id = ?');

  const iso = (s) => (s ? new Date(s * 1000).toISOString().slice(0, 10) : null);
  return rows.map((e) => {
    const links = linkStmt.all(e.id);
    // confidence = 재구성된 컨텍스트의 신뢰도 = max(link.confidence).
    // 링크(증거) 없는 맨 commit-event 는 0 — 사건은 확실히 존재하나 복원된 맥락은 없음.
    const confidence = links.reduce((m, l) => Math.max(m, l.confidence), 0.0);
    return {
      event: `event:${e.id}`,
      title: e.title,
      repo: e.repo,
      author: e.author,
      confidence: Math.round(confidence * 100) / 100,
      timeline: { event_ts: iso(e.event_ts), recorded_ts: iso(e.recorded_ts) },
      links: links.map((l) => ({ ref: `${l.source_type}:${l.source_id}`, reason: l.link_reason, confidence: l.confidence })),
      reasons: [...new Set(links.map((l) => l.link_reason))],
      _rank: e.rank,
    };
  }).sort((a, b) => b.confidence - a.confidence
        || b.links.length - a.links.length
        || a._rank - b._rank)
    .slice(0, limit)
    .map(({ _rank, ...rest }) => rest);
}

module.exports = {
  DEFAULT_DB, openDb, initSchema,
  upsertEvent, reindexFts, upsertLink, rebuildEvidence, matchEventsByHash,
  getState, setState, searchEvents,
};
