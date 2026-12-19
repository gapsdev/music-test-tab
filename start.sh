#!/bin/zsh
# Start Chord Finder at http://localhost:8770
cd "$(dirname "$0")"
if [ ! -x .venv/bin/python ]; then
  echo "Setting up (first run only, a few minutes)…"
  uv venv --python 3.11 .venv
  uv pip install --python .venv/bin/python -r requirements.txt
  uv pip install --python .venv/bin/python --no-build-isolation "madmom @ git+https://github.com/CPJKU/madmom"
fi
# keep yt-dlp current (YouTube changes often)
uv pip install --python .venv/bin/python -q -U "yt-dlp[default]" >/dev/null 2>&1 &
[ -z "$NO_OPEN" ] && (sleep 2 && open http://localhost:8770) &
exec .venv/bin/python -m uvicorn server:app --port 8770
