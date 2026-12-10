import { BIKE_OFF_DV, carBikeGroup, bikeOnCar } from './car-bikes.js';
import { carCargoGroup } from './car-cargo.js';
import { carDecorGroup, TREE_OFF_DV } from './holidays.js';
import { createBoatWake } from './boat-wake.js';
import * as THREE from 'three/webgpu';
import { TUMBLE_DV, OTHER_TUMBLE_DV, tumbleBody, createTumble, kickTumble, pushTumble, stepTumble, poseOf, headingOf } from './car-tumble.js';
import { color, float, mix, smoothstep } from 'three/tsl';
import {
  TOWN_BOUNDS,
  BIG_PARK_BOUNDS,
  getTownBoundsAtZ,
  inTown,
  freewayAt,
  isTypingInField,
  blockAt,
  streetZ
} from './city-config.js';
import { cityUniforms, createCarPaintMaterial, createContactShadowMaterial } from './tsl-materials.js';
import {
  BODY_SPECS,
  kindNow,
  buildCarGeometry,
  buildCarSidePatch,
  buildLightbarGeometry,
  createLightbarMaterial,
  buildSteerableWheelGeo,
  carTipZ,
  createCarWheelMaterial,
  createLoftedCarMaterial
} from './cars.js';
import {
  buildHelicopterBodyGeometry,
  buildHelicopterMainRotorGeometry,
  buildHelicopterTailRotorGeometry,
  createLoftedHelicopterMaterial,
  createRotorDisc,
  MAIN_ROTOR,
  TAIL_ROTOR
} from './helicopter.js';
import { PersonCrowd, PersonRig, PEDESTRIAN_DIVE_DURATION, PERSON_BONES } from './pedestrians.js';
import { HEADLIGHTS, createVehicleHeadlight, placeVehicleHeadlight } from './vehicle-lights.js';
import { SPECIALS, SPECIAL_HANDLING, SPECIAL_REVERSE, createSpecialEntity, stepSpecial, liftAction, liftStep, reseatLift, bladeShove, specialsToPrepare } from './special-vehicles.js';
import { bryantParkLawn } from './landmarks.js';
import { b2bTop } from './b2b-trail.js';
import { islandTop, islandAt } from './roundabouts.js';
import { groundHeight, groundTilt, nearestWater, riverDepth, riverFlow, stadiumGround, waterLevel, footbridgeTop, riverbedHeight, deckTop } from './terrain.js';
import { WATER_RIPPLES, waterDisturb } from './tsl-materials.js';
import { cascadeCurrent, cascadeDepth, cascadeWaveLift, inCascades, onWeirRocks, pondDraw } from './cascades.js';
import { polygonContact, polygonContains } from './building-collision.js';
import { onAirfield, buildStairTruck, buildGroundVehicle, GROUND, GROUND_KINDS, PAVE } from './airport.js';
import { pierPush } from './river.js';
import { pedalBoatGeometry } from './gallup-livery.js';
import { FEEL, OPEN_BOATS, buildOpenBoat } from './player-boats.js';
import { vehicleContact, resolveVehicleContact } from './vehicle-physics.js';
import { STADIUM, bowlSurface, carSurface, onStands, radiiAt } from './stadium-shape.js';
import { hot, log, rumble } from '../lamp-game.js';
import { createNosFlames } from './nos-flame.js';
import { roadCondition, surfaceAt, SURFACE } from './road-feel.js';
import { dumpTruckGeo, excavatorGeo, truckWheelGeo, TRUCK_WHEELS } from './road-work.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { TRACTOR, TRAILERS, TRACTOR_WHEELS, TRAILER_GEO, hitchOf, towStep, towStraight, wrap, tractorGeo, wheelGeo, rigMaterial, tinted, setTint, paintFor,
  RUNABOUT, OUTBOARD, runaboutHullGeo, outboardGeo, runaboutFits, boatOff, bunksNear, hullDistance } from './trailers.js';
import { MOTO_SPECS, HELMET_OF, buildMotoGeometry, buildMotoWheel, buildHelmetGeometry, createMotoMaterial, motoRiderPose } from './motorcycles.js';
// The frames of the pedalled two-wheelers taken from the bike lane (motorcycles.js's bicycle and e-bike): saddle, bars,
// bottom bracket and crank, in the bike's own space (+Z forward), for the rider's pedalling (PersonRig.ride)
const PEDALLED = {
  bicycle: { seat: new THREE.Vector3(0, 0.97, -0.22), bars: new THREE.Vector3(0, 0.98, 1.04 / 2 - 0.22), gripHalf: 0.22, bracket: new THREE.Vector3(0, 0.3, 0.02), crankLength: 0.16 },
  ebike: { seat: new THREE.Vector3(0, 0.97, -0.24), bars: new THREE.Vector3(0, 1.0, 1.12 / 2 - 0.22), gripHalf: 0.22, bracket: new THREE.Vector3(0, 0.3, 0.02), crankLength: 0.16 }
};

// Player models, animation and movement for walking, driving, cycling and flying.

// Spawn on Main St in downtown Ann Arbor, between William and Liberty, facing north up Main
const SPAWN_Z = 100;
const smooth01 = (t) => { const x = Math.max(0, Math.min(1, t)); return x * x * (3 - 2 * x); };
// The kayak sets out on Argo Pond, by the canoe livery, and the river carries it on down towards Gallup Park
const KAYAK_LAUNCH = { x: 210, z: -1150 };
// The Huron's own pace: about half a metre a second out in the middle at its usual 500 cfs (riverScale follows the
// gauge), which is the city livery's Argo to Gallup, 3.7 miles in about an hour and a half, Cascades and all. Only the
// Argo Cascades run quick (cascades.js cascadeCurrent), so they're the thrill of the trip.
const KAYAK_CURRENT = 0.7;
// How still the river is at (x, z), 0-1: 1 on the ponds behind the dams (Argo Pond, Gallup's above Geddes Dam, Barton
// Pond), whose water lies level, and on the last slack reach into Gallup, where it barely falls; 0 where the river
// runs. Read from how far the water's level falls along the flow within about 180 m up and down the river.
const STILL_STEP = 30, STILL_STEPS = 6;
const stillFlow = { x: 0, z: 0 };
function riverStillness(x, z) {
  if (!riverFlow(x, z, stillFlow)) return 0;
  const walk = (dir) => {
    let px = x, pz = z, run = 0;
    for (let i = 0; i < STILL_STEPS; i++) {
      if (!riverFlow(px, pz, stillFlow)) break;
      const nx = px + stillFlow.x * STILL_STEP * dir, nz = pz + stillFlow.z * STILL_STEP * dir;
      if (riverDepth(nx, nz) < 0.3) break;
      px = nx; pz = nz; run += STILL_STEP;
    }
    return { level: waterLevel(px, pz), run };
  };
  const up = walk(-1), down = walk(1), run = up.run + down.run;
  if (run < 90 || up.level == null || down.level == null) return 0;
  const fall = (up.level - down.level) / run * 1000; // metres a kilometre: the river's 1 or more, a pond's 0
  const t = Math.max(0, Math.min(1, (0.6 - fall) / 0.4));
  return t * t * (3 - 2 * t);
}
// The player's own car: a maize sports car with GO BLU plates
const OWN_CAR = { kind: 'sports', hex: 0xffcb05, style: 0, nos: true };
// Nitrous: about one in three of the fast cars (and the player's own) has a bottle in the trunk. Held (Shift, the
// controller's right stick click), it gives the engine about 60% more pull and a quarter more top end, for about six
// seconds in all; the bottle fills again slowly by itself, in about two minutes, or in about a second stopped or
// creeping under a gas station's canopy (`nos.pump`, set by main.js)
// Lamp: a car into a wall faster than this (m/s into it, about 25 mph) is a big hit: smashWall
const WALL_SMASH = 11;
const NOS_KINDS = new Set(['sports', 'coupe', 'gt', 'muscle', 'supercar', 'roadster', 'sportbike', 'adventure']);
// On a motorbike the flame is a single one from its can ([x, y, z, rise]: motorcycles.js draws the can there), and the
// nitrous lifts the front into a wheelie (wheelie)
const BIKE_NOS_TIPS = { sportbike: [[-0.17, 0.627, -0.585, 0.59]], adventure: [[-0.222, 0.94, -0.745, 0.62]] };
const NOS = { pull: 0.6, top: 0.25, seconds: 6, refill: 120, pump: 1 };
// Pops from the exhaust on the overrun (updateCar): lifting off after the revs have built, or the nitrous closing,
// gives up to `n` short pops, `chance` of the time, a flash from the pipes `size` long (nos-flame.js pop) and a crackle
// (audio-system.js ownCar); rowdy on the muscle car, the hot hatch and the supercar, crisp on the others, and never
// from an electric car
const POPS = {
  muscle: { n: 3, chance: 0.9, size: 0.75, rowdy: true }, coupe: { n: 3, chance: 0.85, size: 0.62, rowdy: true },
  supercar: { n: 3, chance: 0.9, size: 0.68, rowdy: true },
  sports: { n: 2, chance: 0.65, size: 0.45, rowdy: false }, gt: { n: 2, chance: 0.55, size: 0.4, rowdy: false },
  roadster: { n: 2, chance: 0.5, size: 0.38, rowdy: false },
  // (and from the sport bike's can)
  sportbike: { n: 3, chance: 0.6, size: 0.42, rowdy: false }
};
const nosOf = (look) => NOS_KINDS.has(look.kind) && look.nos ? { left: 1, on: 0, used: 0 } : null;
const isOwnCar = (look) => look.kind === OWN_CAR.kind && look.hex === OWN_CAR.hex;
// A police cruiser (cars.js livery 1, AAPD's electric car 6) or the ambulance (5) taken by the player: its light bar
// and siren, switched on and off with L (main.js toggleSiren); 'police', 'ambulance' or null
const sirenOf = (look) => {
  if (!look || MOTO_SPECS[look.kind] || MACHINES[look.kind] || !BODY_SPECS[look.kind]) return null;
  const livery = (look.style || 0) & 7;
  return livery === 1 || livery === 6 ? 'police' : livery === 5 ? 'ambulance' : null;
};
let _darkLightbarMat = null;
const groundCollider = { type: 'ground' };
// The skids' ends and middle, [across, along] in metres from the helicopter's middle
const HELI_SKIDS = [[0, 0], [-1.1, -1.8], [1.1, -1.8], [-1.1, 1.8], [1.1, 1.8]];
// Where the helicopter's tilt pivot rests under its middle: the middle is kept 0.25 m over the floor (helicopterFloor,
// and everything that places one), and the model's skids (a plane's wheels, airport.js) are 0.27 m above that
const HELI_REST = -0.27;

const CAR_DRIVE = {
  speed: 36, reverseSpeed: 10.5, acceleration: 4.5,
  powerSpeed: 14.5, // Above 52 km/h, engine power limits acceleration.
  rolling: 0.18, drag: 0.0012, coast: 0.6, brake: 9,
  wheelbase: 2.76, grip: 9.5, cornering: 10.5 // Wheelbase (m), tire and steering acceleration limits (m/s²).
};
// How each kind of car drives, over CAR_DRIVE, from the top trim of the real vehicle: top speed (m/s), pull off the
// line and the power that takes over from it (acceleration, powerSpeed: worked back from its 0-60 time and power), air
// drag (its frontal area over its weight), braking (from its 60-0 distance); tire grip, how tight it turns (cornering and
// wheelbase), how quick the steering is (steer) and how far the body leans in a bend (roll) and pitches (pitch)
const CAR_HANDLING = {
  sedan: { mass: 1430, speed: 75.5, acceleration: 5.6, powerSpeed: 25.7, drag: 0.000285, brake: 11.7, grip: 9.5, cornering: 10.5, wheelbase: 2.76 }, // 169 mph and 60 in 5.0 s
  taxi: { mass: 1430, speed: 75.5, acceleration: 5.6, powerSpeed: 25.7, drag: 0.000285, brake: 11.7, grip: 9.5, cornering: 10.5, wheelbase: 2.76 },
  wagon: { mass: 1630, speed: 56.8, acceleration: 3.6, powerSpeed: 20.4, drag: 0.000313, brake: 9.3, grip: 10, cornering: 10.2, wheelbase: 2.67, roll: 0.014 }, // all-wheel drive; 127 mph and 60 in 8.4 s
  suv: { mass: 1910, speed: 50.1, acceleration: 5.2, powerSpeed: 20, drag: 0.000267, brake: 9.7, grip: 8.6, cornering: 9, wheelbase: 2.8, steer: 8, roll: 0.016 }, // 112 mph and 60 in 5.7 s
  minivan: { mass: 2000, speed: 51.4, acceleration: 4.2, powerSpeed: 21.7, drag: 0.000285, brake: 9.3, grip: 8.4, cornering: 8.5, wheelbase: 3.03, steer: 7.5, roll: 0.015 }, // 115 mph and 60 in 6.9 s
  pickup: { mass: 2650, speed: 50.1, acceleration: 7.8, powerSpeed: 22.8, drag: 0.000306, brake: 8.6, grip: 7.8, cornering: 7.6, wheelbase: 3.7, steer: 7, roll: 0.017, pitch: 0.034 }, // 112 mph and 60 in 3.6 s
  // the electric cars: heavy, with all their pull from a standstill, and lifting off slows them hard as the motor
  // regenerates (coast: one-pedal driving, about 0.2 g)
  // the electric performance sedan: a tri-motor's shove off the line (60 mph in about two seconds) and 200 mph flat out
  evsedan: { coast: 1.8, mass: 2160, speed: 89.4, acceleration: 13.1, powerSpeed: 23.7, drag: 0.000136, brake: 11.2, grip: 14, cornering: 14, wheelbase: 2.96, steer: 12, roll: 0.008, pitch: 0.018 },
  evhatch: { coast: 1.8, mass: 2200, speed: 72, acceleration: 8.6, powerSpeed: 22.1, drag: 0.000196, brake: 11.5, grip: 9.6, cornering: 9.6, wheelbase: 3.0, steer: 8.5, roll: 0.013 }, // 161 mph and 60 in 3.25 s
  evsuv: { coast: 1.8, mass: 3200, speed: 58.1, acceleration: 11.2, powerSpeed: 18.7, drag: 0.000197, brake: 9.9, grip: 9, cornering: 9, wheelbase: 3.08, steer: 8, roll: 0.013 }, // 130 mph and 60 in 2.6 s
  evpickup: { coast: 1.8, mass: 3150, speed: 58.1, acceleration: 11.8, powerSpeed: 18, drag: 0.00021, brake: 10.1, grip: 8.6, cornering: 8.2, wheelbase: 3.45, steer: 7.5, roll: 0.013, pitch: 0.028 }, // 130 mph and 60 in 2.5 s
  wedgetruck: { coast: 1.8, mass: 3100, speed: 58.1, acceleration: 13.1, powerSpeed: 13.7, drag: 0.000242, brake: 8.9, grip: 8.4, cornering: 7.8, wheelbase: 3.81, steer: 8, roll: 0.012, pitch: 0.026 }, // 130 mph and 60 in 2.6 s
  // the rare ones: a big-block muscle coupe, quick in a straight line, soft and wide in a bend; a mid-engine supercar,
  // the stickiest and quickest car in town; a light two-seat roadster, not fast but nimble
  // (`loose`: how far its tail steps out under heavy throttle in a bend; `aero`: how much grip its downforce adds by
  // about 135 mph; `dirt`: how much of the grip a loose or slippery road takes it keeps losing, 1 for most;
  // `planted`: how much steadier it is at freeway speed, its steering calmer and its tires holding harder)
  muscle: { mass: 1700, speed: 73.8, acceleration: 8.2, powerSpeed: 24, drag: 0.00032, brake: 9.5, grip: 8.5, cornering: 9.5, wheelbase: 2.84, steer: 10, roll: 0.016, pitch: 0.03, loose: 0.55 }, // 165 mph and 60 in 4.4 s
  supercar: { mass: 1550, speed: 94, acceleration: 12.5, powerSpeed: 25, drag: 0.0002, brake: 13, grip: 16, cornering: 18, wheelbase: 2.65, steer: 16, roll: 0.006, pitch: 0.014, aero: 0.45 }, // 210 mph and 60 in 2.4 s
  // a hot hatch, quick and nimble; a grand tourer, fast and heavy, planted rather than nimble
  // (the hot hatch all-wheel drive and rally-bred: dirt, gravel and snow take far less of its grip)
  coupe: { mass: 1450, speed: 69.3, acceleration: 7.2, powerSpeed: 22, drag: 0.00033, brake: 12, grip: 12, cornering: 14, wheelbase: 2.64, steer: 14, roll: 0.011, pitch: 0.02, dirt: 0.3 }, // a hot hatch: 155 mph and 60 in 4.3 s
  gt: { mass: 1950, speed: 85, acceleration: 9.6, powerSpeed: 24, drag: 0.00024, brake: 12.5, grip: 13, cornering: 14, wheelbase: 3.0, steer: 11, yaw: 9, roll: 0.008, pitch: 0.016, planted: 1 }, // 190 mph and 60 in 3.3 s
  // (light and darty: a quick wheel and a body that answers it at once)
  roadster: { mass: 1000, speed: 62, acceleration: 6.2, powerSpeed: 20, drag: 0.0003, brake: 11.5, grip: 12, cornering: 16, wheelbase: 2.31, steer: 18, yaw: 17, roll: 0.012, pitch: 0.02 }, // 139 mph and 60 in 5.5 s
  van: { mass: 2800, speed: 44.7, acceleration: 4.3, powerSpeed: 16.9, drag: 0.000343, brake: 8.2, grip: 7.2, cornering: 7, wheelbase: 3.6, steer: 6.5, roll: 0.02, pitch: 0.036 }, // 100 mph and 60 in 7.5 s
  // motorcycles (motorcycles.js): light, quick off the line, leaning into bends
  // the sport bike turns on a dime: sticky tires, a quick wheel and a wide lock
  sportbike: { mass: 280, speed: 71.5, acceleration: 9, powerSpeed: 33.9, drag: 0.000686, brake: 10.1, grip: 24, cornering: 30, wheelbase: 1.4, steer: 30, lock: 0.9, yaw: 22, roll: 0, pitch: 0.03 }, // 160 mph and 60 in 3.1 s
  cruiser: { mass: 395, speed: 51.4, acceleration: 7.6, powerSpeed: 20.6, drag: 0.000911, brake: 8.9, grip: 10, cornering: 11, wheelbase: 1.65, steer: 10, roll: 0, pitch: 0.025 }, // 115 mph and 60 in 3.9 s
  scooter: { mass: 240, speed: 35.8, acceleration: 3.4, powerSpeed: 19.5, drag: 0.001125, brake: 8.9, grip: 10, cornering: 12, wheelbase: 1.3, steer: 14, roll: 0, pitch: 0.025 }, // 80 mph and 60 in 10 s
  touring: { mass: 460, speed: 53.6, acceleration: 9, powerSpeed: 18.1, drag: 0.000848, brake: 8.9, grip: 10, cornering: 10, wheelbase: 1.62, steer: 9, roll: 0, pitch: 0.022 }, // 120 mph and 60 in 3.4 s
  adventure: { mass: 317, speed: 62.6, acceleration: 9.4, powerSpeed: 31.7, drag: 0.001041, brake: 10.1, grip: 11, cornering: 12, wheelbase: 1.55, steer: 12, roll: 0, pitch: 0.03 }, // 140 mph and 60 in 3.0 s
  // and what's borrowed from the bike lane: a bicycle, an e-scooter and a hoverboard, at their own gentle pace
  bicycle: { mass: 95, speed: 13.4, acceleration: 2.8, powerSpeed: 5, brake: 6, grip: 9, cornering: 10, wheelbase: 1.04, steer: 14, roll: 0, pitch: 0.02 },
  // pedal-assisted to 28 mph, as a Class 3 e-bike is
  ebike: { mass: 115, speed: 13.9, acceleration: 4.2, powerSpeed: 9, brake: 6.5, grip: 9.5, cornering: 10, wheelbase: 1.12, steer: 14, roll: 0, pitch: 0.02 },
  escooter: { mass: 92, speed: 6.7, acceleration: 3, powerSpeed: 5, brake: 5.5, grip: 8.5, cornering: 10, wheelbase: 0.84, steer: 16, roll: 0, pitch: 0.02 }, // 15 mph, a rental e-scooter, governed
  hoverboard: { mass: 85, speed: 4.5, acceleration: 2.6, powerSpeed: 3, brake: 5, grip: 9, cornering: 13, wheelbase: 0.5, steer: 22, roll: 0, pitch: 0.015 }, // 10 mph, a hoverboard
  // the road work's machines (road-work.js): a loaded tandem dump truck, slow to get going and wide in a turn, and a
  // tracked excavator that crawls along and turns nearly on the spot
  dumptruck: { mass: 16000, speed: 29.1, acceleration: 2.4, powerSpeed: 8, brake: 6, grip: 6.5, cornering: 6.2, wheelbase: 5.3, steer: 5, roll: 0.022, pitch: 0.03 }, // 65 mph, a governed tandem dump truck
  // the airport's rolling airstairs: a light truck under a tall flight of steps, slow and wide in a turn
  stairtruck: { mass: 5200, speed: 16, acceleration: 2.8, powerSpeed: 7, brake: 6.5, grip: 7, cornering: 7, wheelbase: 6.6, steer: 6, roll: 0.02, pitch: 0.025 },
  // its fuel truck, a medium truck with a full tank behind the cab, and its baggage tug, governed to about 25 km/h
  // with its carts behind it
  fueltruck: { mass: 14000, speed: 26.8, acceleration: 2.6, powerSpeed: 8, brake: 6.2, grip: 6.8, cornering: 6.6, wheelbase: 4.8, steer: 5.5, roll: 0.022, pitch: 0.03 }, // 60 mph
  tug: { mass: 3800, speed: 6.9, acceleration: 2.2, powerSpeed: 4, brake: 6, grip: 8, cornering: 10, wheelbase: 1.64, steer: 9, roll: 0.008, pitch: 0.02 }, // 15 mph
  // a semi (trailers.js): a 13-litre diesel governed at 70 mph pulling 70,000 lb, long in its turns; its trailer is a
  // body of its own behind it (towTrailer)
  semi: { mass: 30000, speed: 31.3, acceleration: 1.5, powerSpeed: 7, brake: 5.2, grip: 6.5, cornering: 6.5, wheelbase: TRACTOR.wheelbase, steer: 5, lock: 0.7, roll: 0.02, pitch: 0.018 },
  excavator: { mass: 21000, speed: 1.5, acceleration: 1.6, brake: 6, grip: 7, cornering: 16, wheelbase: 0.9, steer: 6, roll: 0.004, pitch: 0.012 }, // 3.4 mph, a 20-tonne excavator in high travel
  sports: { mass: 1640, speed: 91.6, acceleration: 12, powerSpeed: 23.4, drag: 0.000227, brake: 12.6, grip: 15, cornering: 17, wheelbase: 2.72, steer: 16, roll: 0.007, pitch: 0.016 } // 205 mph and 60 in 2.3 s
};
// Lamp: a game's cars turn in sharper than the real ones' figures above: more grip in a bend, a quicker wheel (the
// person chose this over the real skidpad figures, which felt too tough to steer)
// the road work's and the airport's machines, for their size against walls and other cars: [half width, half length]
// (every kind the player drives keeps its own size on its entity, boxW and boxL, which traffic.js reads too)
// the electric kinds (audio-sources.js gives them a motor's whine, not an engine)
const ELECTRIC_CARS = new Set(['evsedan', 'evhatch', 'evsuv', 'evpickup', 'wedgetruck']);
const MACHINE_BOX = { dumptruck: [1.3, 4.6], excavator: [1.45, 2.4], stairtruck: [1.25, 5.3], fueltruck: GROUND.fueltruck.box, tug: GROUND.tug.box };
let paintSlots = 0; // each player's car materials their own (createCarEntity)
const MACHINES = { dumptruck: 'Dump Truck', excavator: 'Excavator', stairtruck: 'Airstairs', fueltruck: 'Fuel Truck', tug: 'Baggage Tug' };
// How fast each kind goes backwards (m/s), where that isn't a car's reverse gear (CAR_DRIVE): a motorbike has none and
// is walked back astride it, a bicycle or a scooter is pushed back on foot, a hoverboard tilts back gently, the trucks
// back up in their low reverse gear and the excavator's tracks run as fast either way
const REVERSE = {
  sportbike: 1, cruiser: 1, scooter: 1, touring: 1, adventure: 1,
  bicycle: 1.2, ebike: 1.2, escooter: 1.2, hoverboard: 2,
  dumptruck: 3.5, stairtruck: 3, fueltruck: 3.4, tug: 2.5, excavator: 1.5, semi: 3.4
};
// (and the snowplow's, the tow truck's and the trail buggy's: special-vehicles.js)
Object.assign(CAR_HANDLING, SPECIAL_HANDLING);
Object.assign(REVERSE, SPECIAL_REVERSE);
// Towing a trailer, a pickup pulls away and stops slower, tops out lower and backs up at a walk (reversing a trailer is
// done slowly), its weight with the trailer's
function towDrive(d, trailer) {
  const s = TRAILERS[trailer];
  const k = d.mass / (d.mass + s.mass);
  return { ...d, mass: d.mass + s.mass, acceleration: d.acceleration * k, brake: d.brake * (0.6 + 0.4 * k), speed: Math.min(d.speed, 33.5),
    reverseSpeed: Math.min(d.reverseSpeed, 3.6), cornering: d.cornering * 0.85 };
}
const carDrive = (kind) => {
  const d = { mass: 1500, steer: 10, roll: 0.012, pitch: 0.026, ...CAR_DRIVE, ...CAR_HANDLING[kind] };
  d.reverseSpeed = Math.min(d.reverseSpeed, REVERSE[kind] ?? d.speed);
  d.grip *= 1.3; d.cornering *= 1.45; d.steer *= 1.6;
  // the air's drag never holds it short of its top speed: at most what leaves a fifth of its pull there
  const pull = d.acceleration * (d.powerSpeed ? d.powerSpeed / Math.max(d.powerSpeed, d.speed) : 1) - d.rolling;
  d.drag = Math.min(d.drag, (0.8 * pull) / (d.speed * d.speed));
  return d;
};
// Faster than this (m/s, about 14 km/h) and getting out of the car is a tumble out of its door
const EXIT_SPEED = 4;
// and faster than this (m/s, about 7 mph) the driver doesn't climb down out of a train's cab at all (main.js says so)
const TRAIN_STEP_DOWN = 3;
// Higher than this (m) over the ground and out of the helicopter is a parachute jump
const CHUTE_HEIGHT = 7;
// The helicopter's ceiling: high enough for a long skydive (about half a minute of free fall); audio-sources.js has it too
const HELI_CEILING = 1500;
// The player as they look on foot, on the bike and in the kayak alike (pedestrians.js: the seed dresses them)
const PLAYER_LOOK = { seed: 4.2, scale: 1.0, girth: 1.02, hair: 0.18 };

// White wireless earbuds in the player's ears while their music plays (radio.js): in the head bone's space (+Y up the
// head, +Z the face, PersonRig.headPosition), a glossy bud in each ear with its short stem hanging down toward the jaw
const EARBUD_MAT = new THREE.MeshStandardNodeMaterial({ color: 0xf6f6f4, roughness: 0.22, metalness: 0.0 });
const EARBUD_GEO = (() => {
  const parts = [];
  for (const side of [-1, 1]) {
    const bud = new THREE.SphereGeometry(0.0105, 12, 8);
    bud.scale(0.8, 1, 1.05);
    bud.translate(side * 0.0925, 0.083, -0.004);
    const stem = new THREE.CapsuleGeometry(0.0036, 0.026, 3, 8);
    stem.rotateX(-0.28);
    stem.rotateZ(side * 0.1);
    stem.translate(side * 0.0935, 0.064, 0.002);
    parts.push(bud, stem);
  }
  return mergeGeometries(parts.map((g) => g.toNonIndexed()));
})();
// (this run of the code: a second player's manager made in it leaves the first one's pairs alone)
const EARBUD_RUN = Math.random();
function makeEarbuds(scene, who) {
  // the scene outlives a change to the code: take away the pair a previous run left in it
  for (const old of scene.children.filter((c) => c.name === `PlayerEarbuds-${who}` && c.userData.run !== EARBUD_RUN)) scene.remove(old);
  const m = new THREE.Mesh(EARBUD_GEO, EARBUD_MAT);
  m.name = `PlayerEarbuds-${who}`;
  m.userData.run = EARBUD_RUN;
  m.visible = false;
  m.castShadow = false;
  scene.add(m);
  return m;
}
// the earbuds sit on the head bone (placeOnHead, below)
const placeEarbuds = (buds, rig, on) => placeOnHead(buds, rig, on);
// set something worn on the head bone as the rig last posed it (read from its pose, which every way of moving writes,
// walking included), or hide it
const _headQ = new THREE.Quaternion();
function placeOnHead(cap, rig, on) {
  const a = rig.pose, o = PERSON_BONES.HEAD * 8;
  cap.visible = Boolean(on && a && a[o + 7] > 0);
  if (!cap.visible) return;
  _headQ.set(a[o], a[o + 1], a[o + 2], a[o + 3]);
  cap.quaternion.copy(_headQ);
  cap.position.copy(rig.bind[PERSON_BONES.HEAD]).applyQuaternion(_headQ).multiplyScalar(a[o + 7]).add({ x: a[o + 4], y: a[o + 5], z: a[o + 6] });
  cap.scale.setScalar(a[o + 7]);
  // the world's matrices update only for its listed moving parts, so this updates its own
  cap.updateMatrixWorld(true);
}
// How far (m) from every player's view a way of getting around the player isn't in is still drawn: past that it's a
// few pixels at most, and drawing it costs as much as drawing it close (update); and every player's view, for that
const FAR_HIDDEN = { car: 400, cyclist: 250, helicopter: 700, kayak: 300 };
const VIEWS = new Set();
// The player's two-wheelers' shapes, by kind (createBikeEntity)
const BIKE_SHAPES = new Map();
// The walking camera, which the fall and the bus change for a while and give back
const WALK_CAMERA = { d: 4.8, h: 2.4, y: -0.35 };

// The player's road bike: about 30 mph flat out on the flat (Lamp: the person asked for it nearer 30 than the 21 a
// strong rider's 4 W/kg gives), slower up the hills; the same pull away from a stop. The slope's pull is
// updateCyclist's; it freewheels without slowing itself (coast 0), and its brakes stop it at about 0.6 g
const BICYCLE_DRIVE = {
  speed: 14, reverseSpeed: 4.5, acceleration: 2.5,
  powerSpeed: 4.65, // Above 17 km/h, rider power limits acceleration (power over drag and rolling: ~13.4 m/s on the flat)
  rolling: 0.06, drag: 0.0045, coast: 0, brake: 6.5
};
// Its gears, as wheel turns per turn of the cranks (a compact double's spread), shifted for it to keep the cadence near
// 90 rpm while pedalling (updateCyclist); each shift a derailleur's click (audio-system.js ride)
const BIKE_GEARS = [1.15, 1.35, 1.55, 1.8, 2.05, 2.35, 2.65, 3.0, 3.4, 3.85, 4.3];
const BIKE_WHEEL = 2 * Math.PI * 0.35; // m the 35 cm wheel rolls each turn

// The triggers' own motors, where the controller and the browser have them (Chromium's 'trigger-rumble': an Xbox
// controller in Edge or the Xbox's web view); elsewhere nothing (lamp-game.js rumble has only the two big motors)
function triggerRumble(left, right, seconds) {
  try {
    const pad = [...(navigator.getGamepads?.() || [])].find((g) => g?.connected);
    const act = pad?.vibrationActuator;
    if (!act?.effects?.includes?.('trigger-rumble')) return;
    act.playEffect('trigger-rumble', { duration: seconds * 1000, leftTrigger: left, rightTrigger: right, strongMagnitude: 0, weakMagnitude: 0 }).catch(() => {});
  } catch { /* none */ }
}

function driveSpeed(speed, throttle, dt, drive) {
  // Turning can project tiny sideways motion back into speed after braking to zero.
  // Treat a crawl as stopped when changing direction, so this cannot hold the brakes forever.
  if (speed * throttle < 0 && Math.abs(speed) < 0.05) speed = 0;
  const braking = speed * throttle < 0;
  const magnitude = Math.abs(speed);
  // Extra resistance on release gives a stronger slowdown while coasting.
  const deceleration = drive.rolling + (!throttle ? drive.coast : braking ? Math.abs(throttle) * drive.brake : 0);
  // Constant rolling resistance and quadratic air drag, without crossing zero or large-dt instability.
  const coasting = Math.max(0, magnitude - deceleration * dt) / (1 + drive.drag * magnitude * dt);
  if (!throttle || braking) return Math.sign(speed) * coasting;

  const limit = throttle < 0 ? drive.reverseSpeed : drive.speed;
  let acceleration = drive.acceleration;
  if (drive.powerSpeed) acceleration *= drive.powerSpeed / Math.max(drive.powerSpeed, magnitude);
  // Collision momentum above the powered limit decays naturally instead of being clamped.
  return Math.sign(throttle) * Math.min(Math.max(limit, coasting), coasting + Math.abs(throttle) * acceleration * dt);
}

// Walking surface for the player's pedestrian (its rig samples it around its feet)
// the speed (m/s, ~40 km/h) above which a car taking a speed hump leaves the ground (speed-humps.js)
const HUMP_LAUNCH = 11;
// the closing speed (m/s, about 18 mph) at which a car that hits a roundabout's island mounts its curb, and flies off
// the top of its dome (roundabouts.js)
const ISLAND_LAUNCH = 8;
// (and on a roof they came down on: personFloor)
const personGround = (controllers, x, z) => controllers.personFloor(x, z);
// (head-on, m/s: about 17 mph; glancing off something, mostly along it, never throws)
const RIDER_THROW_SPEED = 7.5;
// a motorbike that hits a wall or a car this hard (m/s closing, about 16 mph) throws its rider off
const MOTO_THROW_SPEED = 7;
const DIVE_GET_UP = 1.15; // where a dive's prone pause begins: a fallen body gets up from there
const _helmetUp = new THREE.Vector3();
const hash01 = (x) => { const v = Math.sin(x * 127.1 + 311.7) * 43758.5453; return v - Math.floor(v); };

// `box`: the car's entity, whose own size (boxW, boxL) it collides at
function collisionBody(mode, radius, heading, margin = 0, box = null) {
  const car = mode === 'car';
  const sin = Math.sin(heading), cos = Math.cos(heading);
  const hx = (box?.boxW ?? 0.86) + margin, hz = (box?.boxL ?? 2.18) + margin;
  return {
    car, sin, cos, hx, hz, radius: radius + margin,
    extX: car ? Math.abs(cos) * hx + Math.abs(sin) * hz : radius + margin,
    extZ: car ? Math.abs(sin) * hx + Math.abs(cos) * hz : radius + margin,
    bottom: mode === 'helicopter' ? -0.25 : 0,
    top: mode === 'helicopter' ? 3.2 : car ? 1.8 : 1.9
  };
}

// The height of a building's roof at (x, z), or -Infinity outside it: a house's own pitched roofs (houses.js gives its
// collider their shapes), else the top of its outline
function roofHeightAt(c, x, z) {
  if (x < c.minX - 0.5 || x > c.maxX + 0.5 || z < c.minZ - 0.5 || z > c.maxZ + 0.5) return -Infinity;
  if (c.roofs) {
    let y = -Infinity;
    for (const R of c.roofs) {
      const dx = x - R.cx, dz = z - R.cz;
      const a = Math.abs(dx * R.ax + dz * R.az), b = dx * R.bx + dz * R.bz, ab = Math.abs(b);
      if (!(R.hb > 0.05) || a > R.ha + 0.3 || ab > R.hb + 0.45) continue;
      const k = Math.max(0, 1 - ab / R.hb);
      const h = R.type === 'flat' ? R.top + 0.35
        : R.type === 'hip' ? R.top + R.rh * Math.max(0, Math.min(k, (R.ha - a) / R.hb))
          : R.type === 'shed' ? R.top + R.rh * Math.max(0, Math.min(1, (R.high * b / R.hb + 1) / 2))
            // a gambrel's steep lower slopes reach 0.7 of the rise at its knee, halfway in (houses.js)
            : R.type === 'gambrel' ? R.top + R.rh * (k < 0.5 ? 1.4 * k : 0.4 + 0.6 * k)
              : R.top + R.rh * k;
      y = Math.max(y, h);
    }
    return y;
  }
  if (c.polygon) return polygonContains(c.polygon, x, z) ? c.maxY : -Infinity;
  const o = c.obb;
  if (o) {
    const dx = x - o.cx, dz = z - o.cz;
    return Math.abs(dx * o.cs - dz * o.sn) <= o.hx && Math.abs(dx * o.sn + dz * o.cs) <= o.hz ? c.maxY : -Infinity;
  }
  return c.maxY;
}

// A motorboat's weight, and its outline (from above, its bow drawn in), for what meets it
const BOAT_MASS = 900;
const HULL_LINE = [[1.08, -3.2], [1.08, 1.2], [0.72, 2.3], [0.12, 3.05], [-0.12, 3.05], [-0.72, 2.3], [-1.08, 1.2], [-1.08, -3.2]];

// Where the car's wheels touch, [across, along] in metres from its middle
const CAR_CORNERS = [[0, 0], [-0.8, 1.35], [0.8, 1.35], [-0.8, -1.35], [0.8, -1.35]];

// Michigan Stadium's collider (landmarks.js), which keeps cars and people outside its wall but not the helicopter
// (Lamp: not a landmark's own strips (keepsSurvey), whose middles can fall in the bowl's reach: Crisler Center's next
// door, taken for the stadium's, had no roof to land on)
const isStadium = (c) => !c.solid && (c.stadium || (c._bowl ??= !c.polygon && !c.obb && !c.keepsSurvey
  && bowlSurface((c.minX + c.maxX) / 2, (c.minZ + c.maxZ) / 2) !== null));

// Movement and teleports share exact footprint checks after rejecting distant bounds.
// Walking/cycling/flying use circles; cars use oriented rectangles.
function buildingContact(c, x, y, z, body, contact) {
  if (y + body.bottom >= c.maxY || y + body.top <= (c.minY ?? 0)) return false;
  if (x + body.extX <= c.minX || x - body.extX >= c.maxX || z + body.extZ <= c.minZ || z - body.extZ >= c.maxZ) return false;
  if (c.polygon) return polygonContact(c.polygon, x, z, body, contact);
  const o = c.obb;
  const cs = o ? o.cs : 1, sn = o ? o.sn : 0;
  const hx = o ? o.hx : (c.maxX - c.minX) * 0.5;
  const hz = o ? o.hz : (c.maxZ - c.minZ) * 0.5;
  const dx = x - (o ? o.cx : (c.minX + c.maxX) * 0.5);
  const dz = z - (o ? o.cz : (c.minZ + c.maxZ) * 0.5);
  const lx = dx * cs - dz * sn, lz = dx * sn + dz * cs;
  let nx = 0, nz = 0, depth = Infinity;
  if (body.car) {
    const ls = body.sin * cs - body.cos * sn, lc = body.sin * sn + body.cos * cs;
    for (let axis = 0; axis < 4; axis++) {
      const ax = axis === 0 ? 1 : axis === 1 ? 0 : axis === 2 ? lc : ls;
      const az = axis === 0 ? 0 : axis === 1 ? 1 : axis === 2 ? -ls : lc;
      const distance = lx * ax + lz * az;
      const overlap = hx * Math.abs(ax) + hz * Math.abs(az)
        + body.hx * Math.abs(ax * lc - az * ls) + body.hz * Math.abs(ax * ls + az * lc) - Math.abs(distance);
      if (overlap <= 0) return false;
      if (overlap < depth) {
        depth = overlap;
        const sign = distance <= 0 ? -1 : 1;
        nx = ax * sign; nz = az * sign;
      }
    }
  } else {
    const qx = lx - Math.max(-hx, Math.min(hx, lx));
    const qz = lz - Math.max(-hz, Math.min(hz, lz));
    const distance = Math.hypot(qx, qz);
    if (distance >= body.radius) return false;
    if (distance > 0) {
      nx = qx / distance; nz = qz / distance;
      depth = body.radius - distance;
    } else if (hx - Math.abs(lx) <= hz - Math.abs(lz)) {
      nx = lx <= 0 ? -1 : 1;
      depth = hx - Math.abs(lx) + body.radius;
    } else {
      nz = lz <= 0 ? -1 : 1;
      depth = hz - Math.abs(lz) + body.radius;
    }
  }
  if (contact) {
    contact.nx = nx * cs + nz * sn;
    contact.nz = -nx * sn + nz * cs;
    contact.depth = depth;
  }
  return true;
}

// The player's car meeting something that doesn't move (a wall, a fence, a pole that stays up) as a rigid body: the
// impulse at the corner or face that touched, from its weight and its spin's lever arm, with a little bounce and the
// panels' sliding friction, so a glancing hit turns it along the wall and a hit at one corner spins it. Says the
// closing speed and the change of velocity it gave.
const wallHit = { closing: 0, dv: 0, x: 0, z: 0 };
// (`at`: something narrow it met, a pole or a trunk, { x, z }: the contact is where that stands, on the car's skin,
// not the middle of the face that met it, so a pole caught on a corner swings the car round it)
function carWallImpulse(car, sin, cos, x, z, nx, nz, mass, hw = 0.86, hl = 2.18, at = null) {
  // the point of contact: the car's corners deepest into the wall, averaged (a flat face meets it along its middle)
  let min = Infinity, sx = 0, sz = 0, n = 0;
  for (let k = 0; k < 4; k++) {
    const a = (k & 1 ? 1 : -1) * hw, b = (k & 2 ? 1 : -1) * hl;
    const ox = cos * a + sin * b, oz = -sin * a + cos * b;
    const d = ox * nx + oz * nz;
    if (d < min - 0.12) { min = d; sx = ox; sz = oz; n = 1; }
    else if (d < min + 0.12) { if (d < min) min = d; sx += ox; sz += oz; n++; }
  }
  let ax = sx / n, az = sz / n;
  if (at) {
    // the post, in the car's frame, held to its outline
    const px = at.x - x, pz = at.z - z;
    const lx = Math.max(-hw, Math.min(hw, px * cos - pz * sin)), lz = Math.max(-hl, Math.min(hl, px * sin + pz * cos));
    ax = cos * lx + sin * lz; az = -sin * lx + cos * lz;
  }
  wallHit.x = x + ax; wallHit.z = z + az;
  let vx = sin * car.speed + (car.vx || 0), vz = cos * car.speed + (car.vz || 0), w = car.angularVel || 0;
  const closing = -((vx + w * az) * nx + (vz - w * ax) * nz);
  wallHit.closing = closing; wallHit.dv = 0;
  if (closing <= 0) return wallHit;
  const invM = 1 / mass, invI = 3 * invM / (hw * hw + hl * hl);
  const rn = az * nx - ax * nz;
  const j = (1 + (closing > 1.5 ? 0.18 : 0)) * closing / (invM + rn * rn * invI);
  vx += nx * j * invM; vz += nz * j * invM; w += rn * j * invI;
  const tx = nz, tz = -nx, rt = az * tx - ax * tz;
  const slide = (vx + w * az) * tx + (vz - w * ax) * tz;
  const jt = Math.max(-j * 0.45, Math.min(j * 0.45, -slide / (invM + rt * rt * invI)));
  vx += tx * jt * invM; vz += tz * jt * invM; w += rt * jt * invI;
  car.speed = vx * sin + vz * cos;
  car.vx = vx - sin * car.speed;
  car.vz = vz - cos * car.speed;
  car.angularVel = Math.max(-6, Math.min(6, w));
  wallHit.dv = j * invM;
  return wallHit;
}

function createGoBluePlateTexture() {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 128;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#f4f6f8';
  ctx.fillRect(0, 0, 256, 128);
  ctx.fillStyle = '#17325f';
  ctx.textAlign = 'center';
  ctx.font = '800 18px Inter, Arial, sans-serif';
  ctx.fillText('MICHIGAN', 128, 26);
  ctx.font = '900 50px JetBrains Mono, monospace';
  ctx.fillText('GO BLU', 128, 84);
  ctx.font = '700 13px Inter, Arial, sans-serif';
  ctx.fillText('PURE MICHIGAN', 128, 114);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 16;
  return tex;
}

class ThirdPersonControllerManager {
  constructor(scene, colliders = []) {
    this.scene = scene;
    this.colliders = colliders;
    this._colliderCells = null; // built on first use, see nearColliders()
    this.riverScale = 1; // how fast the Huron runs against its usual flow, from the USGS gauge (river-gauge.js)
    this.activeMode = 'car'; // 'person' | 'car' | 'cyclist' | 'helicopter'

    this.keys = {
      forward: false,
      backward: false,
      left: false,
      right: false,
      up: false,
      down: false,
      lookBack: false, // held: the follow view looks behind (cameras.js)
      boost: false // held: a car's nitrous, if it has a bottle (updateCar)
    };

    this.entities = {
      person: this.createPersonEntity(),
      car: this.createCarEntity(),
      cyclist: this.createCyclistEntity(),
      helicopter: this.createHelicopterEntity(),
      kayak: this.createKayakEntity()
    };
    this.carLook = { ...OWN_CAR };
    // the player starts in their car; everything else waits empty where it stands, with nobody drawn in it
    this.entities.person.riding = 'car';
    this.entities.car.leftEmpty = false;
    this.entities.cyclist.leftEmpty = this.entities.helicopter.leftEmpty = true;

    Object.values(this.entities).forEach((ent) => {
      if (ent.mesh) {
        ent.mesh.traverse((child) => {
          if (
            child.isMesh &&
            !child.material?.isMeshBasicNodeMaterial &&
            child.material?.type !== 'MeshBasicNodeMaterial' &&
            !child.material?.transparent
          ) {
            child.castShadow = true;
            child.receiveShadow = true;
          }
        });
      }
    });

    // Lamp: whatever stands on the ground starts on it (terrain.js), not only the vehicle in use, which updates its own
    for (const key of ['person', 'car', 'cyclist']) {
      const e = this.entities[key];
      e.position.y = this.getGroundHeight(e.position.x, e.position.z, key);
      e.mesh.position.copy(e.position);
    }

    // the parachute made now, hidden, so its material is compiled with the rest at the start and not mid-fall
    this.parachute();

    this.bindKeyboard();
  }

  setCollisionListener(listener) {
    this._collisionListener = typeof listener === 'function' ? listener : null;
    this._collisionEvent ??= { a: null, b: null, kind: '', x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0, speed: 0 };
  }

  // Reuse one synchronous event; consumers must copy retained fields. Normal points from b toward a.
  reportCollision(a, b, kind, x, y, z, nx, ny, nz, speed) {
    if (!this._collisionListener || speed <= 0.5) return;
    const event = this._collisionEvent;
    event.a = a; event.b = b; event.kind = kind;
    event.x = x; event.y = y; event.z = z;
    event.nx = nx; event.ny = ny; event.nz = nz; event.speed = speed;
    this._collisionListener(event);
  }

  bindKeyboard() {
    const bindings = {
      forward: ['KeyW', 'ArrowUp'],
      backward: ['KeyS', 'ArrowDown'],
      left: ['KeyA', 'ArrowLeft'],
      right: ['KeyD', 'ArrowRight'],
      up: ['Space', 'KeyE'],
      down: ['KeyQ', 'KeyC'],
      lookBack: ['KeyX'],
      boost: ['ShiftLeft', 'ShiftRight']
    };
    const actionsByCode = new Map(Object.entries(bindings).flatMap(([action, codes]) => codes.map((code) => [code, action])));
    this._pressedCodes = new Set();
    this._keyboardKeys = {};
    this._touchKeys = {};
    this._gamepadKeys = {};

    const onKey = (e, isDown) => {
      // only the keyboard's own keys: on the Xbox every controller's stick and buttons come as made-up key presses too
      // (lamp.js), which would steer the first player from the second's controller; controllers are read as pads
      if (!e.isTrusted) return;
      // Cmd (on a Mac no keyup comes for a key let go while it's held): every key held is let go with it, so a shortcut's
      // letter can't stay down driving on its own
      if (e.key === 'Meta') {
        this._pressedCodes.clear();
        for (const a of Object.keys(this._keyboardKeys)) { this._keyboardKeys[a] = false; this._blendInput(a); }
        return;
      }
      // and a shortcut (Cmd, Ctrl or Alt with a key) presses nothing
      if (isDown && (e.metaKey || e.ctrlKey || e.altKey)) return;
      const action = actionsByCode.get(e.code);
      // nor while the full map is open over the city (main.js sets keysSuspended): the arrows and Space are the map's
      // then, and a key held from before mustn't drive on blind under it as it repeats
      if (!action || (isDown && (isTypingInField(e) || this.keysSuspended))) return;
      if (isDown) this._pressedCodes.add(e.code);
      else this._pressedCodes.delete(e.code);
      // Releasing one binding must not cancel another key held for the same action.
      this._keyboardKeys[action] = bindings[action].some((code) => this._pressedCodes.has(code));
      this._blendInput(action);
    };

    window.addEventListener('keydown', (e) => onKey(e, true));
    window.addEventListener('keyup', (e) => onKey(e, false));
    window.addEventListener('blur', () => this.resetInput());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.resetInput();
    });
  }

  _blendInput(action) {
    const keyboard = this._keyboardKeys[action] || false;
    const touch = this._touchKeys[action] || false;
    const gamepad = this._gamepadKeys[action] || false;
    const strength = Math.max(keyboard, touch, gamepad);
    // Preserve digital button values while allowing either analog source to be strongest.
    this.keys[action] = keyboard === true || touch === true || gamepad === true ? true : strength || false;
  }

  _setAnalogInput(source, action, value) {
    if (!Object.hasOwn(this.keys, action)) return;
    const strength = Number(value);
    source[action] = typeof value === 'boolean' ? value : Number.isFinite(strength) ? Math.max(0, Math.min(1, strength)) : 0;
    this._blendInput(action);
  }

  setTouchInput(action, value) {
    this._setAnalogInput(this._touchKeys, action, value);
  }

  setGamepadInput(action, value) {
    this._setAnalogInput(this._gamepadKeys, action, value);
  }

  clearTouchInput() {
    this._touchKeys = {};
    for (const action of Object.keys(this.keys)) this._blendInput(action);
  }

  clearGamepadInput() {
    this._gamepadKeys = {};
    for (const action of Object.keys(this.keys)) this._blendInput(action);
  }

  resetInput() {
    this._pressedCodes.clear();
    this._keyboardKeys = {};
    this._touchKeys = {};
    this._gamepadKeys = {};
    for (const action of Object.keys(this.keys)) this.keys[action] = false;
  }

  setMode(mode) {
    if (!this.entities[mode]) return;
    const person = this.entities.person;
    if (person.onBus && mode !== 'person') this.getOffBus(this.traffic?.leaveBus());
    // On foot from inside something: out beside it
    const ridden = mode === 'person' && person.riding ? this.entities[person.riding] : null;
    if (mode !== 'person') {
      // straight into something else (the mode keys, the bumpers): the player is in it, and what they were in is left
      // empty; their figure never stays behind on its own
      if (person.riding && person.riding !== mode && this.entities[person.riding]) this.entities[person.riding].leftEmpty = true;
      person.riding = mode;
      this.entities[mode].leftEmpty = false;
      if (person.chute) this.dropChute();
      // a fall not yet got up from ends here, or the next time on foot would carry on with it where it began
      person.fallen = null;
      if (person.rig) person.rig.ragdolling = false;
      if (person.sitting) { person.sitting = null; person.rig.placed = false; }
      if (person.swing) this.leaveSwing(false);
      this._personStanding?.clear();
    } else person.riding = null;
    const before = this.activeMode;
    this.activeMode = mode;
    if (ridden) {
      ridden.leftEmpty = true;
      this.placePersonBeside(ridden);
    }
    const active = this.entities[mode];
    if (active.mesh) active.mesh.visible = true;
    if (active.helmet) active.helmet.visible = true;
    if (mode === 'person') active._charHidden = false;
    else if (mode === 'cyclist') {
      active._riderHidden = false;
      active._posedX = NaN;
    } else if (mode === 'kayak') active._paddlerHidden = false;
    if (mode !== 'kayak' && this.entities.kayak) {
      for (const r of this.entities.kayak.ripples) r.age = 99;
      waterDisturb.wake.value.x = 0;
      this.updateRipples(this.entities.kayak, 0);
    }
    const car = this.entities.car;
    // a car left with a bike's ways by an earlier swap loses them
    if (car?.bike && this.carLook && !MOTO_SPECS[this.carLook.kind]) { car.riderMesh?.removeFromParent(); delete car.bike; delete car.quiet; delete car.riderMesh; delete car.riderPose; }
    if (mode !== 'car' && car?.carState) car.carState.value.x = car.carState.value.w = 0;
    if (car?.riderMesh) car.riderMesh.visible = mode === 'car';
    // the page's half of a change of mode (its buttons, hints and touch controls), for the changes the controller makes
    // on its own: thrown off a bike, knocked off by a car
    if (mode !== before) this.onModeChange?.(mode, before);
  }

  getActiveEntity() {
    return this.entities[this.activeMode];
  }

  teleportActiveTo(x, z, heading = Math.PI, savedAltitude = null) {
    if (this.entities.person.onBus) { this.traffic?.leaveBus(); this.getOffBus(null); }
    const ent = this.getActiveEntity();
    // (somewhere else from a train's cab: the train is left standing on its line, and the player is there in their
    // own car, as a new game starts them; a train can't go anywhere but along its line)
    if (this.activeMode === 'car' && ent.train) this.restyleCar({ ...OWN_CAR });
    this.resetInput();
    if (!Number.isFinite(heading)) heading = ent.heading;
    if (this.activeMode === 'kayak') {
      // in the Argo Cascades' channel, shallower than the river, it stays where it was put and faces as it was asked
      const inChannel = Number.isFinite(x) && Number.isFinite(z) && inCascades(x, z);
      const water = inChannel ? null : Number.isFinite(x) && Number.isFinite(z) ? nearestWater(x, z, 2500) : null;
      if (inChannel) {
        ent.position.set(x, waterLevel(x, z) ?? ent.position.y, z);
        ent.heading = heading;
      } else if (water) {
        ent.position.set(water.x, waterLevel(water.x, water.z) ?? ent.position.y, water.z);
        ent.heading = this.downstreamHeading(water.x, water.z, heading);
      }
      ent.ashore = null;
      ent.beached = false;
      ent.speed = ent.driftX = ent.driftZ = ent.turnVel = 0;
      ent._paddlerHidden = false;
      ent.mesh.position.copy(ent.position);
      ent.mesh.rotation.y = ent.heading;
      return { x: ent.position.x, z: ent.position.z };
    }
    const heli = this.activeMode === 'helicopter';
    const altitude = heli ? Math.max(groundHeight(x, z) + (onAirfield(x, z) ? PAVE : 0) + 0.25, Math.min(HELI_CEILING, savedAltitude ?? Math.max(92, ent.position.y))) : 0;
    // on the deck of a parking structure, the bleachers' row or the bridge it was saved on (the height a step from
    // where it was); without one, on the ground floor
    const atY = heli || savedAltitude == null ? -Infinity : savedAltitude;
    const destination = this.findTeleportPosition(x, z, heading, altitude, atY);
    if (destination) {
      ent.position.x = destination.x;
      ent.position.z = destination.z;
      ent.heading = heading;
      ent.position.y = heli ? altitude : this.getGroundHeight(destination.x, destination.z, this.activeMode, atY);
    }
    ent.speed = 0;
    ent.airborne = false; ent.vy = 0; ent.tumble = null;
    if (this.activeMode === 'person') {
      ent.verticalVel = 0;
      ent.jumping = false;
      ent.jumpPrep = 0;
      ent.prevX = ent.position.x;
      ent.prevZ = ent.position.z;
      if (ent.shadow) {
        ent.shadow.position.y = 0.02;
        ent.shadow.scale.set(1, 1, 1);
      }
      ent._charHidden = false;
      if (ent.mesh) ent.mesh.visible = true;
      ent.fallen = null;
      if (ent.chute) this.dropChute();
      ent.rig.ragdolling = false;
      ent.rig.reset(ent.position.x, ent.position.z, ent.heading, personGround, this);
      ent.crowd.begin();
      ent.crowd.add(ent.rig, 0);
      ent.crowd.end();
    } else if (this.activeMode === 'car') {
      ent.prevX = ent.position.x;
      ent.prevZ = ent.position.z;
      ent.vx = ent.vz = ent.angularVel = ent.steerAngle = 0;
      ent.pitchVel = ent.rollVel = ent.heaveY = ent.heaveVel = 0;
      ent.chassisPivot.rotation.x = ent.chassisPivot.rotation.z = 0;
      ent.wheelie = ent.wheelieVel = ent.wheelieShown = 0;
      ent.chassisPivot.position.y = 0;
      ent.lastCollisionSpark = null;
      for (const wheel of ent.wheels) if (wheel.isFront) wheel.steerPivot.rotation.y = 0;
      if (ent.carState) ent.carState.value.x = ent.carState.value.w = 0;
      // (a car on a tow truck's lift comes with it, behind it where it now is: special-vehicles.js)
      if (ent.lifted) reseatLift(ent, this);
    } else if (this.activeMode === 'cyclist') {
      ent.leanAngle = ent.leanPivot.rotation.z = 0;
      ent._brakeHold = 0;
      ent._riderHidden = false;
      ent._posedX = NaN;
      if (ent.helmet) ent.helmet.visible = true;
    } else if (heli) {
      ent.verticalSpeed = ent.pitchAngle = ent.rollAngle = 0;
      ent.tiltPivot.rotation.x = ent.tiltPivot.rotation.z = 0;
      ent.tiltPivot.position.y = HELI_REST;
    }
    ent.mesh.position.copy(ent.position);
    ent.mesh.rotation.y = ent.heading;
    return { x: ent.position.x, z: ent.position.z };
  }

  // Find a fully clear arrival before moving the player. Sequential collision pushes can leave a player trapped
  // between overlapping buildings, so test whole candidate footprints instead; retain the old position if none fits.
  findTeleportPosition(x, z, heading, altitude, atY) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
    const heli = this.activeMode === 'helicopter';
    const radius = heli ? 4.5 : this.activeMode === 'person' ? 0.48 : 0.65;
    const sinH = Math.sin(heading), cosH = Math.cos(heading);
    const entity = this.getActiveEntity();
    const shape = collisionBody(this.activeMode, radius, heading, 0.1, entity);
    const reach = Math.max(shape.extX, shape.extZ);
    const margin = heli ? 6000 : 0;
    // Conservative body cylinders, including the taxi's corners, bicycle wheels and helicopter tail/rotor.
    const body = { person: [0.48, 1.9], car: [2.4, 1.9], cyclist: [1.0, 1.9], helicopter: [6.2, 3.2], kayak: [1.9, 1.2] };
    const others = Object.values(this.entities).filter(e => e !== entity).map(e => ({
      x: e.position.x, z: e.position.z, radius: body[e.type][0],
      bottom: e.position.y - (e.type === 'helicopter' ? 0.7 : 0), top: e.position.y + body[e.type][1]
    }));
    const cameraBack = Math.cos(0.09) * entity.chaseDistance;
    const cameraUp = entity.chaseHeight + Math.sin(0.09) * entity.chaseDistance * 0.85;
    const clampPoint = (px, pz) => {
      pz = Math.max(TOWN_BOUNDS.minZ + (heli ? -6000 : 30), Math.min(TOWN_BOUNDS.maxZ + (heli ? margin : 800), pz)); // (the airport's south of the edge)
      px = Math.max(TOWN_BOUNDS.minX - margin, Math.min(TOWN_BOUNDS.maxX + margin, px));
      if (!heli && onAirfield(px, pz)) return { x: px, z: pz }; // inside Ann Arbor Municipal's fence (airport.js)
      if (!heli && getTownBoundsAtZ) {
        const shore = getTownBoundsAtZ(pz);
        const west = shore.westX + 8, east = shore.eastX - 8;
        if (west > east) return null;
        px = Math.max(west, Math.min(east, px));
        if (!inTown(px, pz)) return null; // outside the city's limits: the plain land round it
      }
      return { x: px, z: pz };
    };
    const clear = (p) => {
      if (!p) return false;
      const baseY = heli ? altitude : this.getGroundHeight(p.x, p.z, this.activeMode, atY);
      // Keep other player models out of both the arrival and its default chase view. A corridor also prevents a
      // parked car between camera and character from hiding the character even when the camera itself is outside it.
      const viewTop = baseY + Math.max(body[entity.type][1], cameraUp);
      for (const other of others) {
        if (other.bottom > viewTop + 0.3 || other.top < baseY - (heli ? 0.7 : 0) - 0.3) continue;
        const dx = other.x - p.x, dz = other.z - p.z;
        const back = Math.max(0, Math.min(cameraBack, -dx * sinH - dz * cosH));
        if (Math.hypot(dx + sinH * back, dz + cosH * back) < other.radius + Math.max(body[entity.type][0], 0.5) + 0.1) return false;
      }
      for (const c of this.nearColliders(p.x, p.z, reach)) {
        if (buildingContact(c, p.x, baseY, p.z, shape)) return false;
      }
      return true;
    };
    const origin = clampPoint(x, z);
    if (clear(origin)) return origin;
    // Four-metre rings cover nearby streets and courtyards, with bounded work even for a click inside a large block.
    const cx = origin ? origin.x : Math.max(TOWN_BOUNDS.minX, Math.min(TOWN_BOUNDS.maxX, x));
    const cz = origin ? origin.z : Math.max(TOWN_BOUNDS.minZ + 30, Math.min(TOWN_BOUNDS.maxZ, z));
    for (let distance = 4; distance <= 256; distance += 4) {
      for (let i = 0; i < 32; i++) {
        const angle = i * Math.PI / 16;
        const p = clampPoint(cx + Math.cos(angle) * distance, cz + Math.sin(angle) * distance);
        if (clear(p)) return p;
      }
    }
    return null;
  }

  // =========================================================================
  // 1. PERSON (SKINNED PEDESTRIAN WITH PLANTED-FOOTSTEP IK GAIT, see pedestrians.js)
  // =========================================================================
  createPersonEntity() {
    const root = new THREE.Group();
    root.name = 'PlayerPerson';

    // One skinned person, posed in world space every frame by its rig (walk, run, turn, jump)
    const crowd = new PersonCrowd(1, { farDistance: Infinity });
    crowd.meshes.forEach((m) => this.scene.add(m));
    const rig = new PersonRig({ ...PLAYER_LOOK, armSwing: 1.0 });

    // Soft Under-Foot Contact Shadow (AO)
    const shadowGeo = new THREE.PlaneGeometry(0.85, 0.85);
    shadowGeo.rotateX(-Math.PI * 0.5);
    const pedShadow = new THREE.Mesh(shadowGeo, createContactShadowMaterial({ round: true }));
    pedShadow.position.y = 0.02;
    pedShadow.renderOrder = 998;
    root.add(pedShadow);

    this.scene.add(root);

    return {
      type: 'person',
      label: 'Pedestrian',
      mesh: root,
      shadow: pedShadow,
      crowd,
      rig,
      earbuds: makeEarbuds(this.scene, 'person'),
      position: new THREE.Vector3(-30.2, TOWN_BOUNDS.sidewalkHeight, SPAWN_Z + 12),
      prevX: -30.2,
      prevZ: SPAWN_Z + 12,
      heading: Math.PI,
      speed: 0,
      verticalVel: 0,
      jumping: false,
      jumpPrep: 0,
      cameraTargetOffset: new THREE.Vector3(0, WALK_CAMERA.y, 0),
      chaseDistance: WALK_CAMERA.d,
      chaseHeight: WALK_CAMERA.h
    };
  }

  // =========================================================================
  // 2. CAR (3D LOFTED BLACK COMPACT WAGON-SUV: ROOF RAILS, BLACK CLADDING)
  // =========================================================================
  createCarEntity(look = OWN_CAR, root = new THREE.Group(), reuseLights = null) {
    if (MOTO_SPECS[look.kind]) return this.createBikeEntity(look, root, reuseLights);
    if (MACHINES[look.kind]) return this.createMachineEntity(look, root, reuseLights);
    if (SPECIALS[look.kind]) return { ...createSpecialEntity(look, root, reuseLights, this.roadWork?.material), drive: carDrive(look.kind), nos: null, nosFlames: null };
    if (look.kind === 'semi') return this.createRigEntity(look, root, reuseLights);
    root.name = 'PlayerCar';
    const own = isOwnCar(look);

    const chassisPivot = new THREE.Group();
    root.add(chassisPivot);

    const spec = BODY_SPECS[look.kind] || BODY_SPECS.wagon;
    // (this player's own material for the kind: cars.js)
    // (and its style: the trim, metallic and wheels the car it was taken as had, cars.js)
    const taxiLoftMat = createLoftedCarMaterial(spec, look.hex, { slot: this.paintSlot ??= ++paintSlots, style: look.style || 0 });

    // 1. 3D Lofted SUV Body + Curved Windscreens + Crowned Roof + Side Mirrors + Roof Rails
    const carBodyGeo = buildCarGeometry(spec, false);
    const carBodyMesh = new THREE.Mesh(carBodyGeo, taxiLoftMat);
    carBodyMesh.castShadow = true;
    carBodyMesh.receiveShadow = true;
    chassisPivot.add(carBodyMesh);

    // 3. The Michigan license plate on the raked rear bumper, tilted to follow the fascia (Michigan issues no front plate)
    const nyPlateTex = own ? (this._goBluPlate ??= createGoBluePlateTexture()) : null;
    const nyPlateMat = own ? new THREE.MeshStandardNodeMaterial({ map: nyPlateTex, roughness: 0.28 }) : null;
    for (const front of own ? [false] : []) {
      const y = spec.plates[front ? 0 : 1];
      const plate = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.14, 0.008), nyPlateMat);
      plate.position.set(0, y, carTipZ(spec, y, front) + (front ? 0.003 : -0.003));
      plate.rotation.x = Math.atan((carTipZ(spec, y + 0.07, front) - carTipZ(spec, y - 0.07, front)) / 0.14);
      chassisPivot.add(plate);
    }

    // 3b. Brake, reverse & turn lights are lit by the taxi material from its carState uniform (see updateCar)
    const carState = taxiLoftMat.userData.carState;

    // 4. Steerable & Spinning 3D LatheGeometry Tyres + Recessed 5-Spoke Alloy Wheels
    const leftWheelGeo = buildSteerableWheelGeo(spec, -1);
    const rightWheelGeo = buildSteerableWheelGeo(spec, 1);
    const taxiWheelMat = createCarWheelMaterial({ wheelRadius: spec.wheelRadius, slot: this.paintSlot, style: look.style || 0 });

    const wheels = [];
    const wheelCoords = [
      { side: -1, z: spec.wheelZ, isFront: true },
      { side: 1, z: spec.wheelZ, isFront: true },
      { side: -1, z: -spec.wheelZ, isFront: false },
      { side: 1, z: -spec.wheelZ, isFront: false }
    ];
    for (const wc of wheelCoords) {
      const steerPivot = new THREE.Group();
      steerPivot.position.set(wc.side * spec.wheelX, spec.wheelRadius, wc.z);
      const tire = new THREE.Mesh(wc.side < 0 ? leftWheelGeo : rightWheelGeo, taxiWheelMat);
      tire.castShadow = true;
      tire.receiveShadow = true;
      steerPivot.add(tire);
      root.add(steerPivot);
      wheels.push({ steerPivot, tire, isFront: wc.isFront });
    }

    // 5. Ground contact shadow and paired headlight spotlights
    const carShadowGeo = new THREE.PlaneGeometry(2.22, 5.05);
    carShadowGeo.rotateX(-Math.PI * 0.5);
    const carShadow = new THREE.Mesh(carShadowGeo, createContactShadowMaterial());
    carShadow.position.set(0, 0.02, 0.0);
    carShadow.renderOrder = 998;
    root.add(carShadow);

    // a car taken from a parking spot keeps the lights the player's car had (so no light is added to the scene)
    const headLights = [];
    for (const side of [-1, 1]) {
      const old = reuseLights?.[side < 0 ? 0 : 1];
      const spot = old || createVehicleHeadlight();
      placeVehicleHeadlight(spot, spec, side);
      if (!old || old.parent) chassisPivot.add(spot, spot.target);
      headLights.push(spot);
    }

    // a cruiser's or the ambulance's roof light bar, dark till its siren's on (as traffic.js draws theirs): the lit
    // bar's flashing lenses (createLightbarMaterial) and the dark one on the same shape, one shown at a time
    const sirenKind = sirenOf(look);
    let lightbar = null;
    if (sirenKind) {
      const geo = buildLightbarGeometry(spec);
      geo.computeBoundingBox();
      _darkLightbarMat ??= new THREE.MeshStandardNodeMaterial({ color: 0x1a1d21, roughness: 0.2, metalness: 0.25 });
      const lit = new THREE.Mesh(geo, createLightbarMaterial(sirenKind === 'ambulance'));
      const dark = new THREE.Mesh(geo, _darkLightbarMat);
      lit.visible = false;
      lit.castShadow = dark.castShadow = true;
      chassisPivot.add(lit, dark);
      lightbar = { lit, dark, top: geo.boundingBox.max.y, z: (geo.boundingBox.min.z + geo.boundingBox.max.z) / 2 };
    }

    // a Christmas tree on its roof or antlers, in their weeks (holidays.js)
    if (look.deco) chassisPivot.add(carDecorGroup(look.kind, look.deco));
    // a bike on its roof or hitch rack (car-bikes.js)
    if (look.rack) chassisPivot.add(carBikeGroup(look.kind, look.rack, look.bike === false ? null : look.bikeHex));
    // a kayak or a canoe on its roof, or what's on its bed, taken with it parked (car-cargo.js)
    if (look.cargo && !look.rack && !look.deco) chassisPivot.add(carCargoGroup(look.kind, look.cargo, look.cargoHex));
    // a little flame from its exhausts on the nitrous, and a pop from them on the overrun (nos-flame.js)
    const nosFlames = nosOf(look) || POPS[look.kind] ? createNosFlames(spec) : null;
    if (nosFlames) chassisPivot.add(nosFlames);
    if (!root.parent) this.scene.add(root);

    const kindName = { sedan: 'Sedan', suv: 'SUV', minivan: 'Minivan', pickup: 'Pickup', van: 'Van', wagon: 'Wagon', sports: 'Sports Car', muscle: 'Muscle Car', supercar: 'Supercar', roadster: 'Roadster', coupe: 'Hot Hatch', gt: 'Grand Tourer', evsedan: 'EV Sport Sedan', evhatch: 'EV Hatch', wedgetruck: 'Wedge Truck', evsuv: 'EV SUV', evpickup: 'EV Pickup' };
    return {
      type: 'car',
      // (a cruiser says so: 'Police SUV'; the ambulance van is the ambulance)
      label: sirenKind === 'police' ? `Police ${kindName[look.kind] || 'Car'}` : sirenKind === 'ambulance' ? 'Ambulance' : kindName[look.kind] || 'Car',
      // an electric car has one fixed reduction gear: no gear or revs shown (main.js)
      gears: ELECTRIC_CARS.has(look.kind) ? false : undefined,
      // its own size against walls and other cars: the body's widest and its length bumper to bumper (cars.js)
      boxW: spec.halfWidth ? Math.max(...spec.halfWidth.map((p) => p[1])) : 0.86,
      boxL: Number.isFinite(spec.zFront - spec.zRear) ? (spec.zFront - spec.zRear) / 2 : 2.18,
      wheelRadius: spec.wheelRadius || 0.35,
      mesh: root,
      chassisPivot,
      carState,
      headLights,
      wheels,
      position: new THREE.Vector3(-19.2, 0.0, SPAWN_Z + 12),
      prevX: -19.2,
      prevZ: SPAWN_Z + 12,
      heading: Math.PI,
      speed: 0,
      vx: 0,
      vz: 0,
      angularVel: 0,
      pitchVel: 0,
      rollVel: 0,
      heaveY: 0,
      heaveVel: 0,
      lastCollisionSpark: null,
      steerAngle: 0,
      wheelSpin: 0,
      // Lamp: the chase camera up and back with the vehicle's height and length (a high-roof van or a pickup sits it
      // over the roof, as a sedan's does; a sedan, about 1.45 m tall and 4.4 m long, is the measure)
      ...(() => {
        const roof = Math.max(1.2, ...(spec.cabin?.roofY || [[0, 1.45]]).map((p) => p[1])) + Math.max(0, ...(spec.cargo?.rise || [[0, 0]]).map((p) => p[1]));
        const tall = Math.max(0, roof - 1.45), len = Number.isFinite(spec.zFront - spec.zRear) ? Math.max(0, (spec.zFront - spec.zRear) / 2 - 2.2) : 0;
        return { cameraTargetOffset: new THREE.Vector3(0, 0.96 + tall * 0.6, 0), chaseDistance: 6.9 + tall * 2.2 + len * 1.2, chaseHeight: 2.12 + tall * 1.1 };
      })(),
      drive: look.trailer ? towDrive(carDrive(look.kind), look.trailer) : carDrive(look.kind),
      // its nitrous bottle, if it has one: how much is `left` (0..1) and how far it's `on` now, eased (updateCar)
      nos: nosOf(look), nosFlames,
      // the siren this car can sound (main.js toggleSiren), its light bar, and whether it's on now
      sirenKind, lightbar, siren: false, contactShadow: carShadow,
      // a pickup towing (trailers.js): its trailer, the name of the pair, the camera back to see the trailer
      ...(look.trailer ? { trailer: this.makeTrailer(look), rig: 'pickup', label: TRAILERS[look.trailer].name, mass: CAR_HANDLING[look.kind]?.mass + TRAILERS[look.trailer].mass * 0.5,
        cameraTargetOffset: new THREE.Vector3(0, 1.4, 0), chaseDistance: 13, chaseHeight: 4.2 } : {})
    };
  }

  // A semi (trailers.js): the tractor driven as the car is, its wheels turning and the steer pair steering; the
  // trailer a body of its own behind it, pinned at the fifth wheel (makeTrailer, towTrailer)
  createRigEntity(look, root, reuseLights = null) {
    root.name = 'PlayerCar';
    const mat = rigMaterial();
    const chassisPivot = new THREE.Group();
    root.add(chassisPivot);
    const body = new THREE.Mesh(tinted(this._tractorGeo ??= tractorGeo(false), look.hex ?? 0xf3f4f5), mat);
    body.castShadow = body.receiveShadow = true;
    chassisPivot.add(body);
    const wheels = [];
    for (const w of TRACTOR_WHEELS) {
      const side = Math.sign(w.x);
      const steerPivot = new THREE.Group();
      steerPivot.position.set(w.x, TRACTOR.tyre, w.z);
      const key = `${w.dual ? 'd' : 's'}${side}`;
      const geo = (this._tractorWheels ??= {})[key] ??= tinted(wheelGeo(TRACTOR.tyre, w.dual ? 0.28 : 0.3, w.dual, side), 0xffffff);
      const tire = new THREE.Mesh(geo, mat);
      tire.castShadow = tire.receiveShadow = true;
      steerPivot.add(tire);
      root.add(steerPivot);
      wheels.push({ steerPivot, tire, isFront: !!w.front });
    }
    const shadowGeo = new THREE.PlaneGeometry(TRACTOR.halfW * 2 + 0.3, TRACTOR.halfL * 2 + 0.4);
    shadowGeo.rotateX(-Math.PI * 0.5);
    const shadow = new THREE.Mesh(shadowGeo, createContactShadowMaterial());
    shadow.position.set(0, 0.02, 0);
    shadow.renderOrder = 998;
    root.add(shadow);
    const headLights = [];
    for (const side of [-1, 1]) {
      const old = reuseLights?.[side < 0 ? 0 : 1];
      const spot = old || createVehicleHeadlight();
      placeVehicleHeadlight(spot, TRACTOR, side);
      if (!old || old.parent) chassisPivot.add(spot, spot.target);
      headLights.push(spot);
    }
    if (!root.parent) this.scene.add(root);
    return {
      type: 'car', rig: 'semi',
      label: TRAILERS[look.trailer]?.name || 'Semi',
      boxW: TRACTOR.halfW, boxL: TRACTOR.halfL, wheelRadius: TRACTOR.tyre, mass: 16000,
      mesh: root, chassisPivot, carState: null, headLights, wheels,
      position: new THREE.Vector3(-19.2, 0.0, SPAWN_Z + 12), prevX: -19.2, prevZ: SPAWN_Z + 12,
      heading: Math.PI, speed: 0, vx: 0, vz: 0, angularVel: 0, pitchVel: 0, rollVel: 0, heaveY: 0, heaveVel: 0,
      lastCollisionSpark: null, steerAngle: 0, wheelSpin: 0,
      cameraTargetOffset: new THREE.Vector3(0, 2.6, 0), chaseDistance: 15, chaseHeight: 5.2,
      drive: carDrive('semi'),
      ...(look.trailer ? { trailer: this.makeTrailer(look) } : {})
    };
  }

  // A trailer behind the player's semi or pickup: its model (the trailer's own colour), its wheels turning, and the
  // body it is to walls and cars, which traffic.js reads too (`body`). `yaw` null till it's set behind its hitch.
  makeTrailer(look) {
    const kind = TRAILERS[look.trailer] ? look.trailer : 'van', s = TRAILERS[kind], mat = rigMaterial();
    const mesh = new THREE.Group();
    mesh.name = 'PlayerTrailer';
    const thex = look.thex ?? paintFor(kind, 0);
    const body = new THREE.Mesh(tinted((this._trailerGeos ??= {})[kind] ??= TRAILER_GEO[kind](false), thex), mat);
    body.castShadow = body.receiveShadow = true;
    mesh.add(body);
    const wheels = [];
    for (const z of s.axles) {
      for (const side of [-1, 1]) {
        const x = s.dual ? side * 0.87 : side * (kind.startsWith('boat') ? 1.04 : 1.1);
        const geo = (this._trailerWheels ??= {})[`${kind}${side}`] ??= tinted(wheelGeo(s.tyre, s.dual ? 0.28 : 0.2, !!s.dual, side), 0xffffff);
        const tire = new THREE.Mesh(geo, mat);
        tire.castShadow = tire.receiveShadow = true;
        tire.position.set(x, s.tyre, z);
        mesh.add(tire);
        wheels.push(tire);
      }
    }
    const shadowGeo = new THREE.PlaneGeometry(s.halfW * 2 + 0.3, s.halfL * 2 + 0.3);
    shadowGeo.rotateX(-Math.PI * 0.5);
    const shadow = new THREE.Mesh(shadowGeo, createContactShadowMaterial());
    shadow.position.set(0, 0.02, s.mid);
    shadow.renderOrder = 998;
    mesh.add(shadow);
    this.scene.add(mesh);
    const b = { type: 'car', isTrailer: true, position: new THREE.Vector3(), heading: 0, speed: 0, vx: 0, vz: 0, angularVel: 0,
      boxW: s.halfW, boxL: s.halfL, mass: s.mass, drive: { mass: s.mass }, pitchVel: 0, rollVel: 0, heaveVel: 0, prevX: 0, prevZ: 0 };
    return { kind, spec: s, thex, mesh, wheels, yaw: Number.isFinite(look.tyaw) ? look.tyaw : null, ax: 0, az: 0, hx: 0, hz: 0, cx: 0, cz: 0,
      placed: false, spin: 0, body: b, gathered: { list: [], gx: 0, gz: 0, r: 0 } };
  }

  // The trailer, one step of the car's: pulled (or pushed) by its hitch, its axle rolling straight (towStep); folded
  // no further than its nose clears the tractor's back (`fold`, a stop that scrubs the tractor's turn and way rather
  // than a wall); then a body against walls, posts, parked cars and the road work's machines, whose push along it goes
  // through the hitch into the tractor and across it swings it about the hitch (pushTrailer)
  towTrailer(c, step, collide = true) {
    const t = c.trailer, s = t.spec, L = s.axle, h = hitchOf(c.rig);
    const sn = Math.sin(c.heading), cs = Math.cos(c.heading);
    const hx = c.position.x + sn * h, hz = c.position.z + cs * h;
    const b = t.body;
    if (!t.placed || Math.abs(hx - t.hx) + Math.abs(hz - t.hz) > 8) {
      towStraight(t, hx, hz, t.yaw ?? c.heading, L);
      t.placed = true;
      t.hx = hx; t.hz = hz;
      b.position.set(hx + Math.sin(t.yaw) * s.mid, c.position.y, hz + Math.cos(t.yaw) * s.mid);
      b.prevX = b.position.x; b.prevZ = b.position.z;
      t.cx = b.position.x; t.cz = b.position.z;
      b.heading = t.yaw; b.speed = b.vx = b.vz = b.angularVel = 0;
      t.lastSpeed = 0;
      return;
    }
    const was = t.yaw;
    towStep(t, hx, hz, L);
    const rel = wrap(t.yaw - c.heading);
    if (Math.abs(rel) > s.fold) {
      t.yaw = c.heading + Math.sign(rel) * s.fold;
      t.ax = hx - Math.sin(t.yaw) * L;
      t.az = hz - Math.cos(t.yaw) * L;
      // (the nose against the tractor's back: it won't turn further that way, and the rig scrubs along)
      const fold = Math.sign(rel), turning = -c.angularVel * fold;
      if (turning > 0) c.angularVel *= Math.exp(-14 * step);
      c.speed *= Math.exp(-1.6 * step);
      t.jammed = Math.min(1, (t.jammed || 0) + step * 4);
    } else t.jammed = Math.max(0, (t.jammed || 0) - step * 2);
    t.hx = hx; t.hz = hz;
    const tsn = Math.sin(t.yaw), tcs = Math.cos(t.yaw);
    const cx = hx + tsn * s.mid, cz = hz + tcs * s.mid;
    const vx = (cx - b.position.x) / step, vz = (cz - b.position.z) / step;
    b.prevX = b.position.x; b.prevZ = b.position.z;
    b.position.set(cx, c.position.y, cz);
    b.heading = t.yaw;
    b.speed = vx * tsn + vz * tcs;
    b.vx = vx - tsn * b.speed; b.vz = vz - tcs * b.speed;
    b.angularVel = wrap(t.yaw - was) / step;
    if (collide) {
      const g = t.gathered;
      if (Math.abs(cx - g.gx) + 14 > g.r || Math.abs(cz - g.gz) + 14 > g.r) {
        g.gx = cx; g.gz = cz; g.r = s.halfL + 30;
        g.list.length = 0;
        for (const k of this.nearColliders(cx, cz, g.r)) g.list.push(k);
      }
      const before = b.speed;
      this.resolveHorizontalCollision(b.position, 1.35, b, b, g);
      const dx = b.position.x - cx, dz = b.position.z - cz;
      if (dx || dz || b.speed !== before) this.pushTrailer(c, dx, dz, before);
    }
    t.cx = b.position.x; t.cz = b.position.z;
    t.lastSpeed = b.speed;
  }

  // The trailer pushed by (dx, dz) and its way along it changed from `before` to its body's speed now: along it, the
  // push and the change go through the hitch into the tractor (the hitch can't stretch); across it, it swings about
  // the hitch
  pushTrailer(c, dx, dz, before) {
    const t = c.trailer, s = t.spec, L = s.axle, b = t.body;
    const fx = Math.sin(t.yaw), fz = Math.cos(t.yaw);
    const along = dx * fx + dz * fz;
    c.position.x += fx * along; c.position.z += fz * along;
    t.hx += fx * along; t.hz += fz * along;
    const lx = dx - fx * along, lz = dz - fz * along, k = L / Math.max(0.5, -s.mid);
    t.ax += fx * along + lx * k; t.az += fz * along + lz * k;
    t.yaw = Math.atan2(t.hx - t.ax, t.hz - t.az);
    t.ax = t.hx - Math.sin(t.yaw) * L; t.az = t.hz - Math.cos(t.yaw) * L;
    b.position.set(t.hx + Math.sin(t.yaw) * s.mid, b.position.y, t.hz + Math.cos(t.yaw) * s.mid);
    // the tractor's way along the trailer brought to the trailer's, when the hit took it out of the trailer
    const change = b.speed - before;
    if (Math.abs(change) > 1e-3) {
      const sn = Math.sin(c.heading), cs = Math.cos(c.heading);
      let vX = sn * c.speed + c.vx, vZ = cs * c.speed + c.vz;
      const share = s.mass / (s.mass + (CAR_HANDLING[this.carLook?.kind]?.mass || 3000));
      vX += fx * change * (0.4 + 0.6 * share); vZ += fz * change * (0.4 + 0.6 * share);
      c.speed = vX * sn + vZ * cs;
      c.vx = vX - sn * c.speed; c.vz = vZ - cs * c.speed;
    }
  }

  // The trailer drawn where it is: on the ground under its middle, tilted with it, its wheels rolling as far as it went
  poseTrailer(c, dt) {
    const t = c.trailer;
    if (!t?.placed) return;
    const s = t.spec, b = t.body;
    const at = c.position.y;
    const cx = b.position.x, cz = b.position.z;
    const gy = Math.max(this.getGroundHeight(cx, cz, 'car', at + 1), at - 3);
    const front = this.getGroundHeight(t.hx, t.hz, 'car', at + 1), back = this.getGroundHeight(t.ax, t.az, 'car', at + 1);
    let pitch = Math.atan2(front - back, Math.max(1, -s.mid * 2 * 0.9)), hitchY = gy - Math.sin(pitch) * s.mid;
    // Off a jump: its coupler stays on the ball, up in the air with the car, and its axle flies on its own, up as fast
    // as the ground last threw it, falling till it lands
    const dt2 = Math.min(0.05, dt || 0);
    if (!Number.isFinite(t.axleY) || Math.abs(t.axleY - back) > 40 || Math.hypot(t.ax - (t.lastAx ?? t.ax), t.az - (t.lastAz ?? t.az)) > 8) { t.axleY = back; t.axleVy = 0; t.flying = 0; }
    t.lastAx = t.ax; t.lastAz = t.az;
    if (dt2 > 0) {
      const next = t.axleY + t.axleVy * dt2 - 4.9 * dt2 * dt2;
      if (next <= back || (!c.airborne && !(t.axleUp > 0) && next - back < 0.2)) {
        const vy = (back - t.axleY) / dt2;
        // (a hard landing settles; the climb of a ramp is kept to leave it by)
        if (t.axleUp > 0.3 && t.axleVy < -3) rumble(0, 0.4, 0.5, 0.12);
        t.axleVy = t.axleUp > 0 ? 0 : Math.max(-9, Math.min(9, vy));
        t.axleY = back;
        t.axleUp = 0;
      } else {
        t.axleVy -= 9.8 * dt2;
        t.axleY = next;
        t.axleUp = next - back;
      }
    }
    const up = c.airborne || t.axleUp > 0;
    t.flying = up ? 1 : Math.max(0, (t.flying || 0) - dt2 * 5);
    if (t.flying > 0) {
      // (the car's ball, where its body is pitched to)
      const ball = c.airborne ? c.position.y + Math.sin(c.airPitch || 0) * hitchOf(c.rig) : front;
      const p = Math.max(-0.7, Math.min(0.7, Math.atan2(ball - t.axleY, s.axle)));
      pitch += (p - pitch) * t.flying;
      hitchY += (ball - hitchY) * t.flying;
    }
    t.mesh.position.set(t.hx, hitchY, t.hz);
    t.mesh.rotation.set(-pitch, t.yaw, 0, 'YXZ');
    const rolled = (b.position.x - (t.wx ?? b.position.x)) * Math.sin(t.yaw) + (b.position.z - (t.wz ?? b.position.z)) * Math.cos(t.yaw);
    t.wx = b.position.x; t.wz = b.position.z;
    t.spin = (t.spin + Math.max(-0.48, Math.min(0.48, rolled / s.tyre))) % (Math.PI * 2);
    for (const w of t.wheels) w.rotation.x = t.spin;
    b.position.y = gy + (t.flying > 0 ? Math.max(0, hitchY + Math.sin(pitch) * s.mid - gy) : 0);
    // (its own matrices, forced: the city's are frozen once built, main.js, and this group isn't one the frame updates)
    t.mesh.updateMatrixWorld(true);
  }
  // A baggage tug's carts behind it (airport.js GROUND): each pinned at the hitch ahead of it as a trailer is
  // (trailers.js towStep), on the ground under its middle, its wheels rolling as far as it went. They're the tug's
  // root's children, so they come and go with it, posed in the world and put into its frame as it's drawn. Set straight
  // behind it again after a jump (a reload, a teleport), or at the headings `cartsFrom` once it's taken where it was
  // left with them turned
  poseCarts(c) {
    const carts = c.carts, C = GROUND.cart, root = c.mesh;
    let hx = c.position.x + Math.sin(c.heading) * GROUND.tug.hitch, hz = c.position.z + Math.cos(c.heading) * GROUND.tug.hitch;
    const from = c.cartsFrom, at = c._cartsAt ??= { hx: NaN, hz: NaN };
    const reset = from || !(Math.hypot(hx - at.hx, hz - at.hz) < 6);
    at.hx = hx; at.hz = hz;
    c.cartsFrom = null;
    root.updateMatrix();
    const inv = (this._cartInv ??= new THREE.Matrix4()).copy(root.matrix).invert();
    const m = this._cartM ??= new THREE.Matrix4(), q = this._cartQ ??= new THREE.Quaternion(), p = this._cartP ??= new THREE.Vector3();
    const one = this._cartOne ??= new THREE.Vector3(1, 1, 1), up = this._cartUp ??= new THREE.Vector3(0, 1, 0);
    for (const [k, t] of carts.entries()) {
      const ax = t.ax, az = t.az;
      if (reset) towStraight(t, hx, hz, Number.isFinite(from?.[k]) ? from[k] : k ? carts[k - 1].yaw : c.heading, C.axle);
      else towStep(t, hx, hz, C.axle);
      const sn = Math.sin(t.yaw), cs = Math.cos(t.yaw);
      const rolled = reset ? 0 : (t.ax - ax) * sn + (t.az - az) * cs;
      t.spin = (t.spin + Math.max(-0.48, Math.min(0.48, rolled / C.tyre))) % (Math.PI * 2);
      for (const w of t.tires) w.rotation.x = t.spin;
      const gy = this.getGroundHeight(hx - sn * C.gap / 2, hz - cs * C.gap / 2, 'car', c.position.y + 1);
      m.compose(p.set(hx, gy, hz), q.setFromAxisAngle(up, t.yaw), one).premultiply(inv);
      m.decompose(t.group.position, t.group.quaternion, t.group.scale);
      hx -= sn * C.gap; hz -= cs * C.gap;
    }
  }
  // The boat on the player's trailer, when it's far enough in the water to float off it: where (trailers.js boatOff)
  ownBoatAfloat() {
    const t = this.entities.car.trailer;
    return t?.placed && t.kind === 'boat' ? boatOff(t.hx, t.hz, t.yaw) : null;
  }
  // The player's boat trailer with its boat on it or without it, just where it is
  // (`hex`: the stripe of the boat put on it)
  setTrailerBoat(on, hex = null) {
    const c = this.entities.car, old = c.trailer;
    if (!old || !old.kind.startsWith('boat')) return;
    const thex = hex ?? old.thex;
    const look = { ...this.carLook, trailer: on ? 'boat' : 'boattrailer', thex };
    this.dropTrailer(c);
    const t = c.trailer = this.makeTrailer(look);
    for (const k of ['yaw', 'ax', 'az', 'hx', 'hz', 'cx', 'cz', 'placed', 'spin', 'wx', 'wz', 'axleY', 'axleVy', 'axleUp', 'flying', 'lastAx', 'lastAz']) t[k] = old[k];
    t.body.position.copy(old.body.position);
    t.body.heading = t.yaw;
    t.body.prevX = old.body.prevX; t.body.prevZ = old.body.prevZ;
    c.drive = towDrive(carDrive(look.kind), look.trailer);
    c.mass = CAR_HANDLING[look.kind]?.mass + TRAILERS[look.trailer].mass * 0.5;
    c.label = TRAILERS[look.trailer].name;
    this.carLook = { ...this.carLook, trailer: look.trailer, thex };
    if (t.placed) this.poseTrailer(c, 0);
  }
  // The empty boat trailer in the water the player's motorboat is over, to load it on: 'own', or one left (trailers.js)
  trailerToLoad() {
    const k = this.entities.kayak, t = this.entities.car.trailer;
    if (k.boat !== 'motorboat') return null;
    if (t?.placed && t.kind === 'boattrailer' && bunksNear(t.hx, t.hz, t.yaw, k.position.x, k.position.z, 4.5)) return 'own';
    return this.truckRigs?.emptyTrailer(k.position.x, k.position.z, 4.5) || null;
  }
  // (a trailer the player has no more: its mesh out of the scene)
  dropTrailer(c) {
    c.trailer?.mesh.removeFromParent();
  }

  // The player's car's lights and siren on or off (only a cruiser or the ambulance has them)
  setSiren(on) {
    const car = this.entities.car;
    car.siren = Boolean(on && car.sirenKind);
    if (car.lightbar) {
      car.lightbar.lit.visible = car.siren;
      car.lightbar.dark.visible = !car.siren;
    }
    return car.siren;
  }

  // A motorcycle taken from traffic or a parking spot rides as the car does (the same entity, mode and keys); its body
  // and rider lean in the chassis pivot, the front wheel steers and both spin (motorcycles.js)
  createBikeEntity(look, root, reuseLights = null) {
    root.name = 'PlayerCar';
    const spec = MOTO_SPECS[look.kind];
    const chassisPivot = new THREE.Group();
    root.add(chassisPivot);
    const mat = this.motoMaterial(look.hex);
    // (each kind's shapes built once and kept: a second take of the same kind builds nothing)
    const shape = (key, make) => BIKE_SHAPES.get(key) ?? BIKE_SHAPES.set(key, make()).get(key);
    const body = new THREE.Mesh(shape(look.kind, () => buildMotoGeometry(spec, true, false)), mat);
    body.castShadow = body.receiveShadow = true;
    chassisPivot.add(body);
    // the player rides it themselves (their person posed on it, poseCharacters), in a helmet the bike's colour; it
    // shows only while they're on it
    const helmet = HELMET_OF[look.kind];
    const riderMesh = helmet ? new THREE.Mesh(shape(`helmet:${helmet}`, () => buildHelmetGeometry(helmet)), mat) : new THREE.Group();
    riderMesh.castShadow = true;
    riderMesh.visible = false;
    this.scene.add(riderMesh);
    const wheels = [];
    for (const front of [true, false]) {
      const steerPivot = new THREE.Group();
      // (a hoverboard's two wheels are side by side, neither steering)
      steerPivot.position.set(spec.side ? (front ? 1 : -1) * spec.side : 0, front ? spec.rf : spec.rr, (front ? 1 : -1) * spec.wb / 2);
      const tire = new THREE.Mesh(shape(`${look.kind}:${front ? 'front' : 'rear'}`, () => buildMotoWheel(spec, front)), mat);
      tire.castShadow = tire.receiveShadow = true;
      steerPivot.add(tire);
      chassisPivot.add(steerPivot);
      wheels.push({ steerPivot, tire, isFront: front && !spec.side });
    }
    const shadowGeo = new THREE.PlaneGeometry(0.8, spec.wb + 0.9);
    shadowGeo.rotateX(-Math.PI * 0.5);
    const shadow = new THREE.Mesh(shadowGeo, createContactShadowMaterial());
    shadow.position.set(0, 0.02, 0);
    shadow.renderOrder = 998;
    root.add(shadow);
    // one lamp; the second of the pair the car had stays dark beside it
    const headLights = [];
    for (const side of [-1, 1]) {
      const old = reuseLights?.[side < 0 ? 0 : 1];
      const spot = old || createVehicleHeadlight();
      placeVehicleHeadlight(spot, spec, side);
      if (side > 0) spot.intensity = 0;
      if (!old || old.parent) chassisPivot.add(spot, spot.target);
      headLights.push(spot);
    }
    const nosFlames = (nosOf(look) || POPS[look.kind]) && BIKE_NOS_TIPS[look.kind] ? createNosFlames(spec, { tips: BIKE_NOS_TIPS[look.kind], scale: 0.75 }) : null;
    if (nosFlames) chassisPivot.add(nosFlames);
    if (!root.parent) this.scene.add(root);
    const names = { sportbike: 'Sport Bike', cruiser: 'Cruiser', scooter: 'Scooter', touring: 'Touring Bike', adventure: 'Adventure Bike',
      bicycle: 'Bicycle', ebike: 'E-Bike', escooter: 'E-Scooter', hoverboard: 'Hoverboard' };
    return {
      type: 'car',
      bike: true,
      // pedals, a battery and a motor in a wheel hub: no gearbox and no revs to read
      gears: !['bicycle', 'ebike', 'escooter', 'hoverboard'].includes(look.kind),
      quiet: !!spec.quiet,
      label: names[look.kind],
      // its own size against walls and cars, as traffic's two-wheelers have it (motorcycles.js), and its wheels'
      boxW: spec.halfWidth, boxL: spec.halfL, wheelRadius: spec.rr,
      mesh: root, chassisPivot, riderMesh, riderPose: motoRiderPose(look.kind), carState: mat.userData.carState, headLights, wheels,
      position: new THREE.Vector3(-19.2, 0.0, SPAWN_Z + 12), prevX: -19.2, prevZ: SPAWN_Z + 12,
      heading: Math.PI, speed: 0, vx: 0, vz: 0, angularVel: 0, pitchVel: 0, rollVel: 0, heaveY: 0, heaveVel: 0,
      lastCollisionSpark: null, steerAngle: 0, wheelSpin: 0,
      // its nitrous, the sport bike's and the adventure bike's, and the flame from its can (nos-flame.js)
      nos: nosOf(look), nosFlames,
      cameraTargetOffset: new THREE.Vector3(0, 0.9, 0),
      chaseDistance: 4.8,
      chaseHeight: 1.7,
      drive: carDrive(look.kind)
    };
  }

  // A two-wheeler's paint: one material for the player, its paint set as it changes when motorcycles.js gives it as a
  // uniform (userData.paint), so a new bike builds no new shader; else one kept for each color, so a color seen before
  // needs none either
  motoMaterial(hex) {
    const one = this._motoMat;
    if (one?.userData.paint) {
      one.userData.paint.value.setHex(hex);
      return one;
    }
    const kept = (this._motoMats ??= new Map());
    let mat = kept.get(hex);
    if (!mat) kept.set(hex, (mat = createMotoMaterial(hex)));
    this._motoMat = mat;
    mat.userData.paint?.value.setHex(hex);
    return mat;
  }

  // A dump truck or an excavator from the road work, driven as the car is: the same model as the ones at the digs, in
  // their worn, muddy material; the truck's wheels turn and its front pair steers, the excavator crawls on its tracks.
  // And the airport's: its airstairs, its fuel truck and a baggage tug, whose carts follow it (poseCarts)
  createMachineEntity(look, root, reuseLights = null) {
    root.name = 'PlayerCar';
    const truck = look.kind === 'dumptruck';
    const mat = this.roadWork?.material || new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.7 });
    const chassisPivot = new THREE.Group();
    root.add(chassisPivot);
    const stairs = look.kind === 'stairtruck', fuel = look.kind === 'fueltruck', tug = look.kind === 'tug';
    const wheels = [], carts = [];
    if (stairs) chassisPivot.add(buildStairTruck());
    else if (fuel || tug) {
      // (its wheels on the root, as a car's are, the front pair steering; a tug's carts there too, posed in the world)
      const made = buildGroundVehicle(look.kind);
      chassisPivot.add(made.body);
      for (const w of made.wheels) {
        root.add(w.pivot);
        wheels.push({ steerPivot: w.pivot, tire: w.tire, isFront: w.front });
      }
      for (const c of made.carts) {
        root.add(c.group);
        carts.push({ group: c.group, tires: c.tires, yaw: 0, ax: 0, az: 0, spin: 0 });
      }
    } else {
      const body = new THREE.Mesh(truck ? (this._truckGeo ??= dumpTruckGeo(false)) : (this._excavatorGeo ??= excavatorGeo()), mat);
      body.castShadow = body.receiveShadow = true;
      chassisPivot.add(body);
    }
    if (truck) {
      for (const w of TRUCK_WHEELS) {
        const side = Math.sign(w.x);
        const steerPivot = new THREE.Group();
        steerPivot.position.set(w.x, 0.54, w.z);
        const key = `_truckWheel${w.front ? 'F' : 'R'}${side}`;
        const tire = new THREE.Mesh(this[key] ??= truckWheelGeo(!!w.front, side), mat);
        tire.castShadow = tire.receiveShadow = true;
        steerPivot.add(tire);
        root.add(steerPivot);
        wheels.push({ steerPivot, tire, isFront: !!w.front });
      }
    }
    const [hw, hl] = MACHINE_BOX[look.kind];
    const shadowGeo = new THREE.PlaneGeometry(hw * 2 + 0.3, hl * 2 + 0.4);
    shadowGeo.rotateX(-Math.PI * 0.5);
    const shadow = new THREE.Mesh(shadowGeo, createContactShadowMaterial());
    shadow.position.set(0, 0.02, truck ? -0.1 : stairs ? 0.3 : 0);
    shadow.renderOrder = 998;
    root.add(shadow);
    // the truck's headlamps in its fenders; the excavator's work lamps on its house
    const lamp = truck ? { headlight: [0.98, 1.42], zFront: 4.36 } : stairs ? { headlight: [0.82, 1.12], zFront: 5.56 }
      : fuel ? { headlight: [0.86, 1.2], zFront: 4.34 } : tug ? { headlight: [0.5, 1.1], zFront: 1.47 } : { headlight: [0.7, 2.2], zFront: 0.75 };
    const headLights = [];
    for (const side of [-1, 1]) {
      const old = reuseLights?.[side < 0 ? 0 : 1];
      const spot = old || createVehicleHeadlight();
      placeVehicleHeadlight(spot, lamp, side);
      if (!old || old.parent) chassisPivot.add(spot, spot.target);
      headLights.push(spot);
    }
    if (!root.parent) this.scene.add(root);
    return {
      type: 'car',
      machine: look.kind,
      boxW: hw, boxL: hl, wheelRadius: GROUND[look.kind]?.tyre ?? 0.54,
      label: MACHINES[look.kind],
      ...(carts.length ? { carts } : {}),
      gears: look.kind !== 'excavator', // it crawls on tracks
      mesh: root, chassisPivot, carState: null, headLights, wheels,
      position: new THREE.Vector3(-19.2, 0.0, SPAWN_Z + 12), prevX: -19.2, prevZ: SPAWN_Z + 12,
      heading: Math.PI, speed: 0, vx: 0, vz: 0, angularVel: 0, pitchVel: 0, rollVel: 0, heaveY: 0, heaveVel: 0,
      lastCollisionSpark: null, steerAngle: 0, wheelSpin: 0,
      cameraTargetOffset: new THREE.Vector3(0, truck || fuel ? 2.4 : stairs ? 3.2 : tug ? 1.4 : 2.6, 0),
      chaseDistance: truck || fuel ? 14 : stairs ? 15 : tug ? 13 : 12,
      chaseHeight: truck || fuel ? 4.6 : stairs ? 5.4 : tug ? 4.2 : 5,
      drive: carDrive(look.kind)
    };
  }

  // =========================================================================
  // 3. CYCLIST (3D LOFTED RIDER + ROAD/CITI BICYCLE)
  // =========================================================================
  createCyclistEntity() {
    const root = new THREE.Group();
    root.name = 'PlayerCyclist';

    const leanPivot = new THREE.Group();
    root.add(leanPivot);

    const frameMat = createCarPaintMaterial(0x0078e8);
    const tireMat = new THREE.MeshStandardNodeMaterial({
      color: 0x181a1e,
      roughness: 0.60
    });
    const chromeMat = new THREE.MeshStandardNodeMaterial({
      color: 0xe0e8f0,
      roughness: 0.16,
      metalness: 0.78
    });
    const shortsMat = new THREE.MeshStandardNodeMaterial({
      color: 0x1c2028,
      roughness: 0.55
    });
    const helmetMat = new THREE.MeshStandardNodeMaterial({
      color: 0xf4f7fb,
      emissive: 0x181c22,
      roughness: 0.22,
      metalness: 0.25
    });

    const wheelTorusGeo = new THREE.TorusGeometry(0.35, 0.038, 12, 24);
    wheelTorusGeo.rotateY(Math.PI * 0.5);
    const rimTorusGeo = new THREE.TorusGeometry(0.31, 0.018, 8, 24);
    rimTorusGeo.rotateY(Math.PI * 0.5);

    const frontWheel = new THREE.Mesh(wheelTorusGeo, tireMat);
    frontWheel.add(new THREE.Mesh(rimTorusGeo, chromeMat));
    frontWheel.position.set(0, 0.38, 0.58);
    leanPivot.add(frontWheel);

    const rearWheel = new THREE.Mesh(wheelTorusGeo, tireMat);
    rearWheel.add(new THREE.Mesh(rimTorusGeo, chromeMat));
    rearWheel.position.set(0, 0.38, -0.58);
    leanPivot.add(rearWheel);

    // Rear red LED safety strobe on seatpost
    const tailLed = new THREE.Mesh(
      new THREE.SphereGeometry(0.032, 8, 8),
      new THREE.MeshBasicNodeMaterial({ color: 0xff1e26 })
    );
    tailLed.position.set(0, 0.86, -0.32);
    leanPivot.add(tailLed);

    // the frame's three tubes as one mesh, and the fork and bars as another (fewer draws for the bike every frame)
    const frame = new THREE.Mesh(mergeGeometries([
      new THREE.CylinderGeometry(0.022, 0.022, 0.72, 10).rotateX(Math.PI * 0.46).translate(0, 0.78, 0.04), // top tube
      new THREE.CylinderGeometry(0.026, 0.026, 0.78, 10).rotateX(Math.PI * 0.28).translate(0, 0.58, 0.16), // down tube
      new THREE.CylinderGeometry(0.022, 0.022, 0.64, 10).rotateX(-0.22).translate(0, 0.66, -0.22) // seat tube
    ]), frameMat);
    leanPivot.add(frame);

    const saddle = new THREE.Mesh(new THREE.CapsuleGeometry(0.045, 0.16, 8, 10), shortsMat);
    saddle.rotation.x = Math.PI * 0.5;
    saddle.scale.set(1.15, 1.0, 0.55);
    saddle.position.set(0, 0.96, -0.28);
    leanPivot.add(saddle);

    const forkAndBars = new THREE.Mesh(mergeGeometries([
      new THREE.CylinderGeometry(0.02, 0.016, 0.68, 10).rotateX(-0.24).translate(0, 0.68, 0.48), // fork
      new THREE.CylinderGeometry(0.018, 0.018, 0.48, 10).rotateZ(Math.PI * 0.5).translate(0, 0.98, 0.40) // handlebar
    ]), chromeMat);
    leanPivot.add(forkAndBars);

    // Pedal cranks at the bottom bracket (they turn with the pedal phase, the pedals stay level)
    const bikeFrame = {
      seat: new THREE.Vector3(0, 0.98, -0.28),
      bars: new THREE.Vector3(0, 0.98, 0.4),
      gripHalf: 0.22,
      bracket: new THREE.Vector3(0, 0.34, -0.145),
      crankLength: 0.17
    };
    const crankPivot = new THREE.Group();
    crankPivot.position.copy(bikeFrame.bracket);
    const crankGeo = new THREE.BoxGeometry(0.016, bikeFrame.crankLength, 0.03).translate(0, -bikeFrame.crankLength / 2, 0);
    const pedalGeo = new THREE.BoxGeometry(0.09, 0.018, 0.07);
    const pedals = [];
    for (const side of [1, -1]) {
      const arm = new THREE.Group();
      arm.rotation.x = side > 0 ? 0 : Math.PI;
      const crank = new THREE.Mesh(crankGeo, chromeMat);
      crank.position.x = side * 0.065;
      const pedal = new THREE.Mesh(pedalGeo, tireMat);
      pedal.position.set(side * 0.1, -bikeFrame.crankLength, 0);
      arm.add(crank, pedal);
      crankPivot.add(arm);
      pedals.push(pedal);
    }
    leanPivot.add(crankPivot);

    // Skinned rider (see pedestrians.js), posed every frame with its hands on the grips and feet on the pedals; the
    // helmet rides on its head
    const riderCrowd = new PersonCrowd(1, { farDistance: Infinity });
    riderCrowd.meshes.forEach((m) => this.scene.add(m));
    const riderRig = new PersonRig(PLAYER_LOOK); // the player themselves, as dressed on foot
    const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.125, 14, 12), helmetMat);
    helmet.scale.set(0.95, 0.68, 1.28);
    this.scene.add(helmet);

    const bikeShadowGeo = new THREE.PlaneGeometry(0.85, 2.25);
    bikeShadowGeo.rotateX(-Math.PI * 0.5);
    const bikeShadow = new THREE.Mesh(bikeShadowGeo, createContactShadowMaterial());
    bikeShadow.position.set(0, 0.02, 0.0);
    bikeShadow.renderOrder = 998;
    root.add(bikeShadow);

    const headLight = new THREE.SpotLight(0xf2f7ff, 0, 20, 0.34, 0.76, 1.25);
    headLight.position.set(0, 1.32, 0.62);
    headLight.target.position.set(0, 0.0, 7.6);
    leanPivot.add(headLight, headLight.target);

    this.scene.add(root);

    return {
      type: 'cyclist',
      label: 'Cyclist',
      mesh: root,
      leanPivot,
      frontWheel,
      rearWheel,
      crankPivot,
      pedals,
      bikeFrame,
      riderCrowd,
      riderRig,
      helmet,
      earbuds: makeEarbuds(this.scene, 'cyclist'),
      headLight,
      position: new THREE.Vector3(-18.2, 0.0, SPAWN_Z - 8),
      heading: Math.PI,
      speed: 0,
      leanAngle: 0,
      pedalPhase: 0,
      cameraTargetOffset: new THREE.Vector3(0, 1.35, 0),
      chaseDistance: 4.8,
      chaseHeight: 2.05
    };
  }

  // =========================================================================
  // 4. HELICOPTER (3D LOFTED SIGHTSEEING TWIN-TURBINE CHOPPER)
  // =========================================================================
  createHelicopterEntity() {
    const root = new THREE.Group();
    root.name = 'PlayerHelicopter';

    const tiltPivot = new THREE.Group();
    tiltPivot.position.y = HELI_REST;
    root.add(tiltPivot);

    const heliLoftMat = createLoftedHelicopterMaterial();

    // 1. 3D Lofted Monocoque Fuselage + Tailboom + Twin-Turbine Cowling + Swept Fin + Stabilizers + Tubular Skids
    const heliBodyGeo = buildHelicopterBodyGeometry();
    const heliBodyMesh = new THREE.Mesh(heliBodyGeo, heliLoftMat);
    heliBodyMesh.castShadow = true;
    heliBodyMesh.receiveShadow = true;
    tiltPivot.add(heliBodyMesh);

    // 2. 4-Blade Main Rotor Assembly with Swashplate, Hub Dome & Yellow Safety Blade Tips
    const mainRotorPivot = new THREE.Group();
    mainRotorPivot.position.set(0, 2.66, -0.35);
    const mainRotorGeo = buildHelicopterMainRotorGeometry(false);
    const mainRotorMesh = new THREE.Mesh(mainRotorGeo, heliLoftMat);
    mainRotorMesh.castShadow = true;
    mainRotorPivot.add(mainRotorMesh);

    // its blades a disc, blurred as a camera sees them spinning (helicopter.js createRotorDisc)
    const mainRotorDisc = createRotorDisc(MAIN_ROTOR);
    mainRotorPivot.add(mainRotorDisc.mesh);
    tiltPivot.add(mainRotorPivot);

    // 3. 4-Blade Tail Rotor Assembly on Swept Vertical Fin
    const tailRotorPivot = new THREE.Group();
    tailRotorPivot.position.set(0.18, 2.02, -5.62);
    const tailRotorGeo = buildHelicopterTailRotorGeometry(false);
    const tailRotorMesh = new THREE.Mesh(tailRotorGeo, heliLoftMat);
    tailRotorPivot.add(tailRotorMesh);
    const tailRotorDisc = createRotorDisc(TAIL_ROTOR);
    tailRotorDisc.mesh.rotation.z = -Math.PI / 2; // (the disc turns about its +y, the tail rotor about +x)
    tailRotorPivot.add(tailRotorDisc.mesh);
    tiltPivot.add(tailRotorPivot);

    // 4. FAA Port (Red), Starboard (Green) & Anti-Collision Fin Beacon (Red) Navigation Strobes, as one mesh in their
    // own colors (one draw)
    const lamp = (r, hex, x, y, z) => {
      const g = new THREE.SphereGeometry(r, 8, 8).translate(x, y, z);
      const c = new THREE.Color(hex), n = g.attributes.position.count;
      g.setAttribute('color', new THREE.Float32BufferAttribute(Array.from({ length: n * 3 }, (_, i) => [c.r, c.g, c.b][i % 3]), 3));
      return g;
    };
    const navLights = new THREE.Mesh(mergeGeometries([
      lamp(0.036, 0xff2b2b, 1.09, 1.54, -4.35), // port: the left looking forward (the nose is +z, so +x)
      lamp(0.036, 0x22ff66, -1.09, 1.54, -4.35),
      lamp(0.042, 0xff3b2b, 0, 2.84, -6.04)
    ]), new THREE.MeshBasicNodeMaterial({ vertexColors: true }));
    tiltPivot.add(navLights);

    this.scene.add(root);

    return {
      type: 'helicopter',
      label: 'Helicopter',
      mesh: root,
      tiltPivot,
      mainRotorPivot,
      tailRotorPivot,
      mainRotorDisc,
      tailRotorDisc,
      rotorSpin: 0,
      position: new THREE.Vector3(-140, 96, SPAWN_Z + 80),
      heading: 2.6,
      speed: 0,
      verticalSpeed: 0,
      pitchAngle: 0,
      rollAngle: 0,
      cameraTargetOffset: new THREE.Vector3(0, 1.55, 0),
      chaseDistance: 11.4,
      chaseHeight: 3.3
    };
  }

  // Every kind of car this player might take, each as a body and a wheel in its material, made one at a time for main.js
  // to compile while the city is played, so getting into one later builds and compiles no shader then
  *carsToPrepare() {
    for (const [kind, spec] of Object.entries(BODY_SPECS)) {
      // (no taxi: Ann Arbor's traffic and parking have none to take)
      if (kind === this.carLook?.kind || kind === 'taxi') continue;
      const mat = createLoftedCarMaterial(spec, 0x808080, { slot: this.paintSlot ??= ++paintSlots });
      const group = new THREE.Group();
      group.add(new THREE.Mesh(buildCarGeometry(spec, false), mat));
      group.add(new THREE.Mesh(buildSteerableWheelGeo(spec, 1), createCarWheelMaterial({ wheelRadius: spec.wheelRadius, slot: this.paintSlot })));
      group.updateMatrixWorld(true);
      yield group;
    }
    // and a two-wheeler's body in this player's bike material (motoMaterial), which every bike then shares
    // (the one already in use, if the player rides a bike now, keeps its paint)
    const mat = this._motoMat?.userData.paint ? this._motoMat : this.motoMaterial(0x808080);
    const bike = new THREE.Mesh(buildMotoGeometry(MOTO_SPECS.sportbike, true, false), mat);
    bike.updateMatrixWorld(true);
    yield bike;
    // and the snowplow's and the tow truck's strobes lit (special-vehicles.js)
    yield* specialsToPrepare();
  }

  // The player's car becomes another (a parked car they got into): its body, paint and lights made again on the same root
  restyleCar(look) {
    const car = this.entities.car;
    if (look?.kind) look = { ...look, kind: kindNow(look.kind) }; // (a look saved under a kind's old name)
    if (!look || !(BODY_SPECS[look.kind] || MOTO_SPECS[look.kind] || MACHINES[look.kind] || SPECIALS[look.kind] || look.kind === 'semi')) return;
    // a fast car taken for the first time has a bottle or not, and keeps it (carLook.nos)
    if (NOS_KINDS.has(look.kind) && look.nos === undefined) look = { ...look, nos: isOwnCar(look) || Math.random() < 1 / 3 };
    // (a train they had is left where it stands: railways.js)
    if (car.train) this.leaveTrain();
    const root = car.mesh;
    const lights = car.headLights;
    this.stripCar(car);
    const fresh = this.createCarEntity(look, root, lights);
    const { position, heading } = car;
    Object.assign(car, { nos: null, nosFlames: null }, fresh, { position, heading, prevX: position.x, prevZ: position.z, airborne: false, vy: 0, flightTime: 0, coasting: false, tumble: null });
    root.traverse((child) => {
      if (child.isMesh && !child.material?.transparent && !child.material?.isMeshBasicNodeMaterial) {
        child.castShadow = true;
        child.receiveShadow = true;
      }
    });
    this.carLook = { kind: look.kind, hex: look.hex, style: look.style ?? 0, ...(look.deco ? { deco: look.deco } : {}), ...(look.rack ? { rack: look.rack, bikeHex: look.bikeHex, bike: look.bike !== false } : {}), ...(look.cargo && !look.rack && !look.deco ? { cargo: look.cargo, cargoHex: look.cargoHex } : {}), ...(look.trailer ? { trailer: look.trailer, thex: car.trailer?.thex } : {}), ...(NOS_KINDS.has(look.kind) ? { nos: !!look.nos } : {}) };
    root.position.copy(position);
    root.rotation.y = heading;
    root.updateMatrixWorld(true);
  }

  // The car's body taken off its root, and what went only with that kind of vehicle forgotten (restyleCar, boardTrain)
  stripCar(car) {
    const root = car.mesh;
    for (const spot of car.headLights || []) { spot.removeFromParent(); spot.target.removeFromParent(); }
    for (const child of [...root.children]) root.remove(child);
    // what only a bike has goes with it, so a car after a bike neither leans like one nor throws its driver
    car.riderMesh?.removeFromParent();
    // (and a trailer only behind what's towing it)
    this.dropTrailer(car);
    delete car.trailer; delete car.rig; delete car.mass;
    // (and a car always shows its gear and revs, whatever had none before it)
    delete car.bike; delete car.quiet; delete car.riderMesh; delete car.riderPose; delete car.machine; delete car.boxW; delete car.boxL; delete car.gears;
    delete car.carts; delete car.cartsFrom; delete car._cartsAt; // (a tug's carts: poseCarts)
    // (and what's only a special vehicle's: special-vehicles.js)
    car.lifted?.mesh.removeFromParent();
    for (const k of ['special', 'lifted', 'lift', 'liftUp', 'corners', 'allTerrain', 'tumbleK', '_wasAir', '_airSpeed', 'busState']) delete car[k];
    // (and the last one's burnout, wheelie and pops: what a heavy machine or a semi, with no bottle, never has)
    for (const k of ['burnout', 'rearSpin', 'spinSpeed', 'wheelie', 'wheelieVel', 'wheelieShown', 'wheelieClock', 'pops', 'popRowdy',
      'popClock', 'popQueue', 'popHeld', 'popFromNos', 'sinceHard', 'lastThrottle', 'thumps']) delete car[k];
    // (and a siren and light bar only on a cruiser or the ambulance, off as it's taken)
    delete car.sirenKind; delete car.lightbar; car.siren = false;
    this._motoThrow = 0;
  }

  // (Lamp) A train's locomotive taken (railways.js nearestCab, main.js getInOrOut): the player's car is the train now,
  // as a snowplow or a semi taken is, but with no body of its own: it's the driver's seat in the lead cab, carried
  // along the line by the train (driveTrain), the train's cars drawn where they always are. The camera rides high and
  // well back over the cars behind. `back`: climbed into the cab at its tail (the passenger train's), which leads now.
  boardTrain(t, back = false) {
    const car = this.entities.car, rail = this.railways;
    if (!t || !rail) return false;
    if (car.train && car.train !== t) this.leaveTrain();
    this.stripCar(car);
    const chassisPivot = new THREE.Group();
    car.mesh.add(chassisPivot);
    rail.take(t, back);
    Object.assign(car, { train: t, label: t.label.replace(/\b\w/g, (ch) => ch.toUpperCase()), chassisPivot, wheels: [], carState: null, contactShadow: null, nos: null, nosFlames: null, drive: null,
      gears: false, boxW: 1.55, boxL: 3, wheelRadius: 0.46, mass: 120000, airborne: false, vy: 0, flightTime: 0, coasting: false, tumble: null,
      cameraTargetOffset: new THREE.Vector3(0, 4.4, 0), chaseDistance: 26, chaseHeight: 8.5 });
    this.stopCar(car);
    this.seatInTrain(car);
    car.speed = t.v;
    this.carLook = { kind: 'train', train: t.name, s: t.s, dir: t.dir, flipped: rail.flipped(t) };
    return true;
  }

  // A reload's train (main.js): the one they had, put back where it stood on its line and theirs again
  resumeTrain(look) {
    const t = this.railways?.restore(look?.train, look?.s, look?.dir, look?.flipped);
    if (!t || !this.boardTrain(t)) return false;
    // (going as it was, through a change to the game's code)
    if (Number.isFinite(look.v)) this.entities.car.speed = t.v = look.v;
    return true;
  }

  // Out of the train for good (they've taken something else, or gone elsewhere): it's left standing where it is, and
  // back on its timetable once they're well away (railways.js release)
  leaveTrain() {
    const car = this.entities.car;
    if (!car.train) return;
    this.railways?.release(car.train);
    delete car.train;
    car.speed = 0;
  }

  // the car where the driver sits in the train's lead cab, facing the way its head points
  seatInTrain(car) {
    const at = this.railways.cab(car.train, this._seat ??= { x: 0, y: 0, z: 0, heading: car.heading });
    car.position.set(at.x, at.y, at.z);
    car.heading = at.heading;
    car.prevX = at.x;
    car.prevZ = at.z;
    car.mesh.position.copy(car.position);
    car.mesh.rotation.y = car.heading;
  }

  // Driving the train (railways.js drive): W the throttle, S the brakes (and backing up slowly once stopped), Space
  // all its brakes at once; A and D do nothing, its line steers it. A hit (the end of the line, another train) is felt
  // and heard as a car's crash is.
  driveTrain(c, dt) {
    const t = c.train;
    const power = Math.max(0, +this.keys.forward || 0), brake = Math.max(0, +this.keys.backward || 0);
    const bump = this.railways.drive(t, dt, power, brake, (+this.keys.up || 0) > 0.5);
    this.seatInTrain(c);
    c.speed = t.v;
    c.vx = c.vz = c.angularVel = 0;
    c.skid = 0;
    this.carLook.s = t.s;
    this.carLook.dir = t.dir;
    if (bump > 0.5) {
      rumble(0, Math.min(1, 0.4 + bump * 0.08), Math.min(1, 0.5 + bump * 0.08), 0.3);
      const sn = Math.sin(c.heading), cs = Math.cos(c.heading), f = t.v >= 0 ? 1 : -1;
      this.reportCollision(c, t.cars[0], 'building', c.position.x + sn * 3 * f, c.position.y + 1, c.position.z + cs * 3 * f, -sn * f, 0, -cs * f, bump);
    }
  }

  // The car where it is now, standing still
  stopCar(ent = this.entities.car) {
    ent.prevX = ent.position.x;
    ent.prevZ = ent.position.z;
    ent.speed = ent.vx = ent.vz = ent.angularVel = ent.steerAngle = 0;
    ent.pitchVel = ent.rollVel = ent.heaveY = ent.heaveVel = 0;
    ent.chassisPivot.rotation.x = ent.chassisPivot.rotation.z = 0;
    ent.wheelie = ent.wheelieVel = ent.wheelieShown = 0;
    ent.burnout = ent.spinSpeed = 0;
    // (the nitrous shut, and its flame out)
    if (ent.nos) { ent.nos.on = 0; ent.nos.wanted = ent.nos.closed = false; }
    ent.nosFlames?.userData.update(0);
    ent.chassisPivot.position.y = 0;
    ent.lastCollisionSpark = null;
    // stopped in the air (left falling off a roof or a jump at walking pace), it drops straight down on its own
    // (coastEmpty) and stands where it lands, not rising on with the lift it had
    if (ent.airborne) { ent.vy = Math.min(0, ent.vy || 0); ent.coasting = true; }
    else { ent.vy = 0; ent.flightTime = 0; }
    for (const wheel of ent.wheels) if (wheel.isFront) wheel.steerPivot.rotation.y = 0;
    if (ent.carState) ent.carState.value.x = ent.carState.value.w = 0;
  }

  // =========================================================================
  // 5. KAYAK (A RED SIT-IN TOURING KAYAK, ITS PADDLER AND A TWO-BLADED PADDLE)
  // =========================================================================
  createKayakEntity() {
    const root = new THREE.Group();
    root.name = 'PlayerKayak';
    const tiltPivot = new THREE.Group();
    root.add(tiltPivot);

    const hullMat = createCarPaintMaterial(0xc8372a);
    const deckMat = createCarPaintMaterial(0xe0533a);
    const darkMat = new THREE.MeshStandardNodeMaterial({ color: 0x15171a, roughness: 0.75 });
    const shaftMat = new THREE.MeshStandardNodeMaterial({ color: 0x2a2d33, roughness: 0.4, metalness: 0.5 });
    const bladeMat = new THREE.MeshStandardNodeMaterial({ color: 0xf2c230, roughness: 0.45 });

    // The hull and deck: halves of a long ellipsoid, narrowed to points at the bow and stern and rising a little there
    const L = 1.85, B = 0.36;
    const shape = (geo, height) => {
      const pos = geo.attributes.position;
      for (let i = 0; i < pos.count; i++) {
        const t = Math.min(1, Math.abs(pos.getZ(i)));
        pos.setXYZ(i, pos.getX(i) * B * (1 - 0.55 * t * t), pos.getY(i) * height * (1 - 0.25 * t * t) + 0.1 + 0.09 * t ** 3, pos.getZ(i) * L);
      }
      geo.computeVertexNormals();
      return geo;
    };
    const hull = new THREE.Mesh(shape(new THREE.SphereGeometry(1, 28, 8, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2), 0.2), hullMat);
    const deck = new THREE.Mesh(shape(new THREE.SphereGeometry(1, 28, 6, 0, Math.PI * 2, 0, Math.PI / 2), 0.12), deckMat);
    const cockpit = new THREE.Mesh(new THREE.CircleGeometry(1, 24).rotateX(-Math.PI / 2).scale(0.23, 1, 0.37), darkMat);
    cockpit.position.set(0, 0.232, -0.12);
    const coaming = new THREE.Mesh(new THREE.TorusGeometry(1, 0.08, 6, 28).rotateX(Math.PI / 2).scale(0.24, 0.3, 0.38), darkMat);
    coaming.position.set(0, 0.236, -0.12);
    tiltPivot.add(hull, deck, cockpit, coaming);

    // The paddle: a shaft across the paddler's lap with a blade at each end, turned about by the stroke (see updateKayak)
    const paddle = new THREE.Group();
    paddle.position.set(0, 0.58, 0.16);
    paddle.add(new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.016, 2.1, 8).rotateZ(Math.PI / 2), shaftMat));
    // each blade a touring paddle's: narrow at the throat on the shaft, flaring to a broad rounded tip, a little
    // asymmetric (the top edge longer), with softened edges
    const outline = new THREE.Shape();
    outline.moveTo(0, -0.022);
    outline.bezierCurveTo(0.12, -0.03, 0.2, -0.078, 0.3, -0.082);
    outline.bezierCurveTo(0.42, -0.086, 0.47, -0.05, 0.47, 0.0);
    outline.bezierCurveTo(0.47, 0.06, 0.41, 0.092, 0.3, 0.09);
    outline.bezierCurveTo(0.18, 0.088, 0.1, 0.03, 0, 0.022);
    outline.closePath();
    const bladeGeo = new THREE.ExtrudeGeometry(outline, { depth: 0.006, bevelEnabled: true, bevelThickness: 0.003, bevelSize: 0.004, bevelSegments: 2, curveSegments: 10 })
      .translate(0, 0, -0.003);
    for (const end of [1, -1]) {
      const blade = new THREE.Mesh(bladeGeo, bladeMat);
      blade.position.x = end * 0.8;
      if (end < 0) blade.rotation.y = Math.PI;
      paddle.add(blade);
    }
    tiltPivot.add(paddle);

    // A pedal boat from the Gallup Park livery (gallup-livery.js), worn instead of the kayak when one's taken there
    const pedal = pedalBoatGeometry();
    const pedalBoat = new THREE.Group();
    pedalBoat.name = 'PlayerPedalBoat';
    pedalBoat.add(new THREE.Mesh(pedal.hull, createCarPaintMaterial(0x2f7fd0)),
      new THREE.Mesh(pedal.seats, new THREE.MeshStandardNodeMaterial({ color: 0xdcdcd6, roughness: 0.5 })),
      new THREE.Mesh(pedal.trim, new THREE.MeshStandardNodeMaterial({ color: 0x3a3f44, roughness: 0.5 })));
    const pedalWheel = new THREE.Mesh(pedal.wheel, new THREE.MeshStandardNodeMaterial({ color: 0xf2f2f0, roughness: 0.5 }));
    pedalWheel.position.set(0, 0.14, -1.0);
    pedalBoat.add(pedalWheel);
    pedalBoat.traverse((o) => { if (o.isMesh) o.castShadow = o.receiveShadow = true; });
    pedalBoat.visible = false;
    tiltPivot.add(pedalBoat);

    // The paddler (see pedestrians.js), sitting in the cockpit with their hands on the shaft
    const paddlerCrowd = new PersonCrowd(1, { farDistance: Infinity });
    paddlerCrowd.meshes.forEach((m) => this.scene.add(m));
    const paddlerRig = new PersonRig(PLAYER_LOOK);

    const kayakShadowGeo = new THREE.PlaneGeometry(0.9, 3.9);
    kayakShadowGeo.rotateX(-Math.PI * 0.5);
    const kayakShadow = new THREE.Mesh(kayakShadowGeo, createContactShadowMaterial());
    kayakShadow.position.set(0, 0.015, 0);
    kayakShadow.renderOrder = 998;
    root.add(kayakShadow);


    this.scene.add(root);

    // Where a blade goes in and comes out, the water ripples in rings, spreading and fading as the current carries
    // them off (updateRipples sets them on the water's own surface, tsl-materials.js)
    const ripples = Array.from({ length: WATER_RIPPLES }, () => ({ x: 0, z: 0, age: 99, strength: 0 }));

    const launch = nearestWater(KAYAK_LAUNCH.x, KAYAK_LAUNCH.z, 400) || KAYAK_LAUNCH;
    const y = waterLevel(launch.x, launch.z) ?? groundHeight(launch.x, launch.z);
    return {
      type: 'kayak',
      label: 'Kayak',
      mesh: root,
      tiltPivot,
      paddle,
      kayakParts: [hull, deck, cockpit, coaming, paddle],
      pedalBoat,
      pedalWheel,
      boat: 'kayak',
      ripples,
      paddlerCrowd,
      paddlerRig,
      earbuds: makeEarbuds(this.scene, 'kayak'),
      seat: new THREE.Vector3(0, 0.02, -0.14),
      hands: [new THREE.Vector3(), new THREE.Vector3()],
      twist: 0,
      position: new THREE.Vector3(launch.x, y, launch.z),
      heading: this.downstreamHeading(launch.x, launch.z, Math.PI / 2),
      speed: 0,
      driftX: 0,
      driftZ: 0,
      turnVel: 0,
      leftEmpty: true, // it waits at the livery until someone gets in
      stroke: 0,
      strokeAmp: 0,
      strokes: 0,
      cameraTargetOffset: new THREE.Vector3(0, 0.85, 0),
      chaseDistance: 7.6,
      chaseHeight: 2.3
    };
  }

  // The player's boat as a kayak or as a pedal boat from the Gallup Park livery: its hull, and where the paddler sits
  // (or as the motorboat off a boat trailer, its stripe `hex`; or as a canoe or a rowboat off a dock, or a tube taken
  // over from a tuber, its colour `hex`: player-boats.js)
  dressBoat(kind, hex = null) {
    const k = this.entities.kayak;
    k.boat = kind === 'paddleboat' || kind === 'motorboat' || OPEN_BOATS.includes(kind) ? kind : 'kayak';
    const pedal = k.boat === 'paddleboat', motor = k.boat === 'motorboat', open = OPEN_BOATS.includes(k.boat);
    for (const o of k.kayakParts) o.visible = k.boat === 'kayak';
    k.openBoats ??= {};
    if (open && !k.openBoats[k.boat]) {
      k.openBoats[k.boat] = buildOpenBoat(k.boat);
      k.tiltPivot.add(k.openBoats[k.boat].group);
    }
    for (const [name, o] of Object.entries(k.openBoats)) o.group.visible = name === k.boat;
    k.open = open ? k.openBoats[k.boat] : null;
    if (open) {
      k.open.recolor(hex);
      k.boatHex = hex ?? undefined;
    }
    if (k.boat === 'kayak') {
      // a kayak thrown off a car into the river and got into keeps its own color; else the player's own red
      const kh = hex ?? null;
      if (k.kayakHex !== kh) {
        k.kayakHex = kh;
        k.kayakParts[0].material = createCarPaintMaterial(kh ?? 0xc8372a);
        k.kayakParts[1].material = createCarPaintMaterial(kh == null ? 0xe0533a : new THREE.Color(kh).offsetHSL(0, 0, 0.08).getHex());
      }
      k.boatHex = kh ?? undefined;
    }
    k.pedalBoat.visible = pedal;
    if (open) k.seat.copy(k.open.seat);
    else k.seat.set(pedal ? 0.32 : motor ? -0.52 : 0, pedal ? 0.26 : motor ? 0.4 : 0.02, pedal ? -0.22 : motor ? -0.36 : -0.14);
    // (the first-person eye at the paddler's or rower's head: cameras.js)
    k.pov = open ? k.open.pov : null;
    k.label = pedal ? 'Pedal boat' : motor ? 'Motorboat' : { canoe: 'Canoe', rowboat: 'Rowboat', tube: 'Tube' }[k.boat] ?? 'Kayak';
    k.chaseDistance = motor ? 11 : k.boat === 'canoe' || k.boat === 'rowboat' ? 8.4 : k.boat === 'tube' ? 6.4 : 7.6;
    // (a new stroke for each: the canoe's side, the oars' and the hands' own times)
    k.side = k.sideBlend = k.oar = k.oarAmp = k.hand = undefined;
    k.yawKick = 0;
    k.chaseHeight = motor ? 3.6 : 2.3;
    k.cameraTargetOffset.set(0, motor ? 1.3 : 0.85, 0);
    if (motor) {
      k.boatHex = hex ?? k.boatHex ?? paintFor('boat', 0);
      if (!k.motorboat) {
        k.motorboat = new THREE.Group();
        k.motorboat.name = 'PlayerMotorboat';
        const hull = new THREE.Mesh(tinted(runaboutHullGeo(), k.boatHex), rigMaterial());
        const motorMesh = new THREE.Mesh(tinted(outboardGeo(), 0xffffff), rigMaterial());
        motorMesh.position.set(...OUTBOARD);
        for (const m of [hull, motorMesh]) m.castShadow = m.receiveShadow = true;
        k.motorboat.add(hull, motorMesh);
        k.motorboat.position.y = -RUNABOUT.waterline;
        k.motorHull = hull; k.outboard = motorMesh;
        k.tiltPivot.add(k.motorboat);
      }
      setTint(k.motorHull.geometry, k.boatHex);
    }
    if (k.motorboat) k.motorboat.visible = motor;
    k.tiltPivot.position.y = 0;
    k.planing = 0;
    k.ashore = null;
    k.beached = false;
  }

  // The way downstream at (x, z) as a heading, or `fallback` where the water doesn't run
  downstreamHeading(x, z, fallback = 0) {
    const flow = this._flow ??= { x: 0, z: 0 };
    return riverFlow(x, z, flow) ? Math.atan2(flow.x, flow.z) : fallback;
  }

  // On foot beside what the player was in: the car's driver's side (or the other, or behind or in front of it), the
  // bike's or the helicopter's side; out of a boat onto a dock or bank within a step, else into the water beside it
  placePersonBeside(v) {
    const p = this.entities.person;
    const shape = collisionBody('person', 0.48, 0, 0.05);
    // (up a parking structure, beside it on the same deck)
    p.position.y = v.position.y;
    const decked = this.parking?.inside(v.position.x, v.position.z) && v.position.y > groundHeight(v.position.x, v.position.z) + 2;
    const free = (x, z) => {
      if (riverDepth(x, z) > 0.02 && !(this.livery?.dockTop(x, z) > -Infinity) && !(this.docks?.dockTop(x, z) > -Infinity)) return false;
      const y = this.getGroundHeight(x, z, 'person');
      if (decked && Math.abs(y - v.position.y) > 1.2) return false;
      const inBowl = carSurface(x, z) !== null;
      for (const c of this.nearColliders(x, z, 3)) if (!(inBowl && isStadium(c)) && buildingContact(c, x, y, z, shape)) return false;
      return true;
    };
    const sn = Math.sin(v.heading), cs = Math.cos(v.heading);
    let spot = null;
    if (v.type === 'kayak') {
      // a dock or the bank within a step of the boat is climbed out onto
      for (let r = v.boat === 'motorboat' ? 1.8 : 1.2; r <= (v.boat === 'motorboat' ? 4.4 : 3) && !spot; r += 0.6) {
        for (let i = 0; i < 24; i++) {
          const a = v.heading + Math.PI / 2 + i * Math.PI / 12;
          const x = v.position.x + Math.sin(a) * r, z = v.position.z + Math.cos(a) * r;
          if (free(x, z)) { spot = { x, z }; break; }
        }
      }
      // out in open water: over the side and into it, beside the boat, swimming (or standing, where it's shallow)
      if (!spot) {
        const wide = v.boat === 'motorboat' ? 1.9 : v.boat === 'paddleboat' || v.boat === 'rowboat' ? 1.6 : 1.1;
        for (const s of [wide, -wide, wide + 0.8, -(wide + 0.8)]) {
          const x = v.position.x + cs * s, z = v.position.z - sn * s;
          if (riverDepth(x, z) > 0.08 && !(this.livery?.dockTop(x, z) > -Infinity) && !(this.docks?.dockTop(x, z) > -Infinity)) { spot = { x, z, wet: true }; break; }
        }
      }
    } else {
      // (down from a train's cab onto the ballast beside it)
      const side = v.train ? 2.3 : v.type === 'car' ? 1.75 : v.type === 'helicopter' ? 2.4 : 0.8;
      const end = v.type === 'car' ? 3.4 : v.type === 'helicopter' ? 7.5 : 1.6;
      // Lamp: set down (or parked by a jump) on a building's roof, out onto that roof beside it, to walk about up there:
      // the spots beside it are all inside the building as the ground sees them (Crisler Center's roof)
      const up = v.position.y > this.getGroundHeight(v.position.x, v.position.z, 'person') + 2.5;
      if (up && v.type !== 'kayak') {
        for (const [s, f] of [[side, 0.4], [-side, 0.4], [0, -end], [0, end], [side * 0.5, 0], [-side * 0.5, 0], [0, 0]]) {
          const x = v.position.x + cs * s + sn * f, z = v.position.z - sn * s + cs * f;
          const roof = this.personRoof(x, z, v.position.y + 0.5);
          if (roof > -Infinity && Math.abs(roof - v.position.y) < 1.5) { spot = { x, z, roof }; break; }
        }
      }
      for (const [s, f] of spot ? [] : [[side, 0.4], [-side, 0.4], [0, -end], [0, end]]) {
        const x = v.position.x + cs * s + sn * f, z = v.position.z - sn * s + cs * f;
        if (free(x, z)) { spot = { x, z }; break; }
      }
    }
    const heading = v.type === 'kayak' && spot && !spot.wet ? Math.atan2(spot.x - v.position.x, spot.z - v.position.z) : v.heading;
    if (!spot) {
      this.teleportActiveTo(v.position.x, v.position.z, heading);
      return;
    }
    p.position.set(spot.x, spot.roof ?? this.getGroundHeight(spot.x, spot.z, 'person'), spot.z);
    p.heading = heading;
    p.speed = 0;
    p.verticalVel = 0;
    if (spot.wet) {
      // in over their head they go under a little and bob up swimming (updatePerson's swim)
      const level = waterLevel(spot.x, spot.z);
      if (level != null && level - p.position.y > 1.3) {
        p.position.y = Math.max(p.position.y, level - 1.3);
        p.swimming = true;
        p.grounded = false;
        log('[swim] over the side of the boat');
      }
    }
    p._charHidden = false;
    if (p.mesh) p.mesh.visible = true;
    p.rig.reset(p.position.x, p.position.z, p.heading, personGround, this);
    p.crowd.begin();
    p.crowd.add(p.rig, 0);
    p.crowd.end();
    p.mesh.position.copy(p.position);
    p.mesh.rotation.y = p.heading;
  }

  // F: out of whatever the player is in, or into the nearest thing to get into (their car, the bike, the kayak, the
  // helicopter, a parked car (`parked` finds one) or one going by in `traffic`). Says which mode to switch to, and the parked car to take; null
  // when there's nothing near to get into (or the helicopter is still in the air).
  // How getting out would go now: 'chute' or 'drop' out of the helicopter in the air, 'thrown' out of a car on the
  // move, null for stepping out
  exitJump() {
    const mode = this.activeMode, v = this.getActiveEntity();
    if (mode === 'helicopter') {
      const up = v.position.y - this.helicopterFloor(v, v.position.y);
      if (up > 0.8) return up > CHUTE_HEIGHT ? 'chute' : 'drop';
    }
    // (and from one in the air or going over, at any speed: out of its door where it is, not set down on the ground)
    // (never off a train: it's stopped first, enterOrExit)
    if (mode === 'car' && v.train) return null;
    if (mode === 'car' && (v.airborne || v.tumble || Math.hypot(v.speed, v.vx || 0, v.vz || 0) > EXIT_SPEED)) return 'thrown';
    return null;
  }

  // `peek`: only say what F would do now (main.js's hint), changing nothing
  enterOrExit(parked = null, traffic = null, peek = false) {
    const mode = this.activeMode;
    const p = this.entities.person;
    if ((p.fallen || p.chute) && mode === 'person') return null;
    if (mode !== 'person') {
      if (peek) return null;
      const v = this.getActiveEntity();
      if (mode === 'kayak' && v.ashore) return null; // flying or sliding ashore in the motorboat: not till it stops
      // past the town's edge (the helicopter or the plane out over the country, the kayak down the river past it) there's
      // nowhere to be on foot: the player stays in until they're back over the town or the airfield
      if (!inTown(v.position.x, v.position.z) && !onAirfield(v.position.x, v.position.z)) return null;
      // out of the helicopter in the air: a jump, under a parachute from high up; out of a car on the move: thrown
      // out the door at its speed, and it rolls on without anyone (bailOut)
      const jump = this.exitJump();
      if (jump) { p.riding = mode; return { mode: 'person', jump }; }
      // down from a train's cab only once it's stopped or all but (main.js says so), and it stands there on its brakes
      if (mode === 'car' && v.train) {
        if (Math.abs(v.train.v) > TRAIN_STEP_DOWN) return null;
        v.train.v = 0;
      }
      v.speed = 0;
      if (mode === 'car') this.stopCar(v);
      if (mode === 'helicopter') v.verticalSpeed = 0;
      // alongside a kayaker or a tuber on the river: theirs is taken over, as from the bank (river-people.js)
      const drifting = mode === 'kayak' && !v.beached ? this.riverPeople?.nearest?.(v.position.x, v.position.z, v.boat === 'motorboat' ? 2.6 : 2) : null;
      if (drifting) return { mode: 'kayak', river: drifting };
      if (mode === 'kayak') v.driftX = v.driftZ = v.turnVel = 0;
      p.riding = mode;
      return { mode: 'person' };
    }
    let best = null, score = Infinity;
    // what the player faces counts as nearer, what's behind them farther: of two cars in reach, the one ahead is taken
    const fs = Math.sin(p.heading), fc = Math.cos(p.heading);
    const facing = (x, z) => {
      const dx = x - p.position.x, dz = z - p.position.z, d = Math.hypot(dx, dz);
      return d < 0.3 ? 1 : 1 - 0.45 * ((dx * fs + dz * fc) / d);
    };
    const consider = (m, x, z, reach, car = null) => {
      const d = Math.hypot(x - p.position.x, z - p.position.z) / reach;
      if (d >= 1) return;
      const s = d * facing(x, z);
      if (s < score) { score = s; best = { mode: m, parked: car }; }
    };
    for (const [m, reach] of [['car', 4.2], ['cyclist', 2.4], ['kayak', 7], ['helicopter', 7.5]]) {
      const e = this.entities[m];
      // airstairs or a ground truck left standing are taken back as the airport's (nearestGround below)
      if (m === 'car' && GROUND_KINDS.has(e.machine) && !this.airport?.groundHeld && this.airport?.nearestGround?.(e.position.x, e.position.z, 1, e.machine)) continue;
      if (m === 'helicopter' && e.position.y - this.helicopterFloor(e, e.position.y) > 0.8) continue;
      consider(m, e.position.x, e.position.z, reach);
    }
    // a kayak pulled up on the bank at a put-in (kayak-launches.js)
    const beach = this.kayakLaunches?.nearest(p.position.x, p.position.z, 3);
    if (beach && beach.d / 3 * facing(beach.x, beach.z) < score) { score = beach.d / 3 * facing(beach.x, beach.z); best = { mode: 'kayak', beach }; }
    // a rental kayak or pedal boat at the Gallup Park livery (gallup-livery.js)
    const boat = this.livery?.nearest(p.position.x, p.position.z, 3.2);
    if (boat && boat.d / 3.2 * facing(boat.x, boat.z) < score) { score = boat.d / 3.2 * facing(boat.x, boat.z); best = { mode: 'kayak', boat }; }
    // a canoe, kayak or rowboat tied up at a dock (boat-docks.js)
    const tied = this.docks?.nearest(p.position.x, p.position.z, 3.2);
    if (tied && tied.d / 3.2 * facing(tied.x, tied.z) < score) { score = tied.d / 3.2 * facing(tied.x, tied.z); best = { mode: 'kayak', tied }; }
    // a kayaker or a tuber going by on the river, within reach from the bank or the shallows (river-people.js)
    const river = this.riverPeople?.nearest?.(p.position.x, p.position.z, 3);
    if (river && river.d / 3 * facing(river.x, river.z) < score) { score = river.d / 3 * facing(river.x, river.z); best = { mode: 'kayak', river }; }
    // a boat on its trailer, backed into the water till it floats: the player's own, or one left there; or one launched
    // before and left floating (trailers.js)
    const far = (d) => d / 3.2;
    const takeBoat = (x, z, d, more) => { const s = far(d) * 0.8 * facing(x, z); if (d < 3.2 && s < score) { score = s; best = { mode: 'kayak', ...more }; } };
    const own = this.ownBoatAfloat();
    if (own) takeBoat(own.fromX, own.fromZ, hullDistance(p.position.x, p.position.z, own.fromX, own.fromZ, own.yaw), { launch: { at: own, thex: this.entities.car.trailer.thex, own: true } });
    const off = this.truckRigs?.boatAfloat?.(p.position.x, p.position.z, 3.2);
    if (off) takeBoat(off.x, off.z, off.d, { launch: off });
    const adrift = this.truckRigs?.nearestBoat?.(p.position.x, p.position.z, 3.2);
    if (adrift) takeBoat(adrift.x, adrift.z, adrift.d, { runabout: adrift.b });
    // a bike on a rack or an e-bike at a dock by the Diag (bike-racks.js)
    const rack = this.bikeRacks?.nearest(p.position.x, p.position.z, 1.8, facing);
    if (rack && rack.d / 1.8 * facing(rack.x, rack.z) < score) { score = rack.d / 1.8 * facing(rack.x, rack.z); best = { mode: 'car', rack }; }
    // a rental e-scooter standing on its kickstand (scooters.js), ridden off the same way
    const scoot = this.scooters?.nearest(p.position.x, p.position.z, 1.8, facing);
    if (scoot && scoot.d / 1.8 * facing(scoot.x, scoot.z) < score) { score = scoot.d / 1.8 * facing(scoot.x, scoot.z); best = { mode: 'car', rack: scoot }; }
    // a helicopter parked at the airport (airport.js)
    const pad = this.airport?.nearest(p.position.x, p.position.z, 7.5, facing);
    if (pad && pad.d / 7.5 * facing(pad.x, pad.z) < score) { score = pad.d / 7.5 * facing(pad.x, pad.z); best = { mode: 'helicopter', pad }; }
    // and the police helicopter on its spot there, when it isn't up (police-heli.js)
    const cop = this.policeHeli?.nearest?.(p.position.x, p.position.z, 7.5);
    if (cop && cop.d / 7.5 * facing(cop.x, cop.z) < score) { score = cop.d / 7.5 * facing(cop.x, cop.z); best = { mode: 'helicopter', pad: { ...cop, police: true } }; }
    const near = parked?.nearest(p.position.x, p.position.z, 4.2, (c) => facing(c.x, c.z), p.position.y);
    if (near) consider('car', near.x, near.z, 4.2, near);
    // a dump truck or excavator at the road work, from beside its cab or tracks
    const mach = this.roadWork?.nearestMachine(p.position.x, p.position.z, 2.5);
    if (mach && mach.d / 2.5 * facing(mach.x, mach.z) < score) { score = mach.d / 2.5 * facing(mach.x, mach.z); best = { mode: 'car', machine: mach }; }
    // a snowplow, a tow truck or a trail buggy parked about the town (special-vehicles.js)
    const sp = this.specials?.nearest(p.position.x, p.position.z, 2.5);
    if (sp && sp.d / 2.5 * facing(sp.x, sp.z) < score) { score = sp.d / 2.5 * facing(sp.x, sp.z); best = { mode: 'car', special: sp }; }
    // a semi backed up to a loading dock, from beside its cab (trailers.js)
    const semi = this.truckRigs?.nearest(p.position.x, p.position.z, 2.5);
    if (semi && semi.d / 2.5 * facing(semi.x, semi.z) < score) { score = semi.d / 2.5 * facing(semi.x, semi.z); best = { mode: 'car', semi }; }
    // the airport's rolling airstairs, its fuel truck and its baggage tugs, from beside the cab or the seat (airport.js)
    const st = this.airport?.nearestGround?.(p.position.x, p.position.z, 2.5);
    if (st && st.d / 2.5 * facing(st.x, st.z) < score) { score = st.d / 2.5 * facing(st.x, st.z); best = { mode: 'car', ground: st }; }
    // a train's locomotive standing or creeping on its line, from beside its cab (railways.js)
    const cab = this.railways?.nearestCab?.(p.position.x, p.position.z, p.position.y, 3);
    if (cab && cab.d / 3 * facing(cab.x, cab.z) < score) { score = cab.d / 3 * facing(cab.x, cab.z); best = { mode: 'car', train: cab }; }
    // a car going by in traffic (traffic.js), within reach
    const passing = traffic?.nearestCar(p.position.x, p.position.z, 5);
    if (passing != null && passing / 5 < Math.min(1, score)) { score = passing / 5; best = { mode: 'car', moving: true }; }
    // a bench, a chair or a place on the bleachers (seats.js), sat on from beside it; nearer than anything else in reach
    const chair = !p.swimming && (p.grounded ?? true) ? this.seats?.nearest(p.position.x, p.position.z, 1.5, p.position.y, facing) : null;
    if (chair && chair.d / 1.5 * facing(chair.seat.x, chair.seat.z) * 0.8 < score) return { mode: 'person', sit: chair.seat };
    // a playground swing's seat (playgrounds.js swings), sat on from beside it
    const swing = !p.swimming && (p.grounded ?? true) ? this.swings?.nearest(p.position.x, p.position.z, 1.6, facing) : null;
    if (swing && swing.d / 1.6 * facing(swing.x, swing.z) * 0.8 < score) return { mode: 'person', swing: swing.seat };
    if (best && !peek) {
      p.riding = best.mode;
      this.entities[best.mode].leftEmpty = false;
    }
    return best;
  }

  // On a raised curb island (city-config.js BLOCKS: the real blocks, malls & plazas), not in a park
  isPointOnSidewalk(x, z) {
    const b = blockAt(x, z);
    return !!b && !(b.park > 0.6 && !b.median);
  }

  // Up on something driven like a ramp at (x, z), or -Infinity: a road work's dirt pile (road-work.js pileTop) or a
  // playground's wave slide and deck (playgrounds.js, on the lawn's lift)
  rampTop(x, z, y, wide = 0) {
    // and the airport's rolling airstairs (airport.js stairTop), run up and jumped off the landing
    // and the river's footbridges (terrain.js footbridgeTop), walked and ridden over; one well over someone at height
    // `y` (swimming under it, on the river's bed) is over their head, not under their feet
    // and the Gallup Park livery's docks (gallup-livery.js dockTop), and the river's other docks (boat-docks.js)
    // and the skate park's bowl, quarter pipes, funbox and blocks (skate-park.js), and the mountain bike trails' berms,
    // logs and tabletops (mtb-trails.js), and the boardwalks (bike-routes.js)
    let foot = footbridgeTop(x, z);
    if (foot > y + 1) foot = -Infinity;
    const pile = Math.max(this.roadWork?.pileTop(x, z) ?? -Infinity, this.airport?.stairTop?.(x, z) ?? -Infinity, foot,
      this.livery?.dockTop(x, z) ?? -Infinity, this.docks?.dockTop(x, z) ?? -Infinity, this.skatePark?.top(x, z) ?? -Infinity,
      this.mtbTrails?.top(x, z) ?? -Infinity, this.bikeRoutes?.top(x, z) ?? -Infinity,
      // and a trailer unhitched (trailers.js)
      this.truckRigs?.rampTop?.(x, z, y, wide) ?? -Infinity);
    const play = this.playTop ? this.playTop(x, z) : -Infinity;
    return play > -Infinity ? Math.max(pile, groundHeight(x, z) + 0.19 + play) : pile;
  }

  getGroundHeight(x, z, mode = 'person', y) {
    // Lamp: the ground's own height there (terrain.js), with what's laid on it, and up on a road work's dirt pile
    // (road-work.js pileTop), which is driven and walked over like a ramp
    // and on the airport's pavement, laid over the town's lawn (airport.js PAVE)
    // in a swimming pool: its floor (pools.js), under its water
    const pool = mode !== 'kayak' && this.pools?.at(x, z);
    if (pool) return pool.floor(x, z);
    // under a street or railway bridge (swimming, wading or driven along the river's bed, more than a step below its
    // deck): the bed and banks under it, not the deck over them
    const at = y ?? this.entities?.[mode]?.position.y;
    let deck = groundHeight(x, z);
    if (mode !== 'kayak' && Number.isFinite(at) && deck > at + 1) deck = Math.min(deck, riverbedHeight(x, z));
    // and over a road a bridge crosses (where the deck isn't the ground: the road runs on under it), someone up on the
    // deck stays on it
    if (mode !== 'kayak' && Number.isFinite(at)) {
      const top = deckTop(x, z);
      if (top > deck + 1 && at > top - 1.5) deck = top;
    }
    const base = deck + (mode !== 'kayak' && onAirfield(x, z) ? PAVE + 0.04 : 0);
    let ground = Math.max(base, mode === 'kayak' ? -Infinity : this.rampTop(x, z, Number.isFinite(at) ? at : Infinity, mode === 'car' ? 0.9 : mode === 'cyclist' ? 0.3 : 0));
    // Lamp: up on the Border to Border Trail's surface, as on a sidewalk (b2b-trail.js b2bTop: its top where it's laid,
    // easing to the ground just past its edges), not sunk into it
    if (mode !== 'kayak') ground = Math.max(ground, b2bTop(x, z));
    // on a roundabout's island, flown onto (roundabouts.js islandTop)
    if (mode !== 'kayak') ground = Math.max(ground, islandTop(x, z));
    // on wheels, the bleachers are one slope up from their front row, driven up and flown off (bleachers.js ramp)
    if (mode !== 'person' && mode !== 'kayak' && this.bleachers) ground = Math.max(ground, this.bleachers.ramp(x, z));
    // up a parking structure: the deck or ramp under them, the highest within a step of where they are now (their
    // own height, else that mode's player's; -Infinity for the ground itself) (parking-structures.js)
    if (this.parking && mode !== 'kayak') ground = Math.max(ground, this.parking.top(x, z, y ?? this.entities?.[mode]?.position.y));
    // Inside a big park drawn on its own (none in Ann Arbor: city-config.js BIG_PARK_BOUNDS is far away)
    const cp = BIG_PARK_BOUNDS;
    if (x > cp.minX && x < cp.maxX && z > cp.minZ && z < cp.maxZ) {
      return ground + 1.24;
    }
    // Inside Bryant Park's Great Lawn (west of the New York Public Library, 40th-42nd St), which stands level
    const lawn = bryantParkLawn;
    if (lawn && x > lawn.minX && x < lawn.maxX && z > lawn.minZ && z < lawn.maxZ) {
      return lawn.top;
    }
    // on foot inside Michigan Stadium's wall: on its field, its rows (as one slope) and its parapet, as a car is
    if (mode === 'person') {
      const st = carSurface(x, z);
      if (st !== null) return stadiumGround() + st;
      // up the bleachers' rows, a step at a time (bleachers.js top)
      return Math.max(ground + (this.isPointOnSidewalk(x, z) ? TOWN_BOUNDS.sidewalkHeight : 0.0), this.railways?.trackTop(x, z) ?? -Infinity,
        this.bleachers?.top(x, z, y ?? this.entities?.person?.position.y) ?? -Infinity);
    }
    if (mode === 'kayak') return waterLevel(x, z) ?? ground;
    // over a railroad track: up on its ballast and ties, not sunk into them (railways.js)
    const track = this.railways ? this.railways.trackTop(x, z) : -Infinity;
    // a car inside Michigan Stadium's wall is on its field, stands or parapet
    if (mode === 'car') {
      const s = carSurface(x, z);
      if (s !== null) return stadiumGround() + s;
    }
    return Math.max(ground, track);
  }

  // Static colliders within `r` of (x, z), kept in their original order and indexed once into 48 m cells.
  nearColliders(x, z, r) {
    const CELL = 48;
    const key = (ix, iz) => (ix + 4096) * 8192 + (iz + 4096);
    if (!this._colliderCells) {
      this._colliderCells = new Map();
      this.colliders.forEach((c, i) => {
        c._order = i;
        for (let ix = Math.floor(c.minX / CELL); ix <= Math.floor(c.maxX / CELL); ix++) {
          for (let iz = Math.floor(c.minZ / CELL); iz <= Math.floor(c.maxZ / CELL); iz++) {
            const k = key(ix, iz);
            let list = this._colliderCells.get(k);
            if (!list) this._colliderCells.set(k, (list = []));
            list.push(c);
          }
        }
      });
      this._nearList = [];
      this._nearStamp = 0;
    }
    const out = this._nearList;
    out.length = 0;
    const stamp = ++this._nearStamp;
    for (let ix = Math.floor((x - r) / CELL); ix <= Math.floor((x + r) / CELL); ix++) {
      for (let iz = Math.floor((z - r) / CELL); iz <= Math.floor((z + r) / CELL); iz++) {
        const list = this._colliderCells.get(key(ix, iz));
        if (!list) continue;
        for (const c of list) {
          if (c._seen === stamp) continue;
          c._seen = stamp;
          out.push(c);
        }
      }
    }
    if (out.length > 1) out.sort((a, b) => a._order - b._order);
    return out;
  }

  // The motorboats no one's in: the player's own, left, and those left before it (trailers.js `launched`). Solid on foot,
  // on a bike and to a car; walked against, one is shoved along slowly, and a car knocks it away
  looseBoats() {
    const out = this._looseBoats ??= [];
    out.length = 0;
    const k = this.entities.kayak;
    if (k?.boat === 'motorboat' && this.activeMode !== 'kayak' && !k.ashore && k.leftEmpty) {
      const b = this._ownLoose ??= { own: true, vx: 0, vz: 0, w: 0 };
      b.x = k.position.x; b.y = k.position.y; b.z = k.position.z; b.yaw = k.heading; b.dry = !!k.beached; b.pitch = k.trim || 0; b.roll = k.lean || 0;
      out.push(b);
    } else if (this._ownLoose) this._ownLoose.vx = this._ownLoose.vz = this._ownLoose.w = 0;
    if (this.truckRigs?.launched) for (const b of this.truckRigs.launched) out.push(b);
    return out;
  }
  // A body just moved (resolveHorizontalCollision) kept out of them
  meetBoats(pos, radius, car, entity, mode) {
    if (car && (car === this.entities.kayak?.hullBody || (car.isTrailer && this.entities.car.trailer?.kind === 'boattrailer'))) return;
    for (const b of this.looseBoats()) {
      const dx = pos.x - b.x, dz = pos.z - b.z;
      if (dx * dx + dz * dz > 225 || pos.y > b.y + 1.15 || pos.y + 1.9 < b.y - 0.3) continue;
      const sn = Math.sin(b.yaw), cs = Math.cos(b.yaw);
      b.vx ??= 0; b.vz ??= 0; b.w ??= 0;
      if (car) {
        const A = this._shoveA ??= {}, B = this._shoveB ??= {}, hit = this._shoveHit ??= {};
        const mass = car.drive?.mass || 1500, sin = Math.sin(car.heading), cos = Math.cos(car.heading), M = BOAT_MASS;
        A.x = pos.x; A.z = pos.z; A.sin = sin; A.cos = cos; A.halfW = car.boxW ?? 0.86; A.halfL = car.boxL ?? 2.18; A.mass = mass;
        A.vx = sin * car.speed + (car.vx || 0); A.vz = cos * car.speed + (car.vz || 0); A.angularVel = car.angularVel || 0;
        B.x = b.x; B.z = b.z; B.sin = sn; B.cos = cs; B.halfW = RUNABOUT.halfW * 0.92; B.halfL = RUNABOUT.halfL; B.mass = M;
        B.vx = b.vx; B.vz = b.vz; B.angularVel = b.w;
        if (!vehicleContact(A, B, hit)) continue;
        const share = M / (mass + M);
        pos.x += hit.nx * hit.depth * share; pos.z += hit.nz * hit.depth * share;
        const closing = resolveVehicleContact(A, B, hit);
        // (its share of the push out, at a pace that clears it)
        const want = Math.min(3, hit.depth * (1 - share) * 20), have = -(B.vx * hit.nx + B.vz * hit.nz);
        if (have < want) { B.vx -= hit.nx * (want - have); B.vz -= hit.nz * (want - have); }
        b.vx = B.vx; b.vz = B.vz; b.w = Math.max(-2.5, Math.min(2.5, B.angularVel));
        if (closing <= 0) continue;
        car.speed = A.vx * sin + A.vz * cos;
        car.vx = A.vx - sin * car.speed; car.vz = A.vz - cos * car.speed;
        car.angularVel = A.angularVel;
        if (closing > 0.5) {
          this.carImpactKick(car, sin, cos, hit.nx, hit.nz, hit.impulse / mass, hit.x, hit.z);
          this.reportCollision(entity, groundCollider, 'vehicle', hit.x, pos.y + 0.56, hit.z, hit.nx, 0, hit.nz, closing);
        }
        continue;
      }
      // on foot or a bike: a circle against the hull's outline, its bow drawn in
      const lx = dx * cs - dz * sn, lz = dx * sn + dz * cs;
      let inside = true, best = Infinity, nx = 0, nz = 0, px = 0, pz = 0, out = -Infinity, ox = 0, oz = 0;
      for (let i = 0, n = HULL_LINE.length; i < n; i++) {
        const [ax, az] = HULL_LINE[i], [bx, bz] = HULL_LINE[(i + 1) % n];
        const ex = bx - ax, ez = bz - az, l = Math.hypot(ex, ez), t = Math.max(0, Math.min(1, ((lx - ax) * ex + (lz - az) * ez) / (l * l)));
        const qx = ax + ex * t, qz = az + ez * t, d = Math.hypot(lx - qx, lz - qz);
        const side = ((lx - ax) * ez - (lz - az) * ex) / l; // over 0 outside this edge
        if (side > 0) inside = false;
        if (side > out) { out = side; ox = ez / l; oz = -ex / l; }
        if (d < best) { best = d; px = qx; pz = qz; nx = (lx - qx) / (d || 1); nz = (lz - qz) / (d || 1); }
      }
      if (!inside && best >= radius) continue;
      if (inside) { nx = ox; nz = oz; px = lx + nx * best; pz = lz + nz * best; }
      const depth = Math.min(inside ? radius + best : radius - best, 0.3); // (found inside it, out over a few frames)
      const wx = nx * cs + nz * sn, wz = -nx * sn + nz * cs, rx = px * cs + pz * sn, rz = -px * sn + pz * cs;
      pos.x += wx * depth; pos.z += wz * depth;
      const into = -(Math.sin(entity.heading) * wx + Math.cos(entity.heading) * wz) * Math.sign(entity.speed);
      if (mode === 'cyclist') {
        if (into * Math.abs(entity.speed) > RIDER_THROW_SPEED && into > 0.6) this._riderThrow = Math.max(this._riderThrow || 0, Math.abs(entity.speed));
        continue;
      }
      if (!(into > 0.2) || Math.abs(entity.speed) < 0.05) continue;
      // a shove: dragged over the ground at under a step a second, slower up a slope; pushed off easier afloat
      let v = 0.95;
      if (b.dry) {
        const gx = b.x - wx * 1.5, gz = b.z - wz * 1.5;
        const slope = (this.getGroundHeight(gx, gz, 'car', b.y + 0.6) - this.getGroundHeight(b.x + wx * 1.5, b.z + wz * 1.5, 'car', b.y + 0.6)) / 3;
        v = 0.6 * Math.max(0.15, Math.min(1.5, 1 - slope * 2.2));
      }
      v *= into;
      const have = -((b.vx + b.w * rz) * wx + (b.vz - b.w * rx) * wz);
      if (have >= v) continue;
      const rn = rz * wx - rx * wz, I = (RUNABOUT.halfW ** 2 + RUNABOUT.halfL ** 2) / 3;
      const j = (v - have) / (1 + rn * rn / I);
      b.vx -= wx * j; b.vz -= wz * j; b.w -= rn * j / I;
    }
  }
  // On foot or a bike: out of the player's own car, left, and the trailer hitched to it (its airstairs, fuel truck or
  // tug left are the airport's, climbed or run into there: airport.js)
  meetOwnCar(pos, radius) {
    const c = this.entities.car, t = c.trailer;
    if (this.activeMode === 'car') return;
    if (!GROUND_KINDS.has(c.machine)) this.outOfBox(pos, radius, c.position, c.heading, c.boxW ?? 0.86, c.boxL ?? 2.18, c.rig === 'semi' ? 3.6 : c.machine ? 2.6 : c.bike ? 1.1 : 1.4);
    if (t?.placed) this.outOfBox(pos, radius, t.body.position, t.yaw, t.spec.halfW, t.spec.halfL, t.spec.top - 0.15);
  }
  outOfBox(pos, radius, at, yaw, halfW, halfL, top) {
    const sn = Math.sin(yaw), cs = Math.cos(yaw), dx = pos.x - at.x, dz = pos.z - at.z;
    const lx = dx * cs - dz * sn, lz = dx * sn + dz * cs;
    const ox = halfW + radius - Math.abs(lx), oz = halfL + radius - Math.abs(lz);
    if (ox <= 0 || oz <= 0 || pos.y > at.y + top || pos.y + 1.9 < at.y) return;
    // (found inside it, out over a few frames)
    const mx = ox < oz ? Math.sign(lx || 1) * Math.min(ox, 0.3) : 0, mz = ox < oz ? 0 : Math.sign(lz || 1) * Math.min(oz, 0.3);
    pos.x += mx * cs + mz * sn; pos.z += -mx * sn + mz * cs;
  }
  // Each frame: those on the move slide on, over the ground or the water, against whatever's solid, and settle
  driftBoats(dt, elapsed) {
    for (const b of this.looseBoats()) {
      if (!b.vx && !b.vz && !b.w && !b.settle) continue;
      if (b.at === elapsed) continue; // (two players: once a frame)
      b.at = elapsed;
      const step = Math.min(dt, 0.05);
      const fromX = b.x, fromZ = b.z;
      b.x += b.vx * step; b.z += b.vz * step; b.yaw += b.w * step;
      const body = collisionBody('car', 0, b.yaw);
      body.hx = RUNABOUT.halfW * 0.92; body.hz = RUNABOUT.halfL;
      body.extX = Math.abs(body.cos) * body.hx + Math.abs(body.sin) * body.hz;
      body.extZ = Math.abs(body.sin) * body.hx + Math.abs(body.cos) * body.hz;
      const contact = this._settleContact ??= { nx: 0, nz: 0, depth: 0 };
      const stop = (nx, nz, depth) => {
        b.x += nx * depth; b.z += nz * depth;
        const vn = b.vx * nx + b.vz * nz;
        if (vn < 0) { b.vx -= nx * vn * 1.1; b.vz -= nz * vn * 1.1; b.w *= 0.6; }
      };
      for (const c of this.nearColliders(b.x, b.z, 10)) {
        if (c.knock?.down || c.maxY < b.y - 0.1 || c.emptyBoatTrailer) continue;
        if (buildingContact(c, b.x, b.y, b.z, body, contact)) stop(contact.nx, contact.nz, Math.min(contact.depth, 0.4));
      }
      const other = this.truckRigs?.collide?.(b.x, b.z, b.yaw, 'motorboat', b) || this.docks?.collide?.(b.x, b.z, b.yaw);
      if (other) { const l = Math.hypot(other.x, other.z) || 1; stop(other.x / l, other.z / l, Math.min(l, 0.2)); }
      if (!inTown(b.x, b.z) || onWeirRocks(b.x, b.z)) { b.x = fromX; b.z = fromZ; b.vx = b.vz = b.w = 0; }
      // on the ground, in the shallows, or afloat
      const level = riverDepth(b.x, b.z) > 0.12 ? waterLevel(b.x, b.z) : null;
      const gy = this.getGroundHeight(b.x, b.z, 'car', b.y + 0.6);
      const was = b.dry;
      b.dry = !(level != null && runaboutFits(b.x, b.z, b.yaw));
      if (was !== b.dry) log(b.dry ? '[boat] pushed ashore' : '[boat] pushed into the water');
      const floor = !b.dry ? level : Math.max(gy + 0.24, level != null && gy < level ? level : -Infinity);
      const ease = Math.min(1, step * 8);
      b.y += (floor - b.y) * ease;
      const tilt = b.dry && !(level != null && level > gy + 0.24) ? groundTilt(b.x, b.z, b.yaw, 4.5, 1.8) : null;
      const pitch = tilt ? tilt[0] : 0, roll = tilt ? tilt[1] + 0.13 : 0;
      b.pitch += (pitch - b.pitch) * ease; b.roll += (roll - b.roll) * ease;
      const sp = Math.hypot(b.vx, b.vz), left = b.dry ? Math.max(0, sp - 5 * step) : sp * Math.exp(-step * 0.9) - 0.02 * step;
      const keep = sp > 1e-3 ? Math.max(0, left) / sp : 0;
      b.vx *= keep; b.vz *= keep;
      b.w = Math.sign(b.w) * Math.max(0, Math.abs(b.w) * Math.exp(-step * 1.2) - (b.dry ? 2.5 : 0.01) * step);
      if (sp < 0.01 && Math.abs(b.w) < 0.005) b.vx = b.vz = b.w = 0;
      b.settle = Math.abs(floor - b.y) > 0.004 || Math.abs(pitch - b.pitch) + Math.abs(roll - b.roll) > 0.004;
      if (b.own) {
        const k = this.entities.kayak;
        k.position.set(b.x, b.y, b.z);
        k.heading = b.yaw; k.beached = b.dry; k.trim = b.pitch; k.lean = b.roll;
        k.speed = k.driftX = k.driftZ = k.turnVel = 0;
        k.mesh.position.copy(k.position);
        k.mesh.rotation.y = k.heading;
        k.tiltPivot.rotation.set(-k.trim, 0, -k.lean);
      } else this.truckRigs.boatMoved();
    }
  }

  // `gathered`: colliders already gathered for this frame ({ list, gx, gz, r }, updateCar), used while they still
  // cover the reach around pos
  resolveHorizontalCollision(pos, radius, carEntity = null, entity = carEntity, gathered = null) {
    // The detailed town (the helicopter may roam out over the countryside around it)
    const mode = entity?.type || this.activeMode;
    const heli = mode === 'helicopter';
    const m = heli ? 6000 : 0;
    // (Lamp: a freeway runs on past the town's box, out to the end of its ways in the map's data: inTown has its lanes)
    const freeway = !heli && freewayAt(pos.x, pos.z, 4);
    if (!freeway) {
      pos.x = Math.max(TOWN_BOUNDS.minX - m, Math.min(TOWN_BOUNDS.maxX + m, pos.x));
      pos.z = Math.max(TOWN_BOUNDS.minZ + (heli ? -6000 : 30), Math.min(TOWN_BOUNDS.maxZ + (heli ? m : 800), pos.z)); // (the airport's south of the edge)
    }
    // inside Ann Arbor Municipal's fence (airport.js), past the town's edge: that's walked and driven on too
    const field = !heli && onAirfield(pos.x, pos.z);
    if (field) { const kept = (this._lastInTown ??= new Map()), key = entity || this.activeMode, last = kept.get(key); if (last) { last.x = pos.x; last.z = pos.z; } else kept.set(key, { x: pos.x, z: pos.z }); }
    if (!heli && getTownBoundsAtZ && !field) {
      const shore = freeway ? { westX: -Infinity, eastX: Infinity } : getTownBoundsAtZ(pos.z);
      const minShoreX = shore.westX + 8.0;
      const maxShoreX = shore.eastX - 8.0;
      if (pos.x < minShoreX) {
        pos.x = minShoreX;
        if (carEntity && carEntity.speed) carEntity.speed *= 0.4;
      } else if (pos.x > maxShoreX) {
        pos.x = maxShoreX;
        if (carEntity && carEntity.speed) carEntity.speed *= 0.4;
      }
      // the city's limits (and 120 m round them) are the edge: beyond is plain land, so slide along it
      const kept = (this._lastInTown ??= new Map());
      const key = entity || this.activeMode, last = kept.get(key);
      if (!inTown(pos.x, pos.z) && last) {
        if (onAirfield(last.x, last.z)) { pos.x = last.x; pos.z = last.z; } // at the airport's fence
        else if (inTown(pos.x, last.z)) pos.z = last.z;
        else if (inTown(last.x, pos.z)) pos.x = last.x;
        else { pos.x = last.x; pos.z = last.z; }
        if (carEntity && carEntity.speed) carEntity.speed *= 0.4;
      }
      if (inTown(pos.x, pos.z)) { if (last) { last.x = pos.x; last.z = pos.z; } else kept.set(key, { x: pos.x, z: pos.z }); }
    }

    const body = collisionBody(mode, radius, carEntity ? carEntity.heading : 0, 0, carEntity);
    const { sin: sinH, cos: cosH, extX, extZ } = body;
    const contact = this._buildingContact ??= { nx: 0, nz: 0, depth: 0 };

    const reach = Math.max(extX, extZ) + 6;
    let gx = pos.x;
    let gz = pos.z;
    let near = gathered && Math.abs(pos.x - gathered.gx) + reach <= gathered.r && Math.abs(pos.z - gathered.gz) + reach <= gathered.r
      ? gathered.list : this.nearColliders(gx, gz, reach);
    const standing = heli ? this._heliStanding : null;
    for (let i = 0; i < near.length; i++) {
      const c = near[i];
      // the helicopter flies down into the stadium's bowl, and sits on the roof under its skids
      if (heli && (isStadium(c) || c.thin || standing?.has(c))) continue;
      // a car drives in over the stadium's wall and down its stands: its steps and walls are the ground (updateCar)
      if (carEntity && isStadium(c)) continue;
      // and on foot inside it (got out there), its wall keeps the player in until they drive or fly out
      if (!heli && isStadium(c) && carSurface(pos.x, pos.z) !== null) continue;
      // the bleachers are climbed from the front, on foot a row at a time and on wheels up their slope (bleachers.js)
      if (c.stepOn && c.stepOn(pos.x, pos.z, pos.y, this.activeMode, 0.6 + 0.055 * (carEntity
        ? Math.hypot(sinH * carEntity.speed + (carEntity.vx || 0), cosH * carEntity.speed + (carEntity.vz || 0))
        : Math.abs(entity?.speed || 0)))) continue;
      // a roundabout's island is no wall to a car flying over it, nor to one that landed on it and drives off (roundabouts.js)
      if (carEntity && c.jump && (carEntity.airborne || Math.hypot(pos.x - c.jump.x, pos.z - c.jump.z) < c.jump.r)) continue;
      // a roof the car came down on is its ground (carRoof), not a wall; so is one the player on foot came down on
      // (personRoof)
      if (carEntity && this._carStanding?.has(c)) continue;
      // a trailer's ramp's edge is a wall to a car beside it, not to one up on it with a wheel or two over the edge
      if (carEntity && c.rampSide && this.onTrailerRamp(pos.x, pos.z, pos.y, sinH, cosH)) continue;
      if (mode === 'person' && this._personStanding?.has(c)) continue;
      // a parked car is a body of its own: the two trade momentum, and it's shoved along and spun (parked-cars.js)
      if (carEntity && c.parked && this.parkedCars) {
        // (its box first: most of those gathered are metres away)
        if (c.maxY > pos.y && c.minY < pos.y + body.top && pos.x + body.extX > c.minX && pos.x - body.extX < c.maxX
          && pos.z + body.extZ > c.minZ && pos.z - body.extZ < c.maxZ) this.shoveParked(c.parked, pos, carEntity, entity, sinH, cosH);
        continue;
      }
      if (buildingContact(c, pos.x, pos.y, pos.z, body, contact)) {
        const { nx, nz, depth } = contact;
        // something that turns when it's pushed or hit (the Cube, the-cube.js) hears of the touch first, the speed
        // still the one that hit it; it makes its own sound in place of a crash
        if (c.onHit) c.onHit(entity, this.activeMode, pos, nx, nz);
        // a freeway's guardrail, cable barrier or concrete median hit square and hard enough gives way (freeway-barriers.js):
        // knocked flat, and the car goes on through, slowed by it
        if (carEntity && c.give && c.breach) {
          const vx = sinH * carEntity.speed + (carEntity.vx || 0), vz = cosH * carEntity.speed + (carEntity.vz || 0);
          const closing = -(vx * nx + vz * nz), give = c.give * Math.sqrt(1500 / (carEntity.drive?.mass || 1500));
          if (closing > give) {
            c.breach(vx, vz);
            this.reportCollision(entity, c, 'building', pos.x - nx * 1.2, pos.y + 0.56, pos.z - nz * 1.2, nx, 0, nz, closing);
            carEntity.lastCollisionSpark = { x: pos.x - nx * 1.2, y: 0.56, z: pos.z - nz * 1.2, nx, nz, speed: closing };
            // its pull on the car: the more of its give it took to break, the more of the car's speed it took with it
            const keep = Math.max(0.35, 1 - 0.55 * give / closing);
            carEntity.speed *= keep;
            carEntity.vx = (carEntity.vx || 0) * keep;
            carEntity.vz = (carEntity.vz || 0) * keep;
            carEntity.pitchVel = (carEntity.pitchVel || 0) + 0.8;
            carEntity.heaveVel = (carEntity.heaveVel || 0) + 0.5;
            log(`[crash] through a ${c.barrier} barrier at ${Math.round(closing * 2.237)} mph`);
            continue;
          }
        }
        // a roundabout's island hit hard: up over its curb with a jolt, onto its dome (the launch is off its top: updateCar)
        if (carEntity && c.jump) {
          const vx = sinH * carEntity.speed + (carEntity.vx || 0), vz = cosH * carEntity.speed + (carEntity.vz || 0);
          if (-(vx * nx + vz * nz) > ISLAND_LAUNCH) {
            if (carEntity._mounting !== c) {
              carEntity._mounting = c;
              carEntity.heaveVel = (carEntity.heaveVel || 0) + 1.4;
              carEntity.pitchVel = (carEntity.pitchVel || 0) - 1.6;
              carEntity.speed *= 0.97;
              rumble(0, 0.6, 0.8, 0.14);
              this.onHump?.(pos.x, pos.z, 0.7);
            }
            continue;
          }
        }
        // a tree, pole or sign post the car hits hard enough goes over (knockdowns.js) instead of stopping it
        if (carEntity && c.knock && this.knockdowns) {
          const vx = sinH * carEntity.speed + (carEntity.vx || 0), vz = cosH * carEntity.speed + (carEntity.vz || 0);
          const felled = this.knockdowns.hit(c, -(vx * nx + vz * nz), carEntity.drive?.mass || 1500, vx, vz);
          if (felled) {
            this.reportCollision(entity, c, 'building', pos.x - nx * 1.2, pos.y + 0.56, pos.z - nz * 1.2, nx, 0, nz, -(vx * nx + vz * nz));
            // (Lamp: on the player's driving record: main.js, traffic.js offence)
            this.onFelled?.(c.knock?.kind || c.kind);
            // (a motorbike's rider is thrown by it all the same)
            if (carEntity.bike && -(vx * nx + vz * nz) > MOTO_THROW_SPEED) this._motoThrow = Math.max(this._motoThrow || 0, -(vx * nx + vz * nz));
            carEntity.speed *= felled.keep;
            carEntity.vx = (carEntity.vx || 0) * felled.keep;
            carEntity.vz = (carEntity.vz || 0) * felled.keep;
            carEntity.pitchVel = (carEntity.pitchVel || 0) + 1.2;
            carEntity.heaveVel = (carEntity.heaveVel || 0) + 0.6;
            continue;
          }
        }
        pos.x += nx * depth;
        pos.z += nz * depth;

        // a bike ridden hard and square into a wall, a tree or a pole throws its rider; a glancing knock only slows it
        const into = entity?.type === 'cyclist' ? -(Math.sin(entity.heading) * entity.speed * nx + Math.cos(entity.heading) * entity.speed * nz) : 0;
        if (entity?.type === 'cyclist' && into > RIDER_THROW_SPEED && into > Math.abs(entity.speed) * 0.6) {
          this._riderThrow = Math.max(this._riderThrow || 0, Math.abs(entity.speed));
        }
        if (this._collisionListener && entity && entity.type !== 'person' && !c.quiet) {
          const sin = carEntity ? sinH : Math.sin(entity.heading);
          const cos = carEntity ? cosH : Math.cos(entity.heading);
          const approachSpeed = -((sin * entity.speed + (entity.vx || 0)) * nx + (cos * entity.speed + (entity.vz || 0)) * nz);
          const support = carEntity ? Math.abs(nx * cos - nz * sin) * body.hx + Math.abs(nx * sin + nz * cos) * body.hz : radius;
          this.reportCollision(entity, c, 'building', pos.x - nx * support, pos.y + (heli ? 1.1 : 0.56), pos.z - nz * support,
            nx, 0, nz, approachSpeed);
        }

        if (carEntity) {
          // (a pole, a trunk or a post: met where it stands)
          const narrow = c.maxX - c.minX < 1.4 && c.maxZ - c.minZ < 1.4;
          const post = narrow ? (this._post ??= { x: 0, z: 0 }) : null;
          if (post) { post.x = (c.minX + c.maxX) / 2; post.z = (c.minZ + c.maxZ) / 2; }
          const hit = carWallImpulse(carEntity, sinH, cosH, pos.x, pos.z, nx, nz, carEntity.drive?.mass || 1500, body.hx, body.hz, post);
          if (carEntity.bike && hit.closing > MOTO_THROW_SPEED) this._motoThrow = Math.max(this._motoThrow || 0, hit.closing);
          // a parked trailer's boat hit hard enough (11 mph) is knocked off it, shoved on the way the car pushed (trailers.js)
          if (c.rig && hit.closing > 5) this.truckRigs?.knockBoat?.(c.rig, -nx * hit.closing * 0.45, -nz * hit.closing * 0.45);
          // rubbed fast along a freeway's barrier: sparks off the steel, thrown back the way it's going (wire-sparks.js)
          if (c.barrier && this.wireSparks) {
            const vx = sinH * carEntity.speed + (carEntity.vx || 0), vz = cosH * carEntity.speed + (carEntity.vz || 0);
            if (Math.abs(vx * nz - vz * nx) > 9) this.wireSparks.scrape(hit.x, pos.y + 0.45, hit.z, vx, 0, vz, 2);
          }
          if (hit.closing > 0.5) {
            this.carImpactKick(carEntity, sinH, cosH, nx, nz, hit.dv, hit.x, hit.z);
            // (a wall taken hard, not a post, a barrier or a fence: the big hit, smashWall; nor a pump island's curb, the
            // bleachers or a road work machine, which have no siding or brick to throw)
            if (hit.closing > WALL_SMASH && !narrow && !c.barrier && !c.knock && !c.thin && !c.rig && !c.stepOn && !c.stand && !(c.solid && c.obb)
              && !carEntity.bike) this.smashWall(carEntity, c, hit, nx, nz, pos);
            if (hit.closing > 2.2) {
              carEntity.lastCollisionSpark = { x: hit.x, y: 0.56, z: hit.z, nx, nz, speed: hit.closing };
            }
          }
        }

        // A push that carried it far from where the candidates were gathered (dropped inside a building): gather
        // them again around where it is now, carrying on in the same order
        if (Math.abs(pos.x - gx) > 5 || Math.abs(pos.z - gz) > 5) {
          gx = pos.x;
          gz = pos.z;
          const order = c._order;
          near = this.nearColliders(gx, gz, reach);
          i = -1;
          while (i + 1 < near.length && near[i + 1]._order <= order) i++;
        }
      }
    }
    if (mode === 'person' || mode === 'cyclist' || carEntity) this.meetBoats(pos, radius, carEntity, entity, mode);
    if (mode === 'person' || mode === 'cyclist') this.meetOwnCar(pos, radius);
  }

  // The player's car's drive as the road is now (road-feel.js): in the rain and in snow the brakes and the pull off the
  // line lose the most, cornering grip only a little; brick that's wet is a touch slicker still. Dry, the car's own
  // On gravel and dirt the tires lose some of everything; the hot hatch (`dirt`) only a part of what any of it takes.
  roadDrive(c, D) {
    if (c.allTerrain) return D; // (the trail buggy's tyres bite in snow as on dry dirt)
    const road = roadCondition();
    const brick = road.wet > 0 && c.surface === SURFACE.brick ? 1 : 0;
    const loose = !c.bike && (c.surface === SURFACE.gravel || c.surface === SURFACE.dirt) ? 1 : 0;
    if (road.brake >= 1 && road.grip >= 1 && !brick && !loose) return D;
    const W = this._roadDrive ??= {};
    // (made over for each kind: nothing of the last one's, its downforce or loose tail, left in it)
    if (W._of !== D) { for (const key in W) delete W[key]; Object.assign(W, D); W._of = D; }
    const k = D.dirt ?? 1, keep = (f) => 1 - (1 - f) * k;
    W.brake = D.brake * keep(road.brake * (brick ? 0.9 : 1) * (loose ? 0.85 : 1));
    W.grip = D.grip * keep(road.grip * (brick ? 0.94 : 1) * (loose ? 0.85 : 1));
    W.acceleration = D.acceleration * keep(road.pull * (loose ? 0.8 : 1));
    return W;
  }

  // What the player feels of a hit in their car (`dv` m/s of its speed taken by it): a rumble as hard as the hit, and
  // a short shake of the follow view (cameras.js reads `jolt`, 0 to 1). A scrape along a wall gives many small ones a
  // step apart: only a harder one than the last, or the next after a moment, is felt again
  feelHit(dv) {
    if (this.activeMode !== 'car' || !(dv > 1.2)) return;
    const s = Math.min(1, (dv - 1.2) / 11), now = performance.now();
    if (now - (this._hitAt || 0) < 150 && s < (this._hitS || 0) * 1.5) return;
    this._hitAt = now; this._hitS = s;
    rumble(0, Math.min(1, 0.3 + s * 0.7), Math.min(1, 0.2 + s * 0.6), 0.12 + s * 0.28);
    this.jolt = Math.max(this.jolt || 0, 0.15 + s * 0.85);
  }

  // A shove from outside the car's own drive between one frame and the next (a car of traffic running into it,
  // traffic.js): felt as a hit
  feelShove(c) {
    const vx = Math.sin(c.heading) * c.speed + (c.vx || 0), vz = Math.cos(c.heading) * c.speed + (c.vz || 0);
    const f = this._felt ??= { at: -Infinity, x: 0, z: 0, vx: 0, vz: 0 }, now = performance.now();
    if (now - f.at < 120 && Math.hypot(c.position.x - f.x, c.position.z - f.z) < 3) this.feelHit(Math.hypot(vx - f.vx, vz - f.vz));
    f.at = now; f.x = c.position.x; f.z = c.position.z;
    // (as the car's drive leaves it this frame, read at the start of the next: see the end of updateCar)
    f.pending = true;
  }

  // The road under the player's car or bike, felt each frame: its surface (road-feel.js) and wetness for the sound
  // and the spray (`surface`, `roadWet`: audio-system.js ride, skid-effects.js), and through a controller the bricks'
  // fine fast drumming, the crunch of gravel and dirt, a boardwalk's planks and the tail sliding; and where the
  // controller has trigger motors (an Xbox pad in Edge or the Xbox's web view) the right trigger buzzes with a
  // wheelspin off the line and the left with the brakes' anti-lock under hard braking
  feelRoad(e, dt, throttle) {
    const road = roadCondition();
    e.roadWet = road.wet;
    e.surface = e.airborne ? 0 : surfaceAt(e.position.x, e.position.z);
    if (e === this.entities.car) {
      // the car's own way, for feelShove next frame
      const f = this._felt;
      if (f?.pending) {
        f.vx = Math.sin(e.heading) * e.speed + (e.vx || 0); f.vz = Math.cos(e.heading) * e.speed + (e.vz || 0);
        f.x = e.position.x; f.z = e.position.z; f.pending = false;
      }
    }
    this._feelClock = (this._feelClock || 0) - dt;
    if (this._feelClock > 0) return;
    this._feelClock = 0.1;
    const v = Math.abs(e.speed), bike = e.type === 'cyclist' || e.bike;
    const s = Math.min(1, v / (bike ? 9 : 16));
    if (v > 1.5 && e.surface) {
      // a bike's bars buzz more than a car's wheel
      const k = bike ? 1.4 : 1;
      if (e.surface === SURFACE.brick) rumble(0, Math.min(1, (0.05 + 0.12 * s) * k), Math.min(1, (0.16 + 0.3 * s) * k), 0.12);
      else if (e.surface === SURFACE.boards) rumble(0, Math.min(1, 0.1 * s * k), Math.min(1, (0.08 + 0.2 * s) * k), 0.11);
      else rumble(0, Math.min(1, (0.1 + 0.22 * s) * k), Math.min(1, (0.04 + 0.1 * s) * k), 0.12);
    } else if (e.skid > 0.3) rumble(0, 0.05 + 0.15 * e.skid, 0.12 + 0.3 * e.skid, 0.11);
    if (e !== this.entities.car || e.bike || e.airborne) return;
    const launching = throttle > 0.8 && v < 9 && (e.drive?.acceleration > 6 || road.pull < 0.85);
    const abs = e.speed * throttle < 0 && Math.abs(throttle) > 0.6 && v > 4;
    if (launching || abs) triggerRumble(abs ? 0.35 + 0.3 * road.snow : 0, launching ? 0.3 + 0.3 * (1 - s) : 0, 0.12);
  }

  // The car's suspension and body thrown by an impact of `dv` m/s along the normal (nx, nz)
  // (`hx, hz`: where it was hit, for the turn a hard one gives it: startTumble)
  // Lamp: the player's car driven hard into a wall (resolveHorizontalCollision): pieces of the wall thrown back out
  // from where it was hit (wall-debris.js: pieces of what the wall is made of, a few
  // shards of glass), the crack and crunch of it (main.js onWallSmash), and, hard enough to throw the
  // car about (car-tumble.js), its tail thrown up over its nose and a hop off the ground, as a car stopped dead by a
  // wall is, rather than only rocked; the wall itself stands as it was
  smashWall(car, c, hit, nx, nz, pos) {
    // (only a building's wall throws pieces, of what it's made of: houses.js and buildings.js say, `c.wall`; a
    // landmark, a retaining wall, a bridge's side or anything else just stops the car)
    if (car !== this.entities.car || !c.wall || (this._smashAt ?? -Infinity) > performance.now() - 600) return;
    this._smashAt = performance.now();
    const strength = Math.max(0, Math.min(1, (hit.closing - WALL_SMASH) / 30));
    const brick = c.wall.look !== 'siding' && c.wall.look !== 'shake';
    const g = this.getGroundHeight(hit.x, hit.z, 'car');
    this.wallDebris?.smash(hit.x, g, hit.z, nx, nz, strength, c.wall);
    this.onWallSmash?.({ x: hit.x, y: g + 0.8, z: hit.z }, strength, brick);
    const T = car.tumble;
    if (T) {
      // the nose driven down and the tail up (about the axis along the wall), and a hop
      const k = Math.min(3.2, 0.9 + strength * 2.6);
      T.w.x += -nz * k; T.w.z += nx * k;
      T.v.y = Math.max(T.v.y, 1 + strength * 2.2);
    }
    log(`[crash] into a ${c.wall.look} wall at ${Math.round(hit.closing * 2.237)} mph`);
  }

  carImpactKick(car, sin, cos, nx, nz, dv, hx, hz) {
    if (car === this.entities.car) this.feelHit(dv);
    // a tree on its roof goes on as the car was going before the hit, up off it (holidays.js)
    if (car === this.entities.car && this.carLook?.deco === 1 && dv > TREE_OFF_DV && this.flyingTrees) {
      const pivot = car.chassisPivot || car.mesh;
      // (where the car is now, tilted as it's drawn: its model's matrix is last frame's)
      const at = (this._treeAt ??= new THREE.Matrix4()).compose(car.position,
        (this._treeQ ??= new THREE.Quaternion()).setFromEuler((this._treeE ??= new THREE.Euler()).set(-(car.groundPitch || 0), car.heading, -(car.groundRoll || 0), 'YXZ')),
        (this._treeS ??= new THREE.Vector3(1, 1, 1)));
      this.flyingTrees.throw(this.carLook.kind, at, sin * car.speed + (car.vx || 0) - nx * dv, 1.5 + dv * 0.12, cos * car.speed + (car.vz || 0) - nz * dv);
      pivot.getObjectByName('CarDecor')?.removeFromParent();
      delete this.carLook.deco;
      log('[crash] the tree flies off the roof');
    }
    // and a bike on its rack is torn off and thrown on, to land and lie there (car-bikes.js, bike-racks.js toss)
    if (car === this.entities.car && this.carLook?.rack && this.carLook.bike && dv > BIKE_OFF_DV && this.bikeRacks?.toss) {
      const pivot = car.chassisPivot || car.mesh;
      const at = (this._bikeAt ??= new THREE.Matrix4()).compose(car.position,
        (this._treeQ ??= new THREE.Quaternion()).setFromEuler((this._treeE ??= new THREE.Euler()).set(-(car.groundPitch || 0), car.heading, -(car.groundRoll || 0), 'YXZ')),
        (this._treeS ??= new THREE.Vector3(1, 1, 1)));
      const b = bikeOnCar(this.carLook.kind, this.carLook.rack, at);
      if (b) {
        this.bikeRacks.toss(b.x, b.y, b.z, b.yaw, this.carLook.bikeHex, (sin * car.speed + (car.vx || 0)) * 0.7 - nx * dv * 0.4, 1.2 + dv * 0.1, (cos * car.speed + (car.vz || 0)) * 0.7 - nz * dv * 0.4);
        pivot.getObjectByName('CarBikeBike')?.removeFromParent();
        this.carLook.bike = false;
        log('[crash] the bike flies off its rack');
      }
    }
    if (car === this.entities.car && !car.bike && !car.trailer && !car.rig && !car.machine && !car.tumble && dv > TUMBLE_DV * (car.tumbleK || 1)) this.startTumble(car, nx, nz, dv, hx, hz); // (no box for a semi, a rig with its trailer or a machine: car-tumble.js)
    const kick = Math.min(12, dv);
    car.pitchVel = (car.pitchVel || 0) + (sin * nx + cos * nz) * kick * 0.18;
    car.rollVel = (car.rollVel || 0) - (cos * nx - sin * nz) * kick * 0.24;
    car.heaveVel = (car.heaveVel || 0) + Math.min(1.4, kick * 0.1);
  }

  // The player's car against a train's cars (railways.js): each is a long box nothing the car does can move, going
  // along the line at the train's speed, so the car glances off it or is shoved along by it
  collideTrains(car) {
    const a = this._trainA ??= {}, b = this._trainB ??= {}, hit = this._trainHit ??= {};
    const pos = car.position, sin = Math.sin(car.heading), cos = Math.cos(car.heading);
    for (const t of this.railways.trains) {
      for (const tc of t.cars) {
        const m = tc.mesh;
        if (!m.visible) continue;
        const dx = pos.x - m.position.x, dz = pos.z - m.position.z, reach = tc.L / 2 + 4;
        if (dx * dx + dz * dz > reach * reach || Math.abs(pos.y - m.position.y) > 4) continue;
        const yaw = m.rotation.y, ts = Math.sin(yaw), tcs = Math.cos(yaw), v = (t.v || 0) * (t.dir || 1);
        Object.assign(a, { x: pos.x, z: pos.z, sin, cos, halfW: car.boxW ?? 0.86, halfL: car.boxL ?? 2.18, mass: car.drive?.mass || 1500,
          vx: sin * car.speed + (car.vx || 0), vz: cos * car.speed + (car.vz || 0), angularVel: car.angularVel || 0 });
        Object.assign(b, { x: m.position.x, z: m.position.z, sin: ts, cos: tcs, halfW: 1.55, halfL: tc.L / 2, mass: 0,
          vx: ts * v, vz: tcs * v, angularVel: 0 });
        if (!vehicleContact(a, b, hit)) continue;
        pos.x += hit.nx * hit.depth; pos.z += hit.nz * hit.depth;
        const closing = resolveVehicleContact(a, b, hit);
        if (closing <= 0) continue;
        car.speed = a.vx * sin + a.vz * cos;
        car.vx = a.vx - sin * car.speed;
        car.vz = a.vz - cos * car.speed;
        car.angularVel = a.angularVel;
        if (closing > 0.5) {
          this.carImpactKick(car, sin, cos, hit.nx, hit.nz, closing, hit.x, hit.z);
          // (the train's car as what was hit: the sound needs something there to hear it from)
          this.reportCollision(car, tc, 'building', hit.x, pos.y + 0.56, hit.z, hit.nx, 0, hit.nz, closing);
          if (closing > 2.2) car.lastCollisionSpark = { x: hit.x, y: 0.56, z: hit.z, nx: hit.nx, nz: hit.nz, speed: closing };
        }
      }
    }
  }

  // The player's car into a parked one: pushed apart by their weights, then the impulse at the touching faces shared
  // between them, so a heavy hit shunts it down the row and a corner clip spins both
  shoveParked(p, pos, car, entity, sin, cos) {
    // (one in front of a snowplow's blade is shoved off along it, not crashed into: special-vehicles.js)
    if (car.special === 'snowplow' && bladeShove(car, p, this)) return;
    const a = this._shoveA ??= {}, b = this._shoveB ??= {}, hit = this._shoveHit ??= {};
    const mass = car.drive?.mass || 1500;
    a.x = pos.x; a.z = pos.z; a.sin = sin; a.cos = cos; a.halfW = car.boxW ?? 0.86; a.halfL = car.boxL ?? 2.18; a.mass = mass;
    a.vx = sin * car.speed + (car.vx || 0); a.vz = cos * car.speed + (car.vz || 0); a.angularVel = car.angularVel || 0;
    const o = p.collider.obb;
    b.x = o.cx; b.z = o.cz; b.sin = o.sn; b.cos = o.cs; b.halfW = p.halfW; b.halfL = p.halfL; b.mass = p.mass;
    b.vx = p.vx; b.vz = p.vz; b.angularVel = p.w;
    if (!vehicleContact(a, b, hit)) return;
    p.neutral = false; // (hit, it slides as one in park does)
    const share = p.mass / (mass + p.mass);
    pos.x += hit.nx * hit.depth * share;
    pos.z += hit.nz * hit.depth * share;
    const closing = resolveVehicleContact(a, b, hit);
    p.vx = b.vx; p.vz = b.vz; p.w = b.angularVel;
    // its share of the push out comes as a nudge it slides off with
    p.vx -= hit.nx * hit.depth * (1 - share) * 20;
    p.vz -= hit.nz * hit.depth * (1 - share) * 20;
    this.parkedCars.wake(p);
    if (closing <= 0) return;
    // hit hard, it rides the hit out as a rigid body too (parked-cars.js tumble): its tail up, onto two wheels or over
    const dvP = hit.impulse / p.mass;
    // a tree on its roof stays where it was as the car's shoved out from under it, and drops off (holidays.js)
    if (p.deco === 1 && dvP > TREE_OFF_DV && this.flyingTrees) {
      const mat = this.parkedCars.dropDeco?.(p);
      if (mat) { this.flyingTrees.throw(p.kind, mat, 0, 1 + dvP * 0.1, 0); log(`[crash] the tree drops off a parked ${p.kind}'s roof`); }
    }
    // a bike on its rack knocked off (car-bikes.js), thrown the way the car's shoved
    if (p.rack && p.bike && dvP > BIKE_OFF_DV && this.bikeRacks?.toss) {
      const mat = this.parkedCars.dropBike?.(p), b = mat && bikeOnCar(p.kind, p.rack, mat);
      if (b) { this.bikeRacks.toss(b.x, b.y, b.z, b.yaw, p.bikeHex, p.vx * 1.2 - hit.nx * 1.5, 1.2 + dvP * 0.12, p.vz * 1.2 - hit.nz * 1.5); log(`[crash] the bike flies off a parked ${p.kind}'s rack`); }
    }
    // what it carries on its roof or its bed thrown off too (car-cargo.js)
    if (p.cargo && p.cargoOn && dvP > 5 && this.parkedCars.spill?.(p, p.vx * 1.2 - hit.nx * 1.5, 1.2 + dvP * 0.12, p.vz * 1.2 - hit.nz * 1.5)) log(`[crash] the cargo flies off a parked ${p.kind}`);
    if (dvP > OTHER_TUMBLE_DV && this.parkedCars.tumble?.(p, -hit.nx, -hit.nz, dvP, hit.x, hit.z, tumbleBody(car.kind || this.carLook?.kind).b)) log(`[crash] a parked ${p.kind} is hit at ${Math.round(dvP * 2.237)} mph`);
    car.speed = a.vx * sin + a.vz * cos;
    car.vx = a.vx - sin * car.speed;
    car.vz = a.vz - cos * car.speed;
    car.angularVel = a.angularVel;
    if (closing > 0.5) {
      this.carImpactKick(car, sin, cos, hit.nx, hit.nz, hit.impulse / mass, hit.x, hit.z);
      this.reportCollision(entity, p, 'vehicle', hit.x, pos.y + 0.56, hit.z, hit.nx, 0, hit.nz, closing);
      if (closing > 2.2) car.lastCollisionSpark = { x: hit.x, y: 0.56, z: hit.z, nx: hit.nx, nz: hit.nz, speed: closing };
    }
  }

  // The walker leaning into a parked car: it's out of gear with the handbrake off, so it rolls along its length (pushed
  // square on its side it goes nowhere), and slowly: one person leaning into it, about 800 N, against its weight and its tyres'
  // rolling resistance, up to the pace they can walk pushing it. Let go, it rolls on and slows (parked-cars.js step)
  pushParked(p, sin, cos, dt) {
    for (const c of this.nearColliders(p.position.x, p.position.z, 4)) {
      const car = c.parked;
      if (!car || car.gone || car.tumble || !c.obb || c.maxY < p.position.y + 0.5 || c.minY > p.position.y + 1.2) continue;
      // the nearest point of its box, and which way its face there looks
      const o = c.obb;
      const dx = p.position.x - o.cx, dz = p.position.z - o.cz;
      const lx = dx * o.cs - dz * o.sn, lz = dx * o.sn + dz * o.cs;
      const ex = lx - Math.max(-o.hx, Math.min(o.hx, lx)), ez = lz - Math.max(-o.hz, Math.min(o.hz, lz));
      const d = Math.hypot(ex, ez);
      if (d > 0.75 || d < 1e-4) continue;
      const nx = (ex * o.cs + ez * o.sn) / d, nz = (-ex * o.sn + ez * o.cs) / d;
      if (-(sin * nx + cos * nz) < 0.5) continue; // not facing into it
      const along = sin * o.sn + cos * o.cs;
      if (Math.abs(along) < 0.2) return; // square on its side
      const top = 1.4 * Math.sign(along);
      let v = car.vx * o.sn + car.vz * o.cs;
      if (v * top < top * top) v = top > 0 ? Math.min(top, v + 800 * this.keys.forward * along / car.mass * dt) : Math.max(top, v + 800 * this.keys.forward * along / car.mass * dt);
      car.vx = o.sn * v; car.vz = o.cs * v; car.w = 0;
      car.neutral = true;
      car.pushed = 0.1;
      this.parkedCars.wake(car);
      return;
    }
  }

  // A shoved parked car kept out of the buildings, walls and posts around it, losing the speed it had into them
  settleParked(p) {
    const o = p.collider.obb;
    const body = collisionBody('car', 0, p.yaw);
    body.hx = p.halfW; body.hz = p.halfL;
    const contact = this._settleContact ??= { nx: 0, nz: 0, depth: 0 };
    const y = p.collider.minY + 0.05;
    const airborne = p.tumble && !p.tumble.rested && p.tumble.p.y - p.tumble.body.h > p.collider.minY + 0.6;
    for (const c of this.nearColliders(o.cx, o.cz, p.halfL + 6)) {
      if (c === p.collider || c.parked || c.knock?.down) continue;
      // what a car driven at that speed goes over (a pump island's curb, a fallen limb) a shoved one goes over too
      if (c.stepOn && c.stepOn(o.cx, o.cz, y, 'car', 0.6 + 0.055 * Math.hypot(p.vx, p.vz))) continue;
      if (!buildingContact(c, o.cx, y, o.cz, body, contact)) continue;
      const { nx, nz, depth } = contact;
      // a hydrant, sign, mailbox or pole it runs into fast enough goes over as it would for a car driven into it
      // (knockdowns.js), and takes some of its speed
      // (not one a wreck's flying over, up off the ground)
      if (c.knock && airborne) continue;
      if (c.knock && this.knockdowns && p.vx * p.vx + p.vz * p.vz > 2.5 * 2.5) {
        const felled = this.knockdowns.hit(c, -(p.vx * nx + p.vz * nz), p.mass, p.vx, p.vz);
        if (felled) { p.vx *= felled.keep; p.vz *= felled.keep; continue; }
      }
      o.cx += nx * depth; o.cz += nz * depth;
      const vn = p.vx * nx + p.vz * nz;
      if (vn < 0) {
        p.vx -= nx * vn * 1.15; p.vz -= nz * vn * 1.15;
        p.w *= 0.6;
      }
    }
  }

  // A box that moved (a parked car shoved along) is found from the cells it's in now as well
  refreshCollider(c) {
    if (!this._colliderCells) return;
    const CELL = 48;
    for (let ix = Math.floor(c.minX / CELL); ix <= Math.floor(c.maxX / CELL); ix++) {
      for (let iz = Math.floor(c.minZ / CELL); iz <= Math.floor(c.maxZ / CELL); iz++) {
        const k = (ix + 4096) * 8192 + (iz + 4096);
        let list = this._colliderCells.get(k);
        if (!list) this._colliderCells.set(k, (list = []));
        if (!list.includes(c)) list.push(c);
      }
    }
  }

  // Pose the skinned characters once every entity has moved: the pedestrian's rig walks (or runs, turns, jumps) it to
  // where it now is, planting its feet on the ground; the cyclist sits on the bike, hands on the grips, feet on the
  // pedals, helmet on its head
  poseCharacters(dt, focusPos = null) {
    const focus = focusPos || this.getActiveEntity()?.position;
    const maxDistSq = 320 * 320;

    const p = this.entities.person;
    if (p) {
      const dx = focus ? p.position.x - focus.x : 0;
      const dz = focus ? p.position.z - focus.z : 0;
      const c = this.entities.car;
      if (this.activeMode === 'car' && c?.riderPose && (!p.riding || p.riding === 'car')) {
        // on a motorbike or a scooter: sat on it (or standing on its deck), helmet on
        p._charHidden = false;
        const pedalled = PEDALLED[this.carLook?.kind];
        if (pedalled) {
          // a bicycle or an e-bike taken from the bike lane: sat on its saddle, hands on its bars, feet going round
          // with its pedals as it's ridden (about 0.9 turns a second at 5 m/s through a middle gear), still when it
          // coasts or stops
          const push = this.keys.forward && c.speed > -0.2;
          if (push) c.pedalPhase = (c.pedalPhase || 0) + dt * Math.max(2.2, Math.min(9, Math.abs(c.speed) * 1.15));
          p.rig.ride(c.chassisPivot, c.pedalPhase || 0, pedalled);
        } else p.rig.perch(c.chassisPivot, c.riderPose);
        p.crowd.begin();
        p.crowd.add(p.rig, 0);
        p.crowd.end();
        const h = c.riderMesh;
        h.visible = true;
        h.position.copy(p.rig.headPosition);
        h.quaternion.copy(p.rig.headQuaternion);
        h.scale.setScalar(p.rig.s);
        h.updateMatrixWorld(true);
        placeEarbuds(p.earbuds, p.rig, this.earbuds && !h.isMesh); // not under a helmet
        if (p.cap) { p.cap.removeFromParent(); p.cap = null; }
      } else if (!p.riding && !p.onBus && (this.activeMode === 'person' || dx * dx + dz * dz <= maxDistSq)) {
        p._charHidden = false;
        if (p.mesh) p.mesh.visible = true;
        const groundY = this.personFloor(p.position.x, p.position.z);
        const air = p.position.y - groundY;
        const jumpAir = p.jumping ? Math.max(0.006, air) : p.jumpPrep > 0 ? -(1 - p.jumpPrep / 0.085) : air > 0.3 ? air : 0;
        if (p.golf || p.fishing) p.rig.perch(this._sitRoot(p), (p.golf || p.fishing).pose);
        else if (p.sitting) p.rig.perch(this._sitRoot(p), this._sitPose(p.sitting));
        else if (p.swing) p.rig.perch(p.swing.root, p.swing.pose);
        else if (p.chute) p.rig.skydive(dt, p.position.x, p.position.y + 0.5 + 0.45 * p.chute.open, p.position.z, p.heading, p.chute.flat || 0, p.chute.bank || 0, p.chute.track || 0, p.chute.open);
        else if (p.fallen?.getUp >= 0) p.rig.update(dt, p.position.x, p.position.z, p.heading, personGround, this, 0, true, DIVE_GET_UP + p.fallen.getUp);
        else if (p.swimming) p.rig.swim(dt, p.position.x, (waterLevel(p.position.x, p.position.z) ?? p.position.y + 1) + Math.min(0, p.position.y + 1 - (waterLevel(p.position.x, p.position.z) ?? p.position.y + 1)), p.position.z, p.heading, Math.min(1, Math.abs(p.speed) / 1.8));
        else if (!p.fallen) p.rig.update(dt, p.position.x, p.position.z, p.heading, personGround, this, jumpAir);
        p.crowd.begin();
        p.crowd.add(p.rig, 0);
        p.crowd.end();
        placeEarbuds(p.earbuds, p.rig, this.earbuds && this.activeMode === 'person');
        if (p.cap) { p.cap.removeFromParent(); p.cap = null; }
        if (!this._capsGone) { this._capsGone = true; for (const c of this.scene.children.filter((o) => o.name.startsWith('PlayerCap'))) c.removeFromParent(); }
      } else if (!p._charHidden) {
        p.earbuds.visible = false;
        if (p.cap) { p.cap.removeFromParent(); p.cap = null; }
        p.rig.placed = false;
        p.crowd.begin();
        p.crowd.end();
        if (p.crowd.updates > 2) {
          if (p.mesh) p.mesh.visible = false;
          p._charHidden = true;
        }
      }
    }

    const b = this.entities.cyclist;
    if (b) {
      const dx = focus ? b.position.x - focus.x : 0;
      const dz = focus ? b.position.z - focus.z : 0;
      if (this.activeMode === 'cyclist' || (!b.leftEmpty && dx * dx + dz * dz <= maxDistSq)) {
        if (b.helmet) b.helmet.visible = true;
        const moved =
          this.activeMode === 'cyclist' ||
          b._riderHidden ||
          b._posedX !== b.position.x ||
          b._posedY !== b.position.y ||
          b._posedZ !== b.position.z ||
          b._posedH !== b.heading ||
          b._posedLean !== b.leanAngle ||
          b._posedPedal !== b.pedalPhase;
        b._riderHidden = false;
        if (moved) {
          b.riderRig.ride(b.leanPivot, b.pedalPhase, b.bikeFrame);
          b.riderCrowd.begin();
          b.riderCrowd.add(b.riderRig, 0);
          b.riderCrowd.end();
          b.helmet.quaternion.copy(b.riderRig.headQuaternion);
          b.helmet.position.set(0, 0.175, -0.012).applyQuaternion(b.helmet.quaternion).add(b.riderRig.headPosition);
          placeEarbuds(b.earbuds, b.riderRig, this.earbuds && this.activeMode === 'cyclist');
          b._posedX = b.position.x;
          b._posedY = b.position.y;
          b._posedZ = b.position.z;
          b._posedH = b.heading;
          b._posedLean = b.leanAngle;
          b._posedPedal = b.pedalPhase;
        }
      } else if (b.helmet && this.activeMode === 'person' && this.entities.person.fallen && b._thrown) {
        // Lamp: thrown off it, the helmet stays on the rider's head till they're up again (the bike's own rider figure
        // put away, as below)
        const p = this.entities.person;
        if (!b._riderHidden) {
          b.riderCrowd.begin();
          b.riderCrowd.end();
          if (b.riderCrowd.updates > 2) { b.earbuds.visible = false; b._riderHidden = true; b._posedX = NaN; }
        }
        b.helmet.visible = true;
        p.rig.headTransform(b.helmet.position, b.helmet.quaternion);
        b.helmet.position.add(_helmetUp.set(0, 0.175, -0.012).applyQuaternion(b.helmet.quaternion));
      } else if (b._thrown) {
        // up again: the helmet's off (as when they step off it), the bike standing where it stopped
        b._thrown = false;
        if (b.helmet) b.helmet.visible = false;
      } else if (!b._riderHidden) {
        b.riderCrowd.begin();
        b.riderCrowd.end();
        if (b.riderCrowd.updates > 2) {
          if (b.helmet) b.helmet.visible = false;
          b.earbuds.visible = false;
          b._riderHidden = true;
          b._posedX = NaN;
        }
      }
    }

    const k = this.entities.kayak;
    if (k) {
      const dx = focus ? k.position.x - focus.x : 0;
      const dz = focus ? k.position.z - focus.z : 0;
      // the paddler is in it only while the player paddles it, or has left it with someone still in it
      const manned = this.activeMode === 'kayak' || !k.leftEmpty;
      if (manned && (this.activeMode === 'kayak' || dx * dx + dz * dz <= maxDistSq)) {
        k._paddlerHidden = false;
        // (in a canoe or a rowboat, on its seat; the rower turned to face the stern: player-boats.js)
        k.paddlerRig.paddle(k.open?.root ?? k.tiltPivot, k.seat, k.hands, k.twist, k.boat === 'motorboat' || !!k.open?.chair);
        k.paddlerCrowd.begin();
        k.paddlerCrowd.add(k.paddlerRig, 0);
        k.paddlerCrowd.end();
        placeEarbuds(k.earbuds, k.paddlerRig, this.earbuds && this.activeMode === 'kayak');
        if (k.cap) { k.cap.removeFromParent(); k.cap = null; }
      } else if (!k._paddlerHidden) {
        if (k.cap) { k.cap.removeFromParent(); k.cap = null; }
        k.paddlerCrowd.begin();
        k.paddlerCrowd.end();
        k.earbuds.visible = false;
        if (k.paddlerCrowd.updates > 2) k._paddlerHidden = true;
      }
    }
  }

  update(dt, elapsed, focusPos = null) {
    const heli = this.entities.helicopter;
    // the rotors turn while it's flown or still coming down on its own, and wind down once it stands empty on its floor
    const flying = this.activeMode === 'helicopter' || heli.coasting
      || heli.position.y - this.helicopterFloor(heli, heli.position.y, false) > 0.3;
    heli.rotorSpin = Math.max(0, Math.min(1, (heli.rotorSpin ?? 1) + (flying ? dt * 0.8 : -dt * 0.25)));
    heli.mainRotorPivot.rotation.y = (heli.mainRotorPivot.rotation.y + dt * MAIN_ROTOR.rate * heli.rotorSpin) % (Math.PI * 2);
    heli.tailRotorPivot.rotation.x = (heli.tailRotorPivot.rotation.x + dt * TAIL_ROTOR.rate * heli.rotorSpin) % (Math.PI * 2);
    // the blades blur over the angle they turn while a camera's shutter is open: half the frame (a 180° shutter)
    heli.mainRotorDisc.sweep.value = dt * 0.5 * MAIN_ROTOR.rate * heli.rotorSpin;
    heli.tailRotorDisc.sweep.value = dt * 0.5 * TAIL_ROTOR.rate * heli.rotorSpin;

    // (a motorboat's wake goes on spreading and dies away once it's left)
    const boat = this.entities.kayak;
    if (boat?.wake && !(this.activeMode === 'kayak' && boat.boat === 'motorboat')) boat.wake.update(dt);

    if (this.activeMode === 'person') {
      this.updatePerson(dt, elapsed);
      const p = this.entities.person;
      if (!p.riding && !p.sitting && !p.swing && !p.golf && !p.fishing && !p.onBus) this.trainStrike(p, 0.4);
    } else if (this.entities.person.riding) {
      // In something: carried along with it, out of sight
      const p = this.entities.person;
      p.position.copy(this.entities[p.riding].position);
      p.speed = 0;
    }

    if (this.activeMode === 'car') {
      this._motoThrow = 0;
      const c = this.entities.car, px = c.position.x, pz = c.position.z, py = c.position.y;
      this.updateCar(dt, elapsed);
      this.pools?.trap(c, px, py, pz, dt);
      if (this._motoThrow) this.throwMotoRider(this._motoThrow);
    } else if (this.activeMode === 'cyclist') {
      this._riderThrow = 0;
      const b = this.entities.cyclist, px = b.position.x, pz = b.position.z, py = b.position.y;
      this.updateCyclist(dt, elapsed);
      this.pools?.trap(b, px, py, pz, dt);
      if (this._riderThrow) this.throwRider(this._riderThrow);
      else this.trainStrike(b, 0.5);
    } else if (this.activeMode === 'helicopter') {
      this.updateHelicopter(dt, elapsed);
    } else if (this.activeMode === 'kayak') {
      this.updateKayak(dt, elapsed);
    }
    // a car left on the track (standing or rolling on its own) is shoved by a train as the driven one is, and rolls on
    // from it
    const left = this.entities.car;
    // (not the train they drive, left standing: it's the train)
    if (this.activeMode !== 'car' && left && !left.train && this.railways?.trains?.length) {
      this.collideTrains(left);
      if (Math.abs(left.speed) > 0.05 || Math.hypot(left.vx || 0, left.vz || 0) > 0.05) left.coasting = true;
    }
    this.coastEmpty(dt);
    this.driftBoats(dt, elapsed);

    // what the player isn't in, far from every player's view, isn't drawn (the map's marker still says where it is);
    // in split screen the other player may be near it
    const focus = focusPos || this.getActiveEntity().position;
    const view = (this._view ??= { x: 0, z: 0, at: 0 });
    view.x = focus.x; view.z = focus.z; view.at = elapsed;
    VIEWS.add(this);
    for (const key in FAR_HIDDEN) {
      const e = this.entities[key];
      if (!e?.mesh) continue;
      let far = key !== this.activeMode;
      for (const m of VIEWS) {
        if (!far) break;
        const v = m._view;
        if (!v || Math.abs(v.at - elapsed) > 1) continue;
        const r = FAR_HIDDEN[key], dx = e.position.x - v.x, dz = e.position.z - v.z;
        if (dx * dx + dz * dz < r * r) far = false;
      }
      if (far && e.mesh.visible) { e.mesh.visible = false; e._farHidden = true; }
      else if (!far && e._farHidden) { e.mesh.visible = true; e._farHidden = false; }
    }

    for (const key of Object.keys(this.entities)) {
      const e = this.entities[key];
      e.mesh.position.copy(e.position);
      // Lamp: a car or bike tilts with the slope under its wheels (terrain.js); yaw first, then pitch and roll
      if (e.type === 'car' || e.type === 'cyclist') {
        // standing just where it stood last frame (the car and bike left parked, mostly): the same tilt as then
        const t = e._tilt ??= { x: NaN, y: NaN, z: NaN, h: NaN, pitch: 0, roll: 0 };
        if (!e.airborne && t.x === e.position.x && t.y === e.position.y && t.z === e.position.z && t.h === e.heading) {
          e.mesh.rotation.set(-t.pitch, e.heading, e.type === 'car' ? -t.roll : 0, 'YXZ');
          continue;
        }
        let [pitch, roll] = groundTilt(e.position.x, e.position.z, e.heading, e.type === 'car' ? 4.2 : 1.6, e.type === 'car' ? 1.8 : 0.4);
        // (Lamp: steep only because a bridge's deck stands over part of it, under the deck: the ground it's on, as its
        // height has it, not the deck over its nose)
        if (!e.airborne && (Math.abs(pitch) > 0.45 || Math.abs(roll) > 0.45)) {
          const L = e.type === 'car' ? 2.1 : 0.8, W = e.type === 'car' ? 0.9 : 0.2, s = Math.sin(e.heading), co = Math.cos(e.heading);
          const g = (dx, dz) => this.getGroundHeight(e.position.x + dx, e.position.z + dz, e.type === 'car' ? 'car' : 'cyclist', e.position.y);
          pitch = Math.atan2(g(s * L, co * L) - g(-s * L, -co * L), L * 2);
          roll = Math.atan2(g(-co * W, s * W) - g(co * W, -s * W), W * 2);
        }
        if (e.type === 'car') {
          // in the air it holds the attitude it left with, the nose following its path; on the stadium's stands the
          // slope is the stands' own (carSurface), not the dug ground's under them
          if (e.airborne || e.tumble) {
            if (!e.tumble) e.airRoll *= Math.exp(-dt * 1.5);
            pitch = e.airPitch; roll = e.airRoll;
          } else if (carSurface(e.position.x, e.position.z) !== null || this.rampTop(e.position.x, e.position.z) > -Infinity
            || this.parking?.inside(e.position.x, e.position.z)
            || this.rampTop(e.position.x + Math.sin(e.heading) * 2.1, e.position.z + Math.cos(e.heading) * 2.1) > -Infinity
            || this.rampTop(e.position.x - Math.sin(e.heading) * 2.1, e.position.z - Math.cos(e.heading) * 2.1) > -Infinity
            || this.onTrailerRamp(e.position.x, e.position.z, e.position.y, Math.sin(e.heading), Math.cos(e.heading))) {
            const s = Math.sin(e.heading), co = Math.cos(e.heading), g = (dx, dz) => this.getGroundHeight(e.position.x + dx, e.position.z + dz, 'car');
            pitch = Math.atan2(g(s * 2.1, co * 2.1) - g(-s * 2.1, -co * 2.1), 4.2);
            roll = Math.atan2(g(-co * 0.9, s * 0.9) - g(co * 0.9, -s * 0.9), 1.8);
          }
          e.groundPitch = e.airborne || e.tumble ? e.groundPitch : pitch;
          e.groundRoll = e.airborne || e.tumble ? e.groundRoll : roll;
        }
        e.mesh.rotation.set(-pitch, e.heading, e.type === 'car' ? -roll : 0, 'YXZ');
        // (a tug's carts behind it, where it's drawn now)
        if (e.carts) this.poseCarts(e);
        // (its soft shadow on the road, carried with the model: tipped well over or up off the ground it stood up beside
        // the wheels, so it's hidden till it's back down; the sun's shadow is the car's still)
        if (e.contactShadow) {
          const tipped = e.tumble && (Math.abs(pitch) > 0.45 || Math.abs(roll) > 0.45 || e.tumble.now > 0.3);
          e.contactShadow.visible = !tipped;
        }
        // tumbling in a crash, turned about its centre of mass, not the ground under its wheels
        if (e.tumble) {
          const H = e.tumble.body.h, v = (this._com ??= new THREE.Vector3()).set(0, H, 0).applyEuler(e.mesh.rotation);
          e.mesh.position.y += H - v.y; e.mesh.position.x -= v.x; e.mesh.position.z -= v.z;
          t.x = NaN;
          continue;
        }
        t.x = e.position.x; t.y = e.position.y; t.z = e.position.z; t.h = e.heading; t.pitch = pitch; t.roll = roll;
      } else {
        e.mesh.rotation.y = e.heading;
      }
    }

    // Modulate clustered vehicle & bike lights by time of day (off during Midday & Golden Hour; fade in at Dusk & Night)
    const glow = cityUniforms && cityUniforms.uInteriorGlow ? cityUniforms.uInteriorGlow.value : 0.48;
    const beamScale = Math.min(1.28, Math.max(0.0, (glow - 0.60) * 1.45));
    const car = this.entities.car;
    if (car.headLights) {
      // (a bike, a scooter or a board taken: one lamp, the pair's second dark; a hoverboard none)
      const lamps = !car.bike ? 2 : this.carLook?.kind === 'hoverboard' ? 0 : 1;
      car.headLights.forEach((spot, i) => {
        // Accelerating does not change the headlamp output or range.
        spot.intensity = i < lamps ? HEADLIGHTS.intensity * beamScale : 0;
      });
    }
    const bike = this.entities.cyclist;
    if (bike.headLight) {
      const bikeActive = this.activeMode === 'cyclist';
      bike.headLight.intensity = bikeActive ? 115 * beamScale : 0;
    }

    this.poseCharacters(dt, focusPos);
  }

  // Knocked off the bike or down by a car: the player's body goes limp, flung by (vx, vy, vz), and gets up where it
  // came to rest (through the push-up of a dive); the controls do nothing meanwhile
  knockDown(vx, vy, vz, spin = 0, tip = 0) {
    const p = this.entities.person;
    if (p.fallen && p.rig.ragdolling) {
      // a car still pushing the body knocks it on once, not every frame it touches
      if (p.rig.rag.time - (p.fallen.kick ?? -1) > 0.5) p.rig.kickRagdoll(vx * 0.6, vy * 0.5, vz * 0.6);
      p.fallen.kick = p.rig.rag.time;
      return;
    }
    if (!p.rig.placed) p.rig.reset(p.position.x, p.position.z, p.heading, personGround, this);
    p.rig.startRagdoll(vx, vy, vz, spin, tip);
    // how it was flung, for the jump camera to cut to the side of a big one
    p.fallen = { getUp: -1, launch: { vx, vy, vz, looked: false } };
    p.speed = p.verticalVel = 0;
    p._charHidden = false;
    if (p.mesh) p.mesh.visible = true;
  }

  // Thrown over the handlebars of a bike that hit something hard at `speed` (or off it the way (hx, hz) a car hit
  // it): the bike stays where it stopped and the player lands on foot
  throwRider(speed, hx = 0, hz = 0) {
    const b = this.entities.cyclist, p = this.entities.person;
    const sn = Math.sin(b.heading), cs = Math.cos(b.heading);
    p.riding = null;
    b.leftEmpty = true;
    b._thrown = true; // (its helmet goes with the rider till they're up: poseCharacters)
    p.position.set(b.position.x + sn * 0.2, b.position.y, b.position.z + cs * 0.2);
    p.heading = b.heading;
    p.rig.reset(p.position.x, p.position.z, p.heading, personGround, this);
    this.setMode('person');
    b.speed = 0;
    const v = speed * 0.85;
    if (hx || hz) this.knockDown(sn * v * 0.5 + hx, 2 + speed * 0.15, cs * v * 0.5 + hz, (hash01(speed) - 0.5) * 4, 0.8);
    else this.knockDown(sn * v, 1.8 + speed * 0.12, cs * v, (hash01(speed) - 0.5) * 2, 1.6 + speed * 0.25);
  }

  // Off a motorbike that crashed hard at `speed`: over the bars into a wall, or the way (hx, hz) a car knocked them;
  // the bike stays where it stopped, empty, to get back on
  // `bailing`: jumped off it (bailOut), already on foot
  throwMotoRider(speed, hx = 0, hz = 0, bailing = false) {
    const c = this.entities.car, p = this.entities.person;
    if (!c?.bike || (this.activeMode !== 'car' && !bailing)) return;
    const sn = Math.sin(c.heading), cs = Math.cos(c.heading);
    p.riding = null;
    c.leftEmpty = true;
    p.position.set(c.position.x + sn * 0.3, c.position.y + 0.4, c.position.z + cs * 0.3);
    p.heading = c.heading;
    p.rig.reset(p.position.x, p.position.z, p.heading, personGround, this);
    this.stopCar(c);
    if (this.activeMode !== 'person') this.setMode('person');
    const v = speed * 0.9;
    if (hx || hz) this.knockDown(sn * v * 0.4 + hx, 2.4 + speed * 0.15, cs * v * 0.4 + hz, (hash01(speed) - 0.5) * 4, 0.9);
    else this.knockDown(sn * v, 2.6 + speed * 0.14, cs * v, (hash01(speed) - 0.5) * 2, 2 + speed * 0.2);
    log(`[moto] thrown off at ${Math.round(speed * 2.237)} mph`);
  }

  // Out of something still moving (enterOrExit's `jump`), once on foot: out of the helicopter's door falling, under a
  // parachute that opens a moment later from high up ('chute') or straight down from low ('drop'); out of a moving car
  // thrown as it carried them ('thrown'), tumbling limp to a stop. What they left goes on without them (coastEmpty).
  bailOut(kind) {
    const p = this.entities.person;
    if (kind === 'thrown') {
      const c = this.entities.car;
      // off a two-wheeler: over its bars, and it falls still where they left it (stopCar), not rolling on to be found
      // later at its old speed
      if (c.bike) { this.throwMotoRider(Math.hypot(c.speed, c.vx || 0, c.vz || 0), 0, 0, true); return; }
      const sn = Math.sin(c.heading), cs = Math.cos(c.heading);
      const vx = sn * c.speed + (c.vx || 0), vz = cs * c.speed + (c.vz || 0), v = Math.hypot(vx, vz);
      // out of the driver's door, on the car's left, pushed a little away from it
      p.position.set(c.position.x + cs * 1.1, c.position.y + 0.5, c.position.z - sn * 1.1);
      p.heading = c.heading;
      // (out of one in the air, from its floor up there: the body's pose is set standing on the car's floor, not the
      // ground under it, and falls from there)
      const up = c.airborne || c.tumble, floor = c.position.y + 0.3;
      p.rig.reset(p.position.x, p.position.z, p.heading, up ? () => floor : personGround, this);
      c.leftEmpty = true;
      c.coasting = true;
      this.knockDown(vx * 0.92 + cs * 2.2, 1.4 + v * 0.06 + (c.airborne || c.tumble ? c.vy || 0 : 0), vz * 0.92 - sn * 2.2, (hash01(v) - 0.5) * 5, 0.6 + v * 0.05);
      log(`[car] jumped out at ${Math.round(v * 2.237)} mph`);
      return;
    }
    const h = this.entities.helicopter;
    const sn = Math.sin(h.heading), cs = Math.cos(h.heading);
    p.position.set(h.position.x + cs * 1.6, h.position.y + 0.4, h.position.z - sn * 1.6);
    p.heading = h.heading;
    p.speed = h.speed * 0.9;
    p.verticalVel = Math.min(0, h.verticalSpeed);
    p.grounded = false;
    // the canopy opens when the player pulls it (the jump button, pressed afresh: one held to climb doesn't count)
    p.chute = kind === 'chute' ? { t: 0, open: 0, pulled: false, held: !!this.keys.up, vx: sn * h.speed, vz: cs * h.speed, sway: 0 } : null;
    if (p.chute) {
      // the camera falls back and looks up past the player to take in the canopy (eased in updateChute, back on landing)
      p.walkCamera = true;
    }
    p.rig.reset(p.position.x, p.position.z, p.heading, personGround, this);
    h.coasting = true;
    log(kind === 'chute' ? `[helicopter] jumped out ${Math.round(h.position.y - this.helicopterFloor(h, h.position.y))} m up with a parachute` : '[helicopter] jumped down');
  }

  // A round canopy in maize and blue panels on its shroud lines, made the first time it's needed
  parachute() {
    if (this._chuteMesh) return this._chuteMesh;
    const root = new THREE.Group();
    const geo = new THREE.SphereGeometry(3.4, 16, 6, 0, Math.PI * 2, 0, Math.PI * 0.42).toNonIndexed();
    geo.scale(1, 0.62, 1);
    const n = geo.attributes.position.count, col = new Float32Array(n * 3);
    const a = new THREE.Color(0xffcb05), b = new THREE.Color(0x00274c); // (already linear: three converts a hex as it's set)
    for (let i = 0; i < n; i += 3) {
      const x = (geo.attributes.position.getX(i) + geo.attributes.position.getX(i + 1) + geo.attributes.position.getX(i + 2)) / 3;
      const z = (geo.attributes.position.getZ(i) + geo.attributes.position.getZ(i + 1) + geo.attributes.position.getZ(i + 2)) / 3;
      const k = Math.floor(((Math.atan2(z, x) / (Math.PI * 2)) + 1) * 16) % 2 ? b : a;
      for (let j = 0; j < 3; j++) col.set([k.r, k.g, k.b], (i + j) * 3);
    }
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    const canopy = new THREE.Mesh(geo, new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.8, side: THREE.DoubleSide }));
    canopy.castShadow = true;
    canopy.position.y = 4.6;
    root.add(canopy);
    // the shroud lines, from the canopy's edge down to the harness at the shoulders
    const pts = [], rim = 3.4 * Math.sin(Math.PI * 0.42), rimY = 4.6 + 3.4 * 0.62 * Math.cos(Math.PI * 0.42);
    for (let i = 0; i < 12; i++) {
      const t = (i / 12) * Math.PI * 2;
      pts.push(Math.cos(t) * rim, rimY, Math.sin(t) * rim, (i % 2 ? 0.18 : -0.18), 1.45, 0);
    }
    const lines = new THREE.LineSegments(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(pts, 3)),
      new THREE.LineBasicNodeMaterial({ color: 0xdddddd }));
    root.add(lines);
    root.visible = false;
    this.scene.add(root);
    this._chuteMesh = root;
    return root;
  }

  // Under the parachute: falling free for a moment, then the canopy opens and slows the fall to a glide. Forward
  // speeds it up, back slows it, and left and right turn it; on the ground the player is on foot again.
  updateChute(dt) {
    const p = this.entities.person, ch = p.chute, mesh = this.parachute();
    ch.t += dt;
    if (!this.keys.up) ch.held = false;
    // each fresh press of jump opens the canopy, or folds it away to fall free again (a hidden trick: no hint says so)
    if (this.keys.up && !ch.held && ch.t > 0.3) {
      ch.held = true;
      ch.pulled = !ch.pulled;
      log(ch.pulled ? '[parachute] opened' : '[parachute] folded away');
    }
    ch.open = ch.pulled ? Math.min(1, ch.open + dt * 1.6) : Math.max(0, ch.open - dt * 2.2);
    // the camera: above and behind in free fall, looking down at the body; under the canopy, back and level with
    // the harness, looking up between the body and the canopy so both stay in frame
    const w = p.walkCamera, e = Math.min(1, dt * 3);
    if (w) {
      p.chaseDistance += (6 + 7 * ch.open - p.chaseDistance) * e;
      p.chaseHeight += (3.2 - 2.4 * ch.open - p.chaseHeight) * e;
      p.cameraTargetOffset.y += (-1.4 + 3.6 * ch.open - p.cameraTargetOffset.y) * e;
    }
    // steering: in free fall the body turns quickly and tracks forward (lean in, glide up to about 30 m/s, or back
    // off to drift backwards); under the canopy it turns slowly and glides on its own
    const turn = (this.keys.left || 0) - (this.keys.right || 0);
    const fwd = (this.keys.forward || 0) - (this.keys.backward || 0);
    const free = 1 - ch.open;
    p.heading += turn * (2.6 * free + 0.9 * ch.open) * dt;
    ch.sway += (turn * 0.35 - ch.sway) * Math.min(1, dt * 2);
    ch.bank = (ch.bank || 0) + (turn * 0.45 - (ch.bank || 0)) * Math.min(1, dt * 4);
    ch.flat = Math.max(0, Math.min(1, (ch.flat || 0) + dt * (ch.pulled ? -2.5 : 2.4)));
    // tracking (forward in free fall): arms swept back, the body dives head-down and trades fall for speed ahead
    ch.track = (ch.track || 0) + (Math.max(0, fwd) * (ch.pulled ? 0 : 1) - (ch.track || 0)) * Math.min(1, dt * 3);
    const glide = free * (fwd < 0 ? 3 + 6 * fwd : 3 + 27 * fwd) + ch.open * (6 + 4 * fwd);
    const k = Math.min(1, dt * (2.6 * free + ch.open * 1.5));
    ch.vx += (Math.sin(p.heading) * glide - ch.vx) * k;
    ch.vz += (Math.cos(p.heading) * glide - ch.vz) * k;
    p.position.x += ch.vx * dt;
    p.position.z += ch.vz * dt;
    // (as the person, so the town's edge remembers them as it does on foot)
    this.resolveHorizontalCollision(p.position, 0.48, null, p);
    // free fall, then the canopy's drag down to about 5 m/s
    p.verticalVel = Math.max(-50 + 16 * ch.track, p.verticalVel - 14.5 * dt);
    if (p.verticalVel < -50 + 16 * ch.track) p.verticalVel += (-50 + 16 * ch.track - p.verticalVel) * Math.min(1, dt * 2);
    if (ch.open > 0) p.verticalVel += (-4.8 - p.verticalVel) * Math.min(1, dt * 4 * ch.open);
    p.position.y += p.verticalVel * dt;
    // the speed ahead, which also swings the camera back behind the way the body faces, so forward is away from it
    p.speed = Math.hypot(ch.vx, ch.vz);
    mesh.visible = ch.open > 0;
    mesh.position.copy(p.position);
    mesh.rotation.set(0, p.heading, 0);
    mesh.rotateZ(-ch.sway);
    mesh.scale.set(0.2 + 0.8 * ch.open, 0.35 + 0.65 * ch.open, 0.2 + 0.8 * ch.open);
    // the scene's matrices update only for the moving things main.js lists, so this one places itself
    mesh.updateMatrixWorld(true);
    // coming down on a building, its roof (personRoof)
    const groundY = Math.max(this.getGroundHeight(p.position.x, p.position.z, 'person'),
      this.personRoof(p.position.x, p.position.z, p.position.y - p.verticalVel * dt));
    this.groundShadow(p, groundY);
    if (p.position.y <= groundY) {
      this.groundShadow(p, groundY);
      const fall = -p.verticalVel;
      p.position.y = groundY;
      p.speed = 0;
      this.dropChute();
      p.grounded = true;
      if (fall > 9) {
        // never pulled (or too late): a splat, flat out for a few seconds before getting up
        log(`[parachute] ${ch.pulled ? 'came down hard' : 'splat'} at ${Math.round(fall)} m/s`);
        this.knockDown(ch.vx * 0.3, 0.6, ch.vz * 0.3, 0, 1.4);
        p.fallen.wait = Math.min(1.5, 0.3 + fall * 0.03);
      } else {
        log('[parachute] landed');
        p.verticalVel = 0;
      }
    }
  }

  // The soft shadow under the player's feet stays on the ground under them, fading as they rise above it (a jump, a
  // fall from the helicopter) instead of riding along at their feet in the air
  groundShadow(p, groundY) {
    const sh = p._footShadow ??= p.mesh.children.find((c) => c.renderOrder === 998);
    if (!sh) return;
    const up = Math.max(0, p.position.y - groundY);
    sh.position.y = 0.02 - up;
    sh.visible = up < 6;
    sh.scale.setScalar(1 + up * 0.15);
    sh.material.opacity = 1;
    sh.updateMatrixWorld(true);
  }

  // Back to the walking camera's own framing (not a copy taken as the fall began, which a fall cut short by a change
  // of the game's code could leave set to the canopy's: the player low in the frame, looking up past them)
  walkCamera(p) {
    p.chaseDistance = WALK_CAMERA.d;
    p.chaseHeight = WALK_CAMERA.h;
    p.cameraTargetOffset.y = WALK_CAMERA.y;
    p.walkCamera = null;
  }

  dropChute() {
    const p = this.entities.person;
    p.chute = null;
    if (this._chuteMesh) this._chuteMesh.visible = false;
    p.walkCamera = null; // updatePerson eases the camera back to walking
  }

  // What the player got out of while it was moving: the car rolls on, slowing, until it stops or hits something; the
  // helicopter, its rotor still turning, sinks to the ground
  coastEmpty(dt) {
    const c = this.entities.car;
    // (got out of with the nitrous open or through a burnout: it shuts, its flame out, and the wheels stop)
    if (c && this.activeMode !== 'car' && (c.nos?.on || c.burnout)) {
      if (c.nos) { c.nos.on = 0; c.nos.wanted = c.nos.closed = false; }
      c.nosFlames?.userData.update(0);
      c.burnout = c.spinSpeed = 0;
    }
    if (c?.coasting && this.activeMode !== 'car') {
      // (riding out a crash, it's the simulation that moves it: tumbleStep)
      if (c.tumble) { c.speed = 0; c.vx = 0; c.vz = 0; c.angularVel = 0; }
      const sp = Math.sign(c.speed) * Math.max(0, Math.abs(c.speed) - 2.2 * dt);
      c.speed = sp;
      c.vx = (c.vx || 0) * Math.max(0, 1 - dt * 3);
      c.vz = (c.vz || 0) * Math.max(0, 1 - dt * 3);
      c.heading += (c.angularVel || 0) * dt;
      c.angularVel = (c.angularVel || 0) * Math.max(0, 1 - dt * 2);
      const sn = Math.sin(c.heading), cs = Math.cos(c.heading);
      const px = c.position.x, pz = c.position.z;
      c.position.x += (sn * sp + c.vx) * dt;
      c.position.z += (cs * sp + c.vz) * dt;
      // on the ground or a roof it was on, as when driven; left in the air it falls on until it lands
      this.carVertical(c, dt, px, pz);
      const body = collisionBody('car', 1.2, c.heading, 0, c), hit = this._coastContact ??= { nx: 0, nz: 0, depth: 0 };
      for (const k of this.nearColliders(c.position.x, c.position.z, 8)) {
        if (isStadium(k) || k.parked || k.thin || this._carStanding?.has(k)) continue;
        if (buildingContact(k, c.position.x, c.position.y, c.position.z, body, hit)) {
          c.position.x += hit.nx * hit.depth;
          c.position.z += hit.nz * hit.depth;
          c.speed *= -0.15;
          c.vx = c.vz = 0;
        }
      }
      if (c.trailer) { this.towTrailer(c, Math.max(dt, 1e-3)); this.poseTrailer(c, dt); }
      // (and the car on a tow truck's lift comes along behind it: special-vehicles.js)
      if (c.lifted) liftStep(c, dt, this);
      if (!c.airborne && Math.abs(c.speed) < 0.05 && Math.hypot(c.vx, c.vz) < 0.05) { c.coasting = false; this.stopCar(c); }
    }
    const h = this.entities.helicopter;
    if (h?.coasting && this.activeMode !== 'helicopter') {
      h.speed *= Math.max(0, 1 - dt * 0.6);
      h.verticalSpeed += (-7 - h.verticalSpeed) * Math.min(1, dt * 1.5);
      h.position.x += Math.sin(h.heading) * h.speed * dt;
      h.position.z += Math.cos(h.heading) * h.speed * dt;
      const lastY = h.position.y;
      h.position.y += h.verticalSpeed * dt;
      const floor = this.helicopterFloor(h, lastY);
      h.pitchAngle *= Math.max(0, 1 - dt * 2);
      h.rollAngle *= Math.max(0, 1 - dt * 2);
      h.tiltPivot.rotation.x = h.pitchAngle;
      h.tiltPivot.rotation.z = h.rollAngle;
      if (h.position.y <= floor) {
        h.position.y = floor;
        h.speed = h.verticalSpeed = 0;
        h.coasting = false;
        log('[helicopter] came down on its own');
      }
    }
  }

  // On a bus (main.js getInOrOut): carried in it, out of sight, the camera pulled back to see the bus; off at its
  // door, on the curb
  getOnBus(ride) {
    const p = this.entities.person;
    p.onBus = true;
    p.walkCamera = true;
    p.chaseDistance = 17;
    p.chaseHeight = 4.2;
    p.speed = p.verticalVel = 0;
    this.rideAlong(ride);
  }
  rideAlong(ride) {
    const p = this.entities.person;
    p.position.set(ride.x, this.getGroundHeight(ride.x, ride.z, 'car') + 0.95, ride.z);
    p.heading = ride.yaw;
  }
  getOffBus(ride) {
    const p = this.entities.person;
    if (!p.onBus) return;
    p.onBus = false;
    this.walkCamera(p);
    if (ride) {
      p.position.set(ride.doorX, this.getGroundHeight(ride.doorX, ride.doorZ, 'person'), ride.doorZ);
      p.heading = ride.yaw + Math.PI / 2;
    }
    p.speed = p.verticalVel = 0;
    p._charHidden = false;
    if (p.mesh) p.mesh.visible = true;
    p.rig.reset(p.position.x, p.position.z, p.heading, personGround, this);
  }

  // Sitting on a bench, a chair or the bleachers (seats.js, from enterOrExit): the hips on the seat and the feet on the
  // ground or the footboard before it, facing the way it faces; up again (standUp) with the same press, a step on the
  // stick or a jump, back where they stood
  sitDown(seat) {
    const p = this.entities.person;
    const footY = seat.y == null ? p.position.y : seat.y - 0.44;
    const hipY = seat.y == null ? 0.47 : seat.y - footY;
    p.sitting = { seat, hipY, from: { x: p.position.x, y: p.position.y, z: p.position.z }, settle: 0 };
    p.position.set(seat.x, footY, seat.z);
    p.heading = seat.yaw;
    p.speed = p.verticalVel = 0;
    p.grounded = true;
    log(`[seats] sat down on a ${seat.kind === 'bleacher' ? 'bleacher' : seat.kind}`);
  }
  standUp() {
    const p = this.entities.person;
    if (!p.sitting) return;
    const { from } = p.sitting;
    p.sitting = null;
    p.position.set(from.x, from.y, from.z);
    p.speed = p.verticalVel = 0;
    p.rig.reset(p.position.x, p.position.z, p.heading, personGround, this);
    log('[seats] stood up');
  }

  // On a playground swing (playgrounds.js swings, from enterOrExit): sat on the seat holding its chains, facing the way
  // they came from; forward and back pump it (in time with the swing it goes higher, against it it slows), and F
  // jumps off with the seat's swing at that moment (leaveSwing). `p.position` follows the seat loosely, for the camera.
  _swingState() {
    return this._swingSt || (this._swingSt = { pivot: new THREE.Vector3(), along: new THREE.Vector3(), point: new THREE.Vector3(), vel: new THREE.Vector3() });
  }
  boardSwing(seat) {
    const p = this.entities.person, sw = this.swings;
    if (!sw || seat.rider) return;
    const st = sw.state(seat, this._swingState());
    const side = (p.position.x - st.pivot.x) * st.along.x + (p.position.z - st.pivot.z) * st.along.z >= 0 ? 1 : -1;
    sw.take(seat, p);
    const root = new THREE.Object3D();
    root.rotation.order = 'YXZ';
    p.swing = { seat, side, from: { x: p.position.x, y: p.position.y, z: p.position.z }, extend: 0, root, at: null,
      pose: { hip: [0, 0, -0.02], shoulder: [0, 0.55, -0.06], hand: [0.21, 0.4, 0.05], foot: [0.1, -0.36, 0.28], standing: false, seatKnees: true } };
    p.heading = Math.atan2(st.along.x * side, st.along.z * side);
    p.speed = p.verticalVel = 0;
    p.jumping = false;
    p.grounded = true;
    this.updateSwing(0);
    log('[swings] sat on a swing');
  }
  // false once they're off it (moved away some other way: a teleport, a reset)
  updateSwing(dt) {
    const p = this.entities.person, sw = p.swing, seat = sw.seat;
    if (this.activeMode !== 'person' || !this.swings || (sw.at && Math.hypot(p.position.x - sw.at.x, p.position.z - sw.at.z) > 0.3)) {
      this.swings?.release(seat);
      p.swing = null;
      p.rig.placed = false;
      return false;
    }
    const k = this.keys;
    seat.pump = Math.max(-1, Math.min(1, (k.forward || 0) - (k.backward || 0))) * sw.side;
    const st = this.swings.state(seat, this._swingState());
    const th = seat.theta * sw.side, om = seat.omega * sw.side;
    // legs out ahead on the way forward, tucked under on the way back, leaning back against the chains as they go out
    sw.extend += (Math.max(-1, Math.min(1, om / 1.6)) - sw.extend) * Math.min(1, dt * 6);
    const e = sw.extend, o = sw.pose, out = Math.max(0, e), back = Math.max(0, -e);
    o.shoulder[2] = -0.06 - 0.12 * out + 0.06 * back;
    o.foot[1] = -0.36 + 0.42 * out - 0.06 * back;
    o.foot[2] = 0.28 + 0.44 * out - 0.4 * back;
    o.hand[1] = 0.4 + 0.04 * out;
    sw.root.position.copy(st.point);
    sw.root.rotation.set(-th, p.heading, 0);
    // the camera's mark: under the beam, carried part way with the seat, eased
    const tx = st.pivot.x + (st.point.x - st.pivot.x) * 0.35, tz = st.pivot.z + (st.point.z - st.pivot.z) * 0.35;
    const ty = st.pivot.y - 2.3 + (st.point.y - st.pivot.y + 1.9) * 0.35;
    if (!sw.at) p.position.set(tx, ty, tz);
    else {
      const a = 1 - Math.exp(-dt * 4);
      p.position.x += (tx - p.position.x) * a; p.position.y += (ty - p.position.y) * a; p.position.z += (tz - p.position.z) * a;
    }
    sw.at = { x: p.position.x, z: p.position.z };
    p.speed = p.verticalVel = 0;
    p.grounded = true;
    return true;
  }
  // Off the swing: with `jump`, launched at the seat's velocity (and a push of their own), landing on their feet from
  // a gentle one, tumbling from a big one (knockDown); the seat swings on empty. Without, just stood beside it.
  leaveSwing(jump = true) {
    const p = this.entities.person, sw = p.swing;
    if (!sw) return;
    p.swing = null;
    p.rig.placed = false;
    const seat = sw.seat;
    if (!this.swings) { seat.rider = null; return; }
    const st = this.swings.state(seat, this._swingState());
    this.swings.release(seat);
    if (!jump) {
      if (this.activeMode === 'person') {
        p.position.set(sw.from.x, sw.from.y, sw.from.z);
        p.rig.reset(p.position.x, p.position.z, p.heading, personGround, this);
      }
      return;
    }
    const fx = Math.sin(p.heading), fz = Math.cos(p.heading);
    const vx = st.vel.x + fx * 0.9, vz = st.vel.z + fz * 0.9, vy = st.vel.y + 1.3;
    const ground = this.getGroundHeight(st.point.x, st.point.z, 'person');
    p.position.set(st.point.x, Math.max(ground, st.point.y - 0.42), st.point.z);
    p.prevX = p.position.x; p.prevZ = p.position.z;
    const v = Math.hypot(vx, vy, vz);
    // a little kick back on the seat as they push off it
    seat.omega -= sw.side * 0.25;
    if (v > 3.4) {
      p.rig.reset(p.position.x, p.position.z, p.heading, personGround, this);
      this.knockDown(vx, vy, vz, (hash01(v * 7.3) - 0.5) * 3, 0.8 + v * 0.15);
      log(`[swings] flew off a swing at ${v.toFixed(1)} m/s, tumbling`);
      return;
    }
    p.speed = vx * fx + vz * fz;
    p.verticalVel = vy;
    p.jumping = true;
    p.jumpPrep = 0;
    p.grounded = false;
    p.launched = true;
    p.rig.reset(p.position.x, p.position.z, p.heading, personGround, this);
    log(`[swings] jumped off a swing at ${v.toFixed(1)} m/s`);
  }

  _sitRoot(p) {
    const r = this._sitRootObj || (this._sitRootObj = new THREE.Object3D());
    r.position.copy(p.position);
    r.rotation.set(0, p.heading, 0);
    return r;
  }
  // perch's pose (pedestrians.js) for sitting: hips on the seat, sitting back a little, hands on the thighs, feet
  // flat a shin's length ahead
  _sitPose(st) {
    const h = st.hipY, o = this._sitPoseObj || (this._sitPoseObj = { hip: [0, 0, 0], shoulder: [0, 0, 0], hand: [0, 0, 0], foot: [0, 0, 0], standing: false });
    o.hip[1] = h; o.hip[2] = -0.04;
    o.shoulder[1] = h + 0.52; o.shoulder[2] = -0.1;
    o.hand[0] = 0.16; o.hand[1] = h + 0.13; o.hand[2] = 0.3;
    o.foot[0] = 0.13; o.foot[1] = 0.07; o.foot[2] = Math.min(0.5, 0.2 + h * 0.62);
    return o;
  }

  updatePerson(dt) {
    if (dt <= 0) return;
    const p = this.entities.person;
    // lined up over a golf ball (golf-play.js places and poses them)
    if (p.golf || p.fishing) { p.speed = p.verticalVel = 0; p.grounded = true; return; }
    if (p.sitting) {
      const st = p.sitting, seat = st.seat;
      // moved off it some other way (a teleport, a reset), or the seat knocked over under them: no longer sitting
      if (seat.box?.knock?.down || Math.hypot(p.position.x - seat.x, p.position.z - seat.z) > 0.3 || this.activeMode !== 'person') { p.sitting = null; p.rig.placed = false; }
      else {
        st.settle = Math.min(1, st.settle + dt * 1.2);
        p.speed = p.verticalVel = 0;
        const k = this.keys;
        if (st.settle > 0.35 && (k.up || Math.max(k.forward || 0, k.backward || 0, k.left || 0, k.right || 0) > 0.5)) this.standUp();
        else return;
      }
    }
    if (p.swing && this.updateSwing(dt)) return;
    if (p.onBus) {
      const ride = this.traffic?.busRide();
      if (ride && !ride.gone) { this.rideAlong(ride); p.speed = 0; return; }
      this.getOffBus(ride);
    }
    if (p.chute) { this.updateChute(dt); return; }
    // the walking camera, eased back from the fall's framing; with the player down on the ground (a splat, knocked
    // flat) it rises and looks down at them instead of ahead over their head
    if (!p.onBus) {
      const down = !!p.fallen, e = Math.min(1, dt * 4);
      p.chaseDistance += ((down ? 5.2 : WALK_CAMERA.d) - p.chaseDistance) * e;
      p.chaseHeight += ((down ? 3 : WALK_CAMERA.h) - p.chaseHeight) * e;
      p.cameraTargetOffset.y += ((down ? -1.3 : WALK_CAMERA.y) - p.cameraTargetOffset.y) * e;
    }
    if (p.fallen) {
      if (p.fallen.getUp < 0) {
        // Lamp: up again soon once the body comes to rest (0.4 s still), a splat a moment longer (`wait`), so the player
        // isn't left lying there waiting
        if (p.rig.stepRagdoll(dt, personGround, this, true, 0.4) && !((p.fallen.wait -= dt) > 0)) {
          p.heading = p.rig.yaw = p.rig.ragdollHeading();
          p.rig.ragdolling = false;
          p.fallen.getUp = 0;
        }
        p.position.x = p.rig.x;
        p.position.z = p.rig.z;
      } else if ((p.fallen.getUp += dt) > PEDESTRIAN_DIVE_DURATION - DIVE_GET_UP) p.fallen = null;
      p.speed = p.verticalVel = 0;
      this.personRoof(p.position.x, p.position.z, p.position.y);
      p.position.y = this.personFloor(p.position.x, p.position.z);
      return;
    }
    // in water over their head they swim: slower, turning slower, held at the surface; out where it's shallow again
    const swimming = !!p.swimming;
    // Lamp: the paintball marker (paintball.js sets `aim`): aiming, they face where it points and walk only, A and D
    // stepping sideways instead of turning; a shot from the hip turns them to face it first (`turnTo`, about 0.1 s)
    const aim = !swimming && p.aim ? p.aim : null;
    const aiming = !!aim?.active;
    const maxSpeed = swimming ? 2.6 : aiming ? 2.2 : 8.2;
    const turnRate = swimming ? 1.7 : 2.6;

    let targetSpeed = 0;
    if (this.keys.forward) targetSpeed = maxSpeed * this.keys.forward;
    else if (this.keys.backward) targetSpeed = -maxSpeed * 0.65 * this.keys.backward;

    let strafe = 0;
    const faceTo = aiming ? aim.yaw : aim?.turnTo;
    if (faceTo != null) {
      const d = Math.atan2(Math.sin(faceTo - p.heading), Math.cos(faceTo - p.heading));
      p.heading += d * Math.min(1, dt * (aiming ? 22 : 28));
    }
    if (aiming) strafe = ((this.keys.right || 0) - (this.keys.left || 0)) * 2.0;
    else if (aim?.turnTo == null) {
      if (this.keys.left) p.heading += turnRate * dt * this.keys.left;
      if (this.keys.right) p.heading -= turnRate * dt * this.keys.right;
    }

    const accelerating = Math.abs(targetSpeed) > Math.abs(p.speed) && p.speed * targetSpeed >= 0;
    const acceleration = accelerating ? 5.5 * Math.abs(targetSpeed) / maxSpeed : 12;
    // flying off a swing (leaveSwing), they carry its speed until they land
    if (p.launched && !p.jumping) p.launched = false;
    if (!p.launched) p.speed += Math.max(-acceleration * dt, Math.min(acceleration * dt, targetSpeed - p.speed));

    const prevX = p.position.x;
    const prevZ = p.position.z;
    p.prevX = prevX;
    p.prevZ = prevZ;
    const sinH = Math.sin(p.heading);
    const cosH = Math.cos(p.heading);
    // (stepping sideways while aiming: to the right is (-cos, sin) of the heading)
    const nextX = prevX + sinH * p.speed * dt - cosH * strafe * dt;
    const nextZ = prevZ + cosH * p.speed * dt + sinH * strafe * dt;
    p.position.x = nextX;
    p.position.z = nextZ;
    this.resolveHorizontalCollision(p.position, 0.48, null, p);
    // walking into a parked car, leaning on it: it's pushed (pushParked)
    if (this.parkedCars && !p.jumping && (this.keys.forward || 0) > 0.3) this.pushParked(p, sinH, cosH, dt);

    // Prevent phantom speed buildup when blocked head-on by a building or shoreline boundary
    if (Math.abs(p.position.x - nextX) > 1e-6 || Math.abs(p.position.z - nextZ) > 1e-6) {
      const actualFwd = ((p.position.x - prevX) * sinH + (p.position.z - prevZ) * cosH) / dt;
      if (p.speed > 0 && actualFwd < p.speed) p.speed = Math.max(0, actualFwd);
      else if (p.speed < 0 && actualFwd > p.speed) p.speed = Math.min(0, actualFwd);
    }

    // (up on a roof they came down on, that roof: personRoof)
    const groundY = Math.max(this.getGroundHeight(p.position.x, p.position.z, 'person'), this.personRoof(p.position.x, p.position.z, p.position.y));
    const level = riverDepth(p.position.x, p.position.z) > 0.08 ? waterLevel(p.position.x, p.position.z) : null;
    const deep = level != null ? level - groundY : 0;
    // a jump or a fall into the river goes under first, then bobs up; wading in, they push off once it's chest deep
    if (level != null && deep > (swimming ? 1.05 : 1.3) && (swimming || p.position.y <= level - 1.0 + 0.05)) {
      if (!swimming) { p.swimming = true; log('[swim] the player is swimming'); }
      const rest = level - 1.0;
      p.verticalVel = p.position.y < rest ? Math.min(p.verticalVel * Math.exp(-dt * 5) + 9 * dt, 3)
        : p.verticalVel * Math.exp(-dt * 6) - (p.position.y - rest) * 20 * dt;
      p.position.y = Math.max(groundY, p.position.y + p.verticalVel * dt);
      p.grounded = false;
      this.groundShadow(p, p.position.y - 100); // no shadow on the water
      return;
    }
    if (swimming) { p.swimming = false; p.position.y = Math.max(p.position.y, groundY); log('[swim] the player stood up in the shallows'); }
    const JumpLeadTime = 0.085;
    // on their feet (within the step the fall below allows for: running down a hill the body trails the ground a
    // little, eased down to it)
    if (this.keys.up && p.position.y <= groundY + 0.3 && !p.jumping && !(p.jumpPrep > 0)) {
      p.jumpPrep = JumpLeadTime;
    }
    if (p.jumpPrep > 0) {
      p.jumpPrep = Math.max(0, p.jumpPrep - dt);
      p.position.y += (groundY - p.position.y) * (1 - Math.exp(-dt * 18));
      if (Math.abs(groundY - p.position.y) < 1e-3) p.position.y = groundY;
      if (p.jumpPrep === 0) {
        p.verticalVel = 5.2;
        p.jumping = true;
      }
    }
    if (p.jumping || p.position.y > groundY + 0.3) {
      if (p.position.y > groundY + 0.3) {
        p.jumping = true;
        p.jumpPrep = 0;
      }
      p.verticalVel -= 14.5 * dt;
      p.position.y += p.verticalVel * dt;
      if (p.position.y <= groundY) {
        p.position.y = groundY;
        p.verticalVel = 0;
        p.jumping = false;
      }
    } else if (!(p.jumpPrep > 0)) {
      // Stepping up or down ordinary 0.22 m curbs stays grounded so the IK footsteps carry the body smoothly
      p.position.y += (groundY - p.position.y) * (1 - Math.exp(-dt * 18));
      if (Math.abs(groundY - p.position.y) < 1e-3) p.position.y = groundY;
      p.verticalVel = 0;
      p.jumping = false;
    }
    this.groundShadow(p, groundY);
    p.grounded = !p.jumping && !(p.jumpPrep > 0);
  }

  updateCar(dt) {
    if (dt <= 0) return;
    const c = this.entities.car;
    // (a train is driven along its line, not as a car: driveTrain)
    if (c.train) { this.driveTrain(c, dt); return; }
    // (riding out a crash, it's the simulation that moves it, tumbleStep: the speeds it shows aren't driven)
    if (c.tumble) { c.speed = 0; c.vx = 0; c.vz = 0; c.angularVel = 0; }
    const D = this.roadDrive(c, c.drive || (c.drive = carDrive(this.carLook?.kind)));
    this.feelShove(c);
    // (a bike's wheelie is laid over its pitch only as it's drawn, below: taken off again for the drive)
    if (c.wheelieShown) { c.chassisPivot.rotation.x += c.wheelieShown; c.wheelieShown = 0; }

    let throttle = 0;
    if (this.keys.forward) throttle = this.keys.forward;
    else if (this.keys.backward) throttle = -this.keys.backward;

    // Space, the controller's A, the touch button: the handbrake locks the back wheels
    const handbrakeInput = +(this.keys.up || 0);
    const braking = c.speed * throttle < 0 || handbrakeInput > 0;
    // a burnout: the brake (or the handbrake) and the throttle together, stopped, in a car with an engine. The car is
    // held where it is while its back wheels spin, smoking and laying rubber; let the brake go with the throttle still
    // down and it launches, the wheels still spinning a moment and the tail a little loose
    const kind = this.carLook?.kind;
    const brakeHeld = (+this.keys.backward || 0) > 0.3 || handbrakeInput > 0;
    const burning = !c.bike && !c.machine && !c.rig && !c.airborne && !c.tumble && !ELECTRIC_CARS.has(kind)
      && throttle > 0.5 && brakeHeld && Math.abs(c.speed) < 2.5;
    c.burnout = (c.burnout || 0) + ((burning ? 1 : 0) - (c.burnout || 0)) * (1 - Math.exp(-dt * (burning ? 2.5 : throttle > 0.5 ? 1.4 : 4)));
    if (c.burnout < 0.01) c.burnout = 0;
    if (burning) { c.speed *= Math.exp(-dt * 8); c.vx *= Math.exp(-dt * 8); c.vz *= Math.exp(-dt * 8); }
    c.rearSpin = ((c.rearSpin || 0) + c.burnout * dt * 26) % (Math.PI * 2);
    // (how fast the spinning back wheels would carry it, about 30 mph: the engine's revs, the gear shown and the tires'
    // squeal go by that through a burnout, audio-sources.js, main.js)
    c.spinSpeed = c.burnout * 13;

    // the nitrous, held with the throttle down and rolling: the bottle empties as it's used and fills again slowly
    // when it isn't, and its pull eases in and out (a fraction of a second), as the solenoid opens and the jets take
    const nos = c.nos;
    let P = D;
    if (nos) {
      const want = !!this.keys.boost && throttle > 0.3 && c.speed > 2 && nos.left > 0 && !c.airborne && !c.tumble;
      // under a gas station's canopy, stopped or creeping (main.js sets `pump`): filled in about a second, the gas
      // hissing in (audio-system.js nitrous), and a puff of vapour as it's full (`vented`, counted: skid-effects.js)
      const filling = !want && nos.pump && nos.left < 1 && Math.abs(c.speed) < 9;
      nos.left = want ? Math.max(0, nos.left - dt / NOS.seconds) : Math.min(1, nos.left + dt / (filling ? NOS.pump : NOS.refill));
      if (filling && nos.left >= 1) nos.vented = (nos.vented || 0) + 1;
      nos.filling = filling && nos.left < 1;
      nos.on += ((want ? 1 : 0) - nos.on) * (1 - Math.exp(-dt * (want ? 7 : 5)));
      if (nos.on < 0.01) nos.on = 0;
      nos.closed = nos.wanted && !want && nos.on > 0.4;
      nos.wanted = want;
      if (nos.on) {
        P = this._nosDrive ??= {};
        if (P._for !== D) for (const key in P) delete P[key];
        Object.assign(P, D);
        P._for = D;
        P.acceleration = D.acceleration * (1 + NOS.pull * nos.on);
        P.powerSpeed = D.powerSpeed * (1 + NOS.pull * nos.on);
        P.speed = D.speed * (1 + NOS.top * nos.on);
      }
    }

    this.overrun(c, dt, throttle);

    let steerInput = 0;
    if (this.keys.left) steerInput = this.keys.left;
    if (this.keys.right) steerInput = -this.keys.right;
    // the front light in a wheelie: the bars do much less
    if (c.wheelie) steerInput *= 1 - 0.65 * Math.min(1, c.wheelie / 0.12);

    // a trailer shoved since the last step (traffic.js runs into it): the push goes on through the hitch
    const tr = c.trailer;
    if (tr?.placed) {
      const dx = tr.body.position.x - tr.cx, dz = tr.body.position.z - tr.cz;
      if ((dx || dz || tr.body.speed !== tr.lastSpeed) && Math.abs(dx) + Math.abs(dz) < 4) this.pushTrailer(c, dx, dz, tr.lastSpeed);
      tr.cx = tr.body.position.x; tr.cz = tr.body.position.z;
    }
    const prevX = c.position.x;
    const prevZ = c.position.z;
    c.prevX = prevX;
    c.prevZ = prevZ;
    // Short steps keep grip, impacts and suspension consistent at different display rates.
    const steps = Math.ceil(dt * 120);
    const step = dt / steps;
    const steerResponse = 1 - Math.exp(-D.steer * step);
    const yawResponse = 1 - Math.exp(-(D.yaw || 11) * step);
    const tireResponse = 1 - Math.exp(-4 * step);
    let lockedNow = 0;
    // what's near is gathered once for every step, as far as the car can go this frame at any heading (a copy: other
    // lookups reuse nearColliders' list)
    const gathered = this._carGathered ??= { list: [], gx: 0, gz: 0, r: 0 };
    const b0 = collisionBody('car', 1.35, c.heading, 0, c);
    gathered.gx = prevX; gathered.gz = prevZ;
    gathered.r = b0.extX + b0.extZ + 6 + (Math.abs(c.speed) + Math.hypot(c.vx || 0, c.vz || 0)) * dt + 0.5;
    gathered.list.length = 0;
    for (const k of this.nearColliders(prevX, prevZ, gathered.r)) gathered.list.push(k);
    for (let i = 0; i < steps; i++) {
      const sin = Math.sin(c.heading), cos = Math.cos(c.heading);
      const vx = sin * c.speed + c.vx, vz = cos * c.speed + c.vz;
      const forward = vx * sin + vz * cos;
      const sideways = vx * cos - vz * sin;
      // in the air the wheels push on nothing: the car keeps its way and its spin
      const air = c.airborne;
      // (held on the brakes through a burnout: the engine's pull goes into the spinning wheels)
      let speed = air ? forward : driveSpeed(forward, burning ? 0 : throttle, step, P);
      // locked back wheels scrub speed off and let go of the road sideways, so the tail swings out
      const locked = air ? 0 : handbrakeInput * Math.min(1, Math.abs(forward) / 3);
      lockedNow = locked;
      if (locked) speed -= Math.sign(speed) * Math.min(Math.abs(speed), D.brake * 0.55 * handbrakeInput * step);
      const acceleration = (speed - forward) / step;
      // Braking and cornering share tire grip; air resistance does not use it.
      const tireAcceleration = acceleration + D.drag * forward * Math.abs(forward);
      // (the supercar's downforce: more grip the faster it goes, a half more by about 135 mph)
      const downforce = D.aero ? 1 + D.aero * Math.min(1, (forward / 60) ** 2) : 1;
      const G = D.grip * downforce;
      // Anti-lock brakes and traction control: hard braking or launching never takes more than 70% of the grip,
      // so the realistic brakes and pull still leave the tires enough to steer
      const used = Math.min(Math.abs(tireAcceleration), 0.7 * G);
      const grip = air ? 0 : Math.sqrt(G ** 2 - used ** 2);
      // A handbrake slide preserves steering while reducing lateral grip; fade it out at low speed.
      const handbrake = Math.max(locked, forward * throttle < 0 ? Math.abs(throttle) * Math.min(1, Math.abs(forward) / 5) : 0);
      // The back tires let go: the muscle car's under heavy throttle in a bend (`loose`), any car's still spinning off a
      // burnout, and the nitrous opened in a drift trims what they have (about 15%), so the slide runs on
      const v = Math.abs(forward);
      // (going forward, and fading out from about 65 to 110 mph)
      const power = D.loose && throttle > 0.6 && !locked && forward > 0
        ? D.loose * (throttle - 0.6) / 0.4 * Math.min(1, Math.abs(steerInput) / 0.6) * Math.min(1, Math.max(0, (v - 4) / 6)) * Math.min(1, Math.max(0, 1 - (v - 30) / 20)) : 0;
      const nosDrift = nos?.on && (c.skid || 0) > 0.2 ? 0.15 * nos.on : 0;
      const tail = (1 - 0.6 * power) * (1 - nosDrift) * (1 - 0.35 * c.burnout);
      // the grand tourer at freeway speed: calmer steering and tires holding harder
      const calm = D.planted ? D.planted * Math.min(1, Math.max(0, (v - 22) / 22)) : 0;
      const lateralGrip = grip * (1 - (0.7 + 0.2 * locked) * handbrake) * tail * (1 + 0.35 * calm);
      const steeringGrip = air ? 0 : (grip + (G - grip) * handbrake) * (1 + 0.8 * locked);

      // Full lock at parking speeds, progressively less steering at road speeds (and more again with the downforce)
      const turn = D.wheelbase * D.cornering * downforce;
      const maxSteer = Math.atan(turn / Math.max(speed * speed, turn / Math.tan(D.lock || 0.60)));
      c.steerAngle += (steerInput * maxSteer - c.steerAngle) * steerResponse;
      // (the loose tail swings the car round the way it's steered, never harder back the other way: caught with
      // opposite lock it settles, it doesn't snap into a slide the other way)
      const swing = c.steerAngle * c.angularVel >= 0 ? power : 0;
      const yawLimit = steeringGrip / Math.max(2, Math.abs(speed)) * (1 + 1.5 * locked + 0.9 * swing) / (1 + 0.3 * calm);
      const targetYaw = Math.max(-yawLimit, Math.min(yawLimit, speed * Math.tan(c.steerAngle) / D.wheelbase * (1 + 1.2 * locked + 0.6 * swing) / (1 + 0.35 * calm)));
      // Collision spin remains part of the yaw velocity; the tires gradually regain control.
      const yawStep = steeringGrip * 1.4 * step;
      c.angularVel += Math.max(-yawStep, Math.min(yawStep, (targetYaw - c.angularVel) * yawResponse));
      c.heading += c.angularVel * step;

      // Turning the chassis must not instantly rotate its momentum. Tires remove sideways slip
      // with a bounded force; longitudinal momentum, including impacts, stays in speed.
      const nextSin = Math.sin(c.heading), nextCos = Math.cos(c.heading);
      const worldX = sin * speed + cos * sideways;
      const worldZ = cos * speed - sin * sideways;
      c.speed = worldX * nextSin + worldZ * nextCos;
      const slip = worldX * nextCos - worldZ * nextSin;
      const correction = Math.max(-lateralGrip * step, Math.min(lateralGrip * step, -slip * tireResponse));
      c.vx = nextCos * (slip + correction);
      c.vz = -nextSin * (slip + correction);
      c.position.x += (nextSin * c.speed + c.vx) * step;
      c.position.z += (nextCos * c.speed + c.vz) * step;
      this.resolveHorizontalCollision(c.position, 1.35, c, c, gathered);
      if (this.railways?.trains?.length) this.collideTrains(c);
      if (c.trailer) this.towTrailer(c, step);

      // (and the nose up a touch more on the nitrous)
      const targetPitch = -Math.max(-1, Math.min(1, acceleration / D.acceleration)) * D.pitch - (nos ? nos.on * D.pitch * 0.35 : 0);
      // a car's body rolls out of a bend with the tyres' pull; a bike leans into it, as far as the bend needs
      const turnRate = (nextSin * cos - nextCos * sin) / step;
      // (a pedal bike or scooter taken from the lane, `quiet`, leans gently and eases into it, as the player's own
      // bicycle does; a motorbike can lay right over, and snaps into it)
      const pedal = c.bike && c.quiet, lean = pedal ? 0.34 : 0.85;
      const targetRoll = c.bike ? Math.max(-lean, Math.min(lean, -Math.atan(c.speed * turnRate / 9.8)))
        : Math.max(-0.09, Math.min(0.09, correction / step * D.roll));
      c.pitchVel += ((targetPitch - c.chassisPivot.rotation.x) * 68 - c.pitchVel * 11.2) * step;
      c.rollVel += ((targetRoll - c.chassisPivot.rotation.z) * (pedal ? 14 : 68) - c.rollVel * (pedal ? 7.5 : 11.2)) * step;
      c.chassisPivot.rotation.x = Math.max(-0.22, Math.min(0.22, c.chassisPivot.rotation.x + c.pitchVel * step));
      const rollMax = pedal ? 0.34 : c.bike ? 0.85 : 0.26;
      c.chassisPivot.rotation.z = Math.max(-rollMax, Math.min(rollMax, c.chassisPivot.rotation.z + c.rollVel * step));
      c.heaveVel += (-c.heaveY * 85 - c.heaveVel * 12) * step;
      c.heaveY = Math.max(-0.08, Math.min(0.14, c.heaveY + c.heaveVel * step));
    }
    // sliding sideways fast onto a curb, the wheels leading the slide are tripped by it: played out as a rigid body
    // (startTumble, tumbleStep), up onto two wheels and maybe over
    // (not a machine, which never goes over; a trail buggy, wide and low, only sliding faster: its tumbleK)
    if (c === this.entities.car && !c.bike && !c.tumble && !c.airborne && !c.trailer && !c.machine) {
      const slip = Math.hypot(c.vx || 0, c.vz || 0);
      if (slip > 9 * (c.tumbleK || 1)) {
        const ux = c.vx / slip, uz = c.vz / slip, sn = Math.sin(c.heading), cs = Math.cos(c.heading);
        if ([1.3, -1.3].some((f) => this.isPointOnSidewalk(c.position.x + ux * 1.05 + sn * f, c.position.z + uz * 1.05 + cs * f))) {
          log(`[crash] tripped by a curb sliding sideways at ${Math.round(slip * 2.237)} mph`);
          this.startTumble(c, 0, 0, 0);
        }
      }
    }
    this.carVertical(c, dt, prevX, prevZ);
    if (c.trailer) this.poseTrailer(c, dt);
    // a wheel run through a pothole (potholes.js): the body drops and kicks on that corner, and the hands feel it
    if (this.potholes && !c.airborne && Math.abs(c.speed) > 2) {
      const hole = this.potholes.jolt(c, this._potholeClock = (this._potholeClock || 0) + dt, c.bike);
      if (hole) {
        const s = hole.depth * Math.min(1, Math.abs(c.speed) / 14);
        c.heaveVel -= 1.6 * s;
        c.pitchVel += (hole.front ? 1 : -1) * 1.8 * s;
        if (!c.bike) c.rollVel += hole.side * 1.4 * s;
        c.speed *= 1 - 0.04 * s;
        rumble(0, Math.min(1, 0.3 + s * 0.6), Math.min(1, 0.4 + s * 0.6), 0.14);
        this.onPothole?.(hole.x, hole.z, s);
      }
    }
    // over a speed hump or table (speed-humps.js): the nose, then the tail, lifts; taken fast, the car takes off
    if (this.speedHumps && !c.airborne && Math.abs(c.speed) > 1) {
      const hump = this.speedHumps.cross(c, prevX, prevZ, c.bike);
      if (hump) {
        const v = Math.abs(c.speed);
        if (hump.front && v > HUMP_LAUNCH) {
          c.airborne = true;
          c.vy = (v - HUMP_LAUNCH) * 0.34 * (hump.table ? 1.15 : 1) + 0.9;
          c.position.y += 0.03;
          c.flightTime = 0;
          c.airPitch = (c.groundPitch || 0) + Math.atan2(c.vy, v) * 0.8 * Math.sign(c.speed);
          c.airRoll = c.groundRoll || 0;
          rumble(0, 0.7, 0.9, 0.18);
          log(`[hump] took off at ${Math.round(v * 3.6)} km/h`);
          this.onHump?.(hump.x, hump.z, 1);
        } else {
          const s = Math.min(1, v / 11);
          c.heaveVel += (hump.front ? 1.3 : 1.0) * s;
          c.pitchVel += (hump.front ? -1.7 : 1.4) * s;
          c.speed *= 1 - 0.03 * s;
          rumble(0, Math.min(1, 0.25 + s * 0.5), Math.min(1, 0.3 + s * 0.5), 0.12);
          this.onHump?.(hump.x, hump.z, s);
        }
      }
    }
    // over the top of a roundabout's island taken fast (roundabouts.js): off its dome and into the air
    const isle = !c.airborne && islandAt(c.position.x, c.position.z);
    if (!isle) c._islandFlown = null;
    if (c._mounting && Math.hypot(c.position.x - c._mounting.jump.x, c.position.z - c._mounting.jump.z) > c._mounting.jump.r + 6) c._mounting = null;
    if (isle && c._islandFlown !== isle.x && Math.abs(c.speed) > ISLAND_LAUNCH) {
      // (the nearest the car came to the middle this frame)
      const ux = c.position.x - prevX, uz = c.position.z - prevZ, ul = ux * ux + uz * uz;
      const t = ul > 1e-6 ? Math.max(0, Math.min(1, ((isle.x - prevX) * ux + (isle.z - prevZ) * uz) / ul)) : 1;
      const mx = prevX + ux * t - isle.x, mz = prevZ + uz * t - isle.z;
      if (mx * mx + mz * mz < Math.min(2.2, isle.curb * 0.35) ** 2 && t < 1) {
        const v = Math.abs(c.speed);
        c._islandFlown = isle.x;
        c.airborne = true;
        c.vy = Math.min(10, 3 + (v - ISLAND_LAUNCH) * 0.45);
        c.position.y += 0.05;
        c.flightTime = 0;
        c.airPitch = (c.groundPitch || 0) + Math.atan2(c.vy, v) * 0.8 * Math.sign(c.speed);
        c.airRoll = c.groundRoll || 0;
        rumble(0, 0.8, 1, 0.2);
        this.onHump?.(c.position.x, c.position.z, 1);
        log(`[roundabout] flew off the island at ${Math.round(v * 2.237)} mph`);
      }
    }
    c.chassisPivot.position.y = c.heaveY;
    if (c.bike) this.wheelie(c, dt, throttle);
    this.feelRoad(c, dt, throttle);
    // how hard the back tires are sliding (skid-effects.js): locked by the handbrake, or the tail slipping sideways
    // (and the back wheels spinning through a burnout)
    c.skid = c.airborne ? 0 : Math.max(0, Math.min(1, Math.max(lockedNow * Math.min(1, Math.abs(c.speed) / 6), c.burnout * 0.9,
      (Math.hypot(c.vx, c.vz) - 1.5) / 4)));

    if (c.carState) {
      c.carState.value.x = braking || burning ? 1 : 0;
      c.carState.value.w = c.speed < -0.2 ? 1 : 0;
    }

    const forwardDist = (c.position.x - prevX) * Math.sin(c.heading) + (c.position.z - prevZ) * Math.cos(c.heading);
    const rawWheelStep = forwardDist / (c.wheelRadius || 0.35);
    const wheelStep = Math.sign(rawWheelStep) * Math.min(Math.abs(rawWheelStep), 0.48);
    c.wheelSpin = (c.wheelSpin + wheelStep) % (Math.PI * 2);
    for (const w of c.wheels) {
      w.tire.rotation.x = c.wheelSpin + (w.isFront ? 0.0 : 0.55 + (c.rearSpin || 0));
      if (w.isFront) {
        w.steerPivot.rotation.y = c.steerAngle;
      }
    }
    // the snowplow's blade, the tow truck's lift, the trail buggy's suspension (special-vehicles.js)
    if (c.special) stepSpecial(c, dt, this);
  }

  // A motorbike's nitrous lifts its front: held with the throttle wide, the front comes up to about 20 degrees and is
  // held there, a little restless; let go, or out of nitrous, and it comes back down under its own weight, landing with
  // a thump that's felt (and heard: audio-system.js ownCar, counted in `thumps`). Pivoting on the back tire's patch on
  // the road, laid over the bike's own pitch as it's drawn (`wheelieShown`, taken off at the start of the next step)
  wheelie(c, dt, throttle) {
    const nos = c.nos;
    let w = c.wheelie || 0, v = c.wheelieVel || 0;
    if (!nos && !w) return;
    c.wheelieClock = (c.wheelieClock || 0) + dt;
    const up = nos && nos.on > 0.3 && throttle > 0.6 && !c.airborne && !c.tumble && c.speed > 3 && c.speed < 45;
    const target = up ? 0.36 * Math.min(1, nos.on * 1.4) * (0.92 + 0.08 * Math.sin(c.wheelieClock * 2.3)) : 0;
    // lifted against a stiff, damped spring and held there; let go, it eases over and then falls the rest of the way
    // under its own weight
    v += (target >= w ? (target - w) * 16 - v * 7 : (target - w) * 3 - 4.5 * Math.min(1, (w - target) / 0.08) - v * 0.8) * dt;
    w += v * dt;
    if (w <= 0) {
      if (v < -0.5 && c === this.entities.car && !c.airborne) {
        const s = Math.min(1, -v / 2.4);
        c.heaveVel -= 0.9 * s;
        c.pitchVel += 1.4 * s;
        c.thumps = (c.thumps || 0) + 1;
        if (this.activeMode === 'car') {
          rumble(this.padIndex ?? 0, Math.min(1, 0.3 + 0.5 * s), Math.min(1, 0.35 + 0.45 * s), 0.12);
          this.jolt = Math.max(this.jolt || 0, 0.15 * s);
        }
      }
      w = 0; v = 0;
    }
    c.wheelie = w; c.wheelieVel = v;
    if (!w) return;
    // turned up about the back tire's patch: the bike's middle rises as the back of it would sink
    const back = c.wheels?.find((x) => !x.isFront)?.steerPivot.position.z ?? -0.7;
    c.chassisPivot.rotation.x -= w;
    c.chassisPivot.position.y += -back * Math.sin(w);
    c.wheelieShown = w;
  }

  // Pops on the overrun (POPS): lifting off after the throttle's been held long enough for the revs to build, at a
  // road speed, or the nitrous closing, sets off a short run of pops a few hundredths of a second apart; back on the
  // throttle cuts the run short. Each is a flash from the pipes and is counted (`pops`, `popRowdy`) for the sound
  overrun(c, dt, throttle) {
    const kind = POPS[this.carLook?.kind];
    if (kind && c.nosFlames) {
      c.popClock = (c.popClock || 0) + dt;
      const q = c.popQueue ??= [];
      // (let go of within a quarter second from over 0.6: a trigger or touch stick eased off sets them off as a key does)
      const lift = throttle < 0.15 && (c.lastThrottle || 0) >= 0.15 && (c.sinceHard ?? 9) < 0.25 && (c.popHeld || 0) > 0.6 && c.speed > 9;
      if ((lift || c.nos?.closed) && !q.length && !c.airborne && !c.tumble && Math.random() < kind.chance) {
        const n = 1 + Math.floor(Math.random() * kind.n);
        let at = c.popClock + 0.03 + Math.random() * 0.05;
        for (let i = 0; i < n; i++) { q.push(at); at += 0.05 + Math.random() * 0.11; }
        c.popFromNos = !lift;
      }
      // (a run set off by the nitrous closing plays out with the throttle still down)
      if (throttle > 0.3 && !c.popFromNos) q.length = 0;
      while (q.length && q[0] <= c.popClock) {
        q.shift();
        c.nosFlames.userData.pop(kind.size * (0.75 + Math.random() * 0.45));
        c.pops = (c.pops || 0) + 1;
        c.popRowdy = kind.rowdy;
        if (c === this.entities.car && this.activeMode === 'car') rumble(this.padIndex ?? 0, kind.rowdy ? 0.22 : 0.12, kind.rowdy ? 0.35 : 0.22, 0.05);
      }
      c.sinceHard = throttle > 0.6 ? 0 : (c.sinceHard ?? 9) + dt;
      c.popHeld = throttle > 0.6 ? (c.popHeld || 0) + dt : c.sinceHard < 0.25 ? c.popHeld || 0 : 0;
      c.lastThrottle = throttle;
    }
    c.nosFlames?.userData.update(c.nos?.on || 0, dt);
  }

  // The car's height: on its wheels it follows the ground, but over a crest faster than gravity can pull it down
  // (the top of the stadium's stands, a hilltop, the stadium's wall) it leaves it and flies, pitching with its path,
  // until it comes down hard on the suspension. In the stadium a step taller than the car can take at its speed (the
  // field's wall, the parapet from inside) stops it like a wall.
  // The highest roof under the car that it was above (or just on): a jump can land it on a building, and it drives
  // about up there till it goes off the edge. Those roofs are kept so they don't push it aside as walls.
  carRoof(c, x, z, lastY, keep) {
    const standing = (this._carStanding ??= new Set());
    if (keep) standing.clear();
    const sn = Math.sin(c.heading), cs = Math.cos(c.heading);
    let roof = -Infinity;
    for (const k of this.nearColliders(x, z, 4)) {
      if (isStadium(k) || k.stand || k.thin || k.knock || k.parked || k.onHit || k.maxY < lastY - 40 || k.maxY - (k.minY ?? 0) < 2.2) continue;
      let top = -Infinity;
      for (const [s, f] of CAR_CORNERS) top = Math.max(top, roofHeightAt(k, x + cs * s + sn * f, z - sn * s + cs * f));
      if (!Number.isFinite(top) || top > lastY + 0.6) continue;
      if (keep) standing.add(k);
      roof = Math.max(roof, top);
    }
    return roof;
  }

  // The roof under the player on foot that they were above (or just on), or -Infinity: a parachute or a drop from the
  // helicopter can land them on a building, as a jump lands the car on one, and they walk about up there till they step
  // off its edge. Those roofs are kept, so they don't push them aside as walls (resolveHorizontalCollision) and are the
  // ground their feet and a fall find (personFloor).
  personRoof(x, z, lastY) {
    const standing = (this._personStanding ??= new Set());
    standing.clear();
    let roof = -Infinity;
    for (const k of this.nearColliders(x, z, 2)) {
      if (isStadium(k) || k.stand || k.stepOn || k.thin || k.knock || k.parked || k.onHit || k.maxY < lastY - 40 || k.maxY - (k.minY ?? 0) < 2.2) continue;
      const top = roofHeightAt(k, x, z);
      if (!Number.isFinite(top) || top > lastY + 0.6) continue;
      standing.add(k);
      roof = Math.max(roof, top);
    }
    return roof;
  }
  // What the player on foot stands on at (x, z): the ground (getGroundHeight), or the roof they came down on
  personFloor(x, z) {
    let y = this.getGroundHeight(x, z, 'person');
    if (this._personStanding?.size) for (const k of this._personStanding) y = Math.max(y, roofHeightAt(k, x, z));
    return y;
  }

  // A train's cars (railways.js) against the player on foot or on the bike, as against the car (collideTrains): solid to
  // walk or ride into, and one going by knocks them down, or off the bike, the way it's going, as a car does
  trainStrike(e, radius) {
    const trains = this.railways?.trains;
    if (!trains?.length) return;
    const pos = e.position;
    for (const t of trains) {
      for (const tc of t.cars) {
        const m = tc.mesh;
        if (!m.visible) continue;
        const dx = pos.x - m.position.x, dz = pos.z - m.position.z, reach = tc.L / 2 + 3;
        if (dx * dx + dz * dz > reach * reach || Math.abs(pos.y - m.position.y) > 4) continue;
        const ts = Math.sin(m.rotation.y), tcs = Math.cos(m.rotation.y);
        const along = dx * ts + dz * tcs, across = dx * tcs - dz * ts;
        const ox = 1.55 + radius - Math.abs(across), oz = tc.L / 2 + radius - Math.abs(along);
        if (ox <= 0 || oz <= 0) continue;
        // out of its side (or its end) nearest them
        if (ox < oz) { const s = Math.sign(across) || 1; pos.x += tcs * s * ox; pos.z -= ts * s * ox; }
        else { const s = Math.sign(along) || 1; pos.x += ts * s * oz; pos.z += tcs * s * oz; }
        const v = (t.v || 0) * (t.dir || 1);
        if (Math.abs(v) < 1.5) continue;
        const vx = ts * v, vz = tcs * v;
        // (one already down is knocked on, at most twice a second: knockDown)
        if (e.fallen) { this.knockDown(vx, 1, vz); return; }
        this.reportCollision(e, tc, 'building', pos.x, pos.y + 1, pos.z, Math.sign(across) * tcs, 0, -Math.sign(across) * ts, Math.abs(v));
        log(`[train] ${e.type === 'cyclist' ? 'knocked off the bike' : 'knocked down'} at ${Math.round(Math.abs(v) * 2.237)} mph`);
        if (e.type === 'cyclist') this.throwRider(Math.abs(v), vx, vz);
        else this.knockDown(vx * 1.1, 1.5 + Math.abs(v) * 0.12, vz * 1.1, (hash01(v) - 0.5) * 3, 0.8);
        return;
      }
    }
  }

  // Whether (x, y, z) is inside something solid the follow cameras shouldn't go into (cameras.js): a building's walls,
  // under its roof; not a tree, a post, a parked car, the stadium's bowl or the bleachers
  solidAt(x, y, z) {
    for (const k of this.nearColliders(x, z, 0.5)) {
      if (isStadium(k) || k.stand || k.stepOn || k.thin || k.knock || k.parked || k.onHit) continue;
      if (y > (k.minY ?? -Infinity) && y < roofHeightAt(k, x, z) && k.maxY - (k.minY ?? 0) >= 2.2) return true;
    }
    return false;
  }

  // A hard crash (a change of speed over TUMBLE_DV) hands the car to a rigid-body simulation (car-tumble.js) until it's
  // back on its wheels, and the driving takes over again
  startTumble(c, nx, nz, dv, hx, hz) {
    const T = c.tumble = createTumble(c.kind || this.carLook?.kind, { x: c.position.x, y: c.position.y, z: c.position.z, yaw: c.heading,
      pitch: c.groundPitch || 0, roll: c.groundRoll || 0, vx: Math.sin(c.heading) * c.speed + (c.vx || 0), vz: Math.cos(c.heading) * c.speed + (c.vz || 0), w: c.angularVel || 0 });
    if (dv) {
      const tip = kickTumble(T, nx, nz, dv, hx, hz);
      log(`[crash] ${Math.round(dv * 2.237)} mph of change: the car tips at ${tip.toFixed(1)} rad/s`);
    }
    c.airborne = false; c.vy = 0; c.flightTime = 0;
    c.speed = 0; c.vx = 0; c.vz = 0; c.angularVel = 0;
  }

  // One step of the car in a crash (carVertical while `tumble` is set: car-tumble.js), written back as the car's place,
  // heading, pitch and roll, and its speeds as it's going
  tumbleStep(c, dt) {
    const T = c.tumble;
    // pushed sideways out of a wall or a car meanwhile (resolveHorizontalCollision)
    pushTumble(T, c.position.x - T.p.x, c.position.z - T.p.z);
    const ground = (this._tGround ??= (x, z) => this.getGroundHeight(x, z, 'car'));
    const curb = (this._tCurb ??= (x, z) => this.isPointOnSidewalk(x, z));
    const big = T.big, settling = !!T.settle;
    // (set back on its wheels only with the player in it: left on its side, it lies there till they get back in)
    // (and the wheels turned, either way, rock it back over sooner)
    const state = stepTumble(T, dt, ground, curb, this.activeMode === 'car', +(this.keys.left || 0) + +(this.keys.right || 0));
    if (!big && T.big) log('[crash] the car goes up');
    if (!settling && T.settle) log(`[crash] at rest after ${T.t.toFixed(1)} s${T.settle.up > 0.9 ? '' : ', on its ' + (T.settle.up < -0.5 ? 'roof' : 'side') + ': set back on its wheels'}`);
    if (state !== 'moving' && state !== 'resting') {
      // a car again: on its wheels where it is, going on as it was (or still, once righted)
      const yaw = headingOf(T), sn = Math.sin(yaw), cs = Math.cos(yaw);
      c.tumble = null; c.airborne = false; c.vy = 0; c.heading = yaw;
      c.position.set(T.p.x, ground(T.p.x, T.p.z), T.p.z);
      c.airPitch = 0; c.airRoll = 0; c.flightTime = 0;
      c.speed = T.v.x * sn + T.v.z * cs;
      c.vx = T.v.x - sn * c.speed; c.vz = T.v.z - cs * c.speed;
      c.angularVel = T.w.y;
      if (state === 'down') log(`[crash] back on its wheels after ${T.t.toFixed(1)} s, ${T.lift.toFixed(2)} m up at most`);
      return;
    }
    const pose = poseOf(T, this._tPose ??= {});
    c.heading = pose.yaw; c.airPitch = pose.pitch; c.airRoll = pose.roll;
    c.position.set(pose.x, pose.y, pose.z);
    // in the air only while no corner touches the ground (as a jump is, for the cinematic camera's rules), and its
    // speed as it's going (the driving clears it before it moves anything: updateCar)
    c.airborne = !T.settle && T.clear > 0.03;
    c.flightTime = c.airborne ? (c.flightTime || 0) + dt : 0;
    c.vy = T.v.y;
    const sh = Math.sin(c.heading), ch = Math.cos(c.heading);
    c.speed = T.v.x * sh + T.v.z * ch;
    c.vx = T.v.x - sh * c.speed; c.vz = T.v.z - ch * c.speed;
    c.angularVel = 0;
  }

  // Whether a car at (x, z, y) heading (sin, cos) has its middle, its nose or its tail up on a trailer's ramp
  // (trailers.js rampTop, any of it over the edge): one unhitched, or a rollback's bed, parked or out on the road
  onTrailerRamp(x, z, y, sin, cos) {
    const t = this.truckRigs;
    return !!t?.rampTop && (t.rampTop(x, z, y, 0.9) > -Infinity || t.rampTop(x + sin * 2.1, z + cos * 2.1, y, 0.9) > -Infinity
      || t.rampTop(x - sin * 2.1, z - cos * 2.1, y, 0.9) > -Infinity);
  }

  carVertical(c, dt, prevX, prevZ) {
    const x = c.position.x, z = c.position.z, prevY = c.position.y;
    let ground = Math.max(this.getGroundHeight(x, z, 'car'), this.carRoof(c, x, z, prevY, true));
    // onto and off a trailer's steep ramp, it rides on its wheels at both ends, not its middle: its nose isn't sunk
    // into the ramp at its foot, nor its tail at its top
    const sn = Math.sin(c.heading), cs = Math.cos(c.heading);
    if (this.onTrailerRamp(x, z, prevY, sn, cs)) {
      ground = Math.max(ground, (this.getGroundHeight(x + sn * 2.1, z + cs * 2.1, 'car') + this.getGroundHeight(x - sn * 2.1, z - cs * 2.1, 'car')) / 2);
    }
    const sx = x - STADIUM.cx, sz = z - STADIUM.cz;
    const r = Math.hypot(sx, sz);
    if (r < 160) {
      // (Lamp: over the outer wall's low curb at any speed, in or out)
      const curb = Math.abs(r - radiiAt(Math.atan2(sz, sx))[1]) < 2.5 ? 1.6 : 0;
      const climb = 0.45 + 0.055 * Math.abs(c.speed) + curb;
      if (ground > prevY + climb && (prevX !== x || prevZ !== z)) {
        // back to where it was, bounced off the step's face (it runs round the stadium, so its normal is radial)
        c.position.x = prevX; c.position.z = prevZ;
        const [rIn] = radiiAt(Math.atan2(sz, sx));
        const out = r < rIn + 1 ? -1 : 1; // the field's wall faces in, the rest of the steps face the field
        const nx = (sx / (r || 1)) * -out, nz = (sz / (r || 1)) * -out;
        const sin = Math.sin(c.heading), cos = Math.cos(c.heading);
        const hit = carWallImpulse(c, sin, cos, prevX, prevZ, nx, nz, c.drive?.mass || 1500, c.boxW, c.boxL);
        if (hit.closing > 0.5) this.carImpactKick(c, sin, cos, nx, nz, hit.dv, hit.x, hit.z);
        this.reportCollision(c, groundCollider, 'building', prevX - nx * 2, prevY + 0.5, prevZ - nz * 2, nx, 0, nz, hit.closing);
        ground = this.getGroundHeight(prevX, prevZ, 'car');
      }
    }
    c.vy ??= 0;
    const hv = Math.hypot(Math.sin(c.heading) * c.speed + (c.vx || 0), Math.cos(c.heading) * c.speed + (c.vz || 0));
    if (c.tumble) { this.tumbleStep(c, dt); return; }
    if (c.airborne) {
      c.vy -= 9.8 * dt;
      c.position.y = prevY + c.vy * dt;
      c.flightTime = (c.flightTime || 0) + dt;
      // nose follows the way it's going, a little behind
      c.airPitch += (Math.atan2(c.vy, Math.max(6, hv)) * Math.sign(c.speed || 1) - c.airPitch) * Math.min(1, dt * 2.5);
      if (c.position.y <= ground) {
        const impact = -c.vy;
        c.position.y = ground;
        c.airborne = false;
        c.vy = 0;
        if (impact > 2) {
          c.heaveVel = (c.heaveVel || 0) - Math.min(4, impact * 0.35);
          c.pitchVel = (c.pitchVel || 0) + Math.min(3, impact * 0.18);
          // a hard landing scrubs speed
          const keep = Math.max(0.7, 1 - impact * 0.012);
          c.speed *= keep;
          this.reportCollision(c, groundCollider, 'building', x, ground + 0.2, z, 0, 1, 0, impact * 0.8);
          // bottomed out hard: its underside on the road, sparks off it (wire-sparks.js)
          if (impact > 8) this.wireSparks?.scrape(x, ground + 0.08, z, Math.sin(c.heading) * c.speed + (c.vx || 0), -impact * 0.4, Math.cos(c.heading) * c.speed + (c.vz || 0), Math.min(14, Math.round(impact)));
          rumble(0, Math.min(1, impact * 0.08), Math.min(1, impact * 0.05), 0.25);
          if (c.flightTime > 0.4) log(`[jump] ${c.flightTime.toFixed(1)} s in the air, landed at ${impact.toFixed(1)} m/s`);
        }
        c.flightTime = 0;
      }
      return;
    }
    // on the ground: rising or falling as fast as the slope under it carries it
    const back = 2, ux = (x - prevX), uz = (z - prevZ), ul = Math.hypot(ux, uz);
    let slopeVy = 0;
    if (ul > 1e-4) {
      const bx = x - (ux / ul) * back, bz = z - (uz / ul) * back;
      const behind = Math.max(this.getGroundHeight(bx, bz, 'car'), this.carRoof(c, bx, bz, prevY, false));
      // up a dirt pile's, a slide's or the bleachers' ramp it climbs its full slope, so it flies off the top
      // (and up the stadium's stands, off whose top it flies out over the wall)
      const steep = this.rampTop(x, z) > -Infinity || this.bleachers?.ramp(x, z) > -Infinity || onStands(x, z) ? 1.0 : 0.45;
      slopeVy = Math.max(-0.45, Math.min(steep, (ground - behind) / back)) * (ul / dt);
    }
    const ballistic = prevY + c.vy * dt - 4.9 * dt * dt;
    // fast over a crest it flies; off a roof's edge (or anything well above the ground) it drops at any speed
    if ((ballistic > ground + 0.08 && hv > 9) || ballistic > ground + 1.2) {
      c.airborne = true;
      c.vy -= 9.8 * dt;
      c.position.y = ballistic;
      c.flightTime = 0;
      c.airPitch = c.groundPitch || 0;
      c.airRoll = c.groundRoll || 0;
      return;
    }
    c.vy = slopeVy;
    c.position.y = ground;
    // gravity along the slope: quicker down the stands, slower up them
    if (Math.abs(c.speed) > 1) c.speed -= 9.8 * Math.sin(c.groundPitch || 0) * 0.7 * dt;
  }

  updateCyclist(dt) {
    if (dt <= 0) return;
    const b = this.entities.cyclist;
    // the brakes as the road lets them work: longer stops in the rain and longer still in snow (road-feel.js)
    const road = roadCondition();
    const BICYCLE = this._bikeDrive ??= { ...BICYCLE_DRIVE };
    BICYCLE.brake = BICYCLE_DRIVE.brake * road.brake;
    BICYCLE.acceleration = BICYCLE_DRIVE.acceleration * (1 - 0.5 * (1 - road.pull));

    const handbrake = b.speed > 0 ? +this.keys.up : 0;
    let throttle = 0;
    if (handbrake) throttle = -handbrake;
    else if (this.keys.forward) throttle = +this.keys.forward;
    else if (this.keys.backward) throttle = b.speed > 0 ? -this.keys.backward : -0.6 * this.keys.backward;

    // Pause briefly at zero after braking from forward travel so holding S stops cleanly before backing up
    if (b.speed > 0 && throttle < 0) {
      b.speed = driveSpeed(b.speed, throttle, dt, BICYCLE);
      if (b.speed < 0.05) {
        b.speed = 0;
        if (!handbrake) b._brakeHold = 0.25;
      }
    } else if (!handbrake && b._brakeHold > 0 && throttle < 0) {
      b._brakeHold = Math.max(0, b._brakeHold - dt);
      b.speed = 0;
    } else {
      b._brakeHold = 0;
      b.speed = driveSpeed(b.speed, throttle, dt, BICYCLE);
    }

    // the hill's pull along the way it's going: slower up it, quicker down it (from the ground a bike length ahead and
    // behind). Riding on it only: standing still the rider has a foot down, and it never rolls them backwards
    if (b.speed > 0.3) {
      const s = Math.sin(b.heading), c = Math.cos(b.heading), x = b.position.x, z = b.position.z;
      const rise = this.getGroundHeight(x + s * 0.8, z + c * 0.8, 'cyclist') - this.getGroundHeight(x - s * 0.8, z - c * 0.8, 'cyclist');
      // (a curb or a step under one wheel isn't a hill)
      if (Math.abs(rise) < 0.4) b.speed = Math.max(0, b.speed - 9.8 * Math.sin(Math.atan2(rise, 1.6)) * dt);
    }

    let turnInput = 0;
    if (this.keys.left) turnInput = this.keys.left;
    if (this.keys.right) turnInput = -this.keys.right;

    // the bars come round gradually (about a third of a second to full lock, quicker back to straight), and at speed
    // a bike turns wider: full lock is 2.15 rad/s at a walking pace, easing to about half that at 30 km/h
    const steerRate = Math.abs(turnInput) > Math.abs(b.steer || 0) ? 3.2 : 5;
    b.steer = (b.steer || 0) + Math.max(-steerRate * dt, Math.min(steerRate * dt, turnInput - (b.steer || 0)));
    let turnRate = 0;
    if (Math.abs(b.speed) > 0.15) {
      const dirSign = b.speed >= 0 ? 1 : -1;
      turnRate = b.steer * 2.15 * dirSign * Math.min(1, 4.5 / Math.max(4.5, Math.abs(b.speed)) ** 0.6);
      b.heading += turnRate * dt;
    }

    const prevX = b.position.x;
    const prevZ = b.position.z;
    const sinH = Math.sin(b.heading);
    const cosH = Math.cos(b.heading);
    const nextX = prevX + sinH * b.speed * dt;
    const nextZ = prevZ + cosH * b.speed * dt;
    b.position.x = nextX;
    b.position.z = nextZ;
    this.resolveHorizontalCollision(b.position, 0.65, null, b);

    // Prevent phantom speed buildup when blocked head-on by a building or shoreline boundary
    if (Math.abs(b.position.x - nextX) > 1e-6 || Math.abs(b.position.z - nextZ) > 1e-6) {
      const actualFwd = ((b.position.x - prevX) * sinH + (b.position.z - prevZ) * cosH) / dt;
      if (b.speed > 0 && actualFwd < b.speed) b.speed = Math.max(0, actualFwd);
      else if (b.speed < 0 && actualFwd > b.speed) b.speed = Math.min(0, actualFwd);
    }
    // Up and down as a car's are (carVertical): on the ground it rises and falls as fast as the slope under it carries
    // it, so off the lip of a skate park's quarter pipe or kicker, a trail's jump or a dirt pile, or fast over a crest,
    // it flies on, falling as anything does, and lands with a jolt; off a wall or a step it drops at any speed
    const ground = this.getGroundHeight(b.position.x, b.position.z, 'cyclist');
    const prevY = b.position.y;
    b.vy ??= 0;
    if (b.airborne) {
      b.vy -= 9.8 * dt;
      b.position.y = prevY + b.vy * dt;
      b.flightTime = (b.flightTime || 0) + dt;
      if (b.position.y <= ground) {
        const impact = -b.vy;
        b.position.y = ground;
        b.airborne = false;
        b.vy = 0;
        if (impact > 2) {
          b.speed *= Math.max(0.75, 1 - impact * 0.015); // a hard landing scrubs speed
          this.reportCollision(b, groundCollider, 'ground', b.position.x, ground + 0.2, b.position.z, 0, 1, 0, impact * 0.5);
          rumble(0, Math.min(1, impact * 0.1), Math.min(1, impact * 0.06), 0.2);
          if (b.flightTime > 0.35) log(`[jump] on the bike: ${b.flightTime.toFixed(1)} s in the air, landed at ${impact.toFixed(1)} m/s`);
        }
        b.flightTime = 0;
      }
    } else {
      const moved = Math.hypot(b.position.x - prevX, b.position.z - prevZ);
      let slopeVy = 0;
      if (moved > 1e-4) {
        const bx = b.position.x - (b.position.x - prevX) / moved * 1.2, bz = b.position.z - (b.position.z - prevZ) / moved * 1.2;
        // up a ramp (the skate park's, a trail's berm or jump, a dirt pile) it climbs its full slope; the street's own
        // gentle hills carry it less, so a crest needs real speed to leave the ground
        const steep = this.rampTop(b.position.x, b.position.z) > -Infinity ? 0.8 : 0.4;
        slopeVy = Math.max(-0.45, Math.min(steep, (ground - this.getGroundHeight(bx, bz, 'cyclist')) / 1.2)) * (moved / dt);
      }
      const ballistic = prevY + b.vy * dt - 4.9 * dt * dt;
      if (Number.isFinite(prevY) && ((ballistic > ground + 0.06 && Math.abs(b.speed) > 4) || ballistic > ground + 0.6)) {
        b.airborne = true;
        b.flightTime = 0;
        b.vy -= 9.8 * dt;
        b.position.y = ballistic;
      } else {
        b.vy = slopeVy;
        b.position.y = ground;
      }
    }

    // leaning as far as the turn it's making needs, at its speed (and none when it isn't turning)
    // (eased in: a rider tips into a turn over a moment, not at once)
    const targetLean = Math.max(-0.34, Math.min(0.34, -Math.atan(b.speed * turnRate / 9.8)));
    b.leanAngle += (targetLean - b.leanAngle) * Math.min(1, dt * 3.5);
    b.leanPivot.rotation.z = b.leanAngle;

    const wheelDelta = (b.speed / 0.35) * dt;
    b.frontWheel.rotation.x += wheelDelta;
    b.rearWheel.rotation.x += wheelDelta;

    // The cranks turn with the rear wheel through the gear it's in while pedalling and freewheel otherwise; the rider's
    // feet follow the pedals (see poseCharacters). The gears shift for the rider: up past about 100 rpm, down under
    // about 75, one at a time while pedalling (a derailleur needs the chain turning), each shift a click (b.shifts);
    // stopped, it's left in a low gear to start off in again
    b.gear ??= 2;
    b.shiftWait = Math.max(0, (b.shiftWait || 0) - dt);
    const cadence = (Math.max(0, b.speed) / BIKE_WHEEL / BIKE_GEARS[b.gear]) * 60;
    if (b.speed < 0.5) b.gear = Math.min(b.gear, 1);
    else if (throttle > 0 && !b.shiftWait && (cadence > 100 || (cadence < 75 && b.speed > 2.5))) {
      const next = Math.max(0, Math.min(BIKE_GEARS.length - 1, b.gear + (cadence > 100 ? 1 : -1)));
      if (next !== b.gear) { b.gear = next; b.shiftWait = 0.4; b.shifts = (b.shifts || 0) + 1; }
    }
    if (throttle > 0 && wheelDelta > 0) b.pedalPhase += wheelDelta / BIKE_GEARS[b.gear];
    this.feelRoad(b, dt, throttle);
    b.crankPivot.rotation.x = b.pedalPhase;
    for (const pedal of b.pedals) pedal.rotation.x = -b.pedalPhase;
  }

  // Paddling: forward and back paddle, left and right turn; the river's current carries the kayak downstream, and the
  // banks stop it (it only goes where the water is open, riverDepth). The paddle sweeps one blade then the other through
  // the water, and `strokes` counts each blade going in (the splash, main.js).
  // Pedalling a pedal boat: the paddle wheel turns with the pedals, pushing it on (or back) at a walking pace, and the
  // lever steers its rudder, turning it only while it moves. The current carries it as it carries a kayak, on the
  // livery's still pond hardly at all, and it stays on open water.
  // Bumping the Gallup Park livery's docks, its tied-up pedal boats and the boats out on its water (gallup-livery.js
  // collide), and the river's other docks and the boats tied to them (boat-docks.js): eased back clear of them, slowed, and a knock felt when it's hard
  bumpLiveryBoats(k, dt, afloat) {
    k._bumped = Math.max(0, (k._bumped || 0) - dt);
    // and the bridges' piers standing in the river (river.js pierPush), bumped as a dock is
    const pier = this._pierOut ??= { x: 0, z: 0 };
    const hit = this.livery?.collide(k.position.x, k.position.z, k.heading, k.boat, k.speed) || this.docks?.collide(k.position.x, k.position.z, k.heading)
      // and the kayakers and tubers out on the river (river-people.js)
      || this.riverPeople?.collide?.(k.position.x, k.position.z, k.heading, k.boat, k.speed)
      // and the motorboats left floating (trailers.js)
      || this.truckRigs?.collide?.(k.position.x, k.position.z, k.heading, k.boat)
      || (pierPush(k.position.x, k.position.z, 1.0, pier) && Math.hypot(pier.x, pier.z) > 1e-6 ? pier : null);
    if (!hit) return;
    const l = Math.hypot(hit.x, hit.z), m = Math.min(l, 0.6) / l;
    if (afloat(k.position.x + hit.x * m, k.position.z + hit.z * m)) { k.position.x += hit.x * m; k.position.z += hit.z * m; }
    // the part of its way that ran into it is lost
    const fx = Math.sin(k.heading), fz = Math.cos(k.heading), into = -(fx * hit.x + fz * hit.z) / l * Math.sign(k.speed || 1);
    if (into > 0.2) {
      if (Math.abs(k.speed) > 0.8 && !(k._bumped > 0)) {
        this.reportCollision(k, groundCollider, 'ground', k.position.x + fx * 1.2, k.position.y + 0.2, k.position.z + fz * 1.2, 0, 1, 0, Math.abs(k.speed) * 0.3);
        k._bumped = 0.6;
      }
      k.speed *= 1 - Math.min(1, dt * 6) * into;
    }
    k.driftX *= 0.8; k.driftZ *= 0.8;
  }

  updatePedalBoat(dt, k, throttle, turn) {
    k.strokeAmp += ((Math.abs(throttle) > 0.05 ? 1 : 0) - k.strokeAmp) * Math.min(1, dt * 3);
    k.stroke += dt * throttle * 5.5;
    k.pedalWheel.rotation.x = k.stroke;
    // the steersman's hands: the left on the gunwale, the right on the lever, which leans with the turn
    k.hands[0].set(0.62, 0.42, -0.08);
    k.hands[1].set(0.02 - turn * 0.06, 0.62, 0.24);
    k.twist = turn * 0.08;
    k.speed += (throttle * 1.5 - 0.35 * k.speed * Math.abs(k.speed) - 0.25 * k.speed) * dt;
    const turnTarget = turn * 0.55 * Math.min(1, 0.25 + Math.abs(k.speed) / 1.2) * Math.sign(k.speed || 1);
    k.turnVel += (turnTarget - k.turnVel) * Math.min(1, dt * 2.2);
    const flow = this._flow ??= { x: 0, z: 0 };
    const m = riverFlow(k.position.x, k.position.z, flow) ? KAYAK_CURRENT * this.riverScale * 0.4 * riverDepth(k.position.x, k.position.z) * (1 - 0.92 * this.kayakStill(k, dt)) : 0;
    k.driftX += (flow.x * m - k.driftX) * Math.min(1, dt);
    k.driftZ += (flow.z * m - k.driftZ) * Math.min(1, dt);
    const h = k.heading + k.turnVel * dt;
    const nx = k.position.x + (Math.sin(h) * k.speed + k.driftX) * dt, nz = k.position.z + (Math.cos(h) * k.speed + k.driftZ) * dt;
    const afloat = (x, z) => riverDepth(x, z) > 0.4 && riverDepth(x + Math.sin(h) * 1.4, z + Math.cos(h) * 1.4) > 0.2 &&
      riverDepth(x - Math.sin(h) * 1.4, z - Math.cos(h) * 1.4) > 0.2;
    k.heading = h;
    if (afloat(nx, nz)) { k.position.x = nx; k.position.z = nz; }
    else { k.speed *= -0.2; k.driftX = k.driftZ = 0; }
    this.bumpLiveryBoats(k, dt, afloat);
    const level = waterLevel(k.position.x, k.position.z) ?? k.position.y;
    k.position.y = level;
    k.groundSpeed = Math.hypot(Math.sin(h) * k.speed + k.driftX, Math.cos(h) * k.speed + k.driftZ);
    k.mesh.position.copy(k.position);
    k.mesh.rotation.y = k.heading;
    k.tiltPivot.rotation.set(Math.sin(k.stroke * 0.5) * 0.008, 0, -k.turnVel * Math.abs(k.speed) * 0.02);
    // the wheel churns rings off the stern as it turns
    const turns = Math.floor(k.stroke / 1.6);
    if (turns !== k._churn) {
      k._churn = turns;
      if (Math.abs(throttle) > 0.05) this.kayakRipple(k, k.position.x - Math.sin(h) * 1.2, k.position.z - Math.cos(h) * 1.2, 0.5);
    }
    this.updateRipples(k, dt);
  }

  // The motorboat: the outboard pushes it up onto a plane, its bow rising as it climbs over its own wave and settling
  // once it's up; it steers by the engine, so it turns with way on or with the throttle open, leaning into the turn and
  // sliding a little wide, and settles off the plane when it's let go. The banks, the weirs and the cascades stop it.
  updateMotorboat(dt, k, throttle, turn, elapsed) {
    if (k.ashore || k.beached) { this.updateBoatAshore(dt, k, throttle, turn); return; }
    k.steer = (k.steer ?? 0) + (turn - (k.steer ?? 0)) * Math.min(1, dt * 5);
    k.rev = (k.rev ?? 0) + (Math.abs(throttle) - (k.rev ?? 0)) * Math.min(1, dt * 4);
    if (k.outboard) k.outboard.rotation.y = -k.steer * 0.5;
    const hx = -0.53, hy = 0.8, hz = 0.28, a = -k.steer * 1.1;
    k.hands[0].set(hx + Math.cos(a) * 0.16, hy + Math.sin(a) * 0.12, hz);
    k.hands[1].set(hx - Math.cos(a) * 0.16, hy - Math.sin(a) * 0.12, hz);
    k.twist = k.steer * 0.12;
    const v = k.speed, av = Math.abs(v);
    // the push, and the drag: a hump of it getting onto the plane, then rising slower; about 19 m/s (43 mph) flat out
    const drag = 0.06 * v + 0.0145 * v * av + Math.sign(v) * 1.1 * Math.exp(-(((av - 4) / 2) ** 2)) * Math.min(1, av / 2);
    k.speed += (throttle > 0 ? throttle * 6.6 : throttle / 0.6 * 1.5) * dt - drag * dt;
    const planed = smooth01((av - 4) / 4);
    k.planing = (k.planing ?? 0) + (planed - (k.planing ?? 0)) * Math.min(1, dt * 3);
    const bite = Math.min(1, av / 3) + (Math.abs(throttle) > 0.05 ? 0.35 : 0);
    const want = k.steer * Math.min(1, bite) * (1.1 - 0.3 * k.planing) * (v < -0.2 ? -1 : 1);
    k.turnVel += (want - k.turnVel) * Math.min(1, dt * 3);
    const flow = this._flow ??= { x: 0, z: 0 };
    const m = riverFlow(k.position.x, k.position.z, flow) ? KAYAK_CURRENT * this.riverScale * 0.4 * riverDepth(k.position.x, k.position.z) * (1 - 0.92 * this.kayakStill(k, dt)) : 0;
    // what it slides sideways in a turn, with the current
    const sh0 = Math.sin(k.heading), ch0 = Math.cos(k.heading), slip = -k.turnVel * k.speed * 0.28;
    const wx = (m ? flow.x * m : 0) + ch0 * slip, wz = (m ? flow.z * m : 0) - sh0 * slip;
    k.driftX += (wx - k.driftX) * Math.min(1, dt * 2);
    k.driftZ += (wz - k.driftZ) * Math.min(1, dt * 2);
    const fits = (x, z, h) => runaboutFits(x, z, h) && !onWeirRocks(x, z);
    const x0 = k.position.x, z0 = k.position.z, was = fits(x0, z0, k.heading);
    if (!was) {
      // put down or wedged somewhere it doesn't float: ease out to the nearest place it does
      k.wedged = (k.wedged ?? 0) + dt;
      let best = null;
      for (let r = 0.5; r <= 30 && !best; r += 1) for (let i = 0; i < 16 && !best; i++) {
        const b = i / 16 * Math.PI * 2, px = x0 + Math.sin(b) * r, pz = z0 + Math.cos(b) * r;
        for (const dh of [0, 0.5, -0.5, 1, -1, Math.PI / 2]) if (fits(px, pz, k.heading + dh)) { best = [px, pz, dh]; break; }
      }
      if (best) {
        const t = k.wedged > 2 ? 1 : Math.min(1, dt * 2);
        k.position.x += (best[0] - x0) * t; k.position.z += (best[1] - z0) * t; k.heading += best[2] * t;
      }
      k.speed *= 1 - Math.min(1, dt * 3);
    } else k.wedged = 0;
    let h = k.heading + k.turnVel * dt;
    if (was && !fits(k.position.x, k.position.z, h)) { h = k.heading; k.turnVel *= 0.4; }
    k.heading = h;
    const sh = Math.sin(h), ch = Math.cos(h);
    const nx = k.position.x + (sh * k.speed + k.driftX) * dt, nz = k.position.z + (ch * k.speed + k.driftZ) * dt;
    // run at a bank on the plane: up it and off, out of the water (updateBoatAshore)
    if (was && k.speed > 7 && !fits(nx, nz, h)) {
      const ahead = RUNABOUT.halfL + 1.2, ax = nx + sh * ahead, az = nz + ch * ahead, level = waterLevel(nx, nz);
      const bank = this.getGroundHeight(ax, az, 'car', k.position.y + 1) - (level ?? k.position.y);
      if (riverDepth(ax, az) < 0.3 && bank < 2.2 && !inCascades(nx, nz)) {
        k.ashore = { vx: sh * k.speed + k.driftX, vz: ch * k.speed + k.driftZ, vy: 1.2 + k.speed * 0.26, spin: k.turnVel * 0.5 };
        this.kayakSpray(k, k.position.x + sh * 2.4, k.position.z + ch * 2.4, 0.5);
        rumble(0, 0.6, 0.7, 0.2);
        log(`[boat] jumped ashore at ${Math.round(k.speed * 2.237)} mph`);
        return;
      }
    }
    if (was) {
      if (fits(nx, nz, h)) { k.position.x = nx; k.position.z = nz; }
      else if (fits(nx, k.position.z, h)) { k.position.x = nx; k.speed *= 1 - Math.min(1, dt * 3); k.driftZ = 0; }
      else if (fits(k.position.x, nz, h)) { k.position.z = nz; k.speed *= 1 - Math.min(1, dt * 3); k.driftX = 0; }
      else {
        // run up on the bank
        if (Math.abs(k.speed) > 1) {
          this.reportCollision(k, groundCollider, 'ground', nx + sh * 2, k.position.y + 0.2, nz + ch * 2, 0, 1, 0, Math.abs(k.speed) * 0.5);
          rumble(0, Math.min(1, Math.abs(k.speed) / 10), 0.5, 0.2);
        }
        k.speed *= -0.15;
        k.driftX = k.driftZ = 0;
      }
    }
    this.bumpLiveryBoats(k, dt, (x, z) => fits(x, z, k.heading));
    k.position.y = waterLevel(k.position.x, k.position.z) ?? k.position.y;
    k.groundSpeed = Math.min(30, Math.hypot(k.position.x - x0, k.position.z - z0) / dt);
    k.mesh.position.copy(k.position);
    k.mesh.rotation.y = k.heading;
    // the wake, the spray thrown out from its sides on the plane, the wash off the stern
    const w = waterDisturb.wake.value;
    w.x += (Math.min(1, Math.max(0, av - 0.3) / 3) - w.x) * Math.min(1, dt * 3);
    waterDisturb.bow.value.set(k.position.x + sh * 2.6, k.position.z + ch * 2.6, sh, ch);
    (k.wake ??= createBoatWake(this.scene)).update(dt, { x: k.position.x - sh * 2.7, z: k.position.z - ch * 2.7, heading: h, speed: k.speed });
    k._sprayAt = (k._sprayAt ?? 0) - dt;
    if (k._sprayAt <= 0 && av > 4.5) {
      k._sprayAt = 0.16;
      k._spraySide = -(k._spraySide ?? 1);
      const side = k._spraySide * 1.15, back = 0.2 - k.planing * 1.4;
      this.kayakSpray(k, k.position.x + ch * side + sh * back, k.position.z - sh * side + ch * back, 0.06 + 0.12 * k.planing, true);
    }
    k._churnAt = (k._churnAt ?? 0) - dt;
    if (k._churnAt <= 0 && (k.rev > 0.1 || av > 1)) {
      k._churnAt = 0.28;
      this.kayakRipple(k, k.position.x - sh * 3.3, k.position.z - ch * 3.3, Math.min(1, 0.4 + av * 0.08));
    }
    this.updateRipples(k, dt);
    // its trim: bow up over the hump, near level on the plane with a little chop, leaning into its turns
    const hump = Math.exp(-(((av - 4.5) / 2.2) ** 2)) * (k.speed > 0 ? 1 : 0);
    const chop = Math.min(1, av / 10) * Math.sin(elapsed * 9.1) * 0.012;
    k.trim = (k.trim ?? 0) + ((hump * 0.16 * (0.4 + 0.6 * k.rev) + k.planing * 0.05) - (k.trim ?? 0)) * Math.min(1, dt * 3);
    k.lean = (k.lean ?? 0) + (k.turnVel * Math.min(1, av / 8) * 0.28 - (k.lean ?? 0)) * Math.min(1, dt * 4);
    k.tiltPivot.position.y = Math.sin(elapsed * 1.5) * 0.02 + k.planing * 0.14 + Math.abs(chop);
    k.tiltPivot.rotation.set(-k.trim + chop + Math.sin(elapsed * 1.1) * 0.008, 0, -k.lean + Math.sin(elapsed * 1.3) * 0.014);
  }

  // The motorboat out of the water: thrown off a bank into the air, coming down on the land to slide to a stop on its
  // hull, against whatever's in the way; or back down in the water, to be driven on. Come to rest ashore it's beached,
  // and only a boat trailer gets it back (main.js haulBoat).
  updateBoatAshore(dt, k, throttle, turn) {
    const KEEL = 0.24, p = k.position;
    k.rev = (k.rev ?? 0) + (Math.abs(throttle) - (k.rev ?? 0)) * Math.min(1, dt * 4);
    k.steer = (k.steer ?? 0) + (turn - (k.steer ?? 0)) * Math.min(1, dt * 5);
    if (k.outboard) k.outboard.rotation.y = -k.steer * 0.5;
    const ha = -k.steer * 1.1;
    k.hands[0].set(-0.53 + Math.cos(ha) * 0.16, 0.8 + Math.sin(ha) * 0.12, 0.28);
    k.hands[1].set(-0.53 - Math.cos(ha) * 0.16, 0.8 - Math.sin(ha) * 0.12, 0.28);
    k.wake?.update(dt);
    const w = waterDisturb.wake.value;
    w.x *= 1 - Math.min(1, dt * 4);
    this.updateRipples(k, dt);
    const a = k.ashore;
    const ground = () => this.getGroundHeight(p.x, p.z, 'car', p.y + 0.6);
    let pitch = 0, roll = 0;
    if (a) {
      const was = { x: p.x, z: p.z };
      p.x += a.vx * dt; p.z += a.vz * dt;
      k.heading += a.spin * dt;
      // walls, posts, trees and parked cars, as a trailer meets them (towTrailer)
      const b = k.hullBody ??= { type: 'car', isTrailer: true, position: p, heading: 0, speed: 0, vx: 0, vz: 0, angularVel: 0,
        boxW: RUNABOUT.halfW, boxL: RUNABOUT.halfL, mass: 1200, drive: { mass: 1200 }, pitchVel: 0, rollVel: 0, heaveVel: 0, prevX: 0, prevZ: 0 };
      b.position = p; b.heading = k.heading; b.prevX = was.x; b.prevZ = was.z;
      const sn = Math.sin(k.heading), cs = Math.cos(k.heading);
      b.speed = a.vx * sn + a.vz * cs; b.vx = a.vx - sn * b.speed; b.vz = a.vz - cs * b.speed; b.angularVel = a.spin;
      const g = k.hullNear ??= { list: [], gx: NaN, gz: NaN, r: 0 };
      if (!(Math.abs(p.x - g.gx) < 12 && Math.abs(p.z - g.gz) < 12)) {
        g.gx = p.x; g.gz = p.z; g.r = 34;
        g.list.length = 0;
        for (const c of this.nearColliders(p.x, p.z, g.r)) g.list.push(c);
      }
      this.resolveHorizontalCollision(p, 1.35, b, b, g);
      a.vx = sn * b.speed + b.vx; a.vz = cs * b.speed + b.vz;
      a.spin = Math.max(-2, Math.min(2, b.angularVel));
      // up and down
      const level = waterLevel(p.x, p.z), gy = ground();
      const water = level != null && riverDepth(p.x, p.z) > 0.12 && gy < level;
      const floor = water ? Math.max(level, gy + KEEL) : gy + KEEL;
      const afloat = water && level >= gy + KEEL;
      const sp = Math.hypot(a.vx, a.vz);
      a.vy -= 9.8 * dt;
      p.y += a.vy * dt;
      if (p.y <= floor) {
        const rise = floor - p.y, hit = -a.vy;
        p.y = floor;
        if (afloat) {
          if (hit > 1.5) {
            this.kayakSpray(k, p.x, p.z, Math.min(1.5, 0.4 + hit * 0.15));
            rumble(0, 0.5, 0.6, 0.2);
          }
          a.vy = 0;
          if (runaboutFits(p.x, p.z, k.heading) && !onWeirRocks(p.x, p.z)) {
            // afloat again, driven on from here
            k.speed = a.vx * sn + a.vz * cs;
            k.driftX = k.driftZ = 0;
            k.turnVel = 0;
            k.ashore = null;
            log('[boat] back in the water');
            return;
          }
          const s = Math.exp(-dt * 1.2);
          a.vx *= s; a.vz *= s;
          if (sp < 0.4) { k.ashore = null; k.speed = 0; return; } // (eased out to where it floats)
        } else {
          if (hit > 2.5) {
            this.reportCollision(k, groundCollider, 'ground', p.x, gy + 0.1, p.z, 0, 1, 0, hit);
            rumble(0, Math.min(1, hit / 8), Math.min(1, hit / 6), 0.25);
          }
          // a hard landing hops; a climb throws it on up
          a.vy = hit > 3 ? hit * 0.22 : Math.max(0, Math.min(3.5, a.vy + rise / Math.max(dt, 1e-3) * 0.22));
          // sliding on its hull, more readily along it than sideways
          // (and what it climbs comes off its speed)
          const climb = Math.max(0, rise - Math.max(0, hit) * dt), left = Math.sqrt(Math.max(0, sp * sp - 19.6 * climb));
          const slow = Math.max(0, left - 8 * dt) / (sp || 1);
          const along = (a.vx * sn + a.vz * cs) * slow, side = (a.vx * cs - a.vz * sn) * slow * Math.exp(-dt * 2.5);
          a.vx = sn * along + cs * side; a.vz = cs * along - sn * side;
          a.spin *= Math.exp(-dt * 2);
          if (Math.hypot(a.vx, a.vz) < 0.25 && a.vy < 0.5) {
            k.ashore = null;
            k.beached = true;
            log('[boat] beached');
          }
        }
        a.grounded = true;
      } else a.grounded = p.y - floor < 0.06;
      k.groundSpeed = Math.min(30, Math.hypot(p.x - was.x, p.z - was.z) / Math.max(dt, 1e-3));
      k.speed = a.vx * sn + a.vz * cs;
      if (!a.grounded) pitch = Math.max(-0.5, Math.min(0.5, Math.atan2(a.vy, Math.max(6, sp)) * 0.8));
    } else {
      const level = waterLevel(p.x, p.z), gy = ground();
      p.y = Math.max(gy + KEEL, level != null && riverDepth(p.x, p.z) > 0.12 && gy < level ? level : -Infinity);
      k.speed = k.groundSpeed = 0;
      k.driftX = k.driftZ = k.turnVel = 0;
    }
    if (!a || a.grounded) {
      [pitch, roll] = groundTilt(p.x, p.z, k.heading, 4.5, 1.8);
      if (k.beached) roll += 0.13; // over on its chine
    }
    const ease = Math.min(1, dt * 7);
    k.trim = (k.trim ?? 0) + (pitch - (k.trim ?? 0)) * ease;
    k.lean = (k.lean ?? 0) + (roll - (k.lean ?? 0)) * ease;
    k.planing = 0;
    k.mesh.position.copy(p);
    k.mesh.rotation.y = k.heading;
    k.tiltPivot.position.y = 0;
    k.tiltPivot.rotation.set(-k.trim, 0, -k.lean);
  }
  // Nothing solid within `r` of (x, z), its ground at y (a ramp let down there: trailers.js)
  clearSpot(x, z, r, y) {
    const body = collisionBody('person', r, 0);
    for (const c of this.nearColliders(x, z, r + 2)) if (!c.knock?.down && buildingContact(c, x, y + 0.2, z, body, null)) return false;
    return true;
  }
  // What G does for the rig the player's driving: 'haul' a boat onto the empty trailer, 'launch' or 'unload' the one on
  // it, 'unhitch' the trailer, 'hitch' one left (`l`), or null
  towAction() {
    const c = this.entities.car, t = c.trailer;
    // (only stopped or creeping: the pad's up is also the siren and the zoom, and a boat let down at 60 mph isn't)
    if (this.activeMode !== 'car' || c.airborne || Math.abs(c.speed) > 4) return null;
    if (c.special === 'wrecker') return liftAction(c, this);
    if (!t) {
      const kind = this.carLook?.kind;
      if ((kind !== 'pickup' && kind !== 'semi') || !this.truckRigs?.loose?.length) return null;
      const h = hitchOf(kind), l = this.truckRigs.looseNear(c.position.x + Math.sin(c.heading) * h, c.position.z + Math.cos(c.heading) * h, c.heading, kind === 'semi');
      return l ? { does: 'hitch', l } : null;
    }
    if (!t.placed) return null;
    const haul = this.boatToHaul();
    if (haul) return { does: 'haul', haul };
    if (t.kind === 'boat') {
      if (this.ownBoatAfloat()) return { does: 'launch' };
      // on land: beside it, clear of the way up the trailer as a ramp, or off its back
      const sn = Math.sin(t.yaw), cs = Math.cos(t.yaw);
      for (const [lz, lx] of [[RUNABOUT.mid, -3], [RUNABOUT.mid, 3], [t.spec.rear - 3.4, 0]]) {
        const x = t.hx + sn * lz + cs * lx, z = t.hz + cs * lz - sn * lx;
        if ([-2, 0, 2].every((f) => this.clearSpot(x + sn * f, z + cs * f, 1.1, this.getGroundHeight(x, z, 'car', c.position.y + 1)))) return { does: 'unload', x, z };
      }
    }
    return { does: 'unhitch' };
  }
  // The boat on the player's trailer let down at (x, z) on land
  unloadBoat(x, z) {
    const c = this.entities.car, t = c.trailer, g = this.getGroundHeight(x, z, 'car', c.position.y + 1);
    const [pitch, roll] = groundTilt(x, z, t.yaw, 4.5, 1.8);
    this.truckRigs.floatBoat(x, z, t.yaw, t.thex, { y: g + 0.6, pitch, roll });
    const b = this.truckRigs.launched[this.truckRigs.launched.length - 1];
    b.settle = true;
    b.vx = Math.sin(c.heading) * c.speed; b.vz = Math.cos(c.heading) * c.speed; b.w = 0;
    this.setTrailerBoat(false);
    this._letOff = { x: t.hx, z: t.hz };
  }
  // The trailer let go where it is (trailers.js `unhitch`), and one left taken on
  unhitchTrailer() {
    const c = this.entities.car, t = c.trailer, { speed, vx, vz, angularVel, steerAngle } = c;
    this.truckRigs.unhitch({ trailer: t.kind, thex: t.thex, hx: t.hx, hz: t.hz, yaw: t.yaw, v: Math.abs(t.body.speed) > 0.5 ? t.body.speed : 0 });
    const look = { ...this.carLook };
    delete look.trailer; delete look.thex;
    this.restyleCar(look);
    Object.assign(c, { speed, vx, vz, angularVel, steerAngle });
    this._letOff = null;
  }
  hitchTrailer(l) {
    const c = this.entities.car;
    this.restyleCar({ ...this.carLook, ...this.truckRigs.hitch(l) });
    this.stopCar(c);
    this.towTrailer(c, 1 / 60, false);
    this.poseTrailer(c, 0);
  }
  // The boat an empty trailer behind the player's pickup can take on now: the player's own motorboat or one left
  // (trailers.js), in the water or ashore, its trailer backed up to it
  boatToHaul() {
    const c = this.entities.car, t = c.trailer, k = this.entities.kayak;
    if (this.activeMode !== 'car' || !t?.placed || t.kind !== 'boattrailer' || Math.abs(c.speed) > 2) return null;
    // (not the one just let off it, till it's driven on a little: G then unhitches the trailer)
    if (this._letOff && Math.hypot(t.hx - this._letOff.x, t.hz - this._letOff.z) < 4) return null;
    this._letOff = null;
    // (beside the trailer anywhere along it, not only lined up behind: it's winched on)
    const sn = Math.sin(t.yaw), cs = Math.cos(t.yaw), L = -t.spec.rear, REACH = 6.5;
    const near = (x, z) => {
      const back = Math.max(0, Math.min(L, -((x - t.hx) * sn + (z - t.hz) * cs)));
      return Math.hypot(x - t.hx + sn * back, z - t.hz + cs * back) < REACH;
    };
    if (k.boat === 'motorboat' && near(k.position.x, k.position.z)) return { own: true, hex: k.boatHex };
    const b = this.truckRigs?.launched?.find((o) => near(o.x, o.z));
    return b ? { b, hex: b.thex } : null;
  }

  updateKayak(dt, elapsed) {
    if (dt <= 0) return;
    const k = this.entities.kayak;
    const throttle = Number(this.keys.forward || 0) - 0.6 * Number(this.keys.backward || 0);
    const turn = Number(this.keys.left || 0) - Number(this.keys.right || 0);

    // the stroke: one blade, then the other, at a pace set by how hard the player paddles. Each blade goes in up by
    // the paddler's feet, is pulled back along the hull fully under water, and comes out at the hip (a reverse stroke
    // runs the other way); the shaft swings over to the other side in between.
    const effort = Math.min(1, Math.max(Math.abs(throttle), Math.abs(turn)));
    if (k.boat === 'paddleboat') { this.updatePedalBoat(dt, k, throttle, turn); return; }
    if (k.boat === 'motorboat') { this.updateMotorboat(dt, k, throttle, turn, elapsed); return; }
    // a sprint: held hard forward, the first few seconds of it come harder and quicker, till the paddler's breath runs
    // out; easing off (or stopping) gets it back
    k.burst ??= 1;
    if (throttle > 0.95) k.burst = Math.max(0, k.burst - dt / 6);
    else if (throttle < 0.6) k.burst = Math.min(1, k.burst + dt / 8);
    const sprint = throttle > 0.95 ? Math.min(1, k.burst * 3) : 0;
    // a canoe, a rowboat or a tube: paddled, rowed or paddled by hand as it is (player-boats.js), and going as it goes
    const feel = k.open ? FEEL[k.boat] : null;
    let wet, roll;
    const sh = Math.sin(k.heading), ch = Math.cos(k.heading);
    if (feel) {
      const ripple = (lx, lz, strength) => this.kayakRipple(k, k.position.x + lx * ch + lz * sh, k.position.z - lx * sh + lz * ch, strength);
      ({ wet, roll } = k.open.stroke(k, dt, throttle, turn, effort, sprint, ripple));
    } else {
      k.strokeAmp += ((effort > 0.05 ? 1 : 0) - k.strokeAmp) * Math.min(1, dt * 4);
      const entry = (phase) => Math.floor((phase - 0.15 * Math.PI) / Math.PI);
      const before = entry(k.stroke);
      if (effort > 0.05) k.stroke += dt * Math.PI * 2 * 0.72 * (0.6 + 0.4 * effort) * (1 + 0.35 * sprint) * (throttle < 0 ? -1 : 1);
      const s = Math.sin(k.stroke), as = Math.abs(s);
      const deep = as < 0.7 ? (as / 0.7) ** 2 * (3 - 2 * as / 0.7) : 1; // held down through the pull
      roll = k.strokeAmp * 0.84 * Math.sign(s) * deep;
      const yaw = k.strokeAmp * 0.55 * Math.cos(k.stroke);
      k.paddle.rotation.set(0, yaw, roll, 'YZX');
      const dx = Math.cos(roll) * Math.cos(yaw), dy = Math.sin(roll), dz = -Math.cos(roll) * Math.sin(yaw);
      const c = k.paddle.position;
      k.hands[0].set(c.x + dx * 0.34, c.y + dy * 0.34, c.z + dz * 0.34);
      k.hands[1].set(c.x - dx * 0.34, c.y - dy * 0.34, c.z - dz * 0.34);
      k.twist = -yaw * 0.6;
      // the lower blade's middle (in the kayak's frame), and how much of the blade is under the water line
      const down = dy > 0 ? -1 : 1;
      const bx = c.x + down * dx * 1.02, by = c.y + down * dy * 1.02, bz = c.z + down * dz * 1.02;
      wet = Math.max(0, Math.min(1, (0.02 - by) / 0.16 + 0.5));
      const bladeX = k.position.x + bx * ch + bz * sh, bladeZ = k.position.z - bx * sh + bz * ch;
      if (entry(k.stroke) !== before) {
        k.strokes++;
        k.strokeSide = -down;
        this.kayakRipple(k, bladeX, bladeZ, 1);
      }
      if (wet > 0.5 && !k._bladeIn) k._bladeIn = true;
      else if (wet < 0.2 && k._bladeIn) { k._bladeIn = false; this.kayakRipple(k, bladeX, bladeZ, 0.6); }
    }

    // Only a blade in the water moves the kayak: each pull surges it on, and the hull's drag (rising with the square
    // of its speed) slows it between strokes: about 3 m/s (6-7 mph) through the water, about 4 (9 mph) in a sprint
    // (quicker than a touring paddler's 2: the person found that too slow to enjoy)
    const pull = Math.abs(throttle) > 0.05 ? wet * Math.sign(throttle) * (feel?.pull ?? 5.6) * (0.6 + 0.4 * Math.abs(throttle)) * (1 + 0.75 * sprint) : 0;
    // (a sleek hull: it glides on between strokes)
    k.speed += (pull - (feel?.drag2 ?? 0.12) * k.speed * Math.abs(k.speed) - (feel?.drag1 ?? 0.1) * k.speed) * dt;
    // a turn is a sweep stroke: stronger while a blade is in
    const turnTarget = turn * (0.6 + 0.5 * wet) * (0.95 + Math.min(1, Math.abs(k.speed) / 2) * 0.45) * (feel?.turn ?? 1);
    k.turnVel += (turnTarget - k.turnVel) * Math.min(1, dt * 3.2);
    // (a canoe's stroke on one side swings its bow the other way; a tube turns about as it drifts)
    if (feel) k.turnVel += (k.yawKick || 0) * dt;
    if (k.boat === 'tube') k.turnVel += Math.sin(elapsed * 0.21 + 1.3) * Math.sin(elapsed * 0.13) * 0.12 * dt;

    // the current, strongest out in the middle of the river, carries the kayak along, and where it runs faster at
    // one end than the other (a bend, the edge of the channel) it turns the kayak too
    const flow = this._flow ??= { x: 0, z: 0 };
    // (all but stilled on the ponds and the slack water into Gallup)
    const slack = 1 - 0.92 * this.kayakStill(k, dt);
    const current = (x, z) => riverFlow(x, z, flow) ? KAYAK_CURRENT * this.riverScale * slack * (0.35 + 0.65 * riverDepth(x, z)) : 0;
    let cx = 0, cz = 0;
    {
      const m = current(k.position.x, k.position.z);
      cx = flow.x * m; cz = flow.z * m;
    }
    // on the pond above the cascades: still water, drawing slowly into their channel
    const still = this._still ??= { x: 0, z: 0, weight: 0 };
    if (!pondDraw(k.position.x, k.position.z, still)) still.weight = 0;
    else { cx += (still.x - cx) * still.weight; cz += (still.z - cz) * still.weight; }
    // in the Argo Cascades: their own current, down the channel and quick through each chute, and rough below it
    const rapid = this._rapid ??= { x: 0, z: 0, rough: 0, weight: 0 };
    if (!cascadeCurrent(k.position.x, k.position.z, rapid)) { rapid.rough = rapid.weight = 0; rapid.drop = -1; }
    else { cx += (rapid.x - cx) * rapid.weight; cz += (rapid.z - cz) * rapid.weight; }
    // the wind pushes it a little downwind, well under the current (windDrift, m/s, from outdoors.js)
    if (this.windDrift) { cx += this.windDrift.x * (1 - rapid.weight); cz += this.windDrift.z * (1 - rapid.weight); }
    const follow = Math.min(1, dt * (0.9 + 2.4 * rapid.rough));
    this.kayakDrop(k, rapid, sh, ch);
    k.driftX += (cx - k.driftX) * follow;
    k.driftZ += (cz - k.driftZ) * follow;
    {
      const mb = current(k.position.x + sh * 1.6, k.position.z + ch * 1.6), bowX = flow.x * mb, bowZ = flow.z * mb;
      const ms = current(k.position.x - sh * 1.6, k.position.z - ch * 1.6), sternX = flow.x * ms, sternZ = flow.z * ms;
      // across the hull: what the bow is pushed sideways more than the stern swings the heading
      k.turnVel += ((bowX - sternX) * ch - (bowZ - sternZ) * sh) / 3.2 * Math.min(1, dt * 2.5) * (1 - still.weight);
    }

    // afloat: the middle, the bow and the stern all over open water (the Argo Cascades' channel is open; the rocks of
    // their weirs aren't, but for the chute through each)
    const open = (x, z) => (onWeirRocks(x, z) ? 0 : cascadeDepth(x, z, riverDepth(x, z)));
    // (its bow and stern as far out as the boat is long)
    const half = feel?.half ?? 1.55;
    const afloat = (x, z, h) => {
      const sn = Math.sin(h) * half, cs = Math.cos(h) * half;
      return open(x, z) > 0.45 && open(x + sn, z + cs) > 0.2 && open(x - sn, z - cs) > 0.2;
    };
    // how far from aground: above 0 afloat; wedged on the rocks, any turn or move that doesn't make it worse is let go
    const fit = (x, z, h) => {
      const sn = Math.sin(h) * half, cs = Math.cos(h) * half;
      return Math.min(open(x, z) - 0.45, open(x + sn, z + cs) - 0.2, open(x - sn, z - cs) - 0.2);
    };
    const freed = (x, z, h) => afloat(x, z, h) || fit(x, z, h) >= fit(k.position.x, k.position.z, k.heading) - 1e-3;
    {
      // wedged for a moment: ease out to the nearest place the whole hull floats
      const wedged = !afloat(k.position.x, k.position.z, k.heading);
      k.wedged = wedged ? (k.wedged ?? 0) + dt : 0;
      if (k.wedged > 0.6 || (wedged && onWeirRocks(k.position.x, k.position.z))) {
        let best = null;
        for (let r = 1; r <= 10 && !best; r += 1) {
          for (let a = 0; a < 16 && !best; a++) {
            const ang = (a / 16) * Math.PI * 2, px = k.position.x + Math.sin(ang) * r, pz = k.position.z + Math.cos(ang) * r;
            for (const dh of [0, 0.4, -0.4, 0.8, -0.8]) if (afloat(px, pz, k.heading + dh)) { best = [px, pz, dh]; break; }
          }
        }
        if (best) {
          const t = Math.min(1, dt * 2.5);
          k.position.x += (best[0] - k.position.x) * t; k.position.z += (best[1] - k.position.z) * t;
          k.heading += best[2] * t;
          k.speed *= 0.5; k.driftX = k.driftZ = 0;
        }
      }
    }
    const x = k.position.x, z = k.position.z;
    // (not on a weir's rocks, which sit in the river's water: the wedged kayak eases off them above)
    if (!afloat(x, z, k.heading) && open(x, z) < 0.2 && !onWeirRocks(x, z)) {
      // somehow ashore: back to the nearest water
      const water = nearestWater(x, z, 2500);
      if (water) { k.position.x = water.x; k.position.z = water.z; }
    }
    let heading = k.heading + k.turnVel * dt;
    if (!freed(k.position.x, k.position.z, heading)) { heading = k.heading; k.turnVel *= 0.3; }
    k.heading = heading;
    const vx = Math.sin(heading) * k.speed + k.driftX, vz = Math.cos(heading) * k.speed + k.driftZ;
    const nx = k.position.x + vx * dt, nz = k.position.z + vz * dt;
    if (freed(nx, nz, heading)) {
      k.position.x = nx; k.position.z = nz;
    } else if (afloat(nx, k.position.z, heading)) {
      k.position.x = nx; k.speed *= 1 - Math.min(1, dt * 2); k.driftZ = 0;
    } else if (afloat(k.position.x, nz, heading)) {
      k.position.z = nz; k.speed *= 1 - Math.min(1, dt * 2); k.driftX = 0;
    } else {
      // nosed into a weir's rocks above its drop: the water pouring for the chute carries the kayak along the rocks
      // to it, as long as that frees the hull no less
      if (rapid.drop >= 0 && rapid.ds < 0 && Math.abs(rapid.lat) > 0.5 && onWeirRocks(k.position.x + sh * 1.7, k.position.z + ch * 1.7)) {
        const toward = -Math.sign(rapid.lat), px = k.position.x - rapid.tz * toward * 1.1 * dt, pz = k.position.z + rapid.tx * toward * 1.1 * dt;
        if (freed(px, pz, heading)) { k.position.x = px; k.position.z = pz; }
      }
      // nosed into the bank: stop, and ease back out towards deeper water
      if (Math.abs(k.speed) > 0.8) this.reportCollision(k, groundCollider, 'ground', nx, k.position.y + 0.2, nz, 0, 1, 0, Math.abs(k.speed) * 0.4);
      k.speed *= 0.3;
      k.driftX = k.driftZ = 0;
      const e = 1.5;
      const gx = open(k.position.x + e, k.position.z) - open(k.position.x - e, k.position.z);
      const gz = open(k.position.x, k.position.z + e) - open(k.position.x, k.position.z - e);
      const gl = Math.hypot(gx, gz);
      if (gl > 1e-4) {
        const px = k.position.x + gx / gl * 0.6 * dt, pz = k.position.z + gz / gl * 0.6 * dt;
        if (open(px, pz) >= open(k.position.x, k.position.z)) { k.position.x = px; k.position.z = pz; }
      }
    }
    this.bumpLiveryBoats(k, dt, (x, z) => afloat(x, z, k.heading) || onWeirRocks(x, z));
    k.position.y = waterLevel(k.position.x, k.position.z) ?? k.position.y;
    // over the river bed: the paddling and the current together, which the speed on screen shows
    k.groundSpeed = Math.min(9, Math.hypot(k.position.x - x, k.position.z - z) / dt);
    const through = Math.abs(k.speed);
    // the wake off the bow, as strong as the kayak is fast through the water
    const w = waterDisturb.wake.value;
    w.x += (Math.min(1, Math.max(0, through - 0.2) / 3) - w.x) * Math.min(1, dt * 3);
    waterDisturb.bow.value.set(k.position.x + sh * 1.7, k.position.z + ch * 1.7, sh, ch);
    this.updateRipples(k, dt);

    // bobbing on the water, leaning into turns and rocking with the stroke
    // and in the cascades, nosing down each drop and tossed about in the white water below it
    const bowY = waterLevel(k.position.x + sh * 1.2, k.position.z + ch * 1.2), sternY = waterLevel(k.position.x - sh * 1.2, k.position.z - ch * 1.2);
    const pitch = bowY != null && sternY != null ? Math.atan((sternY - bowY) / 2.4) : 0;
    k.pitch = (k.pitch ?? 0) + (pitch - (k.pitch ?? 0)) * Math.min(1, dt * 6);
    const r = rapid.rough;
    if (r > 0.05) k.turnVel += Math.sin(elapsed * 5.3) * Math.sin(elapsed * 2.1 + 1) * r * 3.2 * dt;
    // riding the tongue's standing waves: up each crest and nosing through it, the bow and stern on different waves
    const liftB = cascadeWaveLift(k.position.x + sh * 1.2, k.position.z + ch * 1.2, elapsed);
    const liftS = cascadeWaveLift(k.position.x - sh * 1.2, k.position.z - ch * 1.2, elapsed);
    const lift = (liftB + liftS) / 2, wavePitch = Math.atan((liftS - liftB) / 2.4);
    k.wave = (k.wave ?? 0) + (wavePitch - (k.wave ?? 0)) * Math.min(1, dt * 10);
    // and a crest slapping the bow: spray
    const crest = liftB > 0.13 && liftB > (k._liftB ?? 0) ? 1 : 0;
    if (crest && !k._crest && through + Math.hypot(k.driftX, k.driftZ) > 1.5) {
      this.kayakSpray(k, k.position.x + sh * 1.7, k.position.z + ch * 1.7, 0.25 + liftB * 2);
      rumble(0, 0.25, 0.45, 0.08);
    }
    k._crest = crest; k._liftB = liftB;
    // the lurch at each drop (kayakDrop): a damped spring the bow dives on and bobs back up from
    const l = (k.lurch ??= { pitch: 0, pv: 0, heave: 0, hv: 0 }), sd = Math.min(dt, 0.05);
    l.pv += (-38 * l.pitch - 5.5 * l.pv) * sd; l.pitch += l.pv * sd;
    l.hv += (-30 * l.heave - 5 * l.hv) * sd; l.heave += l.hv * sd;
    k.tiltPivot.position.y = Math.sin(elapsed * 1.7) * 0.015 + r * Math.sin(elapsed * 7.1) * 0.08 + lift + l.heave;
    // (a canoe rolls further with each stroke and rocks more on its own)
    k.tiltPivot.rotation.z = -k.turnVel * (feel?.lean ?? 0.06) * Math.min(1, Math.abs(k.speed) / 2) + Math.sin(elapsed * 1.3) * (feel?.wobble ?? 0.012)
      + roll * (feel?.roll ?? 0.03) + (feel ? Math.sin(elapsed * 0.83 + 0.4) * feel.wobble * 0.6 : 0) + r * Math.sin(elapsed * 6.3 + 2) * 0.1;
    k.tiltPivot.rotation.x = Math.sin(elapsed * 1.1 + 0.7) * 0.008 + k.pitch + k.wave + l.pitch + r * Math.sin(elapsed * 8.2) * 0.07;
    if (r > 0.3) rumble(0, r * 0.3, r * 0.5, 0.1);
  }

  // How still the water is under the boat (riverStillness), looked up every quarter second and eased between
  kayakStill(k, dt) {
    k._stillAt = (k._stillAt ?? 0) - dt;
    if (k._stillAt <= 0 || Math.hypot(k.position.x - (k._stillX ?? Infinity), k.position.z - (k._stillZ ?? 0)) > 20) {
      k._stillAt = 0.25; k._stillX = k.position.x; k._stillZ = k.position.z;
      const jump = k._stillWant === undefined;
      k._stillWant = riverStillness(k.position.x, k.position.z);
      if (jump) k.still = k._stillWant;
    }
    k.still = (k.still ?? 0) + (k._stillWant - (k.still ?? 0)) * Math.min(1, dt * 0.8);
    return k.still;
  }

  // Over a drop of the Argo Cascades: the bow dives and kicks back up, the white water slews the kayak round (the
  // more off the chute's middle, the harder, and the way it's off), and spray flies (kayakSpray, which main.js throws
  // into water-splash.js). `rapid` is cascadeCurrent's, sh/ch the heading's sine and cosine.
  kayakDrop(k, rapid, sh, ch) {
    const was = k._dropAt;
    k._dropAt = rapid.drop >= 0 ? { drop: rapid.drop, ds: rapid.ds } : null;
    if (!was || !k._dropAt || was.drop !== rapid.drop || !(was.ds < 0 && rapid.ds >= 0)) return;
    const vx = Math.sin(k.heading) * k.speed + k.driftX, vz = Math.cos(k.heading) * k.speed + k.driftZ, sp = Math.hypot(vx, vz);
    const hit = Math.min(1, 0.45 + sp / 7);
    const l = (k.lurch ??= { pitch: 0, pv: 0, heave: 0, hv: 0 });
    l.pv += 2.6 * hit; // nose down over the lip
    l.hv -= 1.3 * hit;
    // slewed round: off the chute's middle the white water grabs one end; in it, a lesser kick either way
    const side = Math.abs(rapid.lat) > 1 ? Math.sign(rapid.lat) : Math.sin(k.strokes * 1.7 + rapid.drop * 2.3) < 0 ? -1 : 1;
    k.turnVel += side * (0.35 + 0.9 * (1 - rapid.chute)) * hit * (0.8 + 0.4 * Math.abs(Math.sin(rapid.drop * 3.1 + k.strokes)));
    k.speed *= 0.82; // the hole below grabs the hull a moment
    k.drops = (k.drops ?? 0) + 1;
    this.kayakSpray(k, k.position.x + sh * 1.6, k.position.z + ch * 1.6, 0.6 + 0.5 * hit);
    rumble(0, 0.5 + 0.4 * hit, 0.8 * hit, 0.22);
  }

  // Spray thrown up at (x, z) off the kayak, `strength` 0-1.5, for main.js to show (water-splash.js spray)
  // (`dry`: the drops alone, with no ring of foam: the spray off the motorboat's sides)
  kayakSpray(k, x, z, strength, dry = false) {
    const q = (k.sprays ??= []);
    if (q.length > 8) q.shift();
    const level = waterLevel(x, z) ?? k.position.y;
    q.push({ x, y: level, z, vx: Math.sin(k.heading) * k.speed + k.driftX, vz: Math.cos(k.heading) * k.speed + k.driftZ, strength, dry });
  }

  // A ring on the water at (x, z), of `size` metres across when it has spread, at `strength` (its first opacity)
  kayakRipple(k, x, z, strength) {
    if (riverDepth(x, z) < 0.1) return;
    const r = k.ripples.reduce((a, b) => (b.age > a.age ? b : a));
    r.x = x; r.z = z; r.age = 0; r.strength = strength;
  }
  updateRipples(k, dt) {
    k.ripples.forEach((r, i) => {
      r.age += dt;
      r.x += k.driftX * dt;
      r.z += k.driftZ * dt;
      waterDisturb.ripples[i].value.set(r.x, r.z, r.age, r.age < 4 ? r.strength : 0);
    });
  }


  // Where the helicopter's skids come to rest: the highest of the ground (the stadium's bowl inside its wall) and the
  // roofs under its skids that it was above. The roofs it rests on are kept, so they don't push it aside.
  // `keep`: false only asks, leaving the roofs kept as they were
  helicopterFloor(h, lastY, keep = true) {
    const x = h.position.x, z = h.position.z;
    const bowl = bowlSurface(x, z);
    // (on the airport's pavement, laid over the lawn there: airport.js PAVE)
    let floor = (bowl !== null ? stadiumGround() + bowl : groundHeight(x, z) + (onAirfield(x, z) ? PAVE : 0)) + 0.25;
    // over the river (or a pool): set down on its water, not on the bed under it with the cabin half under
    if (bowl === null && riverDepth(x, z) > 0.08) { const w = waterLevel(x, z); if (w != null) floor = Math.max(floor, w + 0.25); }
    const standing = (this._heliStanding ??= new Set());
    if (keep) standing.clear();
    const sn = Math.sin(h.heading), cs = Math.cos(h.heading);
    for (const c of this.nearColliders(x, z, 4)) {
      if (isStadium(c) || c.thin || c.onHit || c.maxY < floor - 0.25) continue;
      let top = -Infinity;
      for (const [s, f] of HELI_SKIDS) top = Math.max(top, roofHeightAt(c, x + cs * s + sn * f, z - sn * s + cs * f));
      // a roof it was above (or just landing on) holds it up; one above it is a wall it flew into
      if (!Number.isFinite(top) || top + 0.25 > lastY + 0.6) continue;
      if (keep) standing.add(c);
      floor = Math.max(floor, top + 0.25);
    }
    // a parking structure's roof or open deck under its skids, as a car drives on them (parking-structures.js)
    if (this.parking) {
      for (const [s, f] of HELI_SKIDS) {
        const top = this.parking.top(x + cs * s + sn * f, z - sn * s + cs * f, lastY - 0.25);
        if (top > -Infinity) floor = Math.max(floor, top + 0.25);
      }
    }
    return floor;
  }

  updateHelicopter(dt, elapsed) {
    const h = this.entities.helicopter;
    if (h.craft === 'plane') return this.updatePlane(dt, elapsed);
    const maxHorizSpeed = 74.6; // 167 mph, Survival Flight's Airbus H145 at its never-exceed speed
    // it climbs faster once well above the rooftops, so the ceiling is a minute and a half away, not three
    const maxVertSpeed = 16.0 + 14 * Math.min(1, Math.max(0, (h.position.y - 250) / 250));

    let fwdInput = 0;
    if (this.keys.forward) fwdInput = this.keys.forward;
    else if (this.keys.backward) fwdInput = -this.keys.backward;

    let yawInput = 0;
    if (this.keys.left) yawInput = this.keys.left;
    if (this.keys.right) yawInput = -this.keys.right;

    let vertInput = 0;
    if (this.keys.up) vertInput = this.keys.up;
    else if (this.keys.down) vertInput = -this.keys.down;

    if (fwdInput !== 0) {
      h.speed += fwdInput * 32.0 * dt;
      h.speed = Math.max(-maxHorizSpeed * 0.6, Math.min(maxHorizSpeed, h.speed));
    } else {
      h.speed *= Math.max(0, 1 - dt * 1.8);
    }

    if (vertInput !== 0) {
      h.verticalSpeed += vertInput * 22.0 * dt;
      h.verticalSpeed = Math.max(-maxVertSpeed, Math.min(maxVertSpeed, h.verticalSpeed));
    } else {
      h.verticalSpeed *= Math.max(0, 1 - dt * 3.5);
    }

    h.heading += yawInput * 1.45 * dt;

    const lastY = h.position.y;
    h.position.x += Math.sin(h.heading) * h.speed * dt;
    h.position.z += Math.cos(h.heading) * h.speed * dt;
    h.position.y += h.verticalSpeed * dt;

    // Lamp: the skids rest on the ground wherever it is, on the stadium's field and stands, and on any roof it comes
    // down on from above
    let floor = this.helicopterFloor(h, lastY);
    if (!Number.isFinite(floor)) floor = groundHeight(h.position.x, h.position.z) + (onAirfield(h.position.x, h.position.z) ? PAVE : 0) + 0.25;
    if (h.position.y < floor) {
      this.reportCollision(h, groundCollider, 'ground', h.position.x, floor, h.position.z, 0, 1, 0, -h.verticalSpeed);
    }
    h.position.y = Math.max(floor, Math.min(HELI_CEILING, h.position.y));
    // on its floor it sinks no further: down held there builds no sink rate to work off before it lifts
    if (h.position.y <= floor) h.verticalSpeed = Math.max(0, h.verticalSpeed);
    this.resolveHorizontalCollision(h.position, 4.5, null, h);

    const targetPitch = (h.speed / maxHorizSpeed) * 0.24;
    const targetRoll = -yawInput * 0.28;
    h.pitchAngle += (targetPitch - h.pitchAngle) * Math.min(1, dt * 5);
    h.rollAngle += (targetRoll - h.rollAngle) * Math.min(1, dt * 5);

    h.tiltPivot.rotation.x = h.pitchAngle;
    h.tiltPivot.rotation.z = h.rollAngle;
    // it bobs as it hovers, less the nearer it comes down to its floor, and sits still on it
    h.tiltPivot.position.y = HELI_REST + Math.sin(elapsed * 2.6) * 0.18 * Math.max(0, Math.min(1, (h.position.y - floor) / 2));
  }

  // Lamp: a plane off the airport's apron (airport.js dress), flown on the helicopter's controls: forward is throttle
  // and back brakes, left and right turn it (banking in the air), up and down pull up and push over. It rolls on its
  // wheels until about 50 mph, when up lifts it off; it holds its speed in the air, and below that it sinks.
  updatePlane(dt, elapsed) {
    const h = this.entities.helicopter;
    const maxSpeed = 130, liftOff = 22, fullLift = 36; // about 290 mph flat out
    const fwd = this.keys.forward ? this.keys.forward : this.keys.backward ? -this.keys.backward : 0;
    const yaw = this.keys.left ? this.keys.left : this.keys.right ? -this.keys.right : 0;
    const pull = this.keys.up ? this.keys.up : this.keys.down ? -this.keys.down : 0;
    const lastY = h.position.y;
    let floor = this.helicopterFloor(h, lastY);
    if (!Number.isFinite(floor)) floor = groundHeight(h.position.x, h.position.z) + (onAirfield(h.position.x, h.position.z) ? PAVE : 0) + 0.25;
    const grounded = h.position.y <= floor + 0.05;

    // put in the air from standing (the travel buttons), it's at cruising speed
    if (!grounded && h.speed === 0) h.speed = 40;
    if (fwd > 0) h.speed += fwd * (grounded ? 8 : 11) * dt;
    else if (fwd < 0) h.speed += fwd * (grounded ? 11 : 5) * dt;
    else h.speed -= Math.sign(h.speed) * Math.min(Math.abs(h.speed), (grounded ? 1.6 : 0.25) * dt);
    h.speed = Math.max(grounded ? -3 : 12, Math.min(maxSpeed, h.speed));

    const lift = Math.min(1, Math.max(0, (h.speed - liftOff) / (fullLift - liftOff)));
    let targetVS = pull * 17 * lift;
    if (!grounded) targetVS -= (1 - lift) * 9; // too slow to fly: it sinks
    else targetVS = Math.max(0, targetVS);
    h.verticalSpeed += (targetVS - h.verticalSpeed) * Math.min(1, dt * 2.2);
    // climbing costs speed and diving gains it
    if (!grounded) h.speed = Math.min(maxSpeed, h.speed - h.verticalSpeed * 0.12 * dt);

    const turn = grounded ? yaw * 0.85 * Math.min(1, (Math.abs(h.speed) + 1.5) / 8) * Math.sign(h.speed || 1) : yaw * (0.35 + 0.45 * lift);
    h.heading += turn * dt;
    h.position.x += Math.sin(h.heading) * h.speed * dt;
    h.position.z += Math.cos(h.heading) * h.speed * dt;
    h.position.y += h.verticalSpeed * dt;

    floor = this.helicopterFloor(h, lastY);
    if (!Number.isFinite(floor)) floor = groundHeight(h.position.x, h.position.z) + (onAirfield(h.position.x, h.position.z) ? PAVE : 0) + 0.25;
    if (h.position.y < floor) {
      this.reportCollision(h, groundCollider, 'ground', h.position.x, floor, h.position.z, 0, 1, 0, -h.verticalSpeed);
      if (h.verticalSpeed < -8) h.speed *= 0.6; // a hard landing
      h.verticalSpeed = Math.max(0, h.verticalSpeed);
    }
    h.position.y = Math.max(floor, Math.min(HELI_CEILING, h.position.y));
    this.resolveHorizontalCollision(h.position, 4.5, null, h);

    const targetPitch = -Math.atan2(h.verticalSpeed, Math.max(10, Math.abs(h.speed))) * 0.9 - (grounded && pull > 0 && lift > 0.4 ? 0.08 : 0);
    const targetRoll = grounded ? 0 : -yaw * 0.55;
    h.pitchAngle += (targetPitch - h.pitchAngle) * Math.min(1, dt * 4);
    h.rollAngle += (targetRoll - h.rollAngle) * Math.min(1, dt * 3);
    h.tiltPivot.rotation.x = h.pitchAngle;
    h.tiltPivot.rotation.z = h.rollAngle;
    h.tiltPivot.position.y = HELI_REST;
    const prop = h.planeModel?.userData.prop;
    if (prop) prop.rotation.z += dt * (14 + Math.abs(h.speed) * 0.8 + Math.max(0, fwd) * 20);
  }
}

// Lamp: a change to how the player moves (the update methods, CAR_DRIVE and the other tuning above) goes into the
// running city with the player where they are (lamp-game.js, "Changes while it's played"); one to what the constructor
// built once (the person's, the car's, the bike's and the helicopter's bodies, the taxi's door decal and plate, the keys)
// opens the page again. The taxi's textures are drawn by functions of this file's own, so their source is kept from one
// version to the next to tell.
const live = hot(import.meta);
const texturesNow = [createGoBluePlateTexture].map(String).join('\n');
const texturesBefore = live.data.taxiTextures ?? texturesNow;
live.data.taxiTextures = texturesNow;
live.accept((next, { changed }) => texturesNow === texturesBefore
  && !changed.some((name) => /\.(create\w*Entity|bindKeyboard)$/.test(name)));

export { ThirdPersonControllerManager, TRAIN_STEP_DOWN };
