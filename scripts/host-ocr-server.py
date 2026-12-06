"""Reads the text in frames with RapidOCR on this Mac, for the hybrid subtitle reader in the
agents container (SUBTITLE_READER=hybrid). Run under pm2 as `reup-host-ocr` (see
ecosystem.config.cjs), with the Python scripts/setup-host-ocr.sh installs.

    POST /ocr  {"images": ["<base64 jpeg/png>", ...]}
    -> {"results": [{"height": h, "width": w,
                     "lines": [{"text": t, "score": s, "box": [x0, y0, x1, y1]}, ...]}, ...]}
    GET /health -> {"ok": true}

Listens on 127.0.0.1 only: the container reaches it as host.docker.internal, which Docker
Desktop forwards to this Mac's loopback. Frames are subtitle strips, nothing secret.
"""

import base64
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import cv2
import numpy as np
from rapidocr import RapidOCR

PORT = int(os.environ.get("HOST_OCR_PORT", "18620"))
MAX_BODY = 64 * 1024 * 1024
MAX_IMAGES = 512

# The parameters the reader's accuracy was measured with.
ENGINE = RapidOCR(
    params={"Global.log_level": "error", "Det.limit_type": "max", "Det.limit_side_len": 960}
)
LOCK = threading.Lock()


def read(data: bytes) -> dict:
    image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError("not an image")
    height, width = image.shape[:2]
    with LOCK:
        result = ENGINE(image)
    lines = []
    if result is not None and result.txts:
        for box, text, score in zip(result.boxes, result.txts, result.scores, strict=False):
            xs = [p[0] for p in box]
            ys = [p[1] for p in box]
            lines.append(
                {
                    "text": text,
                    "score": round(float(score), 4),
                    "box": [int(min(xs)), int(min(ys)), int(max(xs)), int(max(ys))],
                }
            )
    return {"height": height, "width": width, "lines": lines}


class Handler(BaseHTTPRequestHandler):
    def _send(self, status: int, body: dict) -> None:
        payload = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):  # noqa: N802
        if self.path == "/health":
            self._send(200, {"ok": True})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):  # noqa: N802
        if self.path != "/ocr":
            self._send(404, {"error": "not found"})
            return
        length = int(self.headers.get("content-length") or 0)
        if not 0 < length <= MAX_BODY:
            self._send(413, {"error": "body too large or empty"})
            return
        try:
            images = json.loads(self.rfile.read(length))["images"]
            if not isinstance(images, list) or not 0 < len(images) <= MAX_IMAGES:
                raise ValueError("images must be a list of 1 to 512 items")
            results = [read(base64.b64decode(item)) for item in images]
        except (KeyError, TypeError, ValueError) as error:
            self._send(400, {"error": str(error)})
            return
        self._send(200, {"results": results})

    def log_message(self, fmt, *args):
        pass


def main() -> int:
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"host OCR listening on 127.0.0.1:{PORT}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
