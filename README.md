# SPLACES Review

Self-hosted video review for editors and their clients. Share an MP4, draw on a frame, record a voice note, and compare two cuts side by side. Reviewers open a link in their browser without creating an account.

[Run locally](#run-locally) · [Deploy with HTTPS](DEPLOY.md) · [Export feedback](tools/README.md) · [MIT license](LICENSE)

![SPLACES Review with an annotated frame, a range comment and two versions of a sample film](docs/review.png)

## Run locally

Use Python 3.11 or later with SQLite support. The web app ships ready to run. No build step, API keys or subscription required.

[Download the ZIP](https://github.com/splaces-studio/splaces-review-selfhosted/archive/refs/heads/main.zip) and unpack it, or clone the repository.

```sh
git clone https://github.com/splaces-studio/splaces-review-selfhosted.git
cd splaces-review-selfhosted
python3 -B server.py --open
```

Run the last command inside the unpacked folder if you downloaded the ZIP. Keep the terminal open while reviewing. Press **Ctrl+C** to stop. Use the same command and folder to reopen your library.

**First sign-in.** The app opens a local owner session in your default browser. If the browser does not open, read `.private/local/owner.key` privately and replace `YOUR_KEY` in `http://127.0.0.1:18652/#a=YOUR_KEY`. The key grants access to every project. Keep the key and owner URL private.

**Language.** Use **EN / RU** at the top of the page, including the sign-in screen. The default is English. The browser remembers your choice on this site. Switching languages keeps your current frame, comparison and comment draft. Project names, video titles and feedback stay in their original language.

**Sharing outside your computer.** Local links only work on that computer. To invite remote reviewers, [set up a server with HTTPS](DEPLOY.md). Use **Share** in the project to create a guest link.

## Review a cut

1. Create a project and click **Upload MP4**. For reliable frame stepping, use constant-frame-rate H.264 video with AAC audio in an MP4 container. Check the detected frame rate. The app accepts files up to 4 GiB. A proxy may have a lower limit.
2. Hover over the timeline to preview a frame without moving the playhead. Press **Space** to play or pause. Use **← / →** to step one frame and **Shift + ← / →** to jump one second. Click the timecode to go to a specific frame.
3. Type a comment or set a range with **[ ]**. Press **D** to draw. Paste a screenshot, drop an image or use the image button. Each comment or reply can include four images and a voice note, up to 10 MiB combined. Recording requires microphone permission and HTTPS or localhost.
4. Click **New version** to upload another cut of the same video. Each cut has its own discussion. **Compare** plays two versions together. The right player (B) controls the timeline and receives new comments. Choose either side for audio.
5. Turn on **Edits** to see markers from an older cut. Times are adjusted for frame rate. Check the picture if the edit has shifted. **Copy comments** carries selected threads forward with their replies, drawings, audio and screenshots. The originals stay on the previous cut.

## Choose a link

Each link opens the **whole project**. A link to a specific frame sets the starting position. Anyone who receives the link can forward it.

| Share option | Video access | Discussion |
| --- | --- | --- |
| Team | All versions and comparisons | All team and client threads |
| Client review | Latest version of each video | Feedback shared through the client link and replies to it |
| Client review → View only | Latest version of each video | No comments or drawing tools |

The client link follows the newest upload of each video. A fresh cut starts with an empty client discussion. **Replace link and revoke the old one** invalidates the selected audience link. Other audiences keep their links.

## Storage and tools

- The server binds to `127.0.0.1`. Change the data directory or port with `--data /absolute/private/path` and `--port 18652`. Keep private data outside the web root.
- Back up the entire data directory, including `owner.key`, `kadr.sqlite3` and `media/`. Stop the service before copying it. Replacing the owner key invalidates sessions and guest links.
- Optional FFmpeg 6+ with libx264 makes timeline previews faster. The browser can use the original video while a preview is being prepared or when FFmpeg is unavailable.
- The [feedback exporter](tools/README.md) saves Markdown, JSON, annotated frames and audio for the edit. Optional manual timeline notes are covered in the [deployment guide](DEPLOY.md).

## Development

Run the server tests with Python alone.

```sh
python3 -B -m unittest discover -s tests
```

For the optional export and browser tests, install Node.js 22+, npm, Google Chrome and FFmpeg with libx264 and `-display_rotation` support. Leave local port 18655 free. Tests use synthetic footage and temporary projects.

```sh
npm ci
npm run test:media
npm run test:browser
```

`npm run icons` rebuilds the included Lucide icons. Their original [license notices](public/icons.js) are retained. The app code is released under the [MIT license](LICENSE).
