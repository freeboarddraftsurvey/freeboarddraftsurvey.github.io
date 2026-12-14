#!/usr/bin/env bash
# Every time the Codespace starts: run FreeLLMAPI in the background (log: ~/freellmapi.log).
cd ~/freellmapi && nohup npm run dev > ~/freellmapi.log 2>&1 &
