'use strict';
// fre-memory v0.1 — 검색 CLI / 사건 복원 뷰 (task-004)
// q → event 목록 (confidence 내림차순). 집계 클러스터 반환 안 함 (Rule-001).
//
// 사용:
//   node src/search.js "TLS"            # 사람용 사건 복원 뷰
//   node src/search.js "TLS" 6 --json   # JSON

const db = require('./db');

function main() {
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');
  const rest = argv.filter((a) => a !== '--json');
  const q = rest[0];
  const limit = parseInt(rest[1], 10) || 10;
  if (!q) { console.error('사용: node src/search.js "<query>" [limit] [--json]'); process.exit(2); }

  const database = db.openDb();
  db.initSchema(database);
  const results = db.searchEvents(database, q, limit);
  database.close();

  if (json) { console.log(JSON.stringify({ q, total: results.length, events: results }, null, 2)); return; }

  // 사람용 사건 복원 뷰
  console.log(`\n🔎 "${q}" → ${results.length}개 사건 복원\n${'─'.repeat(60)}`);
  results.forEach((e, i) => {
    const conf = e.confidence === 0 ? '—(맥락없음)' : e.confidence.toFixed(2);
    console.log(`\n[${i + 1}] ${e.event.slice(0, 20)}…  confidence ${conf}`);
    console.log(`    ${e.title}`);
    console.log(`    repo ${e.repo} · ${e.author} · ${e.timeline.event_ts}`);
    if (e.links.length === 0) {
      console.log('    └─ (연결된 blog/airc 증거 없음 — 맨 commit 사건)');
    } else {
      const byType = {};
      for (const l of e.links) (byType[l.ref.split(':')[0]] ||= []).push(l);
      for (const [type, ls] of Object.entries(byType)) {
        const reasons = [...new Set(ls.map((l) => l.reason))].join(',');
        console.log(`    ├─ ${type}: ${ls.length}건 (${reasons}) conf ${Math.max(...ls.map((l) => l.confidence))}`);
        ls.slice(0, 3).forEach((l) => console.log(`    │    ${l.ref}`));
      }
    }
  });
  console.log('');
}

main();
