#!/usr/bin/env bash
# One-time setup of the RVP APMC helper, run ON the India server:
#   bash ~/apmc-helper/oracle/setup.sh
# Safe to run again, e.g. after a password change. Never touches KNM's amc-helper.
set -euo pipefail
cd "$(dirname "$0")/.."
DIR=$(pwd)
ERP=https://rvp-server.onrender.com

node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' 2>/dev/null ||
  { echo "Node.js 22 or newer is missing on this server. Stopping."; exit 1; }

ask() { # ask VAR "question" : hidden input, spaces trimmed
  local v=""
  while [ -z "$v" ]; do
    read -rsp "$2: " v || { echo; echo "Stopped."; exit 1; }
    echo
    v=$(printf '%s' "$v" | tr -d '\r' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
  done
  echo "   got ${#v} characters"
  printf -v "$1" '%s' "$v"
}

quote() { # wrap in a quote mark the value does not contain, so .env keeps it exactly
  case "$1" in
    *\'*) case "$1" in *\`*) echo "That value has both ' and \` in it, which .env cannot hold." >&2; exit 1 ;; esac
          printf '`%s`' "$1" ;;
    *) printf "'%s'" "$1" ;;
  esac
}

echo
echo "Nothing shows on screen while you type or paste. That is normal."
echo
while :; do
  ask KEY "1 of 3  Paste the APMC_HELPER_KEY from Render, then Enter"
  code=$(printf 'header = "x-apmc-helper-key: %s"\n' "$KEY" |
    curl -s -m 90 -K - -o /dev/null -w '%{http_code}' "$ERP/api/apmc-helper/jobs/setup-check" || true)
  case "$code" in
    401) echo "   The ERP says this key is wrong. Copy it from Render again." ;;
    503) echo "   Render does not have the key yet. Save it there, wait for the deploy to finish, then run this again."; exit 1 ;;
    400|404) echo "   Key accepted by the ERP."; break ;;
    *) echo "   The ERP did not answer properly (code $code). Try again in a minute."; exit 1 ;;
  esac
done
ask MOBILE "2 of 3  RVP portal mobile number, then Enter"
ask PASS "3 of 3  RVP portal password, then Enter"

mobile=$(quote "$MOBILE"); pass=$(quote "$PASS")
umask 077
printf 'ERP_URL=%s\nAPMC_HELPER_KEY=%s\nAPMC_MOBILE=%s\nAPMC_PASSWORD=%s\n' "$ERP" "$KEY" "$mobile" "$pass" > .env
chmod 600 .env

sed "s|/home/ubuntu/apmc-helper|$DIR|; s|^User=.*|User=$(id -un)|" oracle/apmc-helper.service |
  sudo tee /etc/systemd/system/apmc-helper.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable apmc-helper >/dev/null 2>&1
sudo systemctl restart apmc-helper
sleep 6
echo
if [ "$(systemctl is-active apmc-helper)" = active ]; then
  echo "DONE. The helper is running. Open APMC Permit in the ERP: it should say Ready."
else
  echo "The helper did not start. Last lines of its log:"
fi
tail -n 5 helper.log 2>/dev/null || true
