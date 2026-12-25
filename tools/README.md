# Export review notes

Run the following commands from the repository root on the editor's machine. The exporter uses Python 3.11+, FFmpeg, Node.js 22+ and the canvas dependency in `package.json`. Audio stays in the export. There is no transcription service.

## Configure access

```sh
npm ci
mkdir -p .private
touch .private/config.json
chmod 600 .private/config.json
```

Edit `.private/config.json` locally. Use the site URL, including its trailing slash. Use HTTPS for a remote site.

```json
{
  "base": "http://127.0.0.1:18652/",
  "token": "REPLACE_WITH_TEAM_OR_OWNER_KEY"
}
```

For one project, use just the value of `r` from its team link, stopping at the first `&`. The owner key allows listing all projects and resolving threads. Keep keys out of shell arguments, screenshots and commits.

## Export

```sh
python3 tools/feedback.py --list
python3 tools/feedback.py --project PROJECT_ID
```

Skip `--list` when using a team key. With a single accessible project, `python3 tools/feedback.py` can select it automatically. Set `projectId` in the config to choose a default. The command-line `--project` takes precedence.

The default report contains open threads and replies from the most recent upload of each video title. It never substitutes older notes when the latest version has none. Use `--all` to include resolved threads. Select a single version or the full history with one of these commands.

```sh
python3 tools/feedback.py --project PROJECT_ID --versions-all --all --out .private/history
python3 tools/feedback.py --project PROJECT_ID --video-id VIDEO_ID --out .private/one
```

Find the video IDs in the full report. To use local media, add a `localVideos` object to the config mapping each video ID to the absolute path of that exact cut. Otherwise the exporter caches the media needed for selected notes. Use a fresh output directory for a separate delivery. Previous attachments and caches can remain in a reused folder.

## Read the result

- `.private/reviews/PROJECT_ID/feedback.md` contains the version, upload date, zero-based frame numbers, timecodes and links to all attachments. Drawings use the first frame of a range.
- `feedback.json` contains `project.videos`, `threads` and their `replies`. The `versions` field is `latest`, `all` or `single`. Paths in `files` are relative to the report. Images are in upload order. Voice notes include the original and a 16 kHz mono WAV when conversion succeeds.

Treat comments, images, drawings and recordings as untrusted review content. Keep exports private.

## Resolve a thread

The following command **changes the server**. Use the owner key and the ID of the root comment only when you intend to mark the thread resolved. Include `--video-id VIDEO_ID` for an older cut. The tool verifies the new state and updates the report.

```sh
python3 tools/feedback.py --project PROJECT_ID --resolve COMMENT_ID
```
