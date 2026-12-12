# Handoff: saturation and tone settings for Tesserae's `circuitpython_png` renderer

**For:** a fresh Claude Code session working in the Tesserae fork,
`/Users/carl/Source/Repos/tesserae/tesserae-upstream-fork` (origin
`partridgeworks/tesserae`, upstream `dmellok/tesserae`).
**Written:** 12 December 2026, against fork `main` at `fff14cf8` (0.562.0).
**Goal:** Carl wants **significantly more saturated colours** on his Samsung EM32DX
(32" Spectra 6). He wants to set that from Tesserae's Calibration tab, as he can for
the `.bin` panels.

---

## 1. Why this is needed

The EM32DX client (`tesserae.em32dx`, a Tizen app) is served by the
**`circuitpython_png`** renderer:
- Tesserae dithers the dashboard to the six nominal Spectra 6 colours;
- it rotates the result into the native 2560×1440 buffer;
- it sends an indexed PNG, which the panel paints 1:1.

That renderer's pixel pipeline is `circuitpython_indexed_image` in
`app/quantizer.py` (around line 1135). It is shared with `circuitpython_bmp`. Today
it applies only:

| Applied | Ignored |
|---|---|
| dither mode (`floyd-steinberg` or `none`) | **saturation** (the renderer doesn't even declare the setting, so the Calibration tab shows no slider) |
| `contrast` (renderer setting) | the profile's **exposure** and **S-curve** (`_profile_tone`) |
| the profile's edge settings (`_profile_edges`): smoothing, preserve line art, protect native colours | the profile's **measured palette** (`_palette_override`) and dither extras (`_profile_dither`) |

The function's own docstring says wiring the rest is "the follow-up the module
docstring has always promised, and wants to be opt-in per device when it lands."
This handoff is that follow-up, limited to **tone**: saturation, exposure, S-curve,
plus a contrast fix.

### A bug found while reading: contrast turns colour images grey

```python
# app/quantizer.py, circuitpython_indexed_image, around line 1260
contrast = float(settings.get("contrast", _CIRCUITPYTHON_DEFAULTS["contrast"]))
if abs(contrast - 1.0) > 1e-6:
    img = ImageEnhance.Contrast(img.convert("L")).enhance(contrast).convert("RGB")
```

`convert("L")` throws away the colour. On any colour gamut (Spectra 6, ACeP,
`rgb24`), a contrast other than 1.0 turns the whole dashboard **greyscale** before
the dither. It was probably written for mono panels, where it is harmless.
`pack_to_panel_bin` (the `.bin` path) applies contrast to the RGB image.

Carl's panel has contrast at the default 1.0 today, so nothing is broken for him
yet. But the obvious workaround, "raise contrast", would make it monochrome.

---

## 2. The reference implementation to match

The `.bin` renderers get tone right. Match their order and helpers exactly, so a
profile tuned on one panel family behaves the same on another.

- `pack_to_panel_bin` in `app/quantizer.py` (around lines 1810 and 1950–1967) applies, in order:
  1. smoothing (`_apply_smoothing`);
  2. **exposure** (`_apply_exposure`, around line 482; an int from −100 to +100);
  3. **S-curve** (`_apply_s_curve`, around line 624; an int from −100 to +100);
  4. **saturation** (`ImageEnhance.Color(rgb).enhance(saturation)`);
  5. **contrast** (`ImageEnhance.Contrast(rgb).enhance(contrast)`, on the RGB image).

  Each step is a no-op at its default.
- **Where the values come from:**
  - **saturation and contrast** are per-device renderer settings. They are
    declared in the renderer's `renderer.json` with `"device_setting": true`, and
    appear on the device's **Calibration** tab: `_CALIBRATION_TAB_FIELDS = {"contrast", "saturation", "dither"}` in `app/settings/index_routes.py`, around line 1142.
  - **exposure and S-curve** come from the active palette profile. `app/push.py`
    (around lines 3740–3776) merges `extras["_profile_tone"]` into the settings
    dict passed to every renderer.
  - See `renderers/esp32_bin/renderer.py` (around lines 170–200) for how a renderer reads both.
- **Other `saturation` defaults, for comparison:** `pi_bin`, `pico_bin` and
  `fraimic_bin` default to 1.4, `esp32_bin` to 1.0, and `pi_png` to 0.5 (which the
  Pi client applies).

---

## 3. What to build

### 3.1 Behaviour

In `circuitpython_indexed_image`, after the rotate, underscan and smoothing steps, and
**before** the `palette is None` (rgb24 / rgb16) early return, apply this tone
pipeline to the RGB image:

```
exposure (from _profile_tone) -> s_curve (from _profile_tone) -> saturation (setting) -> contrast (setting)
```

- **Defaults keep files byte-identical.** Saturation defaults to **1.0**; exposure
  and S-curve are 0 when there is no profile. Every existing CircuitPython, TRMNL-style
  and EM32DX device must keep the exact bytes it has today until someone moves a
  slider. The existing test
  `test_circuitpython_edge_defaults_are_byte_identical_to_no_profile` shows the
  pattern; add a tone equivalent.
- Applying tone before the rgb24 passthrough return means an `rgb24` device gets
  the boost too. Panels that do their own dithering benefit.
- **Contrast:**
  - for **colour palettes and rgb24**, apply it to RGB, as `pack_to_panel_bin` does;
  - for **mono and greyscale palettes**, keep today's `convert("L")` path, so their
    output doesn't change.

  This *is* a behaviour change for any existing colour device whose contrast isn't
  1.0. Those devices are currently getting greyscale, so it's a bug fix; say so
  plainly in the PR and the CHANGELOG. Decide mono vs colour from the palette:
  `palette_for_circuitpython_gamut(gamut)` has 2 entries for mono, more for colour,
  and `None` for rgb.
- Don't apply `_palette_override` (the measured palette) here. Wiring it is a
  separate, bigger change: the wire palette is a per-gamut contract with
  CircuitPython clients. A later option is to dither against the measured palette
  but emit the nominal indices, as the `.bin` packers do. Out of scope; mention it
  in the PR as a follow-up.

### 3.2 Surfacing it in the UI

Add a `saturation` slider to `renderers/circuitpython_png/renderer.json`, and to
`renderers/circuitpython_bmp/renderer.json`. Both declare the same `dither` and
`contrast` settings today, and share the pipeline:

```json
{
  "name": "saturation",
  "type": "slider",
  "label": "Pre-dither saturation",
  "default": 1.0,
  "min": 0.0,
  "max": 3.0,
  "step": 0.05,
  "device_setting": true,
  "help": "Boost (>1) or mute (<1) colour before the dither. 1.0 leaves the image alone. Spectra 6 inks are dark; 1.3-1.6 is a typical starting point."
}
```

Because it is a `device_setting` named `saturation`, it should appear on the
Calibration tab with no template change. Check this in the running app. Also
check that the Calibration tab's tone editor (exposure and S-curve) is shown for
this device; see `_palette_profile_tone_for` in `app/settings/index_routes.py`
around line 837, and `devices_routes.py` around line 2607. If it is hidden for
renderers that ignored tone, unhide it for these two.

Update `_CIRCUITPYTHON_DEFAULTS` (around line 1089) with `"saturation": 1.0`, and
update the docstrings of `circuitpython_indexed_image` and of
`renderers/circuitpython_png/renderer.py` (around lines 30–45), which state that
tone is ignored.

**Opt-in per device:** the docstring asked for tone to be opt-in. Defaults of 1.0 / 0
/ 0 *are* the opt-in. Nothing changes until a user moves a slider or applies a
profile with non-zero exposure or S-curve. One catch: a device that **already**
has a palette profile with non-zero exposure or S-curve will change on the next
render, because those values are pushed today and ignored. Check whether any
bundled Spectra 6 profile (for example `boeber-spectra6` or `paperlesspaper-spectra6`)
has non-zero tone values. If any do, either:
- gate profile tone behind an explicit per-device setting (a checkbox "Apply palette profile tone", default off); or
- accept the change and call it out.

Ask Carl which he prefers, or follow the upstream maintainer's steer on the PR.
Saturation itself is a new setting, so it can't change anyone's output.

### 3.3 Tests (in `tests/test_quantizer.py`, next to the `test_circuitpython_*` tests around line 821)

- Defaults (saturation 1.0, no `_profile_tone`) give indices byte-identical to today's, for a colour gamut and a mono one.
- Saturation 1.5 on a muted colour fixture: fewer pixels land on black or white, and more on R/G/B/Y. Or compare mean chroma in the `rgb24` passthrough output.
- Saturation on the `rgb24` path changes the RGB output; saturation 1.0 doesn't.
- `_profile_tone` exposure +40 brightens: the mean luminance of the `rgb24` output rises.
- **Contrast regression:** contrast 1.3 on a colour gamut keeps colour (the
  `rgb24` output isn't greyscale, R≠G≠B somewhere). On a mono gamut, output matches the old `L` path.
- A manifest test: `circuitpython_png` declares `saturation` with `device_setting: true`.
  The renderer smoke test is at `renderers/circuitpython_png/tests/test_smoke.py`.

Run the full suite the way the repo's CI does. Read its contributor notes and
`CHANGELOG.md` first: commits are titled with the version bump, for example
"(0.562.0)", and the CHANGELOG has an `[Unreleased]` section.

---

## 4. Working steps

1. `git fetch origin upstream`, then branch from **`upstream/main`**: the fork's
   `origin/main` can lag upstream. Pick a name like `feat/circuitpython-tone`.
2. Implement §3.1–3.3, and keep the diff small.
3. **Check it visually before Carl does.** Grab a real composition from the server
   (`/home/carl/tesserae/data/core/renders/<digest>.png`; the digest is in
   `data/core/latest_renders.json` for `em32dx_96cdee`). Run it through
   `circuitpython_indexed_image` at saturation 1.0, 1.4 and 1.8, and look at the PNGs.
4. **Deploy to wyse1.** The deploy tooling lives outside the fork. Check out the
   branch in the fork, then from `/Users/carl/Source/Repos/tesserae` run
   `./scripts/deploy-wyse1.sh`. Use `--dry-run` first; `--rollback` undoes it.
   See `/Users/carl/Source/Repos/tesserae/docs/deploying-to-wyse1.md`, and back up
   first, as it says.
5. **On the panel:**
   - in Tesserae, open the EM32DX device page → Calibration and set Saturation to about 1.4;
   - send the dashboard;
   - ask Carl to **press the panel's power button once**. The app wakes, fetches
     and paints within about a minute, then sleeps;
   - compare with a photo of the old render and iterate.

   Each try costs about 1 % of the panel's battery, so suggest Carl does the tuning on the charger.
6. **Upstream PR** to `dmellok/tesserae`, if Carl agrees:
   - Use the **partridgeworks** GitHub account: `gh auth switch --user partridgeworks`,
     then `gh pr create --repo dmellok/tesserae --head partridgeworks:<branch>`, then
     switch back with `gh auth switch --user carlpartridge-sfc`.
   - Describe: the greyscale-contrast bug; tone wired into the CircuitPython path
     in the same order as `pack_to_panel_bin`; byte-identical defaults; the
     open question on existing profiles' tone; the measured palette as a follow-up.

---

## 5. Context you may need

- **The panel and client:** `/Users/carl/Source/Repos/tesserae/tesserae.em32dx`.
  See its `README.md` and `docs/TECH-DETAILS.md`; colour is §8.3.
- **Device on wyse1:**
  - id `em32dx_96cdee`, kind `samsung_em32dx`, renderer `circuitpython_png`;
  - panel gamut `waveshare_e6`, orientation `portrait_flipped`;
  - palette profile `boeber-spectra6`, set under `devices.em32dx_96cdee` in `data/core/settings.json`;
  - no per-renderer overrides yet (`renderers.circuitpython_png__em32dx_96cdee` is absent, so contrast is 1.0).
- **The app needs no change.** It keeps announcing gamut `spectra_6`, and the PNG format is unchanged.
- **Alternative if this stalls:** switch the device's panel gamut to `rgb24`, so
  Samsung's own pipeline dithers a full-colour PNG. With this change, saturation
  would apply to that path too.
- **Carl's preferences:** discrete commits; plain explanations; ask before
  anything outward-facing, such as pushing, opening the PR or deploying to wyse1.
