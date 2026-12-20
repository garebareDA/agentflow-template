#!/usr/bin/env bash
# watcher を Mac の launchd で常駐させる（/af-service）。ログインすると起き、落ちても起き直す。
# 作り直した（npm run build）ときも、エージェントが動いていない周回で自分から止まり、launchd が新しいコードで起こす。
#   scripts/service.sh install    登録して起こす（何度動かしてもよい）
#   scripts/service.sh uninstall  止めて登録を消す
#   scripts/service.sh restart    起こし直す
#   scripts/service.sh stop       登録を残して止める（local:up が npm ci の前に使う）
#   scripts/service.sh start      stop で止めたものを起こす
#   scripts/service.sh status     動いているか
#   scripts/service.sh logs       ログを見る（Ctrl-C で抜ける）
set -euo pipefail
cd "$(dirname "$0")/.."

LABEL=dev.agentflow.watcher
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
LOG_DIR="$HOME/Library/Logs/agentflow"
LOG="$LOG_DIR/watcher.log"
DOMAIN="gui/$(id -u)"
root=$(pwd -P)

fail() { printf '!! %s\n' "$*" >&2; exit 1; }
[ "$(uname)" = Darwin ] || fail "launchd は Mac だけ。Linux は systemd のユーザーの unit で npm run watch を動かす（README「watcher を常駐させる」）"

xml() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
# ログインのシェルで動かし、PATH（nix、docker）を人のものにそろえる。Nix があれば nix develop の中で動かす。
# npm run を挟むと、止めたときに node が残るので、node を exec で直接動かす（launchd が止めれば node も止まる）
run='exec node --env-file-if-exists=.env dist/watcher/src/index.js'
cmd="cd '${root//\'/\'\\\'\'}' && if command -v nix >/dev/null 2>&1; then exec nix develop --command bash -c '${run}'; else ${run}; fi"

# 登録を消し、消え終わる（node も止まる）まで待つ
stop_job() {
  launchctl bootout "${DOMAIN}/${LABEL}" 2>/dev/null || true
  for _ in $(seq 1 40); do
    launchctl print "${DOMAIN}/${LABEL}" >/dev/null 2>&1 || pgrep -f "${root}/dist/watcher/src/index.js|dist/watcher/src/index.js" >/dev/null || break
    sleep 0.5
  done
}

case "${1:-}" in
  install)
    [ -f dist/watcher/src/index.js ] || fail "watcher がまだ作られていない。先に npm run local:up"
    mkdir -p "$(dirname "${PLIST}")" "$LOG_DIR"
    cat >"${PLIST}" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>/bin/zsh</string><string>-lc</string><string>$(printf '%s' "$cmd" | xml)</string></array>
  <key>WorkingDirectory</key><string>$(printf '%s' "${root}" | xml)</string>
  <key>EnvironmentVariables</key>
  <dict><key>AGENTFLOW_SUPERVISED</key><string>1</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>$(printf '%s' "${LOG}" | xml)</string>
  <key>StandardErrorPath</key><string>$(printf '%s' "${LOG}" | xml)</string>
</dict>
</plist>
PLIST
    plutil -lint "${PLIST}" >/dev/null || fail "plist が壊れている: ${PLIST}"
    stop_job
    launchctl bootstrap "${DOMAIN}" "${PLIST}"
    echo "watcher を常駐させた（${LABEL}）。ログ: ${LOG}"
    ;;
  uninstall)
    stop_job
    rm -f "${PLIST}"
    echo "watcher の常駐をやめた（ログは ${LOG} に残る）"
    ;;
  stop)
    [ -f "${PLIST}" ] || { echo "登録されていない"; exit 0; }
    stop_job
    echo "watcher を止めた（登録は残っている。scripts/service.sh start で起こす）"
    ;;
  start)
    [ -f "${PLIST}" ] || fail "登録されていない。scripts/service.sh install"
    launchctl print "${DOMAIN}/${LABEL}" >/dev/null 2>&1 && { echo "もう動いている"; exit 0; }
    launchctl bootstrap "${DOMAIN}" "${PLIST}"
    echo "watcher を起こした"
    ;;
  running)
    # local:up から使う: 常駐の watcher が動いていれば 0
    launchctl print "${DOMAIN}/${LABEL}" >/dev/null 2>&1
    ;;
  restart)
    launchctl kickstart -k "${DOMAIN}/${LABEL}" || fail "登録されていない。scripts/service.sh install"
    echo "起こし直した"
    ;;
  status)
    if ! launchctl print "${DOMAIN}/${LABEL}" >/dev/null 2>&1; then echo "登録されていない（scripts/service.sh install）"; exit 0; fi
    launchctl print "${DOMAIN}/${LABEL}" | grep -E '^\s*(state|pid|last exit code|runs) =' | sed 's/^\s*//'
    echo "ログ: ${LOG}"
    ;;
  logs)
    touch "${LOG}"
    tail -n 50 -f "${LOG}"
    ;;
  *)
    sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
