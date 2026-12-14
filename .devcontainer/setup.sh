#!/usr/bin/env bash
# One time, when the Codespace is created: free AI router + coding agent + code map.
set -e
[ -d ~/freellmapi ] || git clone --depth 1 https://github.com/freeboarddraftsurvey/freellmapi ~/freellmapi
bash ~/freellmapi/scripts/dev-bootstrap.sh --project-root ~/freellmapi
npm install -g opencode-ai
pip install --user graphifyy
echo "Setup done. Type: opencode"
