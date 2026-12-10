#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "$0")/.."
host=${DXX_DEPLOY_HOST:-bbrown@192.168.0.159}
deploy_dir=${DXX_DEPLOY_DIR:-docker/dxx}
deploy_dir=${deploy_dir#\~/}
# Quote the directory for the remote shell. Relative paths start at $HOME.
remote_dir="'${deploy_dir//\'/\'\\\'\'}'"
compose='docker compose -f docker-compose.yml -f docker-compose.prod.yml'
up="$compose up -d --no-build d1x d2x gateway && $compose ps"
images=(dxx-dedicated dxx-gateway)

remote() {
    MSYS2_ARG_CONV_EXCL='*' ssh -o BatchMode=yes -o ConnectTimeout=8 -- "$host" "$1"
}

usage() {
    cat <<'EOF'
Usage: bash scripts/deploy_mini.sh build|ship|sync|up|status|logs
       bash scripts/deploy_mini.sh data <d1-retail-dir-or-zip> <d2-retail-dir> <missions-dir>
       bash scripts/deploy_mini.sh rollback <git-short-sha>
EOF
}

stage_and_copy_data() (
    umask 022
    staging=$(mktemp -d)
    trap 'rm -rf -- "$staging"' EXIT
    python - "$staging" "$1" "$2" <<'PY'
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path("scratch").resolve()))
from run_smoke_stack import RETAIL_SPEC, extract_d1_retail, retail_missing

staging, d1, d2 = map(Path, sys.argv[1:])
if d1.is_file():
    d1 = extract_d1_retail(d1, staging / "d1-extracted")

for game, source in (("d1", d1), ("d2", d2)):
    missing = retail_missing(game, source)
    if missing:
        sys.exit(f"{source}: missing {game} retail data: {', '.join(missing)}")
    dest = staging / "data" / game
    dest.mkdir(parents=True)
    spec = RETAIL_SPEC[game]
    files = set(spec["required"] + spec["optional"])
    for group in spec["anyof"]:
        files.update(group)
    for path in source.iterdir():
        name = path.name.lower()
        if name in files and path.is_file():
            shutil.copyfile(path, dest / name)
PY
    mkdir -- "$staging/data/missions"
    cp -R -- "$3/." "$staging/data/missions/"
    tar -C "$staging" -cf - data |
        remote "mkdir -p -- $remote_dir && cd -- $remote_dir && tar -xf -"
)

case "${1:-}" in
    build)
        sha=$(git rev-parse --short HEAD)
        COMPOSE_PROFILES= docker compose -f docker-compose.yml -f docker-compose.prod.yml build
        for image in "${images[@]}"; do
            docker tag "$image:local" "$image:$sha"
        done
        printf 'Built images tagged :local and :%s\n' "$sha"
        ;;
    ship)
        sha=$(git rev-parse --short HEAD)
        tags=()
        for image in "${images[@]}"; do
            # Ship the same build under both tags, even if :local was rebuilt elsewhere.
            docker tag "$image:$sha" "$image:local"
            tags+=("$image:$sha" "$image:local")
        done
        docker save "${tags[@]}" | gzip -1 | remote "bash -o pipefail -c 'gunzip | docker load'"
        ;;
    sync)
        tar -cf - docker-compose.yml docker-compose.prod.yml config docker/caddy |
            remote "mkdir -p -- $remote_dir && cd -- $remote_dir && tar -xf -"
        ;;
    data)
        if [[ $# != 4 || ! -d "$4" ]]; then
            usage >&2
            exit 2
        fi
        stage_and_copy_data "$2" "$3" "$4"
        ;;
    up)
        remote "cd -- $remote_dir && $up"
        ;;
    rollback)
        sha=${2:-}
        if [[ $# != 2 || ! $sha =~ ^[0-9a-f]{4,40}$ ]]; then
            usage >&2
            exit 2
        fi
        # Check both images before changing either :local tag.
        remote "cd -- $remote_dir &&
            docker image inspect dxx-dedicated:$sha dxx-gateway:$sha >/dev/null &&
            docker tag dxx-dedicated:$sha dxx-dedicated:local &&
            docker tag dxx-gateway:$sha dxx-gateway:local &&
            $up"
        ;;
    status)
        remote "cd -- $remote_dir && $compose ps"
        ;;
    logs)
        remote "cd -- $remote_dir && $compose logs --tail 100 d1x d2x gateway"
        ;;
    *)
        usage >&2
        exit 2
        ;;
esac
