# Design and findings

Written 2026-12-10, the day before the panel arrived. Everything marked
**unverified** needs the device.

## The device

| | |
|---|---|
| Model | Samsung EM32DX, LH32EMDIBGBXEN (not the EM32DX-A, LH32EMDIAGBXEN) |
| Panel | 31.5" E Ink Spectra 6, 2560×1440 native landscape; portrait mount = 1440×2560, native top edge on the right as it hangs (rotation 270). Panel orientation setting must be Landscape |
| SoC / OS | ARM Cortex-A55, 1 GB / 8 GB, **Tizen 8.0** (2024 signage, model group `24SIGNAGE_BASIC`, lineup EMDX/EMDXA/EMDX_13) |
| Web engine | Chromium M108 (Samsung's table for Tizen 8.0 signage) |
| Firmware seen in the wild | S-RSEDWWC 1050.1, 1090.4, 1100.0, 1120.1, **1130.7** (current, July 2026) |
| Battery | 4600 mAh, USB-C 25 W; ships at ~30 % |
| Radio | one Wi-Fi radio. Unlike the -A model it **cannot be woken over the network from full sleep** |

Sources: Samsung signage model groups and web engine pages, datasheets
(Bechtle, DLT), Samsung UK support page, CNX Software. Full list in the commit
history of this file's research and in [SETUP.md](SETUP.md).

## Why the battery lasts two days, and the fix

Every existing open-source integration (node-samsung-emdx, ha-emdx,
emdx-controller, FrameOS) pushes images over Samsung's MDC protocol (TCP 1515)
and wakes the panel with Wake-on-LAN. That only works with **network standby
on**, which costs 1.5–2 %/h asleep (measured, Here-Be-Dragons/samsung-epaper-birds):
about two days. Full sleep with Wi-Fi off is cheap (~1 %/day measured by Frame)
but nothing on the network can wake the panel from it: people use a SwitchBot to
press the power button.

The panel can wake **itself**: Samsung's E-Paper API
(`webapis.epaper.setScheduleWakeupTime`, Tizen 8.0, Partner privilege) sets an
alarm up to a week ahead, and `goToSleep()` enters sleep. It is reachable only
from a signed Tizen app installed through the panel's Custom content source.
artRybka/Frame proved this on an EM32DX (experiments E16–E20, Oct–Nov 2026):
alarms ring within seconds, a day with one picture change costs ~2 %.

So the client is a **Tizen web app on the panel** that pulls from Tesserae, the
same shape as our Inkplate / Inky Frame / reMarkable clients:

```
alarm (panel) ──cold boot──> launcher ──tizen.alarm──> app starts (blank page)
   app: frame ─> download PNG ─> status (battery, next_poll_s) ─> paint 1:1
        wait for the e-paper refresh to finish (>=150 s after load, >=60 s after paint)
        set clock from server_time · setScheduleWakeupTime(now + next_poll_s)
        tizen.alarm(+30 s) · setScreenRefreshTime(wake) · setNetworkStandby(OFF)
        goToSleep()
```

## Battery budget (target: 2-3 updates a day, a month per charge)

Measured by others on this panel; ours to confirm (DEVICE-TEST-PLAN step 6):

| | per day |
|---|---|
| Full sleep, Wi-Fi off (Frame, 18-19 Nov 2026) | ~1 % |
| Each wake of this app: cold boot, launcher screen, page load, >=150 s settle, repaint (Frame: "a day with one change ~2 %") | ~1 % per wake |
| 2 wakes/day | ~3 % → ~33 days |
| 3 wakes/day | ~4 % → ~25 days |

Every wake costs about the same whether or not the dashboard changed (a 304
still cold-boots and repaints), so **wakes, not changes, are the budget**. In
Tesserae set the device's sleep interval to 8-12 h, or schedule the 2-3 wakes
with the dashboard's change times, and avoid widgets that shorten `next_poll_s`.
For comparison, the SwitchBot + MDC route (no app) reported ~1.2 %/day at two
changes a day (r/eink, 4upsick): cheaper per wake, the fallback if ours
measures worse.

## Code layout

| File | Role | Tested by |
|---|---|---|
| `app/js/tesserae-client.js` | v1 REST client: discover/register/probe-kind, frame (ETag), status, log, download | `test/cycle.test.js`, `test/integration.test.js` |
| `app/js/cycle.js` | one wake: pairing state machine, stock-kind fallback + healing, frame/204/304/401 handling, backoff, sleep plan | `test/cycle.test.js` |
| `app/js/platform/tizen.js` | everything Samsung: identity, battery, clock, alarms, standby, sleep | `test/tizen-platform.test.js` (fakes) → device |
| `app/js/platform/sim.js` | the same interface in desktop Chrome, deep sleep simulated with `?timescale=` | Chrome |
| `app/js/ui.js`, `main.js`, `index.html` | DOM, settings overlay, boot/loader, wake loop | Chrome |
| `tools/dev-server.js` | mock Tesserae + static app + `/install/` for the panel's launcher; `--proxy` to a real server | `test/integration.test.js` |
| `server/hardware/samsung/em32dx.json` | Tesserae catalog entry `samsung_em32dx` | upstream `tests/test_hardware_catalog.py` |

Frame format: the catalog entry declares a 1440×2560 portrait panel with
2560×1440 native, so Tesserae's `circuitpython_png` renderer rotates the
dashboard into the landscape buffer and sends an indexed PNG already dithered to
the six inks. The app shows it pixel for pixel on the 2560×1440 page
(`base_screen_resolution=always`). `pi_png` is the alternative if Samsung's own
dithering looks better: full RGB, the panel dithers.

## Device behaviour we rely on (verified by Frame on 1130.7)

- Install: Custom content source fetches `<url>/sssp_config.xml` then the .wgt.
  Self-signed or Public-level packages fail ("Invalid certificate chain").
  Samsung TV certificate, Partner level, panel DUID: works.
- `config.xml` needs `epaper.support` metadata, `base_screen_resolution=always`,
  `background-support="enable"`.
- After `setNetworkStandby("OFF")` + `goToSleep()` the alarm cold-boots the panel;
  the launcher does **not** restart the app by itself, a `tizen.alarm` naming
  our app id does. Each start is a blank page, and Samsung's launch screen has
  been drawn over the glass, so the app always repaints (one extra refresh per
  wake; unavoidable).
- JS runs 20–130 s after `goToSleep()`; alarms closer than ~4 min are lost.
- Sleeping during a refresh leaves a half-drawn screen and loses the alarm.
- `cancelScheduleWakeupTime` fails for alarms from before the last wake.
- `screenRefreshNow()` throws; changing the DOM triggers the refresh.
- Panel clock may start at 2024-01-01 and runs ~0.76 % fast asleep.
- Samsung's daily screen refresh (default 03:00) wakes the panel even from full
  sleep; move it onto a planned wake.
- `webapis.deviced.getBatteryCapacity()` / `getBatteryPowerSource()` work
  (`"NO_CHARGER"` on battery); `tizen.systeminfo` BATTERY fails.
- Unplugging USB puts the panel straight into deep sleep without telling the
  app; keep a spare alarm armed while on the charger.
- `blob:` URLs don't load in the packaged app; use `data:` URLs.

## Open questions for the device (see [DEVICE-TEST-PLAN.md](DEVICE-TEST-PLAN.md))

1. ~~Partner certificate on an ordinary account~~ Issued 2026-12-11 (VD DEVELOPER Partner CA Class); app installs and `webapis.epaper` 1.0 is present on firmware 1061.0.
   `webapis.deviced` (battery) is **absent** on 1061.0: battery telemetry needs another source or a firmware update.
2. ~~Rotation 90 vs 270~~ 270, confirmed 2026-12-11.
3. `getMac()` returns the Wi-Fi MAC Tesserae should key on.
4. Does `tizen.alarm` relaunch the app reliably for us at every wake.
5. Real battery cost per wake at our cadence; `refresh_floor_s` 300 is a guess.
6. Does the stock `circuitpython_generic` fallback produce a usable 2560×1440
   PNG before the catalog entry is installed (otherwise install the entry first).

## Fallback

If no Partner certificate can be had: drive the panel from server over MDC
instead (server-push, like Tesserae's `samsung_frame` and `fraimic` kinds),
using the taylorRichie fork of node-samsung-emdx; one r/eink user already
feeds Tesserae PNGs to an EM32DX this way. Battery life then depends on how the
panel is woken: network standby (~2 days), the panel's stock daily wake-up
list, or a SwitchBot. This app would not be needed.
