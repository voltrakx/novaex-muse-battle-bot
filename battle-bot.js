// Nova EX Armor controller — original combined-arms bot for battle.training Season 3.
// Ideas: precomputed flow fields over passable terrain, split objective control,
// focus fire on the most killable contact, lead prediction, halt-to-shoot for
// dispersion-free direct fire, kiting bands per hull, friendly-lane checks.
const FP = 65536, FULL = 4096;
const DRAFT = ["mbt", "mbt", "mbt"];
let R, M, SIDE, flows = [], objMeta = [], spawn = [0, 0], enemySpawn = [0, 0], spawnFlow = null;
let lastSeen = new Map(), tickNo = 0, rankedCache = null, rankedTick = -99;

const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const dist = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);
const angTo = (ax, ay, bx, by) => Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1);
const angDiff = (a, b) => { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; };
const tileOf = (x, y) => [clamp(Math.floor(x / FP), 0, M.width - 1), clamp(Math.floor(y / FP), 0, M.height - 1)];
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= M.width || ty >= M.height) return false;
  return (R.terrainSpeed[M.terrain[ty * M.width + tx]] ?? 0) > 0;
}
function tileCost(tx, ty) {
  const c = M.terrain[ty * M.width + tx];
  const sp = R.terrainSpeed[c] ?? 0;
  if (sp <= 0) return 0;
  if (c === 5) return 1;                    // road: fast
  if (c === 1) return 4;                    // forest: slow
  if (c === 3) return 3;                    // ford: chokepoint
  return 2;
}
// Dial's algorithm flow field from a goal tile (integer costs 1..4).
function flowField(gx, gy) {
  const W = M.width, H = M.height, N = W * H;
  const cost = new Int32Array(N).fill(1e9);
  let goal = -1;
  for (let r = 0; r < 12 && goal < 0; r++)
    for (let dy = -r; dy <= r && goal < 0; dy++)
      for (let dx = -r; dx <= r; dx++) {
        const tx = gx + dx, ty = gy + dy;
        if (Math.max(Math.abs(dx), Math.abs(dy)) === r && passableTile(tx, ty)) { goal = ty * W + tx; break; }
      }
  if (goal < 0) return cost;
  const BUCKETS = 64, buckets = Array.from({ length: BUCKETS }, () => []);
  cost[goal] = 0; buckets[0].push(goal);
  let cur = 0, remaining = 1;
  while (remaining > 0) {
    const b = buckets[cur % BUCKETS];
    if (!b.length) { cur++; continue; }
    const i = b.pop(); remaining--;
    if (cost[i] !== cur) continue;
    const cx = i % W, cy = (i / W) | 0;
    for (let d = 0; d < 4; d++) {
      const nx = cx + (d === 0 ? 1 : d === 1 ? -1 : 0), ny = cy + (d === 2 ? 1 : d === 3 ? -1 : 0);
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const tc = tileCost(nx, ny);
      if (!tc) continue;
      const ni = ny * W + nx, nc = cur + tc;
      if (nc < cost[ni]) { cost[ni] = nc; buckets[nc % BUCKETS].push(ni); remaining++; }
    }
  }
  return cost;
}
// Steer downhill on a flow field toward its goal; returns desired angle or null when arrived.
function flowAngle(flow, u, goalX, goalY) {
  const [tx, ty] = tileOf(u.x, u.y), W = M.width;
  if (dist(u.x, u.y, goalX, goalY) < FP * 0.8) return null;
  let best = flow[ty * W + tx], bx = -1, by = -1;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    const nx = tx + dx, ny = ty + dy;
    if (!passableTile(nx, ny)) continue;
    // no corner cutting through impassable diagonals
    if (dx && dy && (!passableTile(tx + dx, ty) || !passableTile(tx, ty + dy))) continue;
    const c = flow[ny * W + nx];
    if (c < best) { best = c; bx = nx; by = ny; }
  }
  if (bx < 0) return angTo(u.x, u.y, goalX, goalY); // on goal plateau / unreachable: direct
  return angTo(u.x, u.y, bx * FP + FP / 2, by * FP + FP / 2);
}
function drive(order, u, spec, wantAngle, speedFrac) {
  const d = angDiff(u.heading, wantAngle);
  order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
  const align = Math.abs(d) > 700 ? 0.25 : Math.abs(d) > 350 ? 0.6 : 1;
  order.throttle = Math.round(FP * speedFrac * align);
  if (u.blocked) { order.throttle = -FP; order.steer = (u.id % 2 ? FP : -FP); }
}
// Is a friendly hull sitting in the firing lane?
function laneBlocked(u, tx, ty, allies) {
  const dx = tx - u.x, dy = ty - u.y, len2 = dx * dx + dy * dy;
  if (len2 === 0) return false;
  for (const a of allies) {
    if (a.id === u.id || !a.alive || a.kind === "drone") continue;
    const t = ((a.x - u.x) * dx + (a.y - u.y) * dy) / len2;
    if (t < 0.08 || t > 0.92) continue;
    const px = u.x + dx * t, py = u.y + dy * t;
    if (dist(a.x, a.y, px, py) < FP * 1.1) return true;
  }
  return false;
}
const THREAT = { mbt: 5, missile: 5, artillery: 4, apc: 3, engineer: 2, scout: 2, drone: 1 };

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const cost = DRAFT.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && DRAFT.every(k => d.roster.includes(k)) ? DRAFT.slice() : undefined;
  },
  hello(h) {
    R = h.rules; M = h.map; SIDE = h.side;
    spawn = M.spawns[SIDE].map(v => v * FP + FP / 2);
    enemySpawn = M.spawns[1 - SIDE].map(v => v * FP + FP / 2);
    objMeta = (h.objectives || []).map(o => {
      const [tx, ty] = tileOf(o.x, o.y);
      const dSpawn = dist(spawn[0], spawn[1], o.x, o.y) / FP;
      const dEnemy = dist(enemySpawn[0], enemySpawn[1], o.x, o.y) / FP;
      return { ...o, flow: flowField(tx, ty), ours: dSpawn <= dEnemy, centre: Math.abs(dSpawn - dEnemy) < 6 };
    });
    rankedCache = null; rankedTick = -99;
    spawnFlow = flowField(M.spawns[SIDE][0], M.spawns[SIDE][1]);
    lastSeen = new Map();
  },
  tick(o) {
    tickNo = o.tick;
    const orders = [];
    const allies = o.units.filter(u => u.alive);
    if (o.tick % 10 === 0) for (const c of o.contacts) lastSeen.set(c.id, { ...c, tick: o.tick });
    for (const [id, c] of lastSeen) if (o.tick - c.tick > 400) lastSeen.delete(id);

    // Focus target: most killable dangerous contact (low hp, high threat).
    let focus = null, focusScore = -1;
    for (const c of o.contacts) {
      const s = (THREAT[c.kind] || 2) * 2 - (c.hpFrac / FP) * 3 + (c.kind === "drone" ? -2 : 0);
      if (s > focusScore) { focusScore = s; focus = c; }
    }
    const centreOpen = o.tick >= (R.objectives?.centreOpensAt ?? 0);
    const myScore = o.score[SIDE], foeScore = o.score[1 - SIDE];

    // Objective assignment: APC takes the best point, MBT supports it,
    // scouts split to flanks / screen. Recomputed each tick from state.
    if (!rankedCache || o.tick - rankedTick >= 20) {
      rankedTick = o.tick;
      rankedCache = objMeta.map((m, i) => ({ m, st: o.objectives?.[i] || m })).sort((a, b) => {
        const val = x => x.m.weight * (x.m.centre && !centreOpen ? 0.15 : 1)
          + (x.st.owner === SIDE ? -1.5 : 2) + (x.m.ours ? 1 : 0);
        return val(b) - val(a);
      });
    }
    const ranked = rankedCache;

    let scoutIdx = 0;
    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = R.units[u.kind], gun = spec.gun;
      const order = { id: u.id };
      const isScout = u.kind === "scout", isDrone = u.kind === "drone";
      const myScoutIdx = isScout ? scoutIdx++ : 0;

      // --- pick a goal point + flow ---
      let goal = null, flow = null;
      const primary = ranked[0], secondary = ranked[1] || ranked[0];
      let assigned = primary;
      if (isScout && ranked.length > 1) assigned = myScoutIdx === 0 ? secondary : primary;
      if (assigned) {
        // spread inside the capture radius instead of stacking on the centre
        const slot = (u.id * 2.399963) % (Math.PI * 2);
        const rr = Math.min(assigned.m.radius * 0.55, FP * 3);
        goal = [assigned.m.x + Math.cos(slot) * rr, assigned.m.y + Math.sin(slot) * rr];
        flow = assigned.m.flow;
      } else goal = [M.width * FP / 2, M.height * FP / 2];

      // --- target for this unit: focus if in/near range, else nearest ---
      let target = null, tDist = Infinity;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        const bonus = focus && c.id === focus.id ? FP * 6 : 0;
        if (d - bonus < tDist) { tDist = d; target = c; }
      }
      if (focus && dist(u.x, u.y, focus.x, focus.y) < gun.maxRange * 1.25 && gun.mode === "direct") {
        target = focus; tDist = dist(u.x, u.y, focus.x, focus.y);
      }
      const hpFrac = u.hp / u.maxHp;

      // --- movement decision ---
      let wantAngle = null, speed = 1, halt = false;
      const inRange = target && gun.mode === "direct" && tDist <= gun.maxRange * 0.92;
      const idealBand = u.kind === "mbt" ? [FP * 14, FP * 24] : u.kind === "apc" ? [FP * 7, FP * 12] : [FP * 10, FP * 16];

      if (u.ammo === 0 || (u.ammo > 0 && u.ammo <= 2 && !target)) {
        // dry gun: go home and resupply instead of sitting useless
        if (dist(u.x, u.y, spawn[0], spawn[1]) < FP * 2.5) halt = true;
        else wantAngle = flowAngle(spawnFlow, u, spawn[0], spawn[1]);
      } else if (isDrone) {
        // orbit above the primary objective / shadow the focus from sensor range
        const anchor = focus && o.tick > 300 ? [focus.x, focus.y] : goal;
        const a = o.tick / 90 + u.id;
        wantAngle = angTo(u.x, u.y, anchor[0] + Math.cos(a) * FP * 12, anchor[1] + Math.sin(a) * FP * 12);
      } else if (target && gun.mode === "indirect") {
        if (tDist < gun.minRange * 1.4) wantAngle = angTo(target.x, target.y, u.x, u.y);
        else halt = true;
      } else if (target && u.kind === "missile") {
        if (tDist < FP * 12) wantAngle = angTo(target.x, target.y, u.x, u.y);
        else if (tDist > FP * 34) wantAngle = angTo(u.x, u.y, target.x, target.y);
        else halt = true;
      } else if (inRange && hpFrac > 0.3) {
        // fight: hold the band, halt to shoot straight
        if (tDist < idealBand[0]) { wantAngle = angTo(target.x, target.y, u.x, u.y); speed = 0.8; }
        else if (tDist > idealBand[1] && u.reload > 10) { wantAngle = angTo(u.x, u.y, target.x, target.y); speed = 0.9; }
        else halt = true;
        // scouts keep moving (fixed gun, fragile): strafe instead of halting
        if (isScout && tDist >= idealBand[0]) {
          const base = angTo(u.x, u.y, target.x, target.y);
          wantAngle = (base + ((o.tick / 70 + u.id) % 2 < 1 ? 1024 : -1024)) & (FULL - 1);
          halt = false; speed = 0.85;
        }
      } else if (hpFrac <= 0.3 && target && tDist < FP * 22) {
        wantAngle = angTo(target.x, target.y, u.x, u.y); // break contact
      } else if (goal) {
        wantAngle = flow ? flowAngle(flow, u, goal[0], goal[1]) : angTo(u.x, u.y, goal[0], goal[1]);
        if (wantAngle === null) {
          // arrived: face the enemy spawn / last contact, sit on the point
          const look = target || { x: enemySpawn[0], y: enemySpawn[1] };
          wantAngle = angTo(u.x, u.y, look.x, look.y); speed = 0.35;
          if (dist(u.x, u.y, goal[0], goal[1]) < FP * 1.2) halt = true;
        }
      }
      // dodge incoming artillery
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < FP * 4 && inc.ticks < 30) {
          wantAngle = (angTo(inc.x, inc.y, u.x, u.y) + 1024) & (FULL - 1);
          halt = false; speed = 1;
        }
      }
      if (o.canMove && wantAngle !== null && !halt) drive(order, u, spec, wantAngle, speed);
      else if (halt) { order.throttle = 0; if (wantAngle !== null) drive(order, u, spec, wantAngle, 0); order.throttle = 0; }

      // --- weapons ---
      if (target && !isDrone) {
        // lead the target
        const tRad = target.heading / FULL * 2 * Math.PI;
        const shellT = gun.shellSpeed ? tDist / gun.shellSpeed : 0;
        const lead = clamp(shellT, 0, 40);
        const ax = Math.round(target.x + Math.cos(tRad) * target.speed * lead);
        const ay = Math.round(target.y + Math.sin(tRad) * target.speed * lead);
        if (gun.mode === "direct") {
          order.aimAt = [ax, ay];
          const aimed = Math.abs(angDiff(u.turret, angTo(u.x, u.y, ax, ay))) <= gun.aimTolerance;
          const moving = Math.abs(u.speed) > spec.maxSpeed * 0.35;
          if (u.reload === 0 && u.ammo !== 0 && aimed && tDist <= gun.maxRange && !laneBlocked(u, ax, ay, allies)
              && !(u.kind === "mbt" && moving && tDist > FP * 16)) order.fire = true;
        } else if (gun.mode === "indirect") {
          if (u.reload === 0 && u.ammo !== 0 && tDist >= gun.minRange && tDist <= gun.maxRange) {
            const flight = 40 + tDist / FP * 1; // ~2s + 0.05s/tile in ticks
            order.fire = [Math.round(target.x + Math.cos(tRad) * target.speed * flight),
                          Math.round(target.y + Math.sin(tRad) * target.speed * flight)];
          }
        } else if (gun.mode === "lock") {
          order.target = target.id;
          if (u.reload === 0 && u.ammo !== 0 && u.lockTarget === target.id
              && u.lockTicks >= (gun.lockTicks ?? 40) && tDist >= gun.minRange && tDist <= gun.maxRange) order.fire = true;
        }
        if (!order.fire && spec.secondary && u.reload2 === 0 && tDist <= spec.secondary.maxRange
            && (gun.mode === "none" || target.kind === "drone")) order.fire = true;
      } else if (gun.mode === "direct") {
        order.aimAt = [Math.round(enemySpawn[0]), Math.round(enemySpawn[1])];
      }
      // engineer abilities
      if (u.kind === "engineer") {
        if (target && tDist < FP * 10 && hpFrac < 0.6 && u.charges?.smoke > 0) order.ability = "smoke";
        else if (assigned && dist(u.x, u.y, assigned.m.x, assigned.m.y) < assigned.m.radius && u.charges?.mine > 0 && o.tick % 200 === u.id) order.ability = "mine";
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
