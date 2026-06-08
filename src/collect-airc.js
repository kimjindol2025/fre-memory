'use strict';
// fre-memory v0.1 — task-003 AIRC Collector
// AIRC 코퍼스(로컬): *.airc + *HANDOFF*.md (핸드오프/설계/규칙 문서).
// 자동 링크 우선순위 (SPEC): 명시 commit 참조 > date proximity.
//   - 명시 해시: 문서가 commit 해시 인용 → event 링크 (weight 1.0, conf 0.9) + evidence_text(FTS)
//   - date proximity: 명시 링크 0건일 때만 파일 mtime ±1일 내 event 최대 3개 (conf 0.5, FTS 미오염)
// 멱등: upsertLink ON CONFLICT + rebuildEvidence.
//
// 사용: node src/collect-airc.js [--root /root] [--limit N]

const fs = require('node:fs');
const path = require('node:path');
const db = require('./db');

const DAY = 86400;
const SKIP_DIR = new Set(['node_modules', '.git', 'data', 'mariadb_data', 'mariadb', '.cache', 'dist', 'build', 'fre-memory']);

function isAircDoc(name) {
  return name.endsWith('.airc') || (/handoff/i.test(name) && name.endsWith('.md'));
}

function walk(dir, depth, acc) {
  if (depth < 0) return;
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (e.name.startsWith('.') && e.name !== '.') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIR.has(e.name)) walk(full, depth - 1, acc); }
    else if (e.isFile() && isAircDoc(e.name)) acc.push(full);
  }
}

function extractHashes(text) {
  const m = text.match(/\b[0-9a-fA-F]{7,40}\b/g) || [];
  const set = new Set();
  for (const t of m) { const lt = t.toLowerCase(); if (!/^[0-9]+$/.test(lt)) set.add(lt); }
  return [...set];
}
function clip(s, n) { return (s || '').slice(0, n); }

async function main() {
  const args = process.argv.slice(2);
  const opt = (k, d) => { const i = args.indexOf(k); return i !== -1 ? args[i + 1] : d; };
  const root = opt('--root', '/root');
  const limit = opt('--limit') ? parseInt(opt('--limit'), 10) : Infinity;

  const recordedTs = Math.floor(Date.now() / 1000);
  const database = db.openDb();
  db.initSchema(database);

  const files = [];
  walk(root, 4, files);
  let docs = files;
  if (Number.isFinite(limit)) docs = docs.slice(0, limit);
  console.log(`[collect-airc] AIRC 문서 ${docs.length}개 (root=${root})`);

  const affected = new Set();
  let explicitLinks = 0, proxLinks = 0, docsWithExplicit = 0;

  for (const file of docs) {
    let content, mtimeSec;
    try {
      content = fs.readFileSync(file, 'utf8');
      mtimeSec = Math.floor(fs.statSync(file).mtimeMs / 1000);
    } catch { continue; }
    const srcId = path.relative('/', file);                 // 안정 식별자(절대경로 기준)
    const evidence = clip(path.basename(file) + '\n' + content.replace(/```[\s\S]*?```/g, ' '), 4000);

    const linked = new Set();
    for (const h of extractHashes(content)) {
      const evs = db.matchEventsByHash(database, h);
      if (evs.length === 0 || evs.length > 2) continue;
      const conf = evs.length === 1 ? 0.9 : 0.8;            // airc 명시참조 conf 0.9 (SPEC)
      for (const ev of evs) {
        db.upsertLink(database, {
          event_id: ev, source_type: 'airc', source_id: srcId,
          weight: 1.0, confidence: conf, link_reason: 'airc_commit_ref',
          recorded_ts: recordedTs, evidence_text: evidence,
        });
        linked.add(ev); affected.add(ev); explicitLinks++;
      }
    }

    if (linked.size > 0) { docsWithExplicit++; continue; }

    const near = database.prepare(
      `SELECT id FROM events WHERE event_ts BETWEEN ? AND ?
       ORDER BY ABS(event_ts - ?) LIMIT 3`).all(mtimeSec - DAY, mtimeSec + DAY, mtimeSec);
    for (const r of near) {
      db.upsertLink(database, {
        event_id: r.id, source_type: 'airc', source_id: srcId,
        weight: 0.5, confidence: 0.5, link_reason: 'date_proximity_1d',
        recorded_ts: recordedTs, evidence_text: null,
      });
      proxLinks++;
    }
  }

  for (const ev of affected) db.rebuildEvidence(database, ev);
  db.setState(database, 'airc_last_run', String(recordedTs));
  database.close();
  console.log('---');
  console.log(`[collect-airc] 명시참조 링크 ${explicitLinks} (문서 ${docsWithExplicit}개), 근접 링크 ${proxLinks}, evidence 재구성 event ${affected.size}`);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
