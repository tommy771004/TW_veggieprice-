#!/usr/bin/env bash
set -euo pipefail

# 每日由本機 macOS launchd 排程執行：抓取 MOA 靜態資料並自動 commit & push。
# 設計用於台灣網路環境的 Mac（例如每天台灣時間 05:00），取代連不上 MOA 的 GitHub Actions 排程。

export TZ="Asia/Taipei"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
LOCK_DIR="/tmp/tw-veggieprice-daily-sync.lock"

# launchd 預設 PATH 極短，補齊 Homebrew / nvm / fnm / Volta 常見路徑
EXTRA_PATHS=(
  "/opt/homebrew/bin"
  "/usr/local/bin"
  "${HOME}/.volta/bin"
  "${HOME}/.asdf/shims"
)
if [ -d "${HOME}/.nvm/versions/node" ]; then
  LATEST_NVM_BIN="$(ls -d "${HOME}/.nvm/versions/node/"*/bin 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "${LATEST_NVM_BIN}" ]; then
    EXTRA_PATHS+=("${LATEST_NVM_BIN}")
  fi
fi
for p in "${EXTRA_PATHS[@]}"; do
  if [ -d "${p}" ] && [[ ":${PATH}:" != *":${p}:"* ]]; then
    PATH="${p}:${PATH}"
  fi
done
export PATH

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S %Z')] $*"
}

notify_slack() {
  local message="$1"
  if [ -z "${SLACK_WEBHOOK_URL:-}" ]; then
    return 0
  fi
  curl -fsS -X POST "${SLACK_WEBHOOK_URL}" \
    -H 'Content-type: application/json' \
    --data "{\"text\":\"${message}\"}" >/dev/null 2>&1 || true
}

# 載入可選的本機設定檔（不進 git）：可設定 APP_URL、SLACK_WEBHOOK_URL 等
if [ -f "${REPO_DIR}/.env.sync" ]; then
  # shellcheck disable=SC1091
  source "${REPO_DIR}/.env.sync"
fi

# 防止重疊執行（例如喚醒補跑與手動觸發撞在一起）
if ! mkdir "${LOCK_DIR}" 2>/dev/null; then
  log "⚠️ 已有另一個同步程序正在執行（${LOCK_DIR}），略過本次執行。"
  exit 0
fi
cleanup() {
  rmdir "${LOCK_DIR}" 2>/dev/null || true
}
trap cleanup EXIT

on_error() {
  local exit_code=$?
  log "❌ MOA 本機排程同步失敗（exit=${exit_code}）。"
  notify_slack "❌ *MOA 本機 Mac 排程同步失敗*\n主機：\`$(hostname)\`\n時間：$(date '+%Y-%m-%d %H:%M:%S %Z')"
  exit "${exit_code}"
}
trap on_error ERR

cd "${REPO_DIR}"
log "🚀 開始執行 MOA 靜態資料同步（repo: ${REPO_DIR}）"

if ! command -v node >/dev/null 2>&1; then
  log "❌ 找不到 node（PATH=${PATH}）。請重新執行 scripts/install-mac-launchd.sh。"
  exit 1
fi
log "🟢 Node $(node -v)"

# 避免在非 main 分支誤推資料
CURRENT_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [ "${CURRENT_BRANCH}" != "main" ]; then
  log "ℹ️ 切換分支 ${CURRENT_BRANCH} -> main"
  git checkout main
fi

log "⬇️ 同步遠端 origin/main..."
git pull --rebase --autostash origin main

log "🥦 執行 node scripts/fetch-moa-data.js..."
node scripts/fetch-moa-data.js

# 同時偵測已修改與新增的未追蹤檔案（例如新日期 daily/YYYY-MM-DD.json）
if [ -z "$(git status --porcelain public/data/)" ]; then
  log "✅ public/data/ 無變動，跳過 commit 與 push。"
  exit 0
fi

TODAY_TW="$(date '+%Y-%m-%d')"
log "📝 偵測到 public/data/ 更新，準備 commit & push..."
git add public/data/
COMMIT_ARGS=()
if [ -z "$(git config user.name || true)" ]; then
  COMMIT_ARGS+=(-c "user.name=veggieprice-mac-sync")
fi
if [ -z "$(git config user.email || true)" ]; then
  COMMIT_ARGS+=(-c "user.email=mac-sync@users.noreply.github.com")
fi
git "${COMMIT_ARGS[@]}" commit -m "chore: 🥦 自動更新 MOA 靜態資料 ${TODAY_TW}"

# 推送前再 rebase 一次，避免期間 main 有其他合併
git pull --rebase --autostash origin main
git push origin main
log "✅ 已成功推送至 origin/main！"

if [ -n "${APP_URL:-}" ]; then
  log "📡 通知 IndexNow（APP_URL=${APP_URL}）..."
  node scripts/notify-indexnow.js || log "⚠️ notify-indexnow 失敗（不影響資料同步）。"
fi

log "🎉 本次同步流程完成。"
