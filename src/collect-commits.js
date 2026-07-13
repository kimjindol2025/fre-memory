'use strict';
// fre-memory v0.1 — task-001 Gogs Commit Collector (git 기반)
// commit = event (Rule-001). 전 repo 전수 → 1:1 event upsert + FTS title/summary 색인.
//
// 왜 git인가: 이 Gogs API의 /commits 는 page·limit·sha 를 모두 무시하고
// 기본 브랜치 최신 30개만 반환한다(2026-06-08 실측). 전체 이력의 권위 소스는 git 뿐.
// partial clone(--filter)도 서버 미지원. → bare clone → git log → 삭제 순환(디스크 피크 ≈ repo 1개).
//
// 멱등: 동일 commit 은 PK로 무시.
// 증분(2026-07-13, history-os task-001): repo_done:<full> 마커(에폭초)와 Gogs updated_at 비교 —
//   마커 >= updated_unix 면 skip(변경 없음), 아니면 재크롤(PK dedup이 중복 흡수).
//   이전에는 마커 존재만으로 영구 skip → 1회성 전수 크롤러였음(6/11 완주 후 신규 커밋 수집 불가가 G1의 실원인).
//
// 사용:
//   node src/collect-commits.js                  # 전 repo 증분 crawl
//   node src/collect-commits.js --limit-repos 3  # 앞 N개만 (검증용)
//   node src/collect-commits.js --repo kim/foo   # 특정 repo 1개
//   node src/collect-commits.js --reset-repo kim/foo  # 해당 repo 강제 재수집

const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const db = require('./db');

const GOGS_HOST = 'gogs.dclub.kr';
const WORKDIR = path.join(os.tmpdir(), 'fremem-clones');
const US = '\x1f';  // unit separator (필드)
const RS = '\x1e';  // record separator (커밋)

function loadToken() {
  const txt = fs.readFileSync('/root/kim/.env', 'utf8');
  const m = txt.match(/GOGS_TOKEN=(\S+)/);
  if (!m) throw new Error('GOGS_TOKEN 없음 (/root/kim/.env)');
  return m[1];
}

// /user/repos 는 페이지네이션을 무시하고 전체(607)를 한 번에 반환 → 단일 호출.
function listRepos(token) {
  return new Promise((resolve, reject) => {
    const req = https.get({
      hostname: GOGS_HOST, path: '/api/v1/user/repos?limit=9999',
      headers: { Authorization: 'token ' + token, 'User-Agent': 'fre-memory/0.1' },
    }, (res) => {
      let d = ''; res.on('data', (c) => (d += c));
      res.on('end', () => {
        try {
          const j = JSON.parse(d);
          if (!Array.isArray(j)) return reject(new Error('repos 응답이 배열 아님'));
          resolve(j.map((r) => ({
            name: r.full_name,
            updatedUnix: Math.floor(Date.parse(r.updated_at || 0) / 1000) || 0,
          })));
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('listRepos timeout')));
  });
}

function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* noop */ } }

// bare clone → git log 파싱 → event upsert. 반환 {inserted, existing, total}
function collectRepo(database, token, fullName, recordedTs) {
  const dir = path.join(WORKDIR, fullName.replace(/[^\w.-]/g, '_') + '.git');
  rmrf(dir);
  const url = `https://${token}@${GOGS_HOST}/${fullName}.git`;
  let inserted = 0, existing = 0, total = 0;
  try {
    execFileSync('git', ['clone', '--bare', '--quiet', url, dir],
      { stdio: ['ignore', 'ignore', 'pipe'], timeout: 900000 });

    const fmt = ['%H', '%ct', '%an', '%s', '%b'].join(US) + RS;
    const out = execFileSync('git',
      ['-C', dir, 'log', '--all', `--pretty=format:${fmt}`],
      { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, timeout: 600000 });

    for (const rec of out.split(RS)) {
      const r = rec.replace(/^\n+/, '');
      if (!r.trim()) continue;
      const f = r.split(US);
      const sha = (f[0] || '').trim();
      if (sha.length < 7) continue;
      total++;
      const res = db.upsertEvent(database, {
        id: sha,
        title: (f[3] || '(no subject)').trim() || '(no subject)',
        summary: (f[4] || '').trim(),
        event_ts: parseInt(f[1], 10) || 0,
        recorded_ts: recordedTs,
        origin_type: 'commit',
        repo: fullName,
        author: (f[2] || '').trim() || null,
      });
      if (res === 'inserted') inserted++; else existing++;
    }
  } finally {
    rmrf(dir);
  }
  return { inserted, existing, total };
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(k); return i !== -1 ? args[i + 1] : null; };
  const limitRepos = opt('--limit-repos') ? parseInt(opt('--limit-repos'), 10) : Infinity;
  const onlyRepo = opt('--repo');
  const resetRepo = opt('--reset-repo');

  const recordedTs = Math.floor(Date.now() / 1000);
  const token = loadToken();
  fs.mkdirSync(WORKDIR, { recursive: true });
  const database = db.openDb();
  db.initSchema(database);

  if (resetRepo) { db.setState(database, 'repo_done:' + resetRepo, ''); console.log('reset', resetRepo); }

  let repos;
  if (onlyRepo) {
    repos = [{ name: onlyRepo, updatedUnix: Infinity }]; // 지정 repo는 항상 크롤
  } else {
    console.log('[collect-commits] repo 열거 중...');
    repos = await listRepos(token);
    console.log(`[collect-commits] 접근 가능 repo: ${repos.length}개`);
    if (Number.isFinite(limitRepos)) repos = repos.slice(0, limitRepos);
  }

  let totInserted = 0, totExisting = 0, done = 0, skipped = 0, errs = 0;
  for (let i = 0; i < repos.length; i++) {
    const { name, updatedUnix } = repos[i];
    const marker = db.getState(database, 'repo_done:' + name);
    if (marker && Number(marker) >= updatedUnix) {
      skipped++;
      continue;
    }
    try {
      const r = collectRepo(database, token, name, recordedTs);
      db.setState(database, 'repo_done:' + name, String(recordedTs));
      totInserted += r.inserted; totExisting += r.existing; done++;
      console.log(`[${i + 1}/${repos.length}] ${name}: +${r.inserted} (기존 ${r.existing}, 총 ${r.total})`);
    } catch (e) {
      errs++;
      console.log(`[${i + 1}/${repos.length}] ${name}: ERROR ${String(e.message).slice(0, 120)}`);
    }
    // gogs(73) 보호 스로틀 — 2026-07-13 대량 크롤 직후 73 무응답 사고. 클론 사이 간격 강제.
    await new Promise((res) => setTimeout(res, parseInt(process.env.CRAWL_THROTTLE_MS || '5000', 10)));
  }

  const total = database.prepare('SELECT COUNT(*) AS n FROM events').get().n;
  db.setState(database, 'commits_last_run', String(recordedTs));
  database.close();
  console.log('---');
  console.log(`[collect-commits] 완료. 신규 ${totInserted} / 기존 ${totExisting} / repo완료 ${done} / skip ${skipped} / 오류 ${errs}`);
  console.log(`[collect-commits] events 총계: ${total}`);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
