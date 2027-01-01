# Samsung EM32DX: technical notes

What we learned about Samsung's 32" colour e-paper panel while building this
Tesserae client: how the panel behaves, its undocumented quirks, how the
deep-sleep problem was solved, and what the battery does. The
[README](../README.md) covers setup and deployment.

- **Measured:** from our panel, on firmware S-RSEDWWC-1061.0, December 2026.
- **Reported:** from others' work, mainly [artRybka/Frame](https://github.com/artRybka/Frame/tree/main) on firmware 1130.7.
- **Inferred:** our interpretation, marked as such.

## Contents

1. [Summary](#1-summary)
2. [The hardware](#2-the-hardware)
3. [Platform and APIs](#3-platform-and-apis)
4. [Installing apps: the Custom content source](#4-installing-apps-the-custom-content-source)
5. [The deep-sleep problem](#5-the-deep-sleep-problem)
6. [The solution: one wake](#6-the-solution-one-wake)
7. [Problems found, and fixes](#7-problems-found-and-fixes)
8. [Battery](#8-battery)
9. [Display, orientation and colour](#9-display-orientation-and-colour)
10. [The Samsung E-Paper phone app](#10-the-samsung-e-paper-phone-app)
11. [Developer tooling](#11-developer-tooling)
12. [How Tesserae drives the panel](#12-how-tesserae-drives-the-panel)
13. [Open questions](#13-open-questions)
14. [Sources](#14-sources)

---

## 1. Summary

- **The panel can wake itself from full, Wi-Fi-off sleep.** A Tizen web app signed
  at Samsung's **Partner** privilege level calls `webapis.epaper.setScheduleWakeupTime`,
  then `goToSleep()`. A Partner certificate is issued to a free Samsung account,
  for one panel's DUID.
- **Every wake is a cold boot.** With Samsung VXT Player's metadata in `config.xml`, the
  launcher starts the app on every boot, from an alarm or the power button.
- **The alarm clock drifts about 1.2 % fast while asleep,** and nothing corrects it.
  The app resets that clock at every wake and aims alarms late by the measured rate.
- **Battery:** each wake costs about 1¼–1½ %. At two wakes a day the panel uses about
  3¼ % a day, so about 4 weeks per charge.

## 2. The hardware

| | |
|---|---|
| Model | Samsung EM32DX, LH32EMDIBGBXEN. Not the EM32DX-A (LH32EMDIAGBXEN), which adds a low-power 2.4 GHz radio for network wake |
| Panel | 31.5" E Ink Spectra 6 (black, white, yellow, red, blue, green, plus dithering), 2560×1440 native landscape |
| SoC / OS | ARM Cortex-A55, 1 GB RAM, 8 GB eMMC; Tizen 8.0 signage (model group `24SIGNAGE_BASIC`); Chromium M108 |
| Battery | 4600 mAh Li-ion, USB-C 25 W. Ships at about 30 %. Low-battery icon below 10 % |
| Radio | Wi-Fi 5 and BT 5.0. One Wi-Fi radio: invisible on the network in full sleep |
| Refresh | About 30 s of flashing for a full refresh. 0 W while showing an image, about 10 W while refreshing |
| Panel care | Samsung asks for a refresh at least every 3 days, hence the daily "screen protection" refresh |
| Firmware | 1050.1 to 1130.7 seen in the wild; our panel runs 1061.0. Where our results differ from Frame's, firmware is the first suspect |

Samsung's battery claims (up to 200–500 days) assume its own player, waking on Samsung's schedule.

## 3. Platform and APIs

Apps are Tizen web apps (`.wgt`), profile `tv-samsung`, `required_version="8.0"`. Product
APIs load from `$WEBAPIS/webapis/webapis.js`. The old SSSP `b2bapis.*` layer is
deprecated on Tizen 8.

### What works on firmware 1061.0

| API | Result | Notes |
|---|---|---|
| `webapis.epaper.setScheduleWakeupTime({year,month,day,hour,minute,second})` | ✅ | Wakes the panel from full sleep with a cold boot. Local wall-clock time, up to a week ahead. Partner privilege (`systemcontrol`) |
| `epaper.getScheduleWakeupTime(id)` | ❌ `TypeMismatchError` | The app keeps its own record of the alarm it set |
| `epaper.cancelScheduleWakeupTime(id)` | not used | Frame: fails for alarms set before the last wake. Treat alarms as uncancellable |
| `epaper.goToSleep()` | ✅ | JavaScript keeps running for a while afterwards (Frame: 20–130 s) |
| `epaper.setNetworkStandby("OFF")` | ✅ | Required for full sleep |
| `epaper.setAutoSleepTime` / `getAutoSleepTime` | ✅ | The idle timer ("Sleep after"): `5MIN`, `10MIN`, `20MIN`… The getter returns a number |
| `epaper.setScreenRefreshTime` / `getScreenRefreshTime` | ✅ | The daily "screen protection" refresh. **It wakes the panel from full sleep** |
| `epaper.isScheduledPlayBootReason()` | ✅ | 1 after an alarm boot, 0 after a button boot |
| `epaper.screenRefreshNow()` | not used | Frame: throws. A DOM change is what triggers a refresh |
| `webapis.timer.getCurrentTime()` | ✅ | **Reads the clock the alarms run on.** It can differ from the app's `Date` |
| `webapis.timer.setCurrentTime({…})` | ✅ | **Corrects that clock** (privilege `devicetimer`) |
| `webapis.timer.getNTP()` | `use: "OFF"` | Network time is off on the panel |
| `webapis.deviced` (battery) | ❌ absent | Present on Frame's 1130.7 |
| `tizen.systeminfo` `BATTERY` | ❌ | DBus error |
| `navigator.getBattery()` | ✅ | Works, but reads 100 % for some hours after a full charge |
| `tizen.alarm.add(AlarmAbsolute, appId)` | ✅ | Starts the app after a cold boot if due; a no-op if the app is already running |
| `blob:` URLs | ❌ (Frame) | Use `data:` URLs |

### `config.xml` entries that matter

| Entry | Why |
|---|---|
| `http://samsung.com/tv/metadata/application/epaper.support` = true | Without it the Custom source refuses the app |
| `http://tizen.org/metadata/app_ui_type/base_screen_resolution` = always | A real 2560×1440 page, so frames paint 1:1 |
| VXT Player metadata: `prelaunch.support`, `settings/background.rendering.support`, `disable.bgtimer.throttle`, `use.network`, `screen/orientation`, `discardable.memory.limit` | Makes the launcher start the app on every boot (§7) |
| Privileges `systemcontrol` (Partner), `devicetimer`, `alarm`, `application.launch`, `network.public`, `productinfo`, `internet` | |
| A 10-character package id | Required by the launcher |

## 4. Installing apps: the Custom content source

The Custom content source is Samsung's SSSP "URL Launcher". It's given a URL in the
E-Paper phone app.

- **At every cold boot it fetches `<url>/sssp_config.xml`.** That needs:
  - `<ver>`;
  - `<size>`, the exact byte size of the .wgt;
  - `<widgetname>`, the package id;
  - `<webtype>tizen</webtype>`.

  The server must send `Content-Length`; chunked transfer is not accepted.
- **A newer `<ver>` is downloaded at that wake,** but the old version keeps running. **The
  launcher installs it while the panel sleeps,** and the new version runs from the next
  wake. A part-drawn install screen until then is normal. Keeping the panel awake only
  delays the install.
- **Same URL, newer version:** the app's `localStorage`, and with it the pairing, survives.
  **A changed URL is a fresh install that wipes it.**
- The package must be signed by a Samsung TV distributor certificate at Partner level
  that lists the panel's DUID. Otherwise the install fails ("Invalid certificate chain",
  or a black screen).
- Samsung no longer supports installing a `.wgt` from USB.

## 5. The deep-sleep problem

The panel offers two kinds of sleep:

- **Network standby** keeps Wi-Fi up for Wake-on-LAN and MDC (Samsung's
  display-control protocol, TCP 1515). It costs 1.5–2 % per hour, so the battery lasts
  about two days. Every open-source integration we found works this way.
- **Full sleep** turns Wi-Fi off and costs little, but nothing on the network can wake the
  panel. Only Samsung's own schedule or the power button can.

**Inferred:** this is likely why Samsung released the EM32DX-A with a low-power radio for network wake.

| Approach | Needs | Battery evidence | Verdict |
|---|---|---|---|
| Network standby + Wake-on-LAN + MDC push | Nothing on the panel | 1.5–2 %/h | About two days: unusable on battery |
| A SwitchBot presses the power button; a server pushes over MDC, then powers the panel off (`0xC7 53`, `0xB5 00`, `0x11 00`) | A SwitchBot on the frame, Bluetooth in range, the MDC PIN. No app or certificate | About 1.2 %/day at 2 changes a day (r/eink) | Good fallback; cheaper per wake |
| Stock wake-up schedule, plus a server push when the panel appears | MDC | Not measured | Fixed times only |
| **Custom Tizen app that sets its own alarm and full-sleeps** | Partner certificate for the panel's DUID | Frame: about 1 %/day asleep plus about 1 % per wake | **Chosen:** any schedule, button wakes, telemetry |

Frame's server-side alternative for starting the app is MDC `0xC7 81 01` (source =
Custom), which needs the panel awake and reachable.

## 6. The solution: one wake

```
panel alarm ──cold boot──► launcher ──starts app──► check in with Tesserae
   ▲                                                  │
   │   reset the panel clock · arm the next alarm (aimed late for drift)
   │   download and paint the frame 1:1 · wait for the refresh to settle
   │   idle timer 5 min · network standby OFF · goToSleep()
   └──────────────── full sleep, Wi-Fi off ◄──────────┘
```

| Step | Detail |
|---|---|
| Boot | The panel boots a few seconds before its alarm, and the launcher starts the app 5–20 s later |
| Check in | `/status`, then `/frame` with an ETag, then a download if the frame changed |
| Clock | `timer.setCurrentTime` from Tesserae's time, so drift doesn't accumulate across sleeps |
| Alarm | Armed **before** drawing, aimed late by the drift rate the app learns between clock resets. It rings early by the check-in lag the app measures at every alarm wake (boot, launcher, Wi-Fi, frame request), so the check-in lands about 30 s after the moment Tesserae expects it; until a lag is measured, the alarm is set 30 s late instead. The lag counts from when the alarm really rang, by the panel's own clock. The screen-refresh time moves to the same minute. A Tizen alarm is kept as a backup |
| Idle timer | Raised to 10 min while working, set to 5 min just before sleeping |
| Paint | The PNG is swapped in as a single DOM change; the refresh takes about 30 s. The frame is then kept on the panel (IndexedDB) |
| Unchanged frame | Every start finds a blank glass. With a copy kept, the app still sends the ETag, and a 304 is repainted from the copy with no download |
| Sleep | No sooner than 150 s after page load and 60 s after a paint (sleeping mid-refresh loses the alarm) |
| Short intervals | Under 5 minutes the app stays awake and polls (alarms that close are lost). On battery only for the first 5 minutes of a run; then it sleeps an hour |
| Awake time | About 3–4 minutes per wake |

Each start sends one line to Tesserae's device log. It gives the boot reason, the idle timer, the alarm
armed last time, how far the panel's clock had drifted, how early an alarm boot came,
the learned drift rate, the learned check-in lag and what woke the panel (alarm, power button,
launch). A second line after an alarm wake gives how far the alarm rang from its aim (what the
drift estimate was off by), how long after it the check-in came, and how far that was from the
moment Tesserae expected. That covers unattended wakes, which a debugger can't.

### When Tesserae can't be reached

A failed wake is retried after 1 and 2 minutes awake, then after 5, 15 and 30 minutes, 1, 3 and
6 hours, and every 6 hours from then on. Each wait of 5 minutes or more ends in a cold boot, so a
day of outage costs about 10 boots (it was 46 when the waits stopped growing at 30 minutes). On
external power the waits stop at 30 minutes. From the second failure in a row, a blank glass gets
the kept frame with a line along its bottom edge: "No contact with Tesserae since …". Without a
kept frame the error page appears at the fourth failure, as before.

The same spacing applies to an unregistered panel on battery once its 10 minutes of awake polling
are over (it used to boot every 8 minutes). A press of the power button starts the 10 minutes again.

The pairing is only dropped when Tesserae itself rejects the token (a JSON error body) on three
wakes in a row. A 401 or 403 page from a reverse proxy is an ordinary failed wake.

A wake has a time limit of 6 minutes, and every request's limit covers its body. A heartbeat that
fails after the frame was downloaded no longer costs the frame: it is painted, then the wake is
retried.

### Working with Tesserae's scheduler

- **Wake reason.** The heartbeat carries `wake_reason` (`timer`, `button`, `launch`), which
  Tesserae's battery chart uses to label each wake, `power_plugged` for its battery tile, and
  `panel_firmware` (Samsung's firmware) as a row on the device card.
- **Keeping the appointment.** Tesserae predicts the next check-in as the last one plus the
  `next_poll_s` it issued, and replaces a `sleep_until` reported by the device unless the two
  agree within 30 s. After three check-ins within a minute of its prediction it trusts the
  device, and a lineup with smart sync is then rendered seconds before the wake. So the app
  doesn't report a time of its own; it measures its lag and lands on Tesserae's moment.
- **Power button.** A start that the alarm did not cause, after a sleep the app asked for, is a
  press. It is sent on the frame request as button `power` with a counter that survives sleep.
  Tesserae acts on it although its catalog entry says the panel has no buttons (that only
  hides the mapping screen): its default for `power` is the next page of a lineup, and a press
  isn't scored against the wake prediction.

## 7. Problems found, and fixes

| Problem | Cause | Fix |
|---|---|---|
| **The app didn't start after a wake**, from an alarm or the button | After a cold boot the launcher checks for a newer version, and stops if there isn't one | Samsung VXT Player's metadata in `config.xml` (§3): the launcher then starts the app on every boot. Found in Frame's history |
| **The panel slept through its next wake** | The idle timer counts from boot, and could switch the panel off before the app armed the next alarm | Arm the alarm as soon as the server answers; raise the idle timer while working |
| **Alarms fired earlier each day,** 27 minutes early after two days, and missed the dashboard | The alarm clock gains about 1.2 % asleep. Network time is off, and the app's own `Date` reads right regardless, so nothing corrected it. Short wakes never reset it | Reset the clock with `timer.setCurrentTime` at every wake; aim each alarm late by the learned rate |
| **An early boot used up its alarm, and the panel didn't wake again** | Alarms can't be cancelled. The app de-duplicated alarms per minute across runs, so it skipped re-arming the same minute | De-duplicate within one run only |
| **An extra wake every day** | The daily screen-protection refresh also wakes the panel from full sleep | Move it onto the planned wake's minute every cycle |
| **The panel flashed every 30 s** while debugging | Any DOM change triggers a full refresh, including a changing status line | Change the DOM only to paint |
| **A part-drawn screen after an update** | The launcher installs while the panel sleeps | Not a fault; the next wake runs the new version |
| **Stray extra wakes after button presses** | Old alarms remain and fire at their time | Harmless, and rare at a twice-daily schedule |
| **A long outage drained the battery** (found by simulation, 0.1.7) | Retries stopped growing at 30 min, and each was a cold boot: 46 in a day | Waits grow to 6 h; the kept frame is shown meanwhile (§6) |
| **One 403 from a proxy unpaired the panel** (simulation, 0.1.7) | Any 401/403 cleared the token, and an unregistered panel on battery booted every 8 min | Only Tesserae's own rejection counts, three wakes in a row; pairing tries are spaced out (§6) |
| **The panel could sleep seconds after a paint** (simulation, 0.1.7) | A wake that started while the panel settled left the old settle timer running | Each wake cancels the pending timer, and the sleep re-checks the settle time |
| **The first alarm wake on 0.1.8 measured a 65 s lag; the real one was 22 s** (2027-01-01) | The lag was counted from the alarm's aim. The alarm had been aimed with 1.1 % drift where the clock gained 0.73 % over that sleep, so it rang 43 s late, and that was taken for boot time. The next alarm would have rung too early | Count the lag from when the alarm really rang (armed time less what the panel clock gained); aim 30 s after Tesserae's moment, not 15 |
| **The panel went down with no alarm set and stayed down** (2027-01-01 05:13, on battery) | Tesserae's sleep interval for the panel was 1 minute, so every check-in was answered with a 60 s wait. Waits under 5 minutes are polled awake, and the spare wake-up is only armed on external power. About 10 minutes after the start the idle timer switched the panel off | On battery, stop polling once the run has been up 5 minutes: arm a wake-up and sleep an hour (`batteryAwakeS`, `batteryMinSleepS`), and say so in the device log. Set the sleep interval in Tesserae long (up to 24 h) and let lineups pull wakes earlier |
| **Battery read 100 % for hours** | `webapis.deviced` is absent on 1061.0; `navigator.getBattery()` reads full after a charge | Use the E-Paper phone app's reading for reference |

**Measuring drift was harder than it looked.** While the app was started by its Tizen
backup alarm (which runs on the corrected clock), check-ins landed on time however early
the panel had booted. That made the drift look like a fixed "boot lead". Reading
`webapis.timer.getCurrentTime()` at each start showed it directly.

## 8. Battery

| Measure | Result |
|---|---|
| Cost per wake | About 1¼–1½ %, almost the same whether or not the picture changes |
| Two wakes a day (production) | About 3¼ % a day: 23 % → 10 % over 4 days, with 8 wakes |
| Per charge | About 4 weeks at two wakes a day; roughly 6–7 weeks at one |
| Full sleep | Small; whole-percent readings can't separate it from the wakes |
| Test cadence | 10-minute wakes cost about 8 % an hour |

- **Wakes are the budget.** A wake is a cold boot, Wi-Fi, the launcher screen, the app and a
  settle wait. Fewer wakes is the main lever.
- **Others' figures:** a SwitchBot + MDC wake is cheaper (press, push, about 15 s, off),
  and one r/eink user reports about 1.2 %/day at two changes a day. Another user found a
  custom app drained more than true deep sleep.
- The meter reads 100 % for some hours after a full charge. Treat early readings as unreliable.

## 9. Display, orientation and colour

- **The panel's own orientation setting must be Landscape.** On Portrait it letterboxes
  the 2560×1440 page. For a portrait mount, rotate server-side. Turned 90° anticlockwise
  from landscape, the native top is on the right, which is rotation 270 (Tesserae's
  `portrait_flipped`).
- `base_screen_resolution=always` gives a 2560×1440 page with no overscan, so frames paint pixel for pixel.
- **Every start is a blank page,** with Samsung's launch screen on the glass, so the app repaints once per wake.
- **Colour:** Spectra 6 inks are dark and muted next to a backlit screen. Tesserae's
  `circuitpython_png` renderer originally ignored the palette profile's saturation,
  exposure and S-curve, and turned the image grey when contrast was changed. Both are fixed
  upstream ([dmellok/tesserae#759](https://github.com/dmellok/tesserae/pull/759)). The
  measured palette is still not applied on that path. Colours close to the pure inks print solid.

## 10. The Samsung E-Paper phone app

The phone app talks to the panel over Bluetooth (inferred: it works while Wi-Fi is off).

| App setting | API | Notes |
|---|---|---|
| Screen protection time | `setScreenRefreshTime` | A daily refresh that wakes the panel from full sleep |
| Sleep mode / Sleep after | `setAutoSleepTime` | The idle timer, counted from boot. 30 min from the factory |
| Content source → Custom: URL, timeout | `setCustomAppInfo` | Changing the URL is a fresh install |
| Developer mode + PC IP | | Opens sdb on port 26101 for that one IP only. Restart the panel after changing it |
| Orientation | | Must be Landscape for this app |
| Battery level | | The most reliable reading |

A hidden menu (Secure MDC, Custom App Player) is reported to open by tapping the Devices icon 10 times.

## 11. Developer tooling

- **No simulator or emulator.** Samsung has no e-paper simulator, and the TV emulator doesn't
  run on Apple Silicon. The Tizen CLI, sdb and Certificate Manager do run there, under Rosetta.
  This project tests its logic in Node and Chrome against fakes of the Samsung APIs.
- **Samsung Certificate Extension 2.0.73 or newer** is required to create certificates.
  Verified with Tizen Studio 6.1, Certificate Manager 3.1.3, extension 2.0.75 and TV Extensions 10.0.0.
- **Read the DUID with `sdb shell 0 getduid`.** `webapis.productinfo.getDuid()` returns a
  different value that the certificate rejects (Frame).
- **Certificate Manager needs internet access at Finish,** because Samsung issues the
  certificates then. Cancelling the wizard discards the new author certificate, so have
  the DUID ready first.
- **Developer Mode accepts one PC IP only.** On a machine with several interfaces, use
  the address it actually connects from.
- **The panel is only reachable while awake.** After it sleeps, reconnect sdb
  (`sdb disconnect`, then `sdb connect <ip>:26101`) before installing.
- `tizen run` hangs if the app is already running, and the Web Inspector
  (`sdb shell 0 debug`) is unreliable. The app's start report in Tesserae's log is the
  dependable way to see what happened.

## 12. How Tesserae drives the panel

- **Device kind** `samsung_em32dx`, in Tesserae's hardware catalog since
  [dmellok/tesserae#761](https://github.com/dmellok/tesserae/pull/761). It uses protocol
  `esp32_client` and renderer `circuitpython_png`, with a 1440×2560 portrait canvas on a
  native 2560×1440 buffer. `auto_select` is off, so it never captures other Spectra 6
  panels in relay pairing.
- **Pairing:** the app polls `/discover`. Register it in Settings → Devices → Discovered.
  After a fresh install, Tesserae matches the MAC address and asks for **Allow re-pair**.
- **"Wake every" is a ceiling,** with a maximum of 24 h. Lineup pushes, and change times
  that widgets declare, pull the next wake forward; plain refreshes don't. With 24 h and
  two lineup times, the panel wakes only for those two pushes.
- **JIT rendering:** a 2560×1440 render takes about 10–20 s, so render 60 s ahead.
- If the server's disk is full, registration fails with "Server error", and a retry then
  fails with "instance file already exists". Free space, remove the empty device file,
  and register again.

## 13. Open questions

- What else resets the alarm clock? Long awake or charging spells seemed to. The app resets it itself, so this is curiosity only.
- Does firmware 1130.7 bring back `webapis.deviced`, or allow network time?
- The E-Paper phone app's Bluetooth protocol: documented or sniffable? It could give a precise battery reading.
- Samsung's own dithering (an `rgb24` gamut) compared with Tesserae's.
- The exact cost of full sleep, which needs a measurement over a day with no wakes.

## 14. Sources

**Projects on this panel**
- [artRybka/Frame](https://github.com/artRybka/Frame/tree/main): use the `main` branch; the docs are in Polish. `docs/WAKE.md` and `docs/EXPERIMENTS.md` cover the custom-app alarm, MDC launch (`0xC7 81 01`) and the VXT metadata (commits `dada9406`, `492c9a58`).
- [lexdoudkin/frontpage](https://github.com/lexdoudkin/frontpage/blob/main/PROTOCOL.md): MDC protocol and install-manifest notes.
- [johanneswilm/ha-emdx](https://github.com/johanneswilm/ha-emdx), [PeitzGreene/node-samsung-emdx](https://github.com/PeitzGreene/node-samsung-emdx), [a-elkaim/emdx-controller](https://github.com/a-elkaim/emdx-controller): MDC integrations.
- r/eink: ["Built my own 32" Samsung color e-paper picture frame"](https://www.reddit.com/r/eink/comments/1ws5p25/built_my_own_32_samsung_color_epaper_picture/), with the SwitchBot and custom-app reports.

**Samsung**
- [E-Paper API](https://developer.samsung.com/smarttv/develop/api-references/samsung-product-api-references/epaper-api.html?device=signage), [DeviceD API](https://developer.samsung.com/smarttv/develop/api-references/samsung-product-api-references/deviced-api.html?device=signage), [Alarm API](https://developer.samsung.com/smarttv/develop/api-references/tizen-web-device-api-references/alarm-api.html?device=signage), [SystemInfo API](https://developer.samsung.com/smarttv/develop/api-references/tizen-web-device-api-references/systeminfo-api.html?device=signage)
- [Signage model groups](https://developer.samsung.com/signage/develop/specifications/signage-model-groups.html), [web engine specifications](https://developer.samsung.com/smarttv/develop/specifications/web-engine-specifications.html?device=signage)
- [Installing the TV SDK](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html?device=signage), [creating certificates](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/creating-certificates.html?device=signage), [connecting a device](https://developer.samsung.com/smarttv/develop/getting-started/using-sdk/tv-device.html?device=signage), [migrating SSSP to Tizen](https://developer.samsung.com/smarttv/develop/migrating-applications/migrating-sssp-to-tizen.html?device=signage)
- [E-Paper Setup & Web API's Guide](https://www.dominodisplay.com/media/catalog/attribute-data/Sch_EPaper_SetUp.pdf) (reseller-hosted): Developer Mode, `epaper.support`, supported API subset
- [EM32DX support and firmware (UK)](https://www.samsung.com/uk/support/model/LH32EMDIBGBXEN/), [EM32DX-A (AU)](https://www.samsung.com/au/business/smart-signage/others/color-e-paper-emdx-a-lh32emdiagbxxy/)

**Datasheets and reviews**
- [Bechtle datasheet](https://media.bechtle.com/asrc/180712/1c4b3d4ee288fc9434f5175bf56070570/c3/-/cdbf620d12ef44aab2bc17974543e88d/samsung-em32dx-e-paper-display-datablad-1), [CNX Software](https://www.cnx-software.com/2025/04/09/samsung-32-emdx-color-e-paper-display-runs-tizen-8-0-offers-2560x1440-resolution-up-to-200-days-of-battery-life/), [PADS4 certification](https://docs.pads4.com/certified-devices/samsung/EMDX-076D)

**Tesserae**
- [Docs](https://docs.tesserae.ink), [GitHub](https://github.com/dmellok/tesserae); EM32DX support [#761](https://github.com/dmellok/tesserae/pull/761), CircuitPython tone [#759](https://github.com/dmellok/tesserae/pull/759).
