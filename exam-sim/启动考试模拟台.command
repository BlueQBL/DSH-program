#!/bin/bash
# ---------------------------------------------------------------
#  Zhu-Juan exam simulator - one-click launcher (macOS / Linux)
#
#  Two things this file must get right on macOS:
#
#  1) LINE ENDINGS MUST BE LF ONLY. If this file has CRLF, bash reads
#     the shebang as "/bin/bash\r" and fails with:
#       zsh: /path/xxx.command: bad interpreter: /bin/bash^M
#     (test/launch.test.js checks for \r bytes so this can't regress)
#
#  2) PATH: when launched from Finder, the shell gets a minimal PATH
#     (/usr/bin:/bin:/usr/sbin:/sbin), so node installed by Homebrew
#     or nvm is invisible -> "works in Terminal, does nothing when
#     double-clicked". We prepend the usual locations and load nvm.
#
#  Chinese messages are printed by scripts/launch.js, which writes
#  UTF-8 and works the same on every platform.
# ---------------------------------------------------------------
cd "$(dirname "$0")" || exit 1

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/local/sbin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
if [ -d "$HOME/.nvm" ]; then
  export NVM_DIR="$HOME/.nvm"
  # shellcheck disable=SC1091
  [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1
fi
if [ -d "$HOME/.volta" ]; then
  export VOLTA_HOME="$HOME/.volta"
  export PATH="$VOLTA_HOME/bin:$PATH"
fi

if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "  [x] Node.js not found."
  echo "      This tool needs Node.js 18+ : https://nodejs.org/"
  echo "      Install it, then double-click this file again."
  echo ""
  echo "  Press Enter to close this window."
  read -r _
  exit 1
fi

node "scripts/launch.js"
status=$?

if [ "$status" -ne 0 ]; then
  echo ""
  echo "  Startup failed, exit code $status. See the message above."
  echo "  Press Enter to close this window."
  read -r _
fi
exit "$status"
