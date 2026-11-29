import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { type Airport, type Suggestion, airports, resolveAirportCode, searchAirports } from './airports';
import { arcPoint, greatCirclePoints, latLonToVec3, vec3ToLatLon } from './geo';
import { type Flight, type FlightSample, type Side, buildFlight, buildTrackFlight, distanceAt, flightSampleAt, groundSpeedAt } from './flight';
import { TrackError, cleanTrack, readTrackFile } from './track';
import { DateTime } from 'luxon';
import { formatNow, hideRecap, onAdvicePick, onTimeRefChange, renderRecap, setPlaneDrawing, updateRecapHighlight, updateSunViz } from './recap-panel';
import { createPlaneLabel } from './plane-label';
import { SEAT_LETTERS } from './seat';
import { type ViewSeat, createWindowView } from './window-view';
import { TERMINATOR_LAYER, createTerminatorOverlay, legendHtml } from './terminator';
import { moonVecER, topocentricMoonDir } from './moon';
import { createPlane, topViewSvg } from './plane-model';
import { ATMOSPHERE_LAYER, buildOceanRoughness, createAtmosphere, createRouteLineMaterial, makeRouteLine, patchNightLights } from './globe-visuals';
import { arrIsoToDurationMin, durationToArrIso, formatDuration, formatTzInfo, parseDuration } from './time';

// Assets are imported (not fetched) so the bundler can decide per build
// whether to ship them as separate hashed files (normal build) or inline as
// base64 data URLs (singlefile build).
import dayMapUrl    from './textures/2k_earth_daymap.jpg';
import nightMapUrl  from './textures/2k_earth_nightmap.jpg';
import normalMapUrl from './textures/2k_earth_normal_map.png';
import cloudsMapUrl from './textures/2k_earth_clouds.jpg';
import starsMapUrl  from './textures/2k_stars_milky_way.jpg';

// ─── Renderer ────────────────────────────────────────────────────────────────

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.9;
document.body.appendChild(renderer.domElement);

// ─── Scene & Camera ──────────────────────────────────────────────────────────

const scene = new THREE.Scene();

// Render-on-demand flag (see "Render on demand" below for how it is used).
let needsRender = true;
function invalidate() { needsRender = true; }

const camera = new THREE.PerspectiveCamera(
  45,
  window.innerWidth / window.innerHeight,
  0.1,
  1000
);
camera.position.set(0, 0.6, 6);

// ─── Controls ────────────────────────────────────────────────────────────────

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.enablePan = false;     // keep Earth pinned to the viewport center
controls.minDistance = 2.6;
controls.maxDistance = 30;
controls.target.set(0, 0, 0);

// Two control modes (toggle with [M]):
//   'orbit' — OrbitControls drives the camera; left-drag rotates view freely (current default).
//   'globe' — OrbitControls' rotate is disabled; left-drag rotates Earth around its pole,
//             right-drag rotates around the equatorial axis parallel to the screen.
type ControlMode = 'orbit' | 'globe';
let controlMode: ControlMode = 'orbit';

function applyControlMode() {
  controls.enableRotate = (controlMode === 'orbit');
}
applyControlMode();

// Suppress the OS context menu on the canvas so right-drag is usable in globe mode
// (and harmless in orbit mode, where right-click currently does nothing).
renderer.domElement.addEventListener('contextmenu', (e) => e.preventDefault());

// Custom pointer drag for globe mode. Listeners are always attached but only act
// when controlMode === 'globe'; OrbitControls is short-circuited by enableRotate=false
// and the pre-existing enablePan=false, so the two systems don't collide.
const POLE_SENSITIVITY = 0.005;   // rad per pixel (horizontal drag, left button)
const EQ_SENSITIVITY   = 0.005;   // rad per pixel (vertical drag, right button)
let activeDrag: { button: number; x: number; y: number; pointerId: number } | null = null;

renderer.domElement.addEventListener('pointerdown', (e) => {
  if (controlMode !== 'globe') return;
  if (e.button !== 0 && e.button !== 2) return;
  activeDrag = { button: e.button, x: e.clientX, y: e.clientY, pointerId: e.pointerId };
  renderer.domElement.setPointerCapture(e.pointerId);
});

renderer.domElement.addEventListener('pointermove', (e) => {
  if (!activeDrag || e.pointerId !== activeDrag.pointerId) return;
  const dx = e.clientX - activeDrag.x;
  const dy = e.clientY - activeDrag.y;
  activeDrag.x = e.clientX;
  activeDrag.y = e.clientY;

  if (activeDrag.button === 0) {
    // Left: rotate Earth around its own pole (local +Y, already tilted 23.4°).
    const angle = dx * POLE_SENSITIVITY;
    earth.rotateY(angle);
    clouds.rotateY(angle);
  } else if (activeDrag.button === 2) {
    // Right: rotate around the world-space axis that lies in Earth's equatorial
    // plane AND is parallel to the screen (i.e., the intersection of the equatorial
    // plane and the screen plane). Direction = pole × view.
    const view = controls.target.clone().sub(camera.position).normalize();
    const pole = new THREE.Vector3(0, 1, 0).applyQuaternion(earth.quaternion).normalize();
    const eqAxis = pole.clone().cross(view);
    if (eqAxis.lengthSq() < 1e-6) return;   // singular when looking straight along the pole
    eqAxis.normalize();
    // Drag down (dy > 0) tips the north pole toward the camera, which is the
    // familiar tabletop-globe gesture.
    const q = new THREE.Quaternion().setFromAxisAngle(eqAxis, dy * EQ_SENSITIVITY);
    earth.quaternion.premultiply(q);
    clouds.quaternion.premultiply(q);
  }
});

function endDrag(e: PointerEvent) {
  if (!activeDrag || e.pointerId !== activeDrag.pointerId) return;
  renderer.domElement.releasePointerCapture(e.pointerId);
  activeDrag = null;
}
renderer.domElement.addEventListener('pointerup', endDrag);
renderer.domElement.addEventListener('pointercancel', endDrag);

// ─── Lights ──────────────────────────────────────────────────────────────────

// Very dim ambient so the unlit side isn't pitch black before city lights show.
const ambient = new THREE.AmbientLight(0xffffff, 0.04);
scene.add(ambient);

// Directional "Sun". Phase 4 will animate this from the real subsolar point.
const sun = new THREE.DirectionalLight(0xffffff, 2.5);
sun.position.set(10, 2, 5);
scene.add(sun);

// ─── Texture loading ─────────────────────────────────────────────────────────

const loader = new THREE.TextureLoader();
const maxAniso = renderer.capabilities.getMaxAnisotropy();

// Color textures need sRGB; data textures (normal, alpha) stay linear.
function loadColor(path: string, onLoad?: (t: THREE.Texture) => void) {
  const t = loader.load(path, onLoad);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = maxAniso;
  return t;
}
function loadData(path: string) {
  const t = loader.load(path);
  t.anisotropy = maxAniso;
  return t;
}

// Once the day map is decoded, derive the ocean-glint roughness map from it.
const dayMap     = loadColor(dayMapUrl, (t) => {
  earthMat0.roughnessMap = buildOceanRoughness(t.image as HTMLImageElement);
  earthMat0.roughness = 1;   // roughnessMap values are used as-is
  earthMat0.needsUpdate = true;
});
const nightMap   = loadColor(nightMapUrl);
const normalMap  = loadData(normalMapUrl);
const cloudsMap  = loadData(cloudsMapUrl);   // used as alpha
const starsMap   = loadColor(starsMapUrl);

// ─── Starfield (large inverted sphere) ───────────────────────────────────────

const stars = new THREE.Mesh(
  new THREE.SphereGeometry(500, 64, 64),
  // fog: false — the window view turns scene fog on, and the stars sit far
  // beyond its range; they should fade by sky brightness, not by distance.
  new THREE.MeshBasicMaterial({ map: starsMap, side: THREE.BackSide, fog: false, depthWrite: false })
);
// Background at infinity: drawn first and never writes depth, so nothing can
// lose a depth test to it. Near the ground the window camera's near plane is
// tiny, and at ~400 units the window-view sky dome and this sphere would
// otherwise z-fight (black triangle shards across the sky).
stars.renderOrder = -10;
scene.add(stars);

// ─── Earth ───────────────────────────────────────────────────────────────────

const EARTH_RADIUS = 2;

const earth = new THREE.Mesh(
  new THREE.SphereGeometry(EARTH_RADIUS, 96, 96),
  new THREE.MeshStandardMaterial({
    map: dayMap,
    normalMap: normalMap,
    normalScale: new THREE.Vector2(0.7, 0.7),
    // emissiveMap adds light on top regardless of shading — on the lit side it's
    // washed out by daylight, on the dark side it shows as city glow.
    emissiveMap: nightMap,
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 1.0,
    roughness: 0.95,
    metalness: 0.0,
  })
);
// Real axial tilt (~23.4°) so the north pole leans toward +Y.
earth.rotation.z = THREE.MathUtils.degToRad(23.4);
scene.add(earth);
const earthMat0 = earth.material as THREE.MeshStandardMaterial;
patchNightLights(earthMat0);

// ─── Clouds (slightly larger transparent sphere) ─────────────────────────────

// The cloud texture is grayscale (bright = cloud, dark = clear sky). Using it
// as alphaMap with a white base color gives transparent-where-dark clouds.
const clouds = new THREE.Mesh(
  new THREE.SphereGeometry(EARTH_RADIUS * 1.01, 96, 96),
  new THREE.MeshStandardMaterial({
    color: 0xffffff,
    alphaMap: cloudsMap,
    transparent: true,
    depthWrite: false,
    roughness: 1.0,
    metalness: 0.0,
  })
);
clouds.rotation.z = THREE.MathUtils.degToRad(23.4);
scene.add(clouds);

// ─── Terminator / twilight bands (main view only) ────────────────────────────
// Own render layer, enabled on the main camera only, so the window camera
// (layers 0 + 1) never sees it. Sun direction is fed from the directional
// light each rendered frame (see animate), so it always matches the shading.
const terminator = createTerminatorOverlay({ earth, earthRadius: EARTH_RADIUS });
camera.layers.enable(TERMINATOR_LAYER);

// ─── Atmosphere rim (main view only, own layer — see globe-visuals.ts) ───────
const atmosphere = createAtmosphere(EARTH_RADIUS);
scene.add(atmosphere.mesh);
camera.layers.enable(ATMOSPHERE_LAYER);

// Shared screen-space route line material (Line2); resolution follows resize.
const routeLineMat = createRouteLineMaterial();
let twilightOn = true;
const twilightLegend = document.getElementById('twilight-legend');
if (twilightLegend) twilightLegend.innerHTML = legendHtml();

const windowView = createWindowView({
  renderer, scene, earth, clouds,
  earthRadius: EARTH_RADIUS, cloudRadiusFactor: 1.01,
});

// Lift the line slightly above the cloud layer (1.01) so it's always visible.
const PATH_LIFT = 1.02;

function createGreatCircleLine(
  lat1: number, lon1: number,
  lat2: number, lon2: number,
): THREE.Object3D {
  const points = greatCirclePoints(lat1, lon1, lat2, lon2, EARTH_RADIUS * PATH_LIFT);
  return makeRouteLine(points, routeLineMat);
}

// Canvas-rendered label sprite for a 3-letter IATA code. Pill-shaped background
// so it reads on light or dark terrain. Always faces the camera.
function createIataLabel(text: string, color = '#ffcc66'): THREE.Sprite {
  const fontSize = 64;
  const padX = 16, padY = 8;
  const fontStr = `bold ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d')!;
  ctx.font = fontStr;
  const tw = Math.ceil(ctx.measureText(text).width);
  canvas.width  = tw + padX * 2;
  canvas.height = fontSize + padY * 2;
  // Sizing the canvas clears the 2d context — re-apply font + baseline.
  ctx.font = fontStr;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
  if (ctx.roundRect) {
    ctx.beginPath();
    ctx.roundRect(0, 0, canvas.width, canvas.height, 10);
    ctx.fill();
  } else {
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.fillStyle = color;
  ctx.fillText(text, padX, canvas.height / 2);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.SpriteMaterial({ map: tex });
  const sprite = new THREE.Sprite(mat);
  const h = 0.053;
  sprite.scale.set(h * (canvas.width / canvas.height), h, 1);
  return sprite;
}

function createSurfaceMarker(lat: number, lon: number, color = 0xff3333): THREE.Mesh {
  const marker = new THREE.Mesh(
    new THREE.SphereGeometry(0.025, 16, 16),
    new THREE.MeshBasicMaterial({ color, toneMapped: false })
  );
  marker.position.copy(latLonToVec3(lat, lon, EARTH_RADIUS * PATH_LIFT));
  return marker;
}

// ─── Airports & routing ──────────────────────────────────────────────────────

let currentRoute: THREE.Group | null = null;

function clearRoute() {
  if (!currentRoute) return;
  earth.remove(currentRoute);
  currentRoute.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.Line) {
      obj.geometry.dispose();
      // Route lines share one material for the app's lifetime (Line2 is a Mesh).
      if (obj.material !== routeLineMat) (obj.material as THREE.Material).dispose();
    } else if (obj instanceof THREE.Sprite) {
      const mat = obj.material as THREE.SpriteMaterial;
      mat.map?.dispose();
      mat.dispose();
    }
  });
  currentRoute = null;
  clearFlight();
  refreshCenterBtn();
}

function setRoute(fromCode: string, toCode: string, viaCodes: string[] = []):
  | { ok: true; from: Airport; to: Airport; waypoints: Airport[] }
  | { ok: false; error: string } {
  const from = airports[fromCode];
  const to   = airports[toCode];
  if (!from) return { ok: false, error: `Unknown airport: ${fromCode}` };
  if (!to)   return { ok: false, error: `Unknown airport: ${toCode}` };
  const waypoints: Airport[] = [];
  for (const code of viaCodes) {
    const wp = airports[code];
    if (!wp) return { ok: false, error: `Unknown waypoint: ${code}` };
    waypoints.push(wp);
  }

  clearRoute();
  const g = new THREE.Group();
  // One great-circle arc per consecutive pair (from → wp1 → wp2 → … → to).
  const chain = [from, ...waypoints, to];
  for (let i = 0; i < chain.length - 1; i++) {
    const a = chain[i], b = chain[i + 1];
    g.add(createGreatCircleLine(a.lat, a.lon, b.lat, b.lon));
  }
  const labelLift = EARTH_RADIUS * (PATH_LIFT + 0.04);
  const addLabel = (code: string, lat: number, lon: number, color: string) => {
    const label = createIataLabel(code, color);
    label.position.copy(latLonToVec3(lat, lon, labelLift));
    g.add(label);
  };
  g.add(createSurfaceMarker(from.lat, from.lon, 0x33ff66));      // green = departure
  addLabel(fromCode, from.lat, from.lon, '#66ff99');
  for (let i = 0; i < waypoints.length; i++) {
    const wp = waypoints[i];
    g.add(createSurfaceMarker(wp.lat, wp.lon, 0xff9933));        // orange = waypoint
    addLabel(viaCodes[i], wp.lat, wp.lon, '#ffcc66');
  }
  g.add(createSurfaceMarker(to.lat,   to.lon,   0xff3333));      // red = arrival
  addLabel(toCode, to.lat, to.lon, '#ff7766');
  // Parented to earth → inherits axial tilt + spin, so the path stays glued
  // to the surface as the Earth rotates.
  earth.add(g);
  currentRoute = g;
  refreshCenterBtn();
  return { ok: true, from, to, waypoints };
}

// Expose for tinkering from the devtools console.
(window as unknown as { setRoute: typeof setRoute }).setRoute = setRoute;

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

// ─── Flight state & animation ────────────────────────────────────────────────

let flight: Flight | null = null;
let progress = 0;              // 0..1 along the route
let playing  = false;
const PLAY_WALL_SECONDS = 25;  // how long the whole flight takes on screen

// Airliner model (plane-model.ts): created once, shown while a flight exists.
const plane = createPlane((model) => setPlaneDrawing(topViewSvg(model, 118, -3)));
earth.add(plane.group);
function ensurePlane() { plane.group.visible = true; }

function clearFlight() {
  flight = null;
  currentSample = null;
  lastFrameT = NaN;
  progress = 0;
  playing = false;
  plane.group.visible = false;
  planeLabel.hide();
  document.body.classList.remove('has-flight');
  hideRecap();
}

function setFlight(
  fromCode: string, toCode: string,
  depLocalStr: string, arrLocalStr: string,
  viaCodes: string[] = []
): { ok: true } | { ok: false; error: string } {
  const r = setRoute(fromCode, toCode, viaCodes);
  if (!r.ok) return r;
  const built = buildFlight(
    { from: r.from, to: r.to, fromCode, toCode, waypoints: r.waypoints, waypointCodes: viaCodes },
    depLocalStr, arrLocalStr,
  );
  if (!built.ok) return built;
  flight = built.flight;
  lastFrameT = NaN;
  ensurePlane();
  progress = 0;
  playing = false;
  renderRecap(flight);
  updateFlightFrame(0);
  onFlightStarted();
  return { ok: true };
}

(window as unknown as { setFlight: typeof setFlight }).setFlight = setFlight;

// A real GPS track: the recorded path as one polyline (long legs — coverage
// gaps bridged by a great circle — are subdivided so the chord doesn't dip
// into the globe), endpoint markers labelled with the nearest airports.
function drawTrackRoute(f: Flight) {
  clearRoute();
  const g = new THREE.Group();
  const r = EARTH_RADIUS * PATH_LIFT;
  const pts: THREE.Vector3[] = [arcPoint(f.segments[0].arc, 0).multiplyScalar(r)];
  for (const seg of f.segments) {
    const n = Math.max(1, Math.ceil(seg.arc.omega / THREE.MathUtils.degToRad(0.5)));
    for (let i = 1; i <= n; i++) pts.push(arcPoint(seg.arc, i / n).multiplyScalar(r));
  }
  g.add(makeRouteLine(pts, routeLineMat));
  const labelLift = EARTH_RADIUS * (PATH_LIFT + 0.04);
  const ends: Array<[THREE.Vector3, string, number, string]> = [
    [arcPoint(f.segments[0].arc, 0), f.fromCode, 0x33ff66, '#66ff99'],
    [arcPoint(f.segments[f.segments.length - 1].arc, 1), f.toCode, 0xff3333, '#ff7766'],
  ];
  for (const [p, code, color, css] of ends) {
    const { lat, lon } = vec3ToLatLon(p);
    g.add(createSurfaceMarker(lat, lon, color));
    const label = createIataLabel(code, css);
    label.position.copy(latLonToVec3(lat, lon, labelLift));
    g.add(label);
  }
  earth.add(g);
  currentRoute = g;
  refreshCenterBtn();
}

function setTrackFlight(f: Flight) {
  drawTrackRoute(f);
  flight = f;
  lastFrameT = NaN;
  ensurePlane();
  progress = 0;
  playing = false;
  renderRecap(flight);
  updateFlightFrame(0);
  onFlightStarted();
}

// ─── Per-frame flight update ─────────────────────────────────────────────────

// Live readout next to the plane (plane-label.ts): content set here when t
// changes, position updated every rendered frame in animate().
const planeLabelEl = document.getElementById('plane-label') as HTMLDivElement;
const planeLabel = createPlaneLabel(planeLabelEl, () => invalidate());
const planeWorld = new THREE.Vector3();
onTimeRefChange(() => { lastFrameT = NaN; invalidate(); });

function fmt(n: number, digits = 1): string { return n.toFixed(digits); }

function formatClock(rightDot: number, forwardDot: number): string {
  // 12 = ahead, 3 = starboard, 6 = behind, 9 = port — clockwise from the
  // pilot's POV (looking down on the cockpit from above).
  const az = Math.atan2(rightDot, forwardDot);  // 0 = ahead, +π/2 = right
  let hours = az * 6 / Math.PI;                 // -6..+6
  if (hours <= 0) hours += 12;                  // 0..12 (with 12 = ahead)
  const h = Math.floor(hours) || 12;
  const m = Math.round((hours - Math.floor(hours)) * 60);
  return `${h}:${m.toString().padStart(2, '0')}`;
}

function sunQualifier(forwardDot: number): string {
  if (forwardDot > 0.5) return 'ahead';
  if (forwardDot < -0.5) return 'behind';
  return 'abeam';
}

const fmtLat = (v: number) => `${Math.abs(v).toFixed(1)}°${v >= 0 ? 'N' : 'S'}`;
const fmtLon = (v: number) => `${Math.abs(v).toFixed(1)}°${v >= 0 ? 'E' : 'W'}`;

// Sun direction (Earth-local) for the frame last drawn. The light is re-aimed
// every frame from this, because the Earth can be rotated by a drag even
// while the flight is paused; everything else only changes with t.
const sunLocalNow = new THREE.Vector3(1, 0, 0);
const earthWorldQ = new THREE.Quaternion();
let lastFrameT = NaN;   // NaN → force a redraw on the next call
let currentSample: FlightSample | null = null;   // sample for the frame on screen

function aimSunLight() {
  earth.getWorldQuaternion(earthWorldQ);
  sun.position.copy(sunLocalNow).applyQuaternion(earthWorldQ).multiplyScalar(50);
}

function updateFlightFrame(t: number) {
  if (!flight) return;
  aimSunLight();
  if (t === lastFrameT) return;   // paused: skip the math and DOM writes
  lastFrameT = t;

  const s = flightSampleAt(flight, t);
  currentSample = s;
  sunLocalNow.copy(s.sunLocal);
  aimSunLight();

  // Plane mesh: position & heading in Earth-local frame.
  plane.place(s.pos, s.heading, EARTH_RADIUS * PATH_LIFT);

  updateRecapHighlight(s.utcMs);
  updateSunViz(s.sR, s.sF, s.phase !== 'NIGHT');

  const { lat: planeLat, lon: planeLon } = vec3ToLatLon(s.pos);
  const utcStr = new Date(s.utcMs).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const traveledKm  = distanceAt(flight, t);
  const remainingKm = flight.distanceKm - traveledKm;
  const speedKmh = flight.track ? groundSpeedAt(flight, t) : flight.speedKmh;
  const side = s.sR > 0 ? 'RIGHT' : 'LEFT';
  const elev = `${fmt(s.elevDeg, 0)}°`;
  // Line 1: where the sun is (or that it's night); line 2: when.
  const sunLine = s.phase === 'NIGHT'
    ? `<span class="ph-NIGHT">☾ night</span> <span class="dim">· sun ${elev}</span>`
    : `<span class="ph-${s.phase}">${s.phase === 'DAY' ? '☀' : '◐'}</span> ` +
      `<span class="side-${side}">${side.toLowerCase()}</span> ${sunQualifier(s.sF)} ` +
      `<span class="dim">${formatClock(s.sR, s.sF)} · ${elev}</span>` +
      (s.phase === 'TWILIGHT' ? ' <span class="ph-TWILIGHT">twilight</span>' : '');
  planeLabel.setContent(
    `${sunLine}\n${formatNow(flight, s.utcMs)} <span class="dim">· ${(t * 100).toFixed(0)}%</span>`,
    `${fmtLat(planeLat)} ${fmtLon(planeLon)} · ${fmt(s.altKm)} km\n` +
      `${Math.round(speedKmh)} km/h${flight.track ? ' ground' : ''} · ` +
      `${Math.round(remainingKm).toLocaleString()} km left\n` +
      `${Math.round(traveledKm).toLocaleString()} / ${Math.round(flight.distanceKm).toLocaleString()} km\n` +
      `${utcStr}`,
  );
}

// ─── Route form wiring ───────────────────────────────────────────────────────

const form     = document.getElementById('route-form') as HTMLFormElement;
const inFrom   = document.getElementById('route-from') as HTMLInputElement;
const inTo     = document.getElementById('route-to')   as HTMLInputElement;
const inDep    = document.getElementById('dep-time')   as HTMLInputElement;
const inArr    = document.getElementById('arr-time')   as HTMLInputElement;
const depTzEl  = document.getElementById('dep-tz')     as HTMLSpanElement;
const arrTzEl  = document.getElementById('arr-tz')     as HTMLSpanElement;
const inDur    = document.getElementById('arr-duration') as HTMLInputElement;
const modeDtBtn  = document.getElementById('end-mode-dt')  as HTMLButtonElement;
const modeDurBtn = document.getElementById('end-mode-dur') as HTMLButtonElement;
const viaList    = document.getElementById('via-list')     as HTMLDivElement;
const addWpBtn   = document.getElementById('add-waypoint') as HTMLButtonElement;
const playBtn  = document.getElementById('play-btn')   as HTMLButtonElement;
const scrubEl  = document.getElementById('scrub')      as HTMLInputElement;
const statusEl = document.getElementById('route-status') as HTMLDivElement;

function showStatus(msg: string, error = false) {
  statusEl.textContent = msg;
  statusEl.classList.toggle('error', error);
  if (error) setPanelOpen(form, true);   // the message lives in the form
}

// The bar's toggle doubles as a summary of the route on screen ("JFK → HND").
const routeSummaryEl = form.querySelector('.route-summary') as HTMLSpanElement;
function setRouteSummary(codes: string[], tooltip: string) {
  routeSummaryEl.textContent = codes.length ? codes.join(' → ') : 'Route';
  (routeSummaryEl.parentElement as HTMLElement).title = tooltip ? `${tooltip}\nClick to edit the route` : 'Edit the route';
}

function commitAirportInput(inputEl: HTMLInputElement): string {
  const code = resolveAirportCode(inputEl.value);
  if (code) inputEl.value = code;
  return code;
}

// Read each waypoint input; resolve to IATA (committing the value back to the
// input). Skip empty rows so the default no-waypoint case still works.
function collectWaypointCodes(): string[] {
  const inputs = Array.from(viaList.querySelectorAll('input.via')) as HTMLInputElement[];
  const codes: string[] = [];
  for (const inp of inputs) {
    if (!inp.value.trim()) continue;
    const code = commitAirportInput(inp);
    if (code) codes.push(code);
  }
  return codes;
}

let lastRouteFrom: Airport | null = null;
let lastRouteTo:   Airport | null = null;

function refreshTzInfo() {
  depTzEl.textContent = lastRouteFrom ? formatTzInfo(lastRouteFrom.tz, inDep.value) : '';
  arrTzEl.textContent = lastRouteTo   ? formatTzInfo(lastRouteTo.tz,   inArr.value) : '';
}

// ─── End-time mode (Datetime ↔ Duration) ────────────────────────────────────

let endMode: 'datetime' | 'duration' = 'datetime';

// In Duration mode, the arrival datetime input is computed from
// dep + duration. Keeps inArr.value in sync so Play / setFlight see correct ISO.
function syncArrFromDuration() {
  if (!lastRouteFrom || !lastRouteTo) return;
  const dur = parseDuration(inDur.value);
  if (dur === null) return;
  const iso = durationToArrIso(inDep.value, lastRouteFrom.tz, dur, lastRouteTo.tz);
  if (iso) inArr.value = iso;
}

// In Datetime mode, keep the (hidden) duration field synced to arr - dep so
// toggling to Duration shows the right value.
function syncDurationFromArr() {
  if (!lastRouteFrom || !lastRouteTo) { inDur.value = ''; return; }
  const mins = arrIsoToDurationMin(inDep.value, lastRouteFrom.tz, inArr.value, lastRouteTo.tz);
  inDur.value = mins !== null && mins >= 0 ? formatDuration(mins) : '';
}

function setEndMode(mode: 'datetime' | 'duration') {
  if (mode === endMode) return;
  if (mode === 'duration') syncDurationFromArr();
  else                     syncArrFromDuration();
  endMode = mode;
  modeDtBtn.classList.toggle('active',  mode === 'datetime');
  modeDurBtn.classList.toggle('active', mode === 'duration');
  inArr.style.display = mode === 'datetime' ? '' : 'none';
  inDur.style.display = mode === 'duration' ? '' : 'none';
  refreshTzInfo();
}

modeDtBtn.addEventListener('click',  () => setEndMode('datetime'));
modeDurBtn.addEventListener('click', () => setEndMode('duration'));

inDep.addEventListener('input', () => {
  if (endMode === 'duration') syncArrFromDuration();
  else                        syncDurationFromArr();
  refreshTzInfo();
});
inDur.addEventListener('input', () => { syncArrFromDuration(); refreshTzInfo(); });
inArr.addEventListener('input', () => { syncDurationFromArr(); refreshTzInfo(); });

// Point the dep/arr timezone context at these airports and re-derive the
// hidden end-time field. Must run whenever the airports change and before
// times are read — otherwise in Duration mode inArr would still hold an
// arrival computed in the *previous* destination's timezone.
function syncRouteTimezones(from: Airport, to: Airport) {
  if (from === lastRouteFrom && to === lastRouteTo) return;
  lastRouteFrom = from;
  lastRouteTo   = to;
  if (endMode === 'duration') syncArrFromDuration();
  else                        syncDurationFromArr();
  refreshTzInfo();
}

function submitRoute() {
  const from = commitAirportInput(inFrom);
  const to   = commitAirportInput(inTo);
  if (!from || !to) {
    showStatus('Could not match both airports — try IATA, city, or name.', true);
    return;
  }
  const via = collectWaypointCodes();
  const r = setRoute(from, to, via);
  if (r.ok) {
    const viaStr = via.length > 0 ? ` via ${via.join(' → ')}` : '';
    showStatus(`${from} ${r.from.city} → ${to} ${r.to.city}${viaStr}`);
    setRouteSummary([from, ...via, to], `${r.from.city} → ${r.to.city}${viaStr}`);
    syncRouteTimezones(r.from, r.to);
    updateUrl(from, to, via);
  } else {
    showStatus(r.error, true);
  }
}


form.addEventListener('submit', (e) => {
  e.preventDefault();
  submitRoute();
});

// ─── Autocomplete wiring ─────────────────────────────────────────────────────

function setupAirportAutocomplete(input: HTMLInputElement, onPicked?: () => void) {
  const container = input.parentElement!;        // wrapped in <div class="iata-combo">
  const list = document.createElement('ul');
  list.className = 'iata-suggest';
  container.appendChild(list);

  let suggestions: Suggestion[] = [];
  let selectedIdx = -1;

  function close() {
    list.classList.remove('open');
    list.innerHTML = '';
    suggestions = [];
    selectedIdx = -1;
  }

  function render() {
    list.innerHTML = '';
    suggestions.forEach((s, i) => {
      const li = document.createElement('li');
      if (i === selectedIdx) li.className = 'selected';
      li.innerHTML =
        `<span class="code">${s.code}</span>` +
        `<span class="where">${escapeHtml(s.ap.city || '')}` +
        (s.ap.country ? `, ${escapeHtml(s.ap.country)}` : '') +
        `</span>` +
        `<span class="name">${escapeHtml(s.ap.name)}</span>`;
      // mousedown (not click): fires before the input's blur, so we can
      // preventDefault to keep focus.
      li.addEventListener('mousedown', (e) => {
        e.preventDefault();
        pick(i);
      });
      list.appendChild(li);
    });
    list.classList.toggle('open', suggestions.length > 0);
    positionList();
  }

  // The list is position: fixed (the panel body scrolls and would clip it),
  // so place it next to the input, on whichever side has more room.
  function positionList() {
    if (!list.classList.contains('open')) return;
    const r = input.getBoundingClientRect();
    const gap = 4, margin = 8;
    const above = r.top - gap - margin;
    const below = window.innerHeight - r.bottom - gap - margin;
    const up = above >= below || above >= 240;
    list.style.maxHeight = `${Math.max(80, Math.min(240, up ? above : below))}px`;
    if (up) {
      list.style.top = '';
      list.style.bottom = `${window.innerHeight - r.top + gap}px`;
    } else {
      list.style.bottom = '';
      list.style.top = `${r.bottom + gap}px`;
    }
    const w = list.offsetWidth;
    list.style.left = `${Math.max(margin, Math.min(r.left, window.innerWidth - w - margin))}px`;
  }
  window.addEventListener('resize', positionList);
  // Capture: catches the route panel body scrolling under an open list.
  window.addEventListener('scroll', positionList, true);

  function pick(idx: number) {
    if (idx < 0 || idx >= suggestions.length) return;
    input.value = suggestions[idx].code;
    close();
    if (onPicked) onPicked();
  }

  input.addEventListener('input', () => {
    suggestions = searchAirports(input.value);
    selectedIdx = suggestions.length > 0 ? 0 : -1;
    render();
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' && suggestions.length > 0) {
      e.preventDefault();
      selectedIdx = (selectedIdx + 1) % suggestions.length;
      render();
    } else if (e.key === 'ArrowUp' && suggestions.length > 0) {
      e.preventDefault();
      selectedIdx = (selectedIdx - 1 + suggestions.length) % suggestions.length;
      render();
    } else if (e.key === 'Enter' && selectedIdx >= 0 && suggestions.length > 0) {
      e.preventDefault();
      pick(selectedIdx);
    } else if (e.key === 'Escape') {
      close();
    }
  });

  // Blur with a small delay so a mousedown-pick has time to complete.
  input.addEventListener('blur', () => setTimeout(close, 150));
}

// ─── Playback wiring ─────────────────────────────────────────────────────────

function updatePlayBtn() {
  playBtn.innerHTML = playing ? '⏸ <span class="label">Pause</span>' : '▶ <span class="label">Play</span>';
}

// Signature of the inputs used to build the currently-loaded flight. Lets Play
// distinguish "resume the paused flight" from "the form changed, rebuild".
let flightInputSig: string | null = null;

playBtn.addEventListener('click', () => {
  if (playing) {
    playing = false;
    updatePlayBtn();
    return;
  }
  const fromCode = commitAirportInput(inFrom);
  const toCode   = commitAirportInput(inTo);
  if (!fromCode || !toCode) {
    showStatus('Could not match both airports — try IATA, city, or name.', true);
    return;
  }
  // Airports may have been edited without pressing "Show route".
  syncRouteTimezones(airports[fromCode], airports[toCode]);
  if (!inDep.value || !inArr.value) {
    showStatus('Set both departure and arrival times.', true);
    return;
  }
  const via = collectWaypointCodes();
  const sig = [fromCode, toCode, inDep.value, inArr.value, ...via].join('|');

  // Resume in place (or restart, if at the end) when the flight on screen was
  // built from these exact inputs — which is also what keeps a loaded GPS
  // track playing. Otherwise (no flight, inputs changed) rebuild from scratch.
  if (flight && sig === flightInputSig) {
    if (progress >= 1) progress = 0;
    playing = true;
    updatePlayBtn();
    return;
  }

  const r = setFlight(fromCode, toCode, inDep.value, inArr.value, via);
  if (!r.ok) { showStatus(r.error, true); return; }
  flightInputSig = sig;
  updateUrl(fromCode, toCode, via);
  const viaStr = via.length > 0 ? ` via ${via.join(' → ')}` : '';
  showStatus(`${fromCode} ${flight!.from.city} → ${toCode} ${flight!.to.city}${viaStr}`);
  setRouteSummary([fromCode, ...via, toCode],
    `${flight!.from.city} → ${flight!.to.city}${viaStr}\n${inDep.value.replace('T', ' ')} → ${inArr.value.replace('T', ' ')} (local times)`);
  if (progress >= 1) progress = 0;
  scrubEl.value = String(Math.round(progress * 1000));
  playing = true;
  updatePlayBtn();
});

// ─── GPS track loading (button + drag-and-drop) ──────────────────────────────

const loadTrackBtn = document.getElementById('load-track') as HTMLButtonElement;
const trackFileEl  = document.getElementById('track-file') as HTMLInputElement;

async function loadTrackFile(file: File) {
  showStatus(`Reading ${file.name}…`);
  try {
    const parsed = await readTrackFile(file.name, new Uint8Array(await file.arrayBuffer()));
    const clean = cleanTrack(parsed.points);
    const built = buildTrackFlight(parsed.name, clean.points);
    if (!built.ok) { showStatus(built.error, true); return; }
    const f = built.flight;
    setTrackFlight(f);

    // Mirror the track in the form so the tz hints, the recap clocks and Play
    // (which resumes when the inputs match flightInputSig) all line up. Editing
    // any field and pressing Play builds a planned great-circle flight instead.
    const local = (ms: number, tz: string) => DateTime.fromMillis(ms, { zone: tz }).toFormat("yyyy-LL-dd'T'HH:mm");
    inFrom.value = f.fromCode;
    inTo.value   = f.toCode;
    viaList.innerHTML = '';
    if (endMode !== 'datetime') setEndMode('datetime');
    inDep.value = local(f.depUtcMs, f.from.tz);
    inArr.value = local(f.arrUtcMs, f.to.tz);
    lastRouteFrom = lastRouteTo = null;   // force the tz hints to refresh
    syncRouteTimezones(f.from, f.to);
    flightInputSig = [f.fromCode, f.toCode, inDep.value, inArr.value].join('|');
    history.replaceState(null, '', window.location.pathname);   // a track can't live in the URL
    scrubEl.value = '0';
    updatePlayBtn();

    setRouteSummary([f.fromCode, f.toCode], `GPS track “${parsed.name}”: ${f.from.city} → ${f.to.city}`);
    const h = Math.floor(f.durationMs / 3_600_000), m = Math.round(f.durationMs / 60_000) % 60;
    const notes = [...parsed.notes, ...clean.notes];
    showStatus(
      `Track “${parsed.name}”: ${f.fromCode} ${f.from.city} → ${f.toCode} ${f.to.city} · ` +
      `${Math.round(f.distanceKm).toLocaleString()} km · ${h}h${String(m).padStart(2, '0')} · ` +
      `${clean.points.length} pts` + (notes.length ? `\n(${notes.join('; ')})` : ''));
  } catch (e) {
    console.error(e);
    showStatus(e instanceof TrackError ? e.message : `Could not read ${file.name}: ${(e as Error).message}`, true);
  }
  invalidate();
}

loadTrackBtn.addEventListener('click', () => trackFileEl.click());
trackFileEl.addEventListener('change', () => {
  const file = trackFileEl.files?.[0];
  trackFileEl.value = '';   // picking the same file again still fires change
  if (file) void loadTrackFile(file);
});

// Drop anywhere on the page. dragenter/leave fire for every child element,
// so count them to know when the pointer really left the window.
let dragDepth = 0;
const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  if (dragDepth++ === 0) document.body.classList.add('track-drop');
});
window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('dragleave', (e) => {
  if (!hasFiles(e)) return;
  if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('track-drop'); }
});
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('track-drop');
  const file = e.dataTransfer?.files[0];
  if (file) void loadTrackFile(file);
});

scrubEl.addEventListener('input', () => {
  progress = Number(scrubEl.value) / 1000;
  if (playing) { playing = false; updatePlayBtn(); }
  if (flight)  updateFlightFrame(progress);
});

// ─── Initial load: airports + sensible default dep/arr times ────────────────

function toLocalIso(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
         `T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function addWaypointRow(prefill = '', focus = true) {
  const item  = document.createElement('div');
  item.className = 'via-item';
  const combo = document.createElement('div');
  combo.className = 'iata-combo';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'iata via';
  input.placeholder = 'IATA, city, or name';
  input.autocomplete = 'off';
  if (prefill) input.value = prefill;
  combo.appendChild(input);
  const rm = document.createElement('button');
  rm.type = 'button';
  rm.className = 'remove-via';
  rm.title = 'Remove waypoint';
  rm.textContent = '×';
  rm.addEventListener('click', () => item.remove());
  item.append(combo, rm);
  viaList.appendChild(item);
  setupAirportAutocomplete(input);
  if (focus) input.focus();
}

addWpBtn.addEventListener('click', () => addWaypointRow());

// ─── Preset routes + URL parameters ─────────────────────────────────────────

type RouteSpec = { from: string; to: string; via?: string[]; dep?: string; arr?: string };

const PRESETS: RouteSpec[] = [
  { from: 'JFK', to: 'HND' },
  { from: 'LHR', to: 'SYD' },
  { from: 'SFO', to: 'SIN' },
  { from: 'JFK', to: 'HND', via: ['LAX'] },
  { from: 'LHR', to: 'SYD', via: ['DXB', 'SIN'] },     // classic Kangaroo Route
];

// ?from=JFK&to=HND&via=LAX,SFO&dep=2026-05-16T11:30&arr=2026-05-17T14:30
function readUrlRoute(): RouteSpec | null {
  const p = new URLSearchParams(window.location.search);
  const from = p.get('from')?.toUpperCase();
  const to   = p.get('to')?.toUpperCase();
  if (!from || !to) return null;
  const via = (p.get('via') || '')
    .split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  return {
    from, to, via,
    dep: p.get('dep') || undefined,
    arr: p.get('arr') || undefined,
  };
}

// Times are written as the local wall-clock values from the form (each read
// in its airport's timezone), so a shared link reproduces the exact flight.
function updateUrl(from: string, to: string, via: string[]) {
  const p = new URLSearchParams();
  p.set('from', from);
  p.set('to',   to);
  if (via.length) p.set('via', via.join(','));
  if (inDep.value) p.set('dep', inDep.value);
  if (inArr.value) p.set('arr', inArr.value);
  history.replaceState(null, '', `${window.location.pathname}?${p}`);
}

function applyRoute(spec: RouteSpec) {
  inFrom.value = spec.from;
  inTo.value   = spec.to;
  viaList.innerHTML = '';
  for (const code of spec.via || []) addWaypointRow(code, false);
  if (spec.dep) inDep.value = spec.dep;
  if (spec.arr) inArr.value = spec.arr;
  submitRoute();
}

// A compact <select> (native picker on a phone); picking applies the route
// and snaps back to the "Example routes…" placeholder.
function renderPresets() {
  const sel = document.getElementById('preset-select') as HTMLSelectElement;
  PRESETS.forEach((p, i) => {
    const v = p.via && p.via.length ? ` via ${p.via.join(', ')}` : '';
    sel.add(new Option(`${p.from} → ${p.to}${v}`, String(i)));
  });
  sel.addEventListener('change', () => {
    const p = PRESETS[Number(sel.value)];
    sel.value = '';
    if (p) applyRoute(p);
  });
}

setupAirportAutocomplete(inFrom, () => inTo.focus());
setupAirportAutocomplete(inTo,   () => inDep.focus());

// Default times: today 11:30 → next-day 14:30 (interpreted in each airport's
// IANA timezone when Play is clicked). URL params can override; presets don't.
{
  const dep = new Date(); dep.setHours(11, 30, 0, 0);
  const arr = new Date(dep);
  arr.setDate(arr.getDate() + 1);
  arr.setHours(14, 30, 0, 0);
  inDep.value = toLocalIso(dep);
  inArr.value = toLocalIso(arr);
}

renderPresets();
applyRoute(readUrlRoute() || PRESETS[0]);

// ─── View toggles (keyboard) ─────────────────────────────────────────────────

const NIGHT_INTENSITY = 1.0;  // baseline emissive intensity from the night-lights map
const earthMat = earth.material as THREE.MeshStandardMaterial;

let cloudsOn = true;
let nightOn  = true;
let liveOn   = false;
let windowSide: ViewSeat | null = null;   // window / cockpit view: null = off
let windowFull = false;                   // [F]: that view fills the screen
let liveLoading = false;  // a GIBS request is in flight; ignore repeat presses
let liveDateLabel = '';  // YYYY-MM-DD currently displayed when live is on

// ─── Toolbar (top-left) ─────────────────────────────────────────────────────
// Icon buttons carry data-key="<hotkey>" and run the same hudActions entry as
// the key. refreshToolbar() mirrors the toggle states (.on, badge, tooltip).
const toolbarEl = document.getElementById('toolbar') as HTMLDivElement;
const morePop   = document.getElementById('more-pop') as HTMLDivElement;
const shortcutsPop = document.getElementById('shortcuts') as HTMLDivElement;
const tbBtn = (key: string) => toolbarEl.querySelector<HTMLButtonElement>(`[data-key="${key}"]`)!;

function setToggle(key: string, on: boolean, title: string) {
  const b = tbBtn(key);
  b.classList.toggle('on', on);
  b.title = title;
  b.setAttribute('aria-pressed', String(on));
}

function refreshToolbar() {
  const onOff = (v: boolean) => (v ? 'on' : 'off');
  setToggle('c', cloudsOn, `Clouds: ${onOff(cloudsOn)} [C]`);
  setToggle('n', nightOn, `Night lights: ${onOff(nightOn)} [N]`);
  setToggle('t', twilightOn, `Twilight bands: ${onOff(twilightOn)} [T]`);
  setToggle('l', liveOn, `Live satellite imagery: ${liveLoading ? 'loading…' : liveOn ? `on (${liveDateLabel})` : 'off'} [L]`);
  tbBtn('l').classList.toggle('loading', liveLoading);
  const seat = windowSide === null ? 'off' : windowSide === 'COCKPIT' ? 'cockpit' : `${windowSide.toLowerCase()} window`;
  setToggle('w', windowSide !== null, `Window view: ${seat} — cycles left → right → cockpit → off [W]`);
  tbBtn('w').querySelector('.badge')!.textContent = windowSide === null ? '' : windowSide[0];
  setToggle('f', windowFull, `Full-screen view: ${onOff(windowFull)} [F]`);
  setToggle('m', controlMode === 'globe',
    `Drag mode: ${controlMode === 'orbit' ? 'orbit the camera' : 'spin the globe'} [M]`);
}

// The "⋯" popover and the "?" shortcut list: one open at a time, closed by
// Esc or a click anywhere outside them.
function openPopover(pop: HTMLElement | null) {
  for (const p of [morePop, shortcutsPop]) p.classList.toggle('open', p === pop);
  document.getElementById('more-btn')!.classList.toggle('on', pop === morePop);
}
document.getElementById('more-btn')!.addEventListener('click', (e) => {
  e.stopPropagation();
  openPopover(morePop.classList.contains('open') ? null : morePop);
});
window.addEventListener('click', (e) => {
  const t = e.target as HTMLElement;
  if (!t.closest('.popover') && !t.closest('#more-btn') && !t.closest('[data-key="?"]')) openPopover(null);
});

document.getElementById('about')!.innerHTML =
  `<a class="github-link" href="https://github.com/brew-your-own/3d-earth-sunflight" target="_blank" rel="noopener" aria-label="GitHub repository">` +
  `<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">` +
  `<path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z"/>` +
  `</svg>GitHub</a> · ` +
  `rev <a href="https://github.com/brew-your-own/3d-earth-sunflight/commit/${__GIT_REV__}" target="_blank" rel="noopener">${__GIT_DESCRIBE__}</a>`;

// Reset orbit so the camera faces Earth's (lat, lon) with the north pole
// straight up. Honors current Earth rotation (idle spin + axial tilt) by
// transforming Earth-local axes into world space. Preserves zoom distance.
function centerOn(lat: number, lon: number) {
  const q  = earth.getWorldQuaternion(new THREE.Quaternion());
  const wp = latLonToVec3(lat, lon, 1).applyQuaternion(q);
  const wy = new THREE.Vector3(0, 1, 0).applyQuaternion(q);   // north pole
  const dist = camera.position.distanceTo(controls.target);
  controls.target.set(0, 0, 0);
  camera.up.copy(wy);
  camera.position.copy(wp).multiplyScalar(dist);
  controls.update();
  invalidate();   // may run from an async geolocation callback, not user input
}

// Barcelona-El Prat airport (BCN). Used as fallback when the browser doesn't
// know the user's location (no Geolocation API, denied, or timed out).
const BCN_FALLBACK = { lat: 41.2974, lon: 2.0833 };

// [G] / the toolbar's centre button: with a flight loaded, centre on the
// plane; with only a route drawn, on the route's midpoint (great-circle
// midpoint of its endpoints); with neither, on the user's location.
function centerOnRouteOrUser() {
  if (flight && currentSample) {
    const { lat, lon } = vec3ToLatLon(currentSample.pos);
    centerOn(lat, lon);
  } else if (currentRoute && lastRouteFrom && lastRouteTo) {
    const a = latLonToVec3(lastRouteFrom.lat, lastRouteFrom.lon, 1);
    const b = latLonToVec3(lastRouteTo.lat, lastRouteTo.lon, 1);
    const mid = a.clone().add(b);
    const { lat, lon } = vec3ToLatLon(mid.lengthSq() > 1e-6 ? mid : a);   // antipodal: fall back to the origin
    centerOn(lat, lon);
  } else {
    goToUserLocation();
  }
}

// Swap the centre button's icon and tooltip with the state above. Looks the
// button up each time (no module consts): it runs from setRoute/clearRoute,
// which start-up calls before the toolbar section has run.
function refreshCenterBtn() {
  const btn = document.getElementById('center-btn');
  if (!btn) return;
  const route = currentRoute !== null;
  btn.classList.toggle('route', route);
  const label = route ? 'Center on route' : 'Center on your location';
  btn.setAttribute('aria-label', label);
  btn.title = route
    ? `${label}${flight ? ' (on the plane)' : ''} [G]`
    : `${label} (Barcelona fallback) [G]`;
}

function goToUserLocation() {
  if (!navigator.geolocation) {
    centerOn(BCN_FALLBACK.lat, BCN_FALLBACK.lon);
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (pos) => centerOn(pos.coords.latitude, pos.coords.longitude),
    ()    => centerOn(BCN_FALLBACK.lat, BCN_FALLBACK.lon),
    { timeout: 4000, maximumAge: 5 * 60 * 1000 },
  );
}
refreshToolbar();

// Day/night contrast slider drives three things at once so the effect at the
// extremes is actually dramatic:
//   - ambient (lifts the dark side)         0.20 → 0.00
//   - sun.intensity (brightens the lit side) 1.5 → 6.0
//   - toneMappingExposure (compresses bright) 1.1 → 0.40
// Slider 0 = soft, 50 = balanced (default), 100 = hard contrast.
const contrastEl = document.getElementById('contrast') as HTMLInputElement;
function applyContrast() {
  const v = Number(contrastEl.value) / 100;     // 0..1
  ambient.intensity = 0.20 * (1 - v);
  sun.intensity = 1.5 + 4.5 * v;
  renderer.toneMappingExposure = 1.10 - 0.70 * v;
}
contrastEl.addEventListener('input', applyContrast);
applyContrast();

// ─── Live satellite imagery (NASA GIBS) ──────────────────────────────────────
// Swap the Earth's day map with MODIS Terra true-color from a recent UTC date.
// Satellite imagery already has clouds baked in, so we also hide the curated
// cloud overlay while live is on. Reverts cleanly when toggled off.

function isoUtcDate(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function gibsTrueColorUrl(dateIso: string): string {
  // WMS 1.3.0, EPSG:4326, BBOX order is (minLat, minLon, maxLat, maxLon).
  const params = new URLSearchParams({
    SERVICE: 'WMS',
    REQUEST: 'GetMap',
    VERSION: '1.3.0',
    // VIIRS SNPP has a wider swath than MODIS Terra → fewer seams in the mosaic.
    LAYERS:  'VIIRS_SNPP_CorrectedReflectance_TrueColor',
    CRS:     'EPSG:4326',
    BBOX:    '-90,-180,90,180',
    WIDTH:   '2048',
    HEIGHT:  '1024',
    FORMAT:  'image/jpeg',
    TIME:    dateIso,
  });
  return `https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi?${params.toString()}`;
}

let liveTexture: THREE.Texture | null = null;
let cloudsBeforeLive = true;  // remember user's C state to restore on toggle off

function setLive(on: boolean) {
  if (on === liveOn || liveLoading) return;
  if (on) {
    // Two days back: gives the processing pipeline enough time to fill in
    // late-arriving swaths, so the global mosaic is essentially complete.
    const date = isoUtcDate(2);
    liveLoading = true;
    refreshToolbar();
    loader.load(
      gibsTrueColorUrl(date),
      (tex) => {
        liveLoading = false;
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.anisotropy = maxAniso;
        liveTexture?.dispose();
        liveTexture = tex;
        earthMat.map = tex;
        earthMat.needsUpdate = true;
        cloudsBeforeLive = cloudsOn;
        cloudsOn = false;
        clouds.visible = false;
        liveOn = true;
        liveDateLabel = date;
        refreshToolbar();
      },
      undefined,
      () => {
        liveLoading = false;
        liveOn = false;
        showStatus('Failed to load live satellite imagery (network/CORS).', true);
        refreshToolbar();
      }
    );
  } else {
    earthMat.map = dayMap;
    earthMat.needsUpdate = true;
    cloudsOn = cloudsBeforeLive;
    clouds.visible = cloudsOn;
    liveOn = false;
    liveDateLabel = '';
    refreshToolbar();
  }
}

// Single dispatch table for hotkey actions, so the keyboard handler and the
// clickable HUD lines invoke the same code paths.
const hudActions: Record<string, () => void> = {
  c: () => { cloudsOn = !cloudsOn; clouds.visible = cloudsOn; refreshToolbar(); },
  n: () => { nightOn = !nightOn; earthMat.emissiveIntensity = nightOn ? NIGHT_INTENSITY : 0; refreshToolbar(); },
  l: () => { setLive(!liveOn); },
  g: () => { centerOnRouteOrUser(); },
  m: () => { controlMode = (controlMode === 'orbit') ? 'globe' : 'orbit'; applyControlMode(); refreshToolbar(); },
  // off → left window → right window → cockpit → off
  w: () => { setWindowSide(windowSide === null ? 'LEFT' : windowSide === 'LEFT' ? 'RIGHT' : windowSide === 'RIGHT' ? 'COCKPIT' : null); },
  t: () => {
    twilightOn = !twilightOn;
    terminator.visible = twilightOn;
    refreshToolbar();
  },
  // Full screen: expands whichever view is on (turns the cockpit on if none).
  f: () => { setWindowFull(!windowFull); },
  escape: () => {
    if (morePop.classList.contains('open') || shortcutsPop.classList.contains('open')) openPopover(null);
    else if (windowFull) setWindowFull(false);
  },
  '?': () => { openPopover(shortcutsPop.classList.contains('open') ? null : shortcutsPop); },
  ' ': () => { playBtn.click(); },
};

window.addEventListener('keydown', (e) => {
  // Leave browser/OS shortcuts alone (Cmd+C, Cmd+L, Ctrl+M…).
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  // Ignore typing in form fields.
  const target = e.target as HTMLElement | null;
  if (target && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) return;
  const action = hudActions[e.key.toLowerCase()];
  if (!action) return;
  // Stop space from re-triggering a focused button (it would double-fire after a click)
  // and from scrolling the page.
  if (e.key === ' ') e.preventDefault();
  action();
});

// Toolbar clicks run the same action as the button's hotkey.
toolbarEl.addEventListener('click', (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>('[data-key]');
  if (!el) return;
  const action = hudActions[el.dataset.key!];
  if (action) action();
});

// ─── Window-seat view wiring ─────────────────────────────────────────────────
// The overlay element defines where the inset goes (CSS layout) and draws
// the cabin-wall frame; window-view.ts renders the 3D view into its rect.

const windowEl    = document.getElementById('window-view') as HTMLDivElement;
const windowLabel = windowEl.querySelector('.window-label') as HTMLDivElement;

function setWindowSide(side: ViewSeat | null) {
  windowSide = side;
  if (!side && windowFull) { setWindowFull(false); return; }
  windowEl.classList.toggle('cockpit', side === 'COCKPIT');
  if (side === 'COCKPIT') windowLabel.textContent = 'cockpit · [W]';
  else if (side) windowLabel.textContent = `${side.toLowerCase()} window (${SEAT_LETTERS[side]}) · [W]`;
  if (side) windowLabel.textContent += windowFull ? ' · [F]/Esc exit full screen' : ' · [F] full screen';
  invalidate();
  refreshToolbar();
}

function setWindowFull(on: boolean) {
  windowFull = on;
  windowEl.classList.toggle('full', on);
  if (on && windowSide === null) windowSide = 'COCKPIT';
  if (!on && windowSide === null) { refreshToolbar(); return; }
  setWindowSide(windowSide);   // refresh label, classes, HUD, redraw
}

// Is the full-screen view actually covering the globe right now?
const fullViewShown = () => windowFull && windowSide !== null && flight !== null && currentSample !== null;

// Returns true while the window view is still easing toward its target.
function renderWindowView(): boolean {
  const show = windowSide !== null && flight !== null && currentSample !== null;
  windowEl.classList.toggle('visible', show);
  if (!show) return false;
  const rect = windowEl.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) return false;
  const cs = currentSample!;
  const moonDir = topocentricMoonDir(moonVecER(cs.utcMs), cs.pos, cs.altKm);
  return windowView.render(cs, windowSide!, rect, [currentRoute, plane.group], moonDir);
}

// Seat advice click: jump to that sunrise/sunset (paused) and look out the
// window the sun is on. The shade line passes t = null: just switch window.
onAdvicePick((t, side) => {
  if (!flight) return;
  if (t !== null) {
    progress = t;
    playing = false;
    updatePlayBtn();
    scrubEl.value = String(Math.round(progress * 1000));
  }
  setWindowSide(side);
});

// ─── Collapsible panels ──────────────────────────────────────────────────────
// Two panels — route (bottom-left; on a phone the dock + sheet at the bottom)
// and recap (top-right; on a phone a sheet above the dock) — collapse via a
// `.collapsed` class. What is open follows the app's state, not the screen:
//   - no flight yet: the route form is open (on a compact screen: nothing);
//   - a flight starts: the form folds into its "JFK → HND ✎" summary and the
//     recap opens on its seat advice (on a compact screen it stays shut —
//     the dock's "☀ Advice" tab opens it).
// On a compact screen (narrow, or too short for two panels) opening one
// panel closes the other, so they never overlap.
// Functions only (no module-level state): showStatus() may call setPanelOpen
// during start-up, before this section has run.
const isCompact = () => window.matchMedia('(max-width: 759px), (max-height: 519px)').matches;
const recapPanel = () => document.getElementById('recap') as HTMLDivElement;

function setPanelOpen(panel: HTMLElement, open: boolean) {
  panel.classList.toggle('collapsed', !open);
  if (open && isCompact()) {
    for (const p of document.querySelectorAll<HTMLElement>('.panel')) if (p !== panel) p.classList.add('collapsed');
  }
  document.getElementById('recap-tab')?.classList.toggle('active', !recapPanel().classList.contains('collapsed'));
  invalidate();
}

function onFlightStarted() {
  document.body.classList.add('has-flight');
  refreshCenterBtn();
  setPanelOpen(form, false);
}

for (const toggle of document.querySelectorAll<HTMLElement>('.panel-toggle')) {
  toggle.addEventListener('click', () => {
    const panel = toggle.closest('.panel') as HTMLElement;
    setPanelOpen(panel, panel.classList.contains('collapsed'));
  });
}
// Phone dock tab for the recap sheet (its own toggle is hidden there).
document.getElementById('recap-tab')!.addEventListener('click', () => {
  const r = recapPanel();
  setPanelOpen(r, r.classList.contains('collapsed'));
});

if (isCompact()) {
  for (const p of document.querySelectorAll<HTMLElement>('.panel')) p.classList.add('collapsed');
}

// The phone layout stacks the recap sheet and the window view above the dock:
// keep --dock-h equal to the bar's height (it grows when the scrubber wraps).
{
  const bar = form.querySelector('.panel-bar') as HTMLElement;
  const sync = () =>
    document.documentElement.style.setProperty('--dock-h', `${Math.ceil(bar.getBoundingClientRect().height)}px`);
  // (No invalidate() here: this first runs before the render loop's state
  // exists; the observer's callbacks come after a layout change, and any
  // later change also triggers the user-input invalidation.)
  new ResizeObserver(sync).observe(bar);
  sync();
}

// ─── Resize & pixel density ──────────────────────────────────────────────────

function applyRendererSize() {
  routeLineMat.resolution.set(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  invalidate();
}
window.addEventListener('resize', applyRendererSize);

// Dragging the window to a screen with a different devicePixelRatio fires no
// resize event (CSS size is unchanged). A resolution media query matching the
// *current* DPR flips when it changes; re-arm it for the new value each time.
function watchPixelRatio() {
  const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
  mq.addEventListener('change', () => { applyRendererSize(); watchPixelRatio(); }, { once: true });
}
watchPixelRatio();

// ─── Render on demand ────────────────────────────────────────────────────────
// The loop still ticks every animation frame, but only renders when something
// can have changed: playback, the idle spin, camera damping, the window view
// easing, or an explicit invalidate(). With a paused flight and no input the
// GPU sits idle. Rather than sprinkling invalidate() over every handler, any
// user input on the page invalidates (handlers run before the next frame), and
// so does every finished texture load (startup maps, live satellite).

// (needsRender / invalidate() are declared at the top of the file: start-up
// code — route loading, panel state — may call invalidate() before this.)

for (const type of ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'keydown', 'input', 'click', 'touchmove']) {
  window.addEventListener(type, invalidate, { capture: true, passive: true });
}
THREE.DefaultLoadingManager.onProgress = invalidate;
THREE.DefaultLoadingManager.onLoad = invalidate;

// ─── Animation loop ──────────────────────────────────────────────────────────

const clock = new THREE.Clock();

function animate() {
  requestAnimationFrame(animate);

  const dt = clock.getDelta();
  let dirty = needsRender;
  needsRender = false;

  if (flight) {
    if (playing) {
      progress = Math.min(1, progress + dt / PLAY_WALL_SECONDS);
      scrubEl.value = String(Math.round(progress * 1000));
      if (progress >= 1) { playing = false; updatePlayBtn(); }
      // Clouds drift subtly during playback for visual life (frozen when
      // paused, so a paused scene is truly static).
      clouds.rotateY(dt * 0.01);
      dirty = true;
    }
    updateFlightFrame(progress);
  } else if (controlMode === 'orbit') {
    // Idle: slow Earth spin, fixed sun from Phase 1.
    // Suspended in 'globe' mode so user drags aren't fought by the spin.
    // rotateY (local axis) — NOT rotation.y += …: with the 23.4° tilt on
    // rotation.z, the default XYZ Euler order would spin around *world* Y and
    // make the pole precess in a cone instead of spinning around itself.
    earth.rotateY(dt * 0.05);
    clouds.rotateY(dt * 0.065);
    dirty = true;
  }

  // update() returns true while the camera is still moving (incl. damping).
  if (controls.update()) dirty = true;
  if (!dirty) return;

  terminator.setSunPosition(sun.position);
  atmosphere.setSunPosition(sun.position);
  plane.fitToScreen(camera, window.innerHeight);   // constant on-screen size
  // The full-screen view covers the whole canvas: skip the globe render.
  if (!fullViewShown()) renderer.render(scene, camera);
  if (renderWindowView()) needsRender = true;
  placePlaneLabel();
}

// Keep the live readout next to the plane, clear of whatever panel is open.
const LABEL_OBSTACLES = [
  '#toolbar', '#route-form', '#recap > .panel-toggle', '#recap .sun-viz',
  '#recap:not(.collapsed) .panel-body', '#window-view.visible', '.popover.open',
];
function placePlaneLabel() {
  if (!flight || !currentSample || fullViewShown()) { planeLabel.hide(); return; }
  const obstacles: DOMRect[] = [];
  for (const sel of LABEL_OBSTACLES) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) obstacles.push(r);
  }
  plane.group.getWorldPosition(planeWorld);
  planeLabel.place(camera, planeWorld, EARTH_RADIUS, obstacles);
}

animate();
