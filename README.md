# Sundown Slide

A first-person drift game that runs in the browser: a rear-wheel-drive coupé on a wet mountain road at sunset, seen from the driver's seat. One lap of 13.7 km, written in raw WebGPU with no engine and no libraries.

**Play:** [lab.plyuto.design/sundown-slide](https://lab.plyuto.design/sundown-slide)

[![12 seconds of drifting: snow, fog, lake and sunset](docs/video/preview.webp)](docs/video/sundown-slide.mp4)

![A snowy summit in the evening sun](docs/screenshots/summit.jpg)

| | |
|---|---|
| ![Rain on the pass](docs/screenshots/rain.jpg) | ![Fog in the birch forest](docs/screenshots/forest.jpg) |
| ![Larches by the lake](docs/screenshots/larches.jpg) | ![Across the moor](docs/screenshots/moor.jpg) |

![The map of the lap](docs/screenshots/map.jpg)

## What's in it

- One 13.7 km lap through changing landscapes: spruce, larch and birch forest, moor, highland, snow and a lake, each with its own light and weather.
- Rain, wet snow and fog. Drops gather and run on the windscreen, the wipers clear them.
- A detailed cabin with live mirrors, a navigation screen and a digital instrument cluster: sport gears M1 to M7, shift lights, range and temperature that change on the way.
- Drift physics with crashes. Handling runs from full help to none.
- A recorded straight-six engine that follows revs and load, over a synthetic one. Tyres, wind, rain and turbo are made in real time.
- Score for drifts and time, records, a map of the lap.

## Run it

Needs Node or Python for a local server, and a recent Chrome, Edge or Safari on a computer with a keyboard.

```bash
npm start        # python3 -m http.server 8080
```

Open http://localhost:8080. Opening `index.html` as a file doesn't work, because the modules and textures need a server.

| Key | |
|---|---|
| W A S D or arrows | Drive |
| Space | Handbrake |
| C | View |
| M | Map |
| Esc | Pause |

## Technologies

| Part | Made with |
|---|---|
| Graphics | WebGPU, WGSL, HDR rendering |
| Light and air | Shadow cascades, light probes, volumetric fog and clouds, sun shafts |
| Image | Temporal anti-aliasing, dynamic resolution, motion blur, depth of field, lens distortion, film grain |
| Physics | Own car model in JavaScript: tyres, suspension, turbo engine, gearbox, water on the road |
| Sound | Web Audio, AudioWorklet synthesis, recordings of a real engine, a small set of CC0 recordings |
| Interface | HTML, CSS, Canvas 2D, SVG |
| Code | Plain JavaScript ES modules, Web Workers |
| Assets | Python, C and Blender (`bpy`) scripts in `tools/` |
| Records | Cloudflare Workers, Durable Objects with SQLite |

## Folders

- `src/`: the game. `gate.js` decides who can play, `boot.js` starts it, `main.js` is the frame loop, `gpu.js` the WebGPU core. Shared shaders are in `src/wgsl/`.
- `assets/`: textures, landscape, cabin, plants and sound. Sources and licences are in [`assets/CREDITS.md`](assets/CREDITS.md).
- `tools/`: scripts that made the assets, test renders, and `build.mjs`. Some expect a Linux machine and working files in `/tmp`.
- `tests/`: physics, sound, pacing and interface checks.
- `server/`: the game's server on Cloudflare. `index.js` answers the address, `laps.js` keeps the records of all players.
- `docs/architecture.md`: units, axes and module interfaces.

## Where to tune

| What | Where |
|---|---|
| Driving feel | `TUNE` in `src/physics.js` |
| Sound mix | `MIX` in `src/audio-worklet.js` |
| Contrast, grain, vignette, black point | `LOOKS` in `src/look.js` |
| Lens | `LENSES` in `src/look.js` |
| Head position | `VIEWS` in `src/camera.js` |

## Test and release

```bash
npm test          # about 3 minutes
npm run build     # the game as it is served, in dist/
```

A push to `main` goes live on [lab.plyuto.design/sundown-slide](https://lab.plyuto.design/sundown-slide): Cloudflare runs `npx wrangler deploy`, which builds first. The address, the server and the records are described in `wrangler.jsonc`. It doesn't depend on the portfolio site.

The engine recordings are licensed for the game, not for passing on, so they are not in this repository. Without them the game plays its synthetic engine.

After changing anything in `assets/`, run `python3 tools/sizes.py`: the loading screen counts those bytes.

## Licence

The code is under the [MIT licence with the Commons Clause](LICENSE): use it, change it and share it, but do not sell it. Third-party assets keep their own licences, listed in [`assets/CREDITS.md`](assets/CREDITS.md). The licence gives no rights to the BMW name, logo or design: this is an unofficial fan project, not connected with BMW.
