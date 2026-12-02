// Nonogram solver — written from scratch for the make.fun bounty
// "Build the best nonogram solver, 2 December 2026".
//
// Approach:
//  * Exact line solving: for each row/column, a small NFA over the clue's
//    blocks is run forwards and backwards over the line. A cell is forced
//    when only one of its two values can appear in any placement that is
//    consistent with the cells already known. This is the strongest
//    possible per-line reasoning (it considers every placement at once).
//  * Constraint propagation: forced cells are applied and the crossing
//    lines re-solved, driven by a queue of dirty lines, until stable.
//  * Search: when propagation stalls, pick the line (row or column) with
//    the fewest consistent placements and branch over whole placements of
//    that line, propagating after each branch. If every line still has
//    many placements, fall back to branching on a single cell of the most
//    constrained line. The order is fixed, so the search is fully
//    deterministic.
//  * Work budgets are counted in line-solve calls, never in wall-clock
//    time, so two executions of the same input write byte-identical
//    outputs, and the whole set always finishes well inside the 60 s
//    wall budget.
//
// Only Node's standard library is used. No network, no clock reads.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Line programs: compiled NFA for one clue, cached per distinct clue.
// ---------------------------------------------------------------------------

interface LineProg {
  n: number;
  k: number;
  s: number; // number of states
  start: number;
  accept: Uint8Array; // 1 for accepting states (after the last cell)
  t0: Int32Array; // transition on empty, -1 = dead
  t1: Int32Array; // transition on filled, -1 = dead
}

const progCache = new Map<string, LineProg>();

function compileLine(n: number, clue: number[]): LineProg {
  const key = n + ':' + clue.join(',');
  const hit = progCache.get(key);
  if (hit) return hit;

  const k = clue.length;
  const jOf: number[] = [];
  const rOf: number[] = [];
  const idOf = new Map<string, number>();
  const add = (j: number, r: number): number => {
    const id = jOf.length;
    jOf.push(j);
    rOf.push(r);
    idOf.set(j + ',' + r, id);
    return id;
  };
  for (let j = 0; j <= k; j++) add(j, 0);
  for (let j = 0; j < k; j++) {
    for (let r = 1; r <= clue[j]; r++) add(j, r);
  }
  const s = jOf.length;
  const t0 = new Int32Array(s).fill(-1);
  const t1 = new Int32Array(s).fill(-1);
  for (let id = 0; id < s; id++) {
    const j = jOf[id];
    const r = rOf[id];
    if (j === k) {
      t0[id] = id;
    } else if (r === 0) {
      t0[id] = idOf.get(j + ',0') as number;
      t1[id] = idOf.get(j + ',1') as number;
    } else if (r < clue[j]) {
      t1[id] = idOf.get(j + ',' + (r + 1)) as number;
    } else {
      t0[id] = idOf.get(j + 1 + ',0') as number;
    }
  }
  const accept = new Uint8Array(s);
  accept[idOf.get(k + ',0') as number] = 1;
  if (k > 0) accept[idOf.get(k - 1 + ',' + clue[k - 1]) as number] = 1;
  const prog: LineProg = { n, k, s, start: idOf.get('0,0') as number, accept, t0, t1 };
  progCache.set(key, prog);
  return prog;
}

// Shared scratch buffers for line solving, grown on demand. Reusing them
// (instead of allocating per line) is the main speed win: a search calls
// the line solver hundreds of thousands of times.
let scratchFwd = new Uint8Array(0);
let scratchBwd = new Uint8Array(0);
let scratchCur = new Float64Array(0);
let scratchNxt = new Float64Array(0);
function ensureScratch(n: number, s: number): void {
  const need = (n + 1) * s;
  if (scratchFwd.length < need) {
    scratchFwd = new Uint8Array(need);
    scratchBwd = new Uint8Array(need);
  }
  if (scratchCur.length < s) {
    scratchCur = new Float64Array(s);
    scratchNxt = new Float64Array(s);
  }
}

// Forward/backward reachable states of a line given its known cells.
// Writes into the shared scratch buffers; callers must use the result
// before any other lineReach call.
function lineReach(cells: Int8Array, prog: LineProg): Reach {
  const n = prog.n;
  const s = prog.s;
  ensureScratch(n, s);
  const fwd = scratchFwd;
  const bwd = scratchBwd;
  const size = (n + 1) * s;
  fwd.fill(0, 0, size);
  bwd.fill(0, 0, size);
  fwd[prog.start] = 1;
  for (let i = 0; i < n; i++) {
    const base = i * s;
    const next = (i + 1) * s;
    const known = cells[i];
    for (let st = 0; st < s; st++) {
      if (!fwd[base + st]) continue;
      if (known <= 0) {
        const t = prog.t0[st];
        if (t >= 0) fwd[next + t] = 1;
      }
      if (known !== 0) {
        const t = prog.t1[st];
        if (t >= 0) fwd[next + t] = 1;
      }
    }
  }
  for (let st = 0; st < s; st++) bwd[n * s + st] = prog.accept[st];
  for (let i = n - 1; i >= 0; i--) {
    const base = i * s;
    const next = (i + 1) * s;
    const known = cells[i];
    for (let st = 0; st < s; st++) {
      let ok = 0;
      if (known <= 0) {
        const t = prog.t0[st];
        if (t >= 0 && bwd[next + t]) ok = 1;
      }
      if (!ok && known !== 0) {
        const t = prog.t1[st];
        if (t >= 0 && bwd[next + t]) ok = 1;
      }
      bwd[base + st] = ok;
    }
  }
  return { fwd, bwd };
}

// Deduce forced cells of one line.
// cells: Int8Array of length n, -1 unknown, 0 empty, 1 filled (updated in place).
// Returns 1 when at least one cell changed, 0 when nothing changed, -1 on contradiction.
function deduceLine(cells: Int8Array, prog: LineProg): number {
  lineSolves++;
  const n = prog.n;
  const s = prog.s;
  const { fwd, bwd } = lineReach(cells, prog);
  let changed = 0;
  for (let i = 0; i < n; i++) {
    const base = i * s;
    const next = (i + 1) * s;
    const known = cells[i];
    let can0 = 0;
    let can1 = 0;
    for (let st = 0; st < s; st++) {
      if (!fwd[base + st]) continue;
      if (known <= 0) {
        const t = prog.t0[st];
        if (t >= 0 && bwd[next + t]) can0 = 1;
      }
      if (known !== 0) {
        const t = prog.t1[st];
        if (t >= 0 && bwd[next + t]) can1 = 1;
      }
      if (can0 && can1) break;
    }
    if (known < 0) {
      if (!can0 && !can1) return -1;
      if (can0 && !can1) {
        cells[i] = 0;
        changed = 1;
      } else if (can1 && !can0) {
        cells[i] = 1;
        changed = 1;
      }
    } else if (known === 0 ? !can0 : !can1) {
      return -1;
    }
  }
  return changed;
}

// Count consistent placements of a line, saturating at cap+1.
function countPlacements(cells: Int8Array, prog: LineProg, cap: number): number {
  const n = prog.n;
  const s = prog.s;
  const { fwd, bwd } = lineReach(cells, prog);
  ensureScratch(n, s);
  let cur = scratchCur;
  let nxt = scratchNxt;
  cur.fill(0, 0, s);
  cur[prog.start] = 1;
  for (let i = 0; i < n; i++) {
    nxt.fill(0, 0, s);
    const base = i * s;
    const next = (i + 1) * s;
    const known = cells[i];
    for (let st = 0; st < s; st++) {
      const c = cur[st];
      if (c === 0 || !fwd[base + st]) continue;
      if (known <= 0) {
        const t = prog.t0[st];
        if (t >= 0 && bwd[next + t]) {
          let v = nxt[t] + c;
          if (v > cap) v = cap + 1;
          nxt[t] = v;
        }
      }
      if (known !== 0) {
        const t = prog.t1[st];
        if (t >= 0 && bwd[next + t]) {
          let v = nxt[t] + c;
          if (v > cap) v = cap + 1;
          nxt[t] = v;
        }
      }
    }
    const tmp = cur;
    cur = nxt;
    nxt = tmp;
  }
  let total = 0;
  for (let st = 0; st < s; st++) {
    if (prog.accept[st]) {
      total += cur[st];
      if (total > cap) return cap + 1;
    }
  }
  return total;
}

// Enumerate consistent placements of a line (up to cap), each an Int8Array
// of 0/1 of length n. Values are tried filled-first when filledFirst is true.
function enumeratePlacements(
  cells: Int8Array,
  prog: LineProg,
  cap: number,
  filledFirst: boolean,
): Int8Array[] {
  const n = prog.n;
  const s = prog.s;
  const { fwd, bwd } = lineReach(cells, prog);
  const out: Int8Array[] = [];
  const cur = new Int8Array(n);
  const order = filledFirst ? [1, 0] : [0, 1];
  const rec = (i: number, st: number): void => {
    if (out.length >= cap) return;
    if (i === n) {
      if (prog.accept[st]) out.push(cur.slice());
      return;
    }
    const known = cells[i];
    const next = (i + 1) * s;
    for (const v of order) {
      if (known >= 0 && known !== v) continue;
      const t = v === 0 ? prog.t0[st] : prog.t1[st];
      if (t < 0 || !bwd[next + t]) continue;
      cur[i] = v;
      rec(i + 1, t);
      if (out.length >= cap) return;
    }
  };
  if (fwd[prog.start]) rec(0, prog.start);
  return out;
}

// ---------------------------------------------------------------------------
// Puzzle
// ---------------------------------------------------------------------------

interface Puzzle {
  w: number;
  h: number;
  rowClues: number[][];
  colClues: number[][];
  grid: Int8Array; // row-major, -1 unknown, 0 empty, 1 filled
  rowProgs: LineProg[];
  colProgs: LineProg[];
}

function parsePuzzle(text: string): Puzzle {
  const raw = text.split('\n');
  const lines: string[] = [];
  for (const l of raw) lines.push(l.trim());
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const first = lines[0].split(/\s+/).map(Number);
  const w = first[0];
  const h = first[1];
  const clueAt = (i: number): number[] => {
    const s = lines[1 + i] ?? '';
    // An empty clue is written as "0" by the generator, or as a blank line.
    if (s === '' || s === '0') return [];
    return s.split(/\s+/).map(Number);
  };
  const rowClues: number[][] = [];
  const colClues: number[][] = [];
  for (let r = 0; r < h; r++) rowClues.push(clueAt(r));
  for (let c = 0; c < w; c++) colClues.push(clueAt(h + c));
  const grid = new Int8Array(w * h).fill(-1);
  const rowProgs = rowClues.map((cl) => compileLine(w, cl));
  const colProgs = colClues.map((cl) => compileLine(h, cl));
  return { w, h, rowClues, colClues, grid, rowProgs, colProgs };
}

// Work accounting: every deduceLine call is one deterministic work unit.
// Counting line solves (not propagate calls or wall time) keeps the run
// deterministic and bounds total time, since a propagate call's cost
// varies with how far its cascade spreads.
let lineSolves = 0;

// Propagate until stable. Returns false on contradiction.
// When seed is given, only those lines start dirty: the caller guarantees
// every other line is already stable, so only lines touching a changed
// cell can become unstable. This makes propagation after a search branch
// far cheaper than re-solving the whole grid.
function propagate(p: Puzzle, seed: number[] | null = null): boolean {
  const { w, h, grid } = p;
  const total = w + h;
  const dirty = new Uint8Array(total);
  const stack: number[] = [];
  if (seed === null) {
    dirty.fill(1);
    for (let i = total - 1; i >= 0; i--) stack.push(i);
  } else {
    for (const i of seed) {
      if (!dirty[i]) {
        dirty[i] = 1;
        stack.push(i);
      }
    }
  }
  const line = new Int8Array(Math.max(w, h));
  while (stack.length > 0) {
    const idx = stack.pop() as number;
    if (!dirty[idx]) continue;
    dirty[idx] = 0;
    if (idx < h) {
      const r = idx;
      for (let c = 0; c < w; c++) line[c] = grid[r * w + c];
      const res = deduceLine(line.subarray(0, w), p.rowProgs[r]);
      if (res < 0) return false;
      if (res > 0) {
        for (let c = 0; c < w; c++) {
          if (grid[r * w + c] !== line[c]) {
            grid[r * w + c] = line[c];
            const ci = h + c;
            if (!dirty[ci]) {
              dirty[ci] = 1;
              stack.push(ci);
            }
          }
        }
      }
    } else {
      const c = idx - h;
      for (let r = 0; r < h; r++) line[r] = grid[r * w + c];
      const res = deduceLine(line.subarray(0, h), p.colProgs[c]);
      if (res < 0) return false;
      if (res > 0) {
        for (let r = 0; r < h; r++) {
          if (grid[r * w + c] !== line[r]) {
            grid[r * w + c] = line[r];
            if (!dirty[r]) {
              dirty[r] = 1;
              stack.push(r);
            }
          }
        }
      }
    }
  }
  return true;
}

function countUnknown(p: Puzzle): number {
  let n = 0;
  for (let i = 0; i < p.grid.length; i++) if (p.grid[i] < 0) n++;
  return n;
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

let searchNodes = 0;
let workLimit = 0;
let budgetHit = false;

// Pick the line with the fewest consistent placements (capped at cap).
// Only the lines with the fewest unknown cells are counted, since a line
// with many unknowns always has many placements. Returns null when solved.
function pickBranchLine(
  p: Puzzle,
  cap: number,
): { isRow: boolean; index: number; count: number; cells: Int8Array } | null {
  const { w, h, grid } = p;
  const line = new Int8Array(Math.max(w, h));
  const cands: { u: number; isRow: boolean; index: number }[] = [];
  for (let r = 0; r < h; r++) {
    let u = 0;
    for (let c = 0; c < w; c++) if (grid[r * w + c] < 0) u++;
    if (u > 0) cands.push({ u, isRow: true, index: r });
  }
  for (let c = 0; c < w; c++) {
    let u = 0;
    for (let r = 0; r < h; r++) if (grid[r * w + c] < 0) u++;
    if (u > 0) cands.push({ u, isRow: false, index: c });
  }
  if (cands.length === 0) return null;
  cands.sort(
    (a, b) => a.u - b.u || (a.isRow === b.isRow ? a.index - b.index : a.isRow ? -1 : 1),
  );
  const take = Math.min(cands.length, 3);
  let best: { isRow: boolean; index: number; count: number; cells: Int8Array } | null = null;
  for (let k = 0; k < take; k++) {
    const cand = cands[k];
    let cells: Int8Array;
    let prog: LineProg;
    if (cand.isRow) {
      for (let c = 0; c < w; c++) line[c] = grid[cand.index * w + c];
      cells = line.slice(0, w);
      prog = p.rowProgs[cand.index];
    } else {
      for (let r = 0; r < h; r++) line[r] = grid[r * w + cand.index];
      cells = line.slice(0, h);
      prog = p.colProgs[cand.index];
    }
    const cnt = countPlacements(cells, prog, cap);
    if (cnt <= 1) continue; // a single placement would already be forced
    if (!best || cnt < best.count) {
      best = { isRow: cand.isRow, index: cand.index, count: cnt, cells };
      if (cnt === 2) break;
    }
  }
  if (best) return best;
  // Every counted line is already forced, yet unknowns remain (only
  // possible for lines outside the counted few): fall back to the most
  // constrained line so the caller can branch on a single cell of it.
  const cand = cands[0];
  let cells: Int8Array;
  if (cand.isRow) {
    for (let c = 0; c < w; c++) line[c] = grid[cand.index * w + c];
    cells = line.slice(0, w);
  } else {
    for (let r = 0; r < h; r++) line[r] = grid[r * w + cand.index];
    cells = line.slice(0, h);
  }
  return { isRow: cand.isRow, index: cand.index, count: cap + 1, cells };
}

function applyLine(p: Puzzle, isRow: boolean, index: number, placement: Int8Array): void {
  const { w, grid } = p;
  if (isRow) {
    for (let c = 0; c < w; c++) grid[index * w + c] = placement[c];
  } else {
    for (let r = 0; r < p.h; r++) grid[r * w + index] = placement[r];
  }
}

const LINE_COUNT_CAP = 24;
const LINE_BRANCH_MAX = 24;

function dfs(p: Puzzle, filledFirst: boolean): boolean {
  if (budgetHit) return false;
  searchNodes++;
  if (lineSolves > workLimit) {
    budgetHit = true;
    return false;
  }
  const { w, h, grid } = p;
  const branch = pickBranchLine(p, LINE_COUNT_CAP);
  if (!branch) return true; // no unfinished line left: solved
  const saved = grid.slice();
  if (branch.count <= LINE_BRANCH_MAX) {
    const prog = branch.isRow ? p.rowProgs[branch.index] : p.colProgs[branch.index];
    const placements = enumeratePlacements(branch.cells, prog, LINE_BRANCH_MAX, filledFirst);
    // Crossing lines of the branched line: they are the only ones that
    // can become unstable when this line's cells change.
    const seed: number[] = [];
    if (branch.isRow) {
      for (let c = 0; c < w; c++) seed.push(h + c);
    } else {
      for (let r = 0; r < h; r++) seed.push(r);
    }
    for (const pl of placements) {
      grid.set(saved);
      applyLine(p, branch.isRow, branch.index, pl);
      if (propagate(p, seed) && dfs(p, filledFirst)) return true;
      if (budgetHit) {
        grid.set(saved);
        return false;
      }
    }
    grid.set(saved);
    return false;
  }
  // Every counted line still has many placements: branch on one cell of
  // the most constrained line.
  let pos = -1;
  if (branch.isRow) {
    for (let c = 0; c < w; c++) {
      if (grid[branch.index * w + c] < 0) {
        pos = branch.index * w + c;
        break;
      }
    }
  } else {
    for (let r = 0; r < h; r++) {
      if (grid[r * w + branch.index] < 0) {
        pos = r * w + branch.index;
        break;
      }
    }
  }
  const order = filledFirst ? [1, 0] : [0, 1];
  const br = Math.floor(pos / w);
  const bc = pos - br * w;
  for (const v of order) {
    grid.set(saved);
    grid[pos] = v;
    if (propagate(p, [br, h + bc]) && dfs(p, filledFirst)) return true;
    if (budgetHit) {
      grid.set(saved);
      return false;
    }
  }
  grid.set(saved);
  return false;
}

// Work budget for one puzzle, in deduceLine calls, scaled to its size.
function puzzleWorkBudget(p: Puzzle): number {
  const side = Math.max(p.w, p.h);
  if (side <= 30) return 20000;
  if (side <= 50) return 40000;
  return 60000;
}

function solvePuzzle(p: Puzzle): boolean {
  const cap = (extra: number): number => Math.min(lineSolves + extra, TOTAL_WORK_CAP);
  workLimit = cap(puzzleWorkBudget(p));
  searchNodes = 0;
  budgetHit = false;
  if (!propagate(p)) return false;
  if (countUnknown(p) === 0) return true;
  if (dfs(p, true)) return true;
  if (!budgetHit) return false;
  // Budget spent: retry once with the same budget and the opposite order.
  workLimit = cap(puzzleWorkBudget(p));
  searchNodes = 0;
  budgetHit = false;
  p.grid.fill(-1);
  if (!propagate(p)) return false;
  if (countUnknown(p) === 0) return true;
  return dfs(p, false);
}

// ---------------------------------------------------------------------------
// Driver: one run over the whole set.
// ---------------------------------------------------------------------------

// Total work cap for the whole set, in deduceLine calls. Keeps the run
// well inside the 60 s wall budget even if several puzzles resist search.
const TOTAL_WORK_CAP = 300000;

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(inputDir).sort();
  for (const id of ids) {
    const text = readFileSync(join(inputDir, id, 'puzzle.txt'), 'utf8');
    const p = parsePuzzle(text);
    if (lineSolves < TOTAL_WORK_CAP) {
      solvePuzzle(p);
    } else {
      // Work cap reached: only propagate (cheap, deterministic) so the
      // output is still a well-formed grid.
      propagate(p);
    }
    // Always write a well-formed grid, even if unsolved: unknown cells
    // become empty so the file still satisfies the stated format.
    const rows: string[] = [];
    for (let r = 0; r < p.h; r++) {
      let s = '';
      for (let c = 0; c < p.w; c++) {
        s += p.grid[r * p.w + c] === 1 ? '#' : '.';
      }
      rows.push(s);
    }
    mkdirSync(join(outputDir, id), { recursive: true });
    writeFileSync(join(outputDir, id, 'solution.txt'), rows.join('\n') + '\n');
  }
}

main();
