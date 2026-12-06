// Rubik's cube solver — self-authored Kociemba-style two-phase search.
//
// One program answers all 10 cubes of a set in a single run: it reads
// /input/<id>/cube.txt and writes /output/<id>/solution.txt for each id.
// (MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override the two directories.)
//
// Method: phase 1 drives the cube into the subgroup <U,D,R2,F2,L2,B2> using
// combined (slice,flip) / (slice,twist) pruning tables; phase 2 finishes
// inside that subgroup with (corner-perm, edge8-perm, slice-perm) tables.
// The search keeps the shortest solution found inside a fixed NODE budget,
// so the work — and therefore the output — is a pure function of the input:
// node counts decide everything, the wall clock is never read.
//
// Scoring it is built for: each cube earns 200 + 800*min(1, par/moves)^2
// with par = scramble length - 2 (14..16), so every move saved above par is
// worth a lot; the whole set shares one 60 s wall, hence the node budget.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Cubie model. A cube is { cp, co, ep, eo }: corner/edge permutation and
// orientation. A move is a permutation + orientation delta applied as
// "new[to] = old[move.cp[to]]" (same convention for all four arrays).
// ---------------------------------------------------------------------------

const FACES = 'URFDLB';

// The six quarter-turns, as cubie deltas. Order: U, R, F, D, L, B.
const QUARTER = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // U
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // R
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] }, // F
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // D
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // L
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] }, // B
];

// Compose two cubie moves: apply b first, then a.
function compose(a, b) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let t = 0; t < 8; t++) { cp[t] = a.cp[b.cp[t]]; co[t] = (a.co[b.cp[t]] + b.co[t]) % 3; }
  for (let t = 0; t < 12; t++) { ep[t] = a.ep[b.ep[t]]; eo[t] = (a.eo[b.ep[t]] + b.eo[t]) % 2; }
  return { cp, co, ep, eo };
}

const IDENTITY = {
  cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
  ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
};

// All 18 moves: for each face, quarter, half, counter-quarter.
const MOVES = [];
for (let f = 0; f < 6; f++) {
  let acc = IDENTITY;
  for (let p = 0; p < 3; p++) { acc = compose(acc, QUARTER[f]); MOVES.push(acc); }
}
// Inverse of move m: same face, opposite power.
const INVERSE = [];
for (let m = 0; m < 18; m++) INVERSE.push(((m / 3) | 0) * 3 + (2 - (m % 3)));

const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// ---------------------------------------------------------------------------
// Coordinates. Twist (3^7), flip (2^11), slice (which 4 of 12 slots hold the
// middle-slice edges, 495), corner permutation (8!), edge-8 permutation (8!),
// slice permutation (4!). Each has an encode, a decode, and a "apply move m
// to coordinate value" used to build the tables below.
// ---------------------------------------------------------------------------

function binom(n, k) {
  if (k < 0 || k > n || n < 0) return 0;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
// Slice coordinate of the solved cube (edges 8..11 in slots 8..11).
const SLICE_SOLVED = binom(8, 1) + binom(9, 2) + binom(10, 3) + binom(11, 4);

function encodeTwist(co) { let t = 0; for (let i = 6; i >= 0; i--) t = t * 3 + co[i]; return t; }
function decodeTwist(t, co) {
  let s = 0;
  for (let i = 0; i < 7; i++) { co[i] = t % 3; s += co[i]; t = (t / 3) | 0; }
  co[7] = (3 - (s % 3)) % 3;
}
function encodeFlip(eo) { let t = 0; for (let i = 10; i >= 0; i--) t = t * 2 + eo[i]; return t; }
function decodeFlip(t, eo) {
  let s = 0;
  for (let i = 0; i < 11; i++) { eo[i] = t % 2; s += eo[i]; t = (t / 2) | 0; }
  eo[11] = s % 2;
}
function encodeSlice(ep) {
  const p = [];
  for (let s = 0; s < 12; s++) if (ep[s] >= 8) p.push(s);
  return binom(p[0], 1) + binom(p[1], 2) + binom(p[2], 3) + binom(p[3], 4);
}
function decodeSlice(t, set) {
  for (let s = 0; s < 12; s++) set[s] = false;
  let rem = t;
  const p = [0, 0, 0, 0];
  for (let k = 4; k >= 1; k--) { let n = k - 1; while (binom(n + 1, k) <= rem) n++; p[k - 1] = n; rem -= binom(n, k); }
  for (const x of p) set[x] = true;
}
function encodePerm(p) {
  const n = p.length;
  let idx = 0;
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) c++;
    idx += c * FACT[n - 1 - i];
  }
  return idx;
}
function decodePerm(idx, p) {
  const n = p.length, used = new Array(n).fill(false);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    let c = (idx / f) | 0; idx -= c * f;
    let k = -1;
    for (let j = 0; j < n; j++) if (!used[j]) { if (c === 0) { k = j; break; } c--; }
    p[i] = k; used[k] = true;
  }
}

// Scratch buffers shared by the coordinate-apply functions (single-threaded).
const _co = new Array(8), _eo = new Array(12), _set = new Array(12), _p8 = new Array(8), _p4 = new Array(4);
const applyTwist = (t, m) => {
  decodeTwist(t, _co);
  const v = MOVES[m], nc = new Array(8);
  for (let to = 0; to < 8; to++) nc[to] = (_co[v.cp[to]] + v.co[to]) % 3;
  return encodeTwist(nc);
};
const applyFlip = (t, m) => {
  decodeFlip(t, _eo);
  const v = MOVES[m], ne = new Array(12);
  for (let to = 0; to < 12; to++) ne[to] = (_eo[v.ep[to]] + v.eo[to]) % 2;
  return encodeFlip(ne);
};
const applySlice = (t, m) => {
  decodeSlice(t, _set);
  const v = MOVES[m], p = [];
  for (let to = 0; to < 12; to++) if (_set[v.ep[to]]) p.push(to);
  return binom(p[0], 1) + binom(p[1], 2) + binom(p[2], 3) + binom(p[3], 4);
};
const applyCornerPerm = (t, m) => {
  decodePerm(t, _p8);
  const v = MOVES[m], nc = new Array(8);
  for (let to = 0; to < 8; to++) nc[to] = _p8[v.cp[to]];
  return encodePerm(nc);
};
const applyEdge8 = (t, m) => {
  decodePerm(t, _p8);
  const v = MOVES[m], ne = new Array(8);
  for (let to = 0; to < 8; to++) ne[to] = _p8[v.ep[to]];
  return encodePerm(ne);
};
const applySlicePerm = (t, m) => {
  decodePerm(t, _p4);
  const v = MOVES[m], ns = new Array(4);
  for (let to = 0; to < 4; to++) ns[to] = _p4[v.ep[8 + to] - 8];
  return encodePerm(ns);
};

// Breadth-first distances from `start` over `moves`; -1 means unreached.
function bfsDistances(n, moves, apply, start) {
  const dist = new Int8Array(n).fill(-1);
  const q = [start];
  dist[start] = 0;
  for (let h = 0; h < q.length; h++) {
    const s = q[h], d = dist[s] + 1;
    for (const m of moves) { const t = apply(s, m); if (dist[t] < 0) { dist[t] = d; q.push(t); } }
  }
  return dist;
}
// Full move table: tab[state][moveIndex] = next state.
function buildMoveTable(n, moves, apply) {
  const tab = new Array(n);
  for (let s = 0; s < n; s++) {
    const row = new Array(moves.length);
    for (let i = 0; i < moves.length; i++) row[i] = apply(s, moves[i]);
    tab[s] = row;
  }
  return tab;
}

const ALL_MOVES = [...Array(18).keys()];
// Phase-2 moves: U, U2, U', D, D2, D', R2, F2, L2, B2 (quarter turns of U/D
// plus half turns of the sides keep the cube inside the subgroup).
const PHASE2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];
// Axis of a phase-2 move's face (0 = U/D, 1 = R/L, 2 = F/B), for pruning.
const MOVE_AXIS = [0, 1, 2, 0, 1, 2];

let TABLES = null;
function buildTables() {
  if (TABLES) return TABLES;
  const twistDist = bfsDistances(2187, ALL_MOVES, applyTwist, 0);
  const flipDist = bfsDistances(2048, ALL_MOVES, applyFlip, 0);
  const sliceDist = bfsDistances(495, ALL_MOVES, applySlice, SLICE_SOLVED);
  const cornerDist = bfsDistances(40320, PHASE2_MOVES, applyCornerPerm, 0);
  const edge8Dist = bfsDistances(40320, PHASE2_MOVES, applyEdge8, 0);
  const slicePermDist = bfsDistances(24, PHASE2_MOVES, applySlicePerm, 0);
  const T = {
    twistDist, flipDist, sliceDist, cornerDist, edge8Dist, slicePermDist,
    twistMove: buildMoveTable(2187, ALL_MOVES, applyTwist),
    flipMove: buildMoveTable(2048, ALL_MOVES, applyFlip),
    sliceMove: buildMoveTable(495, ALL_MOVES, applySlice),
    cornerMove: buildMoveTable(40320, PHASE2_MOVES, applyCornerPerm),
    edge8Move: buildMoveTable(40320, PHASE2_MOVES, applyEdge8),
    slicePermMove: buildMoveTable(24, PHASE2_MOVES, applySlicePerm),
  };
  // Combined phase-1 tables: joint (flip, slice) and (twist, slice)
  // distances. A joint distance is a stronger admissible heuristic than
  // either coordinate alone (max joint distance 9 vs 7 separate).
  const joint = (sizeA, moveA, sizeB, moveB, startA, startB) => {
    const NS = 495, n = sizeA * NS;
    const dist = new Int8Array(n).fill(-1);
    const q = new Int32Array(n);
    let qh = 0, qt = 0;
    const s0 = startA * NS + startB;
    dist[s0] = 0; q[qt++] = s0;
    while (qh < qt) {
      const s = q[qh++], a = (s / NS) | 0, b = s % NS, d = dist[s] + 1;
      for (let m = 0; m < 18; m++) {
        const t = moveA[a][m] * NS + moveB[b][m];
        if (dist[t] < 0) { dist[t] = d; q[qt++] = t; }
      }
    }
    return dist;
  };
  T.flipSlice = joint(2048, T.flipMove, 495, T.sliceMove, 0, SLICE_SOLVED);
  T.twistSlice = joint(2187, T.twistMove, 495, T.sliceMove, 0, SLICE_SOLVED);
  TABLES = T;
  return T;
}


// ---------------------------------------------------------------------------
// Facelet parsing (Kociemba order: faces U,R,F,D,L,B, 9 stickers each).
// ---------------------------------------------------------------------------
const sticker = (face, n) => 9 * FACES.indexOf(face) + n - 1;
// Corner facelet triples, in the order of CC below.
const CORNER_FACELETS = [
  [sticker('U', 9), sticker('R', 1), sticker('F', 3)], [sticker('U', 7), sticker('F', 1), sticker('L', 3)],
  [sticker('U', 1), sticker('L', 1), sticker('B', 3)], [sticker('U', 3), sticker('B', 1), sticker('R', 3)],
  [sticker('D', 3), sticker('F', 9), sticker('R', 7)], [sticker('D', 1), sticker('L', 9), sticker('F', 7)],
  [sticker('D', 7), sticker('B', 9), sticker('L', 7)], [sticker('D', 9), sticker('R', 9), sticker('B', 7)],
];
// Edge facelet pairs, in the order of EC below.
const EDGE_FACELETS = [
  [sticker('U', 6), sticker('R', 2)], [sticker('U', 8), sticker('F', 2)], [sticker('U', 4), sticker('L', 2)], [sticker('U', 2), sticker('B', 2)],
  [sticker('D', 6), sticker('R', 8)], [sticker('D', 2), sticker('F', 8)], [sticker('D', 4), sticker('L', 8)], [sticker('D', 8), sticker('B', 8)],
  [sticker('F', 6), sticker('R', 4)], [sticker('F', 4), sticker('L', 6)], [sticker('B', 6), sticker('L', 4)], [sticker('B', 4), sticker('R', 6)],
];
const CORNER_COLORS = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLORS = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// Parse a 54-letter facelet string into cubies; null when it names no cube.
function parseCube(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const cube = {
    cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
  const seenCorners = new Set();
  for (let i = 0; i < 8; i++) {
    let o = 0;
    while (o < 3 && s[CORNER_FACELETS[i][o]] !== 'U' && s[CORNER_FACELETS[i][o]] !== 'D') o++;
    if (o === 3) return null;
    const j = CORNER_COLORS.findIndex((cc) =>
      cc[0] === s[CORNER_FACELETS[i][o]] && cc[1] === s[CORNER_FACELETS[i][(o + 1) % 3]] && cc[2] === s[CORNER_FACELETS[i][(o + 2) % 3]]);
    if (j < 0 || seenCorners.has(j)) return null;
    seenCorners.add(j); cube.cp[i] = j; cube.co[i] = o;
  }
  const seenEdges = new Set();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELETS[i][0]], b = s[EDGE_FACELETS[i][1]];
    let j = EDGE_COLORS.findIndex((e) => e[0] === a && e[1] === b), o = 0;
    if (j < 0) { j = EDGE_COLORS.findIndex((e) => e[0] === b && e[1] === a); o = 1; }
    if (j < 0 || seenEdges.has(j)) return null;
    seenEdges.add(j); cube.ep[i] = j; cube.eo[i] = o;
  }
  return cube;
}

// ---------------------------------------------------------------------------
// Search. Two admissible heuristics from the tables:
//   h1 = max(joint flip/slice, joint twist/slice) — distance to the subgroup
//   h2 = max(corner-perm, edge8-perm, slice-perm) — distance inside it
// solve() keeps the shortest solution found inside a fixed node budget.
// ---------------------------------------------------------------------------

// Search nodes spent on one cube before the search stops and returns the
// best solution found so far. Tuned by measurement against the 60 s wall
// (see DESIGN-CONSTRAINTS.md); the count, never the clock, bounds the work.
// 5M/cube: practice 649,023 pts in ~32 s; 7M: 672,250 in ~46 s (too close
// to the wall once the grader's slower sandbox is factored in).
const NODE_BUDGET = 5_000_000;

function solveCube(cube, maxTotal, nodeLimit) {
  const T = buildTables();
  const h1 = (fl, tw, sl) => Math.max(T.flipSlice[fl * 495 + sl], T.twistSlice[tw * 495 + sl]);
  const h2 = (cp, ep, sp) => Math.max(T.cornerDist[cp], T.edge8Dist[ep], T.slicePermDist[sp]);

  let twist = encodeTwist(cube.co), flip = encodeFlip(cube.eo), slice = encodeSlice(cube.ep);
  // Corner/edge permutations, applied in place with a swap buffer.
  let cpCur = new Int8Array(cube.cp), cpNext = new Int8Array(8);
  let epCur = new Int8Array(cube.ep), epNext = new Int8Array(12);
  const path = [];
  let best = null, bestLen = maxTotal + 1, nodes = 0, done = false;

  const applyMove = (m) => {
    const v = MOVES[m];
    for (let to = 0; to < 8; to++) cpNext[to] = cpCur[v.cp[to]];
    for (let to = 0; to < 12; to++) epNext[to] = epCur[v.ep[to]];
    let t = cpCur; cpCur = cpNext; cpNext = t;
    let u = epCur; epCur = epNext; epNext = u;
  };

  // Phase-2 depth-first search from the subgroup node reached by phase 1.
  // Returns true when a solution of total length d1 + depth is recorded.
  const searchPhase2 = (depth, togo, prev, cpI, epI, spI) => {
    if (done) return false;
    if (++nodes > nodeLimit) { done = true; return false; }
    const h = h2(cpI, epI, spI);
    if (togo === 0) return h === 0;
    if (h > togo) return false;
    // Moves are tried in fixed order, not heuristic-sorted: measured on the
    // practice set, fixed order finds shorter solutions (more diverse
    // subgroup nodes reached) at the same node budget, and the inline
    // heuristic prune below keeps the search admissible.
    for (let p = 0; p < 10; p++) {
      const g = PHASE2_MOVES[p], cf = (g / 3) | 0;
      if (prev >= 0) {
        const pf = (prev / 3) | 0;
        if (cf === pf) continue;
        if (MOVE_AXIS[cf] === MOVE_AXIS[pf] && cf < pf) continue;
      }
      const a = T.cornerMove[cpI][p], b = T.edge8Move[epI][p], c = T.slicePermMove[spI][p];
      if (h2(a, b, c) > togo - 1) continue;
      path.push(g);
      if (searchPhase2(depth + 1, togo - 1, g, a, b, c)) return true;
      path.pop();
      if (done) return false;
    }
    return false;
  };

  // From a phase-1 node at depth d1 (cube now inside the subgroup), try
  // phase-2 depths from the heuristic up while the total stays under best.
  const finishFromSubgroup = (d1) => {
    const cpI = encodePerm(Array.from(cpCur));
    const epI = encodePerm(Array.from(epCur.slice(0, 8)));
    const spI = encodePerm(Array.from(epCur.slice(8)).map((x) => x - 8));
    const prev = d1 === 0 ? -1 : path[d1 - 1];
    for (let dd = h2(cpI, epI, spI); d1 + dd < bestLen; dd++) {
      if (searchPhase2(0, dd, prev, cpI, epI, spI)) { best = path.slice(0, d1 + dd); bestLen = d1 + dd; break; }
      path.length = d1;
      if (done) break;
    }
    path.length = d1;
  };

  // Phase-1 depth-first search to exactly `togo` more moves. Whenever the
  // cube is inside the subgroup — at the bottom of this round or earlier —
  // finish it with phase 2 right away: the standard Kociemba behaviour, and
  // what finds the first solution fast. The search then still continues
  // deeper, so no phase-1 prefix is pruned by finishing early.
  const searchPhase1 = (d, togo, prev) => {
    if (done) return;
    nodes++;
    const h = h1(flip, twist, slice);
    if (h === 0) { finishFromSubgroup(d); if (done) return; }
    if (togo === 0) return;
    if (h > togo) return;
    // Fixed move order here too (see phase 2): it reaches a more diverse
    // set of subgroup nodes than heuristic order, which is what finds the
    // shorter solutions at a fixed node budget.
    for (let m = 0; m < 18; m++) {
      if (prev >= 0) {
        const pf = (prev / 3) | 0, cf = (m / 3) | 0;
        if (cf === pf) continue;
        if (MOVE_AXIS[cf] === MOVE_AXIS[pf] && cf < pf) continue;
      }
      const a = T.twistMove[twist][m], b = T.flipMove[flip][m], c = T.sliceMove[slice][m];
      if (h1(b, a, c) > togo - 1) continue;
      const oTw = twist, oFl = flip, oSl = slice;
      twist = a; flip = b; slice = c;
      applyMove(m);
      path.push(m);
      searchPhase1(d + 1, togo - 1, m);
      path.pop();
      applyMove(INVERSE[m]);
      twist = oTw; flip = oFl; slice = oSl;
      if (done) return;
    }
  };

  // Iterative deepening on the phase-1 depth: the first solution found is
  // short, and every deeper round can only improve it (or leave it).
  for (let dd = 0; dd < bestLen && !done; dd++) { path.length = 0; searchPhase1(0, dd, -1); }
  return best;
}

// ---------------------------------------------------------------------------
// Driver: answer every instance in the input directory, one run, one wall.
// ---------------------------------------------------------------------------

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const cube = parseCube(readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8').trim());
  if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
  const moves = solveCube(cube, 22, NODE_BUDGET) ?? [];
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
}
