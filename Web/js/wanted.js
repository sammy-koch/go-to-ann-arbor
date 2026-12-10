// Lamp: the player's driving record and how badly the police want them (traffic.js keeps it, main.js shows it). Each
// thing they do wrong goes on the record under the law it breaks (Michigan's Vehicle Code, and Ann Arbor's own
// crosswalk ordinance); what the police see raises the stars, one to five, by how bad it was and how much of it there
// has been, and keeps raising them while the player runs. Pulled over, they're handed the whole record as a citation,
// every line of it, and it's wiped clean. Nothing is lost: it's a warning, however long.

// what each is, how bad (`sev`: one star for the small things, two for a crash or a stunt, three for running someone
// down or ramming a cruiser), when it brings stars (`stars`: 'never', on the record only, for the citation when
// something else brings the police; 'seen', only with a cruiser near enough to see it; 'always', somebody calls it in),
// and the law; `detail`, where it has one, is said after it ('58 in a 35', 'a tree').
// `fine` and `jail` (days) are the most the law allows for each: a civil infraction up to $100 and no jail (MCL
// 257.907, the city's ordinance alike); reckless driving 93 days and $500 (257.626(2)); leaving the scene 90 days and
// $100 (257.617a, 257.618); fleeing an officer, fourth degree, a felony of two years and $500 (257.602a(2))
const KINDS = {
  speed: { sev: 1, stars: 'never', fine: 100, law: 'MCL 257.627', what: 'Speeding' },
  red: { sev: 1, stars: 'never', fine: 100, law: 'MCL 257.612', what: 'Disobeying a red signal' },
  oneway: { sev: 1, stars: 'never', fine: 100, law: 'MCL 257.641', what: 'Driving the wrong way on a one-way street' },
  keepright: { sev: 1, stars: 'never', fine: 100, law: 'MCL 257.634', what: 'Failing to keep to the right half of the road' },
  crosswalk: { sev: 1, stars: 'never', fine: 100, law: 'Ann Arbor City Code 10:148', what: 'Failing to stop for a pedestrian in a crosswalk' },
  sidewalk: { sev: 1, stars: 'never', fine: 100, law: 'MCL 257.626b', what: 'Careless driving: on the sidewalk' },
  fixture: { sev: 1, stars: 'never', fine: 100, law: 'MCL 257.621', what: 'Striking fixtures beside the road', list: true },
  crash: { sev: 2, stars: 'seen', fine: 100, law: 'MCL 257.626b', what: 'Careless driving: hitting another car' },
  airtime: { sev: 2, stars: 'never', fine: 500, jail: 93, law: 'MCL 257.626', what: 'Reckless driving: leaving the ground' },
  scene: { sev: 2, stars: 'seen', fine: 100, jail: 90, law: 'MCL 257.618', what: 'Leaving the scene of a crash' },
  sceneHurt: { sev: 3, stars: 'always', fine: 100, jail: 90, law: 'MCL 257.617a', what: 'Leaving the scene of a crash with an injury' },
  pedestrian: { sev: 3, stars: 'always', fine: 500, jail: 93, law: 'MCL 257.626', what: 'Reckless driving: knocking down a pedestrian' },
  cop: { sev: 3, stars: 'seen', fine: 500, jail: 93, law: 'MCL 257.626', what: 'Reckless driving: ramming a police car' },
  flee: { sev: 2, stars: 'seen', fine: 500, jail: 730, law: 'MCL 257.602a', what: 'Failing to stop for a police officer' },
  // Lamp: the paintball marker (paintball.js): each person hit is one count, called in by whoever sees it, two stars at
  // once (`floor`, past what its sev would give), then about three hits make three stars, six four and nine five. Not
  // assault: the city's own disorderly-conduct ordinance (Ann Arbor City Code 9:62, acts prohibited), a misdemeanour
  paintball: { sev: 3, floor: 2, stars: 'always', fine: 500, law: 'Ann Arbor City Code 9:62', what: 'Disorderly conduct: hitting people with paintballs' }
};
const ORDER = Object.keys(KINDS);
// what's knocked down, by the kind knockdowns.js gives it: one, and more than one
const FIXTURES = {
  tree: ['a tree', 'trees'], utility: ['a utility pole', 'utility poles'], signal: ['a traffic signal', 'traffic signals'],
  lamp: ['a streetlight', 'streetlights'], hydrant: ['a fire hydrant', 'fire hydrants'], trash: ['a trash can', 'trash cans'],
  bench: ['a bench', 'benches'], mailbox: ['a mailbox', 'mailboxes'], picnic: ['a picnic table', 'picnic tables'],
  cart: ['a recycling cart', 'recycling carts'], shelter: ['a bus shelter', 'bus shelters'], fence: ['a fence', 'fences'],
  backstop: ['a backstop', 'backstops'], postbox: ['a mailbox', 'mailboxes'], sign: ['a sign', 'signs'],
  // (Lamp: a gas station's pump, gas-stations.js; a pool's fence, pools.js; a yard's fence, wood or chain-link,
  // drafted-yards.js; a patio's chair, table or umbrella, and its railing (knocked about as a table), outdoor-seating.js)
  pump: ['a gas pump', 'gas pumps'], poolfence: ['a pool fence', 'pool fences'], yardfence: ['a yard fence', 'yard fences'],
  chainlink: ['a chain-link fence', 'chain-link fences'], chair: ['a patio chair', 'patio chairs'], table: ['a patio table', 'patio tables'],
  parasol: ['a patio umbrella', 'patio umbrellas']
};
const NUMBERS = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
// 'a tree, two utility poles and a fire hydrant'
function listOf(items) {
  const said = [...items].map(([kind, n]) => {
    const [one, many] = FIXTURES[kind] ?? ['a sign', 'signs'];
    return n === 1 ? one : `${NUMBERS[n] ?? n} ${many}`;
  });
  return said.length > 1 ? `${said.slice(0, -1).join(', ')} and ${said[said.length - 1]}` : said[0];
}
// '2 years and 186 days', '93 days', '1 day'
function timeOf(days) {
  const y = Math.floor(days / 365), d = days % 365;
  const ys = y ? `${y} year${y === 1 ? '' : 's'}` : '', ds = d ? `${d} day${d === 1 ? '' : 's'}` : '';
  return ys && ds ? `${ys} and ${ds}` : ys || ds;
}
// the heat it takes for each star (the worst single thing done sets a floor too)
const STAR_HEAT = [0, 0.01, 4, 9, 16, 26];
// what the police never saw is forgotten after this long, unless they're after the player
const FORGET = 120;

function createWanted() {
  // kind -> { n, detail, worst, at, seen }
  const record = new Map();
  let heat = 0, stars = 0, floor = 0, quietUntil = 0;
  const last = new Map();

  // a star row over the minimap while the player is wanted: five, the ones earned lit, flashing a moment as
  // one is gained
  let el = null, shown = -1, flashUntil = 0;
  function hud(now) {
    if (typeof document === 'undefined') return;
    // (the screen's controls made again when the game's code runs again for a change: the stars go back in with them)
    if (el && !el.isConnected) { el = null; shown = -1; }
    if (!el) {
      el = document.createElement('div');
      el.id = 'wanted-stars';
      el.setAttribute('aria-label', 'Wanted level');
      el.innerHTML = '<span>★</span><span>★</span><span>★</span><span>★</span><span>★</span>';
      // (above the minimap, in its corner)
      const corner = document.querySelector('.hud-bottom-left');
      if (corner) corner.prepend(el); else document.body.appendChild(el);
    }
    const flash = now < flashUntil && Math.floor(now * 6) % 2 === 0;
    const key = stars * 2 + (flash ? 1 : 0);
    if (key === shown) return;
    shown = key;
    el.classList.toggle('show', stars > 0);
    el.classList.toggle('flash', flash);
    [...el.children].forEach((s, i) => s.classList.toggle('on', i < stars));
  }

  function starsOf(h) {
    let s = 0;
    for (let i = 1; i < STAR_HEAT.length; i++) if (h >= STAR_HEAT[i]) s = i;
    return Math.max(s, floor);
  }

  // something done wrong at `now`: on the record whether or not anyone saw; seen (`seen`), it counts toward the stars.
  // The same thing again within `again` seconds is the same offence (a crash's several knocks, a long run of red).
  // (`count` false: more of the same one, its worst kept and, newly seen, its stars: speeding on.) Returns the stars now.
  function offence(kind, now, { detail = null, worst = 0, seen = true, again = 2, count = true } = {}) {
    const k = KINDS[kind];
    if (!k || now < quietUntil) return stars;
    if (count && now - (last.get(kind) ?? -Infinity) < again) return stars;
    if (count) last.set(kind, now);
    const r = record.get(kind) ?? { n: 0, detail: null, worst: -Infinity, at: now, seen: false };
    if (count || !r.n) r.n++;
    // (a list of what: the fixtures, each kind counted)
    if (k.list && detail != null && count) { r.items ??= new Map(); r.items.set(detail, (r.items.get(detail) ?? 0) + 1); }
    r.at = now;
    if (detail != null && !k.list && (worst >= r.worst || r.detail == null)) { r.detail = detail; r.worst = worst; }
    r.seen ||= seen;
    record.set(kind, r);
    if (seen) {
      heat += k.sev;
      floor = Math.max(floor, k.floor ?? Math.min(3, k.sev));
      const before = stars;
      stars = Math.min(5, starsOf(heat));
      if (stars > before) flashUntil = now + 2;
    }
    return stars;
  }

  // each frame: running from the police (`fleeing`) heats it up, a star about every 22 seconds of it, whichever star
  // they're at (from the heat that star takes, where the worst thing done put them there)
  const FLEE_STAR = 22;
  function update(dt, now, fleeing) {
    if (fleeing && stars && stars < 5) {
      heat = Math.max(heat, STAR_HEAT[stars]) + dt * (STAR_HEAT[stars + 1] - STAR_HEAT[stars]) / FLEE_STAR;
      const before = stars;
      stars = Math.min(5, starsOf(heat));
      if (stars > before) flashUntil = now + 2;
    }
    if (!stars) for (const [kind, r] of record) if (now - r.at > FORGET) record.delete(kind);
    hud(now);
  }

  // the citation: everything on the record, worst first within each kind's line, then wiped clean
  function citation() {
    const lines = ['CITATION · City of Ann Arbor Police'];
    for (const kind of ORDER) {
      const r = record.get(kind);
      if (!r) continue;
      const k = KINDS[kind];
      const what = k.list && r.items ? `${k.what}: ${listOf(r.items)}` : `${k.what}${r.detail ? `, ${r.detail}` : ''}${r.n > 1 ? ` ×${r.n}` : ''}`;
      lines.push(`${what} — ${k.law}`);
    }
    if (lines.length === 1) lines.push('Nothing on the record, this time');
    else {
      // the most it could all have come to, every count of it, one after another
      let fine = 0, jail = 0;
      for (const [kind, r] of record) { const k = KINDS[kind]; fine += (k.fine ?? 0) * r.n; jail += (k.jail ?? 0) * r.n; }
      lines.push(`Maximum penalty: $${fine.toLocaleString('en-US')} in fines${jail ? ` and ${timeOf(jail)} in jail` : ''}`);
    }
    lines.push(record.size ? 'You get off with a warning this time. Drive safely.' : 'Warning only. Drive safely.');
    return lines.join('\n');
  }

  // wiped: after a citation, or once the police have lost them; `quiet` seconds in which nothing new counts (driving
  // off from the stop isn't fleeing it)
  function clear(now, quiet = 0) {
    record.clear();
    last.clear();
    heat = 0; stars = 0; floor = 0;
    quietUntil = now + quiet;
    hud(now);
  }

  return {
    offence, update, citation, clear,
    get stars() { return stars; },
    get heat() { return heat; },
    get size() { return record.size; },
    has: (kind) => record.has(kind)
  };
}

export { createWanted, KINDS };
