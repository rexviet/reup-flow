#!/usr/bin/env bash
# Installs RapidOCR for the host OCR server (scripts/host-ocr-server.py), which reads the
# burned-in Chinese subtitles of frames on this Mac's CPU for the hybrid subtitle reader
# (SUBTITLE_READER=hybrid in the agents container).
#
#   scripts/setup-host-ocr.sh
#
# What it makes, under services/localization/.host-ocr/ (not tracked by git):
#   env/   Python with rapidocr 3.10.0 and onnxruntime 1.32.0, the versions the reader's
#          accuracy was measured with. RapidOCR downloads its PP-OCR models into its own
#          package directory the first time it starts.
# Safe to run again: what is already there is kept.
set -euo pipefail
cd "$(dirname "$0")/.."
DIR="$PWD/services/localization/.host-ocr"
command -v uv >/dev/null 2>&1 || { echo "uv is not installed" >&2; exit 1; }
if [ ! -x "$DIR/env/bin/python" ]; then
  uv venv --python 3.12 "$DIR/env"
fi
uv pip install --python "$DIR/env/bin/python" rapidocr==3.10.0 onnxruntime==1.32.0 \
  opencv-python-headless numpy
# Start the engine once so the models are fetched now, not on the first request.
"$DIR/env/bin/python" -I -c 'from rapidocr import RapidOCR; RapidOCR(params={"Global.log_level": "error"})'
echo "host OCR ready: $DIR/env"
