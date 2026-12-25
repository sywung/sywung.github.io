#!/bin/bash
# 把電腦上的 Claude Code 或 Codex 連到手機上的 CountMoney（算錢）。macOS 用。
#
#   countmoney-pair.sh 192.168.1.23            配對，會詢問手機上的配對碼
#   countmoney-pair.sh update 192.168.1.23     手機換了 IP，更新網址
#   countmoney-pair.sh remove [手機名稱]       移除設定
#
# 只做設定，做完就結束，不會常駐。會動到的檔案：
#   ~/.config/countmoney/          手機的根憑證（只能用在私人網段的 IP）
#   Claude Code：MCP 設定（用 claude 指令）、settings.json 的 NODE_EXTRA_CA_CERTS
#   Codex：config.toml 的 MCP 設定、shell 設定檔的 CODEX_CA_CERTIFICATE
# 修改既有設定檔前都會先備份在旁邊。
set -euo pipefail
umask 077

DEFAULT_PORT=47615
DIR="${HOME:?}/.config/countmoney"
PHONES="$DIR/phones"
BUNDLE="$DIR/ca.pem"
if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then
  CLAUDE_SETTINGS="$CLAUDE_CONFIG_DIR/settings.json"
  CLAUDE_STATE="$CLAUDE_CONFIG_DIR/.claude.json"
else
  CLAUDE_SETTINGS="$HOME/.claude/settings.json"
  CLAUDE_STATE="$HOME/.claude.json"
fi
CODEX_CONFIG="${CODEX_HOME:-$HOME/.codex}/config.toml"
case "${SHELL:-}" in
  */bash) SHELL_RC="$HOME/.bash_profile" ;;
  *) SHELL_RC="${ZDOTDIR:-$HOME}/.zshrc" ;;
esac
RC_LINE="export CODEX_CA_CERTIFICATE=\"$BUNDLE\" # CountMoney"

fail() { echo "✗ $*" >&2; exit 1; }
has() { command -v "$1" >/dev/null 2>&1; }

# -q：不讀 ~/.curlrc，避免裡面的設定關掉憑證檢查。
request() { curl -q --silent --noproxy '*' --proto '=https' --max-time 10 "$@"; }

backup() {
  [ ! -e "$1" ] || cp -p "$1" "$1.countmoney-$(date +%Y%m%d-%H%M%S).bak"
}

parse_address() {
  ADDRESS="${1#https://}"
  ADDRESS="${ADDRESS%%/*}"
  case "$ADDRESS" in *:*) ;; *) ADDRESS="$ADDRESS:$DEFAULT_PORT" ;; esac
  [[ "$ADDRESS" =~ ^(10\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[01])|192\.168)\.[0-9]{1,3}\.[0-9]{1,3}:[0-9]{1,5}$ ]] ||
    fail "「${1}」不是家用網路的位址，請照手機畫面輸入，例如 192.168.1.23"
}

# 從 stdin 的 JSON 取出一個字串欄位。
field() {
  FIELD="$1" /usr/bin/perl -MJSON::PP -e '
    local $/; my $v = eval { decode_json(<STDIN>)->{$ENV{FIELD}} };
    print $v if defined $v && !ref $v'
}

rebuild_bundle() {
  local all=("$PHONES"/*.pem)
  if [ -e "${all[0]}" ]; then
    cat "${all[@]}" >"$BUNDLE.new"
    mv -f "$BUNDLE.new" "$BUNDLE"
  else
    rm -f "${HOME:?}/.config/countmoney/ca.pem"
  fi
}

# --- 事前檢查：已有別的憑證設定時不覆蓋 ---------------------------------

check_claude() {
  has claude || fail "找不到 claude 指令，請先安裝 Claude Code。"
  local current="${NODE_EXTRA_CA_CERTS:-}"
  [ -z "$current" ] || [ "$current" = "$BUNDLE" ] ||
    fail "這台電腦已設定 NODE_EXTRA_CA_CERTS（${current}），為避免影響原有連線，沒有做任何修改。"
  [ -s "$CLAUDE_SETTINGS" ] || return 0
  BUNDLE="$BUNDLE" /usr/bin/perl -MJSON::PP -e '
    local $/; my $s = eval { decode_json(<STDIN>) } or exit 2;
    ref $s eq "HASH" or exit 2;
    my $v = $s->{env}{NODE_EXTRA_CA_CERTS};
    exit(!defined $v || $v eq $ENV{BUNDLE} ? 0 : 3)' <"$CLAUDE_SETTINGS" ||
    fail "$CLAUDE_SETTINGS 讀不懂，或已設定別的 NODE_EXTRA_CA_CERTS；沒有做任何修改。"
}

check_codex() {
  has codex || fail "找不到 codex 指令，請先安裝 Codex。"
  local current="${CODEX_CA_CERTIFICATE:-}"
  [ -z "$current" ] || [ "$current" = "$BUNDLE" ] ||
    fail "這台電腦已設定 CODEX_CA_CERTIFICATE（${current}），為避免影響原有連線，沒有做任何修改。"
}

# --- Claude Code --------------------------------------------------------

# 只插入或移除一行，其餘內容與順序不變；結果不如預期就不寫入。
edit_claude_settings() { # add | remove
  mkdir -p "$(dirname "$CLAUDE_SETTINGS")"
  ACTION="$1" FILE="$CLAUDE_SETTINGS" BUNDLE="$BUNDLE" STAMP="$(date +%Y%m%d-%H%M%S)" \
    /usr/bin/perl -MJSON::PP -MFile::Copy=cp -e '
    use strict; use warnings;
    my ($file, $key) = ($ENV{FILE}, "NODE_EXTRA_CA_CERTS");
    my $text = "";
    if (-s $file) { open my $in, "<", $file or die; local $/; $text = <$in>; }
    my $old = $text =~ /\S/ ? decode_json($text) : {};
    my $json = JSON::PP->new->canonical->utf8;
    my $want = $json->decode($json->encode($old));
    my $entry = "\"$key\": " . JSON::PP->new->allow_nonref->encode($ENV{BUNDLE});
    if ($ENV{ACTION} eq "add") {
      exit 0 if ($old->{env}{$key} // "") eq $ENV{BUNDLE};
      my $has_env = exists $want->{env} && $text =~ /"env"\s*:\s*\{/;
      $want->{env}{$key} = $ENV{BUNDLE};
      if ($text !~ /\S/) { $text = "{\n  \"env\": {\n    $entry\n  }\n}\n"; }
      elsif ($has_env) {
        my $comma = keys(%{$want->{env}}) > 1 ? "," : "";
        $text =~ s/("env"\s*:\s*\{)/$1\n    $entry$comma/;
      } else {
        my $comma = keys(%$want) > 1 ? "," : "";
        $text =~ s/\{/{\n  "env": {\n    $entry\n  }$comma/;
      }
    } else {
      exit 0 unless ($old->{env}{$key} // "") eq $ENV{BUNDLE};
      delete $want->{env}{$key};
      my $q = quotemeta $entry;
      $text =~ s/\n?[ \t]*$q\s*,// or $text =~ s/,\s*$q// or $text =~ s/\s*$q//;
    }
    my $new = eval { decode_json($text) } or die "無法安全修改 $file\n";
    $json->encode($new) eq $json->encode($want) or die "無法安全修改 $file\n";
    if (-e $file) { cp($file, "$file.countmoney-$ENV{STAMP}.bak") or die; }
    open my $out, ">", $file or die "無法寫入 $file\n";
    print $out $text; close $out or die;'
}

register_claude() { # <服務名稱> <網址> <金鑰>
  claude mcp remove --scope user "$1" >/dev/null 2>&1 || true
  claude mcp add --transport http --scope user "$1" "$2" \
    --header "Authorization: Bearer $3" >/dev/null
}

claude_key() { # <服務名稱>
  [ -s "$CLAUDE_STATE" ] || return 0
  SERVER="$1" /usr/bin/perl -MJSON::PP -e '
    local $/; my $s = eval { decode_json(<STDIN>) } or exit;
    my $v = $s->{mcpServers}{$ENV{SERVER}}{headers}{Authorization} // "";
    print $1 if $v =~ /^Bearer (\S+)$/' <"$CLAUDE_STATE"
}

# --- Codex --------------------------------------------------------------

codex_rest() { # <服務名稱>：印出設定檔去掉這一段後的內容
  [ ! -e "$CODEX_CONFIG" ] || SERVER="$1" /usr/bin/perl -ne '
    if (/^\s*\[/) { $skip = /^\s*\[mcp_servers\.\Q$ENV{SERVER}\E(\.[^\]]*)?\]/ }
    print unless $skip' "$CODEX_CONFIG"
}

write_codex() { # stdin 為新內容；寫回原檔，保留權限與捷徑
  local content
  content="$(cat)"
  mkdir -p "$(dirname "$CODEX_CONFIG")"
  backup "$CODEX_CONFIG"
  printf '%s\n' "$content" >"$CODEX_CONFIG"
}

register_codex() { # <服務名稱> <網址> <金鑰>
  local rest
  rest="$(codex_rest "$1")"
  printf '%s\n\n[mcp_servers.%s]\nurl = "%s"\nhttp_headers = { Authorization = "Bearer %s" }\n' \
    "$rest" "$1" "$2" "$3" | write_codex
}

codex_key() { # <服務名稱>
  [ ! -e "$CODEX_CONFIG" ] || SERVER="$1" /usr/bin/perl -ne '
    if (/^\s*\[/) { $in = /^\s*\[mcp_servers\.\Q$ENV{SERVER}\E\]/ }
    if ($in && /Bearer ([^"\s]+)"/) { print $1; exit }' "$CODEX_CONFIG"
}

add_codex_environment() {
  if [ -e "$SHELL_RC" ] && grep -qxF "$RC_LINE" "$SHELL_RC"; then return; fi
  echo "Codex 要靠環境變數信任手機，需要在 $SHELL_RC 加上這一行："
  echo "  $RC_LINE"
  local answer
  read -r -p "要加上嗎？[Y/n] " answer || answer=n
  case "$answer" in
    [Nn]*) echo "沒有加上。要使用時請自行設定，否則 Codex 連不到手機。" ;;
    *) backup "$SHELL_RC"; printf '\n%s\n' "$RC_LINE" >>"$SHELL_RC" ;;
  esac
}

# --- 動作 ---------------------------------------------------------------

choose_client() {
  if has claude && has codex; then
    local answer
    read -r -p "要連接哪一個？1) Claude Code  2) Codex：" answer || answer=
    case "$answer" in
      1) CLIENT=claude ;;
      2) CLIENT=codex ;;
      *) fail "請輸入 1 或 2。" ;;
    esac
  elif has claude; then CLIENT=claude
  elif has codex; then CLIENT=codex
  else fail "找不到 Claude Code 或 Codex，請先安裝其中一個。"
  fi
}

pair() {
  parse_address "$1"
  choose_client
  "check_$CLIENT"

  local code nonce hello name certificate proof verdict key
  read -r -p "手機上的配對碼：" code || code=
  code="$(printf '%s' "$code" | tr '[:lower:]' '[:upper:]' | tr -cd '0-9A-Z' | tr 'OIL' '011')"
  [ "${#code}" = 20 ] || fail "配對碼應該是 20 個字，請重新執行。"

  # 這一步還不知道對方是誰，所以不檢查憑證，也不送出配對碼。
  nonce="$(/usr/bin/openssl rand -hex 16)"
  hello="$(request --insecure --fail "https://$ADDRESS/pair/hello?nonce=$nonce")" ||
    fail "連不到手機。請確認在同一個 Wi-Fi、手機停在配對畫面，而且配對碼還沒過期。"
  name="$(printf '%s' "$hello" | field name)"
  certificate="$(printf '%s' "$hello" | field certificate)"
  proof="$(printf '%s' "$hello" | field proof)"
  [[ "$name" =~ ^(iphone|ipad|android)-[0-9a-f]{6}$ ]] || fail "手機回應的格式不對。"
  verdict="$(CODE="$code" NONCE="$nonce" NAME="$name" PROOF="$proof" CERT="$certificate" \
    /usr/bin/perl -MDigest::SHA=sha256_hex,hmac_sha256_hex -MMIME::Base64 -e '
    my $finger = sha256_hex(decode_base64($ENV{CERT}));
    my $want = hmac_sha256_hex("countmoney-pair-v1\n$ENV{NONCE}\n$finger\n$ENV{NAME}", $ENV{CODE});
    print $want eq $ENV{PROOF} ? "ok" : "bad"')"
  [ "$verdict" = ok ] ||
    fail "配對碼不對，或連到的不是你的手機。配對碼沒有送出，請核對後重新執行。"

  mkdir -p "$PHONES"
  chmod 700 "$DIR"
  local candidate="$DIR/new.pem"
  { echo "-----BEGIN CERTIFICATE-----"
    printf '%s' "$certificate" | fold -w 64; echo
    echo "-----END CERTIFICATE-----"; } >"$candidate"

  key="$(printf '{"code":"%s"}' "$code" |
    request --fail --cacert "$candidate" -H 'Content-Type: application/json' \
      --data-binary @- "https://$ADDRESS/pair/claim" | field key)" || key=
  [[ "$key" =~ ^[A-Za-z0-9_-]{20,128}$ ]] ||
    fail "手機沒有接受配對，請在手機上重新產生配對碼。"

  mv -f "$candidate" "$PHONES/$name.pem"
  rebuild_bundle
  "register_$CLIENT" "countmoney-$name" "https://$ADDRESS/mcp" "$key" ||
    fail "登記到 $CLIENT 失敗，請在手機上重新產生配對碼後再試。"
  if [ "$CLIENT" = claude ]; then
    edit_claude_settings add ||
      fail "請自行在 $CLAUDE_SETTINGS 的 env 加上 NODE_EXTRA_CA_CERTS，值是 $BUNDLE"
  else
    add_codex_environment
  fi
  verify "$key"
  local app="Claude Code"
  [ "$CLIENT" = claude ] || app="終端機與 Codex"
  echo "✓ 已連接，名稱是 countmoney-${name}。請重新開啟 ${app}。"
  echo "  使用時，手機要停在 CountMoney，並開著「AI 連線」。"
}

verify() { # <金鑰>：金鑰走 stdin，不出現在程序清單
  local status
  status="$(printf 'Authorization: Bearer %s\n' "$1" |
    request --cacert "$BUNDLE" -H @- -H 'Content-Type: application/json' \
      --data '{"jsonrpc":"2.0","id":1,"method":"ping"}' \
      -o /dev/null -w '%{http_code}' "https://$ADDRESS/mcp")" || status=000
  [ "$status" = 200 ] || fail "設定已寫入，但測試連線失敗（${status}）。請確認手機還停在連線畫面。"
}

update() {
  parse_address "$1"
  local file name server key is_done=
  for file in "$PHONES"/*.pem; do
    [ -e "$file" ] || fail "這台電腦還沒有配對過手機。"
    request --fail --cacert "$file" "https://$ADDRESS/pair" >/dev/null || continue
    name="$(basename "$file" .pem)"
    server="countmoney-$name"
    if has claude; then
      key="$(claude_key "$server")"
      if [ -n "$key" ]; then
        verify "$key"
        register_claude "$server" "https://$ADDRESS/mcp" "$key"
        is_done=1
        echo "✓ Claude Code 已改用 $ADDRESS"
      fi
    fi
    key="$(codex_key "$server")"
    if [ -n "$key" ]; then
      verify "$key"
      register_codex "$server" "https://$ADDRESS/mcp" "$key"
      is_done=1
      echo "✓ Codex 已改用 $ADDRESS"
    fi
    [ -n "$is_done" ] || fail "找不到 $server 的設定，請重新配對。"
    echo "  請重新開啟正在執行的 Claude Code 或 Codex。"
    return
  done
  fail "$ADDRESS 不是配對過的手機，或手機沒有開著連線。沒有做任何修改。"
}

remove() {
  local name="${1:-}" file server rest all=()
  for file in "$PHONES"/*.pem; do
    if [ -e "$file" ]; then all+=("$(basename "$file" .pem)"); fi
  done
  [ "${#all[@]}" -gt 0 ] || fail "這台電腦沒有配對過的手機。"
  if [ -z "$name" ]; then
    [ "${#all[@]}" = 1 ] || fail "請指定要移除哪一支：${all[*]}"
    name="${all[0]}"
  fi
  name="${name#countmoney-}"
  [[ "$name" =~ ^[a-z]+-[0-9a-f]{6}$ ]] && [ -e "$PHONES/$name.pem" ] ||
    fail "沒有這支手機。已配對的有：${all[*]}"
  server="countmoney-$name"
  if has claude; then claude mcp remove --scope user "$server" >/dev/null 2>&1 || true; fi
  if [ -n "$(codex_key "$server")" ]; then codex_rest "$server" | write_codex; fi
  rm -f "${HOME:?}/.config/countmoney/phones/${name:?}.pem"
  rebuild_bundle
  if [ ! -e "$BUNDLE" ]; then
    if [ -s "$CLAUDE_SETTINGS" ]; then edit_claude_settings remove; fi
    if [ -e "$SHELL_RC" ] && grep -qxF "$RC_LINE" "$SHELL_RC"; then
      backup "$SHELL_RC"
      rest="$(grep -vxF "$RC_LINE" "$SHELL_RC" || true)"
      printf '%s\n' "$rest" >"$SHELL_RC"
    fi
  fi
  echo "✓ 已移除 ${server}。手機上的 AI 也請一併移除，舊金鑰才會失效。"
}

main() {
  [ "$(uname)" = Darwin ] || fail "目前只支援 macOS。"
  case "${1:-}" in
    update) [ $# = 2 ] || fail "用法：update <手機位址>"; update "$2" ;;
    remove) remove "${2:-}" ;;
    "" | -h | --help) echo "用法：<手機位址>｜update <手機位址>｜remove [手機名稱]" ;;
    *) pair "$1" ;;
  esac
}

# 放在最後：下載不完整時什麼都不會執行。
main "$@"
