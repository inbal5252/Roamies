#!/bin/bash
# Update Jarvis: pull the latest source, rebuild the dev app, restart it. Run only by the panel's Update Jarvis
# button (sidecar/jarvis-update.mjs); it takes no arguments and reads only these environment variables:
#   ROAMIES_SRC_DIR   the source checkout (default ~/Developer/roamies-src)
#   ROAMIES_APP_PID   the running app's process id, which is waited for before the new build starts
# Output protocol, one line each: "STEP <text>" progress, "FAIL <plain English>" the reason it stopped, "DONE".
# Everything is inside main() and the script exits straight after it, so bash never reads a changed copy of this
# file halfway (the git pull below can replace it).
BRANCH="jarvis/integration"

main() {
  export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
  local src="${ROAMIES_SRC_DIR:-$HOME/Developer/roamies-src}"
  src="${src/#\~/$HOME}"
  fail() { echo "FAIL $1"; exit 1; }

  echo "STEP Checking the source folder"
  [ -d "$src/.git" ] || fail "I can't find the Jarvis source folder at $src. Nothing was changed."
  cd "$src" || fail "I can't open $src. Nothing was changed."
  command -v git >/dev/null || fail "git isn't installed on this Mac, so I can't update. Nothing was changed."
  [ "$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" = "$BRANCH" ] || fail "The source folder isn't on the $BRANCH branch, so I won't touch it. Nothing was changed."
  # Tracked files only: build output and other new files don't block an update.
  if [ -n "$(git status --porcelain --untracked-files=no 2>/dev/null)" ]; then
    fail "There are unsaved changes in the source folder, so I stopped. Ask whoever helps you with Jarvis to save or discard them first. Nothing was changed."
  fi

  echo "STEP Downloading the latest version"
  git fetch origin "$BRANCH" 2>&1 || fail "I couldn't reach GitHub. Check the internet and try again. Your Jarvis wasn't changed."
  local before; before="$(git rev-parse HEAD)"
  git merge --ff-only "origin/$BRANCH" 2>&1 || fail "The source folder has changes of its own that don't fit the latest version. Ask whoever helps you with Jarvis. Your Jarvis wasn't changed."
  local after; after="$(git rev-parse HEAD)"
  [ "$before" = "$after" ] && echo "STEP Already on the latest source; rebuilding anyway"

  echo "STEP Building Jarvis (this takes a few minutes)"
  cd showcase/tauri || fail "The source folder looks incomplete. Your Jarvis wasn't changed."
  command -v cargo >/dev/null || fail "The build tools (Rust) aren't installed on this Mac. Your Jarvis wasn't changed."
  ./build.sh dev 2>&1 || fail "The build didn't work, so I kept your current Jarvis running. The last lines above say why; save them for whoever helps you."
  local bin="$PWD/src-tauri/target/debug/roamies"
  [ -x "$bin" ] || fail "The build finished but the app is missing. I kept your current Jarvis running."

  echo "STEP Restarting Jarvis"
  # A separate background launcher: it outlives this script and the app being quit, waits for the old app to be
  # gone (up to 30 s), then starts the new one. If the old one never quits, nothing is started twice.
  nohup bash -c '
    pid="$1"; bin="$2"
    if [ -n "$pid" ]; then
      for _ in $(seq 1 60); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
      kill -0 "$pid" 2>/dev/null && exit 1
    fi
    sleep 1
    exec nohup "$bin" >/dev/null 2>&1
  ' _ "${ROAMIES_APP_PID:-}" "$bin" >/dev/null 2>&1 </dev/null &
  echo "DONE"
  exit 0
}

main "$@"
exit $?
