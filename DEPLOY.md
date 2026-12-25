# Deploy SPLACES Review with HTTPS

This guide uses a Linux server with systemd, Python 3.11+ at `/usr/bin/python3`, SQLite support, and Caddy. Use a dedicated hostname, such as `review.example.com`, pointing to your server. Allow inbound web traffic on ports 80 and 443. The application itself listens on the loopback interface.

## 1. Install the application

Clone or unpack the repository on the server. On a fresh Debian 12 or Ubuntu 24.04 host, the following commands install the runtime, Caddy and optional FFmpeg. If you already run a web server, keep it and follow the proxy notes below.

```sh
sudo apt-get update
sudo apt-get install python3 caddy ffmpeg curl
/usr/bin/python3 --version
```

Read [install.sh](install.sh) before running it. Run the following from the repository root.

```sh
sudo sh install.sh
sudo systemctl status splaces-review.service --no-pager
curl -fsS http://127.0.0.1:18652/ -o /dev/null
```

The installer creates a dedicated `splaces-review` system account, installs the runtime under `/opt/splaces-review` and starts the [systemd unit](review.service). It leaves your proxy configuration alone. The service creates its own key, database and media store in `/var/lib/splaces-review`. Keep this directory private.

To inspect the files first, run `sh install.sh --stage "$PWD/.private/staged"` as a regular user with a new destination. This only copies the runtime and unit into that directory.

## 2. Connect your domain

Open the [Caddy site block](Caddyfile.example) and change `review.example.com` to your hostname. Copy the block into `/etc/caddy/Caddyfile` using `sudoedit /etc/caddy/Caddyfile`. Preserve other sites already configured there. Then validate and reload.

```sh
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
curl -fsS https://review.example.com/ -o /dev/null
```

With another proxy, pass the whole origin to `http://127.0.0.1:18652`. Preserve the request host, forward the original protocol as `X-Forwarded-Proto` and support byte ranges. Set upload limits and timeouts for the videos you expect. Disable shared caching for this site, including media and API responses. Serve microphone permissions over HTTPS. Keep both the checkout and private storage out of public file servers.

## 3. Sign in and test a share

In a private SSH terminal, read `sudo cat /var/lib/splaces-review/owner.key`. Open `https://review.example.com/#a=YOUR_KEY` on your own computer using your hostname and key. Treat this URL as a password. Use **Share** in the project for every guest invitation.

Create a project and upload a short MP4. Copy a **Client review** link, open it in a private browser window, leave a comment and check that it appears for the owner. Try **View only** in another window to verify that the discussion stays hidden. Anyone with a valid guest link can access the videos in its scope. Use separate projects for different audiences.

## 4. Back up or upgrade

Stop the service before copying its entire private directory. Use a new destination for each backup. Store a protected copy off the server. For an upgrade, download the new code into a fresh folder and run the update command from there.

```sh
sudo systemctl stop splaces-review.service
backup=$(sudo mktemp -d /var/backups/splaces-review.XXXXXXXX)
sudo cp -a /var/lib/splaces-review "$backup/"
printf 'Backup saved under %s\n' "$backup"
sudo sh install.sh --update
sudo systemctl is-active splaces-review.service
```

For a backup alone, run `sudo systemctl start splaces-review.service` after the copy and skip the update. Keep the matching application revision with the backup. To roll back, stop the service, preserve the current data elsewhere, restore the saved directory with its ownership and permissions and run `sudo sh install.sh --update` from the matching revision. Recheck the local URL and a guest link.

## Optional settings

- **Default language.** For a Russian default, change the opening element in `public/index.html` to `<html lang="ru" data-default-language="ru">` before installation. Repeat the change when installing a new checkout. Each browser's saved language takes precedence.
- **Preview cache.** FFmpeg 6+ with libx264 on the service PATH can build a silent preview with short keyframe intervals. Longer videos and servers without FFmpeg use the original file. Allow disk space for originals, derived files and backups.
- **Manual edit markers.** Store `changes/PROJECT_ID.json` under the private data directory. Give the service read access. Use a UTF-8 object up to 1 MiB, keyed by version ID, for example `{"VIDEO_ID":[{"frame":250,"text":"Changed the title"}]}`. Frames start at zero. These markers appear in the internal timeline and stay separate from comments and feedback exports.
- **Troubleshooting.** Inspect `sudo journalctl -u splaces-review.service -n 50 --no-pager` locally. A sign-in screen at the bare URL is expected. Check your hostname, HTTPS and proxy upload limits if a link or upload fails. Keep keys, private links, logs and project data out of issues.
