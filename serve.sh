#!/bin/sh
# Serves Whisker on http://localhost:8765 (a secure context, which pointerrawupdate and the mic need).
cd "$(dirname "$0")" && echo "Open http://localhost:8765 in Chrome or Edge" && python3 -m http.server 8765 --bind 127.0.0.1
