# Setup: developer account, Tizen Studio, certificate, install

What it takes to get this app onto an EM32DX. Steps marked **(device)** need the
panel; everything else can be done before it arrives.

The facts here come from Samsung's signage developer docs and from
[artRybka/Frame](https://github.com/artRybka/Frame/tree/main) (MIT), which
installed a signed custom app on an EM32DX on firmware S-RSEDWWC-1130.7 and
documented every step in `docs/WAKE.md` (Polish). Where they disagree with
Samsung's docs, Frame's on-device results win and are noted.

## 1. Samsung developer account (do now)

1. Create a free Samsung Account at <https://account.samsung.com> if you don't
   have one, then sign in once at <https://developer.samsung.com> to accept the
   developer terms. That's the whole "developer account": no fee, no
   application.
2. You do **not** need Seller Office, Samsung Partner Hub or a commercial
   partnership. Samsung's docs say the e-paper API is "Partner" privilege level,
   which sounds like a business programme, but Frame found that the Partner
   level was selectable in Certificate Manager on an ordinary account, for a
   certificate tied to one panel's DUID. (lexdoudkin/frontpage reported the
   opposite in 2026, before Frame's result; if Certificate Manager refuses
   Partner for you, see "If Partner is refused" below.)

## 2. Tizen Studio + TV extensions on the Mac (done 2026-12-10)

Installed on the owner's Mac without the IDE, from download.tizen.org (the x86-64
build runs under Rosetta on Apple Silicon):

```
curl -fLO https://download.tizen.org/sdk/Installer/tizen-studio_6.1/web-cli_Tizen_Studio_6.1_macos-64.bin   # 280 MB, self-checks its md5
chmod +x web-cli_Tizen_Studio_6.1_macos-64.bin
./web-cli_Tizen_Studio_6.1_macos-64.bin --accept-license ~/tizen-studio
~/tizen-studio/package-manager/package-manager-cli.bin install --accept-license \
    Certificate-Manager cert-add-on TV-SAMSUNG-Public-WebAppDevelopment \
    TV-SAMSUNG-Extension-Tools TV-SAMSUNG-Extension-Resources
```

Result: Tizen CLI 2.5.25, Certificate Manager 3.1.3, Samsung Certificate
Extension 2.0.75 (2.0.73+ is required since September 2025), TV Extensions
10.0.0 (covers Tizen 8.0). Emulators skipped: they don't run on Apple Silicon.
The Certificate Manager app is
`~/tizen-studio/tools/certificate-manager/certificate-manager.app`.
`tools/package.sh` was checked end to end with a throwaway Tizen certificate
(builds, signs, writes `sssp_config.xml`; the dev server serves both with
`Content-Length`).

Apple Silicon: the IDE, CLI, sdb and Certificate Manager are Java/native tools
that run on macOS; the **TV emulator does not** (QEMU/HAXM, x86 only), and there
is no e-paper simulator or emulator from Samsung at all. We don't need either:
the app's logic is tested in Node and in Chrome (`npm test`,
`node tools/dev-server.js`), and the Samsung-specific calls are tested against
fakes and then on the panel itself.

## 3. Get the panel's DUID **(device)**

The distributor certificate names the panel's DUID, so the panel must be on the
network first.

1. Set the panel up with Samsung's **E-Paper** mobile app (iOS/Android), join it
   to your Wi-Fi. Note its IP (router, or the app's device settings). Note the
   firmware version (app → System → Device settings); expect 1050.x to 1130.x.
   If it's older than 1130.7 consider updating first (the latest is
   `S-RSEDWWC_1130.7` on the LH32EMDIBGBXEN support page), since that's what Frame
   tested.
2. Turn on **Developer Mode**: in the E-Paper app select the panel, set
   Developer Mode **ON**, enter your Mac's IP (192.168.1.20), and **restart the
   panel** (Samsung's setup guide). Hidden extra menu if needed: tap the
   "Devices" icon 10 times.
3. From the Mac:
   ```
   ~/tizen-studio/tools/sdb connect <panel-ip>:26101
   ~/tizen-studio/tools/sdb devices
   ~/tizen-studio/tools/sdb shell 0 getduid
   ```
   Use **this** DUID. `webapis.productinfo.getDuid()` returns a different value
   that the certificate does not accept (Frame).

## 4. Create the certificate (needs the DUID)

Tizen Studio → Tools → **Certificate Manager** → **+** → **Samsung** → device
type **TV** → profile name `PartridgeWorks` (the author certificate already exists in `~/SamsungCertificate/PartridgeWorks/`; choose to use it):

1. Author certificate: create new; sign in with your Samsung Account when asked.
   Keep the password somewhere safe (password manager); don't put it in the repo.
2. Distributor certificate: privilege level **Partner**, and add the DUID from
   step 3 (the "Add individual DUID" box).
3. Finish. The profile appears in Certificate Manager and in
   `~/tizen-studio-data/profile/profiles.xml`.

Certificates are valid for a year (Frame's expire 2027-10-27) and only for the
listed DUID(s). Add more DUIDs later by editing the distributor certificate.

If **Partner** is not offered or is refused: create the profile at **Public**
level anyway. The app will install and run, the platform layer will report
`SecurityError` for every `webapis.epaper` call, and it falls back to staying
awake on a JS timer (useful for testing everything else on mains). Then the
options are Samsung's partner route (Seller Office / partnerhub.samsung.com) or
the server-push fallback in [DESIGN.md](DESIGN.md#fallback).

## 5. Build, sign, install

```
tools/package.sh PartridgeWorks           # signs with profile "PartridgeWorks", writes dist/TessEM32dx.wgt and dist/sssp_config.xml
node tools/dev-server.js           # serves them at http://192.168.1.20:8790/install/
```

Two ways onto the panel:

- **Custom app URL (the production path; no Developer Mode needed):** in the
  E-Paper app set Content source → **Custom**, Custom app URL =
  `http://192.168.1.20:8790/install`, Time Out 300 s, then Install / restart the
  panel. The launcher fetches `<url>/sssp_config.xml`, then
  `<url>/TessEM32dx.wgt`. The dev server logs each fetch.
  Gotchas the launcher enforces: a `<size>` that matches the .wgt byte for byte,
  `<webtype>tizen</webtype>`, a 10-character package id, a `Content-Length`
  header (no chunked transfer). `tools/package.sh` and the dev server handle all
  four.
  A new version installs on the next **cold start** (hold the power button to
  turn off, then on); `rebootDevice` does not trigger it (Frame E19b).
- **sdb (Developer Mode, for debugging):**
  ```
  ~/tizen-studio/tools/ide/bin/tizen install -n dist/TessEM32dx.wgt -s <panel-ip>:26101
  ~/tizen-studio/tools/ide/bin/tizen run -p TessEM32dx.Tesserae -s <panel-ip>:26101
  ```
  Web Inspector: `sdb shell 0 debug TessEM32dx.Tesserae` prints a port; open
  `chrome://inspect` and add `<panel-ip>:<port>`.

An install that fails with `Check certificate error: Invalid certificate chain`
(or just a black screen) means the package isn't signed by a certificate that
names this DUID at the right level.

## 6. Iterating without re-signing

Put `"codeBase": "http://192.168.1.20:8790/"` in `app/config.json` before
packaging. At every start the app then loads its JavaScript from the dev server
(falls back to the bundled copy if the Mac isn't reachable), so changes to
`app/js/*` only need a restart of the app, not a new package. Remove `codeBase`
for the build you leave on the wall: whoever serves that URL runs code with the
app's Partner privileges.

## 7. Server side: install the device kind on server (done 2026-12-10)

```
scp server/hardware/samsung/em32dx.json server:/home/user/tesserae/hardware/samsung/em32dx.json
# add to the tesserae service volumes in /home/user/tesserae/docker-compose.yml:
#   - ./hardware/samsung/em32dx.json:/app/hardware/samsung/em32dx.json:ro
ssh server 'cd /home/user/tesserae && docker compose config --quiet && docker compose up -d'
ssh server 'docker logs tesserae 2>&1 | grep "hardware-catalog kind samsung_em32dx"'
```

Without it the app pairs as the stock `circuitpython_generic` kind and moves
itself to `samsung_em32dx` on the first wake after the entry is installed.
