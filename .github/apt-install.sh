#!/usr/bin/env bash
# Install Ubuntu packages on a GitHub-hosted runner without hanging on a slow mirror:
#   .github/apt-install.sh ffmpeg
#
# The runner's first mirror is at times slow without being down, and apt then waits for as long as the job
# may run: its own timeout fires only when no data arrives at all, so a trickle never trips it and the next
# mirror is never tried (actions/runner-images#14823, #15040). So each step that uses the network is given a
# total time here. When it runs out, or apt fails, the mirror tried first goes to the end of the runner's list
# and everything is tried again; what was downloaded already is kept. The install itself then uses only
# the downloaded files, and is not cut off (killing dpkg halfway leaves a broken install).
set -euo pipefail

[ $# -gt 0 ] || { echo "usage: $0 <package>..." >&2; exit 2; }

ATTEMPTS=3
UPDATE_SEC=60   # normally a few seconds
DOWNLOAD_SEC=90 # with the update and the install, normally under 35 s in all
MIRRORS=${APT_MIRRORS:-/etc/apt/apt-mirrors.txt} # "<url>\tpriority:<n>" a line; the lowest is tried first

apt=(env DEBIAN_FRONTEND=noninteractive apt-get -qq -o DPkg::Lock::Timeout=30)

fetch() {
  sudo timeout -k 5 "$UPDATE_SEC" "${apt[@]}" update &&
    sudo timeout -k 5 "$DOWNLOAD_SEC" "${apt[@]}" install -y --no-install-recommends --download-only "$@"
}

# The mirror with the lowest priority number gets one above the highest.
next_mirror() {
  [ -f "$MIRRORS" ] || return 0
  local list
  list=$(awk -F 'priority:' '
    { line[NR] = $0; if (NF > 1) { p = $2 + 0; if (!first || p < low) { low = p; first = NR }; if (p > high) high = p } }
    END { for (i = 1; i <= NR; i++) { if (i == first) sub(/priority:[0-9]+/, "priority:" (high + 1), line[i]); print line[i] } }
  ' "$MIRRORS")
  printf '%s\n' "$list" | sudo tee "$MIRRORS"
}

for ((i = 1; ; i++)); do
  if fetch "$@"; then break; fi
  if ((i == ATTEMPTS)); then
    echo "::error::apt could not download $* in $ATTEMPTS attempts"
    exit 1
  fi
  echo "::warning::apt failed or was too slow (attempt $i of $ATTEMPTS): trying again, another mirror first"
  next_mirror
done

sudo "${apt[@]}" install -y --no-install-recommends --no-download "$@"
