# NAVFLIX: project update

Written 28 December 2026, from the code, the git history and the saved Claude Code build chats.
For how each feature works, see [README.md](README.md).

## Where things stand

| | |
| --- | --- |
| Version | 1.1.1 |
| Branch | `development`, last commit `dda81ab` (13 September 2026) |
| Repo | https://github.com/NaviduRoshika/NAVFLIX |
| Uncommitted code | None before this file was added |
| Unpushed commits | None as of the last push on 13 September 2026. GitHub itself was not checked for anything newer |
| This copy | `Data 2 HDD/dfl lap bkp/NAVFLIX` |

No code was left half-finished. The last request in the chat, subtitles downloaded mid-film not
showing, was fixed, tested against a stand-in VLC and pushed in 1.1.1.

## What it is

A local app that turns folders of films and TV series into a library, and plays them through VLC in
timed sittings (60 minutes by default), remembering the exact second you stopped. It is a Node.js
server with web pages and no npm packages.

## What has been built

- **Watching:** separate collections with their own episode length, Continue watching, mark as watched (title, season or series), rewatch
- **Library:** film/series detection with manual override, search, All films view, watched and tag filters, hide unavailable folders
- **Details:** resolution, codecs and tracks read from each file; cast, director and rating looked up
- **Artwork:** posters and episode pictures, and an Artwork page you start and stop yourself
- **Subtitles:** download, choose, re-sync and re-time; downloads apply to the film already playing
- **Sound:** audio track picker, even out the volume
- **Phone remote:** QR pairing, playback, sound and subtitle controls (off by default)
- **Safety:** daily backups, export/import of progress, requests from other websites refused
- **Installing:** Windows installer, Linux install script, portable-drive launchers

## Still open

- [ ] **Choose a new name and look before going public.** The chat warned that "NAVFLIX" in red block
      letters looks too much like Netflix. It suggested *Intermission*, *Sitting* or *Interval*, with
      amber (`#f0a500`) instead of red. None was picked, and the code still has the old name and red
      wordmark. The rename also touches the launchers, manifest, icons, installer and repo name.
- [ ] **Test the Linux installer.** It was written on Windows and never run on Linux in the chat.
- [ ] **Check the audio track picker.** The right option is sent to VLC, but nobody confirmed which
      track plays. Test it on a film with two audio tracks.
- [ ] **Set up the library on Linux.** Saved folders point to `D:/` and `F:/`. Add them again here;
      watch progress can come across with Export/Import, which matches on file names.
- [ ] **Trace the Open Graph commit.** `.git/COMMIT_EDITMSG` says "Add an Open Graph card so shared
      links preview with an image" (13 September, 19:29), but that commit is not in this copy's
      history and the main page has no such tags. To look for it:

      git fetch --all
      git log --all --oneline --grep="Open Graph"

- [ ] **Settle "Nerdvana".** The name is not in the code or in the sessions read. If the app was renamed
      later, a newer copy may exist in another folder or repo.

## Ideas suggested but not built

- One watch history across all collections (it is recorded per collection today)
- Subtitle size control
- Ending a sitting at a chapter break instead of mid-scene

## Running it on Linux

Needs Node.js 18+ and VLC. From this folder:

    bash start.sh

Or install it with a menu entry and its own window (Chrome or Chromium needed for the window):

    bash installer/linux/install.sh

It opens at http://localhost:6280, or the next free port.

## Not in git, so back it up

- `data/`: library, watch progress, artwork and subtitles. `state.json` was last saved on 13 September 2026.
- `installer/dist/`: the built Windows installers. `NAVFLIX-Setup-1.1.1.exe` is the current one and
  1.1.0 is out of date. Rebuilding needs Windows (Inno Setup and the .NET compiler).

On the old work laptop, the launcher `NAVFLIX.exe` kept being deleted after install. The chat's tests
pointed to CrowdStrike, not an installer fault. Windows may also warn that the installer is unsigned.

## Main files

| File | What it does |
| --- | --- |
| `server.js` | Server, library scanning, VLC control, progress |
| `public/index.html` | The main app |
| `public/remote.html` | Phone remote |
| `probe.js` | Reads media details from MKV and MP4 files |
| `qr.js` | QR code for pairing the phone |
| `check.js` | Syntax check for the pages (`npm run check`) |
| `installer/` | Windows and Linux installers |

## The build chats

In `Data 2 HDD/dfl lap bkp/Claude/.claude/projects/`:

| File | Notes |
| --- | --- |
| `D--ToMove-NAVFLIX/6d7519ca-….jsonl` | Most complete: 20 August to 14 September 2026 |
| `C--Users-navidur-NAVFLIX/0ee87895-….jsonl` | Same chat up to 13 September, before the move |
| `F--NAVFLIX/3f7f8eb9-….jsonl` and `aa3bdd7e-….jsonl` | Older sessions, not read for this file |

From 13 September onwards these chats are mostly about recovering a failing external drive.

## Commit history

| Commit | Date | Change |
| --- | --- | --- |
| `dda81ab` | 2026-09-13 | 1.1.1 |
| `1963d84` | 2026-09-13 | Apply a downloaded subtitle to the film already playing |
| `1e1e253` | 2026-09-13 | Install NAVFLIX on Linux the same way: menu entry, its own window, and closing it stops the server |
| `de06a56` | 2026-09-13 | Show the version in the app and stamp it through the installer, and build into installer/dist |
| `212b39b` | 2026-09-13 | Hide folders whose drive is not plugged in, remembered between launches |
| `fa7cd33` | 2026-09-13 | Artwork page you start and stop, port 6280 with fallback, the address at the foot of the app, bundled Inter typeface, a Windows installer, and never start with an empty library over one that cannot be read |
| `26aea10` | 2026-09-10 | Settings only shows a folder's options when opened from that folder, with section links |
| `9c3f8e0` | 2026-09-10 | Drop em dashes from everything the app displays |
| `f34059e` | 2026-09-10 | Refuse requests from other websites and rebound hostnames |
| `06f56ff` | 2026-09-10 | Save and restore your progress as one portable file |
| `98afe0a` | 2026-09-09 | Make Manage findable: search, A-Z, and open on the current folder |
| `bdb3938` | 2026-09-09 | Tag folders with your own labels, and give Manage room to show them |
| `737bfce` | 2026-09-09 | Let a folder be told what it is when the filenames mislead |
| `66d737e` | 2026-09-09 | List every film in the library, its folder set aside |
| `3c115a1` | 2026-09-09 | Play something already watched from the beginning |
| `679b6b8` | 2026-09-09 | Fill the library in on its own, and keep it quick while doing it |
| `8497402` | 2026-09-08 | Widen episode detection, count real artwork, protect saves, read details in the background |
| `faef1c3` | 2026-09-08 | Fill the library in on its own, and stop trusting a single state file |
| `2726c77` | 2026-09-07 | Filter the Library by watched as well as by kind |
| `5f393a2` | 2026-09-07 | Stop the billboard sliding under the nav on a short window |
| `3fefd04` | 2026-09-07 | Re-time is a setting you can see, not a nudge that compounds |
| `aabed46` | 2026-09-05 | Continue watching: three cards for what you were in the middle of |
| `85a030c` | 2026-09-05 | Sound and subtitle controls on the phone remote |
| `dc21f75` | 2026-09-05 | Guess the lone untagged subtitle even when it is a picture |
| `fa0c5fc` | 2026-09-05 | Stop reading a gigabyte of video to draw a list of folder names |
| `56702a4` | 2026-09-05 | Put the pairing QR one click away in the top bar |
| `870dde6` | 2026-09-05 | Drop the +n more tab; the Library link is right there |
| `a91c6d0` | 2026-09-04 | Drop the stray question mark from the Guide button |
| `fb64e4d` | 2026-09-04 | Add folders in batches, and order the tabs by what you watched last |
| `3a4bf89` | 2026-09-04 | Show what is actually inside each file |
| `f99a17e` | 2026-09-04 | Use the year to tell a remake from the original |
| `82cbbbd` | 2026-09-04 | Say "mark as watched" on the billboard and the remote too |
| `a8585f8` | 2026-09-04 | Call the card button what it does: mark as watched |
| `625f866` | 2026-09-04 | Give each episode its own picture |
| `3436b6a` | 2026-09-04 | Show something while the library is being read, and read it faster |
| `fd9933d` | 2026-09-04 | Ignore addresses a phone cannot reach when building the pairing QR |
| `ca5177d` | 2026-09-04 | Pair the phone remote by scanning a QR code |
| `e22c8db` | 2026-09-04 | Watch a folder of films as a timed series |
