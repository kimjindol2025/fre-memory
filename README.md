# fre-memory v0.1

이벤트 중심 메모리 레이어 — **commit=event 1:1**, 검색어→사건 복원.

## 철학

```
일반 DB:  row = 데이터
fre-memory: event = 기억 단위 (ts + content + keywords)
```

세션이 끊겨도 `recall "키워드"` 하면 과거 사건이 복원됩니다.

## API

| 메서드 | 경로 | 설명 |
|--------|------|------|
| `POST` | `/commit` | 이벤트 저장 |
| `GET`  | `/recall?q=키워드` | 검색어로 사건 복원 |
| `GET`  | `/recent?limit=20` | 최근 이벤트 |
| `GET`  | `/stats` | 통계 |
| `DELETE` | `/events/:id` | 삭제 |
| `GET`  | `/health` | 헬스체크 |

## 사용법

```bash
# 이벤트 저장 (commit)
curl -X POST http://localhost:40070/commit \
  -H "Content-Type: application/json" \
  -d '{"content": "FreeLang TLS 통합 완료. server-start {:tls {:cert :key}} 패턴", "source": "claude", "session_id": "2026-06-08"}'

# 검색어로 복원 (recall)
curl "http://localhost:40070/recall?q=TLS"

# 최근 20개
curl "http://localhost:40070/recent"
```

## 실행

```bash
node /home/kimjin/freelang-v11/bootstrap.js run server.fl
```

## 스키마

```sql
events (
  id         BIGINT AUTO_INCREMENT PRIMARY KEY,
  ts         BIGINT,        -- Unix ms 타임스탬프
  content    TEXT,          -- 사건 본문
  keywords   TEXT,          -- 자동 추출 (콤마 구분)
  source     VARCHAR(100),  -- 출처 (claude / manual / system)
  session_id VARCHAR(100),  -- 세션 ID
  created_at DATETIME
)
```
