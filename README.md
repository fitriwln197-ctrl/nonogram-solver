# Nonogram Solver

[![make.fun bounty](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/Node-22-green.svg)](https://nodejs.org/)

A nonogram (paint-by-numbers) solver written from scratch for make.fun's
["Build the best nonogram solver, 2 December 2026"](https://make.fun/bounty/nonogram-solver-01-run-20261202)
bounty ($150 in USDC).

## How it works

One program, `main.ts` (Node 22, erasable TypeScript, standard library
only), answers all 10 puzzles of a set in a single run:

1. **Exact line solving.** Each row and column is treated as a small NFA
   over its clue's blocks. Running the NFA forwards and backwards over
   the line finds every cell that is forced — the strongest possible
   per-line reasoning, since it considers all consistent placements
   at once.
2. **Constraint propagation.** Forced cells are applied and the crossing
   lines re-solved, driven by a queue of dirty lines, until stable.
   Propagation after a search branch only re-solves the lines the branch
   can affect.
3. **Deterministic search.** When propagation stalls, the solver branches
   on the line with the fewest consistent placements (whole placements of
   that line), falling back to a single cell of the most constrained line
   when every line still has many placements. Work budgets are counted in
   line-solve calls — never in wall-clock time — so two executions of the
   same input write byte-identical outputs, and the whole set always
   finishes well inside the 60 s wall budget.

## Running it

```sh
node main.ts            # reads /input/<id>/puzzle.txt, writes /output/<id>/solution.txt
```

For local testing against the kit's practice set:

```sh
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Practice set result

- Score: **500,000** (5 of 10 puzzles solved: i001–i004, i006)
- Total run time: ~12.5 s on the practice set (budget 60 s)

## License

MIT
