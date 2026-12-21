# Samsung EM32DX: technical details

What we learned about Samsung's 32" colour e-paper panel while building the
Tesserae client: how the panel behaves, its quirks and undocumented
behaviour, how we solved the deep-sleep problem, and what the battery
actually does. The [README](../README.md) covers setup and deployment.

This document separates three kinds of claim:

- **Measured** facts come from our unit: firmware S-RSEDWWC-1061.0, tested 11–12 December 2026.
- **Reported** facts come from someone else's work. The main source is
  [artRybka/Frame](https://github.com/artRybka/Frame/tree/main), on firmware 1130.7.
- **Inferred** facts are our reading of the evidence. They are marked as such.

Where our panel and Frame's disagree, both are given.

---

## Contents

1. [At a glance](#1-at-a-glance)
2. [The hardware](#2-the-hardware)
3. [Software platform and APIs](#3-software-platform-and-apis)
4. [Installing apps: the Custom content source](#4-installing-apps-the-custom-content-source)
5. [The deep-sleep problem and how it was solved](#5-the-deep-sleep-problem-and-how-it-was-solved)
6. [Anatomy of one wake (v0.1.7)](#6-anatomy-of-one-wake-v017)
7. [Battery measurements](#7-battery-measurements)
8. [Display, orientation and colour](#8-display-orientation-and-colour)
9. [The Samsung E-Paper mobile app](#9-the-samsung-e-paper-mobile-app)
10. [Developer tooling quirks](#10-developer-tooling-quirks)
11. [How Tesserae drives the panel](#11-how-tesserae-drives-the-panel)
12. [Open questions](#12-open-questions)
13. [Sources and references](#13-sources-and-references)

---

## 1. At a glance

- **The panel can wake itself from full, Wi-Fi-off deep sleep.** A Tizen web app
  signed at **Partner** level calls `webapis.epaper.setScheduleWakeupTime`, then
  `goToSleep()`. Partner-level certificates **are** issued to an ordinary free
  Samsung account, for a single panel's DUID.
- **The wake is a cold boot.** The app only runs again if something starts it.
  With Samsung VXT Player's metadata in `config.xml`, the launcher starts the app on
  **every** boot: scheduled wakes and power-button presses alike. Without that
  metadata it doesn't.
- **Each wake costs about 1–1.3 % of the battery** (measured). That is roughly the
  same whether or not the screen is redrawn: the cost is the panel being awake for
  3–4 minutes. **In production (v0.1.7, two scheduled wakes a day) it used about
  3¼ % a day: roughly 4 weeks per charge** ([§7.2](#72-in-production-v017-1721-december-2026)).
- **Five traps** cost us a night, a morning or a test run. All are handled in v0.1.7:
  1. The panel's idle timer, counted from boot, can switch it off before the
     app has set the next alarm.
  2. **The clock the panel's alarms run on gains about 1.1–1.25 % while asleep,** and
     nothing corrects it: network time is off, and the app's own clock reads right
     regardless. After two days on the wall the alarms fired 27 minutes early. The app
     now resets that clock at every wake and aims each alarm late by the measured rate.
  3. A launcher install from a new URL wipes the app's storage, and with it the pairing.
  4. A launcher **update** is downloaded at a wake but installed only once the panel
     sleeps; the new version runs from the next wake. Meanwhile the screen may show
     Samsung's install screen, part-drawn. Keeping the panel awake just delays it.
  5. Any DOM change triggers a full e-paper refresh.
- **Colours are muted.** That is partly the Spectra 6 inks themselves. It is
  also partly that Tesserae's `circuitpython_png` renderer ignores the palette
  profile's saturation, exposure and S-curve (see [§8](#8-display-orientation-and-colour)).

---

## 2. The hardware

| | |
|---|---|
| Model | Samsung EM32DX, **LH32EMDIBGBXEN**. Not the EM32DX-A (LH32EMDIAGBXEN), which has a low-power 2.4 GHz radio for network wake |
| Panel | 31.5" E Ink Spectra 6: black, white, yellow, red, blue and green, plus dithering. 2560×1440 native, landscape, 0.272 mm pitch |
| SoC / memory | ARM Cortex-A55, 1 GB RAM, 8 GB eMMC |
| OS | Tizen 8.0, the 2024 signage platform. Seller Office model group `24SIGNAGE_BASIC`, lineup EMDX / EMDXA / EMDX_13 |
| Web engine | Chromium M108 (Samsung's table for 2024 / Tizen 8.0 signage) |
| Battery | 4600 mAh Li-ion, replaceable; USB-C 25 W charger. Ships at about 30 %. Low-battery icon below 10 % |
| Radio | Wi-Fi 5 and BT 5.0. **One** Wi-Fi radio: from full sleep it is invisible on the network and cannot be woken over it |
| I/O | USB-C data (USB-stick content), USB-C power, PoE+ through an RJ45-to-USB-C dongle |
| Weight / size | 2.4 kg; 727.3 × 422.7 × 17.9 mm; VESA 200×200 (M4); wire hanging kit included |
| Image formats (stock) | BMP, JPG, PNG up to 7680×4320 |
| Refresh | A full Spectra 6 refresh flashes for roughly 30 s at this size (measured, by eye). Samsung's manual says to allow about 5 minutes for the image to stabilise |
| Panel care | Samsung: "image refreshing once every 3 days is required to protect panel cells". Hence the daily "screen protection" refresh, [§9](#9-the-samsung-e-paper-mobile-app) |
| Power while showing an image | 0 W; about 10 W while refreshing (datasheet) |

**Firmware.** Samsung's support pages served `S-RSEDWWC_1130.7` (July 2026).
Other versions seen in the wild are 1050.1, 1090.4, 1100.0 and 1120.1. Our unit
reported **S-RSEDWWC-1061.0** after updating through the E-Paper app. Frame's
results are all on 1130.7. Where our panel differs from Frame's, the firmware
version is the first suspect.

**Samsung's battery claims:**
- datasheet: "up to 500 days" at one content change every three days;
- press and CNX: up to 200 days at one change a day;
- the EM32DX-A: 70–80 days at one update a day.

All of these assume the stock player, waking on Samsung's own schedule.

---

## 3. Software platform and APIs

Apps are Tizen web apps (`.wgt`), profile `tv-samsung`, `required_version="8.0"`.
Samsung's product APIs load from `$WEBAPIS/webapis/webapis.js`. The old SSSP
`b2bapis.*` layer is deprecated on Tizen 8, so don't use it.

### What works on firmware 1061.0 (measured)

| API | Result on our panel | Notes |
|---|---|---|
| `webapis.epaper.getVersion()` | `"1.0"` | Partner privilege `http://developer.samsung.com/privilege/systemcontrol`, as for every `epaper` call |
| `epaper.setScheduleWakeupTime({year,month,day,hour,minute,second})` | ✅ wakes the panel from full sleep with a cold boot | Device-local wall-clock time, month 1–12. Up to one week ahead. Returns an id |
| `epaper.getScheduleWakeupTime(id)` | ❌ `TypeMismatchError: invalid parameter` | You can't read back the alarm you set. The app keeps its own record (`lastArmed`) |
| `epaper.cancelScheduleWakeupTime(id)` | not used | Frame: fails (`UnknownError`) for alarms set before the last wake. Alarms are effectively uncancellable |
| `epaper.goToSleep()` | ✅ | JS keeps running for a while afterwards (Frame: 20–130 s) |
| `epaper.setNetworkStandby("OFF")` / `getNetworkStandby()` | ✅ / `"OFF"` | Must be OFF for full sleep; ON costs 1.5–2 %/h |
| `epaper.setAutoSleepTime(x)` / `getAutoSleepTime()` | ✅ `'10MIN'` accepted; reads back `10` | Values `OFF`, `3MIN`, `5MIN`, `10MIN`, `20MIN`, `30MIN`, `60MIN`. The getter returns a bare number. This is the E-Paper app's **"Sleep after"** |
| `epaper.setScreenRefreshTime({hour,minute})` / `getScreenRefreshTime()` | ✅ / `{"hour":"13","minute":"6"}` (strings) | A reseller's Samsung guide says it "currently is not working on E-Paper"; it does work on 1061.0. This is the E-Paper app's **"Screen protection time"**, and **it wakes the panel from full sleep every day** |
| `epaper.isScheduledPlayBootReason()` | ✅ `1` after an alarm boot, `0` after a button boot or a launch | The app reports it but doesn't need it: both kinds of boot take the same path |
| `epaper.screenRefreshNow()` | not used | Frame: throws. A DOM change is what triggers a refresh |
| `webapis.deviced` (battery) | ❌ **absent** | Frame found it on 1130.7, although Samsung documents it "Since 10.0" |
| `tizen.systeminfo` `BATTERY` | ❌ `DBus returned error` | |
| `navigator.getBattery()` (Chromium Battery Status API) | ✅ level and charging | It read 100 % for the first ~9 hours off a full charge, then tracked properly. See [§7](#7-battery-measurements) |
| `webapis.network.getMac()`, `getIp()`, `getWiFiSignalStrengthLevel()` | ✅ | The device id is `em32dx_` plus the last six hex digits of the Wi-Fi MAC |
| `webapis.productinfo.getRealModel()`, `getFirmware()` | ✅ | |
| `webapis.timer.getCurrentTime()` | ✅ `{year,month,day,hour,minute,second}` | **Reads the clock the panel's alarms run on.** It was 1708 s ahead of the app's `Date` on 14 Dec, while `Date` was right |
| `webapis.timer.setCurrentTime({…})` (privilege `devicetimer`) | ✅ **corrects that clock** | 1708 s ahead before the call, −1 s after (14 Dec). The app calls it at every wake |
| `webapis.timer.getNTP()` | `{"address":"","timeZone":"Universal","use":"OFF"}` | Network time is off on the panel |
| `tizen.alarm.add(new tizen.AlarmAbsolute(t), appId)` | ✅ starts the app after a cold boot; a **no-op if the app is already running** | Doesn't survive sleep by itself; it fires at boot if due |
| `blob:` URLs for images | ❌ (Frame) | Use `data:` URLs. The app reads the PNG with `FileReader` |

### `config.xml` entries that matter

| Entry | Why |
|---|---|
| `<tizen:metadata key="http://samsung.com/tv/metadata/application/epaper.support" value="true"/>` | Without it the Custom source refuses to install the app |
| `<tizen:metadata key="http://tizen.org/metadata/app_ui_type/base_screen_resolution" value="always"/>` | A real 2560×1440 page, so frames show 1:1. Without it the page is 1920×1080 and gets scaled |
| The six **VXT Player** metadata keys: `prelaunch.support`, `settings/background.rendering.support`, `disable.bgtimer.throttle`, `use.network`, `screen/orientation`, `discardable.memory.limit` | Makes the launcher start the app on every boot. **The key finding of this project:** [§5.4](#54-getting-the-app-started-after-every-wake) |
| `screen-orientation="landscape"`, `background-support="enable"` | Landscape page; keep running in the background |
| Privileges: `systemcontrol` (Partner), `devicetimer`, `alarm`, `application.launch`, `network.public`, `productinfo`, `internet`, `tv.inputdevice` | |
| Package id: exactly **10 characters** (`TessEM32dx`) | Required by the launcher |

---

## 4. Installing apps: the Custom content source

The panel's **Custom** content source is Samsung's old SSSP "URL Launcher". In
the E-Paper app you give it a URL (`http://host:port/install`) and a timeout.

- **It fetches `<url>/sssp_config.xml` at every cold boot.** That includes alarm
  wakes and button presses. Once we saw a button boot start the app without the
  fetch.
- `sssp_config.xml` needs:
  - `<ver>`;
  - `<size>`, the **exact** byte size of the .wgt;
  - `<widgetname>`, which is the package id;
  - `<webtype>tizen</webtype>`.

  The server must send `Content-Length` (no chunked transfer). Python's
  `http.server` and `tools/dev-server.js` both do.
- If `<ver>` is **newer** than the installed app, it downloads `<widgetname>.wgt` at
  that wake, but the old version keeps running. The launcher **installs while the panel
  sleeps**, and the new version starts at the next wake. On 14 Dec, 0.1.7 sat downloaded
  for 15 minutes while the panel was kept awake; once it slept, the next boot ran 0.1.7.
  The screen can show Samsung's install screen, part-drawn, until that next wake.
- **Same URL, newer version: the app's `localStorage` survives,** and with it the
  Tesserae pairing (0.1.2 → 0.1.3 → 0.1.4, all fine).
- **A changed URL is a fresh install that wipes `localStorage`.** Tesserae then
  sees a known MAC without a token. The app shows "Register me", and you need
  **Allow re-pair** on the device's page in Tesserae.
- **sdb installs** (Developer Mode) keep the app's data too.
- The package must be signed by a Samsung **TV** distributor certificate at
  **Partner** level that lists this panel's DUID. Otherwise the install fails with
  "Invalid certificate chain" (error −3) or a black screen.
- Samsung says installing `.wgt` from USB is no longer supported.
- An app can also set the Custom URL itself (`webapis.systemcontrol.setCustomAppInfo`). We didn't use it.

---

## 5. The deep-sleep problem and how it was solved

### 5.1 The problem

Out of the box the panel offers two kinds of sleep:

- **Network standby ON.** The panel stays reachable: Wake-on-LAN, then MDC (Samsung's
  display-control protocol, TCP 1515) to push images. Every open-source
  integration we found works this way: node-samsung-emdx, ha-emdx,
  emdx-controller, frontpage and FrameOS. It costs **1.5–2 % per hour** asleep
  (Here-Be-Dragons/samsung-epaper-birds), so the battery lasts about two days.
- **Full ("deep") sleep, Wi-Fi off.** Cheap: Frame measured about 1 % a day. But
  nothing on the network can wake the EM32DX from it. The stock player only wakes
  on Samsung's own schedule (the app's wake-up list and the daily screen refresh),
  or when someone presses the power button.

### 5.2 Approaches considered

| Approach | Needs | Battery evidence | Verdict |
|---|---|---|---|
| **A. Network standby + WoL + MDC push** | Nothing on the panel | 1.5–2 %/h → about 2 days (Here-Be-Dragons) | Rejected: no battery life |
| **B. SwitchBot presses the power button, then a server pushes over MDC and sends the panel back to deep sleep** (`0xC7 53` set content download, then `0xB5 00` standby off and `0x11 00` power off) | A SwitchBot Bot on the frame (about 5 mm off the wall), Bluetooth in range, the MDC PIN. **No custom app or certificate** | about 1.2 %/day at 2 changes/day; 75 % after 3 weeks (4upsick, r/eink) | A good **fallback**; the owner owns a SwitchBot |
| **C. Stock daily wake-up list + server push when the panel appears** | MDC, network standby only while awake | Not measured | Fixed times only. Possible, but clunky |
| **D. MDC on-timer `0x25` + a server that waits for the panel to show up** | MDC | Frame's first plan (WAKE.md option A) | Superseded by E |
| **E. Custom Tizen app that sets its own wake with `webapis.epaper` and full-sleeps** | Partner certificate for the panel's DUID, Developer Mode once | Frame: about 1 %/day asleep plus about 1 % per wake. swedax94 (r/eink) reported more drain than real deep sleep and went back to the SwitchBot | **Chosen.** the owner updates 2–3 times a day and accepts a month per charge |

Two things we didn't know at the start turned out to decide approach E:

1. **Can a hobbyist get a Partner certificate?** Samsung's docs read as if Partner is
   a business programme. lexdoudkin/frontpage was refused in early 2026. Frame got
   one in October 2026. **We got one on 11 December 2026,** on an ordinary free Samsung
   account. Certificate Manager offered Partner in the distributor step, and
   Samsung's servers issued it when we pressed Finish with the DUID. The issuer is
   "VD DEVELOPER Partner CA Class", valid for one year.
2. **Does the app get started again after the wake?** See §5.4.

### 5.3 The shape of the solution

```
 panel alarm ──cold boot──► launcher (fetches sssp_config.xml) ──starts app──► app
     ▲                                                                       │
     │   app: check in with Tesserae ─► arm next alarm at once ─► fetch PNG ─► paint 1:1
     │        wait for the e-paper refresh to settle (≥150 s after load, ≥60 s after paint)
     │        idle timer back to 5 min · network standby OFF · goToSleep()
     └────────────────────────────── full sleep, Wi-Fi off ◄─────────────────┘
```

The server decides when the panel next wakes. The app just obeys
`next_poll_s` / `wake_at`, and does a full sleep whenever the answer is at least
5 minutes away.

### 5.4 Getting the app started after every wake

This is the part that changed most as we learned.

1. **Frame's finding (1130.7):** after a cold boot the launcher checks
   `sssp_config.xml`. It starts the app only if there is a newer version (2 of 9 boots).
   Frame's fix is server-side: MDC `0xC7 81 01` ("source = Custom") starts the app
   in about 10 s (8 of 8). Their server tries every minute, and a sleeping panel
   simply doesn't answer. Other `0xC7 81` values: `01` Custom, `02` Mobile, `00` black.
2. **Our first design (v0.1.0–0.1.2)** followed Frame's in-app alternative.
   Before every sleep the app also sets a `tizen.alarm` for its own app id, 30 s
   after the panel alarm. At boot that alarm is overdue, so Tizen starts the app.
   It worked for every scheduled wake. A **power-button** wake started nothing:
   the launcher fetched `sssp_config.xml`, saw the same version and stopped. The
   screen stayed static because nothing redrew it.
3. **the owner challenged the claim that "the firmware never starts the app on a button
   press"**, and that led to the fix. Frame's history showed that for one night
   (package 2.0.11, commit `dada9406`) they had copied **Samsung VXT Player's
   metadata** into `config.xml`. With it, the launcher started the app by itself
   on every wake. They removed it again (`492c9a58`), because they didn't want
   their app starting on wakes with nothing new. For us that is exactly what we
   want.
4. **v0.1.3 tested it on our panel:**
   - **Button press at 12:44:29:** the launcher fetched the config, the app started at
     12:44:34 (`bootReason=0`), and it checked in at 12:44:35. No alarm was due.
   - **Button press at about 13:01:50:** the app started at 13:02:07, without the config fetch.
   - **Scheduled wakes:** the panel was up at 12:56:42 and the launcher started the
     app 10 s later. Our Tizen alarm came due at 12:59:10, found the app running and
     **did nothing**, so there was no double start.
   - **Result: 2 of 2 button wakes and 2 of 2 scheduled wakes.**
   - The production build (v0.1.4) keeps it, and later wakes on 0.1.4 behaved the same.
5. **The Tizen alarm stays** as a silent backup. It costs nothing, and if the
   launcher ever misses, the panel would otherwise sleep until the next day's
   screen refresh.

**Side effect of VXT metadata:** Samsung's launch screen is drawn over the glass
at boot, so every wake ends with one full repaint by the app. That was true before
as well.

### 5.5 Bugs and quirks found on the way, and the fixes

| # | What happened | Cause | Fix (version) |
|---|---|---|---|
| 1 | **Overnight test: 8 perfect 30-minute wakes, then the panel stayed asleep from 03:25 until a button press at 08:22** | The panel's **idle timer ("Sleep after", 5 min) counts from boot**. The panel booted ahead of the alarm (clock drift, #3). The Tizen alarm started the app 30 s after the alarm time. The app then waited 150 s from page load before arming the next alarm and sleeping. The previous seven cycles beat the idle timer by seconds; the 03:20 one lost, so no alarm was armed. The E-Paper app showed "Screen protection time, next scheduled: 03:21": the 03:22 cycle never armed | **Arm the next alarm and screen-refresh time as soon as the plan is known**, before the settle wait. Raise the idle timer to 10 min at start and set 5 min just before sleeping. The start report includes `lastArmed` (v0.1.2). Then 20+ consecutive on-time wakes |
| 2 | **Power-button wake did nothing** | Launcher only starts a newer version | VXT metadata (v0.1.3), §5.4 |
| 3 | **The panel woke early, and earlier each day.** 0.7–2 min early on 12 Dec, then 9.5 min (13 Dec 06:38), 11.7 min (09:35) and 27 min (14 Dec 06:20) | **Clock drift**: the alarm clock (`webapis.timer`) gains ~1.1–1.25 % while asleep and nothing resets it. It grew at a steady 1.23–1.24 % between the 13 and 14 Dec wakes, and `getCurrentTime()` then read 1708 s ahead. Something reset it during long awake spells on 12 Dec, but never during the 3–4 minute wakes | `timer.setCurrentTime` from Tesserae's time at **every** wake (v0.1.6; the alarm after it rang 13 s early); aim each alarm late by the drift rate learned between two resets, 1.1 % until measured (v0.1.7); wake lead 30 s |
| 4 | **Why drift was dismissed on 12 Dec (wrongly)** | On v0.1.2 the app was started by the Tizen launch alarm, which runs on the corrected clock, so check-ins landed ~40 s after the set time however early the panel had booted. The "90–110 s boot lead" seen next was accumulated drift; on 11–12 Dec v0.1.1 still had Frame's 0.76 % correction, which hid most of it | See #3 |
| 5 | **An unplanned wake at 23:44** | The daily **screen-protection refresh** wakes the panel from full sleep. The app had moved it to 23:44 in an earlier cycle | The app sets the refresh time to its next planned wake every cycle, so the two wakes coincide |
| 6 | **The panel slept by itself while the app was awake on the charger** (21:03, 22:45) | Factory idle timer of 30 min | The app manages the idle timer (#1). On mains it keeps a **spare alarm** 30 min ahead, so the panel comes back. It did at 21:42, 22:43 and 23:13 |
| 7 | **Debug bar caused a full refresh every 30 s** | Any DOM change triggers an e-paper refresh | Debug text changes only together with a paint (v0.1.0). The production build has no debug bar |
| 8 | **Double start at 09:00–09:05** | The launcher installed a new version (0.1.2) it downloaded at that wake, then restarted the app | Not a bug. It only happens on updates |
| 9 | **Server intervals under 5 min** (for example 167 s, to meet a lineup render) | Alarms closer than ~4 min are lost (Frame), because the panel is still going down | The app stays awake and polls for intervals under 300 s (`minDeepSleepS`) |
| 10 | **Unplugging USB while awake** | Frame: the panel drops straight into deep sleep without telling the app | On the charger the app keeps a spare alarm armed. Since v0.1.4 a button press also recovers it |
| 11 | **Sleeping during a refresh** | Frame: leaves a half-drawn screen and loses the alarm | Sleep no sooner than 150 s after page load and 60 s after a paint |
| 12 | **Duplicate alarms** | Alarms can't be cancelled; re-arming the same minute is wasteful | The app de-duplicates per minute, within one run only (see #13). A button wake can still leave one stray short wake at an old alarm time |
| 13 | **The scheduled dashboard never arrived** (13 and 14 Dec): the panel woke early, was told to come back a few minutes later, and slept until a button press | The early boot used up the 06:47 alarm, but the app's per-minute record still listed it, so re-arming 06:47 was skipped as "already set" | The record is cleared at every start (v0.1.5). Note that with a fast clock, re-arming alone doesn't help: the panel already thinks it's 06:47 |
| 14 | **The screen froze half-drawn after an update** (14 Dec 08:30): the launcher downloaded 0.1.6 at a button wake, and the panel went back to sleep | Not a fault: the launcher installs while the panel sleeps, and its install screen stays on the glass until the next wake, which then runs the new version (0.1.6 checked in 30 s after the next press, with no second download) | Nothing to fix. Publish, press the button once, and the version after that wake runs. v0.1.7's "stay awake while an update is waiting" (`installUrl`) was built on the wrong model: it only delays the install. Keeping the panel awake via Wake every 1 minute didn't help either |

---

## 6. Anatomy of one wake (v0.1.7)

These are typical times from the 12 December logs. T is the moment the panel powers up.

| Time | Event |
|---|---|
| T, about 10–30 s before the alarm | The panel boots slightly ahead of its alarm, with its alarm clock corrected at the last wake (§5.5 #3) |
| T + a few s | Wi-Fi up. The launcher fetches `sssp_config.xml` |
| T + 5–20 s | The launcher starts the app (VXT metadata). The app reports `start:` to Tesserae |
| T + ~1 s after start | Check-in: `/status`, then `/frame` (ETag), then a download if the frame changed |
| immediately | The panel's clock is set from Tesserae's time; the next alarm is armed, aimed late by the drift rate; the screen-refresh time is set to the same minute; the idle timer is raised to 10 min (20 min if an update is waiting) |
| T + ~30 s | The PNG is painted 1:1 and the refresh flashes for ~30 s |
| ≥ 150 s after page load, ≥ 60 s after paint | Idle timer back to 5 min, network standby OFF, `goToSleep()` |
| T + 3–4 min | The panel is off the network |
| alarm + 30 s | The backup Tizen alarm comes due. The app is already gone, and the alarm stays in the past until the next boot |

**The start report** is sent to Tesserae's device log at every start:

```
start: bootReason=1 autoSleep=5 refreshTime={"hour":"13","minute":"27"} lastArmed=2026-12-12T13:27:55.236Z idleNow=10 clock=2026-12-12T13:20:45.481Z
```

- `bootReason`: 1 = alarm, 0 = button or launch.
- `autoSleep`: the idle timer the panel woke with.
- `lastArmed`: the alarm the app set before the last sleep.
- `idleNow`: the idle timer after the app raised it.
- `panelClock` / `panelAhead`: the alarm clock (`webapis.timer`) and how far ahead of the real time it reads, before this wake resets it.
- `earlyBy`: for an alarm boot, how long before the armed time the app started.
- `lastClockSet`: what the previous wake's reset saw before and after.
- `drift` / `aimPct`: the learned drift rate and the rate used to aim alarms.

The report also includes `networkStandby`, `ntp` and a `scheduledWake=ERR TypeMismatchError` entry, from the unreadable alarm getter. Since v0.1.6 a start report looks like:

```
start: bootReason=1 … lastArmed=2026-12-14T08:57:40.034Z clock=2026-12-14T08:57:27.486Z panelAhead=4s earlyBy=13s lastClockSet={"at":"…08:48:28Z","panelOffBefore":1,"panelOffAfter":-1,"ok":true}
```

---

## 7. Battery measurements

### 7.1 Our panel, 11–12 December 2026

The panel was unplugged at 23:26 on 11 December at 100 %. Readings come from the app
(`navigator.getBattery`, integer percent) and from the Samsung E-Paper app. The
daytime run used a 10-minute interval and a new dashboard every 20 minutes.

| Period | Battery | Wakes | New dashboards | Per wake |
|---|---|---|---|---|
| Overnight, 23:26 → 08:22 (30-min wakes, then the stranded sleep) | 100 → 99 % (Samsung app, 08:25 and 08:35) | 8 + 1 button | 4 | **~0.1 %?** (meter suspect, see below) |
| Daytime, 08:30 → 11:59 | 99 → 71 % | ~22 | 10 | **~1.25 %** |
| Whole run, 12.5 h | 100 → 71 % | ~30 | ~14 | **~1 %** |
| Button tests and 0.1.4 roll-out, 13:02 → 13:25 | 59 → 54 % | 6 | — | ~0.8–1 % |

What this tells us:

- **Wakes are the budget.** In the daytime the cost per wake hardly depended on
  whether the wake drew a new dashboard. The cost is the 3–4 minutes the panel is
  awake (boot, Wi-Fi, launcher screen, app, settle), not the redraw.
- **The overnight figure doesn't fit.** The app reported a flat 100 % all night.
  The Samsung app said 99 % in the morning, and real values started to fall soon
  after. **Inferred:** the meter sits at "full" for the first hours after a charge
  (a Li-ion top-of-charge plateau, or firmware smoothing), so overnight wakes were
  under-counted. Treat the first hours after a full charge as unreliable.
- **A 10-minute cadence costs about 8 % an hour.** That is fine for a test, ruinous on the wall.
- **Drain while asleep is not yet measured.** Frame measured about 1 %/day on 18–19 November.
  Our overnight data hints at less, but the meter was stuck.

### 7.2 In production (v0.1.7), 17–21 December 2026

Four days on the room wall, on battery, with no button presses: lineup pushes at
06:45 and 08:55, Tesserae's "wake every" at 24 h.

| Day | Morning wake | Second wake | Battery at the two check-ins |
|---|---|---|---|
| 18 Dec | 06:46:34 | 08:56:57 | 23 % → 20 % |
| 19 Dec | 06:46:25 | 08:56:52 | 19 % → 18 % |
| 20 Dec | 06:46:35 | 08:56:57 | 15 % → 14 % |
| 21 Dec | 06:46:29 | 08:56:56 | 14 % → 10 % |

- **The wake schedule works.** Exactly two alarm wakes a day, no extra or early wakes. Each
  check-in lands 20–50 s after Tesserae's predicted wake, after the lineup push (06:45:2x,
  08:55:2x), so the new dashboard is always waiting.
- **The drift correction works.** The learned rate stayed at 1.20–1.23 % (per `drift` in the
  start reports). At each morning wake the panel's clock read 955–967 s ahead, which is what
  the app had aimed for; after the 2-hour sleep it read 93–96 s ahead.
- **Battery: 23 % (17 Dec 08:57) → 10 % (21 Dec 08:56), 13 % in exactly 4 days: about
  3¼ % a day** (3–3½ %, as the meter reports whole percents). That is 8 wakes, so at the
  1¼–1½ % per wake measured on 12 Dec most of it is the wakes, and full sleep costs little.
  The readings are too coarse to split the two cleanly.
- **About 4 weeks per charge** (26–30 days from full to the 10 % low-battery point) at two
  wakes a day. One wake a day would give roughly 6–7 weeks.

### 7.3 Projection before production (written 12 Dec)

| Assumption | %/day | Days per charge (100 → 10 %) |
|---|---|---|
| 1.25 %/wake, negligible sleep drain | ~2.5 | ~36 (5 weeks) |
| 1 %/wake, negligible sleep drain | ~2 | ~45 (6–7 weeks) |
| 1.25 %/wake plus Frame's 1 %/day asleep | ~3.5 | ~26 (4 weeks) |

That gave **4–7 weeks**. Production landed at the low end (§7.2), which matches the
third row: about 1¼ % per wake plus some drain while asleep. Widgets that declare change times can add wakes ([§11](#11-how-tesserae-drives-the-panel)).
Every extra wake costs about a day's sleep.

### 7.4 Other people's figures (reported)

| Approach | Source | Result |
|---|---|---|
| Custom app, scheduled wake | Frame, 18–19 Nov 2026 | ~1 %/day asleep plus ~1 % per picture change |
| Custom app, scheduled wake | swedax94, r/eink | "Noticeably more than real deep sleep"; switched back to SwitchBot |
| SwitchBot plus MDC push | 4upsick, r/eink | ~1.2 %/day at 2 changes/day; "over a month", ~3 months estimated |
| Network standby / WoL | Here-Be-Dragons | 1.5–2 %/h, about 2 days |

**Inferred:** a SwitchBot wake is cheaper per wake (press, push, about 15 s, off)
than an app wake, which needs a cold boot, the launcher, the app, a settle wait and
two refreshes. On cost per wake alone, the SwitchBot route would last perhaps twice as long.
The app route wins on everything else: no hardware on the frame, any schedule,
ad-hoc updates with a button press, and telemetry.

### 7.5 Where the battery is logged

A cron job on the Tesserae server runs `tools/batterylog.py` every minute. Each
check-in and start report appears as one line in `~/em32dx-install/battery.log`,
times in UTC:

```
2026-12-12 13:20:45 checkin battery=54% charging=False fw=0.1.4 next=504s predicted=2026-12-12 13:29:09
2026-12-12 13:20:45 app [tizen-epaper] start: bootReason=1 autoSleep=5 refreshTime=... lastArmed=... idleNow=10 clock=...
```

For the most precise reading, use the Samsung E-Paper app. MDC also reports the
battery (`0x1B 73` in Frame's notes), but we haven't used it.

---

## 8. Display, orientation and colour

### 8.1 Orientation (measured)

- **The panel's own orientation setting in the E-Paper app must be Landscape.** On
  Portrait, the panel shrinks the 2560×1440 app page and letterboxes it into a
  portrait frame, with black bands top and bottom. Samsung partner docs also say
  to rotate in the app, not with the SSSP rotate.
- **Hanging position.** The panel is turned **90° anticlockwise** from lying flat
  in landscape, so the native top edge is on the **right**. That is **rotation 270**.
  Tesserae records it as orientation `portrait_flipped`: a 1440×2560 portrait
  canvas, turned into the native 2560×1440 buffer on the server. The app paints
  1:1 and draws its own status pages rotated with CSS.
- With `base_screen_resolution=always`, `innerWidth × innerHeight` is exactly
  2560×1440 and a frame paints pixel for pixel, with no overscan. The test
  pattern's border was visible on all four sides and the six colour bars were clean.

### 8.2 Refresh behaviour

- **Any DOM change triggers a full Spectra 6 refresh.** That includes one changed
  character in a status line. So the app changes the DOM only when it means to repaint.
- Each start is a blank page with Samsung's launch screen on the glass, so the app always repaints once per wake.
- The app swaps in a fully decoded `<img>` as a single DOM change.

### 8.3 Colour

- **On Spectra 6 the inks are dark and muted** next to a backlit screen, and white
  is a light grey. the owner's first impression: "quite dark and a bit muted and not very
  saturated". A dashboard he brightened by hand before pushing looked clearly better.
- **What Tesserae applies for this panel.** The device uses the `circuitpython_png`
  renderer: an indexed PNG, dithered by Tesserae to the six nominal Spectra 6
  colours (gamut `waveshare_e6`). In `app/quantizer.py`, `circuitpython_indexed_image`
  applies only:
  - the **dither** mode (Floyd–Steinberg or none);
  - **contrast**;
  - the palette profile's **edge** settings: smoothing, preserve line art and protect native colours.

  It does **not** apply the profile's **saturation, exposure, S-curve or measured
  palette.** Tesserae's own docstring lists that as a future, opt-in feature. So
  changing those sliders on the Calibration tab does nothing on this panel.
- **Contrast trap:** for this renderer, any contrast other than 1.0 is applied as
  `ImageEnhance.Contrast(img.convert("L"))`. That turns the **whole image greyscale**
  before the dither. **Leave Contrast at 1.0 on a colour panel.**
- **Options for more vivid colour:**
  1. Add tone settings to `circuitpython_png`. Planned: see
     [HANDOFF-circuitpython-tone.md](HANDOFF-circuitpython-tone.md).
  2. Declare the panel's gamut as `rgb24`. Tesserae then sends a full-colour PNG and
     Samsung's own pipeline maps it to the inks; Frame's E5 found the panel does its
     own processing of full-colour images. This is untested by us, and Tesserae's
     tone settings still wouldn't apply.
  3. The catalog entry also allows `pi_png` (full-colour RGB). It is untested
     with this app, and its tone settings are meant for the Pi client to apply, so
     they would be lost here too.
  4. Design dashboards with colours near the pure inks, which print solid instead of dithered.

---

## 9. The Samsung E-Paper mobile app

The iOS/Android app talks to the panel over **Bluetooth LE** (our inference: it
works while the panel is asleep and off Wi-Fi). Settings sent from it, such as the
Custom URL, take effect without the network. Its settings map onto the
`webapis.epaper` calls like this:

| E-Paper app setting | API | Notes |
|---|---|---|
| **Screen protection time** ("Next scheduled: hh:mm") | `setScreenRefreshTime` | Daily refresh. **It wakes the panel from full sleep.** The app overwrites it every cycle; it showed "03:21" on the morning of the missed wake, which identified the bug |
| **Sleep mode** ("Deep sleep mode") / **Sleep after** ("5 minutes") | `setAutoSleepTime` | Idle timer from boot. The factory setting was 30 min. The app sets 10 min while working and 5 min before sleeping |
| **Content source → Custom**: Custom app URL, Time Out | `setCustomAppInfo` | Changing the URL is a fresh install, which loses the pairing |
| **Developer mode** ON plus **PC IP** | | Opens sdb on port 26101 **for that one IP only**. Restart the panel after changing it |
| Orientation | | Must be **Landscape** for this app |
| Battery level | | The most trustworthy reading we have (integer %) |
| Hidden menu | | Tap the "Devices" icon 10 times (forum report): Secure MDC, Custom App Player |
| Factory reset | | Hold PAIRING + MODE for 5 s (Samsung guide) |

Connecting with the app doesn't appear to wake the panel's Wi-Fi or disturb the app's cycle.

---

## 10. Developer tooling quirks

- **No simulator or emulator.** Samsung has no e-paper simulator, and its TV
  emulator (QEMU/HAXM) doesn't run on Apple Silicon. The Tizen CLI, sdb and
  Certificate Manager do run on Apple Silicon macOS, as x86 builds under Rosetta.
  This project tests its logic in Node and in Chrome against fakes of the Samsung APIs.
- **Samsung Certificate Extension 2.0.73 or newer** is required to create
  certificates since September 2025. We used 2.0.75, Certificate Manager 3.1.3,
  TV Extensions 10.0.0 and Tizen CLI 2.5.25 (Tizen Studio 6.1).
- **Get the DUID with `sdb shell 0 getduid`.** It is a 13-character code.
  `webapis.productinfo.getDuid()` returns a different value that the certificate
  won't accept (Frame).
- **Certificate Manager needs the internet at Finish.** Samsung's servers issue the
  certificates. During our WAN outage that meant a phone hotspot.
- **Cancelling the wizard part-way throws away the new author certificate.**
  Nothing is saved until the whole profile is finished, which needs the DUID. So
  have the panel on the network before you start.
- **Developer Mode allows exactly one PC IP.** sdb connections from any other
  address are refused, including your Mac's other network interface. Give the
  development machine a DHCP reservation. On a Mac with both Wi-Fi and wired
  Ethernet, check which one is actually in use (`route -n get <panel-ip>`). An
  iPhone USB tether can quietly take the default route.
- **The panel is only reachable while awake.** Off the charger it deep-sleeps
  after the idle timer, and the sdb session goes stale. Reconnect with
  `sdb disconnect`, then `sdb connect <ip>:26101`, before an install.
- `tizen run -p TessEM32dx.Tesserae` hangs if the app is already running.
  `sdb shell 0 debug <appid>` (Web Inspector) worked once, then returned "closed".
  The app's start report in Tesserae's log turned out to be the dependable way to
  see what the panel did, including on unattended wakes.
- The router routes between the panel's VLAN (192.168.3.x) and the LAN
  (192.168.1.x). Nothing about this app needs them on the same subnet.

---

## 11. How Tesserae drives the panel

- **Device kind** `samsung_em32dx` comes from `server/hardware/samsung/em32dx.json`,
  installed on the server (upstream as of dmellok/tesserae#761). Protocol `esp32_client`,
  renderer `circuitpython_png`, `auto_select` off so it never captures other panels in relay pairing. The panel is declared as 1440×2560 portrait, with a
  native 2560×1440 buffer. Without the entry, the app pairs as
  `circuitpython_generic` and moves itself to `samsung_em32dx` once the entry exists.
- **Pairing.** The app polls `/discover` every 30 s, for up to 10 min on battery
  and then every 5 min. In Tesserae: Settings → Devices → Discovered → **Register**,
  kind *Samsung EM32DX*. If the app has lost its token (a fresh install), Tesserae
  matches the MAC and asks for **Allow re-pair** on the device page.
- **"Wake every" (`sleep_interval_s`) is a ceiling,** not a fixed cadence. Tesserae's
  `device_poll` shortens the next wake to meet:
  - a projected **lineup** push;
  - a change time a **widget** declares.

  Plain dashboard refreshes don't pull wakes in. The maximum is **24 h** (86400 s).
  For two pushes a day (06:00 and 09:00), set "wake every" to 24 h: the 21-hour gap
  from 09:00 to 06:00 fits, and the panel wakes only for the pushes. There is also a
  wake-alignment "times" mode.
- **JIT rendering** (lineup timing) renders just before the predicted wake. A
  2560×1440 render takes about **17 s** on the server, so use **60 s ahead**, not 30.
  The 90 s wake lead in v0.1.4 keeps the check-in after the render.
- Tesserae learns the panel's real wake times from check-ins (`predicted_next_wake_at` in telemetry).
- **Where to look on the server:**
  - device log lines: `data/core/events.db`, table `events`, `target='client_log'`;
  - telemetry: `data/core/device_telemetry.json`;
  - last status: `data/core/device_status.json`;
  - settings: `data/core/settings.json`, `devices.<id>`.
- **A lesson from the bring-up:** when the server's data disk is full,
  registration fails with "Server error". A retry then fails with "instance file
  already exists", because of a zero-byte `data/devices/<id>.json`. Free space,
  move the empty file aside and register again. A full disk also stops renders and
  history for every display.

---

## 12. Open questions

- **Drain in full sleep** on our panel. Small (§7.2), but the whole-percent readings can't separate it from the wakes. A day of no wakes would measure it.
- **Battery meter behaviour after a full charge.** How long does it stay at 100 %?
- **What else resets the alarm clock?** Something did during long awake or charging spells on 12 Dec. Since v0.1.6 the app resets it itself, so this only matters for curiosity.
- **The real drift rate.** Answered: 1.20–1.23 % over 17–21 Dec, steady through cold room nights (§7.2).
- **Does a firmware update to 1130.7 change anything?** For example, whether
  `webapis.deviced` appears, or whether network time can be turned on.
- **The E-Paper app's BLE protocol.** If it is documented or can be sniffed, it
  could give a precise battery reading and remote settings without MDC.
- **`rgb24` / Samsung's own dithering** compared with Tesserae's dithering, for colour.
- One unexplained short reboot on the charger at 22:13 on 11 December, with no start report.

---

## 13. Sources and references

**Projects on this panel**

- artRybka/Frame (MIT). Use the **main** branch: the default branch is a stale
  `claude/…` one, and the docs are in Polish. https://github.com/artRybka/Frame/tree/main
  - `docs/WAKE.md`: waking on battery, the custom-app alarm (E16), MDC launch `0xC7 81 01`, MDC on-timer `0x25`.
  - `docs/EXPERIMENTS.md`: E1–E17, including E5 (does the panel process images itself?) and E13 (waking on battery).
  - Commits `dada9406` (VXT Player metadata copied, 2.0.11) and `492c9a58` (removed again).
- lexdoudkin/frontpage, the MDC protocol and install-manifest gotchas: https://github.com/lexdoudkin/frontpage/blob/main/PROTOCOL.md
- johanneswilm/ha-emdx, Home Assistant over MDC; battery verified on 1050.1: https://github.com/johanneswilm/ha-emdx
- a-elkaim/emdx-controller: https://github.com/a-elkaim/emdx-controller
- PeitzGreene/node-samsung-emdx, plus the taylorRichie fork, the MDC client used for SwitchBot setups: https://github.com/PeitzGreene/node-samsung-emdx
- Here-Be-Dragons/samsung-epaper-birds, network-standby drain figures.
- r/eink thread "Built my own 32" Samsung color e-paper picture frame", with 4upsick (SwitchBot) and swedax94 (custom app): https://www.reddit.com/r/eink/comments/1ws5p25/built_my_own_32_samsung_color_epaper_picture/

**Samsung documentation**

- E-Paper API (`webapis.epaper`): https://developer.samsung.com/smarttv/develop/api-references/samsung-product-api-references/epaper-api.html?device=signage
- DeviceD API (battery, "Since 10.0"): https://developer.samsung.com/smarttv/develop/api-references/samsung-product-api-references/deviced-api.html?device=signage
- Alarm API: https://developer.samsung.com/smarttv/develop/api-references/tizen-web-device-api-references/alarm-api.html?device=signage
- SystemInfo API: https://developer.samsung.com/smarttv/develop/api-references/tizen-web-device-api-references/systeminfo-api.html?device=signage
- Signage model groups (Tizen 8.0, `24SIGNAGE_BASIC`): https://developer.samsung.com/signage/develop/specifications/signage-model-groups.html
- Web engine specifications (Tizen 8.0 = M108): https://developer.samsung.com/smarttv/develop/specifications/web-engine-specifications.html?device=signage
- Installing the TV SDK: https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html?device=signage
- Creating certificates: https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/creating-certificates.html?device=signage
- Connecting a device / USB install not supported: https://developer.samsung.com/smarttv/develop/getting-started/using-sdk/tv-device.html?device=signage
- TV simulator: https://developer.samsung.com/smarttv/develop/getting-started/using-sdk/tv-simulator.html?device=signage
- TV emulator: https://developer.samsung.com/smarttv/develop/getting-started/using-sdk/tv-emulator.html?device=signage
- TV Extension release history: https://developer.samsung.com/smarttv/develop/tools/tv-extension/release-history.html?device=signage
- Migrating SSSP to Tizen (`b2bapis` → `webapis`): https://developer.samsung.com/smarttv/develop/migrating-applications/migrating-sssp-to-tizen.html?device=signage
- FAQ, SSSP deprecated from Tizen 8.0: https://developer.samsung.com/smarttv/develop/faq/changes-and-news.html?device=signage
- "E-Paper Setup & Web API's Guide", a Samsung-format guide hosted by a reseller (Developer Mode, `epaper.support` metadata, the supported API subset): https://www.dominodisplay.com/media/catalog/attribute-data/Sch_EPaper_SetUp.pdf
- Samsung E-Paper quick guide, German, 2026: https://itz-display.solutions/wp-content/uploads/Samsung_QuickGuide_E-Paper_Hinweise-fuer-die-Nutzung_2026.pdf
- VXT feature overview: https://images.samsung.com/is/content/samsung/assets/de/business/display-solutions/samsung-vxt/SEG_DIS_VXT_Feature-Uebersicht_2025.pdf

**Product pages, datasheets and support**

- Samsung UK support for LH32EMDIBGBXEN (firmware downloads): https://www.samsung.com/uk/support/model/LH32EMDIBGBXEN/
- EM32DX-A, LH32EMDIAGBXEN: https://www.samsung.com/uk/support/model/LH32EMDIAGBXEN/
- Samsung US product page: https://www.samsung.com/us/business/smart-signage/e-paper/32-inch-emdx-series-color-e-paper-qhd-smart-signage-sku-lh32emdibgbxza
- EM32DX-A, Samsung AU (battery claims): https://www.samsung.com/au/business/smart-signage/others/color-e-paper-emdx-a-lh32emdiagbxxy/
- Bechtle datasheet: https://media.bechtle.com/asrc/180712/1c4b3d4ee288fc9434f5175bf56070570/c3/-/cdbf620d12ef44aab2bc17974543e88d/samsung-em32dx-e-paper-display-datablad-1
- DLT datasheet: https://dlt.com/sites/default/files/resource-attachments/2025-12/Samsung_EMDX-Healthcare_co-branded.pdf
- CNX Software article: https://www.cnx-software.com/2025/04/09/samsung-32-emdx-color-e-paper-display-runs-tizen-8-0-offers-2560x1440-resolution-up-to-200-days-of-battery-life/
- PADS4 certification, firmware 1130.7 and rotation advice: https://docs.pads4.com/certified-devices/samsung/EMDX-076D
- Sklera, preset config needs firmware 1090.4+: https://sklera.freshdesk.com/en/support/solutions/articles/8000126003-samsung-e-paper-emdx-displays

**Tesserae**

- Docs: https://docs.tesserae.ink
- Code read for this document: `app/device_poll.py` (wake planning), `app/quantizer.py` (`circuitpython_indexed_image`, `pack_to_panel_bin`), `app/push.py` (palette profile → renderer settings), `renderers/circuitpython_png/`.
