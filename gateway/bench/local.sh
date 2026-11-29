#!/usr/bin/env bash
# Everything run.sh leaves to its caller, for a loopback Postgres that is EMPTY and disposable (a lab or CI database,
# never a shared one): migrates and seeds it, starts TypeScript on Node and the Rust server (each twice: straight to
# Postgres, and through pgcount for the round-trip count), runs run.sh, then prints each server's CPU and memory.
# Run from the repository root with api/ dependencies installed:
#   DATABASE_URL=postgres://... NIGHTMAIL_API_BIN=/path/nightmail-api BENCH=/path/nightmail-bench bash gateway/bench/local.sh
# Tunables besides run.sh's: SYNC_COMMIT (on), RUST_POOL (10, the Node server's pool size), EMAILS.
set -u
ROOT=$PWD
: "${DATABASE_URL:?an empty, disposable Postgres on loopback}" "${NIGHTMAIL_API_BIN:?}" "${BENCH:?}"
case $DATABASE_URL in *@127.0.0.1:*|*@localhost:*) ;; *) echo "local.sh: DATABASE_URL must be on loopback" >&2; exit 2 ;; esac
PGHOSTPORT=$(echo "$DATABASE_URL" | sed -E 's#^[a-z]+://[^@]*@([^/]+)/.*#\1#')
echo "postgres at $PGHOSTPORT; $(nproc) cpus; $(uname -r); node $(node --version)"
DB=$(psql "$DATABASE_URL" -XAtc "SELECT current_database()")
psql "$DATABASE_URL" -Xqc "ALTER DATABASE \"$DB\" SET jit = off" -c "ALTER DATABASE \"$DB\" SET synchronous_commit = ${SYNC_COMMIT:-on}" -c "SELECT version()" -At | head -1
echo "synchronous_commit=${SYNC_COMMIT:-on} rust pool=${RUST_POOL:-10}"
export NIGHTMAIL_DB_POOL=${RUST_POOL:-10}
export HOST=127.0.0.1 AUTH_ALLOWED_SUBJECTS=acceptance-operator ACCOUNT_REQUIRED_ACR=urn:anomaly:acr:google ACCOUNT_CLIENT_ID=fixture ACCOUNT_CLIENT_PRIVATE_KEY=unused-by-session-fixture
export BANE_ROOT_SECRET=$(openssl rand -hex 36) ENABLE_LIVE_SES=false AWS_EC2_METADATA_DISABLED=true WEBHOOK_ALLOWED_HOSTS=example.com
export S3_ACCESS_KEY_ID=S3RVER S3_SECRET_ACCESS_KEY=S3RVER S3_BUCKET=fixture S3_ENDPOINT=http://127.0.0.1:9 SIMULATED_SES_LATENCY_MS=0 SIMULATED_SES_DELIVERY_DELAY_MS=0
export NIGHTMAIL_HYGIENE_LISTS=off NIGHTMAIL_HYGIENE_DNS=off ACCOUNT_ISSUER=https://127.0.0.1:9787 API_RATE_LIMIT_PER_MINUTE=100000
DIRECT=$DATABASE_URL
via() { echo "$DIRECT" | sed -E "s#@[^/]+/#@127.0.0.1:$1/#"; }
cd "$ROOT/api"
node --import tsx src/migrate.ts > /tmp/migrate.log 2>&1 || { tail -20 /tmp/migrate.log; exit 3; }
psql "$DIRECT" -X -v ON_ERROR_STOP=1 -v emails=${EMAILS:-100000} -f "$ROOT/gateway/bench/seed.sql" 2>&1 | tail -4 || exit 4
"$NIGHTMAIL_API_BIN" --check-statements; echo "check-statements exit=$?"
psql "$DIRECT" -XAtc "SHOW synchronous_commit" -c "SHOW fsync" -c "SHOW shared_buffers" | tr '\n' ' '; echo
pids=""
node_server() { PORT=$1 PUBLIC_URL=http://127.0.0.1:$1 DATABASE_URL=$2 node --import tsx src/server.ts > /tmp/ts-$1.log 2>&1 & pids="$pids $!"; eval "PID_$3=$!"; }
rust_server() { PORT=$1 DATABASE_URL=$2 NIGHTMAIL_TS_UPSTREAM=http://127.0.0.1:8787 "$NIGHTMAIL_API_BIN" > /tmp/rs-$1.log 2>&1 & pids="$pids $!"; eval "PID_$3=$!"; }
wait_port() { for _ in $(seq 300); do (exec 3<>/dev/tcp/127.0.0.1/$1) 2>/dev/null && return 0; sleep 0.2; done; return 1; }
node_server 8787 "$DIRECT" TS
rust_server 8788 "$DIRECT" RS
( wait_port 6541 && PORT=8789 PUBLIC_URL=http://127.0.0.1:8789 DATABASE_URL=$(via 6541) node --import tsx src/server.ts > /tmp/ts-8789.log 2>&1 ) & pids="$pids $!"
( wait_port 6542 && PORT=8790 DATABASE_URL=$(via 6542) NIGHTMAIL_TS_UPSTREAM=http://127.0.0.1:8787 exec "$NIGHTMAIL_API_BIN" > /tmp/rs-8790.log 2>&1 ) & pids="$pids $!"
trap 'kill $pids 2>/dev/null; pkill -f "src/server.ts" 2>/dev/null; pkill -f "$NIGHTMAIL_API_BIN" 2>/dev/null' EXIT
for _ in $(seq 150); do curl -fs --max-time 1 http://127.0.0.1:8787/health >/dev/null && curl -fs --max-time 1 http://127.0.0.1:8788/health >/dev/null && break; sleep 0.2; done
cpu() { awk '{print ($14+$15)/100}' /proc/$1/stat 2>/dev/null; }
rss() { awk '/VmHWM/ {print $2/1024 " MiB peak"} /VmRSS/ {print $2/1024 " MiB now"}' /proc/$1/status 2>/dev/null | tr '\n' ' '; }
ts0=$(cpu $PID_TS); rs0=$(cpu $PID_RS)
cd "$ROOT/gateway/bench"
DATABASE_URL=$DIRECT TS_URL=http://127.0.0.1:8787 RS_URL=http://127.0.0.1:8788 TS_COUNT_URL=http://127.0.0.1:8789 RS_COUNT_URL=http://127.0.0.1:8790 \
  PG_ADDR=$PGHOSTPORT OUT=/tmp/bench-out bash run.sh; rc=$?
echo "run.sh exit=$rc"
echo "cpu seconds over the whole run: typescript $(awk -v a=$ts0 -v b=$(cpu $PID_TS) 'BEGIN{print b-a}'), rust $(awk -v a=$rs0 -v b=$(cpu $PID_RS) 'BEGIN{print b-a}')"
echo "memory: typescript $(rss $PID_TS)| rust $(rss $PID_RS)"
for f in /tmp/bench-out/load-*.json; do echo "$(basename $f) $(jq -c '{rate_achieved, requests, status, transport_errors, warmup_p50_us, latency_us, sources: (.sources // {} | length)}' $f)"; done
[ $rc -eq 0 ] || { tail -5 /tmp/ts-8787.log | cut -c1-300; tail -5 /tmp/rs-8788.log | cut -c1-300; tail -3 /tmp/ts-8789.log | cut -c1-300; tail -3 /tmp/rs-8790.log | cut -c1-300; cat /tmp/bench-out/pgcount-*.err 2>/dev/null | tail -5; }
psql "$DIRECT" -XAtc "SELECT status, count(*) FROM sending_emails GROUP BY 1 ORDER BY 1" | tr '\n' ' '; echo
exit $rc
