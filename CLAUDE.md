# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

An interactive 3D Earth visualizer in the browser. Draws great-circle flight routes between two IATA airports, animates a plane along the route, and at every point computes the sun's position relative to the plane (clock direction, elevation, day/twilight/night).

## Commands

```bash
npm run dev      # Vite dev server at :5173 (hot reload); binds --host for LAN/phone testing
npm run build    # type-check + chunked production build → dist/ (separate hashed assets, suitable for web hosting)
npm run package  # type-check + single-file build → dist/index.html (one ~5 MB self-contained file, double-clickable)
npm run preview  # serve the dist/ build locally
npm test         # vitest unit tests for the pure modules (also gates the Pages deploy)

# GitHub Pages deploys only on a pushed `v*` tag (.github/workflows/deploy.yml),
# not on pushes to master; the github-pages environment allows `v*` tags + master.
# To cut a release, type /release [patch|minor|major|vX.Y.Z] [title]
# (.claude/skills/release/SKILL.md: test → signed commit + tag → package →
# push → GitHub release with the single-file build → watch the Pages deploy).
npm run typecheck

# One-off: rebuild src/airports.json from airports/airports.csv.
# Adds an IANA `tz` field per airport via tz-lookup and a search `rank`
# (size tier ×2 + scheduled service). Drops heliports/seaplane bases/closed.
# Re-run only if the CSV changes.
node scripts/build-airports.mjs
```

## Stack

- **Vite 6** — bundler/dev server; config in `vite.config.ts` (build modes, `__GIT_REV__` / `__GIT_DESCRIBE__` defines, dev `server.allowedHosts` for `*.home.arpa`)
- **Three.js 0.175** with `@types/three`
- **luxon** — IANA timezone math for local↔UTC conversion at runtime
- **tz-lookup** (dev only) — lat/lon → IANA tz at build time
- **vitest** — unit tests (`src/*.test.ts`), run in Node; pure modules only
- Entry point is `index.html` → `src/main.ts`

## Source layout

Pure modules (no DOM, no scene state — import freely from tests):

- `src/geo.ts` — `latLonToVec3` / `vec3ToLatLon`, `EARTH_RADIUS_KM`, great-circle `Arc` (`makeArc`, `arcPoint`, `arcHeading`: p1 + unit tangent, robust for coincident/antipodal points), `greatCirclePoints`
- `src/astro.ts` — `subsolarPoint` (NOAA-derived, ~0.01°), cruise-altitude thresholds, `daylightLabel`
- `src/flight.ts` — `buildFlight` (local times → UTC via each airport's tz, segments split by arc length, zero-length legs dropped), `buildTrackFlight` (one segment per track point, t split by *timestamp*, `f.track.altKm` per vertex or null → trapezoid; endpoints = `nearestAirport(…, 0)`, any rank), `planeAt` (binary search; tracks get a heading smoothed over ±30 s, held through stops), `distanceAt` / `groundSpeedAt`, `flightSampleAt` (sun right/forward/up components, elevation, phase, side — the single source of truth for both HUD and recap), `computeRecap` (2000-sample scan → rows + stats)
- `src/track.ts` — real GPS tracks → `TrackPoint[]` (`utcMs, lat, lon, altM`). `readTrackFile` sniffs KMZ (built-in zip reader + `DecompressionStream`) / KML / GPX; regex scanner, no DOMParser, so it runs in tests. KML: `gx:Track`, timed placemarks (FR24), or an untimed `LineString` timed from placemarks (NCAR/EOL feeds: DP-matched to the line in order, vertices timed by distance, "HH:MM"-only labels dated from the file's `<when>`s as UTC, off-line fixes kept to fill coverage gaps). Altitude read as feet if a description says "feet"/"ft" or the max is > 16 km. A NetworkLink-only KML gets an explanatory `TrackError`. `cleanTrack`: spike filter (> 1500 km/h), trims ground time (60-s window speed < 150 km/h), notes coverage gaps ≥ 15 min (bridged by the great-circle segment between fixes), time-synchronised Douglas–Peucker (0.25 km incl. altitude). Fixtures in `src/fixtures/` (imported via `?raw` / `?inline`; `assetsInclude` registers `.kmz`): `ncar-gv-rf16.kml/.kmz` (NCAR live feed: untimed line + clock labels, feet), `flightaware-dlh796-eddf-vhhh.kml` (FlightAware gx:Track, metres, FRA→HKG with 4 coverage gaps)
- `src/airports.ts` — `Airport` type, the imported `airports` record, `searchAirports` (tiered match + rank tiebreak, lowercased index built lazily), `resolveAirportCode`
- `src/aurora.ts` — geomagnetic latitude, aurora visibility tiers, `auroraWindows` (see the Aurora section)
- `src/seat.ts` — `seatAdvice`: sunrise/sunset events (from recap rows) with window side + relative bearing, hours of direct sun per side (DAY and |sR| ≥ 0.25), shade recommendation; `SEAT_LETTERS` (A left, F/K right)
- `src/moon.ts` — Moon position (Meeus ch. 47 truncated: 27 λ/r + 20 β terms + A1–A3; ≈0.01° vs Meeus ex. 47.a, no nutation), `sublunarPoint`/`moonVecER` (Earth radii, scene frame), `topocentricMoonDir` (parallax up to ~0.95°, matters for horizon tests and drawing), `moonPhase` (illuminated fraction via phase angle, waxing, age), `moonSummary` (hours up while not DAY, side split, rise/set events en route; visible horizon = `sunriseElevDeg(altKm)`). `src/moon-advice.ts` turns it into seat-advice rows. Sun/time helpers it uses (`sunEclipticLongitudeDeg`, `gmstDeg`, `obliquityDeg`) are exported from `astro.ts`.
- `src/time-ref.ts` — recap time reference (`TimeRef`: dep / arr / UTC / plane-local): `zoneAt` (local = tz of `nearestAirport` under the plane, rank ≥ 5), `formatAt`, `formatRange` (adds the weekday when a range crosses midnight)
- `src/time.ts` — `parseDuration`, `formatDuration`, dep+duration ↔ arrival across timezones, `formatTzInfo`

DOM / scene modules:

- `src/recap-panel.ts` — seat advice up front (clickable → `onAdvicePick`); behind a "Details" toggle (persisted in localStorage `recap-details`): time-reference toggle (persisted in `recap-time-ref`, all times go through `time-ref.ts`; `formatNow` + `onTimeRefChange` let the plane label use the same clock), recap table, time breakdown (cruise-threshold note is the title's tooltip); plane/sun SVG; timeline strip under the scrubber
- `src/plane-label.ts` — the live readout floating next to the plane (`#plane-label`: sun side/clock/elevation + time; click → position, speed, distance). `place()` runs every rendered frame: projects the plane, picks the diagonal corner that stays on screen and off the panels (previous corner wins ties), and when the Earth hides the plane parks the label dimmed on the globe's rim
- `src/window-view.ts` — window-seat / cockpit camera (`[W]`: off → left → right → cockpit; `ViewSeat = Side | 'COCKPIT'`; cockpit = over the nose, 70° FOV, −4° pitch, no leaning, wide 16:9 windscreen inset styled by `#window-view.cockpit`; horizontal FOV capped at 100°). `[F]` toggles full screen for whichever view is on (cockpit if none; Esc exits): `#window-view.full` fills the viewport under the panels, the wall box-shadow spreads 200vmax, and the main globe render is skipped while it covers the canvas (`fullViewShown`), rendered into the `#window-view` overlay's rect with scissor after the main render
- `src/globe-visuals.ts` — atmosphere rim shell (`createAtmosphere`, layer 3, additive, sun-following), ocean glint (`buildOceanRoughness`: roughness map derived from the day map via `isOceanPixel`, built in the day map's onLoad), `patchNightLights` (`onBeforeCompile` fades the emissive night map by geometric N·L of directional light 0, so city lights vanish on the day side), Line2 route lines (`createRouteLineMaterial` — one shared material, `resolution` updated in `applyRendererSize`; `clearRoute` must not dispose it)
- `src/plane-model.ts` — the airliner on the globe: `src/models/airplane.glb` (CC-BY, see CREDITS.md; nose +Z, up +Y, +X = left wing; no normals in the file → computed flat at load), normalised to length 1, cone placeholder until loaded, red/green wingtip nav lights. `place(pos, heading, r)` orients it from heading + radial up; `fitToScreen` (called every rendered frame) keeps it `PLANE_SCREEN_PX` long on screen. `topViewSvg(model, lengthPx)` turns the loaded model into shaded top-down SVG polygons; main.ts hands them to `setPlaneDrawing` (recap-panel.ts), which swaps out the outline `path.plane` in the plane/sun diagram (the outline stays as fallback)
- `src/terminator.ts` — day/night terminator + twilight band overlay (`[T]` toggle, legend in the toolbar's "⋯" popover): shell at 1.002 R parented to the Earth, shader lines at ground-standard sunrise (−0.833°), civil (−6°), nautical (−12°), astronomical (−18°) with faint zone fills; sun direction fed from `sun.position` every rendered frame
- `src/main.ts` — toolbar (`refreshToolbar`, buttons with `data-key` run `hudActions`, "⋯" popover, "?" shortcut list), panel state (`setPanelOpen`, `onFlightStarted`), plane-label content (in `updateFlightFrame`) and placement (`placePlaneLabel`, after the render), GPS track loading (`loadTrackFile`: "or load a GPS track…" link + drop anywhere; `drawTrackRoute` polyline; mirrors codes/times into the form and sets `flightInputSig` so Play resumes the track — editing the form and pressing Play builds a planned flight; the URL is cleared since a track can't be shared by link), renderer, camera/controls (orbit + globe drag), lights, textures, Earth/clouds/stars, route drawing (`setRoute`), flight state + playback (`setFlight`, `updateFlightFrame`), form/autocomplete/presets/URL wiring, hotkeys, live satellite, collapsible panels, animation loop

## Key conventions

- **Lat/lon → 3D**: `latLonToVec3` puts `(lat 0, lon 0)` at `+X`, north pole at `+Y`, `lon +90°` at **`-Z`**. The negative Z is deliberate: Three's `SphereGeometry` UVs trace -X→+Z→+X→-Z→-X as `u` goes 0→1, so for an equirectangular texture (u: -180→+180) longitude increases clockwise around +Y.
- **Earth-local frame for routes**: great-circle line, endpoint markers, and the plane mesh are all parented to the Earth mesh — they inherit the axial tilt and any rotation, staying glued to the surface.
- **Sun positioning during a flight**: subsolar point is computed in Earth's *local* frame, then transformed to world via `earth.getWorldQuaternion(...)`. The directional light goes along that direction × 50. The light is re-aimed every frame (a globe-mode drag rotates the Earth even when paused), but `updateFlightFrame` skips the sample math and DOM writes when `t` hasn't changed — reset `lastFrameT = NaN` whenever the flight changes.
- **Color spaces matter**: textures used for color (`map`, `emissiveMap`, sky) need `colorSpace = SRGBColorSpace`; data textures (`normalMap`, `alphaMap`) stay linear (the loader helpers enforce this).
- **`OrbitControls` requires `controls.update()` each frame** when `enableDamping = true`.
- **Render on demand**: the rAF loop always ticks but only renders when playing, idle-spinning, `controls.update()` returns true (camera/damping moving), the window view is still easing, or `invalidate()` was called. Any user input event and every texture load (`DefaultLoadingManager`) invalidates automatically; **call `invalidate()` yourself for changes from async non-input sources** (e.g. the geolocation callback in `centerOn`). Clouds only drift while playing or idle, so a paused scene is static (0 draw calls).
- **Pixel density changes** (window moved to another screen) are caught with a re-armed `matchMedia('(resolution: Ndppx)')` listener → `applyRendererSize()`.
- **Day/twilight/night thresholds depend on the plane's altitude**: `sunriseElevDeg(altKm)` = −(horizon dip + 0.833°) — −0.833° on the ground, ≈ −4.2° at the 11 km cruise (`SUNRISE_ELEV_DEG`). DAY above, TWILIGHT for the next 6° (civil), NIGHT below. Altitude comes from a trapezoid profile (`altitudeKm`: 20-min climb, 30-min descent) and is carried on every `FlightSample` (`altKm`), so a sun that set before take-off stays set. Use `sample.phase`, not the cruise constants, for anything per-moment.
- **Sun side has hysteresis** in the recap/stats (`sideAfter`, `SIDE_DEADBAND` = 0.05): it only flips once |sR| clears the dead band, so a sun grazing the nose/tail axis doesn't spam side rows. `FlightSample.side` itself is the raw sign (HUD).
- **Earth spin must use `rotateY()`** (local axis), never `rotation.y +=` — with the tilt on `rotation.z`, the default XYZ Euler order would spin around world Y and make the pole precess.
- **Recap transitions are bisected** (`refineTransition`) after the 2000-sample scan, so sunrise/sunset/side-change times are exact to < 1 s.
- **Render layers**: 0 = everything shared; 1 = window-view sky dome (window camera only); 2 = terminator/twilight overlay (main camera only — `camera.layers.enable(TERMINATOR_LAYER)`); 3 = atmosphere rim (main camera only, `ATMOSPHERE_LAYER` — the window camera sits inside that shell). The window camera enables 0 + 1, so main-view-only overlays go on a layer ≥ 2. Transparent draw order: terminator `renderOrder -0.5` < clouds `0` < atmosphere `1`, so clouds blend over the bands.
- **Starfield never writes depth** (`depthWrite: false`, `renderOrder -10`): near the ground the window camera's near plane is ~1e-5, and the sky dome (r 400) z-fought the star sphere (r 500) into black triangle shards.
- **Window view tricks** (all in `window-view.ts`): the sky dome is on layer 1 (main camera never sees it), `renderOrder = -1` so it draws before the transparent clouds, depth-tested so the Earth occludes it — the horizon dip and the sun sinking behind the curve come from real geometry. `scene.fog` always exists but sits at 1e6 except during the window render (avoids shader recompiles); the starfield has `fog: false`. The window camera's height follows `sample.altKm` (min 100 m) with a near plane scaled to it. During the window render the route group and plane cone are hidden (they float at 1.02 R ≈ 127 km) and the cloud shell is shrunk to ~6 km so it's below the plane. The camera "leans" toward the sun up to ±55° from straight-out; a sun closer to the nose/tail is genuinely out of view (advice says "oblique"). The sun disc is drawn ~1.2° radius (4× real) to be visible in the inset. The Moon (topocentric dir passed as the optional last arg of `render()`) is drawn at 1.0° radius with its phase from lighting a reconstructed sphere normal by the sun direction, plus faint earthshine; at night the view leans toward the aurora if it's out this window, else toward the Moon, else straight out.
- **Timeline strip** under the scrubber is built from the recap rows (`renderTimeline` in `recap-panel.ts`): top band = phase, bottom band = sun side during DAY (blue left / orange right, matching the recap stats).
- **UI layout** — an icon toolbar (top-left; tooltips name the hotkeys) and two collapsible `.panel`s: route (bottom-left; its bar holds ▶, the scrubber and a "JFK → HND ✎" summary that toggles the form; example routes are a `<select>`) and recap (top-right; container is transparent, the toggle / plane-sun disc / body each have their own background). Live flight numbers are not in a panel: they float next to the plane (`plane-label.ts`). Open panels follow state: no flight → route form open; `onFlightStarted` folds the form. The recap starts collapsed (toggle, plane/sun disc visible) and then keeps whatever the user chose. The toolbar's centre button / `[G]` (`centerOnRouteOrUser`, label via `refreshCenterBtn`, called from setRoute/clearRoute) centres on the plane when a flight is loaded, else on the route's midpoint, else on the user's location. "Compact" (`isCompact`: width < 760 or height < 520) starts everything collapsed and opening one panel closes the other.
- **Phone layout is CSS only** (`@media (max-width: 759px)` in `index.html`, same markup): the route bar becomes a full-width dock (scrubber on its own row, ▶ / route summary / `#recap-tab` "☀ Advice" below), and the open panel rises above it as a sheet. `--dock-h` (bar height, kept by a ResizeObserver in main.ts) positions the recap sheet and the window-view inset; the plane/sun disc is pinned top-right; `body.has-flight` shows the Advice tab.
- **`invalidate()` / `needsRender` are declared at the top of main.ts** — start-up code (route loading, `showStatus` errors opening the route panel) can call it before the render-loop section runs.

## Aurora (`src/aurora.ts`)

- Centred-dipole geomagnetic latitude, pole at 80.8°N 72.8°W (IGRF-14, 2025.0; `GEOMAG_NORTH_POLE`).
- Tiers on |magLat| during NIGHT only: `likely` ≥ 62°, `possible` ≥ 55° (oval edge ~63° quiet / ~59° at Kp 4–5, plus ~4° extra reach from 11 km). Above 74° (polar cap) the glow is on the *equatorward* side. No live Kp (offline build) — advice is hedged.
- `auroraAt(sample)` → tier, strength, side (window facing the aurora), horizontal direction; `auroraWindows(f)` merges NIGHT stretches (gaps < 10 min bridged), `tPeak` = closest approach to the 67° oval centre.
- Seat advice adds one clickable `🌌` line per window (`auroraAdviceLines` in recap-panel.ts) → jumps to `tPeak` and opens that window. The window-view sky shader has a separate "Aurora block" (`uAuroraDir`, `uAuroraStrength`, `uTime`); while aurora strength > 0 the rays drift, so `render()` reports "still animating" and the loop keeps drawing (only while the window view shows aurora).

## Data files

- `airports/airports.csv` — OurAirports public-domain dump (~13 MB), source of truth.
- `src/airports.json` — slim per-IATA JSON built from the CSV (~8.8k entries, ~1.2 MB), `tz` and `rank` filled at build time. **Imported** into `airports.ts` (not fetched at runtime) so the bundler can inline it for the singlefile build.
- `src/models/airplane.glb` — 15 KB airliner (imported with `?url`, so it's hashed in the normal build and inlined in the singlefile one).
- `src/textures/` — Solar System Scope Earth textures (2K) + Milky Way starfield. Also imported (not in `public/`) so Vite can hash-and-emit (normal build) or base64-inline (singlefile build).

No `public/` folder is used: keeping assets out of `public/` is what enables the singlefile packaging to work.

## Things future me will trip on

- **Don't reintroduce shadows or a `PlaneGeometry` floor** — those are remnants of the original cube/sphere/torus demo. The Earth scene has no floor and no shadow-casting.
- **Texture caveat**: if a new Earth texture comes in as TIFF, convert it (`sips -s format png ... --out ...` on macOS). Browsers can't decode TIFF.
- **Bundle warning** in the normal build (~1.7 MB) is dominated by `airports.json` being imported into the JS rather than fetched separately. Acceptable; can be split later if it matters.
- **Singlefile output is ~5 MB** of HTML (textures and JSON inlined as base64). Friend can double-click `dist/index.html`; no server, no network needed (except for Live satellite, `L`).
