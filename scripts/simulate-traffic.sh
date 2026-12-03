#!/bin/bash
# Steady, healthy traffic for JWT Pizza. Runs until stopped. Requires curl and jq.
#
#   ./scripts/simulate-traffic.sh <host> [sleep seconds, default 10]
#   ./scripts/simulate-traffic.sh <host> --trip-alerts
#
# Every order here should succeed, so any failure is worth a page. --trip-alerts sends 6 orders of
# 21 pizzas (the factory rejects more than 20) to test the alerts, then exits.
#
# Run for a day on a Mac (plugged in, lid OPEN; caffeinate does not survive a closed lid):
#   nohup caffeinate -is ./scripts/simulate-traffic.sh https://pizza-service.kalokjo.click >/dev/null 2>&1 &
#   tail -f ~/jwt-pizza-traffic.log          # watch it
#   pkill -f simulate-traffic.sh             # stop it
# AWS CloudShell is not an option: it ends sessions after 20-30 idle minutes.

host=${1%/}
if [ -z "$host" ]; then
  echo "Usage: $0 <host> [sleep seconds | --trip-alerts]"
  exit 1
fi
pause=${2:-10}
LOG_FILE=${LOG_FILE:-$HOME/jwt-pizza-traffic.log}
EMAIL=${DINER_EMAIL:-d@jwt.com}
PASSWORD=${DINER_PASSWORD:-diner}
json='Content-Type: application/json'

log() {
  echo "$(TZ=America/Denver date '+%Y-%m-%d %H:%M:%S %Z') $*" | tee -a "$LOG_FILE"
}

# request <label> <curl args...>: sets $body, logs status and time.
# Full body is logged for 5xx, for no response (000), and when the service returns a chaos link.
request() {
  local label=$1 out status
  shift
  out=$(curl -s --max-time 60 -w '\n%{http_code} %{time_total}s' "$@")
  status=${out##*$'\n'}
  body=${out%$'\n'*}
  log "$label $status"
  case "$status" in
    5* | 000*) log "  BODY: $body" ;;
    *) if [ -n "$(jq -r '.followLinkToEndChaos? // empty' <<<"$body" 2>/dev/null)" ]; then log "  BODY: $body"; fi ;;
  esac
}

login() {
  request "login" -X PUT "$host/api/auth" -H "$json" -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}"
  token=$(jq -r '.token // empty' <<<"$body" 2>/dev/null)
}

order() {
  local items
  items=$(jq -nc --argjson n "$1" '[range($n)] | map({menuId: 1, description: "Veggie", price: 0.0038})')
  request "order x$1" -X POST "$host/api/order" -H "$json" -H "Authorization: Bearer $token" \
    -d "{\"franchiseId\":1,\"storeId\":1,\"items\":$items}"
}

if [ "$pause" = "--trip-alerts" ]; then
  login
  for _ in 1 2 3 4 5 6; do order 21 & done
  wait
  request "logout" -X DELETE "$host/api/auth" -H "Authorization: Bearer $token"
  exit 0
fi

trap 'log "stopped"; exit 0' INT TERM
log "started against $host, sleep ${pause}s"
i=0
while true; do
  i=$((i + 1))
  request "menu" "$host/api/order/menu"
  login
  if [ -n "$token" ]; then
    order $((RANDOM % 3 + 1))
    if [ $((i % 20)) -eq 0 ]; then order 20; fi
    sleep "$pause"
    request "logout" -X DELETE "$host/api/auth" -H "Authorization: Bearer $token"
  fi
  if [ $((i % 5)) -eq 0 ]; then
    request "bad login" -X PUT "$host/api/auth" -H "$json" -d '{"email":"unknown@jwt.com","password":"bad"}'
  fi
  sleep "$pause"
done
