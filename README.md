# Tesserae for the Samsung EM32DX

A [Tesserae](https://docs.tesserae.ink) dashboard client for Samsung's 32"
colour e-paper panel (EM32DX, E Ink Spectra 6, Tizen 8.0), mounted portrait and
running on its own battery.

It is a signed Tizen web app installed through the panel's **Custom** content
source. On each wake it pulls the rendered frame from your Tesserae server over
the v1 REST device API, paints it pixel for pixel, reports battery and signal,
then schedules its **own** wake-up with Samsung's E-Paper API and puts the panel
into full Wi-Fi-off sleep for as long as the server says. No phone app, MDC
push, Wake-on-LAN or button-pressing robot.

Why this matters: the usual MDC + Wake-on-LAN approach needs network standby,
which drains the battery in about two days. Full sleep with a self-scheduled
wake costs about 1 % a day (measured on an EM32DX by
[artRybka/Frame](https://github.com/artRybka/Frame/tree/main), whose field notes
this app's power handling follows).

> **Status:** written and tested off-device (Node tests, Chrome simulator, fakes
> of the Samsung APIs). On-device bring-up is next: see
> [docs/DEVICE-TEST-PLAN.md](docs/DEVICE-TEST-PLAN.md).

## What you need

- An EM32DX (the EM32DX-A should work too), on firmware 1130.7 ideally.
- A free Samsung Account, Tizen Studio 6.x with TV Extensions and the Samsung
  Certificate Extension (2.0.73+), and a **Partner**-level Samsung TV
  certificate issued for your panel's DUID. Step by step: [docs/SETUP.md](docs/SETUP.md).
- A Tesserae server (0.392+) on the same network, with the
  [`samsung_em32dx`](server/hardware/samsung/em32dx.json) device kind installed.
- Node 18+ on your computer for the tests and the dev server.

## Quick start (no panel needed)

```
npm test                          # unit + integration tests
node tools/dev-server.js          # mock Tesserae + the app on :8790
open "http://localhost:8790/?server=http://localhost:8790&debug&timescale=60&reset"
curl -X POST http://localhost:8790/mock/register     # play the admin's Register click
```

`node tools/dev-server.js --proxy http://192.168.1.10:8765` runs the same app
against a real Tesserae server instead.

## On the panel

```
tools/package.sh PartridgeWorks           # sign with your Certificate Manager profile
node tools/dev-server.js           # also serves dist/ at /install/
```

E-Paper app → Content source → Custom → URL `http://<your-mac>:8790/install`.
Then in Tesserae: Settings → Devices → Discovered → **Register**, bind a
dashboard, **Send**.

Configuration is `app/config.json` (packaged): `serverUrl`, `rotation` (90 or
270 for portrait, see the test plan), `debug`, and `codeBase` for loading the
JS from your computer while developing. Cadence, schedules and quiet hours come
from the device card in Tesserae.

## How it works

See [docs/DESIGN.md](docs/DESIGN.md): device facts, the wake sequence, every
panel quirk the code works around, and the server-push fallback.

## License

MIT. Not affiliated with Samsung or the Tesserae maintainer.
