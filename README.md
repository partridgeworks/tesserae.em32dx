# Tesserae for the Samsung EM32DX

A [Tesserae](https://docs.tesserae.ink) dashboard client for Samsung's 32"
colour e-paper panel: the **EM32DX**, an E Ink Spectra 6 panel running Tizen 8.0.
The panel hangs in portrait on the wall and runs on its own battery.

The client is a signed Tizen web app. It is installed through the panel's
**Custom** content source. Each time the panel wakes, the app:

1. checks in with your Tesserae server over the v1 REST device API;
2. downloads the dashboard frame (if it changed) and paints it pixel for pixel;
3. reports battery level and signal;
4. sets the panel's **own** wake-up alarm for when Tesserae says it is next needed;
5. puts the panel into full, Wi-Fi-off deep sleep.

No phone app, Wake-on-LAN, network standby or button-pressing robot is involved.
A press of the panel's power button wakes it for an ad-hoc update, and reaches
Tesserae as a button (`power`: by default the next page of a lineup).

The last dashboard is also kept on the panel. An unchanged one is repainted from
that copy without a download, and when Tesserae cannot be reached the copy is
shown, marked as old, while the panel tries again less and less often.

**Why it matters.** The usual way to drive this panel needs network standby,
which drains the battery in about two days. This app's full sleep with a
self-scheduled wake costs about 1 % of the battery per wake. At two dashboards
a day that's an estimated **4–7 weeks per charge**.

> **Status (14 December 2026):** v0.1.7 runs in production on an EM32DX on
> firmware S-RSEDWWC-1061.0, with two scheduled updates a day plus button
> wakes. Battery life is being logged. Everything we learned about the panel,
> including its quirks, the deep-sleep solution, battery measurements and
> sources, is in **[docs/TECH-DETAILS.md](docs/TECH-DETAILS.md)**.

---

## Contents

- [How it works](#how-it-works)
- [What you need](#what-you-need)
- [Repository layout](#repository-layout)
- [Setup](#setup)
  1. [Samsung account](#1-samsung-account)
  2. [Tizen Studio and the Samsung extensions](#2-tizen-studio-and-the-samsung-extensions)
  3. [First-time panel setup](#3-first-time-panel-setup)
  4. [Developer Mode and the panel's DUID](#4-developer-mode-and-the-panels-duid)
  5. [The Partner certificate](#5-the-partner-certificate)
  6. [The device kind on your Tesserae server](#6-the-device-kind-on-your-tesserae-server)
  7. [Configure, build and sign](#7-configure-build-and-sign)
  8. [Host the install files](#8-host-the-install-files)
  9. [Install on the panel](#9-install-on-the-panel)
  10. [Register in Tesserae](#10-register-in-tesserae)
  11. [Schedule, then hang it](#11-schedule-then-hang-it)
- [Day-to-day use](#day-to-day-use)
- [Updating the app](#updating-the-app)
- [Battery monitoring](#battery-monitoring)
- [Development](#development)
- [Configuration reference](#configuration-reference)
- [Troubleshooting](#troubleshooting)
- [Security notes](#security-notes)
- [Credits and licence](#credits-and-licence)

---

## How it works

```
 panel alarm ──cold boot──► Samsung launcher ──starts app──► app
     ▲                                                     │
     │  check in with Tesserae ─► arm next alarm at once ─► fetch PNG ─► paint 1:1
     │  wait for the e-paper refresh to settle (≥150 s after load, ≥60 s after paint)
     │  idle timer 5 min · network standby OFF · goToSleep()
     └──────────────── full sleep, Wi-Fi off ◄─────────────┘
```

- **The panel can wake itself.** Samsung's E-Paper API
  (`webapis.epaper.setScheduleWakeupTime`) sets an alarm up to a week ahead, and
  `goToSleep()` enters full sleep. Both need a certificate at Samsung's
  **Partner** privilege level. An ordinary free Samsung account can get one for a
  single panel.
- **Every wake is a cold boot.** The app declares Samsung VXT Player's metadata,
  so the panel's launcher starts it on every boot: scheduled alarm and power
  button alike. A Tizen alarm is kept as a silent backup.
- **Tesserae decides when.** The app sleeps until the server's `wake_at` or
  `next_poll_s`. Tesserae's "wake every" is a ceiling, and lineup pushes pull the
  wake earlier. So with "wake every" at 24 h and a lineup at 06:00 and 09:00, the
  panel wakes twice a day.
- **Frames come pre-rotated.** Tesserae's `circuitpython_png` renderer turns the
  1440×2560 portrait dashboard into the panel's native 2560×1440 buffer, already
  dithered to the six inks. The app shows it pixel for pixel.

The full story is in [TECH-DETAILS §5](docs/TECH-DETAILS.md#5-the-deep-sleep-problem).
It includes the alternatives (SwitchBot, MDC, network standby) and the four traps
that each cost a test run.

---

## What you need

| | |
|---|---|
| Panel | Samsung **EM32DX** (LH32EMDIBGBXEN). The EM32DX-A should work too, but is untested. Tested on firmware 1061.0; Frame's notes cover 1130.7 |
| Phone | Samsung **E-Paper** app (iOS 15+ / Android 10+). It sets the panel up over Bluetooth |
| Computer | macOS (Apple Silicon is fine), Linux or Windows, for Tizen Studio. **Node 18+** for the tests and the dev server |
| Accounts | A free **Samsung Account** |
| Server | A **Tesserae** server (tested with 0.562) on the same network, or one the panel can route to |
| Hosting | Somewhere on the LAN that serves the install files with `Content-Length`. The Tesserae host is fine |
| Optional | A DHCP reservation for the panel and for your development machine |

---

## Repository layout

| Path | What it is |
|---|---|
| `app/` | The Tizen web app: `config.xml` (manifest), `config.json` (settings packaged with it), `index.html`, `js/`, `css/` |
| `app/js/tesserae-client.js` | Tesserae v1 REST client: discover, register, frame (ETag), status, log, download |
| `app/js/cycle.js` | One wake: pairing, frame / 304 / 204 / 401 handling, backoff, sleep plan |
| `app/js/platform/tizen.js` | Everything Samsung: identity, battery, clock, alarms, idle timer, standby, sleep |
| `app/js/platform/sim.js` | The same interface in desktop Chrome, with deep sleep simulated |
| `tools/package.sh` | Build, sign and write `dist/TessEM32dx.wgt` plus `dist/sssp_config.xml` |
| `tools/dev-server.js` | Mock Tesserae, the app, and `/install/` for the panel's launcher; `--proxy` to a real server |
| `tools/batterylog.py` | Battery and wake logger for the Tesserae host (cron) |
| `server/hardware/samsung/em32dx.json` | The Tesserae device kind `samsung_em32dx` |
| `test/` | Node tests (`npm test`) |
| `docs/TECH-DETAILS.md` | Everything we learned about the panel |

---

## Setup

Steps marked **(panel)** need the panel on the network. The rest can be done
before it arrives.

### 1. Samsung account

1. Create a free Samsung Account at <https://account.samsung.com>, if you don't have one.
2. Sign in once at <https://developer.samsung.com> and accept the developer terms.

That's the whole "developer account": no fee, no application, no Seller Office
and no partner programme. Samsung's docs call the E-Paper API's privilege level
"Partner", which sounds like a business programme. In practice Certificate Manager offers
Partner to an ordinary account, for a certificate tied to one panel's DUID.
Samsung issued ours on 11 December 2026, and Frame's in October 2026.

### 2. Tizen Studio and the Samsung extensions

You need:
- the Tizen CLI;
- **TV Extensions** (they cover Tizen 8.0);
- the **Samsung Certificate Extension 2.0.73 or newer** (older versions can't create certificates since September 2025);
- Certificate Manager.

The IDE is optional. On macOS without the IDE:

```sh
# 1. The Tizen Studio 6.1 CLI installer (about 280 MB; checks its own md5).
#    On Apple Silicon the x86-64 build runs under Rosetta.
curl -fLO https://download.tizen.org/sdk/Installer/tizen-studio_6.1/web-cli_Tizen_Studio_6.1_macos-64.bin
chmod +x web-cli_Tizen_Studio_6.1_macos-64.bin
./web-cli_Tizen_Studio_6.1_macos-64.bin --accept-license ~/tizen-studio

# 2. Certificate Manager, the Samsung certificate add-on and the TV extensions.
~/tizen-studio/package-manager/package-manager-cli.bin install --accept-license \
    Certificate-Manager cert-add-on TV-SAMSUNG-Public-WebAppDevelopment \
    TV-SAMSUNG-Extension-Tools TV-SAMSUNG-Extension-Resources
```

For Linux and Windows, use the matching installer from
<https://download.tizen.org/sdk/Installer/tizen-studio_6.1/>, or the GUI installer
from <https://developer.tizen.org> with its Package Manager. Samsung's guide is at
[Installing the TV SDK](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html?device=signage).

Verified versions: Tizen CLI 2.5.25, Certificate Manager 3.1.3, Samsung
Certificate Extension 2.0.75 and TV Extensions 10.0.0.

| Tool | Where it ends up |
|---|---|
| Tizen CLI | `~/tizen-studio/tools/ide/bin/tizen` |
| sdb (device bridge) | `~/tizen-studio/tools/sdb` |
| Certificate Manager (macOS) | `~/tizen-studio/tools/certificate-manager/certificate-manager.app` |

There's no emulator to set up: Samsung has no e-paper emulator, and its TV
emulator doesn't run on Apple Silicon. The app is tested in Node and in Chrome
instead (see [Development](#development)).

### 3. First-time panel setup (panel)

1. **Charge it.** It ships at about 30 %, and it must stay on USB-C power for all
   of setup. Off power it deep-sleeps after a few minutes and drops off the network.
2. In the **Samsung E-Paper** app: add the panel and join it to your Wi-Fi.
3. **Give it a DHCP reservation** on your router.
4. Note the firmware version (System → Device settings). Update it if the app
   offers an update. The newest seen is `S-RSEDWWC_1130.7`, from Samsung's
   LH32EMDIBGBXEN support page.
5. **Set the panel's orientation to Landscape,** even though it will hang in
   portrait. On Portrait the panel letterboxes the app's page. The app and
   Tesserae handle the rotation.

### 4. Developer Mode and the panel's DUID (panel)

The certificate names the panel's DUID, so read it first.

1. Give your development computer a fixed address (a DHCP reservation). Developer
   Mode trusts exactly **one** PC IP.
2. In the E-Paper app, select the panel, then **Content source → Custom**:
   - **Developer mode:** ON
   - **PC IP address:** your computer's IP. If it has both Wi-Fi and Ethernet,
     use the one actually in use; check with `route -n get <panel-ip>`.
   - **Custom app URL:** `http://<your-computer>:8790/install` for now, and
     **Time Out** 300. "Download failed" on the panel is expected until step 9.
3. **Restart the panel:** hold the power button for about 3 s to turn it off, then press it again.
4. From your computer:
   ```sh
   ~/tizen-studio/tools/sdb connect <panel-ip>:26101
   ~/tizen-studio/tools/sdb devices
   ~/tizen-studio/tools/sdb shell 0 getduid      # a 13-character code: use this one
   ```
   Don't use `webapis.productinfo.getDuid()`. It returns a different value that
   the certificate won't accept.

If `sdb connect` is refused, the PC IP in Developer Mode doesn't match the
address your computer is calling from.

### 5. The Partner certificate

**You need internet access for this step,** because Samsung's servers issue the
certificates when you press Finish. Have the DUID ready before you start. If you
cancel the wizard part-way, it throws away the author certificate it just made.

1. Open **Certificate Manager**, then **+** → **Samsung** → device type **TV** → Next.
2. **Profile name:** `PartridgeWorks`, or your own name. `tools/package.sh` takes
   it as an argument and defaults to `PartridgeWorks`.
3. **Author certificate:** choose to create a new one. Give the author name, and
   **choose a password and keep it in your password manager.** Sign in with your
   Samsung Account when asked.
4. **Distributor certificate:** choose to create a new one.
   - **Privilege: Partner**
   - **Add the DUID** from step 4
   - Next → **Finish**
5. You should see "Congratulations". The files go to `~/SamsungCertificate/<profile>/`
   and the profile is registered in `~/tizen-studio-data/profile/profiles.xml`.

**Check what you got (optional).** The distributor certificate's issuer should be
"VD DEVELOPER Partner CA Class". The device list should hold your DUID.

**Validity and backups.** Certificates are valid for one year and only for the
listed DUIDs. To add panels later, edit the distributor certificate. **Back up
`~/SamsungCertificate/` and the passwords somewhere safe, outside this repo.**
Losing them means re-signing with a new author certificate, and a panel only
accepts updates signed by the same author.

**If Partner is refused or not offered:** a Public-level package still installs
and runs. Every `webapis.epaper` call then fails with `SecurityError`, and the app
falls back to staying awake on a timer. That's useful for testing on mains, but
useless on battery. The fallback route that needs no certificate is a SwitchBot
on the power button plus an MDC push (see [TECH-DETAILS §5](docs/TECH-DETAILS.md#5-the-deep-sleep-problem)).

### 6. The device kind on your Tesserae server

Tesserae needs the `samsung_em32dx` kind from `server/hardware/samsung/em32dx.json`.
It isn't upstream yet. With the Docker Compose setup, mount it read-only into the
container's hardware catalog:

```sh
scp server/hardware/samsung/em32dx.json <server>:<compose-dir>/hardware/samsung/em32dx.json
# in <compose-dir>/docker-compose.yml, under the tesserae service's volumes:
#   - ./hardware/samsung/em32dx.json:/app/hardware/samsung/em32dx.json:ro
ssh <server> 'cd <compose-dir> && docker compose config --quiet && docker compose up -d'
ssh <server> 'docker logs tesserae 2>&1 | grep "hardware-catalog kind samsung_em32dx"'
```

The restart briefly interrupts your other displays. Without the entry, the app
pairs as the stock `circuitpython_generic` kind, and moves itself to
`samsung_em32dx` on the first wake after the entry exists.

### 7. Configure, build and sign

`app/config.json` is packaged with the app. Production:

```json
{ "fwVersion": "0.1.9", "serverUrl": "http://<tesserae-host>:8765" }
```

Leave `installUrl` out: the launcher installs a newer version while the panel
sleeps, and with the key set the app only stays awake waiting for it.

Keep `fwVersion` equal to the `version` in `app/config.xml`. The launcher only
installs a package whose version is **newer** than the installed one. See the
[configuration reference](#configuration-reference) for the other keys.

```sh
tools/package.sh PartridgeWorks     # your Certificate Manager profile name
# → dist/TessEM32dx.wgt and dist/sssp_config.xml (version, exact byte size, package id)
```

The script copies `app/` into `build/`, signs it with `tizen package`, and checks
that the package id is 10 characters, as the launcher requires.

### 8. Host the install files

The panel's launcher fetches `<url>/sssp_config.xml`, then `<url>/TessEM32dx.wgt`.
The server must send `Content-Length`; chunked transfer is not accepted.

**While developing:** `node tools/dev-server.js` serves `dist/` at
`http://<your-computer>:8790/install/`.

**In production:** use an always-on machine so updates don't depend on your laptop.
The Tesserae host is a good choice:

```sh
ssh <server> 'mkdir -p ~/em32dx-install/install'
scp dist/TessEM32dx.wgt dist/sssp_config.xml <server>:em32dx-install/install/
# Python's static server sends Content-Length. Start it now and at every boot:
ssh <server> 'cd ~/em32dx-install && nohup python3 -m http.server 8790 --bind 0.0.0.0 >> server.log 2>&1 &'
ssh <server> '(crontab -l 2>/dev/null; echo "@reboot cd \$HOME/em32dx-install && /usr/bin/python3 -m http.server 8790 --bind 0.0.0.0 >> \$HOME/em32dx-install/server.log 2>&1") | crontab -'
```

The custom URL is then `http://<server>:8790/install`. `server.log` records every
launcher fetch, which is a handy way to see when the panel woke.

### 9. Install on the panel (panel)

**The normal route (no Developer Mode needed):** in the E-Paper app, set
**Content source → Custom → Custom app URL** to your install URL, with Time Out
300. Then restart the panel. The launcher downloads, installs and starts the app.

Choose the permanent URL now. **Changing the URL later does a fresh install that
wipes the app's storage,** including its Tesserae pairing. Version updates from
the same URL keep it.

**The development route (sdb):** installs keep the app's data too.

```sh
~/tizen-studio/tools/sdb connect <panel-ip>:26101       # reconnect if the panel has slept since
~/tizen-studio/tools/ide/bin/tizen install -n dist/TessEM32dx.wgt -s <panel-ip>:26101
~/tizen-studio/tools/ide/bin/tizen run -p TessEM32dx.Tesserae -s <panel-ip>:26101
```

"Invalid certificate chain" or a black screen means the package isn't signed by
a Partner certificate that names this DUID.

### 10. Register in Tesserae

1. The panel shows **"Register me in Tesserae"** in portrait. While waiting, it
   announces itself every 30 s as `em32dx_<last six hex digits of its MAC>`.
2. In Tesserae: **Settings → Devices → Discovered → Register**, and choose the
   kind **Samsung EM32DX**.
3. Assign it a portrait dashboard, or a lineup. Within about 30 s it fetches the
   frame and refreshes, which takes roughly 30 s of flashing.
4. Check the device page. Orientation should be `portrait_flipped` (270°), the
   canvas 1440×2560, and the renderer `circuitpython_png`.

If the app later loses its token (after a URL change), the device page shows
**Allow re-pair**. Click it, and the panel pairs again within 30 s.

### 11. Schedule, then hang it

**In Tesserae:**
- Device sleep, **"wake every": 24 h.** It's a ceiling, and 24 h is the maximum.
- A **lineup** with your update times (for example 06:00 and 09:00). Under
  Timing, turn **JIT** on and set **"How far ahead of a wake" to 60 s**. A render
  for this panel takes about 17 s.
- **Colour:** leave **Contrast at 1.0.** On this renderer any other value turns
  the image greyscale. The palette profile's saturation, exposure and S-curve
  currently have no effect on this panel
  (see [TECH-DETAILS §9](docs/TECH-DETAILS.md#9-display-orientation-and-colour)).

**On the panel:** charge it fully, note the E-Paper app's battery reading and the
time (a baseline for the log), then unplug it and hang it. The native top edge goes
on the **right**: turn the panel 90° anticlockwise from lying flat in landscape.
If it seems stuck, a press of the power button starts a normal cycle.

Don't change the idle timer ("Sleep after") or "Screen protection time" in the
E-Paper app. The app manages both on every wake.

---

## Day-to-day use

- **Scheduled updates happen by themselves.** Wakes are timed to Tesserae's
  lineup, and each costs about 1 % of the battery.
- **Ad-hoc update:** send the dashboard in Tesserae first, then **press the power
  button once**, briefly. A hold of about 6 s turns the panel fully off. The
  launcher starts the app, which checks in, draws the new frame and goes back to
  sleep 3–4 minutes later. One press is one wake. If you press while the panel is
  still shutting down, the press may not register; wait a minute and press again.
- **On the charger** it behaves the same way: it still sleeps between wakes, and the button works.
- **Every wake costs about the same,** whether or not the dashboard changed.
  Widgets that declare change times (a calendar, for example) make Tesserae wake
  the panel early to show them. Check the battery log for unexpected wakes.

---

## Updating the app

1. Bump `version` in `app/config.xml`, and `fwVersion` in `app/config.json` to match.
2. `npm test`, then `tools/package.sh <profile>`.
3. Copy both `dist/` files to the install directory, on the same URL.
4. Press the power button once. At that wake the launcher sees the newer version
   and downloads it. The old version still runs for that wake, then the panel goes
   back to sleep as usual.
5. The launcher installs the new version **while the panel is asleep**. The screen
   may show Samsung's install screen, part-drawn, until the next wake. That's normal.
6. At the next wake, the new version runs and redraws the dashboard. Press the button
   again to see it straight away; otherwise the next scheduled wake does it. The pairing
   is kept, and Tesserae's device card shows the new `fw` version at the check-in.

Don't keep the panel awake to help the install (for example by setting Wake every to
1 minute). The launcher waits for the panel to sleep, so keeping it awake only delays the install.

---

## Battery monitoring

`tools/batterylog.py` runs on the Tesserae host from cron every minute. It reads
Tesserae's data files read-only, and appends one line per check-in and per app
start report to `~/em32dx-install/battery.log`, with times in UTC:

```sh
scp tools/batterylog.py <server>:em32dx-install/
ssh <server> '(crontab -l; echo "* * * * * /usr/bin/python3 \$HOME/em32dx-install/batterylog.py em32dx_xxxxxx >> \$HOME/em32dx-install/batterylog.err 2>&1") | crontab -'
ssh <server> 'tail -f ~/em32dx-install/battery.log'
```

The script takes the device id as an argument, and the data directory from
`TESSERAE_DATA` (default `~/tesserae/data/core`). The panel's own battery reading
sticks at 100 % for some hours after a full charge, so the E-Paper app's reading is
the best reference. Measured costs and projections are in
[TECH-DETAILS §8](docs/TECH-DETAILS.md#8-battery).

---

## Development

```sh
npm test                                   # unit and integration tests (Node 18+, no dependencies)
node tools/dev-server.js                   # mock Tesserae + the app + /install/ on :8790
open "http://localhost:8790/?server=http://localhost:8790&debug&timescale=60&reset"
curl -X POST http://localhost:8790/mock/register       # play the admin's Register click
node tools/dev-server.js --proxy http://<tesserae-host>:8765   # the app against a real server
```

- **Simulator query parameters:**
  - `?timescale=60`: one simulated minute per second;
  - `?mains=1`: behave as if on the charger;
  - `?mac=…`: a fake MAC address;
  - `?reset`: forget saved state;
  - `?debug`: show the yellow debug bar.
- **Mock server:**
  - `--change <s>`: a new frame every that many seconds;
  - `--poll <s>`: the `next_poll_s` it returns;
  - `--auto-register`: skip the Register step;
  - `POST /mock/frame?code=204|401|500`: force the next frame response.
- **The test pattern** shows six colour bars along the native top edge, a triangle
  pointing at the native top, and a black border. Use it to check rotation and cropping.
- **Iterating on the panel without re-signing:** put
  `"codeBase": "http://<your-computer>:8790/"` and `"debug": true` in
  `app/config.json`, then package and install once. At every start the app then
  loads its JavaScript from the dev server, so a code change only needs an app
  restart. If the computer doesn't answer, it falls back to the bundled copy.
  **Remove `codeBase` before any build you leave running** (see [Security notes](#security-notes)).
- **Seeing what the panel did:** the app sends a start report and any failed
  Samsung API calls to Tesserae's device log (`events.db`, `client_log`). That
  works on unattended wakes, where the Web Inspector can't. For the inspector, run
  `sdb shell 0 debug TessEM32dx.Tesserae`, then open `chrome://inspect` and add
  `<panel-ip>:<port>`. It is flaky on this panel.
- **Don't change the DOM while idle.** Any DOM change makes the panel do a full refresh.

---

## Configuration reference

The settings stack, from lowest to highest priority:

1. `Cycle.DEFAULTS` in the code;
2. `app/config.json`, packaged with the app;
3. settings saved on the panel (server URL, pairing);
4. `?query` parameters, in the simulator only.

| Key | Default | Meaning |
|---|---|---|
| `serverUrl` | (none) | Tesserae base URL. It can also be set on the panel's settings screen (tap the top-right corner) |
| `fwVersion` | `0.1.0` | Reported to Tesserae. Keep it equal to `config.xml`'s version |
| `debug` | `false` | The yellow debug bar. Leave it off in production: it changes the DOM, which costs a refresh |
| `codeBase` | (none) | Load the JS from this URL at start (development only) |
| `rotation` | `270` | Mount rotation. 270 means the native top is on the right as it hangs; 90 is the other way |
| `gamut` | `spectra_6` | Gamut announced to Tesserae |
| `installUrl` | (none) | Leave it unset. With the Custom app URL here, the app checks at each start whether a newer version is waiting, and if so stays awake for up to `updateWaitS` before sleeping (at most twice per version). That turned out to be unnecessary, because the launcher installs while the panel sleeps; it only delays the install |
| `updateWaitS` | `600` | How long to stay awake when a newer version is waiting (see `installUrl`) |
| `wakeLeadS` | `30` | Until a check-in lag has been measured, set the alarm this much later than the target. The panel boots a few seconds before its alarm |
| `wakeLagS` | learned | How long the check-in trails the alarm (boot, launcher, Wi-Fi, frame request). The alarm rings this much earlier, so the check-in lands when Tesserae expects it. Unset, the app measures it at every alarm wake, from when the alarm really rang by the panel's own clock (and goes by the smaller of its average and its latest reading); set it to pin a value |
| `checkinAfterS` | `30` | Aim the check-in this long after the moment Tesserae expects it: the middle of the minute it allows. Early is the bad side (the new frame may not be rendered yet), and the drift estimate can be tens of seconds off over a long sleep |
| `batteryAwakeS` / `batteryMinSleepS` | `300` / `3600` | On battery, a wait from Tesserae that is too short for a cold boot (under `minDeepSleepS`) is spent awake only while the panel has been up less than `batteryAwakeS`. After that it sleeps `batteryMinSleepS` with a wake-up armed and says so in the device log. Without this the idle timer switches the panel off about 10 minutes after the start with nothing armed |
| `powerButton` | `power` | The Tesserae button a press of the power button on a sleeping panel is sent as. Tesserae's default for `power` is the next page of a lineup; `refresh` renders afresh; `""` sends none |
| `keepFrame` | `true` | Keep the last frame on the panel (IndexedDB), for an unchanged dashboard after a cold boot and for outages |
| `idleAwake` | `10MIN` | Idle timer ("Sleep after") while the app works. It is set to `5MIN` just before sleep |
| `minDeepSleepS` | `300` | Below this, stay awake and poll instead of a full sleep (closer alarms get lost) |
| `paintSettleS` / `startSettleS` | `60` / `150` | Don't sleep sooner than this after a paint, or after page load |
| `spareWakeS` | `1800` | On the charger, keep a spare alarm this far ahead (unplugging sends the panel to sleep instantly) |
| `clockDriftPct` | learned (1.1 until measured) | Aim alarms this % later, for the panel's alarm clock gaining while asleep. Unset, the app measures the rate between clock resets; set it to pin a value |
| `sleepMinS` / `sleepMaxS` / `sleepDefaultS` | `60` / 7 days / `900` | Clamp for the server's sleep answer |
| `backoffS` | `[60,120,300,900,1800,3600,10800,21600]` | Retry delays after failed wakes. Waits under `minDeepSleepS` are spent awake; each longer one is a cold boot |
| `backoffMainsMaxS` | `1800` | On external power, never wait longer than this between retries |
| `staleAfterFailures` | `2` | Failed wakes in a row before the kept frame is shown on a blank glass, marked as old |
| `authRejectsToUnpair` | `3` | Wakes in a row Tesserae must reject the token (with its own JSON error) before the pairing is dropped. A proxy's 401/403 page never counts |
| `wakeBudgetS` | `360` | A wake still running after this counts as failed, so a sleep is always planned |
| `pairPollS` / `pairAwakeBudgetS` / `pairSleepS` | `30` / `600` / `[300,900,1800,3600,10800,21600]` | Pairing: poll interval, how long to stay awake polling, then the sleeps between tries on battery (a number: always that long). A press of the power button starts the awake window over |
| `deviceId`, `name`, `kind`, `fallbackKind`, `panelW`, `panelH`, `maxFrameBytes` | | Identity and frame limits; rarely changed |

Cadence, schedules and quiet hours come from the device's settings in Tesserae, not from here.

---

## Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| Panel shows "Download failed" | The install URL isn't reachable or serving `sssp_config.xml`. Check the server log, and that the server sends `Content-Length` |
| Install fails, "Invalid certificate chain", or a black screen | Not signed by a Partner certificate naming this DUID. Re-check the profile, and that the DUID came from `sdb shell 0 getduid` |
| `sdb connect` refused | The Developer Mode PC IP doesn't match your computer's current address. Set it and restart the panel. Or the panel is asleep: put it on power and press the button |
| An install over sdb fails after the panel slept | Stale connection: `sdb disconnect`, then connect again |
| The image is letterboxed with black bands | The panel's own orientation is Portrait. Set it to Landscape |
| The image is upside down on the wall | Wrong `rotation` (270 vs 90). Re-register so Tesserae picks up the new value |
| "Register me" after an update | The custom URL changed, which is a fresh install. Click **Allow re-pair** on the device page |
| Registration gives "Server error", then "instance file already exists" | The Tesserae server's disk is full. Free space, move the zero-byte `data/devices/<id>.json` aside, and register again |
| The panel stopped waking | Read the last start report: did `lastArmed` show the next wake? Press the button to start a fresh cycle. See [TECH-DETAILS §7](docs/TECH-DETAILS.md#7-problems-found-and-fixes) |
| An unexpected wake at an odd time | The daily "Screen protection time", or an old alarm (alarms can't be cancelled). It is usually a one-off |
| Scheduled wakes come early and miss the dashboard | The panel's alarm clock drifting. Check `panelAhead` and `drift` in the start reports; v0.1.6+ resets it every wake |
| The screen shows a part-drawn install screen after an update | Normal: the launcher installs while the panel sleeps. The next wake (or a button press) runs the new version and redraws the dashboard |
| Battery shows 100 % for hours | Normal after a full charge: the reading sticks. Use the E-Paper app's reading |
| Colours are dull | See [TECH-DETAILS §9](docs/TECH-DETAILS.md#9-display-orientation-and-colour). Keep Contrast at 1.0 |
| The panel flashes every 30 s while debugging | Something is changing the DOM between paints |

---

## Security notes

- **Certificates and passwords never go in the repo.** `.gitignore` excludes
  `*.p12`, `author.xml`, `signature*.xml`, `profiles.xml`, `config.local.json` and `.env`.
  Keep certificate passwords in a password manager.
- **Never ship a build with `codeBase`.** At every start the app runs whatever
  JavaScript that URL serves, with the app's Partner privileges.
- The install URL is plain HTTP on your LAN. Anyone who can serve a newer
  `sssp_config.xml` there can offer an update. They can't get it installed
  without your signing certificate, but keep the install directory writable only by you.
- The app sends its Tesserae token only to the configured server, and never with image downloads.

---

## Credits and licence

- The power and wake handling builds on the on-device findings of
  **[artRybka/Frame](https://github.com/artRybka/Frame/tree/main)** (MIT). They
  include the custom-app alarm, the settle times, the clock behaviour and the VXT
  metadata. No code was copied. See [NOTICES.md](NOTICES.md).
- The research sources are listed in [TECH-DETAILS §14](docs/TECH-DETAILS.md#14-sources).
- MIT licence. Not affiliated with Samsung or the Tesserae maintainer. Samsung,
  Tizen and E-Paper are trademarks of their owners.
