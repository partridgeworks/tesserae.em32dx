# Device bring-up plan (for when the EM32DX arrives)

> **Historical record.** This is the checklist written before the panel arrived,
> as worked through on 11–12 December 2026. Some boxes stay unticked because the
> plan changed on the way: the battery run was done on battery from the start,
> and the app was installed from wyse1, not the Mac. The results, and what
> turned out differently from this plan, are in [TECH-DETAILS.md](TECH-DETAILS.md).
> Current setup steps are in the [README](../README.md).

Order matters: each step proves something the next one depends on. Times are
rough.

## 0. Unbox, charge, network (15 min)

- [ ] Charge it (ships at ~30 %). Keep it on USB-C power for the whole session.
- [ ] Samsung E-Paper app: add the panel, join Wi-Fi. Write down IP, MAC,
      firmware version, model code (LH32EMDIBGBXEN = EM32DX, ...AGBX... = -A).
- [ ] DHCP reservation on the router for the panel.
- [ ] If firmware is older than 1130.7, update it (Samsung support page, USB).

## 1. Developer Mode, DUID, certificate (30 min)

- [ ] Developer Mode ON in the app with the Mac's IP, restart the panel.
- [ ] `sdb connect <ip>:26101`, `sdb shell 0 getduid` → DUID.
- [x] Partner offered on Carl's ordinary Samsung account (2026-12-10, at the
      distributor step; not yet issued, that happens at Finish with a DUID).
- [ ] Certificate Manager: + → Samsung → TV → profile `PartridgeWorks`, use
      the existing author certificate `~/SamsungCertificate/PartridgeWorks/author.p12`,
      distributor **Partner** + the DUID → Finish. Record whether it is issued.

## 2. First install with the debug loader (30 min)

- [ ] `app/config.json`: `{ "fwVersion": "0.1.0", "debug": true, "codeBase": "http://192.168.1.139:8790/", "serverUrl": "http://192.168.1.139:8790" }`
      (mock server first).
- [ ] `tools/package.sh PartridgeWorks`, `node tools/dev-server.js`.
- [ ] Install via sdb, run, open the Web Inspector. Check in the console:
  - [ ] `webapis.epaper.getVersion()`  (expect "1.0")
  - [ ] `webapis.network.getMac()`, `getIp()`
  - [ ] `webapis.deviced.getBatteryCapacity()`, `getBatteryPowerSource()`
  - [ ] `innerWidth`, `innerHeight` (expect 2560×1440)
  - [ ] `webapis.productinfo.getFirmware()`, `getRealModel()`
- [ ] The yellow debug bar shows the pairing page / test pattern.

## 3. Orientation (10 min)

- [x] In the Samsung E-Paper app set the panel's own orientation to
      **Landscape**. Set to Portrait, the panel letterboxes the app's 2560×1440
      page into a portrait frame (black bands top and bottom).
- [x] `curl -X POST http://localhost:8790/mock/register` and let it paint the
      2560×1440 test pattern. Hang/hold the panel as it will be mounted. Which
      edge does the **triangle apex** point to? Colour bars sit along the native
      top. With portrait mount:
      apex pointing to the physical **right** → rotation **270** (default;
      confirmed 2026-12-11); **left** → 90. Set `rotation` in `app/config.json`.
      CSS `rotate(90deg)` is clockwise, so rotation 90 puts the page's top on
      the native right edge; Tesserae does the same for frames (270 = flip +
      clockwise turn).
- [x] Is the black border visible on all four sides (no overscan/crop)? Yes;
      six bars clean, no dither.

## 4. Real Tesserae (20 min)

- [x] Install `server/hardware/samsung/em32dx.json` on wyse1 (README setup step 6; done 2026-12-10, kind loads, probe answers 403).
- [ ] config.json `serverUrl: "http://192.168.1.4:8765"`, restart app.
- [ ] Register in Tesserae (Carl), bind a dashboard, press Send.
- [ ] Frame appears 1:1, upright. Compare `circuitpython_png` vs `pi_png`
      (device card renderer) and a couple of dither modes.

## 5. Sleep and wake on mains first (45 min)

- [ ] Device card: sleep interval 5 min (our full-sleep minimum).
- [ ] Watch: "waiting N s to settle" → "sleeping; wake-up at …" → panel drops
      off ping within ~2 min.
- [ ] Wakes on time (± ~1 min), the app relaunches by itself (dev server log
      shows `js/main.js` fetched), frame repainted, sleeps again.
      If the app does **not** relaunch: note what the launcher fetched
      (`sssp_config.xml`?) and whether `tizen.alarm.add` reported an error.
- [ ] Unplug USB while awake: panel sleeps immediately; the spare alarm
      (+30 min) should bring it back.

## 6. Battery run (days)

- [ ] Remove `codeBase` and `debug`, package, install via Custom app URL.
- [ ] Interval 15 min → then 60 min; record battery % from the Tesserae
      device card each morning. Target: ~1 %/day asleep + per-wake cost.

## Things to capture for the README

Firmware version, Partner availability, rotation value, wake accuracy, battery
per wake, any API that failed (the app lists them in `platform.notes` and the
yellow debug bar).
