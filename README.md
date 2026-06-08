# fre-memory v0.1

이벤트 중심 메모리 레이어. **commit = event (1:1, Rule-001)**. 검색 시 문서가 아니라
사건(event)을 confidence 내림차순으로 복원한다. 설계 권위 문서는 `SPEC.airc`.

> Search-MCP(search-hub)는 **문서를 찾고**, fre-memory는 **컨텍스트를 재구성한다.**
> fre-memory는 역사를 창작하지 않는다 — commit 이력이 진실의 원천.

## 원칙 (SPEC.airc constitution)
- 결정론(deterministic)·재현가능(reproducible)·멱등(idempotent)
- 클러스터링/이벤트 생성/AI 그룹핑/시맨틱 집계 **없음** (v0.1)
- 이벤트는 불변(never-rewrite). 링크는 증거 부착일 뿐 병합이 아님
- `link_reason` 없는 링크 등록 금지 (미래 품질 튜닝 근거)

## 런타임
- `node:sqlite` 내장 (FTS5 + bm25 검증됨). **외부 의존성 0개.**
- DB: `data/fre-memory.db`

## ⚠️ Gogs API 한계 (2026-06-08 실측)
이 Gogs 서버의 REST API는 commit 전수 수집에 **부적합**:
- `/api/v1/user/repos` — `page`/`limit` **무시**, 매번 607개 전부 반환
- `/api/v1/repos/:owner/:repo/commits` — `page`/`limit`/`sha` **모두 무시**, 기본 브랜치 **최신 30개만** 반환
- partial clone(`--filter=blob:none`) — 서버 미지원("filtering not recognized")

→ 전체 이력의 권위 소스는 **git 뿐**. 콜렉터는 **bare clone → `git log --all` → 삭제** 순환으로
   디스크 피크를 repo 1개분(~수십~150MB)으로 제한하고, `collector_state(repo_done:*)`로 재개한다.

## 사용
```bash
# 커밋 수집 (재개 가능, 멱등)
node src/collect-commits.js                 # 전 repo crawl
node src/collect-commits.js --limit-repos 3 # 검증용 N개
node src/collect-commits.js --repo kim/foo  # 특정 repo

# 검색 (event 목록, confidence 내림차순)
node src/search.js "TLS" [limit]
```

## 스키마 (요약)
- `events(id PK=commit hash, title, summary, event_ts, recorded_ts, origin_type, repo, author)`
- `event_links(event_id, source_type, source_id, weight, confidence, link_reason, UNIQUE 3-key)`
- `events_fts(id UNINDEXED, title, summary, evidence)` FTS5 — evidence는 blog/airc 콜렉터가 누적

## 로드맵
- [x] task-001 Gogs Commit Collector (commit→event 1:1)
- [ ] task-002 Blog Collector (명시 commit 참조 > blog번호 > date proximity)
- [ ] task-003 AIRC Collector (명시 handoff > commit 참조 > date proximity)
- [ ] task-004 Search API (FTS5 → event + links + confidence + reasons)

v0.2: guestbook·work logger·event_groups / v0.3: 임베딩·시맨틱 검색
