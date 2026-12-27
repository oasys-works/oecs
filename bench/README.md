# bench, tools that measure oecs and test oecs

Use these tools only for local work. They are not a part of the package.

## Which build each tool uses

There are two ways to make the library, and a tool uses one of them. The two groups
of tools make a different choice, and each choice is correct for its group. Do not
assume that one sentence covers all of them.

| way | file | what it makes |
| --- | --- | --- |
| the artifacts | `dist.mjs` | Starts `scripts/build.mjs`, which is the build of the package. The result is the file that npm gives to a user. |
| a bundle of `src/` | `build.mjs` | One ESM file from esbuild. It gives `__DEV__` a value, but it keeps each guard as a branch. |

The difference is important. `build.mjs` gives the flag a value, and thus the guards
do not run. But it does not remove them, and thus the guards are still in the code.
The build of the package removes each guard and its body. A guard makes its function
larger, and the size of a function controls the decisions of the compiler about it.

| tool | build | why |
| --- | --- | --- |
| `ab/ref.mjs`, `ab/bundles.mjs` | the artifacts | A measurement must show the code of the released package, and not code that no user receives. |
| `vs/vs.mjs` | the artifacts | The same reason. Each other library comes from `node_modules` as a released build, and thus both sides of the comparison have the same form. |
| `run.mjs` | a bundle of `src/` | This tool is still on the old method. Use `ab/` for a result. Refer to the warning below. |
| `profile.mjs` | a bundle of `src/` | No property makes this necessary. The artifacts keep the name of each function, and thus this tool can move to the artifacts. |
| `net-oracle/run.mjs` | a bundle of `src/`: development, or production with `--prod` | More guards give more mechanisms a chance to find a fault. |
| `net-oracle/mutants.mjs` | a bundle of `src/`: development, or production with `--prod` | The same reason. This tool also replaces a text in the bundle, which the form of `src/` makes possible. |
| `fuzz.mjs` | a bundle of `src/`: development, or production with `--prod` | The same reason. |
| `net-oracle/oracle.test.mjs` | `src/` (vitest sets `__DEV__ = true`) | The same reason. This file tests the code in the tree, and `net-oracle/run.mjs` tests a bundle. It is not a part of `pnpm test`: the root `vitest.config.ts` collects `src/**` alone. `pnpm verify` runs it through `pnpm test:oracle`. |

Therefore **`ab/` and `vs/` measure the artifacts, and the correctness tools use the
development path by default.** A development guard that finds a fault is not
evidence that the released package finds it. Run the `--prod` form of the
correctness tools before you make a claim about the shipped build. `--prod` gives
the correct result for those tools, because the guards do not run. The mutant
battery finds all its mutants in both builds, and `net-oracle/README.md` records
which mechanism fires in each.

**`run.mjs` measures a bundle of `src/`, and therefore its values are not the values
of the released package.** The guards are in the code that it measures. Do not
compare a value from `run.mjs` with a value from `ab/`. Do not put a value from
`run.mjs` in a claim about the package. Use `run.mjs` to find a large change, and
then use `ab/` for the result.

## The directories

| directory | function |
| --- | --- |
| `ab/` | Compares two builds of oecs. Use it to find if a change made the code faster. |
| `vs/` | Compares oecs with seven other ECS libraries for JavaScript. |
| `net-oracle/` | Reduces an interaction net, and compares each step with a reference model. It also covers the change detection at the archetype, row and sparse row grains, the row partition, the host write seam, the events, the resources, the sparse components, each column kind, the archetype terms, two added phases, and the `f64` and `SharedArrayBuffer` profiles. Memory arms run the same net at a non-zero store base, on a fixed shared buffer, and past a cap that must refuse. A workers arm runs one system across a Node pool. A transact arm makes each tick fail, go back and run again. A fingerprint of every agent runs at each tick, and at each phase of a tick in a development build. |

Each directory has a `README.md` file with more data about the tool.

## The files in this directory

| file | function |
| --- | --- |
| `dist.mjs` | Makes the artifacts of the package, and copies them for one tool. `ab/` and `vs/` use it. |
| `build.mjs` | Makes one ESM bundle with esbuild. The entry is a generated shim. It re-exports `src/index.ts`, the five plugin factories (snapshots, events, relations, observers, workers) and the three shared allocators, so a tool can install any subsystem and pick any backing. The correctness tools use it. |
| `suite.mjs` | Holds the benchmark cases. `run.mjs` and `ab/` use the same cases. |
| `harness.mjs` | Does the warmup and the timed samples for `run.mjs`. |
| `run.mjs` | Measures one build. It can also keep a baseline, and compare with a baseline. |
| `record.mjs` | Saves the result of each benchmark run in `results/`. |
| `record-probe.mjs` | A probe imports this file, and its result is then saved. |
| `profile.mjs` | Runs one scenario for the CPU profiler of Node. |
| `readprof.mjs` | Reads a `.cpuprofile` file. Shows the functions that have the highest self time. |
| `readlines.mjs` | Reads a `.cpuprofile` file. Shows the self time of each line in one function. |
| `fuzz.mjs` | Does random structural operations. Compares the result with an independent model. |
| `report.mjs` | Makes an HTML page about one comparison from the past. The data is in the file. |

`report.mjs` is a record, and not a tool. The numbers are constants in the file. To
make a page about a new comparison, you must put the new numbers into the file.

## How to use the tools

```
node bench/run.mjs                            # measure the working tree
node bench/run.mjs iter                       # measure only the cases that match "iter"
node bench/run.mjs --save base                # measure, and keep a baseline
node bench/run.mjs --cmp base                 # measure, and compare with the baseline
node bench/ab/ref.mjs --null                  # calibrate the comparison equipment
node bench/ab/ref.mjs                         # compare the working tree with HEAD
node bench/fuzz.mjs 1 4000                    # 4000 random operations, from seed 1
node bench/fuzz.mjs --prod 1 4000             # the same seeds, against the shipped build
node bench/vs/vs.mjs --rounds 10              # compare oecs with the other libraries
node bench/net-oracle/run.mjs                 # find errors with the reference model
node bench/net-oracle/run.mjs --prod          # the same, against the shipped build
node bench/net-oracle/run.mjs --stress        # large nets, the fingerprint of every agent at each tick
node bench/net-oracle/mutants.mjs --prod      # the mutant battery, against the shipped build

# the same oracle layers against the live TypeScript sources, through vitest.
# `pnpm test` does not run this. The root vitest configuration keeps `bench/` out.
pnpm test:oracle
```

Use the same filter for a calibration and for the comparison that follows it. Use a
number of rounds that is a multiple of the number of entries in `vs/`, which is ten.
Use an even number of rounds for `ab/`. Both tools give a warning if you do not.

Add `--dev` to `node bench/run.mjs` to give the guards permission to run. Do not
compare a run that has `--dev` with a run that does not. The guards do work, and
thus the two runs measure different operations.

To make a CPU profile, use the profiler of Node, and then read the file:

```
node --cpu-prof --cpu-prof-dir=bench/.out/prof bench/profile.mjs addComponent
node bench/readprof.mjs bench/.out/prof/<name>.cpuprofile
node bench/readlines.mjs bench/.out/prof/<name>.cpuprofile addComponent src/core/ecs/ecs.ts
```

## The saved results

Each benchmark run saves what it printed in `bench/results/<tool>/`. Git ignores that directory, so
the results stay on this machine. Nothing deletes them, and no tool can make an old one again.

```
bench/results/ab/2026-12-24T05-14-05-048Z_c577dd0_c577dd0+9cbee47.txt
bench/results/foundations/2026-12-24T05-20-00-000Z_c577dd0+9cbee47_p09-byid.txt
```

| file | content |
| --- | --- |
| `.txt` | the commit, the command, the time and the machine, then the output as you saw it |
| `.json` | the same data. For `ab/`, `vs/`, `mem/` and `run.mjs` it also holds the numbers |
| `.patch` | the changes that were not committed. Apply it to the commit to get the same source again |

- **The time** is in UTC, and it is the start of the run.
- **`c577dd0+9cbee47`** is commit `c577dd0` with changes that are not committed. The second part is
  the hash of those sources, so two runs with the same name part had the same source.
- **`_null`** marks a calibration. **`_exit1`** marks a run that ended with that exit code.
- **The probes in `foundations/`** measure `dist/`. The record gives a warning if `src/` changed
  after that build.
- **A run that you stop with Ctrl-C** saves nothing.

To save the result of a new probe, add `import "../record-probe.mjs";` to it. A probe that imports
`foundations/harness.mjs` has this already.

## The output files

Each tool writes its files to a `.out/` directory. Git does not track these
directories. The bundles, the CPU profiles and the baselines are large. You can
delete a `.out/` directory at any time, because the tools make the files again.

## Before you make a claim about performance

1. Calibrate the equipment. Use `--null` for `ab/`, and `--null` for `vs/`. Use the
   same filter, the same libraries and the same number of rounds that the comparison
   will use. A calibration that is narrower or shorter than the comparison reports a
   floor that is too small.
2. Read the largest difference that the calibration shows. This value is the noise
   floor of the machine.
3. Do not make a claim about a difference that is smaller than the noise floor.
4. Read the spread of each row. A large spread shows that the rounds do not agree.
   **One row can be much noisier than the summary number.** `ab/ref.mjs --null`
   reports the largest |Δ| and the widest middle half separately. The second
   number is often many times the first. A delta on one row must clear that row's own
   middle half, and not only the summary.
5. Look at the cases with a fresh world in the setup. If a timed loop makes the store
   allocate, the row measures the allocator, and its value is not stable. To make an
   archetype in the setup is not the same as to give it a capacity, refer to
   `ab/README.md`.
