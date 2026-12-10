#!/usr/bin/env bash
# Disposable CI runner only. No existing cluster, credentials, host volumes or production URLs.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "$(uname -m)" == aarch64 ]] || {
  echo 'refusing: requires an isolated GitHub-hosted Linux ARM64 runner' >&2; exit 1;
}
suffix="$(mktemp -d)"
net="ci-idx-${suffix##*.}"
pd="$net-pd"; kv="$net-kv"; db="$net-db"
pd_image=docker.io/pingcap/pd@sha256:c26dbbaaf95f2d5e15402f40f829f8dc26f5b2a39d8d90d74c30a9de7689521b
kv_image=docker.io/pingcap/tikv@sha256:8d0b99d78b9b6fe5a9389d3680835386a3afb572168fc87bf7ddb27ab1359919
db_image=ghcr.io/mainlistactivity/surrealdb-native-quota@sha256:5ba0c62fe3e44c503eb1cd52ec183fb0380b28d3972086cd9c38f082ca5a9c59
# Use an empty Docker config: the pinned release must pull without production credentials.
export DOCKER_CONFIG="$suffix/docker"; mkdir -m 0700 "$DOCKER_CONFIG"
cleanup() {
  docker rm -fv "$db" "$kv" "$pd" >/dev/null 2>&1 || :
  docker network rm "$net" >/dev/null 2>&1 || :
  rm -rf -- "$suffix"
}
trap cleanup EXIT
for image in "$pd_image" "$kv_image" "$db_image"; do docker pull "$image"; done
docker network create --internal "$net" >/dev/null
printf '[replication]\nmax-replicas = 1\n' > "$suffix/pd.toml"
cat > "$suffix/kv.toml" <<'TOML'
memory-usage-limit = "768MB"
[storage]
scheduler-worker-pool-size = 2
api-version = 1
[rocksdb]
max-open-files = 1024
[raftstore]
store-pool-size = 1
apply-pool-size = 1
[readpool.unified]
min-thread-count = 1
max-thread-count = 2
[server]
grpc-concurrency = 2
TOML
docker create --network "$net" --name "$pd" --network-alias pd "$pd_image" \
  --name=fixture-pd --client-urls=http://0.0.0.0:2379 --advertise-client-urls=http://pd:2379 \
  --peer-urls=http://0.0.0.0:2380 --advertise-peer-urls=http://pd:2380 \
  --initial-cluster=fixture-pd=http://pd:2380 --data-dir=/tmp/pd --config=/tmp/pd.toml >/dev/null
docker cp "$suffix/pd.toml" "$pd:/tmp/pd.toml"; docker start "$pd" >/dev/null
docker create --network "$net" --name "$kv" "$kv_image" --addr=0.0.0.0:20160 \
  --advertise-addr="$kv:20160" --status-addr=0.0.0.0:20260 --pd=pd:2379 \
  --data-dir=/tmp/kv --config=/tmp/kv.toml >/dev/null
docker cp "$suffix/kv.toml" "$kv:/tmp/kv.toml"; docker start "$kv" >/dev/null
address() { docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$1"; }
pd_addr="$(address "$pd")"
# Wait for a live store (not just a listening PD); SurrealDB must never fall back to another backend.
for _ in {1..60}; do
  if curl --noproxy '*' --connect-timeout 1 --max-time 2 -fsS "http://$pd_addr:2379/pd/api/v1/stores" >"$suffix/stores.json" 2>/dev/null &&
     jq -e '[.stores[]? | select(.store.state_name == "Up")] | length == 1' "$suffix/stores.json" >/dev/null; then break; fi
  sleep 1
done
jq -e '[.stores[]? | select(.store.state_name == "Up")] | length == 1' "$suffix/stores.json" >/dev/null
# Internal-only bridge: the host reaches its own container address, no published ports.
docker run -d --network "$net" --name "$db" -e SURREAL_QUOTA_WRITE_FENCE_DRAIN=true \
  "$db_image" start --no-banner --no-defaults --bind 0.0.0.0:8000 --user fixture --pass ci-synthetic-only tikv://pd:2379 >/dev/null
ip="$(address "$db")"
[[ "$(docker network inspect --format '{{.Internal}}' "$net")" = true && -n "$ip" ]]
# Verify the flag actually reached the fixture process without logging any environment.
docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$db" | grep -qx 'SURREAL_QUOTA_WRITE_FENCE_DRAIN=true'
for _ in {1..90}; do
  if curl --noproxy '*' --connect-timeout 1 --max-time 2 -fsS "http://$ip:8000/capabilities" >"$suffix/cap.json" 2>/dev/null && \
     jq -e '.storage.ready == true' "$suffix/cap.json" >/dev/null; then break; fi
  sleep 1
done
jq -ec '{git_sha:.build.git_sha,engine_version:.build.engine_version,backend:.storage.backend,ready:.storage.ready} |
  select(.git_sha == "da48181eaad4fd200c621fbf2177a3b6591222af" and .backend == "tikv" and .ready == true and (.engine_version|contains("native-quota.4")))' "$suffix/cap.json"
# No configurable database URL: only the internal network created above.
FIXTURE_CONTAINER_IP="$ip" timeout 120s bun scripts/ci/company-migration-tikv.ts
