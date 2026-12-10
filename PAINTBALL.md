# Paintball gun: design

Status: design settled with Sammy on 2026-12-10, ready to build. This file is the spec for the build. Once it's built, add the usual entry to APP.md, as for every other feature.

## Goal and limits

The player carries one paintball marker on foot and shoots people and things in Ann Arbor, with a GTA-like feel. It has to stay **school friendly**:
- Hits leave paint, not wounds. There is no blood, no injury and no death, and nobody stays down.
- People who are hit get knocked down with the existing ragdoll and always get back up.
- The words in the game stay mild: "paintball", "paint", "Hey!", "Disorderly conduct".

Left for later passes, not this build:
- More gun types (a separate later thread).
- Controller support. This build adds no pad bindings and no aim assist.
- Mouse-specific tuning. Mouse and trackpad send the same events, so a mouse works, but the build is tuned for a laptop trackpad.
- Phone touch controls. On touch devices the gun isn't offered yet.
- Drive-bys and shooting from bikes or boats.
- Split screen player 2. Player 2 gets no gun yet, because they play on a controller.

## Controls (keyboard + trackpad)

| Input | Gun holstered | Gun drawn |
|---|---|---|
| **Tab** | Draws the gun | Holsters it |
| **Q** held | (nothing new) | Aims: over-the-shoulder camera, crosshair, strafing |
| **Click** (press and release, under 8 px of movement) | Orbits as today | Fires |
| Drag | Orbits camera | Orbits camera when not aiming. While aiming, cursor movement aims (see below) |
| **Z** | (nothing) | Reloads early |
| W/S | Walk | Walk |
| A/D | Turn | Turn. While aiming they strafe instead |
| Shift | Run | Run. Running with the gun drawn holds it low, and while aiming you walk only |

- **Hip fire:** a click with the gun drawn but Q not held fires toward the screen's centre point ahead of the player. The player turns to face that way first (about 0.1 s), as in GTA.
- **Aiming (Q held):**
  - The camera eases in over the right shoulder in about 0.2 s, with a narrower view (about 8° less FOV) and closer (about 2.2 m behind, 0.6 m right).
  - A small white crosshair appears at the centre, and the player turns to face where it points.
  - Trackpad movement turns the aim. Use pointer lock: request it on the Q keydown, which counts as a user gesture, and release it when Q is let go. If pointer lock isn't available (for example in the Mac app's web view, so test there), fall back to reading pointer-move deltas without a lock while Q is held.
- Q on foot is today only the helicopter's or plane's "down" key, and the Xbox's synthesized LB, which is untrusted and already ignored. Make sure Q on foot does nothing else.
- Tab needs `preventDefault` so it doesn't move the page's focus.
- **Where it's allowed:** on foot only, in Walk mode, not swimming, sitting, golfing, fishing, on a swing, on a bus, parachuting or knocked down. Getting into anything holsters the gun automatically. While the full map is open, nothing fires.
- **Control hints:** with the gun holstered, the `person` hints add "Tab Paintball". With it drawn, use a new `controlHints.paintball` set: "Q Aim", "Click Shoot", "Z Reload", "Tab Holster", plus Walk and Turn/Strafe.

## The marker and the player

- A simple procedural paintball marker (body, barrel, hopper on top, CO2 tank at the back) in bright colours, so it clearly reads as a toy. Drawn: held in both hands. Holstered: slung on the back.
- New poses on `PersonRig`: drawn and idle (held low and forward), aiming (shouldered), and running (held low). Each shot gives a small recoil kick (about 3° up and back).

## Firing and the paintball

- **Semi-auto:** one ball per click, at most 6 shots a second (a 0.16 s cooldown).
- **The ball:** a real, visible projectile, a 1.7 cm sphere drawn about 2x bigger so it can be seen, in that shot's paint colour.
  - Muzzle speed 90 m/s, with **minimal drop** (gravity scaled to 0.25 g) and no drag.
  - Spread is 0.4° while aiming and 1.5° from the hip.
  - Range is 120 m. Past that, or after 2 s, the ball is removed.
- **Hit testing:** step each ball as a segment every frame against people (the walkers' grid within 45 m that `strike` already uses), traffic and parked cars, the building colliders, obstacles (poles, trees, signs) and the ground. Take the first hit along the segment. Use a pool of balls (about 30 in flight at once) with no per-shot allocations.
- **Hopper:** 20 balls with unlimited spares. When it's empty, the gun reloads by itself (1.5 s, with a hopper shake animation). Z reloads early. You can't fire while reloading.

## Splats

- A paint splat is a flat decal at the hit point, aligned to the surface normal. It's an irregular blob 25-40 cm across with a few droplets, drawn from 4-6 procedural splat shapes on one atlas texture.
- **Colour:** each shot picks a random colour from a bright palette (Michigan maize #FFCB05, blue, hot pink, lime, orange, purple, cyan). The ball and its splat share that colour.
- **Fading on every device:** a splat stays at full colour for **20 s**, then fades out over **4 s** and is removed. There is also a cap for performance: about 200 on desktop and 60 on phone or Xbox. Past the cap, the oldest splat fades out early.
- **On moving things:** a splat on a person or a car is parented to it and moves with it, then fades on the same timer. If a person is drawn by the crowd instancing, attach the splat to their rig while they're within close range. A splat on a far, instanced person can simply be dropped.
- **On the surface, not the hitbox:** a splat sits on what's drawn: a person's limb, trunk or head (attached to that bone), a car's actual body panel, a post's or hydrant's side. A ball that only clips a hitbox flies on.
- **Drawing:** one instanced mesh for all splats, with depth offset (polygonOffset) so the splats don't flicker on walls or the road.
- Each hit also gives a small burst of 6-10 paint droplets that fall and vanish in about 0.4 s.

## What reacts to a hit

**People** (walkers, and riders on bicycles, e-bikes, scooters and motorbikes):
- One hit knocks them down, using the existing ragdoll (`strike` and `startRagdoll` in pedestrian-system.js). The impulse is small (about 3 m/s along the ball's path), so they topple rather than get flung.
- A rider is thrown off the way crashes already throw riders.
- When they get up through the existing recovery, they do a short "wipe off" gesture, show a speech-bubble shout ("Hey!", "Not cool!", "Ow, paint!"), and then hurry along their way at about 1.6x their pace for about 10 s.
- **Scatter:** walkers within 15 m of a hit, or within 8 m of the player while they fire, hurry off for about 8 s. They use the existing sidewalk routes, since the walkers have no off-route fleeing. Walking at 2x pace away from the player along their route is enough.

**Cars** (traffic, parked cars, the player's own):
- The paint sticks to the car, with no damage.
- The driver of a traffic car that's hit honks (the existing horn cue) and has about a 30% chance to brake briefly. Parked cars just get paint.

**Everything else** (walls, roads, trees, signs, animals): paint only. Geese and deer startle the way they already do when the player comes close.

## Police (only hits on people count)

- Add a new record kind in wanted.js `KINDS`:
  `paintball: { sev: 3, stars: 'always', fine: 500, law: 'Ann Arbor City Code 9:62', what: 'Disorderly conduct: hitting people with paintballs' }`
  The law reference is a placeholder for the build to check. It must sound like a misdemeanour, not assault.
- **Every hit person** is an offence. Use `again` at about 0.5 s, so a quick burst on one person counts once but each new person counts. The kind is `always`, because bystanders call it in.
- The stars come out higher, like shooting in GTA:
  - The first hit is **2 stars** right away. Set the floor to 2 for this kind, because `sev` 3 would give a floor of 3.
  - About 3 hits reach 3 stars, about 6 reach 4 stars and the helicopter, and about 9 reach 5.
  - Running from the police raises the stars as it already does.
- Hitting a police car or any other object gives no stars. Only people count.
- From there the existing pursuit runs unchanged: cruisers sent per star, `homeIn` on foot, the helicopter from 4 stars, and the citation when caught. The citation lists the new line with a count ("Disorderly conduct: hitting people with paintballs ×4").
- Reset clears the paintball offences, the splats and the hopper.

## HUD and sound

- **Crosshair:** shown only while aiming. It's a small white dot with four short ticks, and it grows with the spread and widens briefly after each shot.
- **Hopper count:** with the gun drawn on foot, the speed gauge at the bottom right shows the hopper instead, for example "14 / ∞" with the bar filled by balls left. It reads "Reloading" during a reload. Holstering brings the old gauge back.
- **Sounds:** a short pneumatic "thup" for each shot, a wet "splat" on a hit (softer and farther away when it's a distant hit), a hopper rattle on reload, and the existing 'thud' when a person goes down. The shouts are text bubbles only, with no voice.

## Saving

- Nothing new is saved between launches. The hopper starts full, and the gun starts holstered.
- Splats and wanted state follow the existing rules: splats are never saved.

## Testing checklist for the build

- Tab draws and holsters, and getting into a car holsters.
- Q aims with a trackpad, both with pointer lock and with the fallback.
- A click without dragging fires, and a drag still orbits.
- A ball visibly flies and barely drops at 50 m.
- Splats land flat on walls, roads and cars, follow moving cars and people, and fade after about 24 s on every tier.
- A hit person ragdolls, gets up, shouts and hurries away, and nearby people scatter.
- One hit person gives 2 stars, and a few more climb toward 4 with the helicopter. Paint on walls or a cruiser gives no stars.
- No frame-time regression with 30 balls in flight and 200 splats on the light tier.
