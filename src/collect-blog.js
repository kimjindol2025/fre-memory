'use strict';
// fre-memory v0.1 — task-002 Blog Collector
// 자동 링크 우선순위 (SPEC): 명시 commit 해시 참조 > date proximity.
//   - 명시 해시: blog 본문이 commit 해시(7~40 hex) 인용 → event 링크 (weight 1.0, conf 1.0)
//                + evidence_text 제공(FTS evidence 색인 → "search TLS" 가 blog 본문으로도 event 복원)
//   - date proximity: 해당 blog에 명시 링크가 하나도 없을 때만, ±1일 내 event 최대 3개
//                     (weight 0.5, conf 0.5). evidence_text 미제공 → FTS 정밀도 오염 방지.
// 멱등: upsertLink ON CONFLICT + rebuildEvidence 결정론 재구성.
//
// 사용: node src/collect-blog.js [--limit N]

const https = require('node:https');
const db = require('./db');

const BLOG_HOST = 'blog.dclub.kr';
const DAY = 86400;

function getJson(host, path) {
  return new Promise((resolve, reject) => {
    const req = https.get({ hostname: host, path, headers: { 'User-Agent': 'fre-memory/0.1' } },
      (res) => { let d = ''; res.on('data', (c) => (d += c));
        res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } }); });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('blog timeout ' + path)));
  });
}

async function fetchAllBlogs() {
  // blog API: page 파라미터는 무시되고, offset 은 동작(2026-06-08 실측). total≈1014.
  const out = [];
  const seen = new Set();
  const STEP = 500;
  for (let offset = 0; offset <= 100000; offset += STEP) {
    const j = await getJson(BLOG_HOST, `/api/posts?offset=${offset}&limit=${STEP}`);
    const posts = j.posts || j.data || [];
    if (!posts.length) break;
    let fresh = 0;
    for (const p of posts) { if (!seen.has(p.id)) { seen.add(p.id); out.push(p); fresh++; } }
    if (fresh === 0) break;               // 안전장치(중복만 반환 → 종료)
    if (posts.length < STEP) break;
  }
  return out;
}

// 본문에서 hex 토큰(7~40, 순수 10진수 제외) 추출. 순수 숫자는 해시 오탐 위험 → 제외.
function extractHashes(text) {
  const m = text.match(/\b[0-9a-fA-F]{7,40}\b/g) || [];
  const set = new Set();
  for (const t of m) { const lt = t.toLowerCase(); if (!/^[0-9]+$/.test(lt)) set.add(lt); }
  return [...set];
}

function tsOf(dateStr) {
  const t = Date.parse(dateStr);
  return Number.isNaN(t) ? null : Math.floor(t / 1000);
}

function clip(s, n) { return (s || '').slice(0, n); }

async function main() {
  const args = process.argv.slice(2);
  const li = args.indexOf('--limit');
  const limit = li !== -1 ? parseInt(args[li + 1], 10) : Infinity;

  const recordedTs = Math.floor(Date.now() / 1000);
  const database = db.openDb();
  db.initSchema(database);

  console.log('[collect-blog] blog 수집 중...');
  let blogs = await fetchAllBlogs();
  console.log(`[collect-blog] blog ${blogs.length}개`);
  if (Number.isFinite(limit)) blogs = blogs.slice(0, limit);

  const affected = new Set();
  let explicitLinks = 0, proxLinks = 0, blogsWithExplicit = 0;

  for (const b of blogs) {
    const id = String(b.id);
    const title = b.title || '';
    const content = b.content || '';
    const evidence = clip(title + '\n' + content.replace(/```[\s\S]*?```/g, ' '), 4000);
    const hashes = extractHashes(title + '\n' + content);

    const linkedEvents = new Set();
    for (const h of hashes) {
      const evs = db.matchEventsByHash(database, h);
      if (evs.length === 0 || evs.length > 2) continue;   // 모호 프리픽스(>2) 제외
      const conf = evs.length === 1 ? 1.0 : 0.9;
      for (const ev of evs) {
        db.upsertLink(database, {
          event_id: ev, source_type: 'blog', source_id: id,
          weight: 1.0, confidence: conf, link_reason: 'blog_commit_hash',
          recorded_ts: recordedTs, evidence_text: evidence,
        });
        linkedEvents.add(ev); affected.add(ev); explicitLinks++;
      }
    }

    if (linkedEvents.size > 0) { blogsWithExplicit++; continue; }

    // date proximity 폴백 (명시 링크 0건일 때만)
    const bts = tsOf(b.createdAt);
    if (bts == null) continue;
    const near = database.prepare(
      `SELECT id FROM events WHERE event_ts BETWEEN ? AND ?
       ORDER BY ABS(event_ts - ?) LIMIT 3`).all(bts - DAY, bts + DAY, bts);
    for (const r of near) {
      db.upsertLink(database, {
        event_id: r.id, source_type: 'blog', source_id: id,
        weight: 0.5, confidence: 0.5, link_reason: 'date_proximity_1d',
        recorded_ts: recordedTs, evidence_text: null,   // FTS 미오염
      });
      proxLinks++;
    }
  }

  for (const ev of affected) db.rebuildEvidence(database, ev);
  db.setState(database, 'blog_last_run', String(recordedTs));
  database.close();
  console.log('---');
  console.log(`[collect-blog] 명시해시 링크 ${explicitLinks} (blog ${blogsWithExplicit}개), 근접 링크 ${proxLinks}, evidence 재구성 event ${affected.size}`);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
