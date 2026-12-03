#!/bin/sh
set -eu
script_dir=$(CDPATH= cd -P "$(dirname "$0")" && pwd)
for interpreter in python3 python; do
    if "$interpreter" -c 'import sys; sys.exit(sys.version_info < (3, 7))' >/dev/null 2>&1; then
        exec "$interpreter" -B "$script_dir/backend/server.py" --launcher "$@"
    fi
done
echo '需要 Python 3.7 或更高版本，请检查 python3 或 python 命令。' >&2
exit 1
