#!/usr/bin/env bash
# .env を作り、change-me のままのパスワードを乱数で埋める。何度動かしてもよい。
#   scripts/local-env.sh                 .env がなければ見本から作り、パスワードを埋める
#   scripts/local-env.sh --claude-version 2.3.4
#                                        CLAUDE_CODE_VERSION が空なら、この版を書く
# 値は画面に出さない。Claude の認証（トークンか API キー）は人が自分で書く。
set -euo pipefail
cd "$(dirname "$0")/.."

version=""
while [ $# -gt 0 ]; do
  case "$1" in
    --claude-version) version="${2:-}"; shift 2 ;;
    *) echo "知らない引数: $1" >&2; exit 2 ;;
  esac
done

if [ ! -f .env ]; then
  cp .env.example .env
  chmod 600 .env
  echo ".env を見本から作った"
fi

rand() { od -An -N24 -tx1 /dev/urandom | tr -d ' \n'; }

# 3つのパスワードを埋め、URL の中のパスワードも同じ値にする
fill() {
  local key="$1" user="$2" url="$3"
  local cur
  cur="$(sed -n "s/^${key}=//p" .env | head -1)"
  if [ -z "$cur" ] || [ "$cur" = "change-me" ]; then
    cur="$(rand)"
    sed -i.bak "s|^${key}=.*|${key}=${cur}|" .env
    echo "${key} を乱数で埋めた"
  fi
  if [ -n "$url" ]; then
    sed -i.bak "s|^\(${url}=postgres://${user}:\)change-me@|\1${cur}@|" .env
  fi
}
fill POSTGRES_PASSWORD "" ""
fill AGENT_DB_PASSWORD af_agent AGENT_DATABASE_URL
fill HUMAN_DB_PASSWORD af_human HUMAN_DATABASE_URL

if [ -n "$version" ]; then
  case "$version" in
    *[!0-9.]*) echo "版は 2.3.4 の形で渡す" >&2; exit 2 ;;
  esac
  if grep -q '^CLAUDE_CODE_VERSION=$' .env; then
    sed -i.bak "s|^CLAUDE_CODE_VERSION=$|CLAUDE_CODE_VERSION=${version}|" .env
    echo "CLAUDE_CODE_VERSION を ${version} にした"
  fi
fi
rm -f .env.bak

# 残っていること（値は出さない）
missing=0
if ! grep -Eq '^(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY)=.+' .env; then
  echo "残り: .env に CLAUDE_CODE_OAUTH_TOKEN（claude setup-token で作る）か ANTHROPIC_API_KEY を自分で書く"
  missing=1
fi
if grep -q '^CLAUDE_CODE_VERSION=$' .env; then
  echo "残り: .env に CLAUDE_CODE_VERSION を書く（--claude-version で渡してもよい）"
  missing=1
fi
if grep -q 'change-me' .env; then
  echo "残り: .env にまだ change-me がある。URL のパスワードを手で直したか確かめる"
  missing=1
fi
[ "$missing" = 0 ] && echo ".env はそろった"
exit 0
