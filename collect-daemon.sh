#!/bin/bash
# fre-memory 증분 수집 데몬 — history-os task-001 (2026-07-13)
# 이 노드(PRoot)는 cron/systemd/pm2 부재 → dclub-tasks-v2 watchdog.sh 관례를 따른 상주 루프.
# 기동: nohup /root/kim/fre-memory/collect-daemon.sh >/dev/null 2>&1 &
# 중지: rm /root/kim/fre-memory/data/collect-daemon.pid (다음 사이클에 자기종료)
# 주의: pkill -f 자기자살 함정 — 이 스크립트를 pkill -f fre-memory 로 죽이지 말 것.

INTERVAL=86400   # 24h
DIR=/root/kim/fre-memory
PIDFILE=$DIR/data/collect-daemon.pid
LOG=$DIR/data/collect.log

# 중복 기동 방지
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
  echo "already running: $(cat "$PIDFILE")" >&2
  exit 1
fi
echo $$ > "$PIDFILE"

while true; do
  # PID 파일 삭제 = 종료 신호
  [ -f "$PIDFILE" ] || exit 0
  [ "$(cat "$PIDFILE")" = "$$" ] || exit 0

  echo "=== $(date -Iseconds) 증분 수집 시작 ===" >> "$LOG"
  cd "$DIR" && /usr/bin/env node src/collect-commits.js >> "$LOG" 2>&1
  echo "=== $(date -Iseconds) 종료 (exit $?) ===" >> "$LOG"

  # 로그 비대 방지 (최근 2000줄 유지)
  tail -n 2000 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"

  sleep "$INTERVAL"
done
