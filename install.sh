#!/bin/sh
# Install only the files needed by the app. No network calls or proxy changes.
set -eu
cd "$(dirname "$0")"
mode=install
root=
case "$#:${1-}" in
  0:) ;;
  1:--update) mode=update ;;
  2:--stage)
    mode=stage
    case "$2" in
      /*) root=$2 ;;
      *) echo "Use an absolute path for staging." >&2; exit 2 ;;
    esac
    if [ -e "$root" ] || [ -L "$root" ]; then
      echo "Choose a new directory for staging." >&2; exit 2
    fi
    ;;
  *) echo "Usage: sh install.sh [--update | --stage /new/directory]" >&2; exit 2 ;;
esac
app=$root/opt/splaces-review
unit=$root/etc/systemd/system/splaces-review.service
files="app.js changes.js compare.js drawing.js i18n.js icons.js images.js index.html
       main.css mark.svg preview.js ru.js share.js upload.js voice.js"
for f in server.py review.service LICENSE $files; do
  case "$f" in server.py|review.service|LICENSE) ;; *) f=public/$f ;; esac
  if [ ! -f "$f" ] || [ -L "$f" ]; then echo "Missing or unexpected file: $f" >&2; exit 1; fi
done

if [ "$mode" != stage ]; then
  if [ "$(id -u)" != 0 ] || [ ! -d /run/systemd/system ]; then
    echo "Run as root on a Linux host using systemd." >&2; exit 1
  fi
  /usr/bin/python3 -I -B -c 'import sqlite3, sys; sys.exit(0 if sys.version_info >= (3, 11) else "Python 3.11+ required")'
  if [ "$mode" = install ]; then
    for target in "$app" "$unit" /var/lib/splaces-review; do
      if [ -e "$target" ] || [ -L "$target" ]; then
        echo "Existing path: $target. For this installation use --update after a backup." >&2; exit 1
      fi
    done
    if id splaces-review >/dev/null 2>&1 || getent group splaces-review >/dev/null; then
      echo "Account or group splaces-review already exists. Review it before installing." >&2; exit 1
    fi
    useradd --system --user-group --home-dir /var/lib/splaces-review --no-create-home --shell /usr/sbin/nologin splaces-review
  else
    test -f "$app/server.py" && test -f "$unit" && test -f /var/lib/splaces-review/owner.key ||
      { echo "No previous installation found." >&2; exit 1; }
    systemctl stop splaces-review.service
  fi
else
  mkdir -p "$root/etc/systemd/system"
fi

install -d -m 0755 "$app" "$app/public"
install -m 0644 server.py LICENSE "$app/"
for f in $files; do install -m 0644 "public/$f" "$app/public/$f"; done
install -m 0644 review.service "$unit"
if [ "$mode" = stage ]; then
  echo "Staged runtime under $root"
  exit 0
fi
systemctl daemon-reload
systemctl enable --now splaces-review.service
echo "SPLACES Review is installed on 127.0.0.1:18652. Follow DEPLOY.md to enable HTTPS."
