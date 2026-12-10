import { TIER, XBOX } from './device-tier.js';
import * as THREE from 'three/webgpu';
import { buildRoadNetwork, CROSSWALK } from './road-network.js';
import { planClosures } from './road-work.js';
import { log } from '../lamp-game.js';
import { createPedestrianSystem } from './pedestrian-system.js';
import { vehicleContact, resolveVehicleContact, sweptVehicleContact } from './vehicle-physics.js';
import { SIGNAL_TIMING, signalPhase, leftArrow, pedSignal } from './city-config.js';
import { cityUniforms, createContactShadowMaterial, createCarFlareMaterial } from './tsl-materials.js';
import { HEADLIGHTS, createVehicleHeadlight, placeVehicleHeadlight } from './vehicle-lights.js';
import {
  BODY_SPECS,
  buildCarGeometry,
  buildCarProxyGeometry,
  buildSteerableWheelGeo,
  createCarWheelMaterial,
  createLoftedCarMaterial,
  carStyleCode,
  annArborCar,
  buildLightbarGeometry,
  createLightbarMaterial
} from './cars.js';
import {
  BUS_SPEC,
  BUS_PAINT,
  buildLoftedBusBodyGeometry,
  buildBusSignGeometry,
  buildBusWheelGeo,
  createBusWheelMaterial,
  createLoftedBusMaterial
} from './bus.js';
import { groundHeight, groundTilt, deckTop, groundNear, streetDeckTop, OVERPASS_STREETS, groundUnderStreets, riverDepth } from './terrain.js';
import { bowlSurface, carSurface } from './stadium-shape.js';
import { polygonBoxOverlaps } from './building-collision.js';
import { MOTO_SPECS, HELMET_OF, HELMET_PAINTS, buildMotoGeometry, buildHelmetGeometry, createMotoMaterial, motoRiderPose } from './motorcycles.js';
import { PersonCrowd, PersonRig, PEDESTRIAN_DIVE_DURATION } from './pedestrians.js';
import { speedLimitAt } from './speed-limits.js';
import { corridorsOf } from './safety-corridors.js';
import { createWanted, KINDS } from './wanted.js';
import { createPoliceHeli } from './police-heli.js';
import { loadTheRide, createSchedule, createStopSigns, fetchTheRideLive } from './theride.js';
import { createTrailRides } from './b2b-riders.js';
import { b2bTop } from './b2b-trail.js';
import { decoOf, createCarDecor } from './holidays.js';
import { rackOf, bikeHexOf, createCarBikes } from './car-bikes.js';
import { TRACTOR, TRAILERS, PICKUP_HITCH, towStep, towStraight, createRigDrawer, paintFor, rgbOf, ROLLBACK, rollbackTop } from './trailers.js';
import { findMidblockCrossings, pressMid, midState, jayCrossing, dropJays } from './midblock-crossings.js';

// Cars and buses follow the road graph, obey signals, yield at crossings and react to collisions.
// Vehicles replenish around the player; pedestrian-system.js manages the nearby walking population.

// Ann Arbor: a quiet college town, not Manhattan; fewer on a phone (device-tier.js)
const NUM_CARS = Math.round(70 * TIER.traffic);
// Lamp: the cars kept for the freeways (US-23, I-94, M-14), out only on one near the player, so a freeway is busy
// without taking the town's cars off its streets (fewer on a phone, the Xbox or the slow tier); beyond the near cars'
// reach the far fleet fills it (createHighwayTraffic, freewayLanes)
const NUM_FREEWAY = Math.round(28 * TIER.traffic);
// Lamp: and one more car slot, outside traffic's share: the cruiser watching a safety corridor's speed (speedTrap),
// then the freeway's
// Lamp: and three more, kept off the road for the police when they want more cruisers after the player than are out
// on patrol (traffic.js pursuit)
const NUM_RESERVE = 5;
const CAR_SLOTS = NUM_CARS + 1 + NUM_FREEWAY + NUM_RESERVE;
const NUM_BUSES = Math.round(16 * Math.max(0.75, TIER.traffic)); // Lamp: TheRide's buses on the road near the player, as the timetable has them (theride.js)

// Intelligent Driver Model: max acceleration, comfortable braking, time headway, standstill gap; the sideways
// acceleration drivers accept in bends, which sets how fast they take each turn or lane shift; and how hard they brake
// in an emergency. At the wheel (see steer): the sideways acceleration the tyres grip up to, how far the front wheels
// turn (radians), and how fast the driver turns them at speed (rad/s, ~250°/s at the steering wheel; up to three times
// as fast at walking pace, 2.5 times as fast in a panic).
const CAR_DRIVER = { a: 2.0, b: 3.0, T: 1.2, s0: 2.0, aLat: 3.5, bMax: 8, grip: 8, lock: 0.6, steerRate: 0.3 };
const BUS_DRIVER = { a: 1.1, b: 2.5, T: 1.5, s0: 2.5, aLat: 2.0, bMax: 6, grip: 5, lock: 0.9, steerRate: 0.3 };
// Lamp: a semi's driver (slow to pull away with 80,000 lb behind, a long gap kept, gentle in bends) and a pickup towing's
const TRUCK_DRIVER = { a: 0.75, b: 2.2, T: 1.8, s0: 3.5, aLat: 1.6, bMax: 5.5, grip: 5, lock: 0.7, steerRate: 0.3 };
const TOW_DRIVER = { a: 1.4, b: 2.6, T: 1.5, s0: 2.5, aLat: 2.4, bMax: 7, grip: 7, lock: 0.6, steerRate: 0.3 };
// Lamp: how far a tow vehicle's trailer reaches behind its own back end (spacing: `tail`), the tow vehicle's hitch from
// its middle, and how far its trailer's axle may run off the path its tow vehicle drove (it cuts in on a turn, but a
// driver swings wide enough that it never crosses the corner's curb by much)
const tailOf = (kind, trailer) => (kind === 'semi' ? -TRACTOR.kingpin : -PICKUP_HITCH) - TRAILERS[trailer].rear - CAR_KINDS[kind].half;
const OFFTRACK = { semi: 1.1, pickup: 0.6 };
// Lamp: how busy each street class is, from the freeway and main roads (busiest) to residential streets and alleys
const CLASS_TRAFFIC = [1, 1, 0.8, 0.55, 0.22, 0.5, 0.08];
const LOOKAHEAD = 70; // metres a driver looks ahead for vehicles, stop lines and signals
// Dodging the player (see react): seconds ahead a driver sees a collision coming, the clearance it wants (m), how long
// it keeps up its manoeuvre after the danger has passed (s), the time step it judges the player's course at (s), how
// far across it will swerve at once (m), how much nearer the other way out must be to change its mind (m), the fastest
// it expects the player to keep turning (rad/s), and how hard it brakes while swerving round a player coming at it (m/s²:
// more takes the speed it steers with)
const AVOID_NOTICE = 2.2;
const AVOID_MARGIN = 0.5;
const AVOID_HOLD = 1.0;
const AVOID_STEP = 0.1;
const AVOID_REACH = 3.6;
const AVOID_SWITCH = 1.0;
const AVOID_TURN = 1.2;
const AVOID_BRAKE = 1.5;
// Crashes: the change of velocity (m/s) beyond which a hit driver stops and gathers itself, hazards on, for 4 to 7 s
// (less is a nudge it drives on from); and the tires' grip stopping a car shoved sideways (m/s²) or spun (rad/s²)
const CRASH_SPEED = 2;
const SLIDE_FRICTION = 7.5;
const SPIN_FRICTION = 6;
const SHOVE_REACH = 6; // m: the furthest a knock carries a vehicle off its path

// Car body kinds (BODY_SPECS keys) in street & highway traffic: half-length for spacing, half-width & axle for the
// path, collision half-length & mass, and the engine voice (audio-sources.js)
const CAR_KINDS = {
  taxi: { half: 2.25, halfWidth: 0.86, axle: 1.38, halfL: 2.18, mass: 1600, engine: 'sedan' },
  sedan: { half: 2.25, halfWidth: 0.86, axle: 1.38, halfL: 2.18, mass: 1600, engine: 'sedan' },
  suv: { half: 2.3, halfWidth: 0.92, axle: 1.4, halfL: 2.22, mass: 2100, engine: 'suv' },
  minivan: { half: 2.6, halfWidth: 0.92, axle: 1.52, halfL: 2.52, mass: 2000, engine: 'sedan' },
  pickup: { half: 2.86, halfWidth: 0.96, axle: 1.92, halfL: 2.78, mass: 2400, engine: 'suv' },
  van: { half: 2.96, halfWidth: 0.95, axle: 1.8, halfL: 2.88, mass: 2700, engine: 'suv' },
  sports: { half: 2.25, halfWidth: 0.9, axle: 1.36, halfL: 2.18, mass: 1450, engine: 'sedan' },
  // the rare ones (cars.js): the muscle coupe's big V8 heard deep, as the SUVs' are
  muscle: { half: 2.42, halfWidth: 0.93, axle: 1.42, halfL: 2.4, mass: 1600, engine: 'suv' },
  supercar: { half: 2.28, halfWidth: 0.98, axle: 1.33, halfL: 2.27, mass: 1500, engine: 'sedan' },
  roadster: { half: 2.0, halfWidth: 0.86, axle: 1.18, halfL: 1.98, mass: 1050, engine: 'sedan' },
  coupe: { half: 2.12, halfWidth: 0.9, axle: 1.32, halfL: 2.12, mass: 1450, engine: 'sedan' },
  gt: { half: 2.47, halfWidth: 0.96, axle: 1.5, halfL: 2.45, mass: 1800, engine: 'suv' },
  // the electric cars (cars.js): their tyres heard, no engine's note
  evsedan: { half: 2.25, halfWidth: 0.92, axle: 1.4, halfL: 2.2, mass: 1850, engine: 'electric' },
  evhatch: { half: 2.33, halfWidth: 0.94, axle: 1.5, halfL: 2.26, mass: 2100, engine: 'electric' },
  evsuv: { half: 2.3, halfWidth: 0.94, axle: 1.5, halfL: 2.22, mass: 2700, engine: 'electric' },
  evpickup: { half: 2.72, halfWidth: 0.96, axle: 1.72, halfL: 2.64, mass: 3000, engine: 'electric' },
  wedgetruck: { half: 2.86, halfWidth: 1.0, axle: 1.92, halfL: 2.8, mass: 3100, engine: 'electric' },
  // Lamp: a semi's tractor (trailers.js), its trailer behind it (`tail`, `trailer`): the trucks' diesel
  semi: { half: 3.5, halfWidth: 1.28, axle: 2.48, halfL: 3.5, mass: 23000, engine: 'truck', rig: true },
  // Lamp: a rollback, its bed tilted down behind it (trailers.js): a ramp on the move
  rollback: { half: 5.75, halfWidth: 1.25, axle: 2.6, halfL: 5.75, mass: 11500, engine: 'truck', rig: true },
  // motorcycles (motorcycles.js), in town traffic only
  ...Object.fromEntries(Object.values(MOTO_SPECS).map((m) =>
    [m.name, { half: m.half, halfWidth: m.halfWidth, axle: m.axle, halfL: m.halfL, mass: m.mass, engine: m.quiet ? 'cyclist' : 'moto', moto: true, curb: !!m.quiet }]))
};
// A car kind's shape: a car's body or a motorcycle
const specOf = (kind) => BODY_SPECS[kind] || MOTO_SPECS[kind] || (kind === 'semi' ? TRACTOR : kind === 'rollback' ? ROLLBACK : undefined);
const MOTO_KINDS = Object.keys(MOTO_SPECS).filter((k) => !MOTO_SPECS[k].quiet);
// bicycles, e-scooters and hoverboards: at the curb side of the lane, where cars pass them
const CURB_KINDS = Object.keys(MOTO_SPECS).filter((k) => MOTO_SPECS[k].quiet);
const CURB_OFFSET = 1.2;

// Retire distant actors even when looking their way: keeping them indefinitely starves upcoming streets.
// Replacements may enter the far view, but nearby visible roads and sidewalks are protected from pop-in.
const VEHICLE_RADIUS = 380;
const NEAR_RADIUS = 350;
const VEHICLE_SPAWN_DISTANCE = 250;

// Lamp: the buses' amber LED destination signs, a row of the atlas for each bus, written when it takes a trip: the
// route's number and where it's going, as TheRide's signs show them
const SIGN_ROWS = 16;
function createBusDestinationTexture() {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 64 * SIGN_ROWS;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#090b10';
  ctx.fillRect(0, 0, c.width, c.height);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 16;
  tex.write = (row, route, dest) => {
    const y0 = row * 64;
    ctx.fillStyle = '#090b10';
    ctx.fillRect(0, y0, 512, 64);
    ctx.fillStyle = '#ffb21c';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.font = '900 34px Inter, Arial, sans-serif';
    ctx.fillText(route, 52, y0 + 33);
    ctx.textAlign = 'left';
    let size = 26;
    const text = dest.toUpperCase();
    do ctx.font = `800 ${size}px JetBrains Mono, monospace`;
    while (ctx.measureText(text).width > 400 && --size > 13);
    ctx.fillText(text, 102, y0 + 33, 404);
    tex.needsUpdate = true;
  };
  return tex;
}

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

function createTrafficSystem(scene, sidewalks, obstacles, signalIntersections, cityClosures = null) {
  const group = new THREE.Group();
  group.name = 'TrafficAndPedestrians';
  let collisionListener = null;
  const collisionEvent = { a: null, b: null, kind: 'vehicle', x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0, speed: 0 };

  let playerStruck = null;
  // (Lamp: told of a car hitting one of the traffic's hard: main.js wrecks it)
  let hardHit = null;
  function setHardHitListener(listener) { hardHit = typeof listener === 'function' ? listener : null; }
  // (and of a boat knocked off a rig's trailer: main.js sets it down)
  let boatOff = null;
  function setBoatOffListener(listener) { boatOff = typeof listener === 'function' ? listener : null; }
  // (a car has to hit the player's bike harder than someone on foot to throw them: about 12 mph, not 8)
  const CYCLIST_STRUCK = 5.5;
  function setPlayerStruckListener(listener) { playerStruck = listener; }
  function setCollisionListener(listener) {
    collisionListener = typeof listener === 'function' ? listener : null;
  }

  // Synchronous notification: listeners must copy any fields they retain. Normal points from b toward a.
  function reportCollision(a, b, x, y, z, nx, nz, speed) {
    if (player.entity && (a === player.entity || b === player.entity)) {
      const other = a === player.entity ? b : a;
      // hitting a cruiser itself, at any speed worth the name, brings that very car after them
      if (other?.cruiser && speed > 1.5) { if (!other.chase) rammedCop = other; offence('cop', null, 0, true); }
      else if (speed > 6 && player.mode === 'car' && Math.hypot(player.vx, player.vz) > 5) offence('crash'); // (not just run into)
    }
    if (!collisionListener || speed <= 0.5) return;
    collisionEvent.a = a; collisionEvent.b = b;
    collisionEvent.x = x; collisionEvent.y = y; collisionEvent.z = z;
    collisionEvent.nx = nx; collisionEvent.nz = nz; collisionEvent.speed = speed;
    collisionListener(collisionEvent);
  }

  const dummy = new THREE.Object3D();
  const zero = new THREE.Matrix4().makeScale(0, 0, 0);
  const unitPlane = new THREE.PlaneGeometry(1, 1);
  unitPlane.rotateX(-Math.PI * 0.5);
  const contactShadowMat = createContactShadowMaterial();

  // =========================================================================
  // 0. ROAD NETWORK
  // =========================================================================
  const network = buildRoadNetwork(sidewalks, obstacles, signalIntersections);
  log(`[traffic] ${network.roundaboutMoves} moves round the roundabouts' islands`);
  const { nodes, edges, connector, curvePoint } = network;
  // Lamp: blocks shut for road work (road-work.js): nobody turns into one or starts on one
  const closures = planClosures(edges, cityClosures);

  // Sides of an intersection (road-network.js step 9): a grid intersection's are 0 east, 1 west, 2 south, 3 north;
  // centreline junctions number their arms from 4. Where lane i of edge e meets a crosswalk, measured along the
  // crosswalk: along its road's lateral axis (x across north-south roads, z across east-west ones)
  const laneCoord = (e, i) => (e.sx + e.rx * e.lanes[i]) * e.clx + (e.sz + e.rz * e.lanes[i]) * e.clz;

  for (const n of nodes) {
    n.box = new Array(n.groupCount).fill(0); // vehicles crossing it from each road (group: on the grid avenue 0, street 1)
    n.crossing = new Array(n.sideCount).fill(0); // vehicles crossing (or about to cross) the crosswalk on each side
    n.approach = new Array(n.sideCount).fill(null); // the edge arriving over each side's crosswalk
    n.road = new Array(n.sideCount).fill(null); // an edge arriving or leaving over each side's crosswalk: the road it spans
  }
  for (const e of edges) {
    e.occ = e.lanes.map(() => []); // vehicles in each lane, sorted by position
    // e.inSide / e.outSide: the crosswalks crossed on the way into e.to / out of e.from; e.axisIndex: its group at e.to;
    // e.opposite: the oncoming edge of its road there (road-network.js)
    e.to.approach[e.inSide] = e;
    e.to.road[e.inSide] = e.from.road[e.outSide] = e;
    e.through = 0; // vehicles from e crossing e.to straight on or to the right
    e.lefts = 0; // and to the left
  }
  // Is the intersection box held by vehicles of any road but group g's?
  const boxBusy = (n, g) => {
    for (let k = 0; k < n.box.length; k++) if (k !== g && n.box[k] > 0) return true;
    return false;
  };

  // =========================================================================
  // 1. 3D LOFTED NYC YELLOW TAXIS, SEDANS, SUVS & NYPD CRUISERS (200 VEHICLES)
  // =========================================================================
  function createVehicle(bus, half, halfWidth, axle, driver, v0) {
    return {
      bus, half, halfWidth, axle, driver, v0,
      edge: null, lane: 0, s: 0, speed: 0, acc: 0, gap: Infinity, leaderSpeed: 0,
      move: null, out: 0, conn: null, cs: 0, trail: null, commit: null, claimed: false, yielding: false, yieldAt: 0,
      wait: 0, laneTimer: Math.random() * 0.5,
      dl: 0, dlv: 0, blink: 0, blinkPhase: Math.random() * 0.8,
      evade: 0, evadeSide: 0, alarm: 0, panic: false, panicAcc: 0, lastDanger: -Infinity, warning: false, shaken: 0, reaction: 0.6 + Math.random() * 0.4, bold: Math.random() < 1 / 7,
      x: 0, z: 0, prevX: 0, prevZ: 0, tx: 0, tz: 1, nose: 0, yaw: 0, yawRate: 0, steer: 0, delta: 0,
      pitch: 0, roll: 0, pitchVel: 0, rollVel: 0, vx: 0, vz: 0, yawOffset: 0, yawVel: 0, impactTime: 0,
      pAhead: Infinity, pRight: 0, pSpeed: 0, wheelSpin: Math.random() * Math.PI * 2
    };
  }

  // Every body kind shares one 3D wheel model, instanced separately and scaled to the kind's wheel radius
  const carWheelLeftGeo = buildSteerableWheelGeo(BODY_SPECS.sedan, -1);
  const carWheelRightGeo = buildSteerableWheelGeo(BODY_SPECS.sedan, 1);
  const carWheelStyles = new THREE.InstancedBufferAttribute(new Float32Array(CAR_SLOTS * 2), 1);
  carWheelLeftGeo.setAttribute('wheelStyle', carWheelStyles);
  carWheelRightGeo.setAttribute('wheelStyle', carWheelStyles);
  const carWheelMat = createCarWheelMaterial({ instanced: true });

  // Ann Arbor's police cruisers: white, the blue stripe and lettering on the doors
  const policeWhite = new THREE.Color(0xf6f9fc);
  const policeBlack = new THREE.Color(0x0b0c0f);
  const policeNavy = new THREE.Color(0x131c3a);
  // Of every 20 cars: 6 sedans (hybrids, compacts, the odd old wagon), 5 SUVs and crossovers (wagons, small crossovers,
  // CR-Vs), 2 minivans, 3 pickups and a van; no cabs. Every 20th sedan is a sports car. Colours in annArborCar().
  // Lamp: and electric ones, Ann Arbor having plenty: of every 20, two electric sedans, an electric hatchback and, now and
  // then, a wedge truck (every 6th of the sedans' slots), the electric SUV (every 8th SUV) and pickup (every 8th pickup)
  const FLEET_MIX = ['sedan', 'evsedan', 'van', 'sedan', 'suv', 'sedan', 'evhatch', 'minivan', 'suv', 'pickup',
    'sedan', 'pickup', 'suv', 'pickup', 'suv', 'evsedan', 'minivan', 'sedan', 'suv', 'sedan'];

  const cars = [];
  const counts = Object.fromEntries(Object.keys(CAR_KINDS).map((kind) => [kind, 0]));
  const policeCounts = { sedan: 0, suv: 0 };

  // (the police and two-wheelers take their slots first; the cars are dealt the mix in turn over the slots left, and a
  // rare kind is one in so many of its base kind's own cars, so every kind turns up and the shares hold on a phone's
  // few cars as on a full fleet)
  let carSlot = 0;
  const baseCount = {};
  for (let i = 0; i < CAR_SLOTS; i++) {
    const trap = i === NUM_CARS;
    const reserve = i >= NUM_CARS + 1 + NUM_FREEWAY;
    const freewayCar = i > NUM_CARS && !reserve; // (Lamp: no cruiser, bike or scooter among the freeway's, now and then a motorbike)
    const isPolice = !freewayCar && (trap || reserve || (i % 50) === 6 || (i % 100) === 56);
    // about one in ten is a motorcycle, of each kind in turn; one in ten rides at the curb, and one in twenty more is
    // an e-bike, the commonest of those in Ann Arbor
    const extraEbike = !isPolice && !freewayCar && i % 20 === 11;
    const curb = !isPolice && !freewayCar && (i % 10 === 7 || extraEbike);
    const moto = curb || (!isPolice && (freewayCar ? i % 14 === 5 : i % 10 === 3));
    let bodyType;
    // Lamp: semis: one in 35 of the town's cars (on the main roads only: spawnVehicle, chooseMove), one in five of the
    // freeways'
    const semi = !isPolice && !moto && (freewayCar ? i % 5 === 2 : i % 35 === 17);
    // Lamp: and a rollback, its bed tilted down: one in 40 of the town's (on the main roads too), one in 9 of the freeways'
    const rollback = !isPolice && !moto && !semi && (freewayCar ? i % 9 === 4 : i % 40 === 29);
    // Lamp: AAPD's patrol cars are police utility SUVs in dark navy (and an electric one, black and
    // white): every cruiser an SUV
    if (isPolice) bodyType = 'suv';
    else if (semi) bodyType = 'semi';
    else if (rollback) bodyType = 'rollback';
    else if (extraEbike) bodyType = 'ebike';
    else if (curb) bodyType = CURB_KINDS[Math.floor(i / 10) % CURB_KINDS.length];
    else if (moto) bodyType = MOTO_KINDS[Math.floor(i / 10) % MOTO_KINDS.length];
    else {
      const slot = carSlot++;
      bodyType = FLEET_MIX[slot % FLEET_MIX.length];
      const k = baseCount[bodyType] = (baseCount[bodyType] ?? -1) + 1;
      // the rare ones, met now and then: one car in 10 of the town's (a fleet of a hundred or so has two or three of each),
      // a muscle coupe, a roadster, a supercar and a grand tourer by turns; and of the sedans, one in 20 a sports car and
      // one in 7 a hot hatch
      if (slot % 10 === 5) bodyType = ['muscle', 'roadster', 'supercar', 'gt'][Math.floor(slot / 10) % 4];
      else if (bodyType === 'sedan' && k % 20 === 9) bodyType = 'sports';
      else if (bodyType === 'sedan' && k % 7 === 3) bodyType = 'coupe';
      else if (bodyType === 'evsedan' && k % 6 === 4) bodyType = 'wedgetruck';
      else if (bodyType === 'suv' && k % 8 === 3) bodyType = 'evsuv';
      else if (bodyType === 'pickup' && k % 8 === 2) bodyType = 'evpickup';
    }

    // Lamp: the first van is an ambulance, plain white with a red band, no names (ambulanceRuns)
    const ambulance = bodyType === 'van' && counts.van === 0;
    let col;
    let style;
    if (ambulance) {
      col = policeWhite;
      style = carStyleCode({ livery: 5, metallic: 0, trim: 2, wheel: 3, plate: i });
    } else if (bodyType === 'semi') {
      col = new THREE.Color(paintFor('tractor', i * 3 + 1));
      style = 0;
    } else if (bodyType === 'rollback') {
      col = new THREE.Color(['#e9e9e4', '#a31d1b', '#1d3566', '#e0a815', '#1b1c1e'][(i * 3) % 5]);
      style = 0;
    } else if (moto) {
      const paints = MOTO_SPECS[bodyType].paints;
      col = new THREE.Color(paints[(i * 7 + 3) % paints.length]);
      style = 0;
    } else if (isPolice) {
      // (one of them AAPD's electric patrol car, black with white doors: livery 6, and an electric motor's sound)
      const electric = !trap && (i % 100) === 56;
      col = electric ? policeBlack : policeNavy;
      style = carStyleCode({ livery: electric ? 6 : 1, metallic: 1, trim: 2, wheel: 3, plate: i });
      policeCounts[bodyType]++;
    } else {
      const look = annArborCar(bodyType, counts[bodyType] * 7 + i);
      col = new THREE.Color(look.hex);
      // U-M's blue vans and pickups carry the university fleet's maize badge
      style = look.hex === 0x00274c ? (look.style & ~7) + 2 : look.style;
    }
    counts[bodyType]++;

    const kind = CAR_KINDS[bodyType];
    // Lamp: every fourth pickup tows: a boat, or an enclosed cargo trailer; a semi pulls a box trailer, one in four a
    // flatbed of lumber
    const trailer = bodyType === 'semi' ? (i % 4 === 1 ? 'flatbed' : 'van')
      : bodyType === 'pickup' && counts.pickup % 4 === 1 ? (counts.pickup % 8 === 1 ? 'boat' : 'cargo') : null;
    const truck = bodyType === 'semi' || bodyType === 'rollback';
    const car = createVehicle(false, kind.half, kind.halfWidth, kind.axle, truck ? TRUCK_DRIVER : trailer ? TOW_DRIVER : CAR_DRIVER,
      (truck ? 9 : trailer ? 9.5 : 10) + (i % 5) * 0.9);
    if (bodyType === 'rollback') car.big = true;
    if (trailer) {
      car.trailer = trailer;
      car.tail = tailOf(bodyType, trailer);
      car.tr = { yaw: 0, ax: 0, az: 0, hx: 0, hz: 0 };
      car.trailerPaint = rgbOf(paintFor(trailer, i * 5 + 2));
      car.big = bodyType === 'semi';
    }
    // paint as float32 values, so renderCar() can tell whether an instance slot's paint changes by comparing
    const paint = [Math.fround(col.r), Math.fround(col.g), Math.fround(col.b)];
    // Lamp: a cruiser (`cruiser`) mostly drives as everyone does, its bar dark; now and then it goes on a call for a
    // minute or two (`isPolice`: lights and siren, through the reds), a few minutes apart (policeCalls)
    Object.assign(car, { isPolice: false, cruiser: isPolice, nextCall: isPolice ? 60 + Math.random() * 240 : 0, callUntil: 0,
      trap, reserve, ambulance, nextRun: ambulance ? 90 + Math.random() * 180 : 0, pullUntil: 0, pullOff: 0, rank: 0,
      bodyType, paint, style, halfL: kind.halfL, mass: kind.mass, engine: kind.engine, moto, curb, freewayCar, fwRank: 0,
      deco: isPolice || ambulance || moto || curb ? 0 : decoOf(bodyType, (i * 0.618034 + 0.37) % 1),
      // (a bike on a roof rack or a hitch rack behind: car-bikes.js)
      rack: isPolice || ambulance || moto || curb ? 0 : rackOf(bodyType, (i * 0.414214 + 0.11) % 1), bikeHex: bikeHexOf((i * 0.7548 + 0.2) % 1), bike: true });
    if (isPolice && (style & 7) === 6) car.engine = 'electric';
    if (curb) car.curbSpeed = MOTO_SPECS[bodyType].curbSpeed * (0.85 + (i % 7) * 0.05);
    cars.push(car);
  }
  // Lamp: and the bikes out on the Border to Border Trail (b2b-riders.js): bicycles and every fourth an e-bike, riders
  // like any others', riding the trail rather than a street (`ride`; their `edge` is TRAIL_EDGE while they're out)
  const trailRides = createTrailRides();
  const TRAIL_EDGE = { trail: true, len: Infinity, lanes: [0], occ: [[]], to: {}, from: {}, axisIndex: 0, moves: [] }; // (no lights, no turns: audio-sources.js reads its `to`)
  const STRAIGHT_ON = { turn: 'S' };
  for (let i = 0; i < trailRides.count; i++) {
    const bodyType = i % 4 === 3 ? 'ebike' : 'bicycle', kind = CAR_KINDS[bodyType], paints = MOTO_SPECS[bodyType].paints;
    const col = new THREE.Color(paints[(i * 5 + 2) % paints.length]);
    const bike = createVehicle(false, kind.half, kind.halfWidth, kind.axle, CAR_DRIVER, 5);
    Object.assign(bike, { isPolice: false, cruiser: false, nextCall: 0, callUntil: 0, trap: false, ambulance: false, nextRun: 0,
      pullUntil: 0, pullOff: 0, rank: -1, bodyType, paint: [Math.fround(col.r), Math.fround(col.g), Math.fround(col.b)], style: 0,
      halfL: kind.halfL, mass: kind.mass, engine: kind.engine, moto: true, curb: true, onTrail: true, ride: null, move: STRAIGHT_ON });
    counts[bodyType]++;
    cars.push(bike);
  }
  // Lamp: which cars are out at the hour (setTrafficShare): the cruisers and the ambulance always, the rest in a fixed
  // shuffled order, so the kinds keep their shares as the streets empty
  {
    const key = new Map(cars.map((c) => [c, c.cruiser || c.ambulance ? -1 : Math.random()]));
    const order = cars.filter((c) => !c.trap && !c.reserve && !c.onTrail && !c.freewayCar).sort((a, b) => key.get(a) - key.get(b));
    order.forEach((c, k) => { c.rank = k; });
    cars.filter((c) => c.freewayCar).sort((a, b) => key.get(a) - key.get(b)).forEach((c, k) => { c.fwRank = k; });
  }

  // Per body kind: the full model (with separately instanced spinning wheels near the camera) and, beyond
  // CAR_PROXY_DISTANCE, the ~250-triangle stand-in, plus the contact shadow's footprint (width, length, centre z).
  // Instance slots are handed out every frame to the cars the camera can see (or whose shadow it may see), see
  // renderCar(). Per-instance paint & lamp / livery state the car material reads: brake lights, left (+x) & right (-x)
  // turn signals, livery (1 = NYPD).
  const bodies = {};
  for (const kind of Object.keys(CAR_KINDS)) {
    if (CAR_KINDS[kind].rig) continue; // (Lamp: the semis' tractors are drawn by rigDrawer, below)
    const n = Math.max(1, counts[kind]);
    if (CAR_KINDS[kind].moto) {
      const spec = MOTO_SPECS[kind];
      const mat = createMotoMaterial();
      const lodMesh = (g) => {
        g.setAttribute('paintColor', new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3));
        g.setAttribute('carState', new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4));
        return new THREE.InstancedMesh(g, mat, n);
      };
      bodies[kind] = { near: lodMesh(buildMotoGeometry(spec, true)), far: lodMesh(buildMotoGeometry(spec, false)), shadow: [0.75, spec.wb + 0.9, 0] };
      continue;
    }
    const spec = BODY_SPECS[kind];
    const mat = createLoftedCarMaterial(spec);
    const lodMesh = (g) => {
      g.setAttribute('paintColor', new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3));
      g.setAttribute('carState', new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4));
      return new THREE.InstancedMesh(g, mat, n);
    };
    const halfWidth = Math.max(...spec.halfWidth.map((p) => p[1])) + spec.archFlare;
    bodies[kind] = {
      near: lodMesh(buildCarGeometry(spec, false)),
      far: lodMesh(buildCarProxyGeometry(spec)),
      shadow: [2 * halfWidth + 0.33, spec.zFront - spec.zRear + 0.55, (spec.zFront + spec.zRear) / 2]
    };
  }
  const bodyMeshes = Object.values(bodies).flatMap((b) => [b.near, b.far]);
  // Lamp: the semis' tractors and every trailer (trailers.js)
  const rigCount = (k) => cars.filter((c) => c.trailer === k).length;
  const decor = createCarDecor(group, 60); // Christmas trees and antlers, in their weeks (holidays.js)
  const carBikes = createCarBikes(group, 40); // bikes on racks (car-bikes.js)
  const rigDrawer = createRigDrawer(group, { rollback: counts.rollback, tractor: counts.semi, van: rigCount('van'), flatbed: rigCount('flatbed'), boat: rigCount('boat'), boattrailer: rigCount('boat'), cargo: rigCount('cargo') });

  // The people on the bikes and scooters: the town's pedestrians (pedestrians.js), each dressed their own way, posed
  // on the bike while near enough to see them; and the helmets on their heads, in the body meshes' instancing
  const motoCars = cars.filter((c) => c.moto);
  const riderCrowd = new PersonCrowd(Math.max(1, motoCars.length), { farDistance: 40 });
  const helmets = {};
  motoCars.forEach((c, k) => {
    const h = (n) => ((k + 1) * n) % 1;
    c.riderRig = new PersonRig({ seed: 41 + k * 5.17, scale: 0.93 + h(0.618) * 0.13, female: h(0.377) < 0.35,
      girth: 0.92 + h(0.271) * 0.2, hair: h(0.733) * 0.5 });
    const helmet = HELMET_OF[c.bodyType];
    if (!helmet) return;
    const col = new THREE.Color(HELMET_PAINTS[(k * 3 + 1) % HELMET_PAINTS.length]);
    c.helmetPaint = [Math.fround(col.r), Math.fround(col.g), Math.fround(col.b)];
    helmets[helmet] = (helmets[helmet] || 0) + 1;
  });
  for (const [type, n] of Object.entries(helmets)) {
    const g = buildHelmetGeometry(type);
    g.setAttribute('paintColor', new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3));
    g.setAttribute('carState', new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4));
    helmets[type] = new THREE.InstancedMesh(g, createMotoMaterial(), n);
    bodyMeshes.push(helmets[type]);
  }
  const RIDER_DISTANCE = 220;
  const _helmetScale = new THREE.Vector3();

  const carWheelLeftInst = new THREE.InstancedMesh(carWheelLeftGeo, carWheelMat, CAR_SLOTS * 2);
  const carWheelRightInst = new THREE.InstancedMesh(carWheelRightGeo, carWheelMat, CAR_SLOTS * 2);
  carWheelRightInst.userData.sharesPipelineWith = carWheelLeftInst;

  // 3D Collision Spark & Debris Particle Pool
  const MAX_SPARKS = 120;
  const sparkGeo = new THREE.BoxGeometry(0.038, 0.038, 0.26);
  const sparkMat = new THREE.MeshBasicNodeMaterial({ color: 0xffc438 });
  const sparkInst = new THREE.InstancedMesh(sparkGeo, sparkMat, MAX_SPARKS);
  const sparks = [];
  let sparkCursor = 0;
  for (let s = 0; s < MAX_SPARKS; s++) {
    sparks.push({ x: 0, y: -10, z: 0, vx: 0, vy: 0, vz: 0, life: 0, maxLife: 0.4 });
  }
  // y: the contact's height above the ground (Lamp: terrain.js)
  function spawnCollisionSparks(x, y, z, nx, nz, impactSpeed) {
    y += groundHeight(x, z);
    const count = Math.min(24, Math.max(8, Math.floor(impactSpeed * 1.4)));
    const tx = -nz;
    const tz = nx;
    for (let k = 0; k < count; k++) {
      const sp = sparks[sparkCursor];
      sparkCursor = (sparkCursor + 1) % MAX_SPARKS;
      const spread = (Math.random() - 0.5) * 2.2;
      const outBoost = (0.3 + Math.random() * 0.9) * Math.min(14.0, impactSpeed * 0.65);
      const tanBoost = spread * Math.min(12.0, impactSpeed * 0.55);
      sp.x = x + (Math.random() - 0.5) * 0.35;
      sp.y = y + (Math.random() - 0.5) * 0.18;
      sp.z = z + (Math.random() - 0.5) * 0.35;
      sp.vx = nx * outBoost + tx * tanBoost;
      sp.vy = 2.4 + Math.random() * 5.4;
      sp.vz = nz * outBoost + tz * tanBoost;
      sp.maxLife = 0.28 + Math.random() * 0.24;
      sp.life = sp.maxLife;
    }
  }

  // NYPD roof light bars per police-capable body kind (sedan & Interceptor SUV have different roof heights)
  const lightbarMat = createLightbarMaterial();
  const policeLightbars = {
    sedan: new THREE.InstancedMesh(buildLightbarGeometry(BODY_SPECS.sedan), lightbarMat, Math.max(1, policeCounts.sedan)),
    suv: new THREE.InstancedMesh(buildLightbarGeometry(BODY_SPECS.suv), lightbarMat, Math.max(1, policeCounts.suv)),
    // the ambulance's, red and white (createLightbarMaterial(true))
    van: new THREE.InstancedMesh(buildLightbarGeometry(BODY_SPECS.van), createLightbarMaterial(true), 1)
  };
  // the same bars, dark, on cruisers that aren't on a call
  const darkLightbarMat = new THREE.MeshStandardNodeMaterial({ color: 0x1a1d21, roughness: 0.2, metalness: 0.25 });
  const darkLightbars = {
    sedan: new THREE.InstancedMesh(policeLightbars.sedan.geometry, darkLightbarMat, Math.max(1, policeCounts.sedan)),
    suv: new THREE.InstancedMesh(policeLightbars.suv.geometry, darkLightbarMat, Math.max(1, policeCounts.suv)),
    van: new THREE.InstancedMesh(policeLightbars.van.geometry, darkLightbarMat, 1)
  };
  const policeLightbarMeshes = [policeLightbars.sedan, policeLightbars.suv, policeLightbars.van, darkLightbars.sedan, darkLightbars.suv, darkLightbars.van];
  const carShadowInst = new THREE.InstancedMesh(unitPlane, contactShadowMat, CAR_SLOTS + trailRides.count);
  carShadowInst.renderOrder = 998;

  for (const b of Object.values(bodies)) {
    b.near.castShadow = b.near.receiveShadow = true;
    b.far.receiveShadow = true;
  }
  carWheelLeftInst.receiveShadow = true;
  carWheelRightInst.receiveShadow = true;

  group.add(
    ...bodyMeshes,
    ...riderCrowd.meshes,
    carWheelLeftInst,
    carWheelRightInst,
    sparkInst,
    ...policeLightbarMeshes
  );

  // =========================================================================
  // 2. CITY BUSES
  // =========================================================================
  const busBodyGeo = buildLoftedBusBodyGeometry();
  // Per-instance lamp & variant state the bus material and sign atlas read: brake, left (+x) & right (-x) turn, variant+1
  const busStates = new THREE.InstancedBufferAttribute(new Float32Array(NUM_BUSES * 4), 4);
  busBodyGeo.setAttribute('busState', busStates);
  // Destination signs above the windshield, by the front door & on the upper-right rear cap
  const busHeaderGeo = buildBusSignGeometry();
  busHeaderGeo.setAttribute('busState', busStates);

  const busBodyMat = createLoftedBusMaterial();
  const busDestTex = createBusDestinationTexture();
  const busDestMat = new THREE.MeshBasicNodeMaterial();
  {
    const { attribute, float, floor, max, mod, texture, uv, varying, vec2, vertexStage } = THREE.TSL;
    const state = attribute('busState', 'vec4');
    const vRow = varying(vertexStage(mod(floor(max(float(0.0), state.w.sub(1.0)).add(0.5)), float(SIGN_ROWS))));
    const signUV = vec2(uv().x, uv().y.mul(0.76).add(0.12).add(float(SIGN_ROWS - 1).sub(vRow)).div(SIGN_ROWS));
    busDestMat.colorNode = texture(busDestTex, signUV).rgb.mul(1.25);
  }

  const busWheelMat = createBusWheelMaterial();
  const busBodyInst = new THREE.InstancedMesh(busBodyGeo, busBodyMat, NUM_BUSES);
  const busHeaderInst = new THREE.InstancedMesh(busHeaderGeo, busDestMat, NUM_BUSES);
  const busWheelLeftInst = new THREE.InstancedMesh(buildBusWheelGeo(-1), busWheelMat, NUM_BUSES * 2);
  const busWheelRightInst = new THREE.InstancedMesh(buildBusWheelGeo(1), busWheelMat, NUM_BUSES * 2);
  const busShadowInst = new THREE.InstancedMesh(unitPlane, contactShadowMat, NUM_BUSES);
  busShadowInst.renderOrder = 998;

  busBodyInst.castShadow = busBodyInst.receiveShadow = true;
  busWheelLeftInst.receiveShadow = true;
  busWheelRightInst.receiveShadow = true;

  const buses = [];
  for (let i = 0; i < NUM_BUSES; i++) {
    const b = createVehicle(true, 6.1, 1.3, 3.6, BUS_DRIVER, 8 + (i % 3));
    Object.assign(b, { variant: i, halfL: 5.72, mass: 12000 });
    buses.push(b);
  }
  const vehicles = [...cars, ...buses];
  group.add(busBodyInst, busHeaderInst, busWheelLeftInst, busWheelRightInst);

  // =========================================================================
  // 3. PEDESTRIAN SYSTEM
  // =========================================================================
  const playerTrailer = { active: false, entity: null, x: 0, z: 0, vx: 0, vz: 0, fx: 0, fz: 1, halfW: 1, halfL: 4, mode: 'car', who: 0 };
  const player = { active: false, entity: null, x: 0, z: 0, vx: 0, vz: 0, fx: 0, fz: 1,
    halfW: 0.86, halfL: 2.18, who: 0 };
  // Lamp: in split screen, player 2 (split-screen.js) the same way: run into by traffic and knocking people down. Drivers
  // brake for them as for a still body (gatherStill); only player 1 is dodged (react)
  const player2 = { active: false, entity: null, x: 0, z: 0, vx: 0, vz: 0, fx: 0, fz: 1,
    halfW: 0.86, halfL: 2.18, who: 1 };
  const nearEdges = [];
  const nearFreeways = []; // Lamp: the freeway's links among them, where new cars go more often (see spawnVehicle)
  const nearSignals = [];
  const pedestrianSystem = createPedestrianSystem(network, {
    player, player2, nearEdges, nearSignals, mayCross, mayJaywalk, walkOn, walkPhase,
    jayCrossingAt: (e, x, z) => jayCrossing(e, x, z, clock), visible, nearView
  });
  group.add(...pedestrianSystem.meshes);

  // Add vehicle contact shadows last + pre-allocated Clustered SpotLight / PointLight pools
  group.add(carShadowInst, busShadowInst);

  const HEADLIGHT_POOL_SIZE = 96;
  const POLICE_LIGHT_POOL_SIZE = 6;
  const MAX_LIGHT_DIST = 115;
  const MAX_LIGHT_DIST_SQ = MAX_LIGHT_DIST * MAX_LIGHT_DIST;

  const trafficLightsGroup = new THREE.Group();
  trafficLightsGroup.name = 'TrafficClusteredLights';
  group.add(trafficLightsGroup);

  const headlightPool = [];
  for (let i = 0; i < HEADLIGHT_POOL_SIZE; i++) {
    const spot = createVehicleHeadlight();
    spot.position.set(0, -1000, 0);
    spot.target.position.set(0, -1001, 0);
    trafficLightsGroup.add(spot, spot.target);
    headlightPool.push(spot);
  }

  const policeLightPool = [];
  for (let i = 0; i < POLICE_LIGHT_POOL_SIZE; i++) {
    const pt = new THREE.PointLight(0xff1828, 0, 12.0, 1.25);
    pt.position.set(0, -1000, 0);
    trafficLightsGroup.add(pt);
    policeLightPool.push(pt);
  }

  // Nothing shows until it has been placed
  const carInstances = [...bodyMeshes, carWheelLeftInst, carWheelRightInst, ...policeLightbarMeshes, carShadowInst];
  const busInstances = [busBodyInst, busHeaderInst, busWheelLeftInst, busWheelRightInst, busShadowInst];
  for (const inst of [...carInstances, ...busInstances, sparkInst]) {
    inst.frustumCulled = false;
    for (let i = 0; i < inst.count; i++) inst.setMatrixAt(i, zero);
  }

  scene.add(group);

  // =========================================================================
  // 4. WHO IS WHERE: LANE OCCUPANCY, INTERSECTIONS, VIEW, PLAYER
  // =========================================================================
  let clock = 0, lastClock = 0;
  // Lamp: the light for traffic coming along e (in `lane`, where it matters), on the clock at its junction (its own
  // `offset` into the cycle: road-network.js): at a junction with lead lefts (`leftPhase`), the avenue's through
  // traffic waits for them, and a lane that only turns left goes by its arrow (a flashing yellow arrow is a green it
  // yields on, as any left turn does)
  const phaseOf = (e, lane = -1) => {
    const n = e.to, t = clock + (n.offset || 0);
    if (e.axisIndex !== 0) return signalPhase(t, false);
    if (!n.leftPhase) return signalPhase(t, true);
    if (lane >= 0 && e.leftArrow && (e.leftMask >> lane) & 1) { const a = leftArrow(t, true, true); return a === 'flash' ? 'green' : a; }
    return signalPhase(t, true, true);
  };
  let focusX = 0;
  let focusZ = 140;

  // Lane lists hold pooled { v, s } entries sorted by position s along the lane, rebuilt every frame
  const pool = [];
  let poolUsed = 0;
  const filled = [];
  function occupy(list, v, s) {
    let o = pool[poolUsed++];
    if (!o) pool.push((o = { v: null, s: 0 }));
    o.v = v;
    o.s = s;
    if (!list.length) filled.push(list);
    list.push(o);
    for (let k = list.length - 1; k > 0 && list[k - 1].s > s; k--) {
      list[k] = list[k - 1];
      list[k - 1] = o;
    }
  }

  // Half way through a lane change a vehicle still occupies the lane it is leaving (-1 left, 1 right)
  function straddle(v) {
    if (v.conn) return 0;
    if (v.dl > 0.5 && v.lane + 1 < v.edge.lanes.length) return 1;
    if (v.dl < -0.5 && v.lane > 0) return -1;
    return 0;
  }

  // A vehicle crossing an intersection, or committed to crossing it, holds it against crossing traffic and
  // pedestrians on the crosswalks it passes, and its place in the lane it heads for. The counters it raises are reset
  // next frame for just the nodes and edges touched (a few hundred out of thousands)
  const touchedNodes = [];
  const touchedEdges = [];
  const touchNode = (n) => {
    if (!n.touched) {
      n.touched = true;
      touchedNodes.push(n);
    }
    return n;
  };
  const touchEdge = (e) => {
    if (!e.touched) {
      e.touched = true;
      touchedEdges.push(e);
    }
    return e;
  };
  function claim(v) {
    if (v.claimed) return;
    v.claimed = true;
    const e = v.edge;
    const f = v.move.to;
    touchNode(e.to).box[e.axisIndex]++;
    if (!v.conn || v.cs < v.half + 2.5) e.to.crossing[e.inSide]++; // until its tail is past the crosswalk on its way in
    if (v.move.turn !== 'L') touchEdge(e).through++;
    if (!v.yielding) cross(v);
    occupy(f.occ[v.out], v, v.conn ? v.cs - v.conn.len : v.s - e.len - connector(e, v.lane, f, v.out).len);
  }

  // ...and, unless still waiting inside to turn left, the oncoming lanes and the crosswalk on its way out
  function cross(v) {
    const e = v.edge;
    if (v.move.turn === 'L') touchEdge(e).lefts++;
    touchNode(e.to).crossing[v.move.to.outSide]++;
    v.yielding = false;
  }

  function buildOccupancy() {
    for (const list of filled) list.length = 0;
    filled.length = 0;
    poolUsed = 0;
    for (const n of touchedNodes) {
      n.box.fill(0);
      n.crossing.fill(0);
      n.touched = false;
    }
    touchedNodes.length = 0;
    for (const e of touchedEdges) {
      e.through = e.lefts = 0;
      e.touched = false;
    }
    touchedEdges.length = 0;
    for (const v of vehicles) v.claimed = false;
    for (const v of vehicles) {
      const e = v.edge;
      if (!e || e === TRAIL_EDGE) continue;
      if (!v.conn) {
        occupy(e.occ[v.lane], v, v.s);
        const side = straddle(v);
        if (side) occupy(e.occ[v.lane + side], v, v.s);
        if (v.commit === e.to) claim(v);
        if (v.s < v.half + (v.tail || 0)) touchNode(e.from).crossing[e.outSide]++; // its tail still over the crosswalk behind it
        // Lamp: a trailer still on the road it came off, and across the junction between: queued behind there, and the
        // junction held for it
        const b = v.backEdge;
        if (b && v.trail && v.s - v.half - v.tail < 0) {
          occupy(b.occ[v.backLane], v, b.len + v.trail.len + v.s);
          if (v.s - v.half - v.tail < -0.5) { touchNode(b.to).box[b.axisIndex]++; touchNode(e.from).crossing[e.outSide]++; }
        } else if (b) v.backEdge = null;
      } else {
        claim(v);
        occupy(e.occ[v.lane], v, e.len + v.cs); // until it is out of the intersection, still ahead of those behind it
      }
    }
  }

  // The camera's view, for drawing and protecting nearby spawn locations
  const frustum = new THREE.Frustum();
  const viewProjection = new THREE.Matrix4();
  let hasView = false;
  let camX = 0;
  let camY = 10;
  let camZ = 140;
  let camFwdX = 0;
  let camFwdZ = 1;
  // Lamp: in split screen, player 2's camera too: what either player could see is drawn and protected the same
  const frustum2 = new THREE.Frustum();
  let hasView2 = false;
  let cam2X = 0, cam2Y = 10, cam2Z = 140;
  function updateView(camera, camera2 = null) {
    hasView2 = !!(camera && camera2);
    if (hasView2) {
      camera2.updateMatrixWorld();
      cam2X = camera2.position.x;
      cam2Y = camera2.position.y;
      cam2Z = camera2.position.z;
      frustum2.setFromProjectionMatrix(viewProjection.multiplyMatrices(camera2.projectionMatrix, camera2.matrixWorldInverse));
    }
    hasView = !!camera;
    if (!camera) return;
    camera.updateMatrixWorld();
    camX = camera.position.x;
    camY = camera.position.y;
    camZ = camera.position.z;
    const me = camera.matrixWorld.elements;
    camFwdX = -me[8];
    camFwdZ = -me[10];
    viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(viewProjection);
  }
  // Could the camera see a sphere of radius r around ground point (x, z)? Side planes only: the near and far
  // planes depend on depth conventions, and the side planes alone already rule out everything behind the camera.
  function inFrustum(f, x, y, z, r) {
    for (let k = 0; k < 4; k++) {
      const { normal, constant } = f.planes[k];
      if (normal.x * x + normal.y * y + normal.z * z + constant < -r) return false;
    }
    return true;
  }
  let lastGround = 0; // the ground's height at the point visible() last looked at (renderCar, renderBus reuse it)
  function visible(x, z, r) {
    if (!hasView) return false;
    lastGround = groundHeight(x, z);
    const y = lastGround + 1; // Lamp: on the ground
    return inFrustum(frustum, x, y, z, r) || (hasView2 && inFrustum(frustum2, x, y, z, r));
  }

  function nearView(x, z, radius, distance) {
    if (!hasView) return false;
    const y = groundHeight(x, z) + 1;
    // (out along the ground by `distance` plus the camera's height: from high up everything below is in plain view)
    return (Math.hypot(x - camX, z - camZ) < distance + Math.max(0, camY - y) && inFrustum(frustum, x, y, z, radius))
      || (hasView2 && Math.hypot(x - cam2X, z - cam2Z) < distance + Math.max(0, cam2Y - y) && inFrustum(frustum2, x, y, z, radius));
  }

  // Edges and signalized intersections around the focus, to place vehicles and pedestrians on
  let nearX = Infinity;
  let nearZ = Infinity;
  function refreshNear() {
    if (Math.hypot(focusX - nearX, focusZ - nearZ) < 40) return;
    nearX = focusX;
    nearZ = focusZ;
    nearEdges.length = 0;
    nearFreeways.length = 0;
    nearSignals.length = 0;
    for (const e of edges) {
      const s = clamp((focusX - e.sx) * e.dx + (focusZ - e.sz) * e.dz, 0, e.len);
      const dx = e.sx + e.dx * s - focusX, dz = e.sz + e.dz * s - focusZ;
      if (dx * dx + dz * dz < NEAR_RADIUS * NEAR_RADIUS) {
        nearEdges.push(e);
        if ((e.cls ?? 4) === 0) nearFreeways.push(e);
      }
    }
    for (const n of nodes) {
      const dx = n.x - focusX, dz = n.z - focusZ;
      if (n.signal && dx * dx + dz * dz < NEAR_RADIUS * NEAR_RADIUS) nearSignals.push(n);
    }
  }

  // Lamp: the height v rides at: up on an overpass's deck on the street it carries (terrain.js), else the ground. What
  // passes over or under it there is neither braked for nor run into
  function rideHeight(v) {
    const street = v.edge?.street;
    const top = street && OVERPASS_STREETS.has(street) ? streetDeckTop(v.x, v.z, street) : null;
    return top ?? groundHeight(v.x, v.z);
  }
  const apart = (y, v) => Number.isFinite(y) && Math.abs(y - rideHeight(v)) > 3;

  // Where the player is relative to v: metres ahead, metres to the right, and how fast it moves v's way
  function relateToPlayer(v) {
    v.pAhead = Infinity;
    if (!player.active) return;
    const dx = player.x - v.x;
    const dz = player.z - v.z;
    if (Math.abs(dx) > LOOKAHEAD + 10 || Math.abs(dz) > LOOKAHEAD + 10) return;
    if (Math.abs(dx) < 30 && Math.abs(dz) < 30 && apart(player.entity?.position.y, v)) return; // (on a bridge over it, or under it)
    const fx = Math.sin(v.yaw);
    const fz = Math.cos(v.yaw);
    v.pAhead = dx * fx + dz * fz;
    v.pRight = dz * fx - dx * fz;
    v.pSpeed = Math.max(0, player.vx * fx + player.vz * fz);
  }

  // Lamp: other things standing in the road that traffic must not drive through (main.js, setStillBodies, each frame):
  // the vehicle the player got out of, a car left in the street after taking another, player 2's vehicle in split
  // screen: entities with a position, heading and box (boxW, boxL)
  const still = [];
  let stillSource = [];
  function setStillBodies(list) { stillSource = list || []; }
  function gatherStill(playerEntity) {
    still.length = 0;
    for (const b of stillSource) {
      const pos = b?.position;
      if (!pos || b === playerEntity || b === player2.entity || Math.abs(pos.y - groundHeight(pos.x, pos.z)) > 2.6) continue;
      if (Math.abs(pos.x - focusX) > VEHICLE_RADIUS || Math.abs(pos.z - focusZ) > VEHICLE_RADIUS) continue;
      const h = b.heading || 0;
      still.push({ x: pos.x, z: pos.z, fx: Math.sin(h), fz: Math.cos(h), halfW: b.boxW ?? 0.86, halfL: b.boxL ?? 2.18 });
    }
    // player 2, on foot, on the bike or in their car: braked for, and nobody is brought in on top of them
    const p = player2;
    if (p.active && Math.abs(p.x - focusX) <= VEHICLE_RADIUS && Math.abs(p.z - focusZ) <= VEHICLE_RADIUS) {
      still.push({ x: p.x, z: p.z, fx: p.fx, fz: p.fz, halfW: p.halfW, halfL: p.halfL });
    }
  }
  const nearStill = (x, z, r) => still.some((b) => Math.hypot(b.x - x, b.z - z) < r + b.halfL);
  // Gap to the nearest still body ahead of v in the lane whose centre is `off` metres to its right
  function stillGap(v, off) {
    let best = Infinity;
    if (!still.length) return best;
    const fx = Math.sin(v.yaw), fz = Math.cos(v.yaw);
    for (const b of still) {
      const dx = b.x - v.x, dz = b.z - v.z;
      if (Math.abs(dx) > LOOKAHEAD + 10 || Math.abs(dz) > LOOKAHEAD + 10) continue;
      const ahead = dx * fx + dz * fz;
      if (ahead < 0 || ahead > LOOKAHEAD + 10) continue;
      const along = Math.abs(b.fx * fx + b.fz * fz), across = Math.abs(b.fx * fz - b.fz * fx);
      const extA = along * b.halfL + across * b.halfW, extR = across * b.halfL + along * b.halfW;
      if (Math.abs(dz * fx - dx * fz - off) > v.halfWidth + extR + 0.4) continue;
      best = Math.min(best, ahead - v.half - extA);
    }
    return best;
  }

  // Gap to the player if it is ahead in the lane whose centre is `off` metres to the right of v
  function playerGap(v, off) {
    if (v.pAhead < 0 || v.pAhead > LOOKAHEAD) return Infinity;
    if (Math.abs(v.pRight - off) > v.halfWidth + player.halfW + 0.4) return Infinity;
    return v.pAhead - v.half - player.halfL;
  }

  // =========================================================================
  // 5. DRIVING
  // =========================================================================
  // The lane nearest to `lane` that move m can be made from (m.out[i] is the lane lane i leads to, or -1)
  function nearestLane(m, lane) {
    let best = -1;
    for (let i = 0; i < m.out.length; i++) {
      if (m.out[i] >= 0 && (best < 0 || Math.abs(i - lane) < Math.abs(best - lane))) best = i;
    }
    return best;
  }

  // Lamp: on a street with a shared centre turn lane (road-network.js `turn`), a car turning left from its leftmost
  // lane moves over into the centre lane for the last stretch before the junction (CENTRE_RUN, never more than 40% of
  // the block, so the two ways' turners don't meet in it) and waits there, through traffic passing it on the right;
  // it eases back onto its turn's path over the first metres across. `v.centre` while it's in the centre lane.
  const CENTRE_RUN = 45;
  function centreTarget(v) {
    const e = v.edge;
    v.centre = false;
    if (!e.turn || v.lane !== 0 || v.bus || v.chase || v.move?.turn !== 'L' || e.lanes[0] < 1) return 0;
    if (v.conn) {
      // (across the junction: back onto the turn's path over its first 8 m)
      if (!v.wasCentre) return 0;
      const k = 1 - v.cs / 8;
      if (k <= 0) { v.wasCentre = false; return 0; }
      return -e.lanes[0] * k;
    }
    if (e.len - v.s > Math.min(CENTRE_RUN, e.len * 0.4)) { v.wasCentre = false; return 0; }
    v.centre = v.wasCentre = true;
    return -e.lanes[0];
  }
  // in the centre lane (moved most of the way over), as a following car sees it
  const inCentre = (o) => o.centre && o.dl < -1;

  // First vehicle ahead of position s in a lane list
  function ahead(list, s, v) {
    // (a car passes a bicycle or scooter at the curb rather than queueing behind it)
    // (and, Lamp, a car pulled well over to the curb for a siren, or the corridor's cruiser parked there)
    if (!list) return null;
    // (Lamp: and one waiting in the centre turn lane is passed on its right; one there queues only behind the others
    // there)
    for (const o of list) if (o.s > s && o.v !== v && (v.curb || !o.v.curb) && !(o.v.dl > v.halfWidth + o.v.halfWidth + 0.1 && !v.curb)
      && (v.centre ? o.v.centre || o.s < s + 2 * v.half + 1 : !inCentre(o.v))) return o;
    return null;
  }

  // The front-most vehicle still approaching the end of a lane: not crossing at its end yet, though maybe still coming
  // out of the intersection at its start (at s < 0)
  function leadOf(list) {
    for (let k = list.length - 1; k >= 0; k--) if (!list[k].v.conn || list[k].s < 0) return list[k];
    return null;
  }

  // Intelligent Driver Model: acceleration on a free road, and the braking term for an obstacle `gap` metres
  // (bumper to bumper) ahead moving at `speed`
  // Lamp: each driver keeps near the street's posted limit (OpenStreetMap maxspeed, else Ann Arbor's usual for its class:
  // 25 mph on residential streets, 30 on collectors, 35 on main roads, 55 on the freeway), some a little over, some under
  const CLASS_MPH = [55, 35, 30, 30, 25, 30, 25];
  const vWant = (v) => {
    const e = v.edge;
    if (v.curb) return v.curbSpeed;
    if (!e || !e.general) return v.v0;
    const mph = e.mph || CLASS_MPH[e.cls ?? 4] || 25;
    // Lamp: a cruiser after the player goes as fast as it takes to catch them (traffic.js pursuit)
    if (v.chase) return Math.min(62, Math.max(mph * 0.447 * 1.7, Math.hypot(player.vx, player.vz) * 1.2 + 5));
    return mph * 0.447 * (v.v0 / 11.8);
  };
  const freeAcc = (v) => v.driver.a * (v.chase ? 2.4 : 1) * (1 - (v.speed / vWant(v)) ** 4);
  function brake(v, gap, speed, s0 = v.driver.s0, T = v.driver.T) {
    const { a, b } = v.driver;
    const desired = s0 + Math.max(0, v.speed * T + (v.speed * (v.speed - speed)) / (2 * Math.sqrt(a * b)));
    return -a * (desired / Math.max(gap, 0.1)) ** 2;
  }
  // ...and for a line d metres ahead to stop s0 short of: no time gap to keep to a line
  const stopAt = (v, d, s0 = 1) => brake(v, d, 0, s0, 0);

  // Braking for the vehicle ahead of position s in a lane list; remembers the nearest one
  function follow(v, list, s) {
    const o = ahead(list, s, v);
    if (!o) return 0;
    // (Lamp: the cruiser after the player goes by the cars pulled over to the curb for its siren, and keeps closer to
    // the rest, as it would, rather than through them)
    if (v.chase && o.v.pullUntil > clock && o.v.pullOff > 0.8) return 0;
    const gap = o.s - o.v.half - (o.v.tail || 0) - s - v.half; // (Lamp: behind a trailer, from its back)
    if (gap > LOOKAHEAD) return 0;
    if (gap < v.gap) {
      v.gap = gap;
      v.leaderSpeed = o.v.speed;
    }
    return brake(v, gap, o.v.speed, v.driver.s0, v.chase ? 0.5 : v.driver.T);
  }

  // Can v, d metres before a line, still stop at it braking no harder than its driver comfortably does?
  const canStopBefore = (v, d) => freeAcc(v) + stopAt(v, d) > -v.driver.b;

  // Braking for a red (or an amber with room to stop) at the end of edge f, `d` metres ahead
  function signalAhead(v, f, d, lane = -1) {
    if (v.isPolice || !f.to.signal || d > LOOKAHEAD) return 0;
    const phase = phaseOf(f, lane);
    if (phase === 'green' || (phase === 'amber' && (!canStopBefore(v, d) || (v.bold && v.speed > 6 && d < v.speed * 2.2)))) return 0;
    return stopAt(v, d);
  }

  // Mostly straight on, sometimes a turn (buses keep to wide roads). Routes don't follow the camera;
  // distant vehicles are recycled instead. With `fromLane`, only moves the current lane allows.
  const weights = [];
  function chooseMove(v, fromLane) {
    const e = v.edge;
    // Lamp: a bus on its route takes the move onto its route's next road (unless its lane can't, when it must leave it).
    // It keeps the route to the end of the road it is on, serving the stops there, and only lets it go in leave() once it
    // has turned off it.
    // Lamp: the ambulance on a run takes the shortest way to the hospital; the corridor's cruiser the way to the player
    if (v.goal && toHospital) { const m = hospitalMove(v, fromLane); if (m) return m; }
    // (a turn its own lane can make first: it goes straight through junctions, with no time to change lanes)
    if (v.chase) { const m = chaseMove(v, true); if (m) return m; }
    if (v.route) {
      const next = v.route.edges[v.ri + 1];
      const m = next && e.moves.find((o) => o.to === next);
      if (m && !m.to.closed && !(fromLane && m.out[v.lane] < 0)) return m;
    }
    let total = 0;
    for (let k = 0; k < e.moves.length; k++) {
      const m = e.moves[k];
      let w = m.to.closed ? 0 : m.turn === 'S' ? (v.bus || v.big ? 8 : 3) : 1;
      w *= CLASS_TRAFFIC[m.to.cls ?? 4]; // Lamp: drivers keep to main roads more than side streets
      if (v.curb && m.to.freeway) w = 0; // Lamp: a bicycle, e-bike or scooter never takes a freeway or its ramp
      if ((v.bus || v.big) && m.turn !== 'S' && m.to.lanes.length < 2) w *= 0.05;
      if (v.big && !m.to.freeway && (m.to.cls ?? 4) > 2) w *= 0.03; // Lamp: a semi turns off onto a side street only when it must
      if (fromLane) {
        if (m.out[v.lane] < 0) w = 0;
      } else if (Math.abs(nearestLane(m, v.lane) - v.lane) * 22 > e.len - v.s) {
        w *= 0.02; // too little road left to change lanes for it
      }
      weights[k] = w;
      total += w;
    }
    let r = Math.random() * total;
    let pick = null;
    for (let k = 0; k < e.moves.length; k++) {
      if (weights[k] <= 0) continue;
      pick = e.moves[k];
      r -= weights[k];
      if (r < 0) break;
    }
    // No move from this lane (a lane the road graph couldn't lead anywhere): take any move, changing lanes for it
    if (!pick && fromLane) return chooseMove(v, false);
    return pick || (v.curb && e.moves.find((m) => !m.to.closed && !m.to.freeway)) || e.moves.find((m) => !m.to.closed) || e.moves[0] || null;
  }

  // Could the vehicle of lane entry o, approaching the end of edge a, still stop easily before its line? Vehicles
  // already standing can; drivers who have been waiting a while accept any gap it can still stop for comfortably.
  function canStop(o, a, impatient) {
    const sp = o.v.speed;
    if (sp < 0.5) return true;
    const d = a.len - o.s - o.v.half;
    return impatient ? canStopBefore(o.v, d) : d > (sp * sp) / 5 + sp + 3;
  }

  // A left turn waits for oncoming traffic going straight or right (approach o); vehicles not on o yet haven't picked
  // their way on, and at a red, only police and those already committed to crossing still come. Waiting at the line, v
  // also takes turns with those waiting at theirs: whoever has waited longer goes first, if it has room to go.
  function yieldOncoming(o, impatient, v = null) {
    if (!o) return false;
    if (o.through > 0) return true;
    const red = o.to.signal && phaseOf(o) === 'red';
    for (const list of o.occ) {
      const lead = leadOf(list);
      if (!lead || (lead.v.edge === o && lead.v.move.turn === 'L')) continue;
      if (red && !lead.v.isPolice) continue;
      if (!canStop(lead, o, impatient)) return true;
      const u = lead.v;
      const j = u.edge === o ? u.move.out[u.lane] : -1;
      if (v && v.wait > 0 && u.wait > v.wait && j >= 0 && o.len - lead.s - u.half < 2 && room(u.move.to, j, u)) return true;
    }
    return false;
  }

  // How far along curve c, out of two-way edge e, v can pull forward before its front corner reaches the
  // oncoming lanes (left of the centre line): where it waits for a gap to turn left
  const corner = { x: 0, z: 0, dx: 0, dz: 1 };
  function yieldPoint(v, c, e) {
    let cs = 0;
    for (; cs < c.len; cs += 0.5) {
      curvePoint(c, cs + v.half, corner);
      const x = corner.x + corner.dz * v.halfWidth;
      const z = corner.z - corner.dx * v.halfWidth;
      if ((x - e.x0) * e.rx + (z - e.z0) * e.rz < 0.3) break;
    }
    return cs - 0.5;
  }

  // At unsignalized corners, give way to the main road. Police passing a non-green signal yield to approaching
  // cross traffic as well as vehicles already in the intersection, instead of treating the light as a clear road.
  // Lamp: a right turn on red, as Michigan allows: after a full stop at the line, once nobody coming into the street
  // it turns onto (straight across from its left, or turning left into it from across the way) is too close to stop
  // easily, and nobody is already pulling into that street at the junction; never while the oncoming lefts have their
  // lead green arrow (they turn into the same street). Pedestrians and room on the street are checked after, as for
  // any turn.
  function rightOnRed(v, e, n, m, phase, d) {
    if (phase !== 'red' || m.turn !== 'R' || !n.signal || v.bus) return false;
    if (d < 4 && v.speed < 0.6) v.rtorAt = n;
    if (v.rtorAt !== n || v.wait < 1.2) return false;
    if (e.axisIndex === 0 && n.leftPhase) {
      const { cycle, leftAmber } = SIGNAL_TIMING, t = (((clock + (n.offset || 0)) % cycle) + cycle) % cycle;
      if (t < leftAmber) return false;
    }
    const f = m.to;
    for (const list of f.occ) for (const o of list) if (o.s < 3 && o.v !== v) return false;
    for (const a of n.in) {
      if (a === e) continue;
      for (const list of a.occ) {
        const lead = leadOf(list);
        if (lead && lead.v.move && lead.v.move.to === f && (lead.v.commit === n || !canStop(lead, a, false))) return false;
      }
    }
    if (v.rtorLogged !== n && rightOnRed.count++ < 3) log(`[traffic] right on red at (${Math.round(n.x)}, ${Math.round(n.z)}) from ${e.street || 'a street'}`);
    v.rtorLogged = n;
    return true;
  }
  rightOnRed.count = 0;

  function yieldToCrossTraffic(v, n) {
    for (const a of n.in) {
      if (n.signal ? a.axisIndex === v.edge.axisIndex : a.axisIndex !== 0) continue;
      for (const list of a.occ) {
        const lead = leadOf(list);
        if (lead && !canStop(lead, a, !n.signal && v.wait > 8)) return true;
      }
    }
    return false;
  }

  // Seconds v takes to cover dist metres from now, speeding up from rest if it has to
  const timeTo = (v, dist) => dist / Math.max(v.speed, Math.sqrt((v.driver.a * dist) / 2), 0.1);

  // Do people on crosswalk p have the WALK? Across the avenue (group 0, the road with the avenue phase) with the cross
  // street's traffic, across any other road with the avenue's.
  function walkOn(p) {
    // (Lamp: someone at the curb of a crosswalk between junctions has pressed its button: a HAWK shows them the
    // steady hand until its sequence comes round to the WALK)
    if (p.node?.mid) pressMid(p.node, clock);
    return walkPhase(p).state === 'walk';
  }
  // ...the WALK, the flashing hand (with its countdown) or the steady hand (city-config.js pedSignal; a crossing
  // between junctions: its own, midblock-crossings.js midState)
  function walkPhase(p) {
    if (p.node?.mid) return midState(p.node, clock);
    return pedSignal(clock + (p.node?.offset || 0), p.group !== 0, !!p.node?.leftPhase, p.len - 4);
  }

  // Lamp: crossing at a light against the hand, as people do when nothing's coming (Ann Arbor's students not least):
  // those who do it (jaywalker) after a few seconds at the curb, and those who go with them (follower) when one of the
  // others at that curb has just gone; and on the flashing hand, by those who'll step off while the count still has
  // time enough on it to get over at a walk (flashStarter). Only with the crosswalk clear, nobody in the junction, and
  // nobody coming at it within 8 s (on the flashing hand, 4 s; nobody it's a green for that's waiting at the line).
  function mayJaywalk(p, waited) {
    const n = p.node;
    if (!n || n.mid) return false;
    const ph = walkPhase(p);
    if (ph.state === 'walk') return false;
    if (ph.state === 'flash') {
      if (!p.flashStarter || ph.left < (p.len - 4) / 1.25 + 2) return false;
      return clearToCross(p, 4);
    }
    const following = p.follower && n.jayAt > clock - 2.5 && n.jaySide === p.side;
    if (!following && !(p.jaywalker && waited > 3 + p.walkDelay * 3)) return false;
    if (!clearToCross(p, 8)) return false;
    n.jayAt = clock;
    n.jaySide = p.side;
    return true;
  }
  function clearToCross(p, within) {
    const n = p.node;
    if (n.crossing[p.side] > 0 || n.box.some((k) => k > 0)) return false;
    for (const a of n.in) {
      for (const list of a.occ) {
        const lead = leadOf(list);
        if (!lead) continue;
        const d = a.len - lead.s - lead.v.half;
        if (lead.v.speed < 0.5 ? d < 6 && phaseOf(a, lead.v.lane) === 'green' : d / lead.v.speed < within) return false;
      }
    }
    return true;
  }

  // Lamp: a crosswalk between junctions (midblock-crossings.js). The walker at its curb presses the button (a beacon's
  // or a HAWK's) and steps off once everyone coming is stopped, stopping or far enough off to cross in front of: not
  // while anyone is on the crosswalk, or this side of it too close or too quick to stop (6 s off at their speed)
  const MID_GAP = 6;
  function mayCrossMid(p) {
    const m = p.node;
    pressMid(m, clock);
    const st = midState(m, clock);
    if (st.state !== 'walk') return false;
    // (a beacon that has just started: a moment for the drivers to see it)
    if (m.kind === 'rrfb' && clock - m.start < 1.5) return false;
    for (const r of m.crossed) {
      const e = r.e;
      for (const list of e.occ) {
        for (const o of list) {
          const v = o.v, front = o.s + v.half;
          if (o.s - v.half < r.s + CROSSWALK / 2 + 0.5 && front > r.g + 0.3) return false; // over the crosswalk
          const d = r.g - front;
          if (d < 0 || v.speed < 0.5 && d < 20) continue;
          if (v.midHeld === m && canStopBefore(v, d)) continue;
          if (d / v.speed < (m.kind === 'jay' ? 8 : MID_GAP)) return false;
        }
      }
      // and those about to come onto e from the junction behind
      for (const a of e.from.in) {
        for (const list of a.occ) {
          const lead = leadOf(list);
          if (!lead || lead.v.move?.to !== e || lead.v.speed < 0.5 || lead.v.midHeld === m) continue;
          if ((a.len - lead.s - lead.v.half + r.g) / lead.v.speed < (m.kind === 'jay' ? 8 : MID_GAP)) return false;
        }
      }
    }
    return true;
  }

  // Must v, its front d metres short of the stop line of crosswalk m, stop there? For anyone on it; at a HAWK on its
  // yellow (if it can stop), its red and, until it has stopped once, its flashing red; and for someone waiting at the
  // curb, by the beacon's flashing (most drivers) or the paint alone (about half: Ann Arbor's ordinance has them stop,
  // and many do), once it has room to stop. A driver who has stopped for someone waiting goes on again if they're
  // still there after a while (waiting on the other way's traffic).
  function midHolds(v, m, d) {
    let waiting = false;
    for (const p of m.walkers) {
      if (!p.waiting) return true;
      waiting = true;
    }
    if (m.kind === 'hawk') {
      const b = midState(m, clock).beacon;
      if (b === 'red') return true;
      if (b === 'yellow' || b === 'flashY') return v.midHeld === m || canStopBefore(v, d) && (v.midHeld = m) === m;
      if (b === 'flashR') {
        if (v.speed < 0.3 && d < 3) v.midStopped = m;
        return v.midStopped !== m;
      }
      return false;
    }
    if (!waiting) return false;
    if (v.midHeld === m) return v.wait < 14;
    v.yieldRoll ??= Math.random();
    const yields = midState(m, clock).beacon === 'flash' ? 0.88 : m.kind === 'jay' ? 0.12 : 0.5;
    if (v.yieldRoll < yields && canStopBefore(v, d)) { v.midHeld = m; return true; }
    return false;
  }

  // May p step off the curb onto its crosswalk? On the WALK (early in the parallel traffic's green, so red for the
  // traffic arriving over it), once no vehicle is crossing it or committed to, and none is too close to stop
  function mayCross(p) {
    const n = p.node;
    if (n.mid) return mayCrossMid(p);
    if (!walkOn(p) || n.crossing[p.side] > 0) return false;
    const e = n.approach[p.side];
    if (!e) return true;
    for (const list of e.occ) {
      const lead = leadOf(list);
      if (lead && !canStop(lead, e, true)) return false;
    }
    return true;
  }

  // Will anyone on crosswalk `side` of n be within reach of the lane meeting it at `coord` between t0 and t1
  // seconds from now? Unless `onIt`, so is anyone waiting at the curb to step off, however far away: on the WALK, they
  // only wait for the vehicles already holding the crosswalk.
  function pedestrianOn(n, side, coord, t0, t1, onIt = false) {
    for (const p of n.walkers) {
      if (p.side !== side || (onIt && p.waiting)) continue;
      const toGo = (coord - p.coord) * p.dir; // metres p still has to walk to get there
      const avoiding = clock < p.avoidUntil;
      // Runners may enter a lane sooner, then slow or stop before clearing it.
      const fast = Math.max(p.speed, p.v, avoiding ? p.avoidSpeed : 0);
      const slow = Math.max(0.1, avoiding ? Math.min(p.speed, p.v, p.avoidSpeed) : p.speed);
      if (p.waiting || ((toGo + 2.6) / slow > t0 && (toGo - 2.6) / fast < t1)) return true;
    }
    return false;
  }

  // ...on the crosswalk v leaves the intersection over, while v, its front bumper d metres before it, passes? Once v
  // holds that crosswalk (it isn't waiting inside to turn), people at the curb wait for it.
  const pedsOut = (v, d) => d > 0 && pedestrianOn(v.edge.to, v.move.to.outSide, laneCoord(v.move.to, v.out), timeTo(v, d), timeTo(v, d + 3 + 2 * v.half), !v.yielding);

  // Must v, pulled into the intersection to turn, wait there: for people crossing its way out (`peds`) or, turning
  // left, for oncoming traffic?
  const holdsOn = (v, peds) => peds || (v.move.turn === 'L' && yieldOncoming(v.edge.opposite, false));

  // Of two vehicles on the same road headed for the same lane, the one whose front is nearer the line goes first (by
  // the front: a bus waiting at the line goes before the cars that pull up beside it)
  const precedence = (u, s) => s + u.half;

  // Would there be room for v in lane j of edge f if everyone headed there queued bumper to bumper behind its far
  // stop line? (An empty lane always has room, however short.) Vehicles take turns for it: whoever has waited longer
  // to go there from another side, or goes first from v's own road, counts as already in.
  function room(f, j, v) {
    let free = f.len - 1;
    for (const o of f.occ[j]) if (o.v !== v && o.s - o.v.half < f.len) free -= 2 * o.v.half + (o.v.tail || 0) + o.v.driver.s0;
    for (const a of f.from.in) {
      for (const list of a.occ) {
        const o = leadOf(list);
        if (!o || o.v.claimed || !o.v.move || o.v.move.to !== f || o.v.move.out[o.v.lane] !== j) continue;
        if (a === v.edge ? precedence(o.v, o.s) > precedence(v, v.s) : o.v.wait > v.wait) free -= 2 * o.v.half + o.v.driver.s0;
      }
    }
    return free >= Math.min(2 * v.half + (v.tail || 0) + 0.5, f.len - 1);
  }

  // Would v, crossing into lane j of f to arrive at position vs, come alongside another vehicle headed there, cut in
  // ahead of one closing in on it, or close in on one ahead in a lane beside (which it doesn't follow)? Turning buses
  // swing wide, so where a bus turns, the lanes either side count too, and for one turning beside v from v's road, so
  // does how far apart they start turning (the outer one has further to go: side by side on f may be one behind the
  // other at the line, and the other way round).
  function alongside(f, j, v, vs, turn) {
    for (let k = Math.max(0, j - 1); k <= Math.min(f.lanes.length - 1, j + 1); k++) {
      for (const o of f.occ[k]) {
        const swing = turn && (v.bus || o.v.bus);
        if (o.v === v || (k !== j && !swing)) continue;
        let lo = o.s - vs; // how far ahead of v o is
        let hi = lo;
        if (swing && o.v.edge === v.edge) {
          const atLine = (o.v.conn ? v.edge.len + o.v.cs : o.v.s) - v.s;
          lo = Math.min(lo, atLine);
          hi = Math.max(hi, atLine);
        }
        const closing = hi < 0 ? o.v.speed - v.speed : lo > 0 && k !== j ? v.speed - o.v.speed : 0;
        const w = o.v.half + v.half + 1 + 2 * Math.max(0, closing);
        if (lo < w && hi > -w) return true;
      }
    }
    return false;
  }

  // Is a bus at the line in the lane on the outside of v's turn? A bus starting to turn swings its tail out over it.
  function besideTail(v) {
    const e = v.edge;
    const k = v.lane + (v.move.turn === 'R' ? -1 : 1);
    const o = v.move.turn !== 'S' && k >= 0 && k < e.lanes.length ? leadOf(e.occ[k]) : null;
    return !!o && o.v.bus && o.v !== v && e.len - o.s - o.v.half < 2;
  }

  // The lead of another of v's lanes that goes first into lane j of f or, turning where a bus is involved, into a lane
  // beside it (turning buses swing wide): v falls in behind it. As an entry { v, s } of f's lane: where it would be on
  // f now.
  const merger = { v: null, s: 0 };
  function mergingAhead(v, f, j) {
    const e = v.edge;
    merger.v = null;
    for (let i = 0; i < e.lanes.length; i++) {
      const o = i === v.lane ? null : leadOf(e.occ[i]);
      if (!o || o.v === v || o.v.claimed || o.v.move.to !== f || precedence(o.v, o.s) <= precedence(v, v.s)) continue;
      if (o.v.bus && besideTail(o.v)) continue; // it waits for the bus beside its tail
      const oj = o.v.move.out[o.v.lane];
      if (oj < 0 || (oj !== j && !(Math.abs(oj - j) === 1 && v.move.turn !== 'S' && (v.bus || o.v.bus)))) continue;
      const s = o.s - e.len - connector(e, o.v.lane, f, oj).len;
      if (!merger.v || s < merger.s) {
        merger.v = o.v;
        merger.s = s;
      }
    }
    return merger.v ? merger : null;
  }

  // May v, its front bumper d metres before the stop line, enter the intersection now? Sets the exit lane.
  // Once too close to stop, v is committed: it goes, and holds the intersection from then on.
  function mayEnter(v, d) {
    // (the cruiser after the player goes through, siren clearing the way, when its lane can make its turn)
    // (its exit lane set here too: one left from an earlier move may not exist on this one's road)
    if (v.chase && v.move.out[v.lane] >= 0 && v.move.out[v.lane] < v.move.to.lanes.length) {
      v.out = v.move.out[v.lane];
      v.yielding = false;
      return true;
    }
    const e = v.edge;
    const n = e.to;
    const phase = n.signal ? phaseOf(e, v.lane) : 'green';
    // Could it still stop? For a light that isn't green, also by crawling up to it, closer than it stops for lines
    const stoppable = canStopBefore(v, d) || (phase !== 'green' && v.speed * v.speed < 2 * v.driver.b * d);
    if (stoppable) v.commit = null; // could stop after all: decide afresh
    if (v.commit === n) return true;
    // Lamp: a player's siren coming up to the junction: hold at the line rather than pull out in front of it
    if (stoppable && playerSirenCount && !v.isPolice && sirenAhead(n)) return false;
    if (v.move.out[v.lane] < 0) {
      // missed the lane for the planned move: go wherever this lane goes instead (Lamp: at once if it's come to a stop
      // short of the last 12 m, behind a queue or its stop line, or it would wait there for ever)
      if (d > 12 && v.speed > 0.5) return false;
      v.move = chooseMove(v, true);
    }
    const m = v.move;
    const f = m.to;
    const j = m.out[v.lane];
    if (!(j >= 0 && j < f.lanes.length)) {
      if (!mayEnter.warned) {
        mayEnter.warned = true;
        console.warn('[traffic] lane leads nowhere', { lane: v.lane, lanes: e.lanes.length, out: m.out.slice(), moves: e.moves.length, x: Math.round(v.x), z: Math.round(v.z) });
      }
      return false;
    }
    // (Lamp: one driver in seven pushes a fresh amber: still going at a fair speed and within a couple of seconds of
    // the line, they carry on through rather than brake, as some always do)
    const pushes = phase === 'amber' && v.bold && v.speed > 6 && d < v.speed * 2.2;
    if (!v.isPolice && (phase === 'red' || (phase === 'amber' && stoppable && !pushes)) && !rightOnRed(v, e, n, m, phase, d)) return false;
    // Lamp: at a stop sign, a full stop at the line first (once it could still stop for it), then giving way
    if (e.control === 'stop' && !n.signal && !v.isPolice) {
      if (d < 4 && v.speed < 0.6) v.stoppedAt = n;
      if (v.stoppedAt !== n && stoppable) return false;
    }
    if (boxBusy(n, e.axisIndex)) return false; // crossing traffic inside
    const lead = ahead(e.occ[v.lane], v.s, v);
    if (lead && lead.v.yielding) return false; // the vehicle ahead waits inside to turn: wait behind the line
    if (v.bus && besideTail(v)) return false; // its tail would swing out over that bus as it starts to turn
    // At a signal, the first in line to turn pulls into the intersection to wait there for the people crossing the
    // road it turns into (they walk on the same green): short of their crosswalk or, turning left across oncoming
    // traffic, short of the oncoming lanes until there is a gap. The light changing stops both for it at the latest.
    const c = connector(e, v.lane, f, j);
    const first = n.signal && (!v.isPolice || phase === 'green') && m.turn !== 'S' && !lead;
    const across = m.turn === 'L' && !!e.opposite;
    const wait = first ? (across ? yieldPoint(v, c, e) : c.len - 3 - v.half) : -1; // < 0: no room inside to wait
    if (m.turn === 'L' ? across && wait < 0 && yieldOncoming(e.opposite, v.wait > 8, v) : e.opposite && e.opposite.lefts > 0) return false;
    if ((n.signal ? v.isPolice && phase !== 'green' : e.axisIndex !== 0 || !!e.control) && yieldToCrossTraffic(v, n)) return false;
    // nobody on the crosswalks while it passes over them, on the way in and on the way out, and a free place to
    // clear the intersection to, taking turns with lanes merging into it
    if (pedestrianOn(n, e.inSide, laneCoord(e, v.lane), 0, timeTo(v, d + 2.5 + 2 * v.half))) return false;
    if (wait < 0 && pedestrianOn(n, f.outSide, laneCoord(f, j), timeTo(v, d + c.len - 3), timeTo(v, d + c.len + 2 * v.half))) return false;
    const vs = v.s - e.len - c.len; // where on f it would be now
    if (!room(f, j, v) || alongside(f, j, v, vs, m.turn !== 'S') || mergingAhead(v, f, j)) return false;
    // Lamp: standing at the line, a driver takes a moment to see it may go and get moving (its reaction time, 0.6 to
    // 1 s, counted from the first frame it could, afresh if it couldn't on the frame before), so a queue leaves the line one by one
    if (v.speed < 0.3 && !v.isPolice && !v.chase) {
      if (v.readyNode !== n || v.readySeen < lastClock) { v.readyNode = n; v.readyAt = clock + v.reaction; }
      v.readySeen = clock;
      if (clock < v.readyAt) return false;
    }
    v.out = j;
    v.yielding = wait >= 0;
    v.yieldAt = wait;
    if (!stoppable) {
      v.commit = n;
      claim(v); // at once, so vehicles and pedestrians deciding later this frame know
    }
    return true;
  }

  // Overtake into an adjacent lane when it is clearly quicker (MOBIL), or work towards a lane the planned turn
  // can be made from; either only if neither v nor its new follower has to brake hard for it. Not while still
  // pulling out of an intersection or dodging the player, nor in the last 12 m before the next.
  function changeLanes(v) {
    const e = v.edge;
    if (v.conn || v.commit || v.panic) return;
    if (Math.abs(v.dl) > 0.5 || v.s < v.half + (v.tail || 0) || e.len - v.s - v.half < 12) return;
    let target = -1;
    if (v.move.out[v.lane] < 0) {
      const t = v.lane + Math.sign(nearestLane(v.move, v.lane) - v.lane);
      if (laneSafe(v, t, -4)) target = t;
    } else if (v.speed > 2 || v.stillGap < 12) { // (or stood behind something left in the lane: round it)
      let best = laneAcc(v, v.lane) + 0.6;
      for (let t = v.lane - 1; t <= v.lane + 1; t += 2) {
        if (t < 0 || t >= e.lanes.length || v.move.out[t] < 0 || !laneSafe(v, t, -3)) continue;
        const acc = laneAcc(v, t);
        if (acc > best) {
          best = acc;
          target = t;
        }
      }
    }
    if (target < 0) return;
    v.dl += e.lanes[v.lane] - e.lanes[target]; // same spot, now measured from the new lane's centre
    v.lane = target;
    v.trail = null;
  }

  // Can v move into lane t leaving itself and its new follower at least bSafe (negative) acceleration?
  function laneSafe(v, t, bSafe) {
    let lead = null;
    let back = null;
    for (const o of v.edge.occ[t]) {
      if (o.v === v) continue;
      if (o.s > v.s) {
        lead = o;
        break;
      }
      back = o;
    }
    if (lead) {
      const gap = lead.s - lead.v.half - (lead.v.tail || 0) - v.s - v.half;
      if (gap < 1.5 || freeAcc(v) + brake(v, gap, lead.v.speed) < bSafe) return false;
    }
    if (back) {
      const f = back.v;
      const gap = v.s - v.half - (v.tail || 0) - back.s - f.half;
      if (gap < 1.5 || freeAcc(f) + brake(f, gap, v.speed) < bSafe) return false;
    }
    const off = v.edge.lanes[t] - v.edge.lanes[v.lane] - v.dl;
    const reach = v.half + player.halfL + 6;
    return !(Math.abs(v.pRight - off) < v.halfWidth + player.halfW + 0.4 && v.pAhead > -reach && v.pAhead < reach);
  }

  // Acceleration v would have in lane t behind the vehicle (or player) ahead there
  function laneAcc(v, t) {
    const o = ahead(v.edge.occ[t], v.s, v);
    let worst = o ? brake(v, o.s - o.v.half - (o.v.tail || 0) - v.s - v.half, o.v.speed) : 0;
    const pg = playerGap(v, v.edge.lanes[t] - v.edge.lanes[v.lane] - v.dl);
    if (pg < LOOKAHEAD) worst = Math.min(worst, brake(v, pg, v.pSpeed));
    const sg = stillGap(v, v.edge.lanes[t] - v.edge.lanes[v.lane] - v.dl);
    if (sg < LOOKAHEAD) worst = Math.min(worst, brake(v, sg, 0));
    return freeAcc(v) + worst;
  }

  // Lamp: level crossings (railways.js crossings: x, z, D, on). Each edge a crossing lies on keeps where along it the
  // crossing's gate stands for traffic going its way (`g`, from the edge's start; the tracks at `s`). While a crossing's
  // lamps flash, traffic stops at its gate: on the edge, or at the end of the edge before when the gate is behind its
  // start; a vehicle already past the gate carries on over.
  function setRailCrossings(list) {
    for (const e of edges) e.rails = null;
    for (const c of list || []) {
      for (const e of edges) {
        const qx = c.x - e.sx, qz = c.z - e.sz;
        const s = qx * e.dx + qz * e.dz;
        if (s < -c.D - 4 || s > e.len + c.D + 4 || Math.abs(qx * e.rx + qz * e.rz) > e.half + 3) continue;
        if (Math.abs(e.dx * c.dx + e.dz * c.dz) < 0.7) continue; // (a road beside the tracks, not over them)
        (e.rails || (e.rails = [])).push({ c, s, g: Math.min(s - c.D, e.len) });
      }
    }
    pedestrianSystem.setRailCrossings(list);
  }
  // Braking for a flashing crossing on edge f, its start `before` metres ahead of v's front (0 on f itself, measured
  // from v's front at position vs on f)
  function railAhead(v, f, vs) {
    if (!f.rails && !f.mids) return 0;
    let worst = 0;
    // Lamp: and the crosswalks between junctions on f (midblock-crossings.js), at their stop lines
    if (f.mids && !v.chase) {
      for (const r of f.mids) {
        const d = r.g - vs - v.half;
        if (d < -0.5 || d > LOOKAHEAD) continue;
        if (midHolds(v, r.m, d)) worst = Math.min(worst, stopAt(v, Math.max(0, d)));
      }
    }
    // (a street with a crosswalk and no level crossing: the chasing cruiser, which runs the crosswalks, has no rails to
    // look at either)
    if (!f.rails) return worst;
    for (const r of f.rails) {
      if (!r.c.on) continue;
      const d = r.g - vs - v.half;
      if (d < -0.5 || d > LOOKAHEAD) continue; // past its gate already, or far off
      worst = Math.min(worst, stopAt(v, Math.max(0, d)));
    }
    return worst;
  }
  // Lamp: the crosswalks between junctions (midblock-crossings.js), from the map's crossings with beacons and signals
  // of their own (data/ped-beacons.json) and the painted ones; their list is kept on the network for the drawing
  function setPedBeacons(list) {
    for (const e of edges) e.mids = null;
    network.mids = findMidblockCrossings(network, list || []);
  }
  // Is a flashing crossing's gate behind the start of edge f (traffic must wait before turning onto f)?
  const railBlocks = (f) => !!f.rails && f.rails.some((r) => r.c.on && r.g < 1);
  // Is position s on e on the tracks of a flashing crossing (no place to set a vehicle down)?
  const onRails = (e, s) => !!e.rails && e.rails.some((r) => r.c.on && Math.abs(s - r.s) < r.c.D + 6);

  // Pull out round what stands sg metres ahead of v (see accelerate): only where the street has its own one lane each
  // way about a shared centre line, the far side of it is clear of the oncoming lane's traffic from here to beyond the
  // obstacle and of anyone coming at it within 10 s, nobody's about to turn into it at the junction ahead, and v can get
  // back over before that junction
  function startPass(v, sg) {
    const e = v.edge, r = e.reverse;
    if (!r || e.divided || r.divided || v.bus || e.lanes.length !== 1 || !r.lanes.length || r.passBy) return;
    const end = v.s + v.half + sg + 6 + v.half + 4;
    if (end > e.len - 8) return;
    for (const list of r.occ) {
      for (const o of list) {
        const at = r.len - o.s; // where along e
        if (at < v.s - 8) continue; // (behind v already)
        if (at < end + 6 || (at - v.s) / Math.max(o.v.speed, 0.5) < 10) return;
      }
    }
    for (const a of e.to.in) {
      for (const list of a.occ) {
        const lead = leadOf(list);
        if (lead && lead.v.move?.to === r && a.len - lead.s < 40) return;
      }
    }
    v.passing = { e, off: -(e.lanes[0] + r.lanes[0]), end };
    r.passBy = v;
  }
  function endPass(v) {
    const r = v.passing?.e.reverse;
    if (r && r.passBy === v) r.passBy = null;
    v.passing = null;
  }

  // Fastest v can take curve c at without exceeding the sideways acceleration its driver accepts
  const bendSpeed = (v, c) => Math.sqrt(v.driver.aLat / Math.max(c.curv, 1e-3));

  // IDM acceleration for vehicles ahead in the lane (and, through the intersection, in the lane it leads to),
  // the stop line while v may not go, a red beyond, the player, and slowing down for turns and give-way lines
  function accelerate(v) {
    const e = v.edge;
    let worst = 0;
    let cap = Infinity;
    v.gap = Infinity;
    if (!v.conn) {
      worst = Math.min(follow(v, e.occ[v.lane], v.s), railAhead(v, e, v.s));
      const side = straddle(v);
      if (side) worst = Math.min(worst, follow(v, e.occ[v.lane + side], v.s));
      const d = e.len - v.s - v.half;
      if (d < LOOKAHEAD) {
        const go = mayEnter(v, d);
        const f = v.move.to;
        const j = v.move.out[v.lane];
        const c = j < 0 ? null : connector(e, v.lane, f, j);
        const vs = c ? v.s - e.len - c.len : 0; // position on f, measured from its start
        if (!go || railBlocks(f)) {
          worst = Math.min(worst, stopAt(v, d));
        } else {
          worst = Math.min(worst, railAhead(v, f, vs));
          worst = Math.min(worst, follow(v, f.occ[j], vs), signalAhead(v, f, f.len - vs - v.half, j));
          // pulling in to wait inside: slow down for that spot already if it will have to wait there
          if (v.yielding && holdsOn(v, pedsOut(v, d + c.len - 3))) worst = Math.min(worst, stopAt(v, d + v.half + v.yieldAt, 0.5));
        }
        // easing off to fall in behind a vehicle from another lane merging ahead into the same lane (unless committed:
        // then the others wait for v)
        const o = c && !v.claimed && mergingAhead(v, f, j);
        if (o) worst = Math.min(worst, Math.max(-v.driver.b, brake(v, o.s - o.v.half - vs - v.half, o.v.speed)));
        let vt = c ? bendSpeed(v, c) : Infinity;
        const cautious = e.to.signal ? v.isPolice && phaseOf(e, v.lane) !== 'green' : e.axisIndex !== 0 || !!e.control;
        // (a cruiser chasing the player takes a red at a brisk 30 mph, its siren clearing the way, not at a crawl)
        if (cautious) vt = Math.min(vt, v.chase ? 13 : 5);
        cap = Math.sqrt(vt * vt + 5 * Math.max(0, d));
      }
    } else {
      const f = v.move.to;
      const vs = v.cs - v.conn.len;
      worst = Math.min(follow(v, f.occ[v.out], vs), follow(v, e.occ[v.lane], e.len + v.cs), signalAhead(v, f, f.len - vs - v.half, v.out), railAhead(v, f, vs));
      // someone crossing the way out: wait for them inside the intersection, short of the 2.5 m crosswalk
      const d = v.conn.len - 3 - v.cs - v.half;
      const peds = v.chase ? null : pedsOut(v, d);
      if (!v.chase && v.yielding && v.cs < v.yieldAt && holdsOn(v, peds)) {
        worst = Math.min(worst, stopAt(v, v.yieldAt - v.cs, 0.5)); // waiting inside to turn
      } else {
        if (v.yielding) cross(v);
        if (peds) worst = Math.min(worst, stopAt(v, d, 0.5));
      }
      cap = bendSpeed(v, v.conn);
    }
    if (v.route) worst = Math.min(worst, busStop(v));
    else if (v === ridden) worst = Math.min(worst, endOfRide(v));
    // Lamp: round something left standing in the lane (a car left in it, a stalled one) on a street with one lane each
    // way, over the centre line once nothing's coming the other way for the time it takes, as drivers do; and someone
    // coming the other way slows for one doing it in their lane
    if (v.passing && (v.edge !== v.passing.e || v.conn || v.s > v.passing.end)) endPass(v);
    if (v.edge.passBy && v.lane === 0 && !v.conn) {
      const u = v.edge.passBy;
      if (!u.passing || u.passing.e.reverse !== v.edge) v.edge.passBy = null;
      else {
        const gap = v.edge.len - u.s - v.s - u.half - v.half;
        if (gap > -2 && gap < LOOKAHEAD) worst = Math.min(worst, brake(v, Math.max(0, gap - 2), 0));
      }
    }
    const sg = (v.stillGap = stillGap(v, v.passing ? v.passing.off - v.dl : 0));
    if (!v.passing && sg < 9 && v.speed < 0.5 && v.wait > 3 && !v.conn && !v.chase) startPass(v, sg);
    if (sg < LOOKAHEAD) {
      worst = Math.min(worst, brake(v, sg, 0));
      if (sg < v.gap) {
        v.gap = sg;
        v.leaderSpeed = 0;
      }
    }
    // (a player alongside, not yet clear ahead, isn't one to follow; nor is one it is swerving round: dodge brakes then)
    const pg = v.panic && v.evadeSide ? Infinity : playerGap(v, 0);
    if (pg > 0 && pg < LOOKAHEAD) {
      worst = Math.min(worst, brake(v, pg, v.pSpeed));
      if (pg < v.gap) {
        v.gap = pg;
        v.leaderSpeed = v.pSpeed;
      }
    }
    const acc = Math.min(freeAcc(v) + worst, (cap - v.speed) * 2);
    // (a cruiser chasing the player floors it: about 0-60 in 7 s, as a pursuit Explorer does)
    v.acc = clamp(acc, -9, v.chase ? Math.max(v.driver.a * 2.4, 4) : v.driver.a);
    // dodging the player: braking (as hard as it can, unless that would stop it before it has swerved out of the way),
    // or flooring it (unless it must brake for something ahead)
    // Lamp: pulled over for a siren behind: ease over to the curb (going on slowly while there's ground to cover) and stop
    if (clock < v.pullUntil) {
      const over = Math.abs(v.dl - v.pullOff) > 0.35;
      v.acc = Math.min(v.acc, over && v.speed < 2.5 ? 0 : -Math.min(v.driver.b, 0.8 + v.speed * 0.3));
    }
    if (v.panic && v.panicAcc < 0) v.acc = Math.min(v.acc, v.panicAcc);
    else if (v.panic && v.panicAcc > 0 && v.acc > -v.driver.b && v.speed < 1.5 * vWant(v)) v.acc = Math.max(v.acc, v.panicAcc);
  }

  // Dodging the player. A driver watches the player's course (curving as the player steers) against its own over the
  // next AVOID_NOTICE seconds. If they would meet (closer than AVOID_MARGIN), it has seen the stretch of road the player
  // will sweep across while level with it, and reacts once it has seen that for its reaction time: it steers the least
  // it must, right or left of its lane, to clear that stretch (the side the road and the traffic around it leave room
  // on; on a near tie the right, away from oncoming traffic), braking as it does, or braking hard if there is no way
  // out. From behind, it floors it instead. It sounds its horn as it reacts, and judges again every frame, so a player
  // who swerves the same way isn't driven into; it keeps up its manoeuvre until the danger has passed for AVOID_HOLD.
  // (from upstream)
  function react(v, dt) {
    if (!player.active || v.impactTime > 0 || clock < v.shaken) {
      calm(v);
      return;
    }
    const d = assess(v);
    if (d.time < AVOID_NOTICE) v.lastDanger = clock;
    if (!v.panic) {
      if (d.time >= AVOID_NOTICE) {
        v.alarm = 0;
        return;
      }
      v.alarm += dt;
      if (v.alarm < v.reaction) return;
      v.panic = true;
      v.warning = true;
    } else if (clock - v.lastDanger > AVOID_HOLD) {
      calm(v);
      return;
    }
    if (d.time < AVOID_NOTICE) dodge(v, d);
  }

  function calm(v) {
    v.panic = v.warning = false;
    v.evade = v.evadeSide = v.panicAcc = v.alarm = 0;
  }

  // The player's position and heading t seconds on, at its speed and turning as it is (no faster than people keep
  // turning: AVOID_TURN)
  const course = { x: 0, z: 0, fx: 0, fz: 1 };
  function predictPlayer(t, out) {
    const w = clamp(player.yawRate, -AVOID_TURN, AVOID_TURN);
    const a = w * t;
    const sin = Math.sin(a), cos = Math.cos(a);
    if (Math.abs(a) < 1e-4) {
      out.x = player.x + player.vx * t;
      out.z = player.z + player.vz * t;
    } else {
      // its velocity, turning through a as it goes, integrated
      out.x = player.x + (player.vx * sin + player.vz * (1 - cos)) / w;
      out.z = player.z + (player.vx * (cos - 1) + player.vz * sin) / w;
    }
    out.fx = player.fx * cos + player.fz * sin;
    out.fz = player.fz * cos - player.fx * sin;
    return out;
  }

  // How v and the player would meet, both keeping on as they go (v down its path at its speed): seconds until the
  // player would come within AVOID_MARGIN of v (Infinity if not within AVOID_NOTICE), whether at v's front or from
  // behind, whether crossing v's way, and the stretch of road across v's path the player sweeps while level with it
  // ([lo, hi], metres right of v's path, the player's width included)
  const danger = { time: Infinity, front: true, crossing: false, lo: 0, hi: 0 };
  function assess(v) {
    danger.time = Infinity;
    if (!player.active || Math.abs(player.x - v.x) > 90 || Math.abs(player.z - v.z) > 90) return danger;
    // v's path through where it is (dl is measured from it), along (tx, tz), to the right (-tz, tx)
    const ox = v.x + v.tz * v.dl, oz = v.z - v.tx * v.dl;
    let lo = Infinity, hi = -Infinity;
    for (let k = 0; k * AVOID_STEP <= AVOID_NOTICE + 1e-6; k++) {
      const t = k * AVOID_STEP;
      predictPlayer(t, course);
      const rx = course.x - ox, rz = course.z - oz;
      const along = rx * v.tx + rz * v.tz - v.speed * t;
      const across = rz * v.tx - rx * v.tz;
      // the player's half extents along and across v's path, as it is turned
      const c = Math.abs(course.fx * v.tx + course.fz * v.tz), s = Math.abs(course.fz * v.tx - course.fx * v.tz);
      if (Math.abs(along) > v.half + player.halfL * c + player.halfW * s + AVOID_MARGIN) continue;
      const half = player.halfL * s + player.halfW * c;
      lo = Math.min(lo, across - half);
      hi = Math.max(hi, across + half);
      if (danger.time === Infinity && Math.abs(across - v.dl) < half + spread(v) + AVOID_MARGIN) {
        danger.time = t;
        // (coming at v rather than catching up with it from behind)
        danger.front = player.vx * v.tx + player.vz * v.tz < v.speed;
        // the player coming across v's way rather than along it
        danger.crossing = Math.abs(player.vz * v.tx - player.vx * v.tz) > Math.abs(player.vx * v.tx + player.vz * v.tz);
      }
    }
    danger.lo = lo;
    danger.hi = hi;
    return danger;
  }

  // How far v reaches across its path either side, as it is turned (at an angle, its corners reach further)
  function spread(v) {
    return v.halfWidth * Math.cos(v.nose) + v.half * Math.abs(Math.sin(v.nose));
  }

  // Get out of the way the danger leaves (see react), the way that gets it clear soonest: each way out is how far it
  // must move across, how much of that the road and the traffic around it leave room for, and whether it can make it
  // in time; round the player's far side (across its path) only if it can. Sticking to the way it has taken unless the
  // other is clearly better (the right on a near tie), a little further than it must if it can. Braking lightly as it
  // swerves (a car can only move across as fast as it moves along: AVOID_BRAKE), hard for a player crossing its way or
  // with no way clear (edging away from the player as far as there is room then); flooring it for a player coming up
  // from behind
  function dodge(v, d) {
    const need = v.halfWidth + AVOID_MARGIN;
    // the nearest places clear of the player's stretch either side, in metres right of v's path
    const right = d.hi + need, left = d.lo - need;
    const t = Math.max(d.time, 0.5);
    // how far it can move across in that time: at about the tires' grip, no faster than its speed lets it, after the
    // moment it takes to turn the wheel
    const steering = Math.max(0, t - 0.3);
    const reach = Math.min(0.35 * v.driver.grip * steering * steering, 0.45 * v.speed * steering);
    const middle = (d.lo + d.hi) / 2;
    let side = 0, move = 0, room = 0, best = Infinity;
    for (const s of [1, -1]) {
      const m = s > 0 ? Math.max(0, right - v.dl) : Math.max(0, v.dl - left);
      if ((middle - v.dl) * s > 0.4 && m >= reach) continue; // (the player clearly that side)
      let r = 0;
      for (const f of [1, 0.75, 0.5, 0.25]) {
        if (m * f < AVOID_REACH && clearTo(v, v.dl + s * m * f, t)) {
          r = m * f;
          break;
        }
      }
      if (r === 0 && m > 0) continue;
      const bias = v.evadeSide === s ? AVOID_SWITCH : !v.evadeSide && s > 0 ? 0.5 : 0;
      const cost = 3 * (m - r) + m + Math.max(0, m - reach) - bias;
      if (cost < best) {
        best = cost;
        side = s;
        move = m;
        room = r;
      }
    }
    v.evadeSide = side;
    const clear = side !== 0 && room >= move;
    if (!clear) {
      v.evade = v.dl + side * room;
    } else {
      const goal = side > 0 ? right : left;
      const further = goal + side * AVOID_MARGIN;
      const aim = Math.abs(further - v.dl) < AVOID_REACH && clearTo(v, further, t) ? further : goal;
      v.evade = side > 0 ? Math.max(v.dl, aim) : Math.min(v.dl, aim);
    }
    if (!d.front) v.panicAcc = 1.5 * v.driver.a;
    else v.panicAcc = clear && !d.crossing ? -AVOID_BRAKE : -v.driver.bMax;
  }

  // Could v be `target` metres right of its path for the next t seconds: its outer side on the road (with room to
  // spare for overshooting a little), and clear of the vehicles around it as they go on?
  function clearTo(v, target, t) {
    const ox = v.x + v.tz * v.dl, oz = v.z - v.tx * v.dl;
    const outer = target + Math.sign(target - v.dl || 1) * (v.halfWidth + 0.4);
    for (const a of [0, v.half, v.half + v.speed * t]) {
      if (!network.isRoadClear(ox + v.tx * a - v.tz * outer, oz + v.tz * a + v.tx * outer, 0.2)) return false;
    }
    for (const o of vehicles) {
      if (o === v || !o.edge) continue;
      const rx = o.x - ox, rz = o.z - oz;
      if (Math.abs(rx) > 60 || Math.abs(rz) > 60) continue;
      const heading = o.yaw + o.yawOffset;
      const fx = Math.sin(heading), fz = Math.cos(heading);
      const c = Math.abs(fx * v.tx + fz * v.tz), s = Math.abs(fz * v.tx - fx * v.tz);
      for (const tt of [0, t * 0.5, t]) {
        const x = rx + (fx * o.speed + o.vx) * tt, z = rz + (fz * o.speed + o.vz) * tt;
        const along = x * v.tx + z * v.tz - v.speed * tt;
        const across = z * v.tx - x * v.tz;
        if (Math.abs(along) < v.half + o.half * c + o.halfWidth * s
          && Math.abs(across - target) < v.halfWidth + o.halfWidth * c + o.half * s + 0.3) return false;
      }
    }
    return true;
  }

  // How far right (side 1) or left (-1) of its lane centre v can swerve: well over, a little, or not at all, as far as
  // the road is clear beside it there and a little way ahead
  function swerveRoom(v, side) {
    const rx = -v.tz;
    const rz = v.tx;
    for (const r of [2.2, 1.2]) {
      const off = side * (r + v.halfWidth) - v.dl;
      let clear = true;
      for (const a of [0, v.half + v.speed * 0.6]) {
        if (!network.isRoadClear(v.x + rx * off + v.tx * a, v.z + rz * off + v.tz * a, 0.2)) clear = false;
      }
      if (clear) return r;
    }
    return 0;
  }

  // Front bumper at the stop line: cross if allowed, or if going too fast to stop; otherwise wait there
  function enter(v) {
    const e = v.edge;
    if (!mayEnter(v, 0)) {
      const j = v.move.out[v.lane];
      if (v.speed < 4 || j < 0) {
        v.s = e.len - v.half;
        v.speed = 0;
        return;
      }
      v.out = j;
      v.yielding = false;
    }
    v.cs = v.s - e.len;
    v.conn = connector(e, v.lane, v.move.to, v.out);
    claim(v); // at once, so vehicles deciding later this frame know
  }

  function leave(v) {
    if (v.move.to.closed && !leave.warned) { leave.warned = true; log(`[road work] a car turned into closed ${v.move.to.street} from ${v.edge.street} (${v.route ? 'on a route' : v.bus ? 'bus' : 'car'})`); }
    v.s = v.cs - v.conn.len;
    if (v.tail) { v.backEdge = v.edge; v.backLane = v.lane; } // (Lamp: its trailer still coming off it)
    v.edge = v.move.to;
    v.lane = v.out;
    v.trail = v.conn; // the rear axle is still on it
    if (v.route) {
      if (v.route.edges[v.ri + 1] === v.edge) v.ri++;
      else v.route = null; // off its route (the end of it, or a lane that couldn't take the turn)
    }
    v.conn = null;
    v.commit = null;
    v.move = chooseMove(v, false);
  }

  function drive(v, dt) {
    v.laneTimer -= dt;
    if (v.laneTimer <= 0) {
      v.laneTimer = 0.4 + Math.random() * 0.3;
      changeLanes(v);
    }
    accelerate(v);
    // a bike whose rider was thrown off coasts to a stop and lies there till they're back on
    if (v.riderOff) { v.acc = -6; v.impactTime = Math.max(v.impactTime, 0.3); }
    // Give the driver a moment to recover after an impact before accelerating again.
    v.impactTime = Math.max(0, v.impactTime - dt);
    if (v.impactTime > 0) v.acc = Math.min(0, v.acc);
    // after a crash: to a stop, and staying there for a while (see impact)
    if (clock < v.shaken) v.acc = Math.min(v.acc, -0.75 * v.driver.bMax);
    const speed = v.speed;
    v.speed = Math.max(0, v.speed + v.acc * dt);
    let ds = v.speed * Math.cos(v.nose) * dt; // (along its path, heading off it as it may be)
    if (v.impactTime === 0 && ds > v.gap - 0.3) {
      // never into the vehicle ahead
      ds = Math.max(0, v.gap - 0.3);
      v.speed = Math.min(v.speed, v.leaderSpeed);
    }
    v.acc = Math.max(-9, (v.speed - speed) / dt); // as driven, for the body to pitch with: none standing still
    v.wait = v.speed < 0.5 ? v.wait + dt : 0;
    if (!v.conn) {
      v.s += ds;
      if (v.s + v.half >= v.edge.len) enter(v);
    } else {
      v.cs += ds;
      if (v.cs >= v.conn.len) leave(v);
    }
    steer(v, dt);
  }

  // The driver at the wheel. It steers for the bend in its path a moment ahead (on through the intersection ahead the
  // way it plans to cross it), to head along its path, and back onto it: onto its lane centre after lane changes and
  // knocks, or right of it by however far it swerves out of the player's way (Stanley steering). It turns the front
  // wheels no faster than a person does and no further than it is comfortable with (or, in a panic, than the tyres
  // grip). The car turns only as fast as its front wheels turn it, the tyres sliding at their grip; a knock's spin
  // turns it too, the tyres scrubbing that off. Heading off its path, it drifts across it.
  const bendA = { x: 0, z: 0, dx: 0, dz: 1 };
  const bendB = { x: 0, z: 0, dx: 0, dz: 1 };
  function steer(v, dt) {
    const panic = !!v.evade;
    const wheelbase = 2 * v.axle;
    const c = v.conn ? v.cs : v.s;
    // the bend a moment ahead, as the wheel takes a while to turn: its curvature (to the left) over 2 m
    const ahead = v.axle + 0.5 * v.speed;
    previewPoint(v, c + ahead, bendA);
    previewPoint(v, c + ahead + 2, bendB);
    let bend = Math.atan2(bendB.dx, bendB.dz) - Math.atan2(bendA.dx, bendA.dz);
    bend -= Math.round(bend / (Math.PI * 2)) * Math.PI * 2;
    // ...plus how far right of its path it heads, and how far right of where it should be it is (nose and dl - evade)
    const off = v.dl - (v.evade || (clock < v.pullUntil ? v.pullOff : v.passing ? v.passing.off : centreTarget(v)));
    const want = Math.atan((wheelbase * bend) / 2) + v.nose + Math.atan(((panic ? 3 : 1.2) * off) / (1 + v.speed));
    const lateral = panic ? v.driver.grip : 1.3 * v.driver.aLat; // the sideways acceleration it steers up to
    const most = Math.min(v.driver.lock, Math.atan((lateral * wheelbase) / Math.max(v.speed * v.speed, 1e-3)));
    const rate = v.driver.steerRate * (panic ? 3.5 : clamp(8 / Math.max(v.speed, 1), 1, 3)) * dt;
    v.delta += clamp(clamp(want, -most, most) - v.delta, -rate, rate);
    const slide = v.driver.grip / Math.max(v.speed, 0.1);
    v.yawRate = clamp((v.speed * Math.tan(v.delta)) / wheelbase, -slide, slide);
    v.yaw += (v.yawRate + v.yawVel) * dt;
    v.yaw -= Math.round(v.yaw / (Math.PI * 2)) * Math.PI * 2;
    v.yawVel -= Math.sign(v.yawVel) * Math.min(Math.abs(v.yawVel), SPIN_FRICTION * dt); // (the tires scrubbing a spin off)
    // across its path, heading off it (nose: how far right of its path it heads)
    let nose = Math.atan2(v.tx, v.tz) - v.yaw;
    nose -= Math.round(nose / (Math.PI * 2)) * Math.PI * 2;
    v.dlv = v.speed * Math.sin(nose);
    v.dl += v.dlv * dt;
  }

  // Point and direction c metres along v's path, as pathPoint, but on through the intersection ahead the way v plans
  // to cross it
  function previewPoint(v, c, out) {
    const e = v.edge;
    const j = v.conn || c <= e.len ? -1 : v.move.out[v.lane];
    if (!(j >= 0)) return pathPoint(v, c, out);
    const k = connector(e, v.lane, v.move.to, j);
    if (c - e.len <= k.len) return curvePoint(k, c - e.len, out);
    return lanePoint(v.move.to, j, c - e.len - k.len, out);
  }

  // Point and direction at distance c along v's path: its lane, the curve through the intersection, and the
  // lane after it (or, just out of an intersection, the curve it came along)
  function lanePoint(e, i, s, out) {
    out.x = e.sx + e.dx * s + e.rx * e.lanes[i];
    out.z = e.sz + e.dz * s + e.rz * e.lanes[i];
    out.dx = e.dx;
    out.dz = e.dz;
    return out;
  }
  function pathPoint(v, c, out) {
    const e = v.edge;
    if (v.conn) {
      if (c < 0) return lanePoint(e, v.lane, e.len + c, out);
      if (c > v.conn.len) return lanePoint(v.move.to, v.out, c - v.conn.len, out);
      return curvePoint(v.conn, c, out);
    }
    if (c < 0 && v.trail) return curvePoint(v.trail, v.trail.len + c, out);
    return lanePoint(e, v.lane, c, out);
  }

  // World position from where v is along its path (dl to the right of it), the path's direction there, and how far
  // right of it v heads (nose)
  const at = { x: 0, z: 0, dx: 0, dz: 0 };
  function locate(v) {
    pathPoint(v, v.conn ? v.cs : v.s, at);
    v.tx = at.dx;
    v.tz = at.dz;
    let dl = v.curb ? v.dl + CURB_OFFSET : v.dl;
    // Lamp: a bicycle or scooter in the outermost lane of a street with a bike lane rides in the bike lane (the right
    // half of a two-way one), easing over from the curb side of the lane in the first and last 8 m of the street
    const e = v.edge;
    if (v.curb && !v.conn && e.bikeR > 0 && v.lane === e.lanes.length - 1) {
      const want = e.half - (e.parkR || 0) - (e.bk & 512 ? 0.75 : 0.85) - e.lanes[v.lane];
      const t = Math.max(0, Math.min(1, v.s / 8, (e.len - v.s) / 8));
      dl += (want - CURB_OFFSET) * t;
    }
    v.x = at.x - at.dz * dl;
    v.z = at.z + at.dx * dl;
    const nose = Math.atan2(at.dx, at.dz) - v.yaw;
    v.nose = nose - Math.round(nose / (Math.PI * 2)) * Math.PI * 2;
  }

  // Move v along and across its path by (dx, dz), as far as the road allows: along within its path, across until its
  // side meets the curb (or SHOVE_REACH from its lane). Returns whether the curb stopped it
  function shove(v, dx, dz) {
    if (v.edge === TRAIL_EDGE) { trailRides.shove(v, dx, dz); return false; }
    const along = dx * v.tx + dz * v.tz;
    if (v.conn) v.cs = clamp(v.cs + along, -v.half, v.conn.len - 0.01);
    else v.s = clamp(v.s + along, 0, v.edge.len - v.half);
    const to = clamp(v.dl + dz * v.tx - dx * v.tz, -SHOVE_REACH, SHOVE_REACH);
    let blocked = false;
    if (to !== v.dl && !sideOnRoad(v, to)) {
      // as far as it fits
      let lo = 0, hi = 1;
      for (let k = 0; k < 6; k++) {
        const mid = (lo + hi) / 2;
        if (sideOnRoad(v, v.dl + (to - v.dl) * mid)) lo = mid;
        else hi = mid;
      }
      v.dl += (to - v.dl) * lo;
      blocked = true;
    } else {
      v.dl = to;
    }
    locate(v);
    return blocked;
  }

  // Would v's side (the one towards `dl`) still be on the road, front and back, `dl` metres right of its path?
  const sidePoint = { x: 0, z: 0, dx: 0, dz: 1 };
  function sideOnRoad(v, dl) {
    pathPoint(v, v.conn ? v.cs : v.s, sidePoint);
    const outer = dl + Math.sign(dl - v.dl) * v.halfWidth;
    for (const a of [-0.8 * v.half, 0.8 * v.half]) {
      const x = sidePoint.x + sidePoint.dx * a - sidePoint.dz * outer;
      const z = sidePoint.z + sidePoint.dz * a + sidePoint.dx * outer;
      if (!network.isRoadClear(x, z, 0.05)) return false;
    }
    return true;
  }

  // Lamp: a tow vehicle's trailer (trailers.js): pinned at its hitch, its axle rolling after it (towStep), so it cuts
  // in on a turn; held within OFFTRACK of the path the tow vehicle drove (a driver swings wide for it), read back along
  // the lane, the curve through the junction behind and the road before it
  const hitchZ = (v) => (v.bodyType === 'semi' ? TRACTOR.kingpin : PICKUP_HITCH);
  const behind = { x: 0, z: 0, dx: 0, dz: 1 };
  function pathBehind(v, c, out) {
    if (v.conn) return c >= -v.edge.len ? pathPoint(v, c, out) : null;
    if (c >= 0) return lanePoint(v.edge, v.lane, c, out);
    if (v.trail && c >= -v.trail.len) return curvePoint(v.trail, v.trail.len + c, out);
    const b = v.backEdge;
    if (v.trail && b && c >= -v.trail.len - b.len) return lanePoint(b, v.backLane, b.len + v.trail.len + c, out);
    return null;
  }
  function straightenTrailer(v) {
    const yaw = v.yaw + v.yawOffset, h = hitchZ(v), L = TRAILERS[v.trailer].axle, t = v.tr;
    t.hx = v.x + Math.sin(yaw) * h;
    t.hz = v.z + Math.cos(yaw) * h;
    const p = pathBehind(v, (v.conn ? v.cs : v.s) + h - L, behind);
    if (p) {
      const ax = p.x - p.dz * v.dl, az = p.z + p.dx * v.dl, d = Math.hypot(t.hx - ax, t.hz - az);
      if (d > 0.5) { t.yaw = Math.atan2(t.hx - ax, t.hz - az); t.ax = t.hx - Math.sin(t.yaw) * L; t.az = t.hz - Math.cos(t.yaw) * L; return; }
    }
    towStraight(t, t.hx, t.hz, yaw, L);
  }
  function pullTrailer(v) {
    const yaw = v.yaw + v.yawOffset, h = hitchZ(v), L = TRAILERS[v.trailer].axle, t = v.tr;
    const hx = v.x + Math.sin(yaw) * h, hz = v.z + Math.cos(yaw) * h;
    if (Math.abs(hx - t.hx) + Math.abs(hz - t.hz) > 8) { straightenTrailer(v); return; }
    towStep(t, hx, hz, L);
    t.hx = hx; t.hz = hz;
    const p = pathBehind(v, (v.conn ? v.cs : v.s) + h - L, behind);
    if (!p) return;
    const px = p.x - p.dz * v.dl, pz = p.z + p.dx * v.dl, dx = t.ax - px, dz = t.az - pz, d = Math.hypot(dx, dz), most = OFFTRACK[v.bodyType] ?? 0.6;
    if (d <= most) return;
    const ax = px + (dx / d) * most, az = pz + (dz / d) * most;
    t.yaw = Math.atan2(hx - ax, hz - az);
    t.ax = hx - Math.sin(t.yaw) * L;
    t.az = hz - Math.cos(t.yaw) * L;
  }
  // its box against the player: the trailer's middle, heading, size and weight, moving as its hitch does
  function readTrailerBody(v, body) {
    const t = v.tr, s = TRAILERS[v.trailer], sn = Math.sin(t.yaw), cs = Math.cos(t.yaw);
    body.x = t.hx + sn * s.mid; body.z = t.hz + cs * s.mid;
    body.prevX = body.x - (v.x - v.prevX); body.prevZ = body.z - (v.z - v.prevZ);
    body.sin = sn; body.cos = cs;
    body.halfW = s.halfW; body.halfL = s.halfL;
    body.mass = s.mass;
    body.vx = sn * v.speed; body.vz = cs * v.speed;
    body.angularVel = 0;
  }

  // Steering shown on the front wheels, turn signals, and body pitch & roll from acceleration & turning (the heading
  // itself is the driver's doing, see steer)
  function pose(v, dt) {
    v.steer = v.delta;

    const turn = v.move.turn;
    if (v.evade) v.blink = 0; // no time to signal a swerve
    else if (v.centre) v.blink = -1; // (Lamp: moving over into the centre turn lane, and waiting there, to turn left)
    else if (v.passing) v.blink = Math.abs(v.dl - v.passing.off) < 0.6 ? 0 : v.dl > v.passing.off ? -1 : 1; // (Lamp: out round, and back)
    else if (Math.abs(v.dl) > 0.3 && Math.abs(v.dlv) > 0.05) v.blink = v.dl > 0 ? -1 : 1;
    else if (turn !== 'S' && (v.conn || v.edge.len - v.s < 35)) v.blink = turn === 'R' ? 1 : -1;
    else v.blink = 0;

    v.pitchVel += ((-0.008 * v.acc - v.pitch) * 68.0 - v.pitchVel * 10.8) * dt;
    v.pitch = clamp(v.pitch + v.pitchVel * dt, -0.22, 0.22);
    // a car's body rolls out of a bend; a motorcycle leans into it
    const rollTo = v.moto ? clamp(-Math.atan(v.speed * v.yawRate / 9.8), -0.6, 0.6) : 0.01 * v.speed * v.yawRate;
    v.rollVel += ((rollTo - v.roll) * 68.0 - v.rollVel * 10.8) * dt;
    v.roll = clamp(v.roll + v.rollVel * dt, v.moto ? -0.6 : -0.26, v.moto ? 0.6 : 0.26);
  }

  // Knock velocity from collisions (a sideways slide, a roll backwards) carries v along and across its path until the
  // tires' grip stops it (SLIDE_FRICTION), or sideways, the curb does
  function knock(v, dt) {
    if (v.vx === 0 && v.vz === 0) return;
    if (shove(v, v.vx * dt, v.vz * dt)) {
      const across = v.vz * v.tx - v.vx * v.tz;
      v.vx += v.tz * across;
      v.vz -= v.tx * across;
    }
    const k = Math.hypot(v.vx, v.vz);
    const keep = Math.max(0, k - SLIDE_FRICTION * dt) / (k || 1);
    v.vx *= keep;
    v.vz *= keep;
  }

  const contactA = {}, contactB = {}, vehicleHit = {};
  const impacted = [];
  let collisionStep = 0;

  function readTrafficBody(v, body) {
    const heading = v.yaw + v.yawOffset;
    body.x = v.x; body.z = v.z;
    body.prevX = v.prevX; body.prevZ = v.prevZ;
    body.sin = Math.sin(heading); body.cos = Math.cos(heading);
    body.halfW = v.halfWidth;
    // Vehicles without their own collision size & mass count as sedans
    body.halfL = v.halfL ?? 2.18;
    body.mass = v.mass ?? 1600;
    body.vx = body.sin * v.speed + v.vx;
    body.vz = body.cos * v.speed + v.vz;
    body.angularVel = v.yawRate + v.yawVel;
  }

  function writeTrafficVelocity(v, body) {
    // Keep longitudinal momentum in the driving speed, so it does not disappear
    // with the short-lived tire slip. Traffic can be knocked backwards too.
    const hx = Math.sin(v.yaw + v.yawOffset);
    const hz = Math.cos(v.yaw + v.yawOffset);
    v.speed = Math.max(0, body.vx * hx + body.vz * hz);
    v.vx = body.vx - hx * v.speed;
    v.vz = body.vz - hz * v.speed;
    // the spin turns its heading (see steer)
    v.yawVel = body.angularVel - v.yawRate;
  }

  // A knock's toll on v, its velocity changed by `speed` along (nx, nz): the suspension's jolt, a moment off the
  // throttle, and after a real crash (over CRASH_SPEED) the driver stopping, hazards on, for 4 to 7 s (see drive,
  // writeLampState). (Not a cruiser after the player: it keeps on after them)
  function impactSuspension(v, nx, nz, speed) {
    const along = nx * v.tx + nz * v.tz;
    const across = nx * v.tz - nz * v.tx;
    const kick = Math.min(10, speed);
    v.pitchVel += along * kick * 0.12;
    v.rollVel -= across * kick * 0.16;
    v.impactTime = Math.max(v.impactTime, 0.8);
    if (speed > CRASH_SPEED && !v.chase) v.shaken = Math.max(v.shaken, clock + 4 + Math.min(3, (speed - CRASH_SPEED) * 0.5));
  }

  const _rb = { x: 0, z: 0, yaw: 0, y: 0 }, _rbList = [_rb], rollbacksOut = [];
  function collideWithPlayer(v, player) {
    const pe = player.entity;
    const reach = v.half + player.halfL + player.halfW;
    const prevX = pe.prevX ?? pe.position.x, prevZ = pe.prevZ ?? pe.position.z;
    const dx = pe.position.x - prevX - v.x + v.prevX;
    const dz = pe.position.z - prevZ - v.z + v.prevZ;
    if (Math.abs(pe.position.x - v.x) > reach + Math.abs(dx)
      || Math.abs(pe.position.z - v.z) > reach + Math.abs(dz)) return;
    if (apart(pe.position.y, v)) return; // (Lamp: over or under it, on an overpass)
    // Lamp: up on a rollback's bed, or its cab's roof, or lined up behind it coming onto the bed: driven on, not into
    if (v.bodyType === 'rollback') {
      const rot = v.yaw + v.yawOffset, sn = Math.sin(rot), cs = Math.cos(rot);
      const dx = pe.position.x - v.x, dz = pe.position.z - v.z, lz = dx * sn + dz * cs, lat = dx * cs - dz * sn;
      if (Math.abs(lat) < ROLLBACK.bedW / 2 + 0.3 && lz > ROLLBACK.tail - player.halfL - 2) {
        _rb.x = v.x; _rb.z = v.z; _rb.yaw = rot; _rb.y = v._gy ?? pe.position.y; _rb.pitch = (v._tp ?? 0) - v.pitch;
        const on = rollbackTop(_rbList, pe.position.x, pe.position.z, pe.position.y + 0.6, 0.3);
        const top = on > -Infinity ? on : lz < ROLLBACK.tail ? _rb.y + lz * Math.sin(_rb.pitch) : Infinity;
        if (pe.position.y > top - 1) return;
      }
    }
    const a = contactA, b = contactB, hit = vehicleHit;
    const heading = pe.heading || 0;
    a.x = pe.position.x; a.z = pe.position.z;
    a.prevX = prevX; a.prevZ = prevZ;
    a.sin = Math.sin(heading); a.cos = Math.cos(heading);
    a.halfW = player.halfW; a.halfL = player.halfL;
    a.mass = pe.mass ?? (pe.type === 'car' ? (pe.bike ? pe.drive?.mass || 300 : 1700) : pe.type === 'cyclist' ? 95 : 80);
    a.vx = a.sin * (pe.speed || 0) + (pe.vx || 0);
    a.vz = a.cos * (pe.speed || 0) + (pe.vz || 0);
    a.angularVel = pe.type === 'car' ? pe.angularVel || 0 : 0;
    readTrafficBody(v, b);
    if (!sweptVehicleContact(a, b, hit) && !vehicleContact(a, b, hit)) return;
    // how fast the car itself comes at them: walking or riding into a car that's standing still knocks nobody down
    const carComing = b.vx * hit.nx + b.vz * hit.nz;
    // the cruiser coming straight at them off its lane (homeIn): as solid as any car, but it holds its line, the
    // player bounced off it and it slowed, since a shove would put it back on its lane, which read as it vanishing
    if (v.homing) {
      const vx0 = b.vx, vz0 = b.vz;
      const speed = resolveVehicleContact(a, b, hit);
      pe.position.x = hit.ax + hit.nx * hit.depth;
      pe.position.z = hit.az + hit.nz * hit.depth;
      if (pe.mesh) pe.mesh.position.copy(pe.position);
      if (speed <= 0) return;
      const lost = Math.hypot(b.vx - vx0, b.vz - vz0);
      v.speed = Math.max(0, (v.speed || 0) - lost);
      pe.speed = a.vx * a.sin + a.vz * a.cos;
      if (pe.type === 'car') {
        pe.vx = a.vx - a.sin * pe.speed;
        pe.vz = a.vz - a.cos * pe.speed;
        pe.angularVel = a.angularVel;
      }
      impactSuspension(v, -hit.nx, -hit.nz, hit.impulse / b.mass);
      if (pe.type !== 'person') reportCollision(pe, v, hit.x, 0.58, hit.z, hit.nx, hit.nz, speed);
      // (not someone already lying in the road: knocked on again every half second, they convulsed; and a trail rider
      // never knocks the player down: b2b-riders.js brakes for them, and a touch is a bump)
      if ((pe.type === 'person' || (pe.type === 'cyclist' && speed > CYCLIST_STRUCK)) && !pe.fallen && v.edge !== TRAIL_EDGE && speed > 3.5 && carComing > 3) playerStruck?.(hit.nx * speed, hit.nz * speed, speed, pe.type, player.who);
      if (speed > 2.2) spawnCollisionSparks(hit.x, 0.58, hit.z, hit.nx, hit.nz, speed);
      return;
    }
    const speed = resolveVehicleContact(a, b, hit);
    const pShare = b.mass / (a.mass + b.mass);
    pe.position.x = hit.ax + hit.nx * hit.depth * pShare;
    pe.position.z = hit.az + hit.nz * hit.depth * pShare;
    shove(v, hit.bx - v.x - hit.nx * hit.depth * (1 - pShare), hit.bz - v.z - hit.nz * hit.depth * (1 - pShare));
    // A route boundary can prevent traffic taking its full share of the correction.
    const remainder = Math.max(0, hit.depth * (1 - pShare) + (v.x - hit.bx) * hit.nx + (v.z - hit.bz) * hit.nz);
    pe.position.x += hit.nx * remainder;
    pe.position.z += hit.nz * remainder;
    if (pe.mesh) pe.mesh.position.copy(pe.position);
    if (speed <= 0) return;

    writeTrafficVelocity(v, b);
    pe.speed = a.vx * a.sin + a.vz * a.cos;
    if (pe.type === 'car') {
      pe.vx = a.vx - a.sin * pe.speed;
      pe.vz = a.vz - a.cos * pe.speed;
      pe.angularVel = a.angularVel;
      const kick = Math.min(12, hit.impulse / a.mass);
      pe.pitchVel += (hit.nx * a.sin + hit.nz * a.cos) * kick * 0.16;
      pe.rollVel -= (hit.nx * a.cos - hit.nz * a.sin) * kick * 0.2;
      pe.heaveVel += Math.min(0.7, kick * 0.06);
    }
    impactSuspension(v, -hit.nx, -hit.nz, hit.impulse / b.mass);
    if (pe.type !== 'person') reportCollision(pe, v, hit.x, 0.58, hit.z, hit.nx, hit.nz, speed);
    // the player on foot or on the bike, hit hard enough to go down: flung the way the car pushed them
    // (not someone already lying in the road: knocked on again every half second, they convulsed; and a trail rider
    // never knocks the player down: b2b-riders.js brakes for them, and a touch is a bump)
    if ((pe.type === 'person' || (pe.type === 'cyclist' && speed > CYCLIST_STRUCK)) && !pe.fallen && v.edge !== TRAIL_EDGE && speed > 3.5 && carComing > 3) playerStruck?.(hit.nx * speed, hit.nz * speed, speed, pe.type, player.who);
    // a motorbike into a car (or a car into it) hard: its rider goes flying
    else if (pe.bike && speed > 7) playerStruck?.(hit.nx * speed, hit.nz * speed, speed, 'motorbike', player.who);
    if (speed > 2.2) spawnCollisionSparks(hit.x, 0.58, hit.z, hit.nx, hit.nz, speed);
    // a bike, scooter or board hit hard by the player's car or motorbike: its rider goes flying
    if (v.riderRig && !v.riderOff && pe.type === 'car' && speed > 4.5) throwRider(v, a.vx, a.vz, hit, speed);
    // Lamp: a car into a car hard: each rides its share of the hit out as a rigid body (main.js, car-tumble.js), this
    // one taken out of traffic as a wreck where it's left
    else if (pe.type === 'car' && !pe.bike && hardHit) hardHit(v, pe, hit, hit.impulse / a.mass, hit.impulse / b.mass, b);
  }

  // Lamp: the player against a traffic rig's trailer: pushed off it (it's far the heavier), the trailer swung about its
  // hitch by its share, and the rig slowed by what the hit took out of the trailer's way
  const trailerA = {}, trailerB = {};
  function collideTrailer(v, player) {
    const pe = player.entity, t = v.tr, s = TRAILERS[v.trailer];
    const cx = t.hx + Math.sin(t.yaw) * s.mid, cz = t.hz + Math.cos(t.yaw) * s.mid;
    const reach = s.halfL + player.halfL + player.halfW + 1;
    if (Math.abs(pe.position.x - cx) > reach || Math.abs(pe.position.z - cz) > reach) return;
    if (apart(pe.position.y, v)) return;
    const a = trailerA, b = trailerB, hit = vehicleHit;
    const heading = pe.heading || 0;
    a.x = pe.position.x; a.z = pe.position.z;
    a.prevX = pe.prevX ?? a.x; a.prevZ = pe.prevZ ?? a.z;
    a.sin = Math.sin(heading); a.cos = Math.cos(heading);
    a.halfW = player.halfW; a.halfL = player.halfL;
    a.mass = pe.mass ?? (pe.type === 'car' ? (pe.bike ? pe.drive?.mass || 300 : 1700) : pe.type === 'cyclist' ? 95 : 80);
    a.vx = a.sin * (pe.speed || 0) + (pe.vx || 0);
    a.vz = a.cos * (pe.speed || 0) + (pe.vz || 0);
    a.angularVel = pe.type === 'car' ? pe.angularVel || 0 : 0;
    readTrailerBody(v, b);
    if (!sweptVehicleContact(a, b, hit) && !vehicleContact(a, b, hit)) return;
    const carComing = b.vx * hit.nx + b.vz * hit.nz;
    const vx0 = b.vx, vz0 = b.vz;
    const speed = resolveVehicleContact(a, b, hit);
    const pShare = b.mass / (a.mass + b.mass);
    pe.position.x = hit.ax + hit.nx * hit.depth * pShare;
    pe.position.z = hit.az + hit.nz * hit.depth * pShare;
    if (pe.mesh) pe.mesh.position.copy(pe.position);
    // the trailer's share swings it about its hitch
    const push = hit.depth * (1 - pShare);
    t.ax -= hit.nx * push; t.az -= hit.nz * push;
    t.yaw = Math.atan2(t.hx - t.ax, t.hz - t.az);
    if (speed <= 0) return;
    v.speed = Math.max(0, v.speed - Math.abs((b.vx - vx0) * Math.sin(t.yaw) + (b.vz - vz0) * Math.cos(t.yaw)) * 0.5);
    pe.speed = a.vx * a.sin + a.vz * a.cos;
    if (pe.type === 'car') {
      pe.vx = a.vx - a.sin * pe.speed;
      pe.vz = a.vz - a.cos * pe.speed;
      pe.angularVel = a.angularVel;
    }
    if (pe.type !== 'person') reportCollision(pe, v, hit.x, 0.58, hit.z, hit.nx, hit.nz, speed);
    if ((pe.type === 'person' || (pe.type === 'cyclist' && speed > CYCLIST_STRUCK)) && !pe.fallen && speed > 3.5 && carComing > 3) playerStruck?.(hit.nx * speed, hit.nz * speed, speed, pe.type, player.who);
    else if (pe.bike && speed > 7) playerStruck?.(hit.nx * speed, hit.nz * speed, speed, 'motorbike', player.who);
    if (speed > 2.2) spawnCollisionSparks(hit.x, 0.58, hit.z, hit.nx, hit.nz, speed);
    // Lamp: a boat trailer hit hard enough (about 11 mph) loses its boat, left on the road sliding the way it was
    // shoved (main.js, trailers.js dropBoat); the rig goes on with the trailer empty
    if (v.trailer === 'boat' && speed > 5 && pe.type === 'car' && boatOff) {
      boatOff(t.hx, t.hz, t.yaw, takeColor.setRGB(...v.trailerPaint).getHex(), -hit.nx * speed * 0.45, -hit.nz * speed * 0.45);
      v.trailer = 'boattrailer';
    }
  }

  // Thrown riders (bikes, e-bikes, scooters, hoverboards and motorcycles in traffic): limp through the air the way the
  // car pushed them, as the player is (PersonRig's ragdoll), lying still a few seconds, getting up, then walking back
  // to their ride (which coasts to a stop and falls on its side) and getting on again, if it's still within 40 m;
  // otherwise they stand there till both are out of sight, and the rider is back on it.
  // (up on the Border to Border Trail's surface where it's laid: b2b-trail.js)
  const riderGround = (v, x, z) => Math.max((v.edge === TRAIL_EDGE ? groundUnderStreets(x, z) : groundHeight(x, z)) + 0.012, b2bTop(x, z));
  function throwRider(v, vx, vz, hit, speed) {
    const rig = v.riderRig;
    const side = Math.sign((hit.x - v.x) * Math.cos(v.yaw) - (hit.z - v.z) * Math.sin(v.yaw)) || 1;
    const push = Math.min(4, speed * 0.25);
    const fvx = vx * 0.85 - hit.nx * push, fvz = vz * 0.85 - hit.nz * push;
    rig.startRagdoll(fvx, Math.min(7, 1.8 + speed * 0.3), fvz, side * Math.min(6, speed * 0.35), Math.min(4, speed * 0.2));
    v.riderOff = { phase: 'fly', start: clock, x: rig.x, z: rig.z, heading: 0, side: -side, fall: v.bodyType === 'hoverboard' ? 0 : -side * 1.35 };
    v.speed = Math.min(v.speed, 2);
    pedestrianSystem.onRiderHit?.(v.x, v.z, speed);
    log(`[traffic] a ${v.bodyType} rider thrown at ${Math.round(speed * 2.237)} mph`);
  }
  // A rider in traffic hit by something the player's car sent flying (knockdowns.js) at (x, y, z) going (vx, vz):
  // thrown off the way it was going
  function knockRiders(x, y, z, r, vx, vz) {
    const speed = Math.hypot(vx, vz) || 1;
    let hit = false;
    for (const v of cars) {
      if (!v.riderRig || v.riderOff) continue;
      const dx = v.x - x, dz = v.z - z;
      if (dx * dx + dz * dz > r * r || y - groundHeight(v.x, v.z) > 2.1) continue;
      throwRider(v, vx * 0.5 + Math.sin(v.yaw) * v.speed * 0.6, vz * 0.5 + Math.cos(v.yaw) * v.speed * 0.6,
        { x, z, nx: -vx / speed, nz: -vz / speed }, Math.max(5, speed * 0.6));
      hit = true;
    }
    return hit;
  }
  function remount(v) {
    const rig = v.riderRig;
    if (rig.rag) rig.rag.done = false;
    rig.ragdolling = false;
    rig.diving = false;
    rig.placed = false;
    v.riderOff = null;
    v.roll = 0;
    v.rollVel = 0;
    v.impactTime = Math.max(v.impactTime, 1.2);
  }
  // the ride on its side while nobody's on it (a hoverboard stays flat)
  function lieDown(v, dt) {
    const r = v.riderOff;
    const to = r.phase === 'walk' && r.near ? r.fall * 0.3 : r.fall;
    v.roll += (to - v.roll) * Math.min(1, dt * 5);
    v.rollVel = 0;
  }
  function stepRider(v, dt) {
    const r = v.riderOff, rig = v.riderRig;
    const draw = !hasView || visible(rig.x, rig.z, 7);
    const seen = draw || visible(v.x, v.z, 7);
    const far = Math.hypot(v.x - focusX, v.z - focusZ);
    if (!seen && (r.phase === 'lost' || far > 120 || clock - r.start > 60)) { remount(v); return; }
    if (r.phase === 'fly') {
      if (!rig.rag.done) rig.rag.done = rig.stepRagdoll(dt, riderGround, v, draw);
      else rig.rag.time += dt; // (the body's own clock stops once it lies still)
      if (rig.rag.done && rig.rag.time > 3) {
        rig.ragdolling = false;
        rig.rag.done = false;
        r.phase = 'up';
        r.upAt = clock - 1.15; // the dive's push-up from lying down
        r.heading = rig.yaw = rig.ragdollHeading();
        r.x = rig.x;
        r.z = rig.z;
      }
    } else if (r.phase === 'up') {
      const t = clock - r.upAt;
      rig.update(dt, r.x, r.z, r.heading, riderGround, v, 0, draw, t);
      if (t >= PEDESTRIAN_DIVE_DURATION) r.phase = 'walk';
    } else {
      // Lamp: up again or walking back to the ride, they're in the way like anyone on foot: the player's car or bike
      // into them knocks them down again (hard enough), or shoulders them aside
      for (const pl of [player, player2]) {
        if (!pl.active || (pl.mode !== 'car' && pl.mode !== 'cyclist')) continue;
        const dx = r.x - pl.x, dz = r.z - pl.z;
        const along = dx * pl.fx + dz * pl.fz, across = dx * pl.fz - dz * pl.fx;
        const hl = (pl.halfL || 2.2) + 0.3, hw = (pl.halfW || 0.9) + 0.3;
        if (Math.abs(along) > hl || Math.abs(across) > hw) continue;
        const speed = Math.hypot(pl.vx, pl.vz);
        if (speed > 2.5) {
          const nx = dx / (Math.hypot(dx, dz) || 1), nz = dz / (Math.hypot(dx, dz) || 1);
          rig.startRagdoll(pl.vx * 0.9 + nx * 1.5, Math.min(6, 1.5 + speed * 0.25), pl.vz * 0.9 + nz * 1.5, (Math.random() - 0.5) * 4, Math.min(3, speed * 0.15));
          rig.rag.done = false;
          r.phase = 'fly';
          r.start = clock;
          pedestrianSystem.onRiderHit?.(r.x, r.z, speed);
          log(`[traffic] a ${v.bodyType} rider walking back knocked down again at ${Math.round(speed * 2.237)} mph`);
          if (draw) riderCrowd.add(rig, Math.hypot(rig.x - camX, rig.z - camZ));
          return;
        }
        // (slow: eased out of the way, to the side they're on)
        const s = Math.sign(across) || 1, out = hw - Math.abs(across);
        r.x += pl.fz * s * out; r.z -= pl.fx * s * out;
      }
      // to the ride's side, then on
      const yaw = v.yaw + v.yawOffset, px = Math.cos(yaw) * r.side, pz = -Math.sin(yaw) * r.side;
      const tx = v.x + px * 0.7, tz = v.z + pz * 0.7;
      const dx = tx - r.x, dz = tz - r.z, d = Math.hypot(dx, dz);
      r.near = d < 2.5;
      if (r.phase === 'walk' && d > 40) r.phase = 'lost';
      if (r.phase === 'walk' && d < 0.3) { remount(v); return; }
      if (r.phase === 'walk') {
        const step = Math.min(d, 1.45 * dt);
        r.x += (dx / d) * step;
        r.z += (dz / d) * step;
        r.heading = d > 0.6 ? Math.atan2(dx, dz) : Math.atan2(Math.sin(yaw), Math.cos(yaw));
      }
      rig.update(dt, r.x, r.z, r.heading, riderGround, v, 0, draw, -1);
    }
    if (draw) riderCrowd.add(rig, Math.hypot(rig.x - camX, rig.z - camZ));
  }

  // Only disturbed traffic needs pair contacts. Newly struck cars join the same
  // queue, and each pair is visited once before any instance matrices are written.
  function collideTraffic() {
    collisionStep++;
    impacted.length = 0;
    for (const v of vehicles) {
      if (v.edge && !v.homing && (v.impactTime > 0 || Math.abs(v.yawVel) > 0.05 || v.vx * v.vx + v.vz * v.vz > 0.04)) {
        v.contactStep = collisionStep;
        impacted.push(v);
      }
    }
    for (let i = 0; i < impacted.length; i++) {
      const v = impacted[i];
      for (const o of vehicles) {
        if (o === v || !o.edge || o.homing || o.contactDone === collisionStep) continue;
        const reach = v.half + o.half + 0.5;
        const dx = v.x - o.x, dz = v.z - o.z;
        if (Math.abs(dx) > reach + Math.abs(dx - v.prevX + o.prevX)
          || Math.abs(dz) > reach + Math.abs(dz - v.prevZ + o.prevZ)) continue;
        if (apart(rideHeight(o), v)) continue; // (Lamp: one on an overpass, the other under it)
        readTrafficBody(v, contactA);
        readTrafficBody(o, contactB);
        const hit = vehicleHit;
        if (!sweptVehicleContact(contactA, contactB, hit) && !vehicleContact(contactA, contactB, hit)) continue;
        const speed = resolveVehicleContact(contactA, contactB, hit);
        const share = contactB.mass / (contactA.mass + contactB.mass);
        shove(v, hit.ax - v.x + hit.nx * hit.depth * share, hit.az - v.z + hit.nz * hit.depth * share);
        shove(o, hit.bx - o.x - hit.nx * hit.depth * (1 - share), hit.bz - o.z - hit.nz * hit.depth * (1 - share));
        if (speed <= 0) continue;
        writeTrafficVelocity(v, contactA);
        writeTrafficVelocity(o, contactB);
        impactSuspension(v, hit.nx, hit.nz, hit.impulse / contactA.mass);
        impactSuspension(o, -hit.nx, -hit.nz, hit.impulse / contactB.mass);
        reportCollision(v, o, hit.x, 0.56, hit.z, hit.nx, hit.nz, speed);
        if (speed > 2.2) spawnCollisionSparks(hit.x, 0.56, hit.z, hit.nx, hit.nz, speed);
        if (o.contactStep !== collisionStep) {
          o.contactStep = collisionStep;
          impacted.push(o);
        }
      }
      v.contactDone = collisionStep;
    }
  }

  // =========================================================================
  // 6. PLACING VEHICLES
  // =========================================================================
  // Room at s in a lane list: margin metres to the vehicles either side, and two seconds more for the one behind
  function laneClear(list, s, margin) {
    if (!list) return false;
    for (const o of list) if (Math.abs(o.s - s) < o.v.half + (o.v.tail || 0) + margin + (o.s < s ? 2 * o.v.speed : 0)) return false;
    return true;
  }

  function place(v, e, lane, s) {
    v.edge = e;
    v.lane = lane;
    v.s = s;
    v.conn = null;
    v.trail = null;
    v.commit = null;
    v.yielding = false;
    v.wait = 0;
    v.speed = v.v0 * 0.5;
    v.acc = 0;
    v.impactTime = 0;
    v.dl = v.dlv = 0;
    calm(v);
    v.shaken = 0;
    if (v.passing) endPass(v);
    v.vx = v.vz = v.yawOffset = v.yawVel = v.pitch = v.pitchVel = v.roll = v.rollVel = 0;
    locate(v);
    v.prevX = v.x;
    v.prevZ = v.z;
    v.yaw = Math.atan2(v.tx, v.tz); // (placed heading down its lane)
    v.nose = v.yawRate = v.steer = v.delta = 0;
    v.move = chooseMove(v, false);
    occupy(e.occ[lane], v, s);
    v.backEdge = null;
    // (Lamp: put down on its lane, a cruiser's chase across the ground and through the air is over: homeIn,
    // chaseVertical)
    v.homing = false; v.air = null; v.ay = null; v.vyG = 0;
    v.backUntil = 0; v.boxed = 0; v.backs = 0; v.strayTo = null;
    if (v.tr) straightenTrailer(v);
  }

  // Put v in a free lane around the focus. Normal replenishment protects the near view; teleports can fill it.
  function spawnVehicle(v, rMin, rMax, protectView) {
    if (v.riderOff) remount(v);
    for (let attempt = 0; attempt < 12; attempt++) {
      // Lamp: a third of new cars go on a freeway nearby: its few long links would otherwise get few of them
      // (Lamp: the freeway's own cars only there; bikes and scooters never)
      const fw = !v.bus && !v.curb && nearFreeways.length && (v.freewayCar || Math.random() < 0.33);
      if (v.freewayCar && !fw) return false;
      const e = fw ? nearFreeways[Math.floor(Math.random() * nearFreeways.length)] : nearEdges[Math.floor(Math.random() * nearEdges.length)];
      if (!e || e.closed || (v.bus && e.axis !== 'ave') || e.len < 2 * v.half + (v.tail || 0) + 10) continue;
      if (v.big && !e.freeway && (e.cls ?? 4) > 2) continue; // Lamp: a semi keeps to the freeways and main roads
      if (v.curb && e.freeway) continue; // Lamp: no bicycle, e-bike or scooter on a freeway or its ramps
      if (!fw && Math.random() > CLASS_TRAFFIC[e.cls ?? 4]) continue; // Lamp: main roads are busier than side streets
      const lane = Math.floor(Math.random() * e.lanes.length);
      const along = (focusX - e.sx) * e.dx + (focusZ - e.sz) * e.dz;
      const minS = Math.max(v.half + (v.tail || 0) + 5, along - rMax);
      const maxS = Math.min(e.len - v.half - 5, along + rMax);
      if (minS > maxS) continue;
      const s = minS + Math.random() * (maxS - minS);
      const x = e.sx + e.dx * s + e.rx * e.lanes[lane];
      const z = e.sz + e.dz * s + e.rz * e.lanes[lane];
      const d = Math.hypot(x - focusX, z - focusZ);
      if (d < rMin || d > rMax || (protectView && nearView(x, z, v.half + 4, VEHICLE_SPAWN_DISTANCE))) continue;
      if (player.active && Math.hypot(x - player.x, z - player.z) < 25) continue;
      if (nearStill(x, z, 12)) continue;
      if (!laneClear(e.occ[lane], s, v.half + (v.tail || 0) + 8) || onRails(e, s)) continue;
      place(v, e, lane, s);
      return true;
    }
    return false;
  }

  // Lamp: TheRide's buses by the timetable (theride.js). Every half second: buses whose trip is over (off their route),
  // out of sight, or that the player has left far behind are taken off; then each trip on the road whose bus the
  // timetable puts within NEAR_RADIUS (out of sight, unless the view just jumped) gets one, there, in the right lane.
  // The University of Michigan's Blue Buses (data/umbus.json.gz, the same tool from U-M's own GTFS feed) run the same
  // way on their routes and timetable, in Michigan blue. TheRide's buses follow its live positions where the app can
  // read them (theride.js applyLive): a bus the feed puts elsewhere than the timetable comes back there once out of sight.
  const schedules = [];
  let scheduleTimer = 0;
  const tripBus = new Map();
  const tripsDone = new Set();
  // every bus stop, TheRide's and the U's, for the map (city-map.js)
  const busStops = [];
  // both timetables' stop signs, one mesh holding those near the players (refilled in scheduleBuses)
  const stopSigns = createStopSigns(group);
  const signPoints = [{ x: 0, z: 0 }, { x: 0, z: 0 }, { x: 0, z: 0 }];
  loadTheRide().then((data) => {
    if (!data) return;
    for (const [, x, z] of data.stops) busStops.push({ x, z });
    const sched = createSchedule(data, network);
    sched.um = false;
    schedules.push(sched);
    stopSigns.add(data.stops, network, sched);
    scheduleTimer = 0;
    followLive(sched);
  });
  loadTheRide('./data/umbus.json.gz', 'umbus').then((data) => {
    if (!data) return;
    const sched = createSchedule(data, network);
    sched.um = true;
    schedules.push(sched);
    for (const [, x, z] of data.stops) busStops.push({ x, z });
    stopSigns.add(data.stops, network, sched);
    scheduleTimer = 0;
  });
  // asked again every 30 s of play, counted in scheduleBuses (the game reads no clock of its own for this)
  let liveSched = null, liveWait = 0, liveBusy = false, liveLogged = false;
  function followLive(sched) { liveSched = sched; liveWait = 0; }
  function askLive(dt) {
    if (!liveSched || liveBusy) return;
    liveWait -= dt;
    if (liveWait > 0) return;
    liveWait = 30;
    liveBusy = true;
    fetchTheRideLive(liveSched).then((n) => {
      liveBusy = false;
      if (n != null && !liveLogged) { liveLogged = true; log(`[theride] live: ${n} buses placed by their real positions`); }
    });
  }
  function releaseBus(b, done) {
    if (b.trip) {
      tripBus.delete(b.trip);
      if (done) tripsDone.add(b.trip);
    }
    b.trip = null;
    b.route = null;
    b.edge = null;
    b.conn = null;
    b.sched = null;
  }
  function scheduleBuses(dt, jump) {
    if (!schedules.length) return;
    askLive(dt);
    scheduleTimer -= dt;
    if (scheduleTimer > 0 && !jump) return;
    scheduleTimer = 0.5;
    signPoints[0].x = focusX; signPoints[0].z = focusZ;
    signPoints[1].x = camX; signPoints[1].z = camZ;
    signPoints[2].x = hasView2 ? cam2X : camX; signPoints[2].z = hasView2 ? cam2Z : camZ;
    stopSigns.near(signPoints, Math.max(120, 320 * TIER.farCut));
    for (const b of buses) {
      if (!b.edge || b === ridden) continue;
      if (Math.hypot(b.x - focusX, b.z - focusZ) > VEHICLE_RADIUS) releaseBus(b, false);
      // off its route out of sight: the trip is over if that was its last piece, else its bus comes back where its path
      // next follows a road
      else if (!b.route && (!hasView || !visible(b.x, b.z, 22))) releaseBus(b, b.lastPiece);
      // the live feed moved this trip's bus a long way from where it is: put it back there once out of sight
      else if (b.sched && b.liveAt !== b.sched.liveStamp(b.trip) && Math.abs(b.sched.delayOf(b.trip) - b.delay) > 45 &&
        (!hasView || !visible(b.x, b.z, 22))) releaseBus(b, false);
    }
    const on = new Set();
    for (const sched of schedules) {
      for (const { trip, sec } of sched.activeTrips(Date.now())) {
        on.add(trip);
        if (tripBus.has(trip) || tripsDone.has(trip)) continue;
        const free = buses.find((b) => !b.edge);
        if (!free) break;
        const p = sched.placeAt(trip, sec, free.half, { x: focusX, z: focusZ, r: NEAR_RADIUS + 300 });
        if (!p) continue;
        const e = p.route.edges[p.k];
        if (e.closed) continue;
        const lane = e.lanes.length - 1;
        const x = e.sx + e.dx * p.s + e.rx * e.lanes[lane];
        const z = e.sz + e.dz * p.s + e.rz * e.lanes[lane];
        if (Math.hypot(x - focusX, z - focusZ) > NEAR_RADIUS) continue;
        if (!jump && nearView(x, z, free.half + 4, VEHICLE_SPAWN_DISTANCE)) continue;
        if (player.active && Math.hypot(x - player.x, z - player.z) < 25) continue;
        if (nearStill(x, z, 14)) continue;
        if (!laneClear(e.occ[lane], p.s, free.half + 6) || onRails(e, p.s)) continue;
        free.trip = trip;
        free.sched = sched;
        free.um = sched.um;
        free.delay = sched.delayOf(trip);
        free.liveAt = sched.liveStamp(trip);
        free.route = p.route;
        // the piece of the trip's path that ends at its last stop: once past it the trip is done for the day
        free.lastPiece = p.route.stops[p.route.stops.length - 1].arr === trip[trip.length - 2];
        free.ri = p.k;
        free.stopIx = p.next;
        free.dwellUntil = 0;
        place(free, e, lane, p.s);
        tripBus.set(trip, free);
        const l = sched.label(trip);
        busDestTex.write(free.variant, l.short, l.headsign);
      }
    }
    for (const t of tripsDone) if (!on.has(t)) tripsDone.delete(t);
  }
  // Braking for the bus's next stop on its route (its front door at the sign), and waiting there: a while for people
  // to get on and off, and until the time it leaves if it's early
  function busStop(v) {
    const r = v.route;
    const stops = r.stops;
    let d = Infinity;
    while (v.stopIx < stops.length) {
      const st = stops[v.stopIx];
      // (the door at the sign, or as near as the stop line lets it come: a stop by the corner)
      if (st.k === v.ri && !v.conn) d = Math.min(st.s + 4, v.edge.len - 0.5) - v.s - v.half;
      else if (st.k === v.ri + 1) {
        if (v.move?.to !== r.edges[st.k]) return 0; // (turning off its route here: it won't reach that stop)
        d = v.conn ? st.s + 4 - (v.cs - v.conn.len) - v.half : v.edge.len - v.s + 10 + st.s + 4 - v.half;
      } else if (st.k <= v.ri) d = -Infinity;
      else return 0;
      if (d < -1.5 && !v.dwellUntil) { v.stopIx++; continue; } // passed it
      break;
    }
    if (v.stopIx >= stops.length || d > LOOKAHEAD) return 0;
    const st = stops[v.stopIx];
    if (!v.dwellUntil && d < 1.5 && v.speed < 0.4) {
      const late = st.dep - v.sched.secondsInto(v.trip, Date.now());
      v.dwellUntil = clock + Math.max(8 + Math.random() * 10, Math.min(late, 90));
      v.dwellLatest = v.dwellUntil + 10;
      v.doorGap = Infinity;
      v.approaching = false;
    }
    if (v.dwellUntil) {
      // the driver waits for the player walking up to the door (coming closer, or at it), but not for someone just
      // standing about nearby, and no more than 10 s past when it would have left
      if (!ridden && player.active && player.mode === 'person') {
        const [dx, dz] = busDoor(v, 0);
        const gap = Math.hypot(player.x - dx, player.z - dz);
        if (clock - (v.doorAt || 0) >= 0.5) { v.approaching = gap < v.doorGap - 0.2; v.doorGap = gap; v.doorAt = clock; }
        if (gap < 14 && (gap < 3 || v.approaching)) v.dwellUntil = Math.max(v.dwellUntil, Math.min(clock + 2.5, v.dwellLatest ?? Infinity));
      }
      if (clock >= v.dwellUntil) {
        v.dwellUntil = 0;
        v.stopIx++;
        return 0;
      }
      return -v.driver.bMax;
    }
    return stopAt(v, Math.max(0, d), 0.3);
  }
  // The ridden bus once past the end of its route (the town's edge, a transit center, a road it can't follow): it pulls
  // up on the road it is on and stands there, its door open, for the player to step off
  function endOfRide(v) {
    if (v.conn) return 0;
    if (!v.dwellUntil && v.speed < 0.4) v.dwellUntil = Infinity;
    if (v.dwellUntil) return -v.driver.bMax;
    return stopAt(v, Math.max(0, Math.min(12, v.edge.len - v.s - v.half - 1)), 0.3);
  }

  // =========================================================================
  // 7. RENDERING
  // =========================================================================
  // Beyond CAR_PROXY_DISTANCE, cars use the ~250-triangle stand-in with built-in wheels instead of the full lofted
  // body + 4 separate wheel instances; vehicles outside the view frustum (with a margin for cast shadows and headlight
  // cones) are skipped altogether.
  const CAR_PROXY_DISTANCE = 90;
  const dirtyPaint = new Set();
  const dirtyState = new Set();
  let dirtyWheelStyles = false;
  const litVehicles = [];
  let litVehicleCount = 0;
  let wheelCars = 0;
  let visibleCars = 0;
  const policeDrawn = { sedan: 0, suv: 0, van: 0 };
  const darkDrawn = { sedan: 0, suv: 0, van: 0 };
  let visibleBuses = 0;
  let updates = 0;

  function flagRange(attr, n) {
    attr.clearUpdateRanges();
    attr.addUpdateRange(0, n * attr.itemSize);
    attr.needsUpdate = true;
  }

  // 3D spinning alloy wheels & tires (left & right, front & rear), exact 1:1 ground rolling, steering front wheels.
  // The wheel geometry is modelled at baseRadius (the sedan's 0.35 m car wheel), scaled to the vehicle's radius
  function placeWheels(v, i, rotY, roll, radius, halfTrack, halfBase, leftInst, rightInst, baseRadius = 0.35) {
    const sinY = Math.sin(rotY);
    const cosY = Math.cos(rotY);
    const scale = radius / baseRadius;
    dummy.scale.set(scale, scale, scale);
    // (a cruiser at its own height, up a ramp or in the air off it (chaseVertical): its wheels under its body, tilted
    // with it, and hanging a little lower off the ground, the springs let out)
    if (v.ay != null) {
      const a = v.pitch - (v._tp ?? 0), r = roll - (v._tr ?? 0), h = radius - (v.air ? 0.12 : 0);
      const ca = Math.cos(a), sa = Math.sin(a), cr = Math.cos(r), sr = Math.sin(r);
      for (let w = 0; w < 2; w++) {
        const wz = w === 0 ? halfBase : -halfBase;
        dummy.rotation.set(v.wheelSpin + w * 0.55, rotY + (w === 0 ? v.steer : 0), r, 'YXZ');
        for (let s = -1; s <= 1; s += 2) {
          const x1 = s * halfTrack * cr - h * sr, y1 = s * halfTrack * sr + h * cr;
          const y2 = y1 * ca - wz * sa, z2 = y1 * sa + wz * ca;
          dummy.position.set(v.x + x1 * cosY + z2 * sinY, v._gy + y2, v.z - x1 * sinY + z2 * cosY);
          dummy.updateMatrix();
          (s < 0 ? leftInst : rightInst).setMatrixAt(i * 2 + w, dummy.matrix);
        }
      }
      return;
    }
    for (let w = 0; w < 2; w++) {
      const wz = w === 0 ? halfBase : -halfBase;
      dummy.rotation.set(v.wheelSpin + w * 0.55, rotY + (w === 0 ? v.steer : 0), roll, 'YXZ');
      // Lamp: each wheel on the ground under it
      const lx = v.x - halfTrack * cosY + wz * sinY, lz = v.z + halfTrack * sinY + wz * cosY;
      // (Lamp: on an overpass's deck, or the road under it, by the height it rides at: groundNear)
      dummy.position.set(lx, (v._gy === undefined ? groundHeight(lx, lz) : groundNear(lx, lz, v._gy)) + radius, lz);
      dummy.updateMatrix();
      leftInst.setMatrixAt(i * 2 + w, dummy.matrix);

      const rx = v.x + halfTrack * cosY + wz * sinY, rz = v.z - halfTrack * sinY + wz * cosY;
      dummy.position.set(rx, (v._gy === undefined ? groundHeight(rx, rz) : groundNear(rx, rz, v._gy)) + radius, rz);
      dummy.updateMatrix();
      rightInst.setMatrixAt(i * 2 + w, dummy.matrix);
    }
  }

  // Lamp state for the car & bus materials: brake lights while slowing down or standing, the turn signal on the side
  // v is heading for (left = +x)
  function writeLampState(v, array, o) {
    const hazard = clock < v.shaken; // (after a crash, see impactSuspension)
    const blinkOn = (v.blink !== 0 || hazard) && (clock + v.blinkPhase) % 0.8 <= 0.4;
    array[o] = v.acc < -0.8 || v.speed < 0.3 ? 1 : 0;
    array[o + 1] = blinkOn && (v.blink < 0 || hazard) ? 1 : 0;
    array[o + 2] = blinkOn && (v.blink > 0 || hazard) ? 1 : 0;
  }

  // Lamp: whether a vehicle is in view, and where it stands on the ground (kept for its lights and sound: the height
  // the view test just read); the slope under it (terrain.js) only for one that's drawn
  function seen(v, r) {
    const shown = !hasView || visible(v.x, v.z, r);
    let gy = hasView ? lastGround : groundHeight(v.x, v.z);
    // over a road its street's bridge crosses, the deck isn't the ground (terrain.js): one already up on the bridge
    // stays on its deck, one on the road under it drives on under
    // (Lamp) and on a street a freeway's overpass carries, on its deck by the street it's driving (it may first be seen
    // up there); on the road under it, under it
    const street = v.edge?.street;
    const top = street && OVERPASS_STREETS.has(street) ? streetDeckTop(v.x, v.z, street) : null;
    if (top !== null) gy = Math.max(gy, top);
    else if (v._gy !== undefined && v._gy > gy + 1) {
      const top = deckTop(v.x, v.z);
      if (top > gy + 1 && Math.abs(v._gy - top) < 1.5) gy = top;
    }
    v._gy = gy;
    return shown;
  }
  function settle(v, rotY, length, width) {
    [v._tp, v._tr] = groundTilt(v.x, v.z, rotY, length, width, v._gy);
  }

  function renderCar(c) {
    const rotY = c.yaw + c.yawOffset;
    const sinY = Math.sin(rotY);
    const cosY = Math.cos(rotY);
    const spec = specOf(c.bodyType);
    const forwardDist = (c.x - c.prevX) * sinY + (c.z - c.prevZ) * cosY;
    const rawStep = forwardDist / spec.wheelRadius;
    c.wheelSpin = (c.wheelSpin + Math.sign(rawStep) * Math.min(Math.abs(rawStep), 0.48)) % (Math.PI * 2);
    if (!seen(c, 18)) return;
    if (c.edge === TRAIL_EDGE) c._gy = trailRides.top(c.x, c.z); // (up on the trail's surface, or a footbridge)
    if (c.ay != null) c._gy = c.ay; // (a cruiser after the player: up a ramp, or in the air off it, chaseVertical)
    settle(c, rotY, 4.4, 1.8);
    // (in the air: pitched as it left the ramp, levelling at the top of its arc and nose down coming down)
    if (c.air) { c._tp = c.air.tp * clamp(c.air.vy / c.air.vy0, -1.2, 1); c._tr = 0; }

    const near = Math.hypot(c.x - focusX, c.z - focusZ) < CAR_PROXY_DISTANCE;
    const bodyInst = near ? bodies[c.bodyType].near : bodies[c.bodyType].far;
    const slot = bodyInst.count++;

    dummy.position.set(c.x, c._gy, c.z);
    dummy.rotation.set(c.pitch - c._tp, rotY, c.roll - c._tr, 'YXZ');
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    bodyInst.setMatrixAt(slot, dummy.matrix);
    if (c.deco && near) decor.add(c.bodyType, c.deco, dummy.matrix);
    if (c.rack && near) carBikes.add(c.bodyType, c.rack, c.bikeHex, dummy.matrix, c.bike);
    if (c.riderRig && !c.riderOff) poseRider(c, Math.hypot(c.x - camX, c.z - camZ));
    if (c.cruiser || c.ambulance) {
      const lb = (c.isPolice ? policeLightbars : darkLightbars)[c.bodyType];
      if (lb) lb.setMatrixAt((c.isPolice ? policeDrawn : darkDrawn)[c.bodyType]++, dummy.matrix);
    }

    const attrs = bodyInst.geometry.attributes;
    const paint = attrs.paintColor.array;
    const o3 = slot * 3;
    if (paint[o3] !== c.paint[0] || paint[o3 + 1] !== c.paint[1] || paint[o3 + 2] !== c.paint[2]) {
      paint[o3] = c.paint[0];
      paint[o3 + 1] = c.paint[1];
      paint[o3 + 2] = c.paint[2];
      dirtyPaint.add(bodyInst);
    }
    const state = attrs.carState.array;
    const o4 = slot * 4;
    const blinkOn = c.blink !== 0 && (clock + c.blinkPhase) % 0.8 <= 0.4;
    const b0 = c.acc < -0.8 || c.speed < 0.3 ? 1 : 0;
    const b1 = blinkOn && c.blink < 0 ? 1 : 0;
    const b2 = blinkOn && c.blink > 0 ? 1 : 0;
    const b3 = c.style;
    if (state[o4] !== b0 || state[o4 + 1] !== b1 || state[o4 + 2] !== b2 || state[o4 + 3] !== b3) {
      state[o4] = b0;
      state[o4 + 1] = b1;
      state[o4 + 2] = b2;
      state[o4 + 3] = b3;
      dirtyState.add(bodyInst);
    }

    // Soft Under-Car Contact Shadow (AO) stays flat on the asphalt, sized to the body kind
    const visIdx = visibleCars++;
    const [shadowW, shadowL, shadowZ] = bodies[c.bodyType].shadow;
    dummy.rotation.set(-c._tp, rotY, -c._tr, 'YXZ');
    dummy.position.set(c.x + sinY * shadowZ, c._gy + 0.018, c.z + cosY * shadowZ);
    dummy.scale.set(shadowW, 1.0, shadowL);
    dummy.updateMatrix();
    carShadowInst.setMatrixAt(visIdx, dummy.matrix);

    const dxCam = c.x - camX;
    const dzCam = c.z - camZ;
    const distSq = dxCam * dxCam + dzCam * dzCam + camY * camY;
    if (distSq < MAX_LIGHT_DIST_SQ) {
      const d = Math.sqrt(distSq);
      const forwardDot = dxCam * camFwdX + dzCam * camFwdZ;
      const effDist = d + Math.max(0, 5.0 - forwardDot) * 3.2;
      if (effDist < MAX_LIGHT_DIST) {
        c._camDistSq = distSq;
        c._effDist = effDist;
        c._sinY = sinY;
        c._cosY = cosY;
        c._braking = b0;
        litVehicles[litVehicleCount++] = c;
      }
    }

    if (near && !c.moto) {
      const wi = wheelCars * 2;
      const ws = carWheelStyles.array;
      if (ws[wi] !== c.style || ws[wi + 1] !== c.style) {
        ws[wi] = ws[wi + 1] = c.style;
        dirtyWheelStyles = true;
      }
      placeWheels(c, wheelCars++, rotY, c.roll, spec.wheelRadius, spec.wheelX, spec.wheelZ, carWheelLeftInst, carWheelRightInst);
    }
  }

  // A bike's rider sat on it (the body's transform in `dummy`) and their helmet on their head
  function poseRider(c, d) {
    if (d > RIDER_DISTANCE) return;
    const rig = c.riderRig;
    rig.perch(dummy, motoRiderPose(c.bodyType));
    riderCrowd.add(rig, d);
    const inst = helmets[HELMET_OF[c.bodyType]];
    if (!inst) return;
    const slot = inst.count++;
    dummy.matrix.compose(rig.headPosition, rig.headQuaternion, _helmetScale.setScalar(rig.s));
    inst.setMatrixAt(slot, dummy.matrix);
    const paint = inst.geometry.attributes.paintColor.array, o3 = slot * 3, p = c.helmetPaint;
    if (paint[o3] !== p[0] || paint[o3 + 1] !== p[1] || paint[o3 + 2] !== p[2]) {
      paint.set(p, o3);
      dirtyPaint.add(inst);
    }
  }

  // Lamp: a semi's tractor (trailers.js), its headlamps among the cars'
  function renderSemi(v) {
    const rotY = v.yaw + v.yawOffset, rb = v.bodyType === 'rollback';
    v._rbSeen = false;
    if (!seen(v, 24)) return;
    v._rbSeen = true;
    settle(v, rotY, rb ? 9 : 6, 2.2);
    rigDrawer.draw(rb ? 'rollback' : 'tractor', v.x, v._gy, v.z, rotY, v._tp - v.pitch, v._tr - v.roll, v.paint);
    const dxCam = v.x - camX, dzCam = v.z - camZ, distSq = dxCam * dxCam + dzCam * dzCam + camY * camY;
    if (distSq < MAX_LIGHT_DIST_SQ) {
      const d = Math.sqrt(distSq), forwardDot = dxCam * camFwdX + dzCam * camFwdZ;
      const effDist = d + Math.max(0, 5.0 - forwardDot) * 3.2;
      if (effDist < MAX_LIGHT_DIST) {
        v._camDistSq = distSq; v._effDist = effDist; v._sinY = Math.sin(rotY); v._cosY = Math.cos(rotY);
        v._braking = v.acc < -0.8 || v.speed < 0.3 ? 1 : 0;
        litVehicles[litVehicleCount++] = v;
      }
    }
  }
  // Lamp: its trailer, on the ground (or the deck) its tow vehicle rides on, tilted with the ground under it
  function renderTrailer(v) {
    const t = v.tr, s = TRAILERS[v.trailer], sn = Math.sin(t.yaw), cs = Math.cos(t.yaw);
    const cx = t.hx + sn * s.mid, cz = t.hz + cs * s.mid;
    if (hasView && !visible(cx, cz, s.halfL + 3)) return;
    const at = v._gy;
    const gy = at === undefined ? groundHeight(cx, cz) : groundNear(cx, cz, at);
    const [pitch, roll] = groundTilt(cx, cz, t.yaw, s.halfL * 1.6, 2.2, at);
    rigDrawer.draw(v.trailer, t.hx, gy - Math.sin(pitch) * s.mid, t.hz, t.yaw, pitch, roll, v.trailerPaint);
  }

  function renderBus(b) {
    const rotY = b.yaw + b.yawOffset;
    const sinY = Math.sin(rotY);
    const cosY = Math.cos(rotY);
    const forwardDist = (b.x - b.prevX) * sinY + (b.z - b.prevZ) * cosY;
    const rawStep = forwardDist / BUS_SPEC.wheelRadius;
    b.wheelSpin = (b.wheelSpin + Math.sign(rawStep) * Math.min(Math.abs(rawStep), 0.48)) % (Math.PI * 2);
    if (!seen(b, 22)) return;
    settle(b, rotY, 11, 2.6);

    const i = visibleBuses++;
    dummy.position.set(b.x, b._gy + 0.018, b.z);
    dummy.rotation.set(-b._tp, rotY, -b._tr, 'YXZ');
    dummy.scale.set(2.92, 1.0, 12.4);
    dummy.updateMatrix();
    busShadowInst.setMatrixAt(i, dummy.matrix);

    // Lofted Bus Body is defined in ground-relative Y (0.35m skirt to 3.23m roof fairing crown)
    dummy.position.set(b.x, b._gy, b.z);
    dummy.rotation.set(b.pitch - b._tp, rotY, b.roll - b._tr, 'YXZ');
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    busBodyInst.setMatrixAt(i, dummy.matrix);
    busHeaderInst.setMatrixAt(i, dummy.matrix);
    writeLampState(b, busStates.array, i * 4);
    busStates.array[i * 4 + 3] = (b.variant ?? i) + 1 + (b.um ? 256 : 0); // past 256: a Blue Bus's colors (bus.js)

    const dxCam = b.x - camX;
    const dzCam = b.z - camZ;
    const distSq = dxCam * dxCam + dzCam * dzCam + camY * camY;
    if (distSq < MAX_LIGHT_DIST_SQ) {
      const d = Math.sqrt(distSq);
      const forwardDot = dxCam * camFwdX + dzCam * camFwdZ;
      const effDist = d + Math.max(0, 5.0 - forwardDot) * 3.2;
      if (effDist < MAX_LIGHT_DIST) {
        b._camDistSq = distSq;
        b._effDist = effDist;
        b._sinY = sinY;
        b._cosY = cosY;
        b._braking = b.acc < -0.8 || b.speed < 0.3 ? 1 : 0;
        litVehicles[litVehicleCount++] = b;
      }
    }

    placeWheels(b, i, rotY, 0, BUS_SPEC.wheelRadius, BUS_SPEC.wheelX, BUS_SPEC.wheelZ, busWheelLeftInst, busWheelRightInst, BUS_SPEC.wheelRadius);
  }

  function smoothDistFade(d, start, end) {
    const t = clamp((end - d) / (end - start), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function updateTrafficLights() {
    litVehicles.length = litVehicleCount;
    // (no lights to place once main.js has taken the small lights out of the scene: no clustered lighting)
    if (!headlightPool[0]?.parent) return;
    if (litVehicleCount > 1) {
      litVehicles.sort((a, b) => a._effDist - b._effDist);
    }

    const glow = cityUniforms && cityUniforms.uInteriorGlow ? cityUniforms.uInteriorGlow.value : 0.48;
    // Front headlights are off during Midday (0.24) & Golden Hour (0.48); fade in smoothly for Dusk (1.25) & Night (1.55)
    const beamScale = clamp((glow - 0.60) * 1.45, 0.0, 1.28);
    const tailScale = clamp(0.18 + glow * 0.66, 0.24, 1.22);

    const maxDualVehicles = HEADLIGHT_POOL_SIZE >> 1;
    const vehCutoff = litVehicleCount > maxDualVehicles
      ? Math.min(MAX_LIGHT_DIST, litVehicles[maxDualVehicles]._effDist)
      : MAX_LIGHT_DIST;
    let spotUsed = 0;
    if (beamScale > 0.001) {
      for (let i = 0; i < litVehicleCount && spotUsed + 2 <= HEADLIGHT_POOL_SIZE; i++) {
        const v = litVehicles[i];
        const fade = smoothDistFade(v._effDist, vehCutoff * 0.62, vehCutoff);
        if (fade <= 0.001) continue;
        const spec = v.bus ? BUS_SPEC : specOf(v.bodyType);
        const fullReach = HEADLIGHTS.distance;
        let maxReach = fullReach;
        if (player.active && v.pAhead > 0 && v.pAhead < 30) {
          const latWeight = smoothDistFade(Math.abs(v.pRight), 2.2, 5.5);
          const clampedReach = Math.max(4.5, v.pAhead - player.halfL - 1.5);
          maxReach = fullReach + (clampedReach - fullReach) * latWeight;
        }

        const baseInt = (v.bus ? HEADLIGHTS.busIntensity : HEADLIGHTS.intensity) * beamScale * fade;
        // Match the body instance, including suspension and impact rotation.
        dummy.position.set(v.x, v._gy ?? 0, v.z);
        dummy.rotation.set(v.pitch - (v._tp ?? 0), v.yaw + v.yawOffset, v.roll - (v._tr ?? 0), 'YXZ');
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        for (let side = -1; side <= 1; side += 2) {
          const spot = headlightPool[spotUsed++];
          placeVehicleHeadlight(spot, spec, side, dummy.matrix);
          spot.distance = maxReach;
          spot.intensity = baseInt;
        }
      }
    }
    for (let i = spotUsed; i < HEADLIGHT_POOL_SIZE; i++) {
      const spot = headlightPool[i];
      spot.intensity = 0;
      spot.position.set(0, -1000, 0);
    }

    // 1. NYPD emergency roof lightbar flashes (smoothly pulsing red/blue 360° PointLights on nearby patrol cruisers)
    let policeLightsUsed = 0;
    for (let i = 0; i < litVehicleCount && policeLightsUsed < POLICE_LIGHT_POOL_SIZE; i++) {
      const v = litVehicles[i];
      if (!v.isPolice || v._effDist >= 88) continue;
      const fade = smoothDistFade(v._effDist, 52, 88);
      if (fade <= 0.001) continue;
      const wave = Math.sin((clock + v.blinkPhase) * Math.PI * 6.0);
      const redPhase = wave >= 0;
      const pulse = 0.35 + 0.65 * Math.abs(wave);
      const side = redPhase ? -0.36 : 0.36;
      const pt = policeLightPool[policeLightsUsed++];
      pt.color.setHex(redPhase ? 0xff1828 : v.ambulance ? 0xffeedd : 0x1868ff);
      pt.position.set(v.x + side * v._cosY - 0.25 * v._sinY, (v._gy ?? 0) + (v.ambulance ? 2.85 : v.bodyType === 'suv' ? 2.05 : 1.85), v.z - side * v._sinY - 0.25 * v._cosY);
      pt.distance = 12.0;
      pt.intensity = 42.0 * tailScale * fade * pulse;
    }
    // (and the player's own cruiser or ambulance with its siren on)
    for (const rec of [player, player2]) {
      const bar = rec.lights && rec.entity?.lightbar;
      if (!bar || policeLightsUsed >= POLICE_LIGHT_POOL_SIZE) continue;
      const e = rec.entity, wave = Math.sin(clock * Math.PI * 6.0), redPhase = wave >= 0;
      const side = redPhase ? -0.36 : 0.36, s = Math.sin(e.heading || 0), c = Math.cos(e.heading || 0);
      const pt = policeLightPool[policeLightsUsed++];
      pt.color.setHex(e.sirenKind === 'beacon' ? 0xffa018 : redPhase ? 0xff1828 : e.sirenKind === 'ambulance' ? 0xffeedd : 0x1868ff);
      pt.position.set(e.position.x + side * c + bar.z * s, e.position.y + bar.top + 0.15, e.position.z - side * s + bar.z * c);
      pt.distance = 12.0;
      pt.intensity = 42.0 * tailScale * (0.35 + 0.65 * Math.abs(wave));
    }
    for (let i = policeLightsUsed; i < POLICE_LIGHT_POOL_SIZE; i++) {
      const pt = policeLightPool[i];
      pt.intensity = 0;
      pt.position.set(0, -1000, 0);
    }
  }

  function updateSparks(dt) {
    let count = 0;
    for (let s = 0; s < MAX_SPARKS; s++) {
      const sp = sparks[s];
      if (sp.life > 0) {
        sp.life -= dt;
        sp.vy -= 22.0 * dt;
        sp.x += sp.vx * dt;
        sp.y += sp.vy * dt;
        sp.z += sp.vz * dt;
        const floor = groundHeight(sp.x, sp.z) + 0.03;
        if (sp.y < floor) {
          sp.y = floor;
          sp.vy = Math.abs(sp.vy) * 0.45;
          sp.vx *= 0.78;
          sp.vz *= 0.78;
        }
        const tLife = Math.max(0, sp.life / sp.maxLife);
        const spdXZ = Math.hypot(sp.vx, sp.vz) || 0.001;
        const yawSp = Math.atan2(sp.vx, sp.vz);
        const pitchSp = -Math.atan2(sp.vy, spdXZ);
        dummy.position.set(sp.x, sp.y, sp.z);
        dummy.rotation.set(pitchSp, yawSp, 0, 'YXZ');
        dummy.scale.set(tLife, tLife, Math.max(0.4, Math.min(2.2, spdXZ * 0.16)) * tLife);
        dummy.updateMatrix();
        sparkInst.setMatrixAt(count++, dummy.matrix);
      }
    }
    // Keep one degenerate instance for shader warm-up, then hide the empty pool and stop uploading it.
    sparkInst.visible = count > 0 || updates <= 2;
    if (count === 0 && updates <= 2) sparkInst.setMatrixAt(count++, zero);
    sparkInst.count = count;
    if (count > 0) flagRange(sparkInst.instanceMatrix, count);
  }

  // =========================================================================
  // 8. UPDATE
  // =========================================================================
  let lastFocusX = Infinity;
  let aerialX = 0, aerialZ = 0; // how far the focus is moved ahead of a high camera (see update)
  let lastFocusZ = Infinity;
  let vehicleCursor = 0;

  // Lamp: pulling over for a siren. A car with a siren (a cruiser on a call, the ambulance on a run, the corridor's
  // cruiser after a speeder: `isPolice`) closing from behind, at most the two nearest, has the cars ahead in its way
  // ease over to the curb (the curb lane as far as the road's edge allows, swerveRoom) and stop till it has gone by
  // (`pullUntil`, `pullOff`); it passes those well over (ahead).
  // The player's own cruiser or ambulance with its siren on (`player.siren`, either player in split screen), going
  // over 3 m/s, is one too, besides those two (playerSirens: where it is and its heading, as a car's x, z and yaw);
  // and cross traffic short of a junction it's coming up to holds at the line (sirenAhead in mayEnter)
  const sirens = [];
  const playerSirens = [{ x: 0, z: 0, yaw: 0, vx: 0, vz: 0, player: true }, { x: 0, z: 0, yaw: 0, vx: 0, vz: 0, player: true }];
  let playerSirenCount = 0;
  function gatherSirens() {
    sirens.length = 0;
    playerSirenCount = 0;
    for (const c of cars) {
      if (!c.isPolice || !c.edge || c.speed < 3) continue;
      if (Math.abs(c.x - focusX) > 320 || Math.abs(c.z - focusZ) > 320) continue;
      sirens.push(c);
      if (sirens.length >= 2) break;
    }
    for (const rec of [player, player2]) {
      if (!rec.siren || Math.hypot(rec.vx, rec.vz) < 3) continue;
      const ps = playerSirens[playerSirenCount++];
      ps.x = rec.x; ps.z = rec.z; ps.vx = rec.vx; ps.vz = rec.vz;
      ps.yaw = Math.atan2(rec.fx, rec.fz);
      sirens.push(ps);
    }
  }
  // a player's siren coming up to junction n (within 70 m and closing on it, or already in it): cross traffic waits
  function sirenAhead(n) {
    for (let i = 0; i < playerSirenCount; i++) {
      const ps = playerSirens[i];
      const dx = n.x - ps.x, dz = n.z - ps.z, d = Math.hypot(dx, dz);
      if (d < 18 || (d < 70 && dx * ps.vx + dz * ps.vz > 0.5 * d * Math.hypot(ps.vx, ps.vz))) return true;
    }
    return false;
  }
  function yieldToSiren(v) {
    if (v.conn || v.curb || v.parked) return;
    const fx = Math.sin(v.yaw), fz = Math.cos(v.yaw);
    for (const c of sirens) {
      const dx = c.x - v.x, dz = c.z - v.z;
      const along = dx * fx + dz * fz;
      if (along > -4 || along < -75 || Math.abs(dz * fx - dx * fz) > 9) continue;
      if (Math.sin(c.yaw) * fx + Math.cos(c.yaw) * fz < 0.6) continue;
      if (clock >= v.pullUntil) {
        v.pullOff = v.lane === v.edge.lanes.length - 1 ? swerveRoom(v, 1) : 0;
        pulledOver++;
        if (c.player) pulledForPlayer++;
      }
      v.pullUntil = clock + 1.5;
      return;
    }
  }
  let pulledOver = 0;
  let pulledForPlayer = 0, pulledLogged = 0, pulledLogAt = 0; // (logged every 5 s while it climbs: `[siren]`)

  // Lamp: the ambulance (the first van, white with a red band, no names): every 5-10 minutes (10-20 on the Xbox) while
  // it's out near the player, it runs to University Hospital's emergency entrance on E Medical Center Dr, lights and
  // siren on, through the reds, each turn the shortest way there (toHospital: the road graph's distances to it, worked
  // out on the first run), and goes quiet once there (or after four minutes).
  const ambulance = cars.find((c) => c.ambulance) || null;
  const HOSPITAL = { x: 1482, z: -653 }; // University Hospital (its roof heliport, helipads.js)
  let toHospital = null;
  function hospitalDistances() {
    const goal = [];
    let nearest = null, nearestD = Infinity;
    for (const e of edges) {
      if (!e.lanes.length) continue;
      const d = Math.hypot(e.to.x - HOSPITAL.x, e.to.z - HOSPITAL.z);
      if (d < 160 && /Medical Center/.test(e.street || '')) goal.push(e);
      if (d < nearestD) { nearestD = d; nearest = e; }
    }
    if (!goal.length && nearest) goal.push(nearest);
    const into = new Map(); // edge -> the edges turning onto it
    for (const e of edges) for (const m of e.moves) {
      if (!into.has(m.to)) into.set(m.to, []);
      into.get(m.to).push(e);
    }
    const dist = new Map();
    const heap = []; // [d, edge], a binary heap on d
    const push = (d, e) => {
      heap.push([d, e]);
      for (let i = heap.length - 1; i > 0;) {
        const p = (i - 1) >> 1;
        if (heap[p][0] <= heap[i][0]) break;
        [heap[p], heap[i]] = [heap[i], heap[p]]; i = p;
      }
    };
    const pop = () => {
      const top = heap[0], last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        for (let i = 0; ;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i;
          if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
          if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
          if (m === i) break;
          [heap[m], heap[i]] = [heap[i], heap[m]]; i = m;
        }
      }
      return top;
    };
    for (const e of goal) push(e.len * 0.5, e);
    while (heap.length) {
      const [d, e] = pop();
      if (dist.has(e)) continue;
      dist.set(e, d);
      for (const p of into.get(e) || []) if (!dist.has(p) && !p.closed) push(d + p.len, p);
    }
    log(`[ambulance] routes to University Hospital: ${goal.length} entrance roads (${[...new Set(goal.map((e) => e.street))].join(', ')}), ${dist.size} roads lead there`);
    return { dist, goal: new Set(goal) };
  }
  // the move onto the road nearest the hospital by road (chooseMove, for the ambulance on a run)
  function hospitalMove(v, fromLane) {
    let best = null, bestD = Infinity;
    for (const m of v.edge.moves) {
      if (m.to.closed || (fromLane && m.out[v.lane] < 0)) continue;
      const d = toHospital.dist.get(m.to) ?? Infinity;
      if (d < bestD) { bestD = d; best = m; }
    }
    return best;
  }
  function ambulanceRun(v) {
    if (v.goal) {
      const done = !v.edge || toHospital.goal.has(v.edge) || clock > v.runUntil;
      if (done && !v.conn) {
        if (v.edge) log(`[ambulance] ${toHospital.goal.has(v.edge) ? 'at University Hospital' : 'run over'} after ${Math.round(clock - v.runFrom)} s, ${pulledOver} cars pulled over`);
        v.goal = null; v.isPolice = false; v.v0 = v.baseV0;
        v.nextRun = clock + (XBOX ? 600 + Math.random() * 600 : 300 + Math.random() * 300);
      }
      return;
    }
    if (clock < v.nextRun || !v.edge || v.conn || Math.hypot(v.x - focusX, v.z - focusZ) > 300) return;
    toHospital ??= hospitalDistances();
    const d = toHospital.dist.get(v.edge);
    if (d == null || d < 150) { v.nextRun = clock + 30; return; }
    v.goal = 'hospital'; v.isPolice = true; v.runFrom = clock; v.runUntil = clock + 240;
    v.baseV0 ??= v.v0; v.v0 = v.baseV0 * 1.3;
    pulledOver = 0;
    v.move = hospitalMove(v, false) || v.move;
    log(`[ambulance] run to University Hospital from ${v.edge.street || 'a street'}, ${Math.round(d)} m by road`);
  }

  // Lamp: the police (wanted.js keeps the player's record and stars). Whatever the player does wrong at the wheel
  // (watchDriving, and the crashes and knock-downs reported to traffic) goes on their record, and what the police see
  // raises the stars; while there are any, cruisers come after them (pursuit), one more for each star, lights and
  // siren on, each turn the one toward them. At one to three stars they can be lost: out of reach of every one of
  // them a while, and they give up. From four, they never do: a cruiser left behind is sent up the road behind the
  // player again, and the police helicopter (police-heli.js) circles overhead. Stopping, with a cruiser pulled up
  // behind (or the helicopter over them), ends it: a moment later the police hand over the citation, every line of
  // the record under the law it breaks, and it's wiped clean. Nothing is lost either way.
  // And AAPD's Traffic Safety Corridors (safety-corridors.js): one cruiser outside traffic's share (`trap`) waits at
  // the curb on the corridor the player drives toward. Pass it at more than 10 over the posted limit and that's on the
  // record; do something worse near it and it's the first to pull out after them. (Speeding alone brings nobody: the
  // police would be after the player all the time.)
  const trapCar = cars.find((c) => c.trap) || null;
  const trap = { state: 'idle', corridor: null, since: 0, cooldown: 0 };
  // the cruisers after the player (`units`, each `chase`), and how it stands: 'none', 'chase', or 'stopped' (pulled
  // over, the citation coming); `still` how long they've been stopped for it, `hidden` how long out of every one's
  // reach, `fled` once they've run from it a while
  const pursuit = { units: [], state: 'none', since: 0, still: 0, hidden: 0, nextUnit: 0, fled: false };
  const wanted = createWanted();
  const policeHeli = createPoliceHeli(scene);
  // the cruiser the player just hit, which joins first
  let rammedCop = null;
  // the last crash or knock-down, and where: driving off 80 m from it before the police stop them is leaving the scene
  let scene0 = null;
  let onNotice = null;
  let corridors = null;
  const playerMph = () => Math.hypot(player.vx, player.vz) / 0.44704;
  // a cruiser within r of the player, to see what they do (one on patrol, the corridor's at the curb, or any already
  // after them)
  function policeNear(r = 120) {
    if (pursuit.units.length) return true;
    for (const c of cars) {
      if (!(c.cruiser || c.trap) || !c.edge) continue;
      const dx = c.x - player.x, dz = c.z - player.z;
      if (dx * dx + dz * dz < r * r) return true;
    }
    return false;
  }
  // something the player did wrong: on the record, and toward the stars as its kind says (wanted.js KINDS `stars`):
  // the traffic offences never; a hard crash, leaving its scene, ramming a cruiser and running from one only with the
  // police near enough to see it; hurting someone always
  function offence(kind, detail = null, worst = 0, seen = null, again = 2) {
    if (player.police) return;
    const when = KINDS[kind]?.stars ?? 'seen';
    wanted.offence(kind, clock, { detail, worst, seen: when === 'always' || (when === 'seen' && (seen ?? policeNear())), again });
    if (kind === 'crash' || kind === 'pedestrian') scene0 = { x: player.x, z: player.z, hurt: kind === 'pedestrian' || !!scene0?.hurt };
  }
  function trapPlace(v, c) {
    // a road of the corridor running the way the player is headed, about 350 m on ahead of them (nearer the corridor's
    // own watching spot where it has one, Packard's at Platt)
    const sp = Math.hypot(player.vx, player.vz) || 1, hx = player.vx / sp, hz = player.vz / sp;
    // (out of sight if it can be, else no nearer than 300 m: a car at the curb that far off showing up goes unseen)
    let best = null, bestD = Infinity, bestS = 0;
    for (const e of c.edges) {
      if (e.dx * hx + e.dz * hz < 0.7 || e.len < 2 * v.half + 12 || e.closed) continue;
      const lane = e.lanes.length - 1;
      for (let s = v.half + 6; s <= e.len - v.half - 6; s += 15) {
        const x = e.sx + e.dx * s + e.rx * e.lanes[lane], z = e.sz + e.dz * s + e.rz * e.lanes[lane];
        const mx = x - player.x, mz = z - player.z, ahead = mx * hx + mz * hz;
        if (ahead < 200 || ahead > 650 || Math.abs(mz * hx - mx * hz) > 250) continue;
        const seen = hasView && visible(x, z, 22);
        if (seen && ahead < 300) continue;
        const d = Math.abs(ahead - 350) + (seen ? 400 : 0) + (c.at ? 0.3 * Math.hypot(x - c.spot.x, z - c.spot.z) : 0);
        if (d < bestD) { bestD = d; best = e; bestS = s; }
      }
    }
    if (!best) return false;
    const lane = best.lanes.length - 1, s = bestS;
    place(v, best, lane, s);
    v.speed = 0;
    v.dl = 0;
    locate(v);
    v.yaw = Math.atan2(v.tx, v.tz);
    const room = swerveRoom(v, 1);
    v.dl = room > 0 ? room : 0;
    locate(v);
    v.parked = true;
    v.isPolice = false;
    return true;
  }
  // the corridor's cruiser, done: back to waiting for the next
  function trapEnd(v) {
    trap.state = 'idle';
    trap.since = clock;
    v.isPolice = false;
    v.parked = false;
    v.chase = false;
    v.v0 = v.baseV0 ?? v.v0;
  }
  // a cruiser joins the pursuit, lights and siren on, as fast as it takes
  function joinPursuit(v) {
    if (v.chase) return;
    v.parked = false;
    v.chase = true;
    v.isPolice = true;
    v.baseV0 ??= v.v0;
    v.v0 = v.baseV0 * 1.7;
    v.move = chaseMove(v, true) || v.move;
    pursuit.units.push(v);
    if (v.trap) { trap.state = 'pursuit'; trap.since = clock; }
  }
  // and leaves it: drives on as before (the corridor's goes, out of sight), its calls a couple of minutes off
  function releaseUnit(v) {
    v.chase = false;
    v.isPolice = false;
    v.parked = false;
    v.v0 = v.baseV0 ?? v.v0;
    // (Lamp: done backing off and boxing in; on its lane, done with the ground's heights too. One off the roads keeps
    // to the ground it's on, and finds its way back to a road, or goes home out of sight: strayBack)
    v.backUntil = 0; v.boxed = 0; v.backs = 0; v.homeAfter = 0;
    if (!v.homing && !v.air) { v.ay = null; v.vyG = 0; }
    if (v.trap) { trap.state = 'leave'; trap.since = clock; }
    else v.nextCall = clock + 120;
    v.leftAt = clock;
  }
  function endPursuit(why) {
    if (pursuit.state !== 'none') log(`[police] the pursuit ends: ${why}`);
    for (const v of pursuit.units) releaseUnit(v);
    pursuit.units.length = 0;
    pursuit.state = 'none';
    pursuit.fled = false;
    scene0 = null;
  }
  // a cruiser put on a road behind the player, 90-220 m back and going their way, out of sight where it can be
  function placeBehind(v) {
    // (the way they're going; standing still, the way they face)
    const sp = Math.hypot(player.vx, player.vz), hx = sp > 2 ? player.vx / sp : player.fx ?? 0, hz = sp > 2 ? player.vz / sp : player.fz ?? 1;
    let best = null, bestD = Infinity, bestS = 0, bestLane = 0;
    for (const e of edges) {
      if (!e.general || e.closed || e.dx * hx + e.dz * hz < 0.6 || e.len < 2 * v.half + 8) continue;
      const mx0 = e.sx - player.x, mz0 = e.sz - player.z;
      if (mx0 * mx0 + mz0 * mz0 > 300 * 300 && (e.sx + e.dx * e.len - player.x) ** 2 + (e.sz + e.dz * e.len - player.z) ** 2 > 300 * 300) continue;
      for (let s = v.half + 4; s <= e.len - v.half - 4; s += 12) {
        const x = e.sx + e.dx * s, z = e.sz + e.dz * s;
        const back = -((x - player.x) * hx + (z - player.z) * hz), aside = Math.abs((z - player.z) * hx - (x - player.x) * hz);
        if (back < 90 || back > 220 || aside > 40 || vehicles.some((o) => o !== v && o.edge && Math.abs(o.x - x) < 14 && Math.abs(o.z - z) < 14)) continue;
        // (never where it's in view: it would be seen to appear)
        if (hasView && visible(x, z, 22)) continue;
        const d = Math.abs(back - 140) + aside * 2;
        if (d < bestD) { bestD = d; best = e; bestS = s; bestLane = 0; }
      }
    }
    // (off the road, with none behind them: on whatever road's a way off, out of sight, headed toward them; it comes
    // the rest of the way across the ground, homeIn)
    if (!best) for (const e of edges) {
      if (!e.general || e.closed || e.len < 2 * v.half + 8) continue;
      for (let s = v.half + 4; s <= e.len - v.half - 4; s += 12) {
        const x = e.sx + e.dx * s, z = e.sz + e.dz * s, dx = player.x - x, dz = player.z - z, r = Math.hypot(dx, dz);
        if (r < 70 || r > 200 || (e.dx * dx + e.dz * dz) / r < 0 || vehicles.some((o) => o !== v && o.edge && Math.abs(o.x - x) < 14 && Math.abs(o.z - z) < 14)) continue;
        if (hasView && visible(x, z, 22)) continue;
        const d = Math.abs(r - 110);
        if (d < bestD) { bestD = d; best = e; bestS = s; bestLane = 0; }
      }
    }
    if (!best) return false;
    place(v, best, bestLane, bestS);
    v.speed = Math.max(8, sp * 0.8);
    v.dl = 0;
    locate(v);
    v.yaw = Math.atan2(v.tx, v.tz);
    return true;
  }
  // Lamp: a cruiser sent in ahead of the player, on the road they're on (or one near it) 150 to 260 m on, coming the
  // other way at them to cut them off, out of sight where it can be
  function placeAhead(v) {
    const sp = Math.hypot(player.vx, player.vz);
    if (sp < 8) return false;
    const hx = player.vx / sp, hz = player.vz / sp;
    let best = null, bestD = Infinity, bestS = 0;
    for (const e of edges) {
      if (!e.general || e.closed || e.dx * hx + e.dz * hz > -0.6 || e.len < 2 * v.half + 8) continue;
      const ex = e.sx + e.dx * e.len / 2 - player.x, ez = e.sz + e.dz * e.len / 2 - player.z;
      if (ex * ex + ez * ez > (300 + e.len / 2) ** 2) continue;
      for (let s = v.half + 4; s <= e.len - v.half - 4; s += 12) {
        const x = e.sx + e.dx * s, z = e.sz + e.dz * s;
        const on = (x - player.x) * hx + (z - player.z) * hz, aside = Math.abs((z - player.z) * hx - (x - player.x) * hz);
        if (on < 150 || on > 260 || aside > 30) continue;
        if (vehicles.some((o) => o !== v && o.edge && Math.abs(o.x - x) < 14 && Math.abs(o.z - z) < 14)) continue;
        if (hasView && visible(x, z, 22)) continue;
        const d = Math.abs(on - 200) + aside * 3;
        if (d < bestD) { bestD = d; best = e; bestS = s; }
      }
    }
    if (!best) return false;
    place(v, best, 0, bestS);
    v.speed = 12;
    v.dl = 0;
    locate(v);
    v.yaw = Math.atan2(v.tx, v.tz);
    return true;
  }
  // Lamp: can a cruiser off its lane drive at (x, z), `clear` metres round it: anywhere a car can (the roadway, and
  // the grass, the parks, the woods, the paths, the stadium's field), short of a building, a tree trunk, a pole or a
  // wall, and of water deeper than a puddle at the river's edge. The trunks and poles are the player's car's own
  // colliders (setColliderQuery, from main.js); without them only the buildings stop it
  let colliderQuery = null;
  // (inside Michigan Stadium's outer wall a car drives on its field, its walls and its stands, as the player's does:
  // controllers.js carSurface; its own collider, which keeps cars out from outside, isn't a wall from in there)
  const inBowl = (x, z) => carSurface(x, z) !== null;
  const stadiumCollider = (c) => !c.solid && (c.stadium || (!c.polygon && !c.obb && !c.keepsSurvey
    && bowlSurface((c.minX + c.maxX) / 2, (c.minZ + c.maxZ) / 2) !== null));
  // (`y`, the cruiser's own height: up a rollback's bed or a ramp, what's beside it below its wheels isn't in its way;
  // without it, the ground's)
  function groundClear(x, z, clear, y = null) {
    if (riverDepth(x, z) > 0.25) return false;
    const bowl = inBowl(x, z);
    if (!bowl && !network.walkable(x - clear, x + clear, z - clear, z + clear) && !network.isRoadClear(x, z, clear)) return false;
    if (!colliderQuery) return true;
    const g = Number.isFinite(y) ? y : groundHeight(x, z);
    for (const c of colliderQuery(x, z, clear + 1)) {
      if (c.minX > x + clear || c.maxX < x - clear || c.minZ > z + clear || c.maxZ < z - clear) continue;
      // (not what's down already, nor overhead, nor what's flat to drive over: a curb, a bowl's floor)
      if (c.knock?.down || (c.minY ?? -Infinity) > g + 2 || (c.maxY ?? Infinity) < g + 0.4) continue;
      if (bowl && stadiumCollider(c)) continue;
      // (nor a ramp, a bed or a roof whose top is what a car drives on there, and within a climb of where it is)
      if (groundQuery && Number.isFinite(c.maxY)) { const top = groundQuery(x, z, g); if (Number.isFinite(top) && top > c.maxY - 0.5 && top < g + 1.5) continue; }
      if (c.polygon && !polygonBoxOverlaps(c.polygon, x, z, clear, clear)) continue;
      // (a turned box by its own sides, not the square round it: a fence, a parked car, a trailer at an angle)
      const o = !c.polygon && c.obb;
      if (o) {
        const dx = x - o.cx, dz = z - o.cz, ac = Math.abs(o.cs), as = Math.abs(o.sn), r = clear * (ac + as);
        if (Math.abs(dx * o.cs - dz * o.sn) > o.hx + r || Math.abs(dx * o.sn + dz * o.cs) > o.hz + r) continue;
      }
      return false;
    }
    return true;
  }
  // Lamp: whether cruiser v can get to the player straight across the ground between: no building, no water and no
  // stadium wall (one inside the bowl, the other out) in the way. Without it, it's not there to pull them over
  function reaches(v) {
    if (inBowl(v.x, v.z) !== inBowl(player.x, player.z)) return false;
    const dx = player.x - v.x, dz = player.z - v.z, n = Math.ceil(Math.hypot(dx, dz) / 3);
    for (let i = 1; i < n; i++) {
      const x = v.x + (dx * i) / n, z = v.z + (dz * i) / n;
      if (riverDepth(x, z) > 0.6) return false;
      if (!inBowl(x, z) && !network.walkable(x - 0.3, x + 0.3, z - 0.3, z + 0.3) && !network.isRoadClear(x, z, 0.3)) return false;
    }
    return true;
  }
  // Lamp: a chasing cruiser's height, the ramps and the dirt piles and the stands as the player's car has them
  // (setGroundQuery, controllers.js getGroundHeight): up a slope as fast as it carries it, and fast off the top of one
  // (a ramp's lip, a crest) into the air on an arc, gravity bringing it down, landing with a bump. Only one off its
  // lane leaves the ground; one on its lane keeps to it. `ay` is its height, for its body (renderCar)
  let groundQuery = null;
  function chaseGround(v, y) {
    const road = rideHeight(v);
    if (!groundQuery || (v.edge && !v.homing && !v.air)) return road;
    const g = groundQuery(v.x, v.z, y);
    return Number.isFinite(g) ? (v.edge?.street && OVERPASS_STREETS.has(v.edge.street) ? Math.max(g, road) : g) : road;
  }
  function chaseVertical(v, dt) {
    if (!v.air && (!v.chase || !v.homing)) { v.ay = null; v.vyG = 0; return; }
    const prevY = v.ay ?? rideHeight(v);
    const ground = chaseGround(v, prevY);
    const a = v.air;
    if (a) {
      a.vy -= 9.8 * dt;
      v.ay = prevY + a.vy * dt;
      if (v.ay > ground) return;
      v.ay = ground;
      // (down: hard, it bounces a little, and loses some of its speed)
      if (a.vy < -3 && a.bounces < 1) { a.vy = -a.vy * 0.18; a.vy0 = Math.max(a.vy, 1); a.bounces++; v.speed *= 0.9; v.pitchVel -= 1.2; return; }
      v.air = null; v.vyG = 0; v.pitchVel -= Math.min(2, -a.vy * 0.15);
      return;
    }
    // on the ground: its slope over the last 2 m it came
    const dx = v.x - v.prevX, dz = v.z - v.prevZ, l = Math.hypot(dx, dz);
    let slopeVy = 0;
    if (l > 1e-4 && groundQuery) {
      const behind = groundQuery(v.x - (dx / l) * 2, v.z - (dz / l) * 2, prevY);
      if (Number.isFinite(behind)) slopeVy = clamp((ground - behind) / 2, -0.45, 1) * (l / dt);
    }
    const ballistic = prevY + (v.vyG ?? 0) * dt - 4.9 * dt * dt;
    if (v.homing && ((ballistic > ground + 0.08 && v.speed > 9 && (v.vyG ?? 0) > 1) || ballistic > ground + 1.2)) {
      const tp = v._tp ?? 0;
      v.air = { vy: (v.vyG ?? 0) - 9.8 * dt, vy0: Math.max(1, v.vyG ?? 0), tp, bounces: 0 };
      v.ay = ballistic;
      log(`[police] a cruiser flies off after the player at ${Math.round(v.speed * 2.237)} mph`);
      return;
    }
    v.vyG = slopeVy;
    v.ay = ground;
  }
  // where the player last took off, and the way they were going (homeIn: the cruisers after them go for the same ramp)
  let takeoff = null, wasUp = false;
  function watchTakeoff() {
    const up = !!(player.active && player.entity?.airborne);
    if (up && !wasUp) {
      const sp = Math.hypot(player.vx, player.vz) || 1;
      takeoff = { x: player.x - player.vx * 0.05, z: player.z - player.vz * 0.05, fx: player.vx / sp, fz: player.vz / sp, speed: sp, down: Infinity };
      log(`[police] the player took off at ${Math.round(sp * 2.237)} mph; ${pursuit.units.length} after them`);
    } else if (!up && wasUp && takeoff) takeoff.down = clock;
    wasUp = up;
  }
  // (off the roads the player is out of the lanes' reach: a cruiser comes after them across the ground from farther)
  let offRoadAt = -Infinity, offRoad = false;
  function playerOffRoad() {
    if (clock - offRoadAt > 0.5) { offRoadAt = clock; offRoad = !network.isRoadClear(player.x, player.z, 0.5); }
    return offRoad;
  }
  // Lamp: the chasing cruiser, within 60 m of the player (180 m when they've left the roads), leaves its lane and drives
  // straight at them, over the roadway and off it, across lawns, parks, woods and the stadium's field (groundClear),
  // round anything solid, aiming a little ahead of where they're going, as fast as it takes and slowing to pull up
  // behind them; farther off, or blocked, it goes back to a lane of the street it's on and follows the streets
  // (chaseMove)
  function homeIn(v, dt) {
    // (in the air off a jump: on as it left the ground, no steering till it's down, chaseVertical)
    if (v.air) {
      v.x += Math.sin(v.yaw) * v.speed * dt; v.z += Math.cos(v.yaw) * v.speed * dt;
      v.acc = 0; v.homing = true;
      return true;
    }
    const d = Math.hypot(player.x - v.x, player.z - v.z);
    // (and from farther, the player stopped: it comes the rest of the way straight to them, not round the streets)
    const still = Math.hypot(player.vx, player.vz) < 1;
    // (and the player off a jump, or just down from one, with the ramp ahead of it: from its lane to the ramp)
    const t = takeoff, ramp = t && clock - t.down < 4 && (t.x - v.x) * t.fx + (t.z - v.z) * t.fz > 0 && Math.hypot(t.x - v.x, t.z - v.z) < 150;
    const far = playerOffRoad() || ramp ? 260 : still ? 200 : 80, start = playerOffRoad() || ramp ? 180 : still ? 150 : 60;
    if (!v.chase || pursuit.state === 'none' || !player.active || d > far || (!v.homing && (d > start || clock < (v.homeAfter ?? 0)))) {
      // (let go off the roads: a lane looked for twice a second, and toward the nearest road between, strayBack)
      if (v.homing && !v.chase && clock < (v.strayTry ?? 0)) { strayBack(v, dt); return true; }
      if (v.homing && !unhome(v)) {
        if (v.chase) v.speed *= Math.exp(-dt * 2);
        else { v.strayTry = clock + 0.5; strayBack(v, dt); }
        return true;
      }
      return false;
    }
    let ax = player.x + player.vx * 0.6 - v.x, az = player.z + player.vz * 0.6 - v.z;
    // (the player off a jump, or just down from one: for the ramp they took off from, on the line they took it, to
    // fly off it after them)
    if (ramp) {
      const bx = t.x - v.x, bz = t.z - v.z, ahead = bx * t.fx + bz * t.fz;
      if (ahead > 0 && Math.hypot(bx, bz) < 90) {
        const lead = Math.min(12, ahead * 0.5);
        ax = t.x - t.fx * lead - v.x; az = t.z - t.fz * lead - v.z;
        if (ahead < 6) { ax = t.fx; az = t.fz; }
      }
    }
    let dy = Math.atan2(ax, az) - v.yaw;
    dy -= Math.round(dy / (Math.PI * 2)) * Math.PI * 2;
    const rate = 1.3 + 0.9 * Math.max(0, 1 - v.speed / 25);
    v.yaw += Math.max(-rate * dt, Math.min(rate * dt, dy));
    const ps = Math.hypot(player.vx, player.vz);
    // as fast as it takes, but never faster than it can brake from to pull up 7 m behind them (6 m/s²)
    let target = Math.min(62, ps * 1.15 + 20, ps + Math.sqrt(12 * Math.max(0, d - 7)));
    if (Math.abs(dy) > 0.9) target *= 0.5;
    // (one ahead of them as they come, sent in to cut them off: it slows and stops in their way, a block they can go
    // round, never driven into them head on)
    if (!ramp && ps > 5 && (v.x - player.x) * player.vx + (v.z - player.z) * player.vz > 0) target = Math.min(target, Math.max(0, (d - 30) * 0.4));
    // (for the ramp, at the speed they took it at, at least, to clear what they cleared)
    if (ramp) target = Math.max(target, Math.min(45, t.speed));
    // the way ahead clear of curbs, medians and buildings: straight on if it is, else the nearest heading either side
    // that is (looking further ahead the faster it goes)
    const look = 2.4 + v.speed * 0.35, h = v.ay ?? rideHeight(v);
    let ok = false;
    for (const off of [0, 0.2, -0.2, 0.45, -0.45, 0.8, -0.8, 1.2, -1.2, 1.6, -1.6]) {
      const y = v.yaw + off;
      // (the near half too, so nothing thin, a fence or a wall, is stepped over)
      const sy = Math.sin(y), cy = Math.cos(y);
      if (!groundClear(v.x + sy * look, v.z + cy * look, 0.9, h) || !groundClear(v.x + sy * 1.2, v.z + cy * 1.2, 0.8, h) || carInWay(v, y, look)) continue;
      v.yaw += Math.max(-rate * dt * 1.5, Math.min(rate * dt * 1.5, off));
      if (Math.abs(off) > 0.3) target = Math.min(target, 14);
      ok = true;
      break;
    }
    if (!ok) target = 0;
    // (boxed in, a car right in front of it or a wall: it backs off a few metres, turning, and tries again)
    v.boxed = !ok && v.speed < 1 ? (v.boxed ?? 0) + dt : 0;
    if (ok) v.backs = 0;
    if (v.boxed > 0.6 && (v.backs ?? 0) < 2) { v.backUntil = clock + 1.4; v.backs = (v.backs ?? 0) + 1; v.boxed = 0; }
    if (clock < (v.backUntil ?? 0)) {
      const bx = v.x - Math.sin(v.yaw) * 3 * dt, bz = v.z - Math.cos(v.yaw) * 3 * dt;
      if (groundClear(bx, bz, 0.6, h)) { v.x = bx; v.z = bz; }
      v.yaw += Math.sign(dy || 1) * 0.6 * dt;
      v.speed = 0; v.acc = 0; v.homing = true;
      v.tx = Math.sin(v.yaw); v.tz = Math.cos(v.yaw); v.nose = 0; v.dl = 0; v.dlv = 0;
      return true;
    }
    v.acc = Math.max(-9, Math.min(5, (target - v.speed) * 2));
    v.speed = Math.max(0, v.speed + v.acc * dt);
    const fx = Math.sin(v.yaw), fz = Math.cos(v.yaw);
    const nx = v.x + fx * v.speed * dt, nz = v.z + fz * v.speed * dt;
    // (and never into the player: it holds 6 m off them)
    if (Math.hypot(player.x - nx, player.z - nz) < 6 && Math.hypot(player.x - nx, player.z - nz) < d) v.speed = Math.min(v.speed, ps);
    // (the way ahead seen clear, the boxes ahead swept over everything as it comes; or out of where it's standing,
    // put down at a curb or against a post)
    else if (ok || groundClear(nx, nz, 0.6, h) || !groundClear(v.x, v.z, 0.6, h)) { v.x = nx; v.z = nz; }
    else if (!v.homing) return false;
    else v.speed = 0;
    // (stuck: back to a lane, and a few seconds there before it tries across the ground again)
    // (still boxed in, backed off twice: by the streets)
    if (!ok && v.speed < 1 && (v.backs ?? 0) >= 2 && v.boxed > 0.6 && unhome(v)) { v.homeAfter = clock + 4; v.backs = 0; return false; }
    v.homing = true;
    v.tx = fx; v.tz = fz; v.nose = 0; v.dl = 0; v.dlv = 0;
    return true;
  }
  // another car, bus or cruiser in the way of v heading `y` over the next `look` metres (homeIn: it goes round, or
  // waits, rather than through)
  function carInWay(v, y, look) {
    const fx = Math.sin(y), fz = Math.cos(y), wide = (v.halfWidth ?? 0.9) + 0.5;
    for (const o of vehicles) {
      if (o === v || !o.edge) continue;
      const dx = o.x - v.x, dz = o.z - v.z;
      if (Math.abs(dx) > look + 8 || Math.abs(dz) > look + 8) continue;
      const ahead = dx * fx + dz * fz, side = Math.abs(dx * fz - dz * fx);
      if (ahead > 0 && ahead < look + v.half + (o.half ?? 2.3) && side < wide + (o.halfWidth ?? 0.9)) return true;
    }
    return false;
  }
  // the edges whose stretch comes within 30 m of each 30 m square, in the order of `edges` (unhome looks only through
  // those in its car's square: a lane farther off is never taken)
  let homeGrid = null;
  const HOME_CELL = 30, homeCell = (x, z) => Math.floor(x / HOME_CELL) * 65536 + Math.floor(z / HOME_CELL);
  function homeEdges(x, z) {
    if (!homeGrid) {
      homeGrid = new Map();
      for (const e of edges) {
        const ex = e.sx + e.dx * e.len, ez = e.sz + e.dz * e.len;
        const x0 = Math.floor((Math.min(e.sx, ex) - HOME_CELL) / HOME_CELL), x1 = Math.floor((Math.max(e.sx, ex) + HOME_CELL) / HOME_CELL);
        const z0 = Math.floor((Math.min(e.sz, ez) - HOME_CELL) / HOME_CELL), z1 = Math.floor((Math.max(e.sz, ez) + HOME_CELL) / HOME_CELL);
        for (let i = x0; i <= x1; i++) for (let j = z0; j <= z1; j++) {
          const k = i * 65536 + j;
          let list = homeGrid.get(k);
          if (!list) homeGrid.set(k, (list = []));
          list.push(e);
        }
      }
    }
    return homeGrid.get(homeCell(x, z)) ?? [];
  }
  // back onto the nearest lane going its way, keeping its speed
  function unhome(v) {
    v.homing = false;
    const fx = Math.sin(v.yaw), fz = Math.cos(v.yaw);
    let best = null, bestD = 30, bestS = 0;
    const near = homeEdges(v.x, v.z);
    for (const e of near) {
      if (!e.general || e.closed || e.dx * fx + e.dz * fz < 0.3) continue;
      const px = v.x - e.sx, pz = v.z - e.sz, s = px * e.dx + pz * e.dz;
      if (s < v.half || s > e.len - v.half) continue;
      const off = Math.abs(pz * e.dx - px * e.dz);
      if (off < bestD) { bestD = off; best = e; bestS = s; }
    }
    // (none going its way: the nearest lane either way, turned to it, when it's done with the player; else it stays
    // where it is, off its lane, till there is one)
    if (!best && !v.chase) for (const e of near) {
      if (!e.general || e.closed) continue;
      const px = v.x - e.sx, pz = v.z - e.sz, s = px * e.dx + pz * e.dz;
      if (s < v.half || s > e.len - v.half) continue;
      const off = Math.abs(pz * e.dx - px * e.dz);
      if (off < bestD) { bestD = off; best = e; bestS = s; }
    }
    if (!best) { v.homing = true; return false; }
    const speed = v.speed;
    place(v, best, 0, bestS);
    v.speed = speed;
    locate(v);
    v.yaw = Math.atan2(v.tx, v.tz);
    // (after the player while it chases; done with them, on its way as any car)
    v.move = (v.chase ? chaseMove(v, true) : chooseMove(v, true)) || v.move;
    return true;
  }
  // Lamp: a cruiser let go off the roads with no lane near (out in a park, on Michigan Stadium's field): it drives back
  // across the ground toward the nearest road, round what's in the way, till a lane's within reach of unhome; or, out
  // of sight, goes home (pursuitTick), never left standing there
  function strayBack(v, dt) {
    if (v.air) { v.x += Math.sin(v.yaw) * v.speed * dt; v.z += Math.cos(v.yaw) * v.speed * dt; return; }
    if (!v.strayTo || clock > v.strayTo.at) {
      let bx = v.x, bz = v.z, bd = Infinity;
      for (const e of edges) {
        if (!e.general || e.closed || e.len < 2 * v.half + 4) continue;
        const px = v.x - e.sx, pz = v.z - e.sz, s = Math.max(v.half, Math.min(e.len - v.half, px * e.dx + pz * e.dz));
        const x = e.sx + e.dx * s, z = e.sz + e.dz * s, d = (x - v.x) ** 2 + (z - v.z) ** 2;
        if (d < bd) { bd = d; bx = x; bz = z; }
      }
      v.strayTo = { x: bx, z: bz, at: clock + 2 };
    }
    let dy = Math.atan2(v.strayTo.x - v.x, v.strayTo.z - v.z) - v.yaw;
    dy -= Math.round(dy / (Math.PI * 2)) * Math.PI * 2;
    const h = v.ay ?? rideHeight(v), look = 3 + v.speed * 0.4;
    let ok = false, target = 7;
    for (const off of [0, 0.35, -0.35, 0.8, -0.8, 1.3, -1.3]) {
      const y = v.yaw + Math.max(-0.6, Math.min(0.6, dy)) + off, sy = Math.sin(y), cy = Math.cos(y);
      if (!groundClear(v.x + sy * look, v.z + cy * look, 0.9, h) || !groundClear(v.x + sy * 1.2, v.z + cy * 1.2, 0.8, h) || carInWay(v, y, look)) continue;
      v.yaw += Math.max(-1.2 * dt, Math.min(1.2 * dt, y - v.yaw));
      if (Math.abs(off) > 0.3) target = 4;
      ok = true;
      break;
    }
    // (nowhere clear ahead: turning where it stands)
    if (!ok) { target = 0; v.yaw += 0.5 * dt; }
    v.acc = Math.max(-6, Math.min(3, (target - v.speed) * 2));
    v.speed = Math.max(0, v.speed + v.acc * dt);
    const fx = Math.sin(v.yaw), fz = Math.cos(v.yaw);
    if (ok) { v.x += fx * v.speed * dt; v.z += fz * v.speed * dt; }
    v.tx = fx; v.tz = fz; v.nose = 0; v.dl = 0; v.dlv = 0;
  }
  // one more cruiser after the player: the one they hit, else the nearest on patrol that's close, else the corridor's
  // at the curb nearby, else one farther off sent up the road behind them out of sight
  let dispatchFailedAt = null;
  function dispatch() {
    const free = (c) => c.cruiser && !c.trap && c.edge && !c.chase && !c.parked && !c.conn && !c.homing;
    let best = rammedCop && free(rammedCop) ? rammedCop : null;
    rammedCop = null;
    let bestD = 150;
    if (!best) for (const c of cars) {
      if (!free(c)) continue;
      const d = Math.hypot(c.x - player.x, c.z - player.z);
      if (d < bestD) { bestD = d; best = c; }
    }
    if (!best && trapCar?.edge && trap.state === 'wait' && Math.hypot(trapCar.x - player.x, trapCar.z - player.z) < 300) best = trapCar;
    if (!best) {
      let far = null, farD = Infinity;
      for (const c of cars) {
        if (!free(c)) continue;
        const d = Math.hypot(c.x - player.x, c.z - player.z);
        if (d < farD && (!hasView || !visible(c.x, c.z, 22))) { farD = d; far = c; }
      }
      if (far && placeBehind(far)) best = far;
    }
    // (none out on patrol to send: one of the reserve)
    if (!best) {
      const r = cars.find((c) => c.reserve && !c.edge);
      if (r && placeBehind(r)) best = r;
    }
    if (!best) {
      if (clock - (dispatchFailedAt ?? -Infinity) > 10) { dispatchFailedAt = clock; log(`[police] no cruiser to send (${pursuit.units.length} for ${wanted.stars} star${wanted.stars === 1 ? '' : 's'})`); }
      return;
    }
    joinPursuit(best);
    log(`[police] a cruiser ${Math.round(Math.hypot(best.x - player.x, best.z - player.z))} m off joins the pursuit (${pursuit.units.length} for ${wanted.stars} star${wanted.stars === 1 ? '' : 's'})`);
  }

  function pursuitTick(dt) {
    watchTakeoff();
    // (none after one of their own: in a police car, it's all let go)
    if (player.police) {
      if (wanted.stars || pursuit.state !== 'none') { endPursuit('in a police car'); wanted.clear(clock); }
      wanted.update(dt, clock, false);
      policeHeli.update(dt, false, null);
      return;
    }
    // (the reserve's cruisers, done, go back off the road once nobody sees them)
    for (const v of cars) {
      if (v.reserve && v.edge && !v.chase && !v.conn && clock - (v.leftAt ?? 0) > 8 && (!hasView || !visible(v.x, v.z, 22))
        && Math.hypot(v.x - player.x, v.z - player.z) > 150) { v.edge = null; v.homing = false; }
      // (Lamp: and any let go still off the roads, out of sight a moment and not right by the player: home, brought
      // back in on a road like any car; strayBack)
      else if (v.homing && v.edge && !v.chase && !v.air && clock - (v.leftAt ?? 0) > 1 && (!hasView || !visible(v.x, v.z, 22))
        && Math.hypot(v.x - player.x, v.z - player.z) > 40) {
        log(`[police] a cruiser let go off the roads goes home out of sight, ${Math.round(Math.hypot(v.x - player.x, v.z - player.z))} m off`);
        v.edge = null; v.homing = false; v.ay = null; v.vyG = 0; v.speed = 0; v.strayTo = null;
        if (v.trap) trapEnd(v);
      }
    }
    // (a cruiser taken off the road is out of it)
    for (let i = pursuit.units.length - 1; i >= 0; i--) {
      const v = pursuit.units[i];
      if (v.edge) continue;
      pursuit.units.splice(i, 1);
      v.chase = false; v.isPolice = false; v.homing = false;
      if (v.trap) trapEnd(v);
    }
    const mph = playerMph();
    // (they can be caught up with in a car, on foot or on a bike; up in the helicopter or out on the river, only by
    // the police helicopter)
    const onRoad = player.active && (player.mode === 'car' || player.mode === 'person' || player.mode === 'cyclist');
    if (scene0 && pursuit.state !== 'stopped' && Math.hypot(player.x - scene0.x, player.z - scene0.z) > 80) {
      const hurt = scene0.hurt;
      scene0 = null;
      offence(hurt ? 'sceneHurt' : 'scene', null, 0, null, 30);
    }
    const stars = wanted.stars;
    if (!stars) {
      if (pursuit.state !== 'none') endPursuit('the record wiped');
      wanted.update(dt, clock, false);
      policeHeli.update(dt, false, player);
      return;
    }
    if (pursuit.state === 'none') {
      Object.assign(pursuit, { state: 'chase', since: clock, still: 0, hidden: 0, nextUnit: clock, fled: false });
      log(`[police] wanted: ${stars} star${stars === 1 ? '' : 's'}`);
    }
    // one cruiser for each star, a few seconds apart (none sent up behind them while they're getting away, below four)
    if (onRoad && pursuit.state === 'chase' && pursuit.units.length < stars && clock >= pursuit.nextUnit
      && (stars >= 4 || pursuit.hidden < 1 || !pursuit.units.length)) {
      pursuit.nextUnit = clock + (pursuit.units.length ? 5 : 0.5);
      dispatch();
    }
    // from four stars they don't give up (and at any, once the player's stopped): one left behind, more than 250 m
    // off or out of sight 3 s, is sent in again, up the road behind them, or every other time from five stars, on the
    // road ahead of them coming the other way
    const halted = mph < 2, bowlP = inBowl(player.x, player.z);
    if ((stars >= 4 || halted) && onRoad) {
      for (const v of pursuit.units) {
        const d = Math.hypot(v.x - player.x, v.z - player.z);
        v.unseen = hasView && !visible(v.x, v.z, 22) ? (v.unseen ?? 0) + dt : 0;
        if (v.homing || v.conn || v.air || clock - (v.resent || 0) < 3) continue;
        // (never one in view, however far, nor one at the stadium with the player in it: in the bowl, behind the stands
        // and walls, it's still coming)
        if (v.unseen < 0.5 || inBowl(v.x, v.z) || (bowlP && d < 250)) continue;
        if (d < 250 && (v.unseen < 3 || d < 120)) continue;
        v.resent = clock;
        v.unseen = 0;
        // (Lamp: one that couldn't be put ahead, sent in behind, tries ahead again the next time)
        const ahead = stars >= 5 && !halted && !v.fromAhead && placeAhead(v);
        v.fromAhead = ahead;
        if (ahead || placeBehind(v)) {
          v.move = chaseMove(v, true) || v.move;
          log(`[police] a cruiser sent in again ${ahead ? 'ahead of' : 'behind'} the player, ${Math.round(d)} m off before`);
        }
      }
    }
    policeHeli.setNight(cityUniforms.uInteriorGlow.value > 0.65);
    policeHeli.update(dt, stars >= 4, player);
    // (`near`, the nearest one; `reach`, the nearest that can get to them across the ground between, reaches)
    let near = Infinity, reach = Infinity;
    for (const v of pursuit.units) {
      const d = Math.hypot(v.x - player.x, v.z - player.z);
      near = Math.min(near, d);
      if (d < 30 && d < reach && reaches(v)) reach = d;
    }
    const heli = policeHeli.distanceTo(player.x, player.z);
    // lost: out of every one's reach a while (longer, the more they're wanted); never from four stars
    pursuit.hidden = near < 250 || heli < 150 ? 0 : pursuit.hidden + dt;
    if (stars <= 3 && pursuit.hidden > [0, 10, 20, 35][stars]) {
      log(`[police] lost the player at ${stars} star${stars === 1 ? '' : 's'}`);
      onNotice?.('The police lost you', 3);
      endPursuit('lost');
      wanted.clear(clock);
      wanted.update(dt, clock, false);
      return;
    }
    // pulled over: stopped (or crawling) with a cruiser right behind, or stopped within 30 m of one, either with nothing
    // between them; under the helicopter only off the roads (up in the air, out on the river), where no cruiser goes:
    // on the ground, the helicopter waits over them for one to come
    const stopped = (mph < 4 && reach < 16) || (mph < 2 && reach < 30) || (!onRoad && stars >= 4 && mph < 2 && heli < 80);
    pursuit.still = stopped ? pursuit.still + dt : 0;
    if (pursuit.state === 'chase') {
      if (pursuit.still > 0.6) { pursuit.state = 'stopped'; pursuit.since = clock; }
      // running from them a while: that's an offence of its own, and it gets hotter the longer it goes on
      else if (!pursuit.fled && clock - pursuit.since > 10 && mph > 15 && near < 200) {
        pursuit.fled = true;
        offence('flee', null, 0, true, 0);
      }
    } else if (pursuit.state === 'stopped') {
      if (mph > 6) pursuit.state = 'chase';
      else if (clock - pursuit.since > 1.5) {
        const text = wanted.citation();
        // (a few seconds to read each line; main.js takes it down sooner once they drive off)
        onNotice?.(text, Math.min(16, 4 + text.split('\n').length * 1.5), 'citation');
        log(`[police] citation: ${text.replace(/\n/g, ' | ')}`);
        endPursuit('stopped');
        wanted.clear(clock, 6);
        wanted.update(dt, clock, false);
        return;
      }
    }
    wanted.update(dt, clock, pursuit.state === 'chase' && pursuit.fled && mph > 8);
  }

  // Watching the player drive (in a car, not a police car): speeding, running a red, the wrong way or the wrong side
  // of the road, on the sidewalk, and through a crosswalk with someone in it
  const watch = { edge: null, s: 0, lane: -1, over: 0, speeding: false, against: 0, againstDone: false, walk: 0, walkDone: false, passed: new WeakSet() };
  function watchDriving(dt) {
    if (!player.active || player.mode !== 'car' || player.police || player.rail) { watch.edge = null; watch.over = watch.against = watch.walk = 0; return; }
    const sp = Math.hypot(player.vx, player.vz), mph = sp / 0.44704;
    const hx = player.vx / (sp || 1), hz = player.vz / (sp || 1);
    // speeding: once for each stretch of it, at its worst (on the record only: offence)
    const limit = mph > 20 && !player.siren ? speedLimitAt(player.x, player.z, Math.atan2(player.vx, player.vz)) : 0;
    if (limit && mph > limit + 10) {
      watch.over += dt;
      const said = `${Math.round(mph)} in a ${limit}`;
      if (watch.over > 1 && !watch.speeding) {
        watch.speeding = true;
        offence('speed', said, mph - limit, false, 0);
      } else if (watch.speeding) wanted.offence('speed', clock, { detail: said, worst: mph - limit, seen: false, count: false, again: 0 });
    } else if (!limit || mph < limit + 5) { watch.over = 0; watch.speeding = false; }
    // the lanes they're in: going their way, or only against it
    // (`twoWay`: a road going their way at all here, across the whole width of the street, not only lanes: a two-way
    // street, where they're only on the wrong side of it)
    let along = null, alongS = 0, alongLane = -1, against = null, twoWay = false;
    for (const e of nearEdges) {
      if (e.closed || !e.lanes?.length) continue;
      const px = player.x - e.sx, pz = player.z - e.sz, s = px * e.dx + pz * e.dz;
      if (s < 0 || s > e.len) continue;
      const lat = px * e.rx + pz * e.rz;
      const dot = hx * e.dx + hz * e.dz;
      if (dot > 0.6 && Math.abs(lat) < (e.half ?? 6) + 2) twoWay = true;
      if (lat < e.lanes[0] - 2.4 || lat > e.lanes[e.lanes.length - 1] + 2.4) continue;
      if (dot > 0.6) {
        along = e; alongS = s;
        let bd = Infinity;
        e.lanes.forEach((o, i) => { if (Math.abs(lat - o) < bd) { bd = Math.abs(lat - o); alongLane = i; } });
      } else if (dot < -0.6 && s > 8 && s < e.len - 8) against = e;
    }
    // a red light: across the end of the road they came along, its light red, going over 11 mph
    const w = watch.edge;
    if (w) {
      const s = (player.x - w.sx) * w.dx + (player.z - w.sz) * w.dz;
      if (w.to.signal && !player.siren && sp > 5 && watch.s < w.len - 0.5 && s >= w.len - 0.5 && phaseOf(w, watch.lane) === 'red') {
        offence('red', null, 0, null, 3);
        log(`[police] ran a red${w.street ? ` on ${w.street}` : ''} at ${Math.round(mph)} mph`);
      }
      watch.s = s;
      if (along !== w && (!along || s > w.len + 3)) watch.edge = null;
    }
    if (along && along !== watch.edge) { watch.edge = along; watch.s = alongS; }
    if (along === watch.edge) watch.lane = alongLane;
    // the wrong way: only lanes going against them where they are, a moment on a one-way, longer on a two-way road
    // (passing), on and on
    if (!along && against && sp > 3) watch.against += dt;
    else { watch.against = 0; watch.againstDone = false; }
    const oneWay = against && !twoWay && !against.reverse;
    if (!watch.againstDone && watch.against > (oneWay ? 1.5 : 3)) {
      watch.againstDone = true;
      offence(oneWay ? 'oneway' : 'keepright', null, 0, null, 0);
    }
    // on the sidewalk, a second and a half at more than a walk (not just across it at a driveway)
    if (sp > 3 && network.onSidewalk(player.x, player.z)) watch.walk += dt;
    else if ((watch.walk = Math.max(0, watch.walk - dt)) === 0) watch.walkDone = false;
    if (watch.walk > 1.5 && !watch.walkDone) { watch.walkDone = true; offence('sidewalk', null, 0, null, 0); }
    // past someone out on a crosswalk, close, not stopping (Ann Arbor's: stop for anyone in it)
    if (sp > 3) for (const p of pedestrianSystem.peds) {
      if (!p.placed || !p.node || !p.len || watch.passed.has(p)) continue;
      const dx = p.x - player.x, dz = p.z - player.z;
      if (dx * dx + dz * dz > 3.5 * 3.5) continue;
      const t = p.dir > 0 ? p.t : p.len - p.t;
      if (!(t > 2.2 && t < p.len - 2.2)) continue;
      watch.passed.add(p);
      offence('crosswalk', null, 0, null, 0);
    }
  }

  function speedTrap(v, dt) {
    corridors ??= corridorsOf(network);
    if (!corridors.length) return;
    const inCar = player.active && player.mode === 'car';
    const mph = playerMph();
    if (trap.state !== 'idle' && trap.state !== 'pursuit' && !v.edge) { log('[police] the corridor cruiser was taken off the road'); v.homing = false; trapEnd(v); trap.cooldown = clock + 60; return; } // taken
    switch (trap.state) {
      case 'idle': {
        if (clock < trap.cooldown || !inCar || pursuit.state !== 'none') return;
        // the corridor the player is driving along (within 60 m of one of its roads, going its way)
        if (Math.hypot(player.vx, player.vz) < 5) return;
        let c = null;
        for (const k of corridors) {
          for (const e of k.edges) {
            const px = player.x - e.sx, pz = player.z - e.sz, along = px * e.dx + pz * e.dz;
            if (along > -20 && along < e.len + 20 && Math.abs(pz * e.dx - px * e.dz) < 60) { c = k; break; }
          }
          if (c) break;
        }
        if (!c || !trapPlace(v, c)) { trap.cooldown = clock + 2; return; }
        trap.corridor = c;
        trap.state = 'wait';
        log(`[safety corridor] a cruiser watches ${c.name} at (${Math.round(v.x)}, ${Math.round(v.z)})`);
        return;
      }
      case 'wait': {
        if (Math.hypot(player.x - v.x, player.z - v.z) > 700) {
          if (!hasView || !visible(v.x, v.z, 22)) { v.edge = null; trapEnd(v); }
          return;
        }
        if (!inCar) return;
        const fx = Math.sin(v.yaw), fz = Math.cos(v.yaw);
        const dx = player.x - v.x, dz = player.z - v.z;
        const ahead = dx * fx + dz * fz, aside = Math.abs(dz * fx - dx * fz);
        const sameWay = (player.vx * fx + player.vz * fz) > 0.8 * Math.hypot(player.vx, player.vz);
        if (ahead < -40 || ahead > 25 || aside > 14 || !sameWay) return;
        // (it sees the speeding, on the record now even with nobody else about, but speeding alone isn't worth
        // going after them for: it's the nearest cruiser when they do something worse, dispatch)
        const limit = speedLimitAt(player.x, player.z, Math.atan2(player.vx, player.vz));
        if (limit && mph > limit + 10 && !player.siren && !watch.speeding) {
          offence('speed', `${Math.round(mph)} in a ${limit}`, mph - limit, false, 0);
          watch.speeding = true;
        }
        return;
      }
      case 'leave':
        // drives on as any car does; taken off out of sight, and the corridors rest a while
        // (out of sight and well away too: just behind the camera, after a stop right behind the player, isn't gone)
        if (clock - trap.since > 8 && (!hasView || !visible(v.x, v.z, 22)) && !v.conn
          && Math.hypot(v.x - player.x, v.z - player.z) > 150) {
          v.edge = null;
          trapEnd(v);
          trap.cooldown = clock + 90;
        }
    }
  }

  // the move toward the player (chooseMove, for the corridor's cruiser after a speeder)
  function chaseMove(v, fromLane) {
    let best = null, bestD = Infinity;
    for (const m of v.edge.moves) {
      if (m.to.closed || (fromLane && m.out[v.lane] < 0)) continue;
      const e = m.to;
      const d = Math.hypot(e.sx + e.dx * e.len - player.x, e.sz + e.dz * e.len - player.z)
        + Math.hypot(e.sx - player.x, e.sz - player.z) * 0.5;
      if (d < bestD) { bestD = d; best = m; }
    }
    return best;
  }

  let spawnTick = 0;
  // Lamp: how many of traffic's cars are out at the hour shown (main.js, from town-clock.js trafficShare)
  let carTarget = NUM_CARS, freewayTarget = NUM_FREEWAY;
  function setTrafficShare(share) {
    const n = Math.max(4, Math.round(NUM_CARS * Math.max(0, Math.min(1, share))));
    // (Lamp: and the freeway's, a little busier than town at the same hour: the through traffic and the commuters)
    const f = Math.round(NUM_FREEWAY * Math.max(0.15, Math.min(1, share * 1.1)));
    if (n !== carTarget || f !== freewayTarget) log(`[traffic] ${n} of ${NUM_CARS} cars out for the hour, and ${f} of ${NUM_FREEWAY} on the freeways`);
    carTarget = n;
    freewayTarget = f;
  }
  // a cruiser's calls: on one for 60-150 s, then 4-10 min of plain driving (each ends off a junction, not mid-way
  // through a red it was running)
  function policeCalls(v) {
    if (v.isPolice) {
      if (clock >= v.callUntil && !v.conn) { v.isPolice = false; v.nextCall = clock + 240 + Math.random() * 360; }
    } else if (clock >= v.nextCall) {
      v.isPolice = true;
      v.callUntil = clock + 60 + Math.random() * 90;
    }
  }
  // where a player is, how fast it goes and how big it is (on foot, the bike, a car); `active` while on the road surface
  // (not flying over it, nor under a bridge deck in a kayak or swimming)
  // (Lamp: the surface they're on, as the cars have it: up a rollback's bed, a parking structure's deck, a ramp, the
  // stands, setGroundQuery; and in a car or on a bike off a jump, in the air over it, still on the police's ground)
  function sensePlayer(rec, entity, mode, aboard) {
    rec.mode = mode;
    let up = Infinity;
    if (entity && mode !== 'helicopter' && !aboard) {
      const x = entity.position.x, y = entity.position.y, z = entity.position.z, raw = groundHeight(x, z);
      const on = groundQuery && mode !== 'kayak' && y > raw ? groundQuery(x, z, y) : raw;
      up = Math.abs(y - (Number.isFinite(on) ? Math.max(raw, on) : raw));
      if (entity.airborne && (mode === 'car' || mode === 'cyclist') && y > raw && y - raw < 30) up = 0;
    }
    rec.active = up < 2.6;
    rec.entity = entity;
    // Lamp: driving a cruiser or the ambulance with its lights and siren on (main.js toggleSiren); `lights` too a plow's
    // or a tow truck's amber strobes, which are only lights: nobody pulls over for them, and the police don't let them be
    rec.lights = rec.active && mode === 'car' && Boolean(entity?.siren);
    rec.siren = rec.lights && entity.sirenKind !== 'beacon';
    // and in a police car at all, lights on or not: the police don't go after one of their own
    rec.police = mode === 'car' && entity?.sirenKind === 'police';
    // and at a train's controls (controllers.js driveTrain): on its own line, with the streets' rules not its to keep
    rec.rail = mode === 'car' && !!entity?.train;
    if (entity) {
      const heading = entity.heading || 0;
      const speed = entity.speed || 0;
      rec.x = entity.position.x;
      rec.z = entity.position.z;
      rec.fx = Math.sin(heading);
      rec.fz = Math.cos(heading);
      // how fast it turns: a car's own yaw rate, or (on foot, on a bike) its heading's change since it was last seen
      let turned = heading - (rec.heading ?? heading);
      turned -= Math.round(turned / (Math.PI * 2)) * Math.PI * 2;
      const dt = clock - (rec.seenAt ?? clock);
      rec.yawRate = entity.angularVel ?? (dt > 0 ? turned / dt : 0);
      rec.heading = heading;
      rec.seenAt = clock;
      rec.vx = rec.fx * speed + (entity.vx || 0);
      rec.vz = rec.fz * speed + (entity.vz || 0);
    }
    rec.halfW = mode === 'cyclist' ? 0.35 : mode === 'person' ? 0.32 : entity?.boxW ?? 0.86;
    rec.halfL = mode === 'cyclist' ? 0.85 : mode === 'person' ? 0.32 : entity?.boxL ?? 2.18;
  }

  function update(dt, elapsed, focusPos = null, playerEntity = null, activeMode = 'car', camera = null, camera2 = null,
    playerEntity2 = null, activeMode2 = null) {
    lastClock = clock; // (the frame before's: what a vehicle checked then was seen then)
    clock = elapsed;
    // (the jaywalkers' crossings, done with)
    if (clock > (update.jays || 0)) { update.jays = clock + 5; dropJays(edges, clock); }
    // Lamp: the player on foot at a crosswalk's curb between junctions presses its button too (midblock-crossings.js)
    if (player.active && player.mode === 'person' && network.mids) {
      for (const m of network.mids) {
        if (m.kind === 'plain' || Math.abs(player.x - m.x) > 30 || Math.abs(player.z - m.z) > 30) continue;
        const t = m.track, qx = player.x - t.ax, qz = player.z - t.az;
        const along = qx * t.ux + qz * t.uz, lat = Math.abs(qx * t.uz - qz * t.ux);
        if (lat < 2.5 && (Math.abs(along - 1.4) < 1.4 || Math.abs(along - t.len + 1.4) < 1.4)) pressMid(m, clock);
      }
    }
    focusX = focusPos ? focusPos.x : 0;
    focusZ = focusPos ? focusPos.z : 140;
    // Lamp: from high up (the helicopter, the aerial camera) the town in view is ahead and below, not under the camera:
    // the focus moves out to where the view meets the ground, eased so turning never reads as a jump
    {
      let tx = 0, tz = 0;
      if (camera && focusPos) {
        const h = camera.position.y - groundHeight(focusX, focusZ);
        if (h > 60) {
          camera.updateMatrixWorld();
          const me = camera.matrixWorld.elements;
          const fx = -me[8], fy = -me[9], fz = -me[10];
          const flat = Math.hypot(fx, fz) || 1;
          const reach = Math.min(800, fy < -0.05 ? h / -fy * flat : 800);
          const w = Math.min(1, (h - 60) / 90);
          tx = fx / flat * reach * w;
          tz = fz / flat * reach * w;
        }
      }
      const k = Math.min(1, dt * 2);
      aerialX += clamp((tx - aerialX) * k, -40, 40);
      aerialZ += clamp((tz - aerialZ) * k, -40, 40);
      focusX += aerialX;
      focusZ += aerialZ;
    }
    // a jump of the camera (teleport, first frame): everything far away can be placed anywhere around it
    const jump = Math.hypot(focusX - lastFocusX, focusZ - lastFocusZ) > 140;
    lastFocusX = focusX;
    lastFocusZ = focusZ;
    refreshNear();
    updateView(camera, camera2);

    sensePlayer(player, playerEntity, activeMode, ridden);
    sensePlayer(player2, playerEntity2, activeMode2, false);
    gatherStill(playerEntity);
    releaseTaken();

    // 1. Cars & buses
    // Limit attempted placements, not just successes, and rotate through the pool so an awkward location
    // cannot monopolize a frame. Previous-frame lane lists protect spawn spacing; rebuild before driving.
    // (on the Xbox, short of processor, the scan for cars to bring in runs every third frame, with the same budget)
    spawnTick++;
    let budget = jump ? vehicles.length : XBOX && spawnTick % 3 ? 0 : 4;
    for (let scanned = 0; scanned < vehicles.length && budget > 0; scanned++) {
      const v = vehicles[vehicleCursor];
      vehicleCursor = (vehicleCursor + 1) % vehicles.length;
      if (v.bus || v.held || v.trap || v.reserve || v.onTrail || v.chase) continue; // (the cruiser after the player stays) (TheRide's buses come by the timetable: scheduleBuses; a taken car: takeCar)
      // Lamp: more cars than the hour has out (setTrafficShare): one out of sight goes home, and none comes in for it
      if (v.freewayCar ? v.fwRank >= freewayTarget : v.rank >= carTarget) {
        if (v.edge && !v.conn && !v.isPolice && !v.riderOff && (jump || !hasView || !visible(v.x, v.z, 22))) {
          v.edge = null; v.trail = null; v.commit = null; v.speed = 0; v.pullUntil = 0;
          budget--;
        }
        continue;
      }
      // (a freeway's car with no freeway near waits off the road, costing nothing)
      if (v.freewayCar && !v.edge && !nearFreeways.length) continue;
      const d = v.edge ? Math.hypot(v.x - focusX, v.z - focusZ) : Infinity;
      // (a car that somehow found its way into a closed block leaves it as soon as nobody's looking)
      // (and a bike or scooter left with no way on but a freeway's ramp goes home there, out of sight)
      if (d <= (jump ? NEAR_RADIUS : VEHICLE_RADIUS) && !((v.edge?.closed || (v.curb && v.edge?.freeway)) && !visible(v.x, v.z, 22))) continue;
      budget--;
      // (an ambulance on its run left far behind ends it there, not brought back round the player with its siren on)
      if (v.goal === 'hospital') { v.goal = null; v.isPolice = false; v.v0 = v.baseV0 ?? v.v0; v.nextRun = clock + 300; }
      spawnVehicle(v, jump ? 0 : 100, NEAR_RADIUS, !jump);
    }
    scheduleBuses(dt, jump);
    // Lamp: everyone on the Border to Border Trail round about, for its riders' etiquette (b2b-riders.js step): its
    // riders, its walkers and runners (pedestrian-system.js, on its segments: `b2b`) and the player; every third frame
    if (trailRides.count && (++trailUsersTick % 3 === 0 || jump)) gatherTrailUsers();
    // Lamp: the Border to Border Trail's riders: brought out on it, out of sight, up to how many the hour has out
    if (trailRides.count) {
      const cam = { x: focusX, z: focusZ }, target = trailRides.want(cam);
      let out = 0;
      for (const v of cars) if (v.onTrail && v.edge) out++;
      for (const v of cars) {
        if (!v.onTrail || v.edge || v.held || out >= target || (!jump && Math.random() > dt * 0.8)) continue;
        if (v.riderOff) remount(v);
        if (!trailRides.spawn(v, cam, (x, z, r) => hasView && visible(x, z, r))) break;
        Object.assign(v, { edge: TRAIL_EDGE, move: STRAIGHT_ON, conn: null, trail: null, commit: null, dl: 0, dlv: 0, vx: 0, vz: 0,
          yawOffset: 0, yawVel: 0, pitch: 0, pitchVel: 0, roll: 0, rollVel: 0, impactTime: 0, acc: 0, nose: 0, blink: 0 });
        out++;
      }
    }
    buildOccupancy();
    for (const m of bodyMeshes) m.count = 0;
    dirtyWheelStyles = false;
    litVehicleCount = 0;
    wheelCars = 0;
    visibleCars = 0;
    policeDrawn.sedan = 0;
    policeDrawn.suv = 0;
    darkDrawn.sedan = 0;
    darkDrawn.suv = 0;
    policeDrawn.van = darkDrawn.van = 0;
    visibleBuses = 0;
    if (ambulance) ambulanceRun(ambulance);
    watchDriving(dt);
    pursuitTick(dt);
    if (trapCar) speedTrap(trapCar, dt);
    gatherSirens();
    if (pulledForPlayer > pulledLogged && clock - pulledLogAt > 5) {
      log(`[siren] ${pulledForPlayer - pulledLogged} car${pulledForPlayer - pulledLogged === 1 ? '' : 's'} pulled over for the player's siren (${pulledForPlayer} in all)`);
      pulledLogged = pulledForPlayer;
      pulledLogAt = clock;
    }
    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i];
      if (!v.edge) continue;
      // Lamp: a rider on the Border to Border Trail goes along it (b2b-riders.js), and is knocked about as any other
      if (v.edge === TRAIL_EDGE) {
        v.prevX = v.x;
        v.prevZ = v.z;
        if (!trailRides.step(v, dt, { x: focusX, z: focusZ }, trailUsers, ringTrailBell)) {
          if (v.riderOff) remount(v);
          v.edge = null; v.ride = null; v.speed = 0;
          continue;
        }
        knock(v, dt);
        pose(v, dt);
        if (v.riderOff) lieDown(v, dt);
        continue;
      }
      if (v.cruiser && !v.trap && !v.reserve && !v.chase) policeCalls(v);
      if (sirens.length && !v.isPolice && !v.bus && v !== ridden) yieldToSiren(v);
      if (v.parked) { v.speed = 0; v.acc = 0; locate(v); pose(v, dt); continue; }

      v.prevX = v.x;
      v.prevZ = v.z;
      if ((v.chase || v.homing) && homeIn(v, dt)) { chaseVertical(v, dt); pose(v, dt); continue; }
      if (v.ay != null) chaseVertical(v, dt);
      relateToPlayer(v);
      react(v, dt);
      drive(v, dt);
      locate(v);
      knock(v, dt);
      pose(v, dt);
      if (v.riderOff) lieDown(v, dt);
    }
    // Lamp: the trailers pulled along after their tow vehicles (pullTrailer)
    for (const v of vehicles) if (v.tr && v.edge) pullTrailer(v);
    if (player.active) {
      // (the cruiser driving straight at them too: collideWithPlayer keeps it on its line)
      for (const v of vehicles) if (v.edge) collideWithPlayer(v, player);
      // Lamp: and a rig's trailer; and the player's own trailer (controllers.js `trailer.body`) as a body of its own
      for (const v of vehicles) if (v.edge && v.tr) collideTrailer(v, player);
      sensePlayer(playerTrailer, player.mode === 'car' ? playerEntity?.trailer?.body : null, 'car', ridden);
      if (playerTrailer.active) for (const v of vehicles) if (v.edge) collideWithPlayer(v, playerTrailer);
    }
    if (player2.active) {
      for (const v of vehicles) if (v.edge) collideWithPlayer(v, player2);
    }
    collideTraffic();
    riderCrowd.begin();
    rigDrawer.begin();
    decor.begin();
    carBikes.begin();
    for (const v of vehicles) {
      if (!v.edge) continue;
      if (v.riderOff) stepRider(v, dt);
      if (v.bus) renderBus(v);
      else if (v.bodyType === 'semi' || v.bodyType === 'rollback') renderSemi(v);
      else renderCar(v);
      if (v.tr) renderTrailer(v);
    }
    // Lamp: where the rollbacks out on the road are, their beds ramps (trailers.js rampTop): as each was just drawn
    // (its height and slope this frame), or one out of view on the ground where it is
    rollbacksOut.length = 0;
    for (const v of vehicles) {
      if (!v.edge || v.bodyType !== 'rollback') continue;
      const shown = v._rbSeen;
      rollbacksOut.push({ x: v.x, z: v.z, yaw: v.yaw + v.yawOffset, y: shown ? v._gy : groundHeight(v.x, v.z), pitch: (shown ? v._tp ?? 0 : 0) - v.pitch });
    }
    rigDrawer.end();
    decor.end();
    carBikes.end();
    riderCrowd.end();
    const hideEmpty = ++updates > 2;
    for (const m of bodyMeshes) {
      const n = m.count;
      m.visible = n > 0 || !hideEmpty;
      if (n === 0) {
        if (!hideEmpty) {
          m.setMatrixAt(0, zero);
          m.count = 1;
          flagRange(m.instanceMatrix, 1);
        }
        continue;
      }
      flagRange(m.instanceMatrix, n);
      if (dirtyPaint.has(m)) flagRange(m.geometry.attributes.paintColor, n);
      if (dirtyState.has(m)) flagRange(m.geometry.attributes.carState, n);
    }
    dirtyPaint.clear();
    dirtyState.clear();
    const syncInst = (inst, n) => {
      inst.visible = n > 0 || !hideEmpty;
      if (n === 0) {
        if (!hideEmpty) {
          inst.setMatrixAt(0, zero);
          inst.count = 1;
          flagRange(inst.instanceMatrix, 1);
        } else {
          inst.count = 0;
        }
        return;
      }
      inst.count = n;
      flagRange(inst.instanceMatrix, n);
    };
    syncInst(carWheelLeftInst, wheelCars * 2);
    syncInst(carWheelRightInst, wheelCars * 2);
    if (dirtyWheelStyles && wheelCars > 0) flagRange(carWheelStyles, wheelCars * 2);
    syncInst(policeLightbars.sedan, policeDrawn.sedan);
    syncInst(policeLightbars.suv, policeDrawn.suv);
    syncInst(darkLightbars.sedan, darkDrawn.sedan);
    syncInst(darkLightbars.suv, darkDrawn.suv);
    syncInst(policeLightbars.van, policeDrawn.van);
    syncInst(darkLightbars.van, darkDrawn.van);
    syncInst(carShadowInst, visibleCars);
    syncInst(busBodyInst, visibleBuses);
    syncInst(busHeaderInst, visibleBuses);
    syncInst(busWheelLeftInst, visibleBuses * 2);
    syncInst(busWheelRightInst, visibleBuses * 2);
    syncInst(busShadowInst, visibleBuses);
    if (visibleBuses > 0) flagRange(busStates, visibleBuses);
    updateTrafficLights();

    // 2. Pedestrians
    pedestrianSystem.update(dt, elapsed, focusX, focusZ, jump, hasView, activeMode);

    // 3. Collision sparks, including the player's own impacts against buildings
    if (playerEntity && playerEntity.lastCollisionSpark) {
      const bs = playerEntity.lastCollisionSpark;
      spawnCollisionSparks(bs.x, bs.y, bs.z, bs.nx, bs.nz, bs.speed);
      playerEntity.lastCollisionSpark = null;
    }
    updateSparks(dt);
  }

  const trailUsers = [];
  let trailUsersTick = 0, onTrailBell = null;
  function gatherTrailUsers() {
    trailUsers.length = 0;
    let riding = false;
    for (const c of cars) {
      if (c.edge !== TRAIL_EDGE) continue;
      riding = true;
      trailUsers.push({ key: c, x: c.x, z: c.z, vx: Math.sin(c.yaw) * c.speed, vz: Math.cos(c.yaw) * c.speed, foot: false });
    }
    if (!riding) return;
    if (player.active && player.mode !== 'helicopter' && player.mode !== 'kayak') {
      trailUsers.push({ key: player, x: player.x, z: player.z, vx: player.vx, vz: player.vz, foot: player.mode === 'person' });
    }
    for (const p of pedestrianSystem.peds) {
      if (!p.placed || !p.trail || !p.route?.b2b || Math.abs(p.x - focusX) > 160 || Math.abs(p.z - focusZ) > 160) continue;
      const sp = (p.v || 0) * (p.dir || 1);
      trailUsers.push({ key: p, x: p.x, z: p.z, vx: (p.ux || 0) * sp, vz: (p.uz || 0) * sp, foot: true });
    }
  }
  const ringTrailBell = (x, z) => onTrailBell?.({ x, y: trailRides.top(x, z), z });

  // Lamp: riding a bus (F at a stop, main.js): the bus's front door, `out` metres out on its curb side
  let ridden = null;
  function busDoor(v, out) {
    const yaw = v.yaw + (v.yawOffset || 0);
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    const side = 1.45 + out, ahead = v.half - 1.4;
    return [v.x + fx * ahead - fz * side, v.z + fz * ahead + fx * side, yaw];
  }
  // a bus standing at a stop with its door within `reach` of (x, z): the player gets on
  function boardBus(x, z, reach, peek = false) {
    let best = null, bestD = reach;
    for (const v of buses) {
      if (!v.edge || !v.dwellUntil) continue;
      const [dx, dz] = busDoor(v, 0);
      const d = Math.hypot(dx - x, dz - z);
      if (d < bestD) { bestD = d; best = v; }
    }
    if (peek) return !!best;
    if (best) {
      ridden = best;
      best.dwellUntil = Math.max(best.dwellUntil, clock + 3);
    }
    return best ? busRide() : null;
  }
  // where the ridden bus is now, and whether it's at a stop (gone: it left the road, the player steps off there)
  function busRide() {
    const v = ridden;
    if (!v) return null;
    const [doorX, doorZ, yaw] = busDoor(v, 1.1);
    if (!v.edge) ridden = null;
    const label = v.trip && v.sched ? v.sched.label(v.trip) : null;
    // the stop it is making or will make next on its route (busStop's cursor), by name
    const st = v.route && v.sched ? v.route.stops[v.stopIx] : null;
    return { x: v.x, z: v.z, yaw, stopped: !!v.dwellUntil, gone: !v.edge, doorX, doorZ, route: label?.short, headsign: label?.headsign,
      nextStop: st ? v.sched.stopName(st.stop) : null, nextStopIx: st ? v.stopIx : -1 };
  }
  // Lamp: the next buses from the stop whose sign is within `reach` of (x, z): from each sign there (TheRide's and the
  // U's), the soonest per route and headsign, soonest first, at most `max` (main.js, under the place label)
  function busesDue(x, z, reach, max = 2) {
    const signs = stopSigns.at(x, z, reach);
    if (!signs.length) return null;
    const now = Date.now(), out = [];
    for (const { sched, stop } of signs.slice(0, 3)) for (const d of sched.departures(stop, now, max)) out.push({ ...d, um: sched.um });
    const seen = new Set();
    return out.sort((a, b) => a.secs - b.secs).filter((d) => {
      const k = d.short + '|' + d.headsign;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).slice(0, max);
  }
  function leaveBus() {
    const ride = busRide();
    if (ridden && !ridden.route) ridden.dwellUntil = 0; // (stood at the end of its ride for the player: free to go)
    ridden = null;
    return ride;
  }
  // Lamp: driving a bus (F beside its driver's door, main.js): the door at the front on its left, `out` metres out
  function busCab(v, out) {
    const yaw = v.yaw + (v.yawOffset || 0);
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    const side = 1.4 + out, ahead = v.half - 1.1;
    return [v.x + fx * ahead + fz * side, v.z + fz * ahead - fx * side];
  }
  // the bus out on its route whose driver's door is within `reach` of (x, z), and nearer than its front door (where
  // the player gets on to ride: boardBus); `peek` only says whether there's one. Taken, as it is (its colours, where it
  // is, its heading and speed), it's off its route, and its trip done for the day, so no other bus comes along in its
  // place on it
  function driveBus(x, z, reach, peek = false) {
    let best = null, bestD = reach;
    for (const v of buses) {
      if (!v.edge || v === ridden) continue;
      const [cx, cz] = busCab(v, 0), d = Math.hypot(cx - x, cz - z);
      if (d >= bestD) continue;
      const [dx, dz] = busDoor(v, 0);
      if (d < Math.hypot(dx - x, dz - z)) { bestD = d; best = v; }
    }
    if (peek || !best) return peek ? !!best : null;
    const v = best;
    const taken = { kind: 'bus', hex: v.um ? BUS_PAINT.um : BUS_PAINT.city, x: v.x, z: v.z, yaw: v.yaw + (v.yawOffset || 0), speed: v.speed };
    releaseBus(v, true);
    v.trail = null;
    v.commit = null;
    v.speed = 0;
    v.dwellUntil = 0;
    return taken;
  }

  // Lamp: the player taking a car out of traffic (F, main.js): the nearest car within `reach` of (x, z), as it is
  // (its look, where it is, its heading and speed), taken off the road. It stays out of traffic while the player's car
  // still wears its look (`wears`, the player's car look now), so no twin of it drives by; then it comes back elsewhere,
  // as a far car does
  const takeColor = new THREE.Color();
  const held = [];
  function releaseTaken() {
    for (let i = held.length - 1; i >= 0; i--) {
      const h = held[i], now = h.wears?.();
      if (now && now.kind === h.kind && now.hex === h.hex && (now.style ?? 0) === (h.style ?? 0)) continue;
      h.v.held = false;
      held.splice(i, 1);
    }
  }
  function takeCar(x, z, reach, wears = null) {
    let best = null, bestD = reach;
    for (const v of cars) {
      if (!v.edge) continue;
      const d = Math.hypot(v.x - x, v.z - z);
      if (d < bestD) { bestD = d; best = v; }
    }
    if (!best) return null;
    const v = best;
    v.ride = null;
    const taken = {
      kind: v.bodyType, hex: takeColor.setRGB(v.paint[0], v.paint[1], v.paint[2]).getHex(), style: v.style, deco: v.deco || 0,
      ...(v.rack ? { rack: v.rack, bikeHex: v.bikeHex, bike: v.bike } : {}),
      x: v.x, z: v.z, yaw: v.yaw + (v.yawOffset || 0), speed: v.speed, distance: bestD
    };
    // Lamp: and the trailer it tows, as it's swung now
    if (v.trailer) Object.assign(taken, { trailer: v.trailer, thex: takeColor.setRGB(...v.trailerPaint).getHex(), tyaw: v.tr.yaw });
    v.edge = null;
    v.conn = null;
    v.trail = null;
    v.commit = null;
    v.speed = 0;
    if (wears) { v.held = true; held.push({ v, wears, kind: taken.kind, hex: taken.hex, style: taken.style }); }
    return taken;
  }
  // The nearest traffic car's distance, to choose between it and what else is near
  function nearestCar(x, z, reach) {
    let bestD = Infinity;
    for (const v of cars) if (v.edge) bestD = Math.min(bestD, Math.hypot(v.x - x, v.z - z));
    return bestD <= reach ? bestD : null;
  }

  return {
    busStops,
    // every bus out on its route right now, TheRide's and the U's, for the map
    group,
    update,
    setCollisionListener,
    setHardHitListener,
    setBoatOffListener,
    takeCar,
    nearestCar,
    // Lamp: the rollbacks out on the road this frame, { x, z, yaw, y } (trailers.js rollbackTop)
    rollbacks: () => rollbacksOut,
    boardBus,
    driveBus,
    busRide,
    busesDue,
    leaveBus,
    closures,
    cars,
    buses,
    peds: pedestrianSystem.peds,
    setCrowdBusy: pedestrianSystem.setBusy,
    setTrafficShare,
    setNotice(fn) { onNotice = fn; },
    // the static colliders near (x, z): fn(x, z, r) -> a list (controllers.js nearColliders), so a cruiser after the
    // player across the ground goes round the trees and poles (groundClear)
    setColliderQuery(fn) { colliderQuery = fn; },
    // the ground a car drives on at (x, z), from a height y: fn(x, z, y) -> its height (controllers.js
    // getGroundHeight(x, z, 'car', y)), so a cruiser after the player goes up the same ramps and flies off them
    setGroundQuery(fn) { groundQuery = fn; },
    // the cruisers after the player, where each is (its body, on the ground or in the air) and whether it's in the air
    get pursuers() {
      return pursuit.units.map((v) => ({ x: v.x, y: v.ay ?? v._gy ?? rideHeight(v), z: v.z, airborne: !!v.air }));
    },
    // a trail rider ringing to pass (b2b-riders.js): fn({ x, y, z })
    setTrailBellListener(fn) { onTrailBell = fn; },
    // the cruiser after the player, while it is (for the map), or null
    pursuer() {
      let best = null, bestD = Infinity;
      for (const v of pursuit.units) { const d = Math.hypot(v.x - player.x, v.z - player.z); if (d < bestD) { bestD = d; best = v; } }
      return best;
    },
    // the player's record and wanted stars (wanted.js), the police helicopter (police-heli.js), and something the
    // player did wrong that traffic doesn't see for itself: offence('fixture', 'a tree'), offence('airtime', '2.1 s')
    wanted,
    policeHeli,
    // Lamp: all of it let go at once, the game put back to its start (main.js resetGame): the pursuit over, the record
    // wiped and the helicopter gone, nothing said about it
    resetPolice() {
      endPursuit('the game reset');
      wanted.clear(clock);
      policeHeli.reset();
      scene0 = null; rammedCop = null; takeoff = null; wasUp = false;
    },
    // the clock traffic goes by, for the frame's to go on from when the game's code runs again (main.js)
    get clock() { return clock; },
    // (each fixture knocked down, and each person hit with a paintball, counts by itself: paintball.js keeps one person's
    // quick burst to one hit)
    offence: (kind, detail = null) => offence(kind, detail, 0, null, kind === 'fixture' || kind === 'paintball' ? 0 : 2),
    // Lamp: the walkers (pedestrian-system.js), for the paintball marker's hits and the scatter after them (paintball.js)
    pedestrians: pedestrianSystem,
    // Lamp: the body a paintball meets on a car or bus in traffic (paintball.js): the geometry it's drawn with (near
    // LOD, without wheels) and, in `out`, the matrix it's drawn at now; null for one with no such body (a semi's rig)
    paintBody(v, out) {
      const bus = buses.includes(v);
      const geo = bus ? busBodyGeo : bodies[v.bodyType]?.near?.geometry;
      if (!geo) return null;
      const gy = v._gy ?? groundHeight(v.x, v.z);
      dummy.position.set(v.x, gy, v.z);
      dummy.rotation.set((v.pitch || 0) - (v._tp || 0), v.yaw + (v.yawOffset || 0), (v.roll || 0) - (v._tr || 0), 'YXZ');
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      out.copy(dummy.matrix);
      return geo;
    },
    // Lamp: a rider in traffic hit by a paintball going (dx, dz) (a unit direction): off the bike the way a crash throws
    // them, gently, and back on through the usual remount
    paintRider(v, dx, dz) {
      if (!v.riderRig || v.riderOff) return false;
      const sp = v.speed * 0.6;
      throwRider(v, dx * 3 + Math.sin(v.yaw) * sp, dz * 3 + Math.cos(v.yaw) * sp, { x: v.x - dx * 0.4, z: v.z - dz * 0.4, nx: -dx, nz: -dz }, 4);
      return true;
    },
    crowdStats: pedestrianSystem.stats,
    setPedestrianHitListener: (fn) => pedestrianSystem.setHitListener((x, z, speed, who = 0, ...rest) => {
      if (!who && player.mode === 'car' && speed > 3) offence('pedestrian');
      fn?.(x, z, speed, who, ...rest);
    }),
    knockBy: (x, y, z, r, vx, vz) => pedestrianSystem.knockBy(x, y, z, r, vx, vz) | knockRiders(x, y, z, r, vx, vz),
    setPlayerStruckListener,
    setRailCrossings,
    setPedBeacons,
    setStillBodies,
    network
  };
}

// ============================================================================
// AMBIENT SHORE-HIGHWAY TRAFFIC (West Side Highway, Henry Hudson Parkway, FDR Drive)
// ============================================================================
// The shore highways city-grid.js lays along both rivers are not part of the road graph, so a lighter model fills
// them: cars follow each lane's centre line and keep their distance with the IDM. Nobody changes lanes, so the order
// in a lane never changes and every car's leader is simply the next one (cyclically: cars dip below the deck at the
// end of a lane as if into an underpass and come back up at its start; West St and the FDR's lanes are joined through
// the Battery Park Underpass, lane points well below ground). Cars queue behind the player standing or
// driving in their lane. Within HWY_NEAR_LOD m of the camera they use the full model with wheels and cast shadows,
// up to HWY_MID_LOD m a wheel-less body, further out a coarse ~250-triangle lofted proxy; beyond HWY_FAR_CULL m (or well behind
// the camera) they aren't drawn.
const HWY_DRIVER = { a: 1.6, b: 2.8, T: 1.3, s0: 3.0 };
const HWY_CAR_LEN = 4.6;
const HWY_NEAR_LOD = 170;
const HWY_MID_LOD = 450;
const HWY_FAR_CULL = 1600;
const HWY_RAMP = 32; // the dip at the lane ends: 2.4 m down over this many metres
const HWY_BOX_RUN = 16; // lane segments per bounding box of the player test

// Lamp: Ann Arbor's freeways (US-23, I-94, M-14) as the far fleet's lanes. Their carriageways (the road network's cls 0
// edges) are followed straight on from edge to edge into chains, each from where the carriageway comes into town to
// where it leaves (or back round to its start), and each chain's lanes, as many as it has all the way along, become a
// lane of points every 12 m or less on the ground: { pts, speed }. The near fleet (traffic.js's own cars, with the
// network's lanes) takes the freeway within VEHICLE_RADIUS of the player, where this one isn't drawn.
function freewayLanes(network) {
  const edges = (network?.edges || []).filter((e) => (e.cls ?? 4) === 0 && e.lanes.length && !e.closed);
  const next = new Map(), hasPrev = new Set();
  for (const e of edges) {
    let best = null, bestDot = 0.8;
    for (const m of e.moves) {
      const f = m.to;
      if ((f.cls ?? 4) !== 0) continue;
      const dot = e.dx * f.dx + e.dz * f.dz;
      if (dot > bestDot) { bestDot = dot; best = f; }
    }
    if (best && !hasPrev.has(best)) { next.set(e, best); hasPrev.add(best); }
  }
  const used = new Set(), chains = [];
  const follow = (e) => {
    const chain = [];
    for (let f = e; f && !used.has(f); f = next.get(f)) { used.add(f); chain.push(f); }
    if (chain.length) chains.push(chain);
  };
  for (const e of edges) if (!hasPrev.has(e)) follow(e);
  for (const e of edges) follow(e); // (loops)
  const lanes = [];
  for (const chain of chains) {
    let len = 0;
    for (const e of chain) len += e.len;
    if (len < 300) continue;
    const n = Math.min(...chain.map((e) => e.lanes.length));
    const mph = Math.max(55, ...chain.map((e) => e.mph || 0));
    for (let i = 0; i < n; i++) {
      const pts = [];
      for (const e of chain) {
        // (lane i counted from the left: the edges' own lanes sorted left to right)
        const o = e.lanes[e.lanes.length - n + i] ?? e.lanes[i];
        const k = Math.max(1, Math.ceil(e.len / 12));
        for (let j = 0; j <= k; j++) {
          const s = e.len * j / k, x = e.sx + e.dx * s + e.rx * o, z = e.sz + e.dz * s + e.rz * o;
          const last = pts[pts.length - 1];
          if (last && Math.hypot(last.x - x, last.z - z) < 1) continue;
          pts.push(new THREE.Vector3(x, groundHeight(x, z), z));
        }
      }
      if (pts.length < 3) continue;
      // the left lane a little quicker than the right, all near the limit (a 70 mph freeway: 72 to 78 mph)
      const speed = mph * 0.447 * (1.03 + 0.08 * (n - 1 - i) / Math.max(1, n - 1));
      lanes.push({ pts, speed });
    }
  }
  log(`[freeway] far fleet: ${lanes.length} lanes on ${chains.length} carriageways, ${Math.round(edges.reduce((a, e) => a + e.len, 0) / 100) / 10} km`);
  return lanes;
}

function createHighwayTraffic(scene, lanes, opts = {}) {
  const group = new THREE.Group();
  group.name = 'HighwayTraffic';
  scene.add(group);
  // Ann Arbor's city map has no highway lanes: build no fleet, meshes or per-frame work for an empty road
  if (!lanes?.length) return { group, update() {}, cars: [], lanes: lanes ?? [], setShare() {}, stats: () => ({ cars: 0 }) };
  const KINDS = Object.keys(CAR_KINDS).filter((kind) => !CAR_KINDS[kind].moto && !CAR_KINDS[kind].rig);
  // Lamp: as Ann Arbor's far fleet (opts.far): the near fleet's radius round the player where none is drawn (or heard),
  // the gap between cars in a lane by the tier (thinner on a phone, the Xbox or the slow tier), and how far out
  const hideNear = opts.hideNear || 0;
  const gapScale = opts.gapScale || 1;
  const farCull = opts.farCull || HWY_FAR_CULL;
  let share = 1;
  let seed = 20240917;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

  // Lanes: arc length and heading at every centre-line vertex, bounds for the player test, cars every 24-74 m
  const cars = [];
  const counts = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
  for (const lane of lanes) {
    const P = lane.pts;
    lane.cum = [0];
    for (let i = 1; i < P.length; i++) lane.cum.push(lane.cum[i - 1] + P[i].distanceTo(P[i - 1]));
    lane.len = lane.cum[P.length - 1];
    lane.yaw = P.map((p, i) => {
      const a = P[Math.max(0, i - 1)];
      const b = P[Math.min(P.length - 1, i + 1)];
      return Math.atan2(b.x - a.x, b.z - a.z);
    });
    // Bounds of every run of HWY_BOX_RUN segments ([x0, x1, z0, z1] after one another): the shore lanes, joined
    // through the Battery Park Underpass, span the whole island, so the player test visits just the runs nearby
    lane.box = [];
    for (let s = 0; s + 1 < P.length; s += HWY_BOX_RUN) {
      const run = P.slice(s, Math.min(P.length, s + HWY_BOX_RUN + 1));
      lane.box.push(Math.min(...run.map((p) => p.x)), Math.max(...run.map((p) => p.x)), Math.min(...run.map((p) => p.z)), Math.max(...run.map((p) => p.z)));
    }
    lane.cars = [];
    for (let u = rand() * 30; u < lane.len - 12; u += (24 + rand() * 50) * gapScale) {
      const h = rand();
      // Fewer vans than in town: commercial vehicles are barred from the parkways
      const kind = h < 0.025 ? 'sports' : h < 0.031 ? 'muscle' : h < 0.034 ? 'supercar' : h < 0.04 ? 'roadster' : h < 0.045 ? 'gt' : h < 0.075 ? 'coupe' : h < 0.31 ? 'sedan' : h < 0.39 ? 'evsedan' : h < 0.43 ? 'evhatch' : h < 0.44 ? 'wedgetruck' : h < 0.46 ? 'evsuv' : h < 0.75 ? 'suv' : h < 0.84 ? 'minivan' : h < 0.947 ? 'pickup' : h < 0.96 ? 'evpickup' : 'van';
      const entry = annArborCar(kind, Math.floor(rand() * 1000));
      const col = new THREE.Color(entry.hex);
      const spec = BODY_SPECS[kind];
      // (float32 values, so update() can tell whether an instance slot's paint changes by comparing with the buffer)
      const car = {
        lane, kind, u, v: lane.speed, acc: 0, seg: 0, rank: rand(), out: true,
        placed: false, x: 0, y: -1000, z: 0, yaw: 0,
        len: spec.zFront - spec.zRear, engine: CAR_KINDS[kind].engine,
        col: [Math.fround(col.r), Math.fround(col.g), Math.fround(col.b)],
        style: entry.style
      };
      lane.cars.push(car);
      cars.push(car);
      counts[kind]++;
    }
  }

  // Per body type: [near (with wheels, casts shadows), mid (wheel-less), far (lofted proxy)] instanced meshes sharing
  // the traffic's cached car material (per-instance paintColor & carState)
  const meshes = {};
  for (const kind of KINDS) {
    const spec = BODY_SPECS[kind];
    const n = Math.max(1, counts[kind]);
    meshes[kind] = [0, 1, 2].map((lod) => {
      const geo = lod === 2 ? buildCarProxyGeometry(spec) : buildCarGeometry(spec, lod === 0);
      geo.setAttribute('paintColor', new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3));
      geo.setAttribute('carState', new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4));
      const mesh = new THREE.InstancedMesh(geo, createLoftedCarMaterial(spec), n);
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.castShadow = lod === 0;
      mesh.receiveShadow = true;
      group.add(mesh);
      return mesh;
    });
  }

  // Night lamp flares: a soft glow on every head- and tail-lamp, at least a couple of pixels wide, so the highways read
  // as streams of white and red lights from across the river once the lamp geometry shrinks below a pixel.
  // (flareCol is rgb + an unused w: 3-component attributes get re-padded to 4 on every upload)
  const flarePos = new Float32Array(cars.length * 4 * 4); // x, y, z, size
  const flareCol = new Float32Array(cars.length * 4 * 4); // r, g, b, -
  const flareGeo = new THREE.PlaneGeometry(1, 1);
  flareGeo.setAttribute('flarePos', new THREE.InstancedBufferAttribute(flarePos, 4));
  flareGeo.setAttribute('flareCol', new THREE.InstancedBufferAttribute(flareCol, 4));
  const flares = new THREE.Mesh(flareGeo, createCarFlareMaterial());
  flares.name = 'HighwayLampFlares';
  flares.frustumCulled = false;
  flares.visible = false;
  flares.renderOrder = 2;
  group.add(flares);
  let flareCount = 0;

  // Clustered SpotLight pool for nearby highway cars (within 105 m)
  const HWY_SPOT_POOL = hideNear > 105 ? 0 : 28; // (Lamp: the far fleet is never near enough to light the road)
  const HWY_LIGHT_DIST = 105;
  const HWY_LIGHT_DIST_SQ = HWY_LIGHT_DIST * HWY_LIGHT_DIST;
  const hwyLightsGroup = new THREE.Group();
  hwyLightsGroup.name = 'HighwayClusteredLights';
  group.add(hwyLightsGroup);

  const hwySpotPool = [];
  for (let i = 0; i < HWY_SPOT_POOL; i++) {
    const spot = createVehicleHeadlight();
    spot.position.set(0, -1000, 0);
    spot.target.position.set(0, -1001, 0);
    hwyLightsGroup.add(spot, spot.target);
    hwySpotPool.push(spot);
  }
  const hwyLitCars = [];
  let hwyLitCount = 0;
  function addFlare(px, py, pz, size, r, g, b) {
    const o = flareCount * 4;
    flarePos[o] = px;
    flarePos[o + 1] = py;
    flarePos[o + 2] = pz;
    flarePos[o + 3] = size;
    const k = flareCount * 4;
    flareCol[k] = r;
    flareCol[k + 1] = g;
    flareCol[k + 2] = b;
    flareCount++;
  }
  const flareFacing = (f) => { const t = Math.min(1, Math.max(0, (f + 0.3) / 0.9)); return t * t * (3 - 2 * t); };

  const D = HWY_DRIVER;
  const brakeTerm = 2 * Math.sqrt(D.a * D.b);
  const ease = (x) => { const t = Math.min(1, Math.max(0, x / HWY_RAMP)); return t * t * (3 - 2 * t); };
  const easeSlope = (x) => { if (x <= 0 || x >= HWY_RAMP) return 0; const t = x / HWY_RAMP; return (6 * t * (1 - t)) / HWY_RAMP; };
  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const euler = new THREE.Euler(0, 0, 0, 'YXZ');
  const pos = new THREE.Vector3();
  const ONE = new THREE.Vector3(1, 1, 1);
  const fwd = new THREE.Vector3();
  const dirtyPaint = new Set();
  const dirtyState = new Set();
  let updates = 0;
  // Flags the first n items of an attribute for upload (static usage: once per frame, not once per render pass)
  function flagRange(attr, n) {
    attr.clearUpdateRanges();
    attr.addUpdateRange(0, n * attr.itemSize);
    attr.needsUpdate = true;
  }

  // The player's arc position and speed along `lane` if they are in it (within 2 m of the centre line and near
  // its road height, not on its underground stretches), else null
  function playerInLane(lane, pl) {
    const B = lane.box;
    const P = lane.pts;
    for (let r = 0; r < B.length; r += 4) {
      if (pl.x < B[r] - 3 || pl.x > B[r + 1] + 3 || pl.z < B[r + 2] - 3 || pl.z > B[r + 3] + 3) continue;
      const end = Math.min(P.length - 1, (r / 4 + 1) * HWY_BOX_RUN);
      for (let i = (r / 4) * HWY_BOX_RUN; i < end; i++) {
        if (P[i].y < -1 && P[i + 1].y < -1) continue;
        const ax = P[i].x, az = P[i].z;
        const sx = P[i + 1].x - ax, sz = P[i + 1].z - az;
        const horizontalLengthSq = sx * sx + sz * sz;
        if (horizontalLengthSq === 0) continue;
        const L = lane.cum[i + 1] - lane.cum[i];
        const t = ((pl.x - ax) * sx + (pl.z - az) * sz) / horizontalLengthSq;
        if (t < 0 || t > 1) continue;
        const y = P[i].y + (P[i + 1].y - P[i].y) * t;
        if (Math.abs(pl.y - y) >= 2.6) continue;
        if (Math.abs((pl.z - az) * sx - (pl.x - ax) * sz) / Math.sqrt(horizontalLengthSq) < 2.0) {
          // Convert horizontal progress to distance along the sloped lane, as with u above.
          return { u: lane.cum[i] + t * L, v: Math.max(0, ((pl.vx * sx + pl.vz * sz) / horizontalLengthSq) * L) };
        }
      }
    }
    return null;
  }

  function update(dt, camera, entity, mode) {
    // 1. Car following (IDM) in every lane, the player counting as a leader
    const pl = entity && mode !== 'helicopter' ? {
      x: entity.position.x, y: entity.position.y, z: entity.position.z,
      vx: Math.sin(entity.heading || 0) * (entity.speed || 0) + (entity.vx || 0),
      vz: Math.cos(entity.heading || 0) * (entity.speed || 0) + (entity.vz || 0)
    } : null;
    for (const lane of lanes) {
      const list = lane.cars;
      const n = list.length;
      const pIn = pl ? playerInLane(lane, pl) : null;
      for (let k = 0; k < n; k++) {
        const c = list[k];
        let gap = Infinity;
        let dv = 0;
        if (n > 1) {
          const lead = list[(k + 1) % n];
          gap = lead.u - c.u;
          if (gap < 0) gap += lane.len;
          gap -= (c.len + lead.len) / 2;
          dv = c.v - lead.v;
        }
        // The player's car counts as HWY_CAR_LEN long
        if (pIn && pIn.u > c.u) {
          const playerGap = pIn.u - c.u - (c.len + HWY_CAR_LEN) / 2;
          if (playerGap < gap) {
            gap = playerGap;
            dv = c.v - pIn.v;
          }
        }
        const sStar = D.s0 + Math.max(0, c.v * D.T + (c.v * dv) / brakeTerm);
        c.acc = Math.max(-9, D.a * (1 - (c.v / lane.speed) ** 4 - (sStar / Math.max(gap, 0.1)) ** 2));
      }
      for (const c of list) {
        c.v = Math.max(0, c.v + c.acc * dt);
        c.u += c.v * dt;
        if (c.u >= lane.len) {
          c.u -= lane.len;
          c.seg = 0;
          // (Lamp: out or not by the hour's share only here, under the road at its lane's end)
          c.out = c.rank < share;
        }
      }
    }

    // 2. Instances: LOD by distance, far cars well behind the camera skipped; lamp flares at dusk & night
    const cam = camera.position;
    const nearX = entity ? entity.position.x : cam.x, nearZ = entity ? entity.position.z : cam.z;
    camera.getWorldDirection(fwd);
    for (const kind of KINDS) for (const mesh of meshes[kind]) mesh.count = 0;
    const flaresOn = cityUniforms.uInteriorGlow.value > 0.65;
    const pxAt1m = (2 * Math.tan(((camera.fov || 55) * Math.PI) / 360)) / Math.max(360, window.innerHeight || 800);
    flareCount = 0;
    hwyLitCount = 0;
    for (const c of cars) {
      const lane = c.lane;
      const cum = lane.cum;
      while (c.seg < cum.length - 2 && cum[c.seg + 1] < c.u) c.seg++;
      const i = c.seg;
      const segLen = cum[i + 1] - cum[i];
      const t = Math.min(1, Math.max(0, (c.u - cum[i]) / segLen));
      const a = lane.pts[i];
      const b = lane.pts[i + 1];
      const x = a.x + (b.x - a.x) * t;
      const z = a.z + (b.z - a.z) * t;
      const toEnd = lane.len - c.u;
      const dip = c.u < toEnd ? c.u : toEnd;
      const y = a.y + (b.y - a.y) * t - 2.4 * (1 - ease(dip));
      let dYaw = lane.yaw[i + 1] - lane.yaw[i];
      if (dYaw > Math.PI) dYaw -= Math.PI * 2;
      else if (dYaw < -Math.PI) dYaw += Math.PI * 2;
      const yaw = lane.yaw[i] + dYaw * t;
      // Keep the current world pose available to audio, including cars behind the camera.
      c.x = x;
      c.y = y;
      c.z = z;
      c.yaw = yaw;
      // Lamp: the far fleet leaves the player's surroundings to the near one (and isn't heard there), and only the
      // hour's share of it is out (a car coming or going only where it isn't drawn)
      const fx = x - nearX, fz = z - nearZ;
      const dx = x - cam.x;
      const dz = z - cam.z;
      const dy = y - cam.y;
      const d2 = dx * dx + dy * dy + dz * dz;
      const hidden = hideNear > 0 && fx * fx + fz * fz < hideNear * hideNear;
      if (hidden || d2 > farCull * farCull) c.out = c.rank < share;
      c.placed = c.out && !hidden;
      if (!c.placed || d2 > farCull * farCull) continue;
      const lod = d2 < HWY_NEAR_LOD * HWY_NEAR_LOD ? 0 : d2 < HWY_MID_LOD * HWY_MID_LOD ? 1 : 2;
      if (lod > 0 && dx * fwd.x + dz * fwd.z < -40) continue;
      if (y < -3.6) continue; // in the Battery Park Underpass, out of sight behind the portals' screens
      const slope = (b.y - a.y) / segLen + 2.4 * easeSlope(dip) * (c.u < toEnd ? 1 : -1);
      euler.set(-Math.atan(slope), yaw, 0);
      q.setFromEuler(euler);
      m4.compose(pos.set(x, y, z), q, ONE);
      const mesh = meshes[c.kind][lod];
      const slot = mesh.count++;
      m4.toArray(mesh.instanceMatrix.array, slot * 16);
      // Paint & brake lights change only when a slot changes hands or a car brakes: flagged for upload just then
      const attrs = mesh.geometry.attributes;
      const paint = attrs.paintColor.array;
      const o3 = slot * 3;
      if (paint[o3] !== c.col[0] || paint[o3 + 1] !== c.col[1] || paint[o3 + 2] !== c.col[2]) {
        paint.set(c.col, o3);
        dirtyPaint.add(mesh);
      }
      const brake = c.acc < -1.2 ? 1 : 0; // brake lights
      const state = attrs.carState.array;
      const o4 = slot * 4;
      if (state[o4] !== brake || state[o4 + 3] !== c.style) {
        state[o4] = brake;
        state[o4 + 3] = c.style;
        dirtyState.add(mesh);
      }

      if (d2 < HWY_LIGHT_DIST_SQ && dip > 1) {
        const d = Math.sqrt(d2);
        const forwardDot = dx * fwd.x + dz * fwd.z;
        const effDist = d + Math.max(0, 5.0 - forwardDot) * 3.2;
        if (effDist < HWY_LIGHT_DIST) {
          c._d2 = d2;
          c._effDist = effDist;
          c._mesh = mesh;
          c._slot = slot;
          c._brake = brake;
          hwyLitCars[hwyLitCount++] = c;
        }
      }

      // Flares (from 40 m out, full by 120 m): sprites just off the lamp faces, white at the front and red at the back,
      // brightest seen head-on / from behind, dimmed by haze
      if (!flaresOn || d2 < 1600 || dip < 1) continue;
      const d = Math.sqrt(d2);
      const sy = Math.sin(yaw);
      const cy = Math.cos(yaw);
      const facing = -(dx * sy + dz * cy) / d;
      const k = (Math.min(1, (d - 40) / 80) / (1 + (d / 2000) ** 2)) * ease(dip);
      const size = Math.max(0.6, d * pxAt1m * 3);
      const spec = BODY_SPECS[c.kind];
      for (let e = 0; e < 2; e++) {
        const front = e === 0;
        const w = k * (0.3 + 0.7 * flareFacing(front ? facing : -facing));
        const lz = front ? spec.zFront + 0.3 : spec.zRear - 0.3;
        const ly = y + (front ? spec.lamps[0] : spec.lamps[1]);
        for (let s = -1; s <= 1; s += 2) {
          const lx = s * spec.lampX[front ? 0 : 1];
          if (front) addFlare(x + lx * cy + lz * sy, ly, z - lx * sy + lz * cy, size, 4.4 * w, 4.1 * w, 3.6 * w);
          else addFlare(x + lx * cy + lz * sy, ly, z - lx * sy + lz * cy, size, 3.4 * w, 0.16 * w, 0.1 * w);
        }
      }
    }
    // Upload just the instances in use (the buffers hold every car of the kind), and nothing for empty meshes, which
    // are hidden too (an empty instanced mesh still costs a render object update in every pass). They stay visible
    // for the first couple of frames so that the shader precompile & warm-up frame (main.js) see all of them.
    const hideEmpty = ++updates > 2;
    for (const kind of KINDS) {
      for (const mesh of meshes[kind]) {
        const n = mesh.count;
        mesh.visible = n > 0 || !hideEmpty;
        if (n === 0) continue;
        flagRange(mesh.instanceMatrix, n);
        if (dirtyPaint.has(mesh)) flagRange(mesh.geometry.attributes.paintColor, n);
        if (dirtyState.has(mesh)) flagRange(mesh.geometry.attributes.carState, n);
      }
    }
    dirtyPaint.clear();
    dirtyState.clear();
    flares.visible = flareCount > 0;
    flares.count = flareCount;
    if (flareCount > 0) {
      flagRange(flareGeo.attributes.flarePos, flareCount);
      flagRange(flareGeo.attributes.flareCol, flareCount);
    }

    // Update clustered highway SpotLights (dual left/right beams for nearby cars)
    hwyLitCars.length = hwyLitCount;
    if (hwyLitCount > 1) {
      hwyLitCars.sort((a, b) => a._effDist - b._effDist);
    }
    const glow = cityUniforms && cityUniforms.uInteriorGlow ? cityUniforms.uInteriorGlow.value : 0.48;
    const beamScale = clamp((glow - 0.60) * 1.45, 0.0, 1.28);
    const maxHwyVeh = HWY_SPOT_POOL >> 1;
    const hwyCutoff = hwyLitCount > maxHwyVeh
      ? Math.min(HWY_LIGHT_DIST, hwyLitCars[maxHwyVeh]._effDist)
      : HWY_LIGHT_DIST;
    let spotUsed = 0;
    if (beamScale > 0.001) {
      for (let i = 0; i < hwyLitCount && spotUsed + 2 <= HWY_SPOT_POOL; i++) {
        const c = hwyLitCars[i];
        const t = clamp((hwyCutoff - c._effDist) / Math.max(1, hwyCutoff * 0.38), 0, 1);
        const fade = (t * t * (3 - 2 * t)) * ease(Math.min(c.u, c.lane.len - c.u));
        if (fade <= 0.001) continue;
        const spec = BODY_SPECS[c.kind];
        const baseInt = HEADLIGHTS.intensity * beamScale * fade;
        // Reuse the exact rendered transform, including the road slope and underpass dip.
        c._mesh.getMatrixAt(c._slot, m4);
        for (let side = -1; side <= 1; side += 2) {
          const spot = hwySpotPool[spotUsed++];
          placeVehicleHeadlight(spot, spec, side, m4);
          spot.intensity = baseInt;
        }
      }
    }
    for (let i = spotUsed; i < HWY_SPOT_POOL; i++) {
      const spot = hwySpotPool[i];
      spot.intensity = 0;
      spot.position.set(0, -1000, 0);
    }
  }

  // Lamp: the share of the fleet out at the hour (town-clock.js trafficShare, as the near fleet's); a car comes or goes
  // at its lane's end, under the road, so none appears or vanishes on it
  function setShare(s) { share = Math.max(0, Math.min(1, s)); }
  // how many are out and drawn (for the log)
  const stats = () => ({ cars: cars.length, out: cars.filter((c) => c.out).length, drawn: cars.filter((c) => c.placed).length, lanes: lanes.length });
  return { group, update, cars, lanes, setShare, stats };
}

export { createTrafficSystem, createHighwayTraffic, freewayLanes, VEHICLE_RADIUS };
