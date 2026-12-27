# mem, where oecs allocates, copies and leaks

This tool shows three things about the released code: the heap bytes that one operation allocates, the bytes that it copies, and the memory that it never gives back. It names the function in `src/` and the lines that can allocate.

```
node bench/mem/audit.mjs                 # everything, about 20 seconds
node bench/mem/audit.mjs struct/         # the cases that match "struct/"
node bench/mem/audit.mjs --all           # sites for each case, not only the ones over budget
node bench/mem/audit.mjs arena           # the column buffer only
node bench/mem/audit.mjs --json          # for a script
node bench/mem/selftest.mjs              # plant known faults, check that each is found
```

The exit code is 1 when a case is over its budget or a cycle leaks. `--no-build` uses the last build.

## How to read a row

```
frame/deferred_spawn_despawn   94.6    0    0  OVER BUDGET: allocates
     23.3 B  queueDestroy  src/core/ecs/deferred_commands.ts:92
             can allocate at line 93 .push() growth
```

One operation allocates 94.6 bytes. 23.3 of them come from `queueDestroy`, and line 93 is the only line there that can allocate.

- **heap B** is garbage for the collector. The budget is 0 unless the case says otherwise.
- **copied B** is data that a builtin such as `TypedArray.set` or `slice` moved.
- **views** counts `subarray` and `new Float64Array(buffer, ...)`. A view passes a pointer and copies no data, but the view is a small object.
- **B if V8 does not inline** means that the zero depends on the optimizer. The same code can allocate in an application where V8 does not inline it.
- **holes** in the column buffer are blocks that a grown column left behind. The store does not use them again.

## Add a case

Add it to `cases.mjs`. A `hot` case does `ops` operations in `run()`. A `leaks` case does one `cycle()` that ends where it began. Make callbacks and argument objects in the setup, or the tool counts them against the case.

Set `accepted` to a reason when a cost is part of the documented design.

## Limits

- V8 names a function and not a line. The lines come from the source, so a function with several candidates needs a person to choose.
- A hand-written loop that copies element by element is invisible. Only builtins are counted as copies.
- The site pass turns inlining off, so its bytes can be more than the total of the row. Use the row for the amount and the site for the place.
- Less than 1 byte for each operation reads as 0. A leak below about 1 byte for each cycle also reads as none.
- A leak case that stops too early shows V8 compiling code, and not a leak. If a small leak appears, raise `cycles` and see if it stays.
- The numbers are for V8. JavaScriptCore and SpiderMonkey can differ.
