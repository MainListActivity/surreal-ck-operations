#!/usr/bin/env bash
# Disposable CI only; three processes share an isolated loopback network namespace.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "$(uname -m)" == aarch64 ]] || {
  echo 'refusing: requires an isolated GitHub-hosted Linux ARM64 runner' >&2; exit 1;
}
suffix="$(mktemp -d)"
name="ci-idx-${suffix##*.}"
pd="$name-pd"; kv="$name-kv"; db="$name-db"; check="$name-config"
pd_image=docker.io/pingcap/pd@sha256:c26dbbaaf95f2d5e15402f40f829f8dc26f5b2a39d8d90d74c30a9de7689521b
kv_image=docker.io/pingcap/tikv@sha256:8d0b99d78b9b6fe5a9389d3680835386a3afb572168fc87bf7ddb27ab1359919
db_image=ghcr.io/mainlistactivity/surrealdb-native-quota@sha256:5ba0c62fe3e44c503eb1cd52ec183fb0380b28d3972086cd9c38f082ca5a9c59
export DOCKER_CONFIG="$suffix/docker"; mkdir -m 0700 "$DOCKER_CONFIG"
stage=pull
report() {
  local n label item
  echo "fixture failed at stage=$stage" >&2
  for label in pd check kv db; do
    case "$label" in pd) n="$pd";; check) n="$check";; kv) n="$kv";; db) n="$db";; esac
    docker inspect "$n" >/dev/null 2>&1 || continue
    printf '%s %s\n' "$label" "$(docker inspect --format 'state={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}' "$n")" >&2
    # Only fixed classes and counts; no stderr, SQL, env, option values, or log messages are printed.
    docker logs --tail 80 "$n" 2>&1 | awk '
      {l=tolower($0); if(l~/panic|fatal/) fatal++; if(l~/unknown flag|unknown argument|invalid.*config|unrecognized|invalid value|unrecognized option/) config++;
       if(l~/permission denied|read.only file system|no space left/) storage++; if(l~/no leader|election|not bootstrapped/) leader++;
       if(l~/dial|connect.*refused|resolve|lookup.*failed/) connection++; if(l~/memory.*limit|out.of.memory/) memory++}
      END {printf "diagnostic_counts fatal=%d config=%d storage=%d leader=%d network=%d memory=%d\n",fatal,config,storage,leader,connection,memory}' >&2 || :
    if [[ "$label" == kv || "$label" == check ]]; then
      docker logs --tail 160 "$n" 2>&1 | python3 scripts/ci/company-migration-tikv-diagnostics.py >&2 || :
    fi
  done
}
cleanup() {
  local rc=$?
  if ((rc != 0)); then report || :; fi
  docker rm -fv "$db" "$kv" "$check" "$pd" >/dev/null 2>&1 || :
  rm -rf -- "$suffix"
}
trap cleanup EXIT
for image in "$pd_image" "$kv_image" "$db_image"; do docker pull "$image"; done
stage=pd-start
printf '[replication]\nmax-replicas = 1\n' > "$suffix/pd.toml"
chmod 0644 "$suffix/pd.toml"
docker create --network none --name "$pd" "$pd_image" --name=fixture-pd \
  --client-urls=http://127.0.0.1:2379 --advertise-client-urls=http://127.0.0.1:2379 \
  --peer-urls=http://127.0.0.1:2380 --advertise-peer-urls=http://127.0.0.1:2380 \
  --initial-cluster=fixture-pd=http://127.0.0.1:2380 --data-dir=/tmp/pd-data --config=/tmp/pd.toml >/dev/null
docker cp "$suffix/pd.toml" "$pd:/tmp/pd.toml"; docker start "$pd" >/dev/null
pid="$(docker inspect --format '{{.State.Pid}}' "$pd")"
[[ "$pid" =~ ^[1-9][0-9]*$ && "$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$pd")" == none ]]
# Enter only this disposable container's network namespace on the hosted runner,
# dropping back to the runner UID before executing any probe or test. No host network.
ns=(sudo -n nsenter --target "$pid" --net -- setpriv --reuid "$(id -u)" --regid "$(id -g)" --clear-groups)
probe() { "${ns[@]}" curl --noproxy '*' --connect-timeout 1 --max-time 2 -fsS "$1" 2>/dev/null; }
stage=pd-ready
for _ in {1..45}; do
  [[ "$(docker inspect -f '{{.State.Running}}' "$pd")" == true ]] || exit 1
  if probe http://127.0.0.1:2379/pd/api/v1/health > "$suffix/health.json" &&
    jq -e 'any(.[]; .health == true)' "$suffix/health.json" >/dev/null; then break; fi
  sleep 1
done
jq -e 'any(.[]; .health == true)' "$suffix/health.json" >/dev/null
echo 'fixture stage=pd-ready'
# Bounded one-store configuration. The pinned 8.5.6 source defaults to 40960 FDs
# per engine and 5+1 GiB disk reservations, sized for production rather than a short CI run.
cat > "$suffix/kv.toml" <<'TOML'
memory-usage-limit = "1536MB"
[storage]
reserve-space = "128MB"
reserve-raft-space = "64MB"
[storage.block-cache]
capacity = "256MB"
[rocksdb]
max-open-files = 1024
[raftdb]
max-open-files = 1024
TOML
chmod 0644 "$suffix/kv.toml"
limits=(--memory=3g --ulimit nofile=65536:65536)
opts=(--addr=127.0.0.1:20160 --advertise-addr=127.0.0.1:20160 --status-addr=127.0.0.1:20260
      --pd=127.0.0.1:2379 --data-dir=/tmp/kv-data --config=/tmp/kv.toml)
stage=kv-config-check
docker create --network none --name "$check" "${limits[@]}" "$kv_image" "${opts[@]}" --config-check >/dev/null
docker cp "$suffix/kv.toml" "$check:/tmp/kv.toml"; docker start "$check" >/dev/null
[[ "$(docker wait "$check")" == 0 ]] || exit 1
echo 'fixture stage=kv-config-valid'
stage=kv-start
docker create --network "container:$pd" --name "$kv" "${limits[@]}" "$kv_image" "${opts[@]}" >/dev/null
docker cp "$suffix/kv.toml" "$kv:/tmp/kv.toml"; docker start "$kv" >/dev/null
stage=store-up
for _ in {1..75}; do
  [[ "$(docker inspect -f '{{.State.Running}}' "$kv")" == true ]] || exit 1
  if probe http://127.0.0.1:2379/pd/api/v1/stores > "$suffix/stores.json" &&
     jq -e '[.stores[]? | select(.store.state_name == "Up")] | length == 1' "$suffix/stores.json" >/dev/null; then break; fi
  sleep 1
done
jq -e '[.stores[]? | select(.store.state_name == "Up")] | length == 1' "$suffix/stores.json" >/dev/null
echo 'fixture stage=store-up count=1'
stage=fork-start
docker run -d --network "container:$pd" --name "$db" -e SURREAL_QUOTA_WRITE_FENCE_DRAIN=true \
  "$db_image" start --no-banner --no-defaults --bind 127.0.0.1:8000 --user fixture --pass ci-synthetic-only tikv://127.0.0.1:2379 >/dev/null
[[ "$(docker inspect --format '{{range .Config.Env}}{{if eq . "SURREAL_QUOTA_WRITE_FENCE_DRAIN=true"}}enabled{{end}}{{end}}' "$db")" == enabled ]]
stage=fork-ready
for _ in {1..90}; do
  [[ "$(docker inspect -f '{{.State.Running}}' "$db")" == true ]] || exit 1
  if probe http://127.0.0.1:8000/capabilities >"$suffix/cap.json" &&
     jq -e '.storage.ready == true' "$suffix/cap.json" >/dev/null; then break; fi
  sleep 1
done
jq -ec '{git_sha:.build.git_sha,engine_version:.build.engine_version,backend:.storage.backend,ready:.storage.ready} |
  select(.git_sha == "da48181eaad4fd200c621fbf2177a3b6591222af" and .backend == "tikv" and .ready == true and (.engine_version|contains("native-quota.4")))' "$suffix/cap.json"
stage=safe-migration
"${ns[@]}" env -i PATH=/usr/bin:/bin HOME="$suffix" GITHUB_ACTIONS=true FIXTURE_CONTAINER_IP=127.0.0.1 \
  timeout 120s "$(command -v bun)" scripts/ci/company-migration-tikv.ts
