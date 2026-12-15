#!/usr/bin/env bash
set -euo pipefail

# 在家裡常駐的 Mac 上安裝 / 移除每日 05:00（台灣時間）自動抓取 MOA 資料的 launchd 排程。
# 用法：
#   bash scripts/install-mac-launchd.sh
#   bash scripts/install-mac-launchd.sh --hour 5 --minute 0
#   bash scripts/install-mac-launchd.sh --uninstall

LABEL="com.veggieprice.daily-sync"
PLIST_DIR="${HOME}/Library/LaunchAgents"
PLIST_PATH="${PLIST_DIR}/${LABEL}.plist"
LOG_DIR="${HOME}/Library/Logs"
LOG_PATH="${LOG_DIR}/tw-veggieprice-daily-sync.log"
HOUR=5
MINUTE=0
UNINSTALL=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --hour)
      HOUR="$2"
      shift 2
      ;;
    --minute)
      MINUTE="$2"
      shift 2
      ;;
    --uninstall)
      UNINSTALL=true
      shift
      ;;
    -h|--help)
      echo "用法："
      echo "  bash scripts/install-mac-launchd.sh [--hour 5] [--minute 0]"
      echo "  bash scripts/install-mac-launchd.sh --uninstall"
      exit 0
      ;;
    *)
      echo "未知參數：$1" >&2
      exit 1
      ;;
  esac
done

UID_NUM="$(id -u)"

if [ "${UNINSTALL}" = true ]; then
  launchctl bootout "gui/${UID_NUM}" "${PLIST_PATH}" 2>/dev/null || true
  rm -f "${PLIST_PATH}"
  echo "✅ 已移除 launchd 排程：${PLIST_PATH}"
  exit 0
fi

if ! [[ "${HOUR}" =~ ^[0-9]+$ ]] || [ "${HOUR}" -lt 0 ] || [ "${HOUR}" -gt 23 ]; then
  echo "❌ --hour 必須是 0～23 的整數" >&2
  exit 1
fi
if ! [[ "${MINUTE}" =~ ^[0-9]+$ ]] || [ "${MINUTE}" -lt 0 ] || [ "${MINUTE}" -gt 59 ]; then
  echo "❌ --minute 必須是 0～59 的整數" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SYNC_SCRIPT="${REPO_DIR}/scripts/mac-daily-sync.sh"

if [ ! -f "${SYNC_SCRIPT}" ]; then
  echo "❌ 找不到 ${SYNC_SCRIPT}" >&2
  exit 1
fi
chmod +x "${SYNC_SCRIPT}"

# macOS TCC 保護提醒：launchd 存取 ~/Documents 或 ~/Desktop 可能遇到 Operation not permitted
case "${REPO_DIR}" in
  "${HOME}/Documents"*|"${HOME}/Desktop"*|"${HOME}/Downloads"*)
    echo "⚠️  提醒：目前專案位在受 macOS 隱私權保護的資料夾（${REPO_DIR}）。"
    echo "   若測試時出現 Operation not permitted，建議把 repo clone 到 ~/Projects/TW_veggieprice- 再重新執行本腳本。"
    echo ""
    ;;
esac

NODE_BIN="$(command -v node || true)"
if [ -z "${NODE_BIN}" ]; then
  echo "❌ 找不到 node，請先安裝 Node.js 20+ 後再執行。" >&2
  exit 1
fi
NODE_BIN_DIR="$(dirname "${NODE_BIN}")"
LAUNCHD_PATH="${NODE_BIN_DIR}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

mkdir -p "${PLIST_DIR}" "${LOG_DIR}"

cat > "${PLIST_PATH}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>

  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${SYNC_SCRIPT}</string>
  </array>

  <key>WorkingDirectory</key>
  <string>${REPO_DIR}</string>

  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${LAUNCHD_PATH}</string>
    <key>TZ</key>
    <string>Asia/Taipei</string>
  </dict>

  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>${HOUR}</integer>
    <key>Minute</key>
    <integer>${MINUTE}</integer>
  </dict>

  <key>StandardOutPath</key>
  <string>${LOG_PATH}</string>

  <key>StandardErrorPath</key>
  <string>${LOG_PATH}</string>

  <key>RunAtLoad</key>
  <false/>
</dict>
</plist>
EOF

# 重新載入（若先前已存在先卸載再註冊）
launchctl bootout "gui/${UID_NUM}" "${PLIST_PATH}" 2>/dev/null || true
launchctl bootstrap "gui/${UID_NUM}" "${PLIST_PATH}"

printf -v TIME_FMT "%02d:%02d" "${HOUR}" "${MINUTE}"
echo "✅ 已安裝並啟用 macOS launchd 排程！"
echo "   Label：${LABEL}"
echo "   排程時間：每天 ${TIME_FMT}（台灣時間；若當時休眠，喚醒後會自動補跑）"
echo "   執行腳本：${SYNC_SCRIPT}"
echo "   Node 路徑：${NODE_BIN}"
echo "   Plist：${PLIST_PATH}"
echo "   Log 檔：${LOG_PATH}"
echo ""
echo "📌 建議接著執行以下檢查："
echo "   1. 立即手動測試一次（確認無需互動密碼即可 git push）："
echo "      launchctl kickstart -k gui/${UID_NUM}/${LABEL}"
echo "      tail -f ${LOG_PATH}"
echo "   2. 若這台 Mac 凌晨會休眠，可設定每天 04:58 自動喚醒："
echo "      sudo pmset repeat wakeorpoweron MTWRFSU 04:58:00"
echo "   3. （選用）若要啟用 IndexNow 或 Slack 失敗通知，可在 ${REPO_DIR}/.env.sync 加入："
echo "      APP_URL=\"https://tw-veggieprice.vercel.app\""
echo "      SLACK_WEBHOOK_URL=\"https://hooks.slack.com/services/...\""
echo "   4. 移除排程："
echo "      bash scripts/install-mac-launchd.sh --uninstall"
