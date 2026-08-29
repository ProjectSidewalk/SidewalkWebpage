#!/usr/bin/env bash
#
#     make doctor              # report only; changes nothing
#     make doctor reap=1       # also kill the orphans the report flagged
#     bash tools/doctor.sh     # same, from the host directly
#
# Host-side, like the lint targets: the VM's memory/disk budget is only visible to `docker` itself. The process
# inventory comes back over `docker exec`.
#
# The web container lives for weeks, and every interrupted `docker exec` can leave a wrapper shell, a `tail -f`, or
# a multi-GB sbt server behind. Nothing reaps them, so they accumulate until a QA app or the test suite is
# OOM-killed — which surfaces as unrelated test failures and timeouts, never as memory pressure (CLAUDE.md ->
# "Running a worktree's app for QA").
#
set -uo pipefail

WEB_CONTAINER="${web_container:-projectsidewalk-web}"
DB_CONTAINER="${db_container:-projectsidewalk-db}"

REAP=""
while [ $# -gt 0 ]; do
  case "$1" in
    --reap)  REAP="1" ;;
    --help|-h)
      sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'
      exit 0 ;;
    *) echo "error: unknown argument: $1"; exit 2 ;;
  esac
  shift
done

GREEN=$'\033[0;32m'; YELLOW=$'\033[0;33m'; RED=$'\033[0;31m'; BOLD=$'\033[1m'; DIM=$'\033[2m'; RESET=$'\033[0m'
WARNINGS=0

section() { printf '\n%s== %s ==%s\n' "$BOLD" "$1" "$RESET"; }
ok()      { printf '  %s✓%s %s\n' "$GREEN" "$RESET" "$1"; }
warn()    { printf '  %s!%s %s\n' "$YELLOW" "$RESET" "$1"; WARNINGS=$((WARNINGS + 1)); }
bad()     { printf '  %s✗%s %s\n' "$RED" "$RESET" "$1"; WARNINGS=$((WARNINGS + 1)); }
note()    { printf '    %s%s%s\n' "$DIM" "$1" "$RESET"; }

command -v docker >/dev/null 2>&1 || { echo "error: docker not found on PATH"; exit 1; }
docker info >/dev/null 2>&1 || { echo "error: the Docker engine isn't responding — is Docker Desktop running?"; exit 1; }

# Bash has no floating point, so scale by 10 and reinsert the decimal point.
gb() { local tenths=$(( ${1:-0} * 10 / 1073741824 )); printf '%d.%d GB' $(( tenths / 10 )) $(( tenths % 10 )); }

section "Docker VM budget"
VM_MEM_BYTES=$(docker info --format '{{.MemTotal}}' 2>/dev/null || echo 0)
VM_CPUS=$(docker info --format '{{.NCPU}}' 2>/dev/null || echo 0)

HOST_MEM_BYTES=0
if [ "$(uname -s)" = "Darwin" ]; then
  HOST_MEM_BYTES=$(sysctl -n hw.memsize 2>/dev/null || echo 0)
elif [ -r /proc/meminfo ]; then
  HOST_MEM_BYTES=$(( $(awk '/^MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null || echo 0) * 1024 ))
fi

if [ "$HOST_MEM_BYTES" -gt 0 ]; then
  PCT=$(( VM_MEM_BYTES * 100 / HOST_MEM_BYTES ))
  echo "  VM: $(gb "$VM_MEM_BYTES") of $(gb "$HOST_MEM_BYTES") host (${PCT}%), ${VM_CPUS} CPUs"
else
  echo "  VM: $(gb "$VM_MEM_BYTES"), ${VM_CPUS} CPUs"
fi

# A QA app settles around 2.5-3 GB RSS and the forked test JVM asks for -Xms2048M/-Xmx4096M (build.sbt), so anything
# under ~12 GB cannot hold one QA app plus the backend suite without swapping.
if [ "$VM_MEM_BYTES" -lt 12884901888 ]; then
  bad "under 12 GB — a QA app (~3 GB) plus the forked test JVM (-Xmx4096M) will not fit; expect OOM kills"
  note "Docker Desktop -> Settings -> Resources -> Memory. 20 GB is comfortable on a 32 GB machine."
else
  ok "memory allocation is adequate for a QA app plus the backend suite"
fi

section "VM disk"
# `docker system df` only covers what Docker knows it stores; an image build fails on the VM's actual filesystem,
# which nsenter into PID 1's mount namespace is the portable way to reach.
DISK_LINE=$(docker run --rm --privileged --pid=host alpine:latest \
              nsenter -t 1 -m -u -n -i df -h /var/lib 2>/dev/null | tail -1)
if [ -n "$DISK_LINE" ]; then
  DISK_PCT=$(echo "$DISK_LINE" | awk '{gsub(/%/,"",$5); print $5}')
  DISK_AVAIL=$(echo "$DISK_LINE" | awk '{print $4}')
  echo "  filesystem: $(echo "$DISK_LINE" | awk '{print $3}') used, ${DISK_AVAIL} free (${DISK_PCT}%)"
  if [ "${DISK_PCT:-0}" -ge 85 ]; then
    bad "over 85% full — image builds and evolutions will fail in confusing ways"
  else
    ok "disk has room"
  fi
fi
docker system df 2>/dev/null | sed 's/^/  /'
note "reclaim with: docker builder prune -af   (build cache is always regenerable)"

section "Containers"
docker ps --format '  {{.Names}}\t{{.Status}}' 2>/dev/null | sed 's/\t/  —  /'
for c in "$WEB_CONTAINER" "$DB_CONTAINER"; do
  if ! docker inspect "$c" >/dev/null 2>&1; then
    warn "$c does not exist — recreate with: make docker-up-db && make docker-run"
    continue
  fi
  if [ "$(docker inspect "$c" --format '{{.State.OOMKilled}}')" = "true" ]; then
    bad "$c has been OOM-killed since it was created — the VM ran out of memory"
  fi
done

# restart:always brings a container back on every Docker Desktop start, worked on or not.
ALWAYS=$(docker ps -a --filter 'label=com.docker.compose.project' \
           --format '{{.Names}}' 2>/dev/null | while read -r c; do
             [ "$(docker inspect "$c" --format '{{.HostConfig.RestartPolicy.Name}}' 2>/dev/null)" = "always" ] && echo "$c"
           done)
if [ -n "$ALWAYS" ]; then
  warn "these restart automatically on every Docker start (restart: always):"
  echo "$ALWAYS" | sed 's/^/      /'
  note "docker update --restart=unless-stopped <name>  then  docker stop <name>"
fi

if ! docker inspect "$WEB_CONTAINER" >/dev/null 2>&1; then
  printf '\n%s%d warning(s).%s Web container is gone; skipping the process inventory.\n' "$BOLD" "$WARNINGS" "$RESET"
  exit 1
fi

section "Memory inside $WEB_CONTAINER"
FREE_OUT=$(docker exec "$WEB_CONTAINER" free -m 2>/dev/null)
echo "$FREE_OUT" | sed 's/^/  /'
AVAIL_MB=$(echo "$FREE_OUT" | awk '/^Mem:/ {print $7}')
SWAP_USED=$(echo "$FREE_OUT" | awk '/^Swap:/ {print $3}')
SWAP_TOTAL=$(echo "$FREE_OUT" | awk '/^Swap:/ {print $2}')
if [ "${AVAIL_MB:-0}" -lt 2048 ]; then
  bad "only ${AVAIL_MB} MB available — the backend suite needs ~2-4 GB to itself and will hang, not fail, without it"
else
  ok "${AVAIL_MB} MB available"
fi
if [ "${SWAP_TOTAL:-0}" -gt 0 ] && [ "${SWAP_USED:-0}" -gt $(( SWAP_TOTAL * 80 / 100 )) ]; then
  bad "swap is ${SWAP_USED}/${SWAP_TOTAL} MB — the box is thrashing; treat any test failure as suspect"
fi

section "JVMs and app processes"
JVM_ROWS=$(docker exec "$WEB_CONTAINER" bash -c '
  : DOCTOR_PROBE  # no apostrophes in here: this probe command line holds every pattern below, so it skips itself
  ps -eo pid=,etimes=,rss=,args= --sort=-rss 2>/dev/null | while read -r pid etimes rss args; do
    case "$args" in
      *DOCTOR_PROBE*)            continue ;;
      *sbt-launch*"~ run"*)      kind="QA app (sbt ~ run)" ;;
      *sbt-launch*detach-stdio*) kind="sbt thin-client server (reclaimable)" ;;
      *ForkMain*)                kind="forked test JVM" ;;
      *sbt-launch*)              kind="sbt" ;;
      *grunt*watch*)             kind="grunt watch" ;;
      *) continue ;;
    esac
    cwd=$(readlink /proc/$pid/cwd 2>/dev/null)
    case "$cwd" in
      /home/.claude/worktrees/*) wt=${cwd#/home/.claude/worktrees/}; wt=${wt%%/*} ;;
      /home)                     wt="(main repo)" ;;
      *)                         wt="(unknown)" ;;
    esac
    d=$((etimes/86400)); h=$(((etimes%86400)/3600)); m=$(((etimes%3600)/60))
    if [ $d -gt 0 ]; then age="${d}d${h}h"; elif [ $h -gt 0 ]; then age="${h}h${m}m"; else age="${m}m"; fi
    printf "  %-8s %-9s %-9s %-27s %s\n" "$pid" "$age" "$((rss/1024)) MB" "$wt" "$kind"
  done
' 2>/dev/null)

if [ -z "$JVM_ROWS" ]; then
  ok "no JVMs running"
else
  printf '  %-8s %-9s %-9s %-27s %s\n' PID AGE RSS WORKTREE KIND
  echo "$JVM_ROWS"
fi

QA_COUNT=$(echo "$JVM_ROWS" | grep -c 'QA app' || true)
[ "${QA_COUNT:-0}" -gt 1 ] && warn "$QA_COUNT QA apps are running at once — they contend for :9000 and for memory"

section "Orphans"
# Deliberately conservative: a wrapper shell counts as orphaned only with no live JVM/node descendant, so a
# running QA app is never flagged.
ORPHAN_PIDS=$(docker exec "$WEB_CONTAINER" bash -c '
  : DOCTOR_PROBE  # as above: keep the scan from flagging itself
  # Breadth-first over the ppid table, depth-capped.
  has_live_child() {
    local roots="$1" next found
    for _ in 1 2 3 4 5; do
      next=""
      for p in $roots; do
        while read -r cpid cargs; do
          case "$cargs" in *java*|*node*) found=1 ;; esac
          next="$next $cpid"
        done < <(ps -eo pid=,args= --ppid "$p" 2>/dev/null)
      done
      [ -n "${found:-}" ] && return 0
      [ -z "$next" ] && return 1
      roots="$next"
    done
    return 1
  }
  ps -eo pid=,etimes=,args= 2>/dev/null | while read -r pid etimes args; do
    reason=""
    case "$args" in
      *DOCTOR_PROBE*) continue ;;
      # JVM long gone; just a shell and a `sleep infinity` holding a slot.
      *"sleep infinity | npm start"*)
        has_live_child "$pid" || reason="stale npm-start wrapper (no live JVM)" ;;
      *"tail -"*"/tmp/qa-"*|*"tail -"*"/tmp/npmstart"*|*"tail -"*"/tmp/suite-"*)
        [ "$etimes" -gt 3600 ] && reason="stale log follower" ;;
      # A poll loop whose own command line matches the pgrep it waits on can never exit. Match the shape, not
      # the specific pattern, since each leaked loop waits on something different.
      *"bash -c"*pgrep*|*until*pgrep*)
        [ "$etimes" -gt 86400 ] && reason="self-matching poll loop (can never exit)" ;;
    esac
    [ -n "$reason" ] && echo "$pid|$etimes|$reason|${args:0:70}"
  done
' 2>/dev/null)

ZOMBIES=$(docker exec "$WEB_CONTAINER" bash -c 'ps -eo stat=,args= 2>/dev/null | grep -c "^Z"' 2>/dev/null | tr -d '\r')

if [ -z "$ORPHAN_PIDS" ] && [ "${ZOMBIES:-0}" -eq 0 ]; then
  ok "none"
else
  while IFS='|' read -r pid etimes reason args; do
    [ -z "$pid" ] && continue
    warn "pid $pid  ($(( etimes / 86400 ))d)  $reason"
    note "$args"
  done <<< "$ORPHAN_PIDS"
  [ "${ZOMBIES:-0}" -gt 0 ] && warn "$ZOMBIES defunct (zombie) process(es) — they clear when their parent is reaped"

  if [ -n "$REAP" ]; then
    printf '\n  reaping…\n'
    # The sbt server is included: killing it costs ~30s on the next compile and nothing else.
    docker exec "$WEB_CONTAINER" bash -c '
      for p in '"$(echo "$ORPHAN_PIDS" | cut -d'|' -f1 | tr '\n' ' ')"'; do
        echo "    killed $p"; kill -9 "$p" 2>/dev/null || true
      done
      for p in $(pgrep -f "sbt-launch.*detach-stdio" 2>/dev/null || true); do
        echo "    killed $p (idle sbt thin-client server)"; kill -9 "$p" 2>/dev/null || true
      done
    ' 2>/dev/null
    printf '\n  memory after reap:\n'
    docker exec "$WEB_CONTAINER" free -m 2>/dev/null | sed 's/^/  /'
  else
    note "re-run with  make doctor reap=1  to kill these"
  fi
fi

section "Worktree build output"
# Each worktree carries its own target/ (0.5-2 GB). Via the bind mount these cost HOST disk, not VM disk, so
# they never show in `docker system df` — and they're the largest reclaimable thing in an old checkout.
WT_ROOT="$(cd "$(dirname "$0")/.." && pwd)/.claude/worktrees"
if [ -d "$WT_ROOT" ]; then
  TOTAL=$(du -sk "$WT_ROOT" 2>/dev/null | awk '{print $1}')
  COUNT=$(find "$WT_ROOT" -maxdepth 1 -mindepth 1 -type d 2>/dev/null | wc -l | tr -d ' ')
  echo "  ${COUNT} worktrees, $(( ${TOTAL:-0} / 1048576 )) GB total on the host"
  du -sk "$WT_ROOT"/*/target 2>/dev/null | sort -rn | head -5 | while read -r kb path; do
    printf '    %5s MB  %s\n' "$(( kb / 1024 ))" "$(basename "$(dirname "$path")")"
  done
  [ "${COUNT:-0}" -gt 10 ] && warn "$COUNT worktrees — drop merged ones with: make worktree-remove wt=<name>"
fi

if [ "$WARNINGS" -eq 0 ]; then
  printf '\n%s%sAll clear.%s\n' "$BOLD" "$GREEN" "$RESET"
else
  printf '\n%s%s%d warning(s) above.%s\n' "$BOLD" "$YELLOW" "$WARNINGS" "$RESET"
fi
