#!/bin/bash
# A5 scratch drill: each feature's switch against the real image. Its own
# network, Postgres, Redis and TEI (production's image digest and model
# revision). Nothing in the production stack is touched. Answers use
# production's AI settings from the env file, except in the outage step, where
# the answer endpoints point at a closed loopback port. Prints names, counts,
# booleans and seconds only.
set -u
TEI_IMG=ghcr.io/huggingface/text-embeddings-inference:cpu-1.10.1@sha256:65757d88b73e0a897d63716e4069116e90789b3dd7524dab420133f175e3718f
TEI_REV=d128750597153bb5987e10b1c3493a34e5a4502a
NET=agrent-a5; DB=agrent-a5-db; RD=agrent-a5-redis; TEI=agrent-a5-tei
D=/tmp/agrent-a5
cleanup() {
  sudo docker unpause "$TEI" >/dev/null 2>&1
  sudo docker rm -f "$DB" "$RD" "$TEI" >/dev/null 2>&1
  sudo docker network rm "$NET" >/dev/null 2>&1
  sudo rm -rf "$D"
  echo "cleanup: containers=$(sudo docker ps -a --format '{{.Names}}' | grep -c agrent-a5) networks=$(sudo docker network ls --format '{{.Name}}' | grep -c agrent-a5) dir=$(test -e "$D" && echo present || echo gone)"
}
trap cleanup EXIT
now() { date +%s; }

IMG=$(sudo docker inspect agrent-app --format '{{.Image}}')
echo "app image: production's running image ($(echo "$IMG" | cut -c1-19))"
sudo docker pull -q "$TEI_IMG" >/dev/null && echo "tei image pulled"
mkdir -p "$D" && tar -xzf /tmp/a5.tgz -C "$D" && rm -f /tmp/a5.tgz && echo "runner files: $(ls "$D" | wc -l)"
PW=$(openssl rand -hex 16); RPW=$(openssl rand -hex 16)
DBURL="postgresql://postgres:${PW}@${DB}:5432/evaldb"
sudo docker network create "$NET" >/dev/null
sudo docker run -d --name "$DB" --network "$NET" --memory 1g -v /opt/agrent/deploy/init-roles.sh:/docker-entrypoint-initdb.d/01-init-roles.sh:ro -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD="$PW" -e POSTGRES_DB=evaldb agrent-db:local >/dev/null
sudo docker run -d --name "$RD" --network "$NET" --memory 128m redis:7-alpine redis-server --requirepass "$RPW" >/dev/null
sudo docker run -d --name "$TEI" --network "$NET" --memory 2g --cpus 1 "$TEI_IMG" --model-id intfloat/multilingual-e5-base --revision "$TEI_REV" >/dev/null
for i in $(seq 60); do sudo docker exec "$DB" pg_isready -h 127.0.0.1 -U postgres -d evaldb >/dev/null 2>&1 && break; sleep 2; done
echo "db ready: $(sudo docker exec "$DB" pg_isready -h 127.0.0.1 -U postgres -d evaldb >/dev/null 2>&1 && echo yes || echo no)"
t=$(now); for i in $(seq 120); do sudo docker logs "$TEI" 2>&1 | grep -q "Ready" && break; sleep 5; done
echo "tei ready: $(sudo docker logs "$TEI" 2>&1 | grep -c Ready) after $(( $(now) - t ))s"

# $1: command; any further args are extra `-e` pairs for this run only.
run() {
  local cmd="$1"; shift
  local extra=(); for kv in "$@"; do extra+=(-e "$kv"); done
  sudo docker run --rm --network "$NET" --env-file /opt/agrent/.env \
    -e DATABASE_URL="$DBURL" -e DIRECT_DATABASE_URL="$DBURL" -e REDIS_URL="redis://:${RPW}@${RD}:6379" -e REDIS_CACHE_URL= \
    -e RATE_LIMIT_ENABLED=0 \
    -e AI_EMBED_BACKEND=tei -e AI_EMBED_BASE_URL="http://${TEI}:80/v1" -e AI_EMBED_API_KEY=tei \
    -e AI_EMBED_MODEL=intfloat/multilingual-e5-base -e "AI_EMBED_QUERY_PREFIX=query: " -e "AI_EMBED_PASSAGE_PREFIX=passage: " \
    -e SENTRY_DSN= -e NEXT_PUBLIC_SENTRY_DSN= -e OTEL_EXPORTER_OTLP_ENDPOINT= \
    "${extra[@]}" \
    -v "$D":/app/.grade:ro --entrypoint sh "$IMG" -c "$cmd" </dev/null
}
host=$(run 'node -e "console.log(new URL(process.env.DATABASE_URL).hostname)"' 2>/dev/null | tail -1)
echo "database host in container: $host"
[ "$host" = "$DB" ] || { echo "ABORT: database host is not the scratch one"; exit 1; }
ehost=$(run 'node -e "console.log(new URL(process.env.AI_EMBED_BASE_URL).hostname)"' 2>/dev/null | tail -1)
echo "embedding host in container: $ehost"
[ "$ehost" = "$TEI" ] || { echo "ABORT: embedding host is not the scratch one"; exit 1; }

run './node_modules/.bin/prisma migrate deploy --schema=./prisma/schema >/tmp/m.log 2>&1 && echo migrated || { echo MIGRATE_FAILED; tail -3 /tmp/m.log | sed -E "s#postgres(ql)?://[^ ]*#<url>#g"; }'
t=$(now); run 'node dist/seed.mjs corpus 2>&1 | tail -1 | sed -E "s/[A-Za-z0-9+\/=]{40,}/<redacted>/g"' >/dev/null; echo "seed seconds=$(( $(now) - t ))"
echo "chunks (total|unembedded): $(sudo docker exec "$DB" psql -U postgres -d evaldb -tAc 'SELECT count(*), count(*) FILTER (WHERE embedding IS NULL) FROM "KnowledgeChunk"')"

# One drill step. Prints the step's JSON line and how many log lines of each kind it wrote.
step() {
  local label="$1"; shift
  local cmd="$1"; shift
  local out; out=$(run "$cmd" "$@" 2>&1)
  echo "-- $label"
  printf '%s\n' "$out" | grep -E '^\{"(step|failed)'
  echo "   logs: keyword-only-note=$(printf '%s\n' "$out" | grep -c 'keyword-only flag on') embed-fallback=$(printf '%s\n' "$out" | grep -c 'degrading to keyword-only') unconfigured-note=$(printf '%s\n' "$out" | grep -c 'embeddings not configured') audit-lost=$(printf '%s\n' "$out" | grep -c 'audit.write_failed')"
}
tei() { run 'node /app/.grade/drill.mjs tei' 2>/dev/null | grep -o '"teiRequests":[0-9.e+null]*'; }
# Query embeddings and answers are cached in Redis; flush the scratch one so a step cannot be served from cache.
flush() { sudo docker exec "$RD" redis-cli -a "$RPW" --no-auth-warning FLUSHALL >/dev/null && echo "scratch redis flushed"; }

step "setup: drill tenant and user" 'node /app/.grade/drill.mjs setup'
step "advisor routing on (production state)" 'node /app/.grade/drill.mjs flag ai.advisor-routing on'
echo "tei before baseline: $(tei)"
step "1 baseline, hybrid: retrieve" 'node /app/.grade/drill.mjs retrieve'
echo "tei after baseline: $(tei)"
step "keyword-only flag ON" 'node /app/.grade/drill.mjs flag ai.keyword-only-retrieval on'
step "2 keyword-only flag: retrieve" 'node /app/.grade/drill.mjs retrieve'
echo "tei after flag on: $(tei)"
step "keyword-only flag OFF" 'node /app/.grade/drill.mjs flag ai.keyword-only-retrieval off'
flush
step "3 flag off again: retrieve" 'node /app/.grade/drill.mjs retrieve'
echo "tei after flag off: $(tei)"
flush
sudo docker pause "$TEI" >/dev/null && echo "tei paused"
flush
step "4 tei paused: retrieve" 'node /app/.grade/drill.mjs retrieve'
sudo docker unpause "$TEI" >/dev/null && echo "tei unpaused"
step "5a advisor routing on: answer" 'node /app/.grade/drill.mjs answer'
step "advisor routing OFF" 'node /app/.grade/drill.mjs flag ai.advisor-routing off'
flush
step "5b advisor routing off: answer" 'node /app/.grade/drill.mjs answer'
step "advisor routing ON again" 'node /app/.grade/drill.mjs flag ai.advisor-routing on'
flush
step "6 answer model unreachable: answer" 'node /app/.grade/drill.mjs answer' ANTHROPIC_BASE_URL=http://127.0.0.1:9 AI_BASE_URL=http://127.0.0.1:9/v1
echo "advisory audit rows in scratch db: $(sudo docker exec "$DB" psql -U postgres -d evaldb -tAc "SELECT action || '=' || count(*) FROM \"AuditLog\" WHERE action LIKE 'AI_ADVISORY_%' GROUP BY action" | tr '\n' ' ')"
echo "tei container mem: $(sudo docker stats --no-stream --format '{{.MemUsage}}' "$TEI")"
echo "production tei: $(sudo docker inspect agrent-tei --format '{{.State.Status}} health={{.State.Health.Status}} restarts={{.RestartCount}} oom={{.State.OOMKilled}}')"
echo "readyz: $(curl -s -o /dev/null -w '%{http_code}' https://app.agrent.bg/api/readyz)"
