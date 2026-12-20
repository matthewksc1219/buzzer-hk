#!/bin/bash
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "未安裝 Node.js，請先去 https://nodejs.org 安裝 LTS 版，再雙擊呢個檔案。"
  read -p "按 Enter 關閉"
  exit 1
fi
node local/server.mjs
