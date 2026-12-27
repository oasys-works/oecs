/**
 * A test of the net oracle with mutants.
 *
 * An oracle that never fails shows nothing. This program puts known ECS bugs into
 * the code, and it requires the oracle to find each one. Therefore a successful run
 * of the oracle gives information, and it is not only the absence of an error.
 *
 * The program puts each bug into the *built bundle*, and never into the source tree.
 * Each mutant is a patch of text against a copy of `bench/.out/…`, and the program
 * gives that copy to `run.mjs --lib=<mutant>`. The program changes no file in `src/`.
 * Therefore it is safe to run it when the working tree has changes.
 *
 * Each mutant changes a mechanism that the oracle must use:
 *   - the placement of a row in an archetype: swap-remove, the back pointer to the
 *     entity row, and the cached capacity of the row plane. `archetype.ts` is making
 *     changes to that plane now.
 *   - the maintenance of the reverse index of a relation, during a replacement in an
 *     exclusive relation.
 *   - the dispatch of a structural observer.
 *
 * What "caught" means. A mutant is caught when the oracle run gives a nonzero exit
 * by itself. A run that hits the time limit is no catch, because a busy machine can
 * cause it.
 * A nonzero exit is the whole test,
 * and that alone does not say which mechanism found the bug. This program therefore
 * puts each catch into one of two classes, and it reports both counts:
 *
 *   - By the oracle, the run reported a `DIVERGENCE`, or an assertion of the
 *     harness itself. These are the layers that `README.md` describes.
 *   - By the engine, the engine threw its own error before an oracle layer looked
 *     at the state. That is still a detection, and it is still useful. But it is not
 *     evidence about the oracle, and some of these errors exist only in a
 *     development build.
 *
 * The build. The battery uses a development build by default. The guards of that
 * build give more mechanisms a chance to fire. But the released package is a
 * production build, so `--prod` runs the same battery against `__DEV__ = false`.
 *
 * A mutant that names a guard a production build does not run carries `devOnly`.
 * The flag is false there, so the branch and the mutation are both inert. A skip
 * is the honest result. `--prod` skips those. It counts them in neither the
 * catches nor the escapes.
 *
 * A mutant with `prodOnly` is the reverse. A development build has its own guard
 * before the mutated check, so the mutant changes nothing there and is skipped.
 *
 * An engine error catches some of the mutants. Some of those are on the path that
 * makes a row plane larger. Some are in the sparse store, where the relations share
 * the store class and throw first. `README.md` holds the table of both builds.
 *
 *   node bench/net-oracle/mutants.mjs           # development build (more guards)
 *   node bench/net-oracle/mutants.mjs --prod    # the build that the package ships
 *   node bench/net-oracle/mutants.mjs --only=split-end-short-by-one
 *   node bench/net-oracle/mutants.mjs --only=split-end-short-by-one --all
 *
 * `--only=id[,id]` runs the named mutants and no others. Use it while you write
 * one. A gate runs the whole list, because a run that names a subset says nothing
 * about the rest. It checks a case without a mutant only when a mutant needs it.
 * `--all` runs each case against each mutant, and names every case that catches it.
 * Without it a mutant stops at its first catch.
 * `--small` runs only the mutants that name a family in `by`, against that family
 * alone. It is a fast check of the random layers.
 * `--check` runs no case. It says which mutants no longer match the engine.
 * `--jobs=N` runs N mutants at a time. The default is half of the cores.
 * `--from=DIR` reads the engine from another directory with a `src/`. Use it when the
 * battery needs a fix that this tree does not have.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import url from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { buildLib } from "../build.mjs";
import { buildSolid } from "./solid.mjs";

const here = path.dirname(url.fileURLToPath(import.meta.url));
const root = path.join(here, "../..");
const outDir = path.join(here, "../.out/mutants");
fs.mkdirSync(outDir, { recursive: true });

const PROD = process.argv.includes("--prod");
// `--only=id[,id]` runs the named mutants and no others. It is for the loop a
// person runs while writing one. It is not for a gate, because a run that names a
// subset proves nothing about the rest.
const onlyArg = process.argv.find((a) => a.startsWith("--only="));
const ONLY = onlyArg === undefined ? null : new Set(onlyArg.slice("--only=".length).split(","));
const ALL = process.argv.includes("--all");
const SMALL = process.argv.includes("--small");
const CHECK = process.argv.includes("--check");
const jobsArg = process.argv.find((a) => a.startsWith("--jobs="));
const JOBS =
	jobsArg === undefined
		? Math.max(1, os.availableParallelism() >> 1)
		: Number(jobsArg.slice("--jobs=".length));
if (!Number.isInteger(JOBS) || JOBS < 1) throw new Error("--jobs needs a positive integer");
// The case that caught each mutant in the last run. It goes first, and the rest still follow.
const caughtFile = path.join(outDir, PROD ? "caught.prod.json" : "caught.json");
const caughtLast = fs.existsSync(caughtFile) ? JSON.parse(fs.readFileSync(caughtFile, "utf8")) : {};
const base = path.join(outDir, PROD ? "base.prod.mjs" : "base.mjs");
const fromArg = process.argv.find((a) => a.startsWith("--from="));
const from = fromArg === undefined ? root : path.resolve(fromArg.slice("--from=".length));
await buildLib(base, { dev: !PROD, from, inside: true });
const baseSrc = fs.readFileSync(base, "utf8");
const baseSolid = base.replace(/\.mjs$/, ".solid.mjs");
await buildSolid(baseSolid, { dev: !PROD, from });
const baseSolidSrc = fs.readFileSync(baseSolid, "utf8");

// ── the mutants ─────────────────────────────────────────────────────────────
const MUTANTS = [
	{
		id: "rowplane-backpointer",
		what: "swap-remove forgets to fix the moved entity's row backpointer",
		find: `        entityRows[getEntityIndex(eids[row])] = row;
      }
      this.length = last;
      this.enabledCount = last;`,
		to: `      }
      this.length = last;
      this.enabledCount = last;`
	},
	{
		// `_moveRow` is the one primitive behind each swap-remove fill. It walks the
		// width-canonical plane (`_widthBufs`), so this mutant empties that primitive
		// and each fill then moves the entity id alone.
		id: "rowplane-no-column-copy",
		what: "swap-remove moves the entity id but not the column data",
		find: `  _moveRow(to, from) {
    const bufs = this._widthBufs;
    for (let i = 0; i < bufs.length; i++) bufs[i][to] = bufs[i][from];
  }`,
		to: `  _moveRow(to, from) {
  }`
	},
	{
		// the same primitive, with a fault that a small archetype never shows: one bit
		// of the first column of the moved row, and only when the row comes from past
		// the first thousand. The suite's small nets never reach that row. `erase:14`
		// does, and the fingerprint at each tick is what names the tick of the fault
		// the deep comparison on its cadence would name a later one.
		id: "moverow-corrupts-a-large-archetype",
		what: "the swap-remove fill flips one bit of the moved row in an archetype past a thousand rows",
		find: `    for (let i = 0; i < bufs.length; i++) bufs[i][to] = bufs[i][from];`,
		to: `    for (let i = 0; i < bufs.length; i++) bufs[i][to] = bufs[i][from];
    if (from > 1000) bufs[0][to] ^= 1;`
	},
	{
		// the width-canonical view of an `i16` column. A view of the wrong width moves
		// half of the bytes of each element, so a row move changes the value. Only a
		// column of that kind shows it, and `Mix.m16` and `Mix.b16` are those columns.
		id: "widthview-i16-through-u8",
		what: "the row plane views an i16 column through a one-byte class, so a move keeps half of each element",
		find: `    case I16:
      return new Uint16Array(buf.buffer, buf.byteOffset, buf.length);`,
		to: `    case I16:
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.length);`
	},
	{
		// the stored bits of an `f32` default. A template converts each default one
		// time, and the append copies bits. Without the rounding through the scratch
		// `Float32Array`, the number goes through the `Uint32Array` view as an integer,
		// and the column then holds zero. `Mix.bf32` is the column, and it exists in
		// the float arm alone, so the battery holds a float case.
		id: "towidthbits-f32-no-round",
		what: "the template stores an f32 default as an integer, so the column reads zero",
		find: `    case F32:
      F32_SCRATCH[0] = v;
      return F32_BITS[0];`,
		to: `    case F32:
      return v;`
	},
	// ── the id-indexed sparse store ────────────────────────────────────────
	// `Watch` is the sparse component of the net. Its membership is the redex
	// set, and its `hits` field mirrors `Touch.seq` as the low byte. Each mutant
	// below breaks one mechanism of the store, and the sparse layer, the value
	// mirror, or the fingerprint must see it.
	{
		// A member joins at the wrong position of the member list. `has` still
		// says yes, so the first symptom is a later remove that swaps the wrong
		// slot, and a member that the walk then skips or repeats.
		id: "sparse-join-wrong-position",
		what: "a sparse member joins at the wrong position, so a later remove corrupts the member list",
		find: `    this._pos[index] = this._size;
    this._dense[this._size++] = index;`,
		to: `    this._pos[index] = this._size + 1;
    this._dense[this._size++] = index;`
	},
	{
		// the member that a swap-remove moves into the hole keeps its old
		// position, so its own remove later removes the wrong entry.
		id: "sparse-remove-stale-position",
		what: "a swap-remove leaves the moved member's position stale, so its own remove hits the wrong entry",
		find: `    this._pos[moved] = p;`,
		to: `    this._pos[moved] = last;`
	},
	{
		// A grow keeps the columns and drops the positions, so every member of
		// the store before the grow reads absent after it.
		id: "sparse-grow-drops-members",
		what: "a grow of the sparse columns forgets every member's position",
		find: `    pos.set(this._pos);`,
		to: `    pos.set(this._pos.subarray(0, 1));`
	},
	{
		// the member at position zero of the list reads absent.
		id: "sparse-has-off-by-one",
		what: "membership at position zero of the sparse member list reads absent",
		find: `    return this._pos[index] >= 0;`,
		to: `    return this._pos[index] > 0;`
	},
	{
		// A read of a sparse field takes the neighbour's slot.
		id: "sparse-getfield-neighbour",
		what: "a sparse field read takes the value at the next index",
		find: `    return this._cols[fieldIdx][index];`,
		to: `    return this._cols[fieldIdx][index + 1];`
	},
	{
		// the value path of a `u8` column keeps seven bits, so a mirror of `seq`
		// diverges at the first member whose low byte has the high bit set.
		id: "writeelem-u8-seven-bits",
		what: "a write to a u8 column through the kind-split site keeps seven bits",
		find: `    case U8:
      buf[row] = v;
      return;`,
		to: `    case U8:
      buf[row] = v & 0x7f;
      return;`
	},
	{
		id: "rowplane-overreported-cap",
		what: "the row plane's cached capacity is one row larger than reality",
		find: `    this._rowCap = eidCap < colCap ? eidCap : colCap;`,
		to: `    this._rowCap = (eidCap < colCap ? eidCap : colCap) + 1;`
	},
	{
		id: "rowplane-stale-eids",
		what: "the row plane keeps a stale entity-id view after a grow",
		find: `    this._eids = this._entityIds.buf;`,
		to: `    if (this._eids === void 0) this._eids = this._entityIds.buf;`
	},
	{
		// `_growRows` uses the column capacity term alone to decide if a column needs
		// to become larger. Therefore a shortage in the entity-id array alone does not
		// make the complete column store do a new allocation and a republish for no
		// change of size. A decision on the entity-id term is the wrong-term bug that
		// this guard permits: the code made the entity-id array as large as `need` two
		// lines before. Therefore the test always passes, and the code skips a true
		// shortage of a column with no message.
		//
		// (The other half of that reserve, re-syncing the row plane when the grow
		// throws, has no mutant here: the oracle runs the heap profile, where
		// `growHandler` is null and nothing in the grow path throws. It is pinned by
		// unit tests instead.)
		id: "rowplane-grow-guard-wrong-term",
		what: "the reserve tests the entity-id capacity, so a needed column grow never happens",
		find: `    if (need <= this._colCap) {`,
		to: `    if (need <= this._entityIds.buf.length) {`
	},
	{
		id: "relation-reverse-leak",
		what: "exclusive-relation replace leaves the old reverse-index entry behind",
		find: `  _unlinkReverse(tgt, src) {
    this._reverse.delete(tgt, src);`,
		to: `  _unlinkReverse(tgt, src) {
    if (this._reverse.of(tgt).size === 0) this._reverse.delete(tgt, src);`
	},
	{
		id: "observer-drop-remove",
		what: "structural dispatch never fires onRemove",
		find: `      if (obs.onRemove !== void 0) {
        const eids = this._remBuckets.get(obs.cid);
        if (eids !== void 0 && eids.length > 0)
          this._fireEach(obs, obs.onRemove, eids, "remove");
      }`,
		to: `      if (false) {
        const eids = this._remBuckets.get(obs.cid);
        if (eids !== void 0 && eids.length > 0)
          this._fireEach(obs, obs.onRemove, eids, "remove");
      }`
	},
	{
		id: "cascade-not-transitive",
		what: 'the "delete" policy destroys the target but not its sources',
		find: `      for (let i = 0; i < sources.length; i++) cascade.push(sources[i]);`,
		to: `      if (sources.length < 0) cascade.push(sources[0]);`
	},
	{
		id: "clear-policy-noop",
		what: 'the "clear" policy leaves the relation on every source when a target dies',
		find: `        rs.clearTarget(targetId);`,
		to: `        if (rs.onDeleteTarget === "keep") rs.clearTarget(targetId);`
	},
	{
		id: "target-mark-never-set",
		what: "a link does not mark its target, so a despawn skips the cleanup",
		find: `    if (this._reverse.add(tgt, src)) this._mark(tgt);`,
		to: `    this._reverse.add(tgt, src);`
	},
	{
		id: "multi-forward-set-keeps-dead",
		what: "a multi relation's forward target set keeps a target that was unlinked",
		find: `    const emptied = this._forward.delete(idx, tgt);`,
		to: `    const emptied = false;`
	},
	{
		id: "multi-targetsof-unsorted",
		what: "multi targetsOf drops its deterministic ascending sort",
		find: `    return sortIds(out);
  }
  hasIndex(index) {`,
		to: `    return out;
  }
  hasIndex(index) {`
	},
	{
		id: "compact-undercounts",
		what: "compact() reclaims the dead keys but reports zero",
		find: `        this._reverse.drop(tgt);
        dropped++;`,
		to: `        this._reverse.drop(tgt);`
	},
	{
		id: "compact-drops-live-keys",
		what: "compact() prunes reverse entries for live targets too",
		find: `      if (!isAlive(unsafeCast(tgt))) {
        this._reverse.drop(tgt);
        dropped++;
      }`,
		to: `      {
        this._reverse.drop(tgt);
        dropped++;
      }`
	},
	{
		id: "observer-double-add",
		what: "structural dispatch fires onAdd twice for the same batch",
		find: `      if (obs.onAdd !== void 0) {
        const eids = this._addBuckets.get(obs.cid);
        if (eids !== void 0 && eids.length > 0) this._fireEach(obs, obs.onAdd, eids, "add");
      }`,
		to: `      if (obs.onAdd !== void 0) {
        const eids = this._addBuckets.get(obs.cid);
        if (eids !== void 0 && eids.length > 0) this._fireEach(obs, obs.onAdd, eids, "add");
        if (eids !== void 0 && eids.length > 0) this._fireEach(obs, obs.onAdd, eids, "add");
      }`
	},

	// ── the change detection ────────────────────────────────────────────────
	{
		id: "onset-entity-never-fires",
		what: "the per-entity onSet drain returns before it calls anything",
		find: `    if (n === 0 && m === 0) return;
    const fn = obs.onSetEntity;`,
		to: `    if (n >= 0 && m >= 0) return;
    const fn = obs.onSetEntity;`
	},
	{
		// The per-entity onSet must skip a disabled entity, so that it matches the
		// grain of the archetype path, whose row sweep stops at the enabled rows. This
		// mutant drops that filter. Nothing outside `changeCheck` compares the set of
		// the reported entities with an exact expected set, so nothing else sees it.
		id: "onset-entity-reports-disabled",
		what: "the per-entity onSet reports a disabled entity, which a default query hides",
		find: `    return row >= 0 && row < arch.enabledCount && arch.mask.has(cid);`,
		to: `    return row >= 0 && arch.mask.has(cid);`
	},
	{
		// `cols.mut(def)` must set the tick for the change at the moment of the call,
		// and it must do that even when no write follows. `ageTick` in the harness uses
		// `cols.mut`, which resolves to `columnGroupMut` below. Therefore this mutant
		// makes `changed(Age)` and the `onSet` observer on `Age` report nothing at all.
		//
		// The first version of this mutant removed the same line from `ctx.ref`, and it
		// escaped: the harness writes `Age` through `forEachColumns` alone, so `ctx.ref` was
		// a path that no case reached. The escape was correct, and the lesson is the one
		// that `README.md` records about a mutant that goes stale, a mutant must name
		// the code that the harness runs.
		id: "changed-tick-not-set-by-mut",
		what: "the mutable column group does not set the change tick",
		find: `    this.changedTick[cid] = tick;
    return this._mutGroupCache[cid];`,
		to: `    return this._mutGroupCache[cid];`
	},
	{
		// The opposite fault: the layer reports every archetype at every tick. Each
		// check that asks "did the ECS report the change" passes. The idle tail is the
		// only thing that asks the other question, so this mutant is the proof that the
		// tail earns its place in the harness.
		id: "changed-arch-reports-everything",
		what: "the archetype-granular onSet ignores its baseline and reports every archetype",
		find: `      if (arch.length > 0 && arch.changedTick[cid] > baseline) cb(arch);`,
		to: `      if (arch.length > 0) cb(arch);`
	},

	// ── the row tick plane ──────────────────────────────────────────────────
	// `redexMaintain` records each touched agent into `Seen` through `cols.ticksMut`
	// in a chunk loop, and the `onSet` observer on `Seen` reads the scan of the
	// plane alone. Refer to `changeCheck`.
	{
		// A chunk loop that takes the tick column asks the drain to scan. Without
		// the request the stores land in the plane and nothing reads them.
		id: "note-scan-does-nothing",
		what: "cols.ticksMut makes no scan request, so a row record in a chunk loop is lost",
		find: `  noteScan(cid) {
    const meta = this._componentMetas[cid];
    if (meta.rowTicks) meta.scanTick = this.changeTick;
  }`,
		to: `  noteScan(cid) {
  }`
	},
	{
		// The scan must read the plane. One that reports every row of a stamped
		// archetype reports the agents a rewrite left alone.
		id: "scan-ignores-the-row-tick",
		what: "the scan reports every enabled row of a stamped archetype",
		find: `          for (let r = 0; r < n; r++) if (t[r] > since) res.scanned.push(eids[r]);`,
		to: `          for (let r = 0; r < n; r++) res.scanned.push(eids[r]);`
	},
	{
		// `redexMaintain` stamps a row and then moves it, through the deferred add
		// or remove of `Redex`, in the same phase. The tick must travel with the row.
		id: "transition-drops-the-row-tick",
		what: "a transition zeroes the row tick instead of carrying it",
		find: `      bufs[i][to] = st !== void 0 ? st[from] : 0;`,
		to: `      bufs[i][to] = 0;`
	},
	// A fifth mutant, the template append that keeps a stale tick in a freed
	// slot, escaped: every agent the net spawns is also touched in the same
	// tick, so the stale tick changes nothing here. `row_ticks.test.ts` holds
	// that case, with a host spawn into the slot a despawn freed.

	// ── the sparse row grain ────────────────────────────────────────────────
	// `redexMaintain` writes `Watch.hits` through the mutable sparse cursor for
	// a member that stays, and the `onSet` observer on `Watch` must report
	// exactly those. Refer to `changeCheck`.
	{
		id: "sparse-cursor-at-does-not-stamp",
		what: "the mutable sparse cursor does not stamp the row tick on at()",
		find: `    if (t !== null) {
      t[index] = now;
      plane.changedTick = now;
    }
    return this;`,
		to: `    return this;`
	},
	{
		id: "sparse-drain-gate-never-opens",
		what: "the sparse drain treats every component as idle",
		find: `    if (st.changedTick <= since) return out;`,
		to: `    return out;`
	},

	// ── the partition of the enabled and the disabled rows ──────────────────
	{
		id: "disable-row-keeps-enabled-count",
		what: "disableRow moves the row but does not shrink the enabled region",
		find: `      entityRows[getEntityIndex(eids[lastEnabled])] = lastEnabled;
    }
    this.enabledCount = lastEnabled;
  }`,
		to: `      entityRows[getEntityIndex(eids[lastEnabled])] = lastEnabled;
    }
  }`
	},
	{
		id: "toggle-fans-the-wrong-way",
		what: "a net toggle fans onEnable where it must fan onDisable, and the reverse",
		find: `    arch.mask.forEach(nowDisabled ? this._collectDisableBit : this._collectEnableBit);`,
		to: `    arch.mask.forEach(nowDisabled ? this._collectEnableBit : this._collectDisableBit);`
	},

	// ── a dead key in the reverse index ─────────────────────────────────────
	{
		// `README.md` named this gap before this pass, and it also named the shape of
		// the mutant that would show whether the gap was reachable. Under `"clear"` the
		// death of a target must delete the key of that target from the reverse index.
		// This mutant clears the forward link and leaves the reverse key, under a key
		// that names a dead entity.
		//
		// `assertSelfConsistent` asks `sourcesOf` for the live agents alone, and
		// `pairsOf` reads the forward store. Therefore neither of them can see this.
		// The cohort of the recently dead agents is what sees it.
		//
		// `_forward` exists on the store of a multi relation and not on the store of an
		// exclusive one, so the test below selects the exclusive ports of the net.
		id: "clear-leaves-dead-reverse-key",
		what: 'the "clear" policy clears the forward link and leaves the reverse key of the dead target',
		find: `    const set = this._reverse.drop(tgt);
    if (set.size === 1) {`,
		to: `    const set = this._forward !== void 0 ? this._reverse.drop(tgt) : this._reverse.of(tgt);
    if (set.size === 1) {`
	},

	// ── the walk over a deep chain ──────────────────────────────────────────
	{
		// `InEpoch` is one level deep, so it cannot see this. The chain of records is
		// hundreds of levels deep, and `_assertRecordChain` compares the count of the
		// walk at `maxDepth` 1 and 2 with the model.
		id: "hierarchy-ignores-maxdepth",
		what: "a hierarchy walk keeps the entities that are deeper than maxDepth",
		find: `const size = d > maxDepth ? 0 : starts[d];`,
		to: `const size = starts[d];
      maxDepth = Infinity;`
	},

	// ── the events, and the host write seam ─────────────────────────────────
	{
		id: "events-that-stay-in-their-channel",
		what: "an event channel keeps the rows that each reader has had",
		find: `before.cut(0);
    this._before = this._now;`,
		to: `this._before = this._now;`
	},
	// ── the probes of the API surface ───────────────────────────────────────
	{
		// The mutant that escaped the first time. `README.md` holds the lesson: a
		// pattern that matches is not the same as a pattern that names code which the
		// harness runs. The first version removed this line, and no case reached
		// `ctx.ref`. Therefore the mutant survived. The probe for the cursors and the
		// refs reaches the line now. It writes through `ctx.ref`, and it then reads
		// `changed()`.
		id: "changed-tick-not-set-by-ref",
		what: "ctx.ref does not stamp the change tick",
		find: `    arch.changedTick[def.id] = this._store.changeTick;
    if (this._store.anyDirtyTracked) this._store.noteSet(def.id, arch, row, entityId);
    const ref = createRef(arch.accessorColumns[def.id], row);`,
		to: `    if (this._store.anyDirtyTracked) this._store.noteSet(def.id, arch, row, entityId);
    const ref = createRef(arch.accessorColumns[def.id], row);`
	},
	{
		// `relations.remove(src, R)` with no target must remove each target of that
		// source. The simulation never calls the explicit unlink. A port is an exclusive
		// relation, and a rewrite replaces its target. Therefore the probe for the
		// removal of a relation is the only layer that sees this fault.
		id: "relation-remove-ignores-the-all-form",
		what: "relations.remove without a target argument removes nothing",
		find: `    rs.unlink(src, tgt);`,
		to: `    if (tgt !== void 0) rs.unlink(src, tgt);`
	},
	{
		id: "host-seam-drops-set-field",
		what: "the apply dispatch of the write seam ignores a set_field command",
		find: `      ctx.setField(cmd.eid, cmd.def, cmd.field, cmd.value);
      return void 0;
    case "disable":`,
		to: `      return void 0;
    case "disable":`
	},
	{
		// Layer 8 does a round trip that must succeed, so the bytes that it gives to
		// `restore` always carry the version of this build. Therefore no simulation
		// reaches the version guard, and the probe for the restore of the whole world
		// is the only layer that sees this fault.
		id: "restore-accepts-any-version",
		what: "a restore of a world does not check the version of the snapshot",
		find: `if (version !== ECS_SNAPSHOT_VERSION &&`,
		to: `if (false &&`
	},
	{
		// The simulation removes one component at a time, through `ctx.commands` and
		// through the write seam. Therefore the plural form has no cover in a net, and
		// the probe for the immediate component writes is the only layer that sees this.
		id: "remove-components-drops-all-but-the-first",
		what: "the plural remove detaches the first component only",
		find: `    this._store.removeComponents(entityId, defs);`,
		to: `    this._store.removeComponents(entityId, defs.slice(0, 1));`
	},
	{
		// `ctx.removeRelation` is the route of a system. `surface.mjs` covers the host
		// route, `ecs.relations.remove`, which is a different method. This mutant drops
		// the target argument, so the call removes every target and not the one that the
		// caller named. The `Produced` set of the provenance layer is compared element
		// by element, so the model sees it.
		id: "ctx-remove-relation-drops-the-target",
		what: "ctx.removeRelation removes every target instead of the named one",
		find: 'this._store.requireRelations("ctx.removeRelation").removeRelation(src, def, tgt);',
		to: 'this._store.requireRelations("ctx.removeRelation").removeRelation(src, def);'
	},
	{
		// `ctx.hasRelation` asks whether the source holds any target. The driver reads it
		// on both sides of the explicit unlink, and the model gives the number of the
		// targets that are left. Therefore a call that always agrees fails when the
		// unlink took the last target.
		id: "ctx-has-relation-always-true",
		what: "ctx.hasRelation reports a target for every source",
		find: `  hasRelation(src, def) {
    return this._store.requireRelations("ctx.hasRelation").hasRelation(src, def);
  }`,
		to: `  hasRelation(src, def) {
    return true;
  }`
	},
	{
		// `ctx.markChanged` puts a row into the list for the per-entity `onSet`
		// observer. A call that does nothing loses each mark, and the set with the
		// granularity of an entity is exact in both directions.
		id: "mark-changed-does-nothing",
		what: "ctx.markChanged records no row",
		find: `  markChanged(entityId, def) {
    this._store.noteSetEntity(def, entityId);
  }`,
		to: `  markChanged(entityId, def) {
  }`
	},
	{
		// `andRelation` narrows the rows by the backing sparse id of the relation.
		// Without that term the query gives every agent, and the answer then holds the
		// ERA and the ROOT, which have no port 1.
		id: "with-relation-does-not-narrow",
		what: "andRelation keeps every row instead of the sources of that relation",
		find: `    const sid = this._resolver.relationBackingSparseId(def, "query.andRelation");
    const result = this._deriveRelation(
      appendSparse(this.terms.sparseIncludes, sid),`,
		to: `    const sid = this._resolver.relationBackingSparseId(def, "query.andRelation");
    const result = this._deriveRelation(
      this.terms.sparseIncludes,`
	},
	{
		// The fetch of an optional column must give the column when the archetype holds
		// it. A fetch that always reports "absent" makes each span look like a `Fresh`
		// span, and the layer for the query verbs compares both spans with the model.
		id: "optional-column-always-absent",
		what: "getOptionalColumnRead reports every optional column as absent",
		find: `    const offset = this.colOffset[cid];
    if (offset === void 0) return void 0;`,
		to: `    const offset = this.colOffset[cid];
    if (true) return void 0;`
	},
	{
		// `some` must stop at the archetype that the predicate accepts. This
		// mutant keeps the return value correct and walks to the end, so only the count
		// of the archetypes that the callback saw can find it. The mutant replaces the
		// whole method, because the early-out has one form for a development build and
		// another for a production build, and a mutant must fire in both.
		id: "for-each-until-does-not-stop",
		what: "query.some visits every archetype and does not stop early",
		find: `  some(cb) {
    const all = this.includesDisabled;`,
		to: `  some(cb) {
    if (true) {
      let hit = false;
      this.forEachArchetype((arch) => {
        if (cb(arch)) hit = true;
      });
      return hit;
    }
    const all = this.includesDisabled;`
	},
	{
		// `or` must accept an archetype that one operand accepts. This mutant makes it
		// require every operand. The harness runs `or(and(Age, Touch), Redex)` inside
		// a `where`. The mutant narrows the result to the aged agents of an active
		// pair. The model holds every aged agent.
		id: "or-matches-like-and",
		what: "or requires every operand instead of one",
		find: `function or(...terms) {
  const parts = terms.map((e) => exprMatcher(e, "or"));
  const name = \`or(\${terms.map(exprName).join(", ")})\`;
  return {
    name,
    matches(mask) {
      for (let i = 0; i < parts.length; i++) {
        if (parts[i](mask)) return true;
      }
      return false;
    }
  };
}`,
		to: `function or(...terms) {
  const parts = terms.map((e) => exprMatcher(e, "or"));
  const name = \`or(\${terms.map(exprName).join(", ")})\`;
  return {
    name,
    matches(mask) {
      for (let i = 0; i < parts.length; i++) {
        if (!parts[i](mask)) return false;
      }
      return true;
    }
  };
}`
	},
	{
		// `where` caches on the identity of the term. This mutant keys the cache on
		// the cache itself. Every term of one parent query then shares one entry, and
		// the first term wins. The harness builds three `where` queries over one
		// parent, and the complement is the one whose set changes.
		id: "where-cache-ignores-the-term",
		what: "the where cache returns another term's archetype list",
		find: `  where(term) {
    const cached = this._derivedWhere?.get(term);`,
		to: `  where(term) {
    term = this._firstTerm ??= term;
    const cached = this._derivedWhere?.get(term);`
	},
	{
		// The row grain reads one component's tick plane. This mutant gives the first
		// plane of the archetype instead, which is `Touch`. `Touch` also carries the
		// rows that `ctx.markChanged` recorded, and `Mix` does not. So the reported
		// set grows by the marks of the tick.
		id: "ticksread-wrong-component-plane",
		what: "cols.ticksRead returns the tick plane of another component",
		find: `  ticksRead(def) {
    const arch = this._arch;
    const cid = def.id;
    const t = arch.rowTicks[cid];`,
		to: `  ticksRead(def) {
    const arch = this._arch;
    const cid = def.id;
    const t = arch.rowTicks.find((p) => p !== void 0);`
	},
	{
		// `cols.since` is the change tick of the previous run of the system. This
		// mutant makes it the tick of this pass. No row is then above it, and the row
		// grain reports nothing.
		id: "chunk-since-is-the-current-tick",
		what: "forEachColumns sets cols.since to the tick of this pass, so no row reports",
		find: `    view.since = this._resolver.getLastRunTick();`,
		to: `    view.since = this._resolver.getChangeTick();`
	},
	{
		// The same fault on the `changed()` path. It also silences the filter on the
		// archetype, so `changed(def).forEachColumns` visits nothing.
		id: "changed-chunk-since-is-the-current-tick",
		what: "changed().forEachColumns sets cols.since to the tick of this pass",
		find: `    view.since = q.lastRunTick();`,
		to: `    view.since = q.changeTick();`
	},
	{
		// `addPhase` must order the new phase against the phases it names. Declaration
		// order breaks a tie, and every built-in is declared first. So a phase that
		// lost its `before` falls to the tail of its loop. The census that must run
		// before UPDATE then reads the count after the rewrites.
		id: "addphase-drops-before",
		what: "addPhase ignores the before targets",
		find: "    node.before.push(...before);",
		to: "    void before;",
		by: "frames:order"
	},
	{
		// The other half. The census after UPDATE is declared before the census
		// before UPDATE. With its `after` dropped, its `before` alone puts it ahead
		// of UPDATE. It then reads the count at the start of the tick.
		id: "addphase-drops-after",
		what: "addPhase ignores the after targets",
		find: "    node.after.push(...after);",
		to: "    void after;",
		by: "frames:order"
	},
	{
		// `ctx.sparseChanged` compares the sparse row tick with the previous run of
		// the system. This mutant compares it with the tick of this run, which no
		// stamp can pass, so every member reports unchanged.
		id: "sparse-changed-reads-the-wrong-tick",
		what: "ctx.sparseChanged compares the sparse row tick with the wrong tick",
		find: `    return this._store.sparseTickOf(def, entityId) > this.lastRunTick;`,
		to: `    return this._store.sparseTickOf(def, entityId) > this._store.changeTick;`
	},
	// ── the mutants for the probes of the API surface ───────────────────────
	// The battery reaches these through its last case. The report of the
	// oracle-surface agent gives the find and the replace text of each one. Five of
	// them name a guard that a production build removes, and `devOnly` marks those.
	// The mutation is inert there, so a skip is the honest result.
	{
		id: "assert-template-accepts-anything",
		what: "assertTemplate accepts every value, so a bundle reaches the store as a template",
		devOnly: true,
		find: `typeof value.archetypeId === "number"`,
		to: `true`
	},
	{
		id: "template-array-guard-never-fires",
		what: "the pre-0.5 array shape reaches the store instead of a named refusal",
		devOnly: true,
		find: `if (DEV && items.length === 1 && Array.isArray(items[0])) {`,
		to: `if (false) {`
	},
	{
		id: "restore-error-carries-another-category",
		what: "ECSRestoreError carries another category",
		find: `super("SNAPSHOT_RESTORE_FAILED" /* SNAPSHOT_RESTORE_FAILED */, message);`,
		to: `super("DETERMINISM_DISABLED" /* DETERMINISM_DISABLED */, message);`
	},
	{
		id: "restore-error-keeps-the-base-name",
		what: "ECSRestoreError keeps the name of its base class",
		find: `    this.name = "ECSRestoreError";`,
		to: `    this.name = "ECSError";`
	},
	{
		id: "archetype-term-guard-never-fires",
		what: "a reader of the dense list answers a query that carries an archetype term",
		devOnly: true,
		find: `    if (terms.length === 0) return;`,
		to: `    if (terms.length >= 0) return;`
	},
	{
		id: "dense-guard-ignores-a-sparse-term",
		what: "the dense-path guard ignores a sparse term",
		devOnly: true,
		// The bundle folds the condition onto one line. So the pattern names the
		// whole line, and not the first term of it.
		find: `    if (this.terms.sparseIncludes.length > 0 || this.terms.sparseExcludes.length > 0 ||`,
		to: `    if (this.terms.sparseIncludes.length > 99 || this.terms.sparseExcludes.length > 0 ||`
	},
	{
		id: "missing-plugin-slot-answers-undefined",
		what: "a slot for a plugin that is absent answers undefined",
		find: `throw pluginMissingError(plugin, ` + "`ecs.${plugin}.${key}`" + `);`,
		to: `return undefined;`
	},
	{
		id: "a-full-command-ring-stays-silent",
		what: "a drain says nothing about the commands that a full ring dropped",
		devOnly: true,
		find: `if (DEV) reportLostCommands(view, ringOff);`,
		to: ``
	},
	{
		id: "a-lost-command-fails-every-update",
		what: "a drain that reports lost commands keeps the flag, so every later update fails",
		devOnly: true,
		find: `  view.setUint32(ringOff + COMMAND_RING_HEADER_OFFSETS.overflow_flag, 0, true);
  throw new CommandRingError(`,
		to: `  throw new CommandRingError(`
	},
	{
		id: "a-failed-install-ends-nothing",
		what: "a plugin that can't install leaves the holds of the others",
		find: `          world.dispose();
        } catch {
        }
        throw error;`,
		to: `        } catch {
        }
        throw error;`
	},
	{
		id: "an-expression-takes-a-sparse-component",
		what: "and(), or() and not() take a sparse component, which no archetype holds",
		devOnly: true,
		find: `if (DEV) assertDenseDef(e, op);`,
		to: `void 0;`
	},
	...[
		["targetOf", "void 0"],
		["targetsOf", "[]"],
		["ancestorsOf", "[src]"]
	].map(([call, nothing]) => ({
		id: `a-dead-id-reads-the-slot-${call.toLowerCase()}`,
		what: `${call} of a dead id gives the links of the entity that has its slot now`,
		find: `      if (DEV) throw entityNotAliveError("${call}", src);
      return ${nothing};`,
		to: ``
	})),
	{
		id: "a-second-plugin-of-one-name-installs",
		what: "a second plugin of one name installs",
		find: `if (installed.has(plugin.name)) throw pluginInstalledTwiceError(plugin.name);`,
		to: `if (false) throw pluginInstalledTwiceError(plugin.name);`
	},
	{
		id: "the-surface-guard-accepts-a-collision",
		what: "the surface guard accepts a facade that overwrites a member of the world",
		devOnly: true,
		find: `    if (key in world) {`,
		to: `    if (false) {`
	},
	{
		id: "a-foreign-phase-handle-is-accepted",
		what: "a phase handle from another world is accepted",
		find: `    if (node.owner !== this) {`,
		to: `    if (false) {`
	},
	{
		id: "a-before-edge-points-the-wrong-way",
		what: "a before edge between two phases points the wrong way",
		find: "for (const target of node.before) earlier.get(this._resolvePhase(target))?.push(node);",
		to: "for (const target of node.before) { const other = this._resolvePhase(target); if (earlier.has(other)) earlier.get(node).push(other); }",
		by: "frames:order"
	},
	{
		id: "the-seam-ignores-the-phase-the-caller-named",
		what: "the host write seam drains at its default phases and not at the one the caller named",
		find: "...opts?.schedules ?? [",
		to: "...["
	},
	{
		id: "the-rebuild-ignores-every-archetype-term",
		what: "the rebuild of a query keeps every archetype that the mask picked",
		find: `if (!terms[t].matches(arch.mask)) continue outer;`,
		to: `if (false) continue outer;`
	},
	{
		id: "not-matches-where-it-must-refuse",
		what: "not accepts an archetype that one operand accepts",
		find: `        if (parts[i](mask)) return false;`,
		to: `        if (parts[i](mask)) return true;`
	},
	{
		id: "a-derive-drops-the-archetype-terms",
		what: "a derive of a query drops the archetype terms",
		find: `    archetypeTerms: patch.archetypeTerms ?? base.archetypeTerms`,
		to: `    archetypeTerms: base.archetypeTerms`
	},
	// ── the layout of the memory ────────────────────────────────────────────
	// The battery reaches these through its `memory` case. Each other case runs at
	// a store base of 0 and under the default cap. Neither mutant below changes
	// anything there.
	{
		// A column view starts at `storeBase + relOff`. A view that drops the base
		// reads and writes the bytes of another region of the backing. At a base of
		// 0 the mutation is inert, which is why the battery needs the memory case.
		id: "a-reader-ignores-the-store-base",
		what: "a column view ignores the store base and addresses the start of the backing",
		find: `function createView(buffer, storeBase, typeTag, relOff, rowCapacity) {
  const byteOff = storeBase + relOff;`,
		to: `function createView(buffer, storeBase, typeTag, relOff, rowCapacity) {
  const byteOff = relOff;`
	},
	{
		// The refusal at the cap must name the world that it refused. Without the
		// count of the live entities the message says only that a number of bytes was
		// too large. The caller then cannot tell a budget that is too small from
		// growth that ran away.
		id: "the-cap-refusal-names-no-live-count",
		what: "the refusal at the byte ceiling does not name the live entities of the world",
		find: `      intent = \` Declared \${ctx.intentLabel}. The ECS holds \${live} live entities\${declared}.\`;`,
		to: `      intent = \` Declared \${ctx.intentLabel}.\`;`
	},
	// ── the fixed buffer and the pool ───────────────────────────────────────
	// The battery reaches the first two through its `memory` case, and the last
	// two through its `workers` case.
	{
		// A fixed buffer is born at the ceiling and it never grows. The store
		// relocates a column to the tail inside that buffer. It reads the tail from
		// the header capacity, because `reservedAtCap` says the byte length is the
		// cap. This mutant makes the buffer grow instead. The byte length is then the
		// current need, and the tail lies outside it.
		id: "the-fixed-allocator-grows",
		what: "the fixed allocator grows its buffer instead of reserving the whole cap",
		find: `      create: (_byteLength, maxByteLength) => new SharedArrayBuffer(maxByteLength),`,
		to: `      create: (byteLength, maxByteLength) => new SharedArrayBuffer(byteLength, { maxByteLength }),`
	},
	{
		// The ceiling is a hard ceiling. This mutant applies it at twice the value
		// the caller declared. A request that must be refused then reaches the
		// allocator's own grow. The fault it gives carries no `ECS_ERROR` code.
		id: "the-cap-check-lets-a-grow-through",
		what: "the byte ceiling is applied at twice the value the caller declared",
		find: `    if (bytes > maxBytes) {`,
		to: `    if (bytes > maxBytes * 2) {`
	},
	{
		// A worker reads the enabled row count of each archetype out of its
		// descriptor. It takes its own share of that count. A count that is one short
		// leaves the last enabled row of every archetype to no worker. That agent
		// never ages. Nothing outside a worker or a compute backend reads the
		// descriptor. So this is inert in each other case of the battery.
		id: "the-pool-skips-the-last-row-of-a-partition",
		what: "the published enabled row count is one short, so no worker owns the last row",
		find: `        a.hasColumns ? a.enabledCount : 0,`,
		to: `        a.hasColumns ? Math.max(0, a.enabledCount - 1) : 0,`
	},
	{
		// The join stamps what the pass wrote, because a worker writes columns and
		// makes no record. Without the stamp the archetype carries no change tick,
		// and a `changed()` query over the written component goes quiet.
		id: "the-pool-does-not-stamp-what-it-wrote",
		what: "the join of the pool leaves the archetype change tick of the written columns alone",
		find: `    this.changedTick[cid] = tick;
    const ticks = this.rowTicks[cid];
    if (ticks !== void 0) ticks.fill(tick, 0, count);`,
		to: `    const ticks = this.rowTicks[cid];
    if (ticks !== void 0) ticks.fill(tick, 0, count);`
	},
	{
		// The workers claim chunks of the enabled rows. The chunks cover each row one
		// time. With this mutant, no worker does the last row of a chunk.
		//
		// `worker-entry.mjs` is what makes this reachable. It starts the loop from
		// the bundle the host loaded, where `src/worker.ts` starts it from the
		// sources of the tree.
		id: "split-end-short-by-one",
		by: "pools:uneven",
		what: "each chunk ends one row early, so a row at the end of each chunk is skipped",
		find: `runRows(kernel, bound[b], row - first, end)`,
		to: `runRows(kernel, bound[b], row - first, end - 1)`
	},
	{
		// The other direction. Two chunks share a row, so a worker does it two times.
		id: "split-begin-overlaps",
		by: "pools:uneven",
		what: "a claim moves the next row one row less than its chunk, so a row is done two times",
		find: `let row = Atomics.add(ctl, CTL_NEXT_ROW, chunk);`,
		to: `let row = Atomics.add(ctl, CTL_NEXT_ROW, Math.max(1, chunk - 1));`
	},
	{
		// The tail alone. Each chunk but the last one is correct.
		id: "split-last-worker-stops-short",
		by: "pools:uneven",
		what: "the last chunk stops one row short of the tail",
		find: `const stop = Math.min(total, row + chunk);`,
		to: `const stop = Math.min(total - 1, row + chunk);`
	},
	// ── the storage seam ─────────────────────────────────────────────────────
	{
		// Each rewrite destroys two agents through the deferred flush, and both hold
		// a record in `Kin`. The size check at each tick sees the first one left.
		id: "flush-skips-the-storage-purge",
		what: "the destroy flush never calls a plugin store's purge",
		find: `      if (hasPurgers) this._purgeStorages(eid);`,
		to: `      void hasPurgers;`
	},
	{
		// The net destroys through the flush alone, so the immediate despawn has no
		// cover there. The probe of the storage seam despawns at once.
		id: "immediate-destroy-skips-the-storage-purge",
		what: "the immediate despawn never calls a plugin store's purge",
		find: `    if (this._purgers.length > 0) this._purgeStorages(id);`,
		to: `    void 0;`
	},
	{
		// `Kin` registers before `Pair`, so the first store keeps its purge and the
		// second loses it. `Pair` then keeps the records of the pairs a rewrite took.
		// Both destroy paths share the loop, so this reaches the flush and the
		// immediate despawn alike.
		id: "the-purge-reaches-the-first-store-alone",
		what: "a destroy purges the first plugin store and no other",
		find: `    for (let p = 0; p < purgers.length; p++) purgers[p].purge(id);`,
		to: `    for (let p = 0; p < Math.min(1, purgers.length); p++) purgers[p].purge(id);`
	},
	{
		id: "register-storage-forgets-the-purge",
		what: "registerStorage keeps the store but never lists its purge",
		find: `    if (provider.purge !== void 0) this._purgers.push(provider);`,
		to: `    if (false) this._purgers.push(provider);`
	},
	{
		// The snapshot layer writes one value into `Kin` and requires the digest to
		// move for it.
		id: "the-digest-skips-the-plugin-stores",
		what: "stateHash never folds a plugin store",
		find: `      provider.hash(fold);`,
		to: `      void fold;`
	},
	{
		// Each store in the net folds its size, so the words it folds move the digest
		// with no header. A store that folds no word is in the probe alone.
		id: "the-digest-drops-the-store-position",
		what: "stateHash folds each plugin store's words with no position before them",
		find: `      h = mixWord(h, s);
      provider.hash(fold);`,
		to: `      provider.hash(fold);`
	},
	{
		id: "the-restore-skips-the-plugin-stores",
		what: "a restore never hands a plugin store its section",
		find: `      storageSections[i].provider.restore(storageSections[i].bytes);`,
		to: `      void storageSections;`
	},
	{
		// The layer 8 round trip restores into the world that made the bytes, so the
		// names always match there. The probe restores into a world with another
		// store of the same width, which only the name tells apart.
		id: "the-restore-ignores-the-store-names",
		what: "a restore matches the storage sections by count alone",
		find: "      same = entries[i].name === wellFormed(live[i].name);",
		to: "      void live;"
	},
	{
		id: "the-restore-skips-a-store-validate",
		what: "a restore never lets a store refuse its own section",
		find: `          provider.validate(entries[i].bytes);`,
		to: `          void entries;`
	},
	{
		// A store that restores before the dense mount reads the world as it was
		// before the restore. The probe's store asks for an entity that died after
		// the capture.
		id: "the-restore-mounts-the-stores-first",
		what: "a restore hands each store its section before it mounts the world",
		find: `    const storageSections = this._matchStorageSections(sections.storage);`,
		to: `    const storageSections = this._matchStorageSections(sections.storage);
    for (const s of storageSections) s.provider.restore(s.bytes);`
	},
	{
		id: "a-store-refusal-escapes-as-a-plain-error",
		what: "a store's own refusal leaves restore as the store's error, not an ECSRestoreError",
		find: `          if (err instanceof ECSRestoreError) throw err;`,
		to: `          throw err;`
	},
	{
		id: "the-restore-refuses-the-legacy-frame",
		what: "a restore refuses a frame of version 1",
		find: ` && version !== LEGACY_ECS_SNAPSHOT_VERSION) {`,
		to: `) {`
	},
	{
		// Skips the store, so the match sees none of it. Only the explicit
		// refusal names a store with no capture.
		id: "the-restore-keeps-a-store-with-no-capture",
		what: "a restore passes over a store with no capture and leaves its data",
		find: `      if (storages[i].capture === void 0) {`,
		to: `      if (storages[i].capture === void 0) {
        continue;`
	},
	{
		id: "a-second-store-of-one-name-registers",
		what: "registerStorage takes a second store of one name",
		find: `      if (this._storages[i].name === name) {`,
		to: `      if (false) {`
	},
	{
		id: "a-half-store-registers",
		what: "registerStorage takes a store with capture and no restore",
		find: `    if (provider.capture === void 0 !== (provider.restore === void 0)) {`,
		to: `    if (false) {`
	},
	// ── the access domains ──────────────────────────────────────────────────
	// Each one names a check that a development build alone runs, so each carries
	// `devOnly`. A production build compiles the check out, and the probe reads
	// there that the access went through.
	{
		// `net-aos` declares its two domains in `domainWrites` alone and reads
		// `Kin`, so the net throws first. That is an engine error: the fault is
		// fatal, and the probe of the storage seam is the layer that names it.
		id: "a-domain-write-implies-no-read",
		what: "a domain in domainWrites does not grant its read",
		devOnly: true,
		find: `      domainReads.add(domainW[i]);`,
		to: `      void 0;`
	},
	{
		id: "a-domain-write-checks-the-read-set",
		what: "a domain write passes where the system declared the read alone",
		devOnly: true,
		find: `    if (this._activeSets.domainWrites.has(domain)) return;`,
		to: `    if (this._activeSets.domainReads.has(domain)) return;`
	},
	{
		id: "a-domain-read-is-never-refused",
		what: "a domain read passes in a system that declared nothing",
		devOnly: true,
		find: `    if (this._activeSets.domainReads.has(domain)) return;`,
		to: `    return;`
	},
	{
		id: "a-run-condition-drops-its-domain-reads",
		what: "a run condition's domainReads authorise nothing",
		devOnly: true,
		find: `    for (let i = 0; i < cond.domainReads.length; i++) domainReads.add(cond.domainReads[i]);`,
		to: `    void cond;`
	},
	{
		id: "a-combinator-drops-domain-reads",
		what: "runIfAll carries no domainReads of its operands",
		devOnly: true,
		find: `    if (c.domainReads) domainReads.push(...c.domainReads);`,
		to: `    void c;`
	},
	{
		id: "registration-drops-the-domain-reads",
		what: "a system's domainReads never reach its descriptor",
		devOnly: true,
		find: `    domainReads: config.domainReads,`,
		to: `    domainReads: void 0,`
	},
	{
		id: "the-domain-read-never-asks-the-checker",
		what: "AccessDomain.assertRead never calls the access checker",
		devOnly: true,
		find: `      if (DEV) accessCheck.assertDomainRead(domain);`,
		to: `      if (false) accessCheck.assertDomainRead(domain);`
	},
	{
		id: "the-rollback-keeps-the-rows",
		what: "a rollback leaves the rows of each archetype as the failed frame left them",
		first: "transact",
		find: `      for (let i = 0; i < live2.length; i++) live2[i].loadRows(void 0);
      const moved = host.shrinkColumns(this._rowCapacities);
      for (let i = 0; i < archCount; i++) live2[i].loadRows(this._rows[i]);`,
		to: `      const moved = false;
      for (let i = archCount; i < live2.length; i++) live2[i].loadRows(void 0);`
	},
	{
		id: "the-rollback-keeps-a-new-archetype-full",
		what: "a rollback leaves the rows in an archetype that the failed frame made",
		first: "transact",
		find: `      for (let i = 0; i < live2.length; i++) live2[i].loadRows(void 0);
      const moved = host.shrinkColumns(this._rowCapacities);
      for (let i = 0; i < archCount; i++) live2[i].loadRows(this._rows[i]);`,
		to: `      const moved = false;
      for (let i = 0; i < archCount; i++) live2[i].loadRows(this._rows[i]);`
	},
	{
		id: "the-rollback-drops-the-archetype-ticks",
		what: "a rollback leaves the change tick of each column as the failed frame set it",
		first: "transact",
		find: `      this.changedTick[this.columnIds[i]] = save.ticks[i];`,
		to: `      void save.ticks[i];`
	},
	{
		id: "the-rollback-keeps-the-generations",
		what: "a rollback leaves the generations of the destroyed entities",
		first: "transact",
		find: `      putPrefix(host.generations(), this._generations, highWater);`,
		to: `      void this._generations;`
	},
	{
		id: "the-rollback-keeps-the-free-list",
		what: "a rollback leaves the free list and the live count of the failed frame",
		first: "transact",
		find: `      allocator.restoreHostState(free, aliveCount);`,
		to: `      void free;`
	},
	{
		id: "the-rollback-keeps-the-sparse-members",
		what: "a rollback leaves the sparse stores as the failed frame left them",
		first: "transact",
		find: `        stores[i].loadMembers(i < sparseCount ? this._members[i] : void 0);`,
		to: `        void sparseCount;`
	},
	{
		id: "the-copy-of-a-column-is-never-renewed",
		what: "a transaction copies a column once, and rolls back to that old copy",
		first: "transact",
		find: `      if (stayed && save.ticks[i] === tick) continue;`,
		to: `      if (stayed) continue;`
	},
	{
		id: "a-hierarchy-keeps-its-order-after-a-link",
		what: "a hierarchy query keeps its order when a link of the relation changed",
		first: "queries",
		find: `kept.linkTick !== store.stateTick || `,
		to: ``
	},
	{
		id: "the-rollback-skips-the-reverse-index",
		what: "a rollback does not put back the reverse index of a relation",
		first: "transact",
		find: `    this._reverse.undo((tgt) => this._mark(tgt));`,
		to: `    void this._reverse;`
	},
	{
		id: "the-rollback-keeps-the-change-records",
		what: "a rollback leaves the deferred queues and the change records of the failed frame",
		first: "transact",
		find: `      scheduling();`,
		to: `      void scheduling;`
	},
	{
		id: "the-rollback-skips-the-hooks",
		what: "a rollback calls no onTransact hook",
		first: "transact",
		find: `      for (const put of hooks) attempt(put);`,
		to: `      void hooks;`
	},
	{
		id: "the-rollback-skips-the-plugin-stores",
		what: "a rollback leaves the stores of a plugin",
		first: "transact",
		find: `      for (const [storage, bytes] of storages) attempt(() => storage.restore(bytes));`,
		to: `      void storages;`
	},
	{
		id: "the-rollback-keeps-the-run-ticks",
		what: "a rollback leaves the last run tick of each system",
		first: "transact",
		find: `        this._lastRunTicks[i] = saved[i];`,
		to: `        void saved[i];`
	},
	{
		id: "the-rollback-keeps-the-observer-baseline",
		what: "a rollback leaves the tick that each onSet observer last read",
		first: "transact",
		find: `      for (const [entry, tick] of baselines) entry.lastSetTick = tick;`,
		to: `      void baselines;`
	},
	{
		id: "a-fault-keeps-the-observer-batches",
		what: "an observer that throws leaves its batch for the next round",
		first: "transact",
		find: `    this._clearBuckets(this._addBuckets);
    this._clearBuckets(this._remBuckets);`,
		to: `    if (this._fault === null) {
      this._clearBuckets(this._addBuckets);
      this._clearBuckets(this._remBuckets);
    }`
	},
	{
		id: "the-rollback-drops-the-host-commands",
		what: "a rollback does not return the drained host commands",
		first: "transact",
		find: `      for (const cmd of saved) this._pending.push(cmd);`,
		to: `      void saved;`
	},
	{
		id: "the-rollback-keeps-the-recorded-commands",
		what: "a rollback leaves the failed frame in the command log",
		first: "transact",
		find: `      recorded?.();`,
		to: `      void recorded;`
	},
	{
		id: "the-rollback-keeps-the-resources",
		what: "a rollback leaves the resources that the failed frame wrote",
		first: "transact",
		find: `      this._values.clear();
      for (const [key, value] of saved) this._values.set(key, value);`,
		to: `      void saved;`
	},
	{
		id: "transact-hides-the-error",
		what: "a transact that rolled back does not throw",
		first: "transact",
		find: `        if (failed.length === 0) throw err;`,
		to: `        if (failed.length === 0) return;`
	},
	{
		id: "the-rollback-loses-the-queued-events",
		what: "a rollback does not return the events that the host queued before the frame",
		first: "transact",
		find: `for (const putBack of channels) putBack();`,
		to: `void channels;`
	},
	{
		id: "the-rollback-never-clears-the-events",
		what: "an event that a rollback returned stays for the next frame as well",
		first: "transact",
		find: `putBack();
      this._listAll();`,
		to: `putBack();`
	},
	{
		id: "the-pool-hides-a-kernel-fault",
		what: "a kernel that throws in a worker does not fail the frame",
		first: "transact",
		find: `    if (failed !== 0) {
      throw new ECSError(
        "PARALLEL_KERNEL_FAILED"`,
		to: `    if (false) {
      throw new ECSError(
        "PARALLEL_KERNEL_FAILED"`
	},
	{
		id: "the-rollback-keeps-the-issued-indices",
		what: "a rollback leaves the high-water mark of the entity indices",
		first: "transact",
		find: `      allocator.setHighWater(highWater);`,
		to: `      void highWater;`
	},
	{
		id: "the-rollback-keeps-the-claimed-memory",
		what: "a rollback leaves the columns at the size that the failed frame gave them",
		first: "transact",
		find: `      const moved = host.shrinkColumns(this._rowCapacities);`,
		to: `      const moved = false;`
	},
	{
		id: "the-hash-folds-an-empty-archetype",
		what: "`stateHash` counts an archetype that holds no entity",
		first: "transact",
		find: `      if (arch.length === 0) continue;`,
		to: `      void 0;`
	},
	{
		id: "a-query-holds-archetypes-by-birth",
		what: "a query puts a new archetype behind the others, and not in canonical order",
		first: "histories",
		find: `insertCanonical(matched.archetypes, archetype);`,
		to: `matched.archetypes.push(archetype);`
	},
	{
		id: "the-hash-folds-the-archetype-id",
		what: "`stateHash` folds the id of an archetype, and not its components",
		first: "histories",
		find: `h = foldMask(h, arch.mask.words);`,
		to: `h = mixWord(h, arch.id);`
	},
	{
		id: "a-thrown-flush-keeps-its-commands",
		what: "a frame that throws leaves its commands for the next frame",
		first: "histories",
		find: `    this._dropHeard();
    this._deferred.abandon();`,
		to: "    this._dropHeard();"
	},
	{
		id: "a-thrown-host-command-drops-the-rest",
		what: "a host command that throws drops the ones behind it",
		first: "histories",
		find: `      if (this._next < batch.length) this._pending = batch.slice(this._next).concat(this._pending);`,
		to: `      void 0;`
	},
	{
		id: "a-load-keeps-the-host-queue",
		what: "a load leaves the queued host commands",
		first: "histories",
		find: `ecs.onRestore(() => queue.clear())`,
		to: `ecs.onRestore(() => void 0)`
	},
	{
		id: "a-load-loses-the-source-order",
		what: "a load gives the sources of a relation in id order",
		first: "histories",
		find: `      if (order !== null) rels[r].applySourceOrder(order.sources[r]);`,
		to: `      void 0;`
	},
	{
		id: "a-load-reaches-onset",
		what: "an onSet observer hears each row that a load wrote",
		first: "histories",
		find: `registry.skipTo(host.store.changeTick - 1)`,
		to: `void 0`
	},
	{
		id: "an-undo-of-a-cleared-spawn-despawns",
		what: "the undo of a spawn that never applied despawns entity 0",
		first: "histories",
		find: `    if (inverse === null) return;`,
		to: `    if (inverse === null) return this.forward.kind === "spawn" && world.apply({ kind: "despawn", eid: 0 });`
	},
	{
		id: "a-respawn-leaves-the-old-id",
		what: "the other steps of an entity keep its id from before the respawn",
		first: "histories",
		find: `        this._refs.bind(op.ref, id);`,
		to: `        if (op.ref.id === void 0) this._refs.bind(op.ref, id);`
	},
	{
		id: "an-edit-skips-the-flush",
		what: "an edit does not see the deferred commands of the edit before it",
		first: "histories",
		find: `          if (cmd.settled) world.settle();`,
		to: `          void 0;`
	},
	{
		id: "a-replay-misses-the-flush",
		what: "the recorder does not log the flush between two edits",
		first: "histories",
		find: `    if (this._store.hasPendingCommands) this.apply({ kind: "flush" });`,
		to: `    if (this._store.hasPendingCommands) this._ctx.flush();`
	},
	{
		id: "an-undo-of-a-set-keeps-the-new-value",
		what: "the undo of a set writes the value of the edit",
		first: "histories",
		find: `        return value === void 0 ? [] : [{ ...op, value }];`,
		to: `        return value === void 0 ? [] : [op];`
	},
	{
		id: "an-undo-of-a-redundant-disable-enables",
		what: "the undo of a disable enables an entity that was disabled before",
		first: "histories",
		find: `        return world.isDisabled(eid) ? [] : [{ kind: "enable", ref }];`,
		to: `        return [{ kind: "enable", ref }];`
	},
	{
		id: "an-undo-of-an-add-always-removes",
		what: "the undo of an add removes a component that was there before",
		first: "histories",
		find: `          values === void 0 ? { kind: "remove_component", ref, def }`,
		to: `          true ? { kind: "remove_component", ref, def }`
	},
	{
		id: "an-undone-despawn-loses-its-links",
		what: "the undo of a despawn does not link the entity again",
		first: "histories",
		find: `    return [...spawns, ...links, ...toggles];`,
		to: `    return [...spawns, ...toggles];`
	},
	{
		id: "an-undone-despawn-is-enabled",
		what: "the undo of a despawn loses the disabled state",
		first: "histories",
		find: `    return [...spawns, ...links, ...toggles];`,
		to: `    return [...spawns, ...links];`
	},
	{
		id: "an-undone-despawn-loses-its-children",
		what: "the undo of a despawn leaves out the entities that the cascade destroyed",
		first: "histories",
		find: `    const doomed = world.doomedWith(root);`,
		to: `    const doomed = [root];`
	},
	{
		id: "a-rounded-edit-stays-pending",
		what: "the pending value of an edit does not take the value that the field stored",
		first: "histories",
		find: `    if (this._shadow.get(key)?.step !== step) return;`,
		to: `    return;`
	},
	{
		id: "a-cleared-edit-stays-pending",
		what: "`queue.clear()` does not tell an edit that it was dropped",
		first: "histories",
		find: `if (cmd.kind === "edit") cmd.drop();`,
		to: `void 0;`
	},
	{
		id: "a-sparse-not-is-lost-on-a-dense-walk",
		what: "a query whose one sparse term is a `not` ignores that term",
		first: "queries",
		find: `    const hasExcl = sparseExcludes.length > 0;`,
		to: `    const hasExcl = false;`
	},
	{
		id: "a-run-of-a-sparse-not-keeps-disabled-rows",
		what: "`forEachIds` gives the disabled entities of a query with a sparse `not`",
		first: "queries",
		find: `      const n = includesDisabled ? arch.totalCount : arch.enabledCount;
      for (let r = 0; r < n; r++) {
        const id = eids[r];
        const idx = getEntityIndex(id);`,
		to: `      const n = arch.totalCount;
      for (let r = 0; r < n; r++) {
        const id = eids[r];
        const idx = getEntityIndex(id);`
	},
	{
		id: "a-run-drops-the-disabled-rows-it-owes",
		what: "`forEachIds` ignores `includeDisabled` when a sparse term drives it",
		first: "queries",
		find: `memoPartial = !includesDisabled && memoEnabled`,
		to: `memoPartial = memoEnabled`
	},
	{
		id: "a-run-of-two-sparse-terms-reads-one",
		what: "`forEachIds` tests the driver twice, and the second sparse term never",
		first: "queries",
		find: `stores[sparseIncludes[1 - d]]`,
		to: `stores[sparseIncludes[d]]`
	},
	{
		id: "a-run-picks-the-largest-store",
		what: "`forEachIds` drives from the largest store, so its order is not that of `forEachEntity`",
		first: "queries",
		find: `stores[sparseIncludes[i]].size < stores[sparseIncludes[d]].size`,
		to: `stores[sparseIncludes[i]].size > stores[sparseIncludes[d]].size`
	},
	{
		id: "a-second-run-starts-one-late",
		by: "queries:where",
		what: "`forEachIds` skips one entity between two runs of ids",
		first: "queries",
		find: `      const m = this._fillSparseRun(driver, driver, other, rest, filter, buf, buf.length, i);
      i = this._runNext;`,
		to: `      const m = this._fillSparseRun(driver, driver, other, rest, filter, buf, buf.length, i);
      i = this._runNext + 1;`
	},
	{
		id: "a-walk-from-the-archetypes-forgets-the-other-terms",
		what: "`forEachEntity` from the archetypes tests the first sparse term and no other",
		first: "queries",
		find: `if (rest !== null && !this._sparseTermsHold(rest, first, idx)) continue;`,
		to: ``
	},
	{
		id: "a-walk-from-the-archetypes-forgets-its-first-term",
		what: "`forEachEntity` from the archetypes never tests the first sparse term",
		first: "queries",
		find: `if (!first.has(idx)) continue;`,
		to: ``
	},
	{
		id: "a-run-from-the-archetypes-forgets-a-term",
		by: "queries:where",
		what: "`forEachIds` from the archetypes never tests the first sparse term",
		first: "queries",
		find: `this._fillSparseRun(run, first, first, rest,`,
		to: `this._fillSparseRun(run, first, null, rest,`
	},
	{
		id: "a-walk-starts-from-the-archetypes-without-the-bare-entities",
		by: "queries:where",
		what: "a query that finds entities with no dense component starts from the archetypes, which hold none of them",
		first: "queries",
		find: `    if (filter.admits(this._emptyArchetype())) return side;
`,
		to: ``
	},
	{
		id: "a-nested-run-shares-its-buffer",
		by: "queries:nested",
		what: "a `forEachIds` inside another one writes over the ids of the outer run",
		first: "queries",
		find: `return this._batchBufs[this._batchDepth++] ??= new Uint32Array(SPARSE_BATCH);`,
		to: `this._batchDepth++;
    return this._batchBufs[0] ??= new Uint32Array(SPARSE_BATCH);`
	},
	{
		id: "a-related-walk-ignores-or",
		what: "`forEachRelatedTo` ignores the `or` terms",
		first: "queries",
		find: `      if (!filter.admits(arch)) continue;`,
		to: `      const anyOf = filter._anyOf;
      filter._anyOf = null;
      const admitted = filter.admits(arch);
      filter._anyOf = anyOf;
      if (!admitted) continue;`
	},
	{
		id: "a-related-walk-keeps-disabled-rows",
		what: "`forEachRelatedTo` gives disabled entities to a default query",
		first: "queries",
		find: `        if (row !== UNASSIGNED && row >= arch.enabledCount) continue;`,
		to: `        void 0;`
	},
	{
		id: "a-hierarchy-band-has-no-order",
		what: "the entities of one depth come in the order of the walk, not by index",
		first: "queries",
		find: `    if (!rising) {`,
		to: `    if (false) {`
	},
	{
		id: "a-dead-parent-adds-a-level",
		what: "a hierarchy counts a parent that died, or the entity that took its slot",
		first: "queries",
		find: `if (this._host.isAlive(nextId)) parent = getEntityIndex(nextId);`,
		to: `parent = getEntityIndex(nextId);`
	},
	{
		id: "a-second-or-replaces-the-first",
		what: "`or(A, B)` keeps the last component alone",
		first: "queries",
		find: `const newAnyOf = this._anyOf ? this._anyOf.copy() : new BitSet();`,
		to: `const newAnyOf = new BitSet();`
	},
	{
		id: "a-later-term-drops-include-disabled",
		what: "a term after `includeDisabled` turns it off",
		first: "queries",
		find: `includesDisabled: patch.includesDisabled ?? base.includesDisabled`,
		to: `includesDisabled: patch.includesDisabled ?? false`
	},
	{
		id: "an-or-after-changed-is-lost",
		what: "`changed(A).or(B)` ignores the `or`",
		first: "queries",
		find: `return new _ChangedQuery(this._query.or(...comps), this._changedIds);`,
		to: `return new _ChangedQuery(this._query, this._changedIds);`
	},
	{
		id: "changed-reads-its-first-component-alone",
		what: "`changed(A, B)` reports the writes of `A` alone",
		first: "queries",
		find: `for (let i = 0; i < defs.length; i++) ids[i] = defs[i].id;
    return new ChangedQuery(this, ids);`,
		to: `ids.fill(defs[0].id);
    return new ChangedQuery(this, ids);`
	},
	{
		id: "the-pool-ignores-not",
		what: "the workers get no exclude mask, so they change what a `not` leaves out",
		first: "queries",
		find: `ctl[CTL_HAS_EXCLUDE] = exclude === null ? 0 : 1;`,
		to: `ctl[CTL_HAS_EXCLUDE] = 0;`
	},
	{
		id: "a-worker-reads-one-word-of-the-mask",
		what: "a worker compares the first 32 components alone",
		first: "queries",
		find: `    for (let w = 0; w < COMPONENT_MASK_WORDS; w++) {
      const mask = dv`,
		to: `    for (let w = 0; w < 1; w++) {
      const mask = dv`
	},
	{
		id: "a-walk-forgets-where",
		what: "a sparse or relation walk ignores the `where` terms",
		first: "queries",
		find: `(this._verdicts === null || this._termsHold(arch, this._verdicts))`,
		to: `true`
	},
	{
		id: "a-where-answer-serves-every-archetype",
		what: "the `where` answer of the first archetype is used for all of them",
		first: "queries",
		find: `    const id = arch.id;
    while (verdicts.length <= id) verdicts.push(UNKNOWN);`,
		to: `    const id = 0;
    while (verdicts.length <= id) verdicts.push(UNKNOWN);`
	},
	{
		id: "a-derived-query-key-wraps",
		what: "the key of a derived `not` keeps a few low bits, so two components share it",
		first: "queries",
		find: `      const key = cid * VERBS + NOT;
      const cached = this._derived?.get(key);`,
		to: `      const key = (cid * VERBS + NOT) & 15;
      const cached = this._derived?.get(key);`
	},
	{
		id: "a-bounded-hierarchy-forgets-its-depth",
		what: "`hierarchy(R, depth)` gives the query of the first depth",
		first: "queries",
		find: `    let result = byDepth.get(maxDepth);`,
		to: `    let result = byDepth.values().next().value;`
	},
	{
		id: "a-disabled-walk-leaks-into-an-inner-walk",
		what: "a default `forEachColumns` inside an `includeDisabled` one counts disabled rows",
		first: "queries",
		find: `  forEachColumns(cb) {
    const all = this.includesDisabled;`,
		to: `  forEachColumns(cb) {
    const all = this.includesDisabled || globalThis.__walk === true;
    if (this.includesDisabled && globalThis.__walk !== true) {
      globalThis.__walk = true;
      try {
        return this.forEachColumns(cb);
      } finally {
        globalThis.__walk = false;
      }
    }`
	},
	{
		id: "an-all-rows-view-loses-disabled-rows",
		what: "the archetype of an `includeDisabled` walk counts enabled rows",
		first: "queries",
		find: `  get entityCount() {
    return this._arch.length;`,
		to: `  get entityCount() {
    return this._arch.enabledCount;`
	},
	{
		id: "cols-arch-loses-disabled-rows",
		what: "`cols.arch` counts enabled rows in an `includeDisabled` walk",
		first: "queries",
		find: `    const view = new ChunkColumns();
    view.tick = this._resolver.getChangeTick();`,
		to: `    const view = Object.defineProperty(new ChunkColumns(), "arch", {
      get() {
        return this._arch;
      },
      set() {
      }
    });
    view.tick = this._resolver.getChangeTick();`
	},
	{
		id: "workers-ignore-or",
		what: "a worker ignores the `or` mask",
		first: "queries",
		find: `if (!matches || anyOf !== null && overlap === 0) {`,
		to: `if (!matches) {`
	},
	{
		id: "workers-accept-where",
		what: "a parallel system accepts `where`, which a worker cannot run",
		first: "queries",
		find: `terms.includesDisabled || terms.archetypeTerms.length > 0`,
		to: `terms.includesDisabled`
	},
	{
		id: "workers-skip-the-top-bit",
		what: "a worker compares a signed mask, so ids 31, 63, 95 and 127 never match",
		first: "queries",
		find: `if ((mask & include[w]) >>> 0 !== include[w]) {`,
		to: `if ((mask & include[w]) !== include[w]) {`
	},
	{
		id: "spawn-many-misses-the-last-override",
		what: "`spawnMany` writes an override to every entity but the last",
		first: "entities",
		find: `else arch.flatColumns[idx].buf.fill(v, start, start + count);`,
		to: `else arch.flatColumns[idx].buf.fill(v, start, start + count - 1);`
	},
	{
		id: "a-sparse-override-stays-in-the-template",
		what: "an override of a sparse field changes the template, so later spawns get it",
		first: "entities",
		find: `if (f >= 0 && f < row.length) store.stageField(f, v);`,
		to: `if (f >= 0 && f < row.length) store.stageField(f, (row[f] = v));`
	},
	{
		id: "spawn-many-beside-a-disabled-row-drops-the-overrides",
		what: "`spawnMany` ignores the overrides when the archetype holds a disabled entity",
		first: "entities",
		find: `if (placed && overrides !== void 0) this._applyOverrides(`,
		to: `if (placed && arch.disabledCount === 0 && overrides !== void 0) this._applyOverrides(`
	},
	{
		id: "a-composite-add-writes-the-old-row",
		what: "`addComponents` also writes to the first row of the archetype it moves to",
		first: "entities",
		find: `    if (!placed) {
      const disabled`,
		to: `    if (placed)
      for (const { def, values } of entries) targetArch.stageFields(0, def.id, values ?? EMPTY_VALUES);
    if (!placed) {
      const disabled`
	},
	{
		id: "a-batch-add-drops-its-values",
		what: "`batchAddComponent` leaves the fields at 0 when the target already holds entities",
		first: "entities",
		find: `if (meta.fieldNames.length > 0 && values) {`,
		to: `if (meta.fieldNames.length > 0 && values && dstStart === 0) {`
	},
	{
		id: "a-batch-remove-keeps-the-old-rows",
		what: "`batchRemoveComponent` leaves each entity at its old row",
		first: "entities",
		find: `edge.removeMap, this.changeTick);
    for (let i = 0; i < count; i++) {
      const idx = getEntityIndex(tgt.entityIds[dstStart + i]);
      entArch[idx] = tgtId;
      entRow[idx] = dstStart + i;`,
		to: `edge.removeMap, this.changeTick);
    for (let i = 0; i < count; i++) {
      const idx = getEntityIndex(tgt.entityIds[dstStart + i]);
      entArch[idx] = tgtId;
      entRow[idx] = i;`
	},
	{
		id: "a-batch-remove-of-the-last-component-keeps-a-row",
		what: "`batchRemoveComponent` of the last component leaves each entity in its old archetype",
		first: "entities",
		find: `        const idx = getEntityIndex(eids[i]);
        entArch[idx] = tgtId;`,
		to: `        const idx = getEntityIndex(eids[i]);
        entArch[idx] = srcArch.id;`
	},
	{
		id: "a-tag-move-enables-the-entity",
		what: "adding a tag to a disabled entity that holds tags alone enables it",
		first: "entities",
		find: `const dstRow = wasDisabled ? tail : this._placeTail(tail, entityRows);`,
		to: `const dstRow = this._placeTail(tail, entityRows);`
	},
	{
		id: "a-deferred-re-add-keeps-the-old-values",
		what: "`ctx.commands.add` of a component that the entity holds writes nothing",
		first: "entities",
		find: `src.writeFieldsFrom(entRow[idx], compId, vals, valueAt[i], tick);`,
		to: ``
	},
	{
		id: "the-first-entity-has-id-zero",
		what: "the first generation is 0, so an entity field that nobody set names the first entity",
		first: "entities",
		find: `var INITIAL_GENERATION = 1;`,
		to: `var INITIAL_GENERATION = 0;`
	},
	{
		id: "a-value-that-is-no-id-names-slot-zero",
		what: "`undefined`, `null` and a fraction pass the check of the id",
		first: "entities",
		find: `    if (raw !== id) return -1;
`,
		to: ``
	},
	{
		id: "a-retired-slot-counts-as-room",
		what: "a slot that used up its generations still counts against `memory.entities`",
		first: "entities",
		find: `if (alive + this._freeIndices.length + fresh > this._limit) {`,
		to: `if (this._highWater + fresh > this._limit) {`
	},
	{
		id: "a-free-slot-looks-alive-after-a-load",
		what: "a load takes the mark off each free slot, so an id that never existed is alive",
		first: "entities",
		find: `if (generations[index] >= 0) generations[index] = ~generations[index];`,
		to: `if (generations[index] < 0) generations[index] = ~generations[index];`
	},
	{
		id: "values-are-read-after-the-move",
		what: "an add moves the entity first and reads the values of the caller afterwards",
		first: "entities",
		find: `    _moveResult[0] = this.commitMove(src, srcRow, tail, entityId, tick, entityRows);`,
		to: `    _moveResult[0] = this.commitMove(src, srcRow, tail, entityId, tick, entityRows);
    if (values !== void 0) this.stageFields(_moveResult[0], added, values);`
	},
	{
		id: "a-hash-misses-the-disabled-state-without-a-row",
		what: "`stateHash` does not see that an entity with no component is disabled",
		first: "entities",
		find: `    h = this._foldUnplacedDisabled(h);
`,
		to: ``
	},
	{
		id: "a-disable-without-a-component-does-nothing",
		what: "`disable` ignores an entity that has no component",
		first: "entities",
		find: `      this._emptyArchetype().holdsUnplacedDisabled = true;
      this._emptyArchetype().stampRowsMoved();
      return;`,
		to: `      this._entityRows[index] = row;
      return;`
	},
	{
		id: "the-host-queue-keeps-the-object-of-the-caller",
		what: "a host command reads its values at the drain, when a ref can be over another entity",
		first: "entities",
		find: `queue["_copyValues"] = (def, values) =>`,
		to: `queue["_copyValues"] = (def, values) => true ? values :`
	},
	{
		id: "the-allocator-reuses-a-retired-slot",
		what: "a slot goes back to the free list after its last generation, so ids repeat",
		first: "entities",
		find: `      this._generations[index] = RETIRED_GENERATION;
`,
		to: `      this._generations[index] = 1;
      this._freeIndices.push(index);
`
	},
	{
		id: "field-access-skips-the-id-check",
		first: "entities",
		prodOnly: true,
		what: "getField and setField of a dense component take an id that is not alive",
		find: `    const index = this._liveIndex(entityId);
    if (index < 0) throw entityNotAliveError(op, entityId);`,
		to: `    const index = entityId & (1 << 20) - 1;`
	},
	{
		id: "sparse-get-skips-the-id-check",
		first: "entities",
		prodOnly: true,
		what: "getField of a sparse component takes an id that is not alive",
		find: `    const index = this._liveIndex(entityId);
    if (index < 0)
      throw entityNotAliveError(
        "getField",`,
		to: `    const index = entityId & (1 << 20) - 1;
    if (index < 0)
      throw entityNotAliveError(
        "getField",`
	},
	{
		id: "sparse-set-skips-the-id-check",
		first: "entities",
		prodOnly: true,
		what: "setField of a sparse component takes an id that is not alive",
		find: `    const index = this._liveIndex(entityId);
    if (index < 0)
      throw entityNotAliveError(
        "setField",`,
		to: `    const index = entityId & (1 << 20) - 1;
    if (index < 0)
      throw entityNotAliveError(
        "setField",`
	},
	{
		id: "ctx-update-skips-the-id-check",
		first: "entities",
		prodOnly: true,
		what: "ctx.updateField takes an id that is not alive",
		find: `this._store.resolveLiveEntity("ctx.updateField", entityId)`,
		to: `this._store.resolveEntity(entityId)`
	},
	// ── the mutants for the change detection ────────────────────────────────
	// A mutant with `solid` changes the bundle of the Solid plugin, and not the engine.
	{
		id: "a-system-that-throws-keeps-its-clock-moved",
		first: "changes",
		what: "a system that throws counts as a run, so its next run misses what came before",
		find: `      const run = ctx.advanceChangeTick();
      store.beginRun();
      if (DEV) accessCheck.enter(desc);`,
		to: `      const run = ctx.advanceChangeTick();
      this._lastRunTicks[slots[i]] = run;
      if (DEV) accessCheck.enter(desc);`
	},
	{
		id: "a-move-does-not-stamp-the-target",
		first: "changes",
		what: "an entity that changes its archetype does not make the new one changed",
		find: `    for (let i = 0; i < ids.length; i++) this.changedTick[ids[i]] = tick;
    this.stampRowsMoved();
    this.length++;`,
		to: `    this.stampRowsMoved();
    this.length++;`
	},
	{
		id: "a-template-spawn-does-not-stamp",
		first: "changes",
		what: "a spawn from a template does not make its archetype changed",
		find: `    this.length++;
    const ids = this.columnIds;
    for (let i = 0; i < ids.length; i++) this.changedTick[ids[i]] = tick;`,
		to: `    this.length++;`
	},
	{
		id: "a-batch-move-does-not-stamp",
		first: "changes",
		what: "a batch call that moves a whole archetype does not make the new one changed",
		find: `    for (let i = 0; i < ids.length; i++) {
      this.changedTick[ids[i]] = tick;
    }
    this.stampRowsMoved();
    this.length += count;`,
		to: `    this.stampRowsMoved();
    this.length += count;`
	},
	{
		id: "a-batch-move-drops-the-row-ticks",
		first: "changes",
		what: "a batch call that moves a whole archetype loses the row ticks",
		find: `      if (st !== void 0) dt.set(st.subarray(0, count), dstStart);`,
		to: `      if (false) dt.set(st.subarray(0, count), dstStart);`
	},
	{
		id: "a-new-component-keeps-an-old-row-tick",
		first: "changes",
		what: "a component that is new on an entity gets the row tick of the row before it",
		find: `      bufs[i][to] = st !== void 0 ? st[from] : 0;`,
		to: `      if (st !== void 0) bufs[i][to] = st[from];`
	},
	{
		id: "a-new-sparse-member-keeps-an-old-tick",
		first: "changes",
		what: "a new member of a sparse component keeps the tick of the last member at its index",
		find: `    if (this._pos[index] >= 0) return;
    if (this.ticks !== null) this.ticks[index] = 0;`,
		to: `    if (this._pos[index] >= 0) return;`
	},
	{
		id: "a-grown-tick-column-is-empty",
		first: "changes",
		what: "a row tick column loses its ticks when it grows",
		find: `        grown.set(buf);
        buf = bufs[i] = grown;`,
		to: `        buf = bufs[i] = grown;`
	},
	{
		id: "the-scan-drain-skips-the-last-row",
		first: "changes",
		what: "a drain that scans skips the last enabled row of each archetype",
		find: `for (let r = 0; r < n; r++) if (t[r] > since) res.scanned.push(eids[r]);`,
		to: `for (let r = 0; r < n - 1; r++) if (t[r] > since) res.scanned.push(eids[r]);`
	},
	{
		id: "a-scan-drain-repeats-the-list",
		first: "changes",
		what: "a drain that scans reports an entity of the dirty list a second time",
		find: `        if (arch.changedTick[cid] > since && arch.rowTicks[cid][entRow[index]] > since) continue;`,
		to: `        if (false) continue;`
	},
	{
		id: "the-drain-keeps-its-baseline",
		first: "changes",
		what: "a drain does not move its baseline, so onSet reports each write again",
		find: `    const since = meta.drainTick;
    meta.drainTick = this.advanceChangeTick() - 1;`,
		to: `    const since = meta.drainTick;
    if (meta.drainTick === 0) meta.drainTick = this.advanceChangeTick() - 1;`
	},
	{
		id: "the-sparse-drain-keeps-its-baseline",
		first: "changes",
		what: "a sparse drain does not move its baseline, so onSet reports each write again",
		find: `    const since = st.drainTick;
    st.drainTick = this.advanceChangeTick() - 1;`,
		to: `    const since = st.drainTick;
    if (st.drainTick === 0) st.drainTick = this.advanceChangeTick() - 1;`
	},
	{
		id: "the-sparse-drain-reports-disabled",
		first: "changes",
		what: "onSet reports a disabled member of a sparse component",
		find: `    return index >= 0 && this._sparseStores[sid].has(index) && !this.isDisabled(eid);`,
		to: `    return index >= 0 && this._sparseStores[sid].has(index);`
	},
	{
		id: "the-archetype-onset-keeps-its-baseline",
		first: "changes",
		what: "an archetype onSet observer reports each write in every later frame",
		find: `    if (ran) obs.lastSetTick = this._closeRun(obs, this._faultCount === faults);`,
		to: `    if (ran) obs.lastSetTick ||= this._closeRun(obs, this._faultCount === faults);`
	},
	{
		id: "a-cursor-records-no-row",
		first: "changes",
		what: "a mutable cursor stamps the archetype and no row",
		find: `        if (this.anyDirtyTracked)
          this.noteSet(cid, arch, this._entityRows[index], entity);`,
		to: ``
	},
	{
		id: "a-ref-records-no-row",
		first: "changes",
		what: "ctx.ref stamps the archetype and no row",
		find: `    arch.changedTick[def.id] = this._store.changeTick;
    if (this._store.anyDirtyTracked) this._store.noteSet(def.id, arch, row, entityId);
    const ref = createRef(`,
		to: `    arch.changedTick[def.id] = this._store.changeTick;
    const ref = createRef(`
	},
	{
		id: "a-sparse-write-records-no-member",
		first: "changes",
		what: "setField of a sparse component keeps no row tick",
		find: `      t[index] = tick;
      this.changedTick = tick;
    }
    return true;`,
		to: `    }
    return true;`
	},
	{
		id: "a-sparse-write-leaves-the-store-quiet",
		first: "changes",
		what: "setField of a sparse component does not wake the drain of that component",
		find: `      t[index] = tick;
      this.changedTick = tick;
    }
    return true;`,
		to: `      t[index] = tick;
    }
    return true;`
	},
	{
		id: "a-worker-pass-stamps-no-row",
		first: "changes",
		what: "a parallel pass stamps the archetypes and no row",
		find: "    if (ticks !== void 0) ticks.fill(tick, 0, count);",
		to: ""
	},
	{
		id: "a-worker-pass-asks-for-no-scan",
		first: "changes",
		what: "a parallel pass does not ask the drain to scan",
		find: "      this.noteScan(cid);",
		to: ""
	},
	{
		id: "a-rollback-keeps-the-sparse-ticks",
		first: "changes",
		what: "a rollback leaves the row ticks of the sparse components",
		find: `      this.ticks.fill(0);
      if (save.ticks !== null) putPrefix(this.ticks, save.ticks, cap);`,
		to: ``
	},
	{
		id: "a-load-is-no-change-of-a-row",
		first: "changes",
		what: "a load stamps the archetypes and no row",
		find: `    for (let i = 0; i < this._tickBufs.length; i++) this._tickBufs[i].fill(tick, 0, this.length);`,
		to: ``
	},
	{
		id: "a-load-is-no-change-of-a-sparse-member",
		first: "changes",
		what: "a load stamps no member of a sparse component",
		find: `    this.resetTicks();
    this.stampMembers(tick);`,
		to: ``
	},
	{
		id: "a-view-does-not-publish-the-list",
		solid: false,
		first: "changes",
		what: "a Solid view with entity grain drops the entities of the dirty list",
		find: "      this._visitRecords(cid, listed, since, drainTick, cb);",
		to: ""
	},
	{
		id: "a-view-keeps-a-disabled-entity",
		solid: true,
		first: "changes",
		what: "a Solid view keeps the row of an entity that was disabled",
		find: `    this._record(ev.disComp, ev.disEid, ev.disLen);`,
		to: ``
	},
	{
		id: "a-view-keeps-its-baseline",
		solid: true,
		first: "changes",
		what: "an archetype Solid view publishes each write in every later frame",
		find: `      this._baseline = this._store.advanceChangeTick() - 1;`,
		to: `      this._baseline ||= this._store.advanceChangeTick() - 1;`
	},
	{
		id: "a-view-misses-a-rollback",
		solid: true,
		first: "changes",
		what: "a Solid view keeps what it published in a frame that went back",
		find: "return () => this._resync(this._settled ? this._views : [...this._seeded]);",
		to: `return () => {
      };`
	},
	{
		id: "a-view-misses-a-load",
		solid: true,
		first: "changes",
		what: "a Solid view keeps the rows from before a load",
		find: "    host.store.onRestore(() => this._resync(this._views));",
		to: ""
	},
	{
		id: "an-enable-stamps-no-row",
		first: "changes",
		what: "an enable stamps the archetype and records no row",
		find: `      this._noteWrite(cids[i], arch, this._entityRows[index], id);
`,
		to: ``
	},
	{
		id: "an-enable-stamps-no-archetype",
		first: "changes",
		what: "an enable records the row and stamps no archetype",
		find: `      arch.changedTick[cids[i]] = this.changeTick;
`,
		to: ``
	},
	{
		id: "an-enable-skips-sparse",
		first: "changes",
		what: "an enable records no sparse component",
		find: `    for (let i = 0; i < stores.length; i++) stores[i].stampOverwrite(index, this.changeTick);
`,
		to: ``
	},
	{
		id: "an-enable-of-an-enabled-entity-counts",
		first: "changes",
		what: "an enable of an enabled entity is a change",
		find: `    if (row < arch.enabledCount) return;
    const preEnabled = arch.enabledCount;
    arch.enableRow(row, this._entityRows);`,
		to: `    const preEnabled = arch.enabledCount;
    if (row >= arch.enabledCount) arch.enableRow(row, this._entityRows);`
	},
	{
		id: "addcomponent-overwrite-is-silent",
		first: "changes",
		what: "addComponent over a held component records no row",
		find: `      this._noteWrite(def.id, currentArch, this._entityRows[entityIndex], entityId);
`,
		to: ``
	},
	{
		id: "addcomponents-overwrite-is-silent",
		first: "changes",
		what: "addComponents over held components records no row",
		find: `      for (let i = 0; i < n; i++) this._noteWrite(entries[i].def.id, currentArch, row, entityId);
`,
		to: ``
	},
	{
		id: "a-move-forgets-the-overwrite",
		first: "changes",
		what: "addComponents with a new component records no row of a replaced one",
		find: `      if (currentArch.mask.has(cid)) this._noteWrite(cid, targetArch, dstRow, entityId);
`,
		to: ``
	},
	{
		id: "a-queued-overwrite-is-silent",
		first: "changes",
		what: "a queued add over a held component records no row",
		find: `          if (settled === null || settled[i] !== 2) this._noteWrite(compId, src, entRow[idx], eid);
`,
		to: ``
	},
	{
		id: "a-queued-sparse-overwrite-is-silent",
		first: "changes",
		what: "a queued add over a held sparse component records nothing",
		find: `        if (settled === null || settled[i] !== 2) store.stampOverwrite(idx, tick);
`,
		to: ``
	},
	{
		id: "a-renewed-component-is-an-overwrite",
		first: "changes",
		what: "a remove and an add in one flush count as an overwrite",
		find: `          if (settled === null || settled[i] !== 2) this._noteWrite(`,
		to: `          this._noteWrite(`
	},
	{
		id: "a-mark-stamps-no-archetype",
		first: "changes",
		what: "markChanged records the row and stamps no archetype",
		find: `    arch.changedTick[cid] = this.changeTick;
    this._noteWrite(`,
		to: `    this._noteWrite(`
	},
	{
		id: "a-mark-needs-row-ticks",
		first: "changes",
		what: "markChanged does nothing without row ticks",
		find: `if (meta === void 0 || meta.fieldNames.length === 0 || !this.isAlive(eid)) return;`,
		to: `if (meta === void 0 || !meta.rowTicks || !this.isAlive(eid)) return;`
	},
	{
		id: "a-sparse-mark-does-nothing",
		first: "changes",
		what: "markChanged on a sparse component records nothing",
		find: `      if (live >= 0 && store.fieldNames.length > 0) store.stampMember(live, this.changeTick);
`,
		to: ``
	},
	{
		id: "a-backend-pass-skips-a-write",
		first: "changes",
		what: "a backend pass stamps the first declared write alone",
		find: `    for (let w = 0; w < writes.length; w++) {
      const def = writes[w];
      if (isSparseDef(def)) {
        const store`,
		to: `    for (let w = 0; w < Math.min(writes.length, 1); w++) {
      const def = writes[w];
      if (isSparseDef(def)) {
        const store`
	},
	{
		id: "a-backend-pass-stamps-no-row",
		first: "changes",
		what: "a backend pass stamps no row tick",
		find: `    if (ticks !== void 0) ticks.fill(tick, 0, count);
`,
		to: ``
	},
	{
		id: "a-backend-pass-asks-for-no-scan",
		first: "changes",
		what: "a backend pass does not ask the drain to scan",
		find: `      this.noteScan(cid);
    }
  }`,
		to: `    }
  }`
	},
	{
		id: "a-remove-drops-the-record",
		first: "changes",
		what: "a remove in a frame that scans drops the write from before",
		find: `    if (target.materializesRows) target.reserveRows(1);
    this._dirtyLists[cid].push(eid);
`,
		to: `    if (target.materializesRows) target.reserveRows(1);
`
	},
	{
		id: "a-sparse-remove-drops-the-record",
		first: "changes",
		what: "a remove of a sparse component drops the write from before",
		find: `      this.left.push(id);`,
		to: `      this.left.length = 0;`
	},
	{
		id: "the-scan-drain-trusts-the-archetype",
		first: "changes",
		what: "a drain that scans drops a listed row that the scan passed by",
		find: `arch.changedTick[cid] > since && arch.rowTicks[cid][entRow[index]] > since) continue;`,
		to: `arch.changedTick[cid] > since) continue;`
	},
	{
		id: "the-drain-leaves-its-tick-open",
		first: "changes",
		what: "a write after the drain at the same tick is lost",
		find: `    meta.drainTick = this.advanceChangeTick() - 1;
    meta.listCap = this._listCap();
    this._collectRecords`,
		to: `    meta.drainTick = this.advanceChangeTick();
    meta.listCap = this._listCap();
    this._collectRecords`
	},
	{
		id: "a-condition-reads-the-last-clock",
		first: "changes",
		what: "a run condition compares with the system that ran before",
		find: `    ctx.lastRunTick = lastRunTick;
    if (node.conditions`,
		to: `    if (node.conditions`
	},
	{
		id: "a-set-reads-the-clock-of-a-member",
		first: "changes",
		what: "a set condition compares with the last run of one member",
		find: `          ctx.lastRunTick = seen;
`,
		to: ``
	},
	{
		id: "a-set-clock-moves-without-a-run",
		first: "changes",
		what: "the clock of a member moves in a set that opened, although the member did not run",
		find: `      nodes[m].looks[at[m]] = look;`,
		to: `      nodes[m].looks[at[m]] = look;
      if (look > 0) nodes[m].seen[at[m]] = look;`
	},
	{
		id: "a-set-clock-moves-after-a-throw",
		first: "changes",
		what: "the clock of a member moves although the member threw",
		find: `      const run = ctx.advanceChangeTick();
      store.beginRun();
      if (DEV) accessCheck.enter(desc);`,
		to: `      if (node !== void 0) for (let k = 0; k < node.looks.length; k++) if (node.looks[k] !== 0) node.seen[k] = node.looks[k];
      const run = ctx.advanceChangeTick();
      if (DEV) accessCheck.enter(desc);`
	},
	{
		id: "a-set-gives-all-members-one-answer",
		first: "changes",
		what: "a member that was held back gets the answer for the first member",
		find: `let same = 0;
        while (`,
		to: `let same = 0;
        while (m === 0 && `
	},
	{
		id: "a-set-looks-again-for-each-member",
		first: "changes",
		what: "a set reads its conditions again before each member",
		find: `if (members.run !== phaseRun)`,
		to: `if (members.run !== -1)`
	},
	{
		id: "a-loop-stamps-the-tick-of-its-start",
		first: "changes",
		what: "a loop that flushed stamps the tick of its start",
		find: `    if (now > this.tick) this.tick = now;
`,
		to: ``
	},
	{
		id: "a-despawn-keeps-an-empty-archetype",
		first: "changes",
		what: "a query visits an archetype that a despawn left with disabled rows only",
		find: `    this._rowCountsDirty = true;
    if (arch.enabledCount === 0) staleQueryLists(arch);`,
		to: `    this._rowCountsDirty = true;
    if (arch.length === 0) staleQueryLists(arch);`
	},
	{
		id: "a-queued-despawn-keeps-an-empty-archetype",
		first: "changes",
		what: "a query visits an archetype that a queued despawn left with disabled rows only",
		find: `        removedRow = true;
        if (arch.enabledCount === 0) staleQueryLists(arch);`,
		to: `        removedRow = true;
        if (arch.length === 0) staleQueryLists(arch);`
	},
	{
		id: "an-observer-reads-the-callers-clock",
		first: "changes",
		what: "a structural observer compares with the clock of the caller",
		find: `      this._ctx.lastRunTick = obs.lastRunTick;
      this._fired = false;`,
		to: `      this._fired = false;`
	},
	{
		id: "a-faulted-observer-moves-its-clock",
		first: "changes",
		what: "an observer that threw counts as a run",
		find: "if (ok && !obs.disposed) obs.lastRunTick = tick;",
		to: "if (!obs.disposed) obs.lastRunTick = tick;"
	},
	{
		id: "an-observer-keeps-its-clock",
		first: "changes",
		what: "the clock of an observer never moves",
		find: "if (ok && !obs.disposed) obs.lastRunTick = tick;",
		to: ""
	},
	{
		id: "the-archetype-onset-leaves-its-tick-open",
		first: "changes",
		what: "an archetype onSet observer misses a write by a later observer",
		find: `obs.lastSetTick = this._closeRun(obs, this._faultCount === faults);`,
		to: `obs.lastSetTick = this._closeRun(obs, this._faultCount === faults) + 1;`
	},
	{
		id: "the-archetype-onset-hears-itself",
		first: "changes",
		what: "an archetype onSet observer reports what it wrote itself",
		find: `obs.lastSetTick = this._closeRun(obs, this._faultCount === faults);`,
		to: `obs.lastSetTick = this._closeRun(obs, this._faultCount === faults) - 1;`
	},
	{
		id: "the-host-reads-a-system-clock",
		first: "changes",
		what: "the host compares with the last run of a system",
		find: `    this._ctx.lastRunTick = this._updateEndTick;
`,
		to: ``
	},
	{
		id: "the-host-clock-misses-its-window",
		first: "changes",
		what: "a host write between two updates is lost after the next one",
		find: `      this._updateEndTick = this._store.advanceChangeTick() - 1;`,
		to: `      this._updateEndTick = this._store.advanceChangeTick();`
	},
	{
		id: "a-rollback-keeps-the-host-clock",
		first: "changes",
		what: "a rollback does not put back the clock of the host",
		find: `        this._ctx.lastRunTick = lastRunTick;
        this._updateEndTick = updateEndTick;
`,
		to: ``
	},
	{
		id: "a-view-leaves-its-tick-open",
		first: "changes",
		solid: true,
		what: "an archetype Solid view misses a write after its publish",
		find: `      this._baseline = this._store.advanceChangeTick() - 1;`,
		to: `      this._baseline = this._store.advanceChangeTick();`
	},
	{
		id: "a-view-seed-leaves-its-tick-open",
		first: "changes",
		solid: true,
		what: "an archetype Solid view misses a write right after it is made",
		find: `    this._baseline = host.store.advanceChangeTick() - 1;
    const [keys`,
		to: `    this._baseline = host.store.advanceChangeTick();
    const [keys`
	},
	{
		id: "a-refused-archetype-uses-up-its-id",
		by: "limits:refused",
		what: "an archetype takes its id before the store has room for it",
		find: `    const id = asArchetypeId(this.archetypes.length);
    const layouts`,
		to: `    this._used = Math.max(this._used ?? 0, this.archetypes.length);
    const id = asArchetypeId(this._used++);
    const layouts`
	},
	{
		id: "a-limit-gives-one-byte-more",
		by: "limits:fits",
		what: "an allocator takes one byte past its limit",
		find: `    if (bytes > maxBytes) {`,
		to: `    if (bytes > maxBytes + 1) {`
	},
	{
		id: "a-limit-is-one-byte-short",
		by: "limits:fits",
		what: "an allocator refuses the last byte of its limit",
		find: `    if (bytes > maxBytes) {`,
		to: `    if (bytes >= maxBytes) {`
	},
	{
		id: "a-wasm-memory-gets-one-page-more",
		by: "limits:refused",
		what: "the memory that the engine makes can grow one page past maximumPages",
		find: `      maximum: arm.maximumPages,
      shared: true
    });
    const capBytes2 = arm.maximumPages * WASM_PAGE_BYTES2;`,
		to: `      maximum: arm.maximumPages + 1,
      shared: true
    });
    const capBytes2 = (arm.maximumPages + 1) * WASM_PAGE_BYTES2;`
	},
	{
		id: "a-refused-flush-keeps-half-an-entity",
		by: "limits:refused",
		what: "an entity stays when the flush that makes it is refused",
		find: `    for (const [id, done] of finished) if (!done && this.isAlive(id)) out.push(id);
`,
		to: ``
	},
	{
		id: "a-refused-spawn-many-keeps-a-slot",
		by: "limits:refused",
		what: "spawnMany takes an entity slot before its rows have room",
		find: `    if (placed) this._reserveNew(arch, count);
    else this._assertEntityIndexCapacity(count);
`,
		to: `    if (placed) try {
      this._reserveNew(arch, count);
    } catch (error) {
      this._entityAllocator.alloc();
      throw error;
    }
    else this._assertEntityIndexCapacity(count);
`
	},
	{
		id: "a-bundle-that-writes-before-it-has-a-slot",
		by: "limits:aimed",
		what: "a spawnBundle that no slot is left for has already written its values into a free row",
		find: `    if (arch.isFull || this._entityAllocator.isSpent) this._reserveNew(arch, 1);
    return arch.stageRow();`,
		to: `    if (arch.isFull) this._reserveNew(arch, 1);
    return arch.stageRow();`
	},
	{
		id: "overrides-that-write-before-they-have-a-slot",
		by: "limits:aimed",
		what: "a spawn with overrides that no slot is left for has already written its values into a free row",
		find: `    if (arch.isFull || this._entityAllocator.isSpent) this._reserveNew(arch, 1);
    const staged`,
		to: `    if (arch.isFull) this._reserveNew(arch, 1);
    const staged`
	},
	{
		id: "a-spawn-that-asks-for-rows-and-slots-apart",
		by: "limits:aimed",
		what: "a spawn makes room for its row first and for its entity slot later, so a refused one keeps the row",
		find: `    if (slots > 0) this._resize([], [{ arch, rows: count }], slots);
`,
		to: ``
	},
	{
		id: "a-refused-spawn-many-of-too-many",
		by: "limits:crowd",
		what: "spawnMany counts the free slots twice, so a full world takes some of the entities",
		find: `    const fresh = count - this._freeIndices.length;
    if (fresh <= 0 || this._highWater`,
		to: `    const fresh = count - 2 * this._freeIndices.length;
    if (fresh <= 0 || this._highWater`
	},
	{
		id: "a-worn-slot-comes-back",
		by: "limits:worn",
		what: "a slot goes on after its last generation",
		find: `    if (nextGen < RETIRED_GENERATION) {`,
		to: `    if (nextGen <= RETIRED_GENERATION) {`
	},
	{
		id: "a-join-that-ignores-one-worker",
		by: "pools:calm",
		what: "the host waits for all workers but one",
		find: `    const expected = this._workers.length;`,
		to: `    const expected = Math.max(1, this._workers.length - 1);`
	},
	{
		id: "a-join-with-no-wake",
		by: "pools:calm",
		what: "the last worker does not wake the host, so each pass takes the whole joinTimeoutMs",
		find: `      if (Atomics.add(ctl, CTL_DONE, 1) === count - 1) Atomics.notify(ctl, CTL_DONE);`,
		to: `      Atomics.add(ctl, CTL_DONE, 1);`
	},
	{
		id: "a-pass-with-no-wake",
		by: "pools:calm",
		what: "the host writes the epoch of a pass and wakes no worker",
		find: `    Atomics.notify(ctl, CTL_EPOCH);
    const expected`,
		to: `    const expected`
	},
	{
		id: "a-missed-join-that-never-ends",
		by: "pools:late",
		what: "the host waits for a worker with no limit",
		find: `      Atomics.wait(ctl, CTL_DONE, done, left);`,
		to: `      Atomics.wait(ctl, CTL_DONE, done);`
	},
	{
		id: "a-kernel-that-throws-says-nothing",
		by: "pools:late",
		what: "a worker does not report that its kernel threw",
		find: `        Atomics.compareExchange(ctl, CTL_FAILED, 0, index + 1);
`,
		to: ``
	},
	{
		id: "a-settled-that-does-not-wait",
		by: "pools:calm",
		what: "settled() resolves before the workers have the new kernel",
		find: `  settled() {
    const settled`,
		to: `  settled() {
    if (this._opened) return Promise.resolve();
    this._opened = true;
    const settled`
	},
	{
		id: "worker-stacks-overlap",
		by: "pools:stacks",
		what: "the stack regions of two workers share their last bytes",
		find: `    pointer.value = storeBase - index * region;`,
		to: `    pointer.value = storeBase - index * (region - 16);`
	},
	{
		id: "a-worker-stack-in-the-store",
		by: "pools:stacks",
		what: "the stack of the first worker starts inside the store",
		find: `    pointer.value = storeBase - index * region;`,
		to: `    pointer.value = storeBase + 16 - index * region;`
	},
	{
		id: "a-pass-on-too-few-rows",
		by: "pools:calm",
		what: "a pass with minRows less one goes to the pool",
		find: `    if (plan.query.entityCount < plan.minRows) return false;`,
		to: `    if (plan.query.entityCount < plan.minRows - 1) return false;`
	},
	{
		id: "a-failed-pool-goes-on",
		by: "pools:late",
		what: "a pool takes the next pass after a missed join",
		find: `    this._state = "failed";
`,
		to: ``
	},
	{
		id: "a-stop-that-leaves-one-thread",
		by: "pools:calm",
		what: "detach() ends all threads but the first",
		find: `    this._ending ??= Promise.all(this._workers.map((worker) => worker.terminate()));`,
		to: `    this._ending ??= Promise.all(this._workers.slice(1).map((worker) => worker.terminate()));`
	},
	{
		id: "a-stop-that-does-not-wait",
		by: "pools:calm",
		what: "detach() resolves while its threads still end",
		find: `    await this._endThreads();
`,
		to: `    void this._endThreads();
`
	},
	{
		id: "a-failed-start-that-leaves-its-threads",
		by: "pools:broken",
		what: "an attach() that gets no kernel leaves its threads",
		find: `      await this.detach();
      throw fault;`,
		to: `      throw fault;`
	},
	{
		id: "a-dispose-that-leaves-the-pool",
		by: "pools:calm",
		what: "dispose() does not stop the pool",
		find: `    void this._held?.detach();
`,
		to: ``
	},
	{
		id: "a-late-system-stays-off-the-pool",
		by: "pools:calm",
		what: "a system that comes after attach() never reaches the pool",
		find: `    this._held?.register(plan);
`,
		to: ``
	},
	{
		id: "a-second-pool-takes-the-first",
		by: "pools:calm",
		what: "attach() on a world that holds a pool makes one more",
		find: `    if (this._held !== null) {
      throw new ECSError(
        "WORKERS_ATTACHED"`,
		to: `    if (false) {
      throw new ECSError(
        "WORKERS_ATTACHED"`
	},
	{
		id: "a-pool-that-the-world-holds-too-late",
		by: "pools:overlaps",
		what: "the world holds its pool only after the last await of attach()",
		find: `    this._held = pool;
    try {
      await pool.start();
    } catch (error) {
      const stopped = error?.category === "WORKERS_DETACHED" /* WORKERS_DETACHED */;
      throw this._disposed && stopped ? worldDisposed() : error;
    }
`,
		to: `    try {
      await pool.start();
    } catch (error) {
      const stopped = error?.category === "WORKERS_DETACHED" /* WORKERS_DETACHED */;
      throw this._disposed && stopped ? worldDisposed() : error;
    }
    this._held = pool;
`
	},
	{
		id: "a-second-detach-returns-early",
		by: "pools:detaches",
		what: "a second detach() does not wait for the threads",
		find: `    this._detaching ??= this._detach();
    return this._detaching;`,
		to: `    if (this._detaching !== null) return Promise.resolve();
    this._detaching = this._detach();
    return this._detaching;`
	},
	{
		id: "a-detach-that-forgets-a-start",
		by: "pools:stops",
		what: "a detach() during attach() leaves the threads",
		find: `    const running = this._state === "running";
    this._state = "detached";`,
		to: `    const running = this._state === "running";
    if (this._state === "starting") {
      this._state = "detached";
      this._world.released();
      return;
    }
    this._state = "detached";`
	},
	{
		id: "a-stop-that-leaves-a-wait-for-a-reply",
		by: "pools:stops",
		what: "a detach() during attach() ends the threads, and attach() waits for their answers for good",
		find: `    router.fail("the thread ended before it answered");
  });
  return {
    post: (message) => worker.postMessage(message),
    expect: (type, slot) => router.expect(type, slot),
    terminate: () => {
      router.fail("the pool ended it");
      return worker.terminate();`,
		to: `  });
  return {
    post: (message) => worker.postMessage(message),
    expect: (type, slot) => router.expect(type, slot),
    terminate: () => {
      return worker.terminate();`
	},
	{
		id: "a-pool-for-a-disposed-world",
		by: "pools:buried",
		what: "attach() works after dispose()",
		find: `    if (this._disposed) throw worldDisposed();
`,
		to: ``
	},
	{
		id: "a-start-that-does-not-name-the-dispose",
		by: "pools:leaves",
		what: "an attach() that dispose() stopped says that detach() did it",
		find: "throw this._disposed && stopped ? worldDisposed() : error;",
		to: "throw error;"
	},
	{
		id: "a-start-that-forgets-a-new-system",
		by: "pools:joins",
		what: "a system that is registered during attach() never reaches the pool",
		find: `    this._held?.register(plan);
`,
		to: `    this._pool?.register(plan);
`
	},
	{
		id: "a-removed-system-leaves-its-plan",
		by: "pools:gone",
		what: "the plan of a system stays after removeSystem()",
		find: `    this._plans.delete(plan);
`,
		to: ``
	},
	{
		id: "a-kernel-for-a-removed-system",
		by: "pools:gone",
		what: "the pool loads the kernel of a system that went while it waited",
		find: `      if (this._stopped()) return;
      if (!this._world.plans().has(plan)) continue;
      const replies = await this._load(plan);`,
		to: `      if (this._stopped()) return;
      const replies = await this._load(plan);`
	},
	{
		id: "an-attach-that-waits-for-a-removed-system",
		by: "pools:gone",
		what: "attach() waits for the kernel of a system that went",
		find: `    if (this._loading === plan) this._skipLoad();
`,
		to: ``
	},
	{
		id: "a-slot-that-is-free-too-soon",
		by: "pools:gone",
		what: "a slot goes to the next kernel before the late answer for the last one",
		find: `        void answered.then(() => this._freeSlots.push(slot));`,
		to: `        this._freeSlots.push(slot);`
	},
	{
		id: "a-removed-system-keeps-its-kernel",
		by: "pools:gone",
		prodOnly: true,
		what: "a system that was removed and scheduled again runs on the workers, with the kernel that has its slot now",
		find: `    if (plan.ready) this._freeSlots.push(plan.slot);
    plan.ready = false;
    plan.slot = -1;`,
		to: `    if (plan.ready) this._freeSlots.push(plan.slot);`
	},
	{
		id: "a-missed-join-that-ends-no-thread",
		by: "pools:late",
		what: "a missed join leaves the threads until detach()",
		find: `    void this._endThreads();
    if`,
		to: `    if`
	},
	{
		id: "a-late-worker-keeps-the-columns",
		by: "pools:late",
		what: "the columns stay when nobody can prove that the thread ended",
		find: `      this._world.leaveColumns(plan.query.archetypes);
`,
		to: ``
	},
	{
		id: "an-exit-event-is-no-proof",
		by: "pools:late",
		what: "the pool trusts the exit event of a runtime that sends it for a thread that goes on",
		find: `    ended: () => reports ? exited || loopTime(worker)?.idle === -1 : void 0`,
		to: `    ended: () => exited || loopTime(worker)?.idle === -1`
	},
	{
		id: "one-ended-thread-speaks-for-all",
		by: "pools:late",
		what: "the pool stops to wait when its first thread has ended",
		find: `      if (ended.every((is) => is === true)) return true;`,
		to: `      if (ended.some((is) => is === true)) return true;`
	},
	{
		id: "a-move-that-sets-no-boundary",
		by: "pools:late",
		what: "a later layout can use the bytes that a late worker writes",
		find: `  return { ...store, _layoutFloor: floor };`,
		to: `  return store;`
	},
	{
		id: "a-grow-that-forgets-the-boundary",
		by: "pools:late",
		what: "the boundary of a move goes when a column grows",
		find: `    _layoutFloor: old._layoutFloor
  };
  const grownArchetypeIds`,
		to: `    _layoutFloor: void 0
  };
  const grownArchetypeIds`
	},
	{
		id: "an-extend-that-forgets-the-boundary",
		by: "pools:late",
		what: "the boundary of a move goes when an archetype comes",
		find: `    _layoutFloor: old._layoutFloor
  };
  return { store: newStore`,
		to: `    _layoutFloor: void 0
  };
  return { store: newStore`
	},
	{
		id: "a-new-layout-that-forgets-the-boundary",
		by: "pools:late",
		what: "a store that lays out everything again starts below the boundary of a move",
		find: `  if (isColumnStoreInternal(old)) options.layoutFloor = old._layoutFloor;
`,
		to: ``
	},
	{
		id: "a-new-layout-that-ignores-the-boundary",
		by: "pools:late",
		what: "a new store knows the boundary of a move, and puts its first regions below it",
		find: `  let cursor = STORE_HEADER_BYTES + alignUp(options.layoutFloor ?? 0, STORE_BASE_ALIGNMENT);`,
		to: `  let cursor = STORE_HEADER_BYTES;`
	},
	{
		id: "a-new-store-that-forgets-the-boundary",
		by: "pools:late",
		what: "the boundary of a move goes with the first new layout, so the second one starts below it",
		find: `    _layoutFloor: options.layoutFloor
`,
		to: `    _layoutFloor: void 0
`
	},
	{
		id: "a-shrink-over-the-boundary",
		by: "pools:late",
		what: "a rollback puts the columns back on the bytes that a late worker writes",
		find: `  const columnsOff = Math.max(regionOff + old._regionBytes, old._layoutFloor ?? 0);`,
		to: `  const columnsOff = regionOff + old._regionBytes;`
	},
	{
		id: "a-worker-that-ignores-the-move",
		by: "pools:late",
		what: "a worker that looks for its columns after the move writes to the new ones",
		find: `      if (Atomics.or(ctl, CTL_MOVED, 0) !== 0) return;
`,
		to: ``
	},
	{
		id: "a-host-that-does-not-say-that-it-moved",
		by: "pools:late",
		what: "the host moves the columns and sets no flag for the workers",
		find: `    Atomics.or(this._ctl, CTL_MOVED, 1);
`,
		to: ``
	},
	{
		id: "a-worker-that-trusts-the-row-count",
		by: "pools:late-crowd",
		what: "a late worker takes a row count past the room of its old columns",
		find: `arch.rows = Math.min(readEnabledCount(buffer, arch.descriptorOff), arch.rowCapacity);`,
		to: `arch.rows = readEnabledCount(buffer, arch.descriptorOff);`
	},
	{
		id: "a-move-that-leaves-empty-columns",
		by: "pools:late-wasm",
		what: "the columns with no row stay, and a late worker finds the rows that come later",
		find: `    const moved = archetypes.filter((arch) => arch.isBufferBacked && arch.hasColumns);`,
		to: `    const moved = archetypes.filter((arch) => arch.isBufferBacked && arch.hasColumns && arch.length > 0);`
	},
	{
		id: "a-refused-move-says-nothing",
		by: "pools:late-tight",
		what: "the columns could not move, and the error does not say that the world is not safe",
		find: `      if (this._waitForThreads(this._joinTimeoutMs)) return "";
      return `,
		to: `      if (this._waitForThreads(this._joinTimeoutMs)) return "";
      if (true) return "";
      return `
	},
	{
		id: "a-refused-move-that-does-not-wait",
		by: "pools:late-tight",
		what: "the columns could not move, and the pool calls the world unsafe although its thread ends in time",
		find: `      if (this._waitForThreads(this._joinTimeoutMs)) return "";
`,
		to: ``
	},
	{
		id: "an-own-memory-with-no-limit",
		by: "limits:given",
		what: "maxBytes does not hold on a WebAssembly.Memory of the caller",
		find: `        allocator: limitAllocator(
          wasmMemoryAllocator(arm.memory),
          declaredCap ?? storeBase + STORE_MAX_BYTE_OFFSET
        ),`,
		to: `        allocator: wasmMemoryAllocator(arm.memory),`
	},
	{
		id: "an-own-allocator-with-no-limit",
		by: "limits:given",
		what: "maxBytes does not hold on an allocator of the caller",
		find: `cap !== null ? limitAllocator(backing.allocator, cap) : backing.allocator`,
		to: `backing.allocator`
	},
	{
		id: "a-given-limit-of-one-page-more",
		by: "limits:given",
		what: "maxBytes on memory of the caller gives one page more",
		find: `    if (bytes > limitBytes) {`,
		to: `    if (bytes > limitBytes + 65536) {`
	},
	{
		id: "a-given-limit-that-is-one-byte-short",
		by: "limits:fits",
		what: "maxBytes on memory of the caller refuses its last byte",
		find: `    if (bytes > limitBytes) {`,
		to: `    if (bytes >= limitBytes) {`
	},
	{
		id: "a-limit-that-no-store-can-use",
		by: "limits:huge",
		what: "maxBytes takes twice the bytes that a store can use",
		find: `  if (value <= most) return;`,
		to: `  if (value <= 2 * most) return;`
	},
	{
		id: "a-count-that-sets-a-limit-on-the-heap",
		by: "limits:counted",
		what: "memory.entities sets a limit in bytes on the heap, from a guess of the size of an entity",
		find: `  const allocator = heapArrayBufferAllocator(declaredCap);`,
		to: `  const allocator = heapArrayBufferAllocator(declaredCap ?? (entities === void 0 ? void 0 : 4194304 + entities * 192));`
	},
	{
		id: "a-whole-share-for-each-new-archetype",
		by: "limits:counted",
		what: "each new archetype takes its share of memory.entities before it has the rows",
		find: `      initialCapacity: () => this._initialCapacity,`,
		to: `      initialCapacity: () => this._columnShare?.rows ?? this._initialCapacity,`
	},
	{
		id: "a-share-for-more-archetypes-than-expected",
		by: "limits:counted",
		what: "every archetype that outgrows its first rows gets a share of memory.entities",
		find: `    return given < share.archetypes ? share.rows : doubled;`,
		to: `    return given < Infinity ? share.rows : doubled;`
	},
	{
		id: "a-share-that-no-archetype-gets",
		by: "limits:counted",
		what: "an archetype that outgrows its first rows doubles them, whatever memory.entities says",
		find: `    return given < share.archetypes ? share.rows : doubled;`,
		to: `    return doubled;`
	},
	{
		id: "a-flush-that-forgets-the-shares-it-gives",
		by: "limits:counted",
		what: "a flush gives a share to each archetype that grows, because it does not count its own",
		find: `    for (const spec of grown) if (spec.newRowCapacity >= share.rows) given++;`,
		to: ``
	},
	{
		id: "a-count-that-sets-a-limit-on-shared-memory",
		by: "limits:counted",
		what: "memory.entities sets a limit in bytes on shared memory, from a guess of the size of an entity",
		find: `    const allocator2 = growableSabAllocator(declaredCap);`,
		to: `    const allocator2 = growableSabAllocator(declaredCap ?? (entities === void 0 ? void 0 : 4194304 + entities * 192));`
	},
	{
		id: "a-refusal-near-2-gib-with-no-code",
		by: "limits:brink",
		what: "a store that would pass 2 GiB throws an error with no code",
		find: "cause instanceof StoreCapExceededError || cause instanceof StoreLayoutOverflowError;",
		to: "cause instanceof StoreCapExceededError;"
	},
	{
		id: "a-world-at-byte-0-of-a-wasm-memory",
		by: "limits:zero",
		what: "a wasm memory takes a store base of 0",
		find: `  if (wasmBacking && given === 0) {`,
		to: `  if (false) {`
	},
	{
		id: "columns-over-the-pages-of-a-module",
		by: "limits:grown",
		what: "the store places columns over pages that something else added",
		find: `    if (base + cursor < to && base + spanFrom(cursor) > from) cursor = to - base;`,
		to: `    void [from, to, spanFrom];`
	},
	{
		id: "a-new-layout-over-the-pages-of-a-module",
		by: "limits:grown",
		what: "a store that lays out everything again covers pages that something else added",
		find: `  if (holdsForeignPage(allocator, storeBase, storeBase + totalBytes)) {`,
		to: `  if (false) {`
	},
	{
		id: "a-shrink-clears-the-pages-of-a-module",
		by: "limits:grown",
		what: "a rollback clears pages that something else added",
		find: `  for (const [from, to] of foreignPages(old._allocator)) {
    if (from - storeBase`,
		to: `  for (const [from, to] of []) {
    if (from - storeBase`
	},
	{
		id: "a-shrink-over-the-pages-of-a-module",
		by: "limits:grown",
		what: "a rollback places columns over pages that something else added",
		find: `  if (holdsForeignPage(old._allocator, storeBase + columnsOff, storeBase + newTotal)) return null;
`,
		to: ``
	},
	{
		id: "a-load-that-makes-its-archetypes-first",
		by: "limits:loads",
		what: "a load asks for the archetypes and then for the rows, so a refused one keeps the archetypes",
		find: `          (i, arch) => rows[i] - (arch === null ? 0 : arch.length),`,
		to: `          () => 0,`
	},
	{
		id: "a-batch-call-that-makes-its-archetype-first",
		by: "limits:aimed",
		what: "a batch call asks for its archetype and then for the rows, so a refused one keeps the archetype",
		find: `    this._archGraph.getOrCreateFromMasks([mask], () => src.length);`,
		to: `    this._archGraph.getOrCreateFromMasks([mask]);`
	},
	{
		id: "a-bundle-that-makes-its-archetypes-first",
		by: "limits:aimed",
		what: "spawnBundle asks for its archetypes and then for the row, so a refused one keeps the archetypes",
		find: `    this._archGraph.getOrCreateFromMasks(masks, (i) => i === last ? 1 : 0, slots);`,
		to: `    this._archGraph.getOrCreateFromMasks(masks);`
	},
	{
		id: "a-queued-spawn-that-asks-only-for-its-first-step",
		by: "limits:aimed",
		what: "a run makes the archetype of its first component before the one of all, so a refused run keeps it",
		find: `      const [id] = this._archGraph.getOrCreateFromMasks([mask], () => 1);
      tgt = archs[id];`,
		to: `      const first = src.mask.copyInto(new BitSet());
      if (!isSparseDef(defs[from])) first.set(defs[from].id);
      this._archGraph.getOrCreateFromMasks([first], () => 0);
      const [id] = this._archGraph.getOrCreateFromMasks([mask], () => 1);
      tgt = archs[id];`
	},
	{
		id: "a-queued-spawn-that-makes-its-archetypes-one-by-one",
		by: "limits:aimed",
		what: "a queued spawn asks for one archetype at a time, so a refused one keeps the first ones",
		find: `if (nextId === eid && i + 1 < n) {`,
		to: `if (false) {`
	},
	{
		id: "only-a-queued-spawn-lands-whole",
		by: "limits:aimed",
		what: "a queued add to an entity that has components can land in part",
		find: `if (nextId === eid && i + 1 < n) {`,
		to: `if (nextId === eid && i + 1 < n && entArch[idx] === this._emptyArchetypeId) {`
	},
	{
		id: "the-sparse-part-of-a-remove-goes-first",
		by: "limits:mixed",
		what: "a refused remove of dense and sparse components has taken the sparse ones",
		find: `        this._sparseStoreOf(def);
        sparse = true;`,
		to: `        this._sparseStoreOf(def).removeFrom(entityIndex, entityId);
        sparse = true;`
	},
	{
		id: "a-resize-that-does-not-ask-for-the-longer-columns",
		by: "limits:aimed",
		what: "a resize asks for the new archetypes and leaves out the longer columns of the old ones",
		find: `    ...grown.map((spec) => ({
      rowCapacity: spec.newRowCapacity,`,
		to: `    ...[].map((spec) => ({
      rowCapacity: spec.newRowCapacity,`
	},
	{
		id: "a-slot-index-copied-with-the-old-capacity",
		by: "limits:moved",
		what: "a slot index that grows gets its rows at the place of the old capacity",
		find: `  copy(entityIndexRowsOff(to, capacity), entityIndexRowsOff(from, oldCapacity));`,
		to: `  copy(entityIndexRowsOff(to, oldCapacity), entityIndexRowsOff(from, oldCapacity));`
	},
	{
		id: "a-moved-store-that-forgets-the-longer-columns",
		by: "limits:aimed",
		what: "a resize that moves the store as a whole gives a column its old length",
		find: `      rowCapacity: grown.get(archetypeId) ?? arch.rowCapacity,`,
		to: `      rowCapacity: arch.rowCapacity,`
	},
	{
		id: "a-moved-store-with-the-old-columns",
		by: "limits:moved",
		what: "a resize moves the store as a whole, and the archetypes keep their old columns",
		find: `  const { store } = reallocAndRepublish(old, specs, rows, allocator, plan.indexCapacity);
  return { store, viewsPreserved: false };`,
		to: `  const { store } = reallocAndRepublish(old, specs, rows, allocator, plan.indexCapacity);
  return { store, viewsPreserved: true };`
	},
	{
		id: "adds-that-keep-the-old-archetypes",
		by: "limits:moved",
		what: "the queued adds go on with the old archetypes of the entities after an archetype moved the store",
		find: `        tgtId = this._archResolveAdd(srcArchId, compId);
        entArch = this._entityArchetypes;
        entRow = this._entityRows;
        entGens = this._entityAllocator.generations;
`,
		to: `        tgtId = this._archResolveAdd(srcArchId, compId);
        entRow = this._entityRows;
        entGens = this._entityAllocator.generations;
`
	},
	{
		id: "a-reservation-that-keeps-the-old-archetypes",
		by: "limits:moved",
		what: "the adds of one entity go on with the old archetypes of the entities after their archetypes moved the store",
		find: `        const end = this._flushAddRun(i, eid, idx, settled);
        entArch = this._entityArchetypes;
        entRow = this._entityRows;
        entGens = this._entityAllocator.generations;
`,
		to: `        const end = this._flushAddRun(i, eid, idx, settled);
        entRow = this._entityRows;
        entGens = this._entityAllocator.generations;
`
	},
	{
		id: "adds-that-keep-the-old-rows",
		by: "limits:moved",
		what: "the queued adds go on with the old rows of the entities after an archetype moved the store",
		find: `        tgtId = this._archResolveAdd(srcArchId, compId);
        entArch = this._entityArchetypes;
        entRow = this._entityRows;
        entGens = this._entityAllocator.generations;
`,
		to: `        tgtId = this._archResolveAdd(srcArchId, compId);
        entArch = this._entityArchetypes;
        entGens = this._entityAllocator.generations;
`
	},
	{
		id: "a-reservation-that-keeps-the-old-rows",
		by: "limits:moved",
		what: "the adds of one entity go on with the old rows of the entities after their archetypes moved the store",
		find: `        const end = this._flushAddRun(i, eid, idx, settled);
        entArch = this._entityArchetypes;
        entRow = this._entityRows;
        entGens = this._entityAllocator.generations;
`,
		to: `        const end = this._flushAddRun(i, eid, idx, settled);
        entArch = this._entityArchetypes;
        entGens = this._entityAllocator.generations;
`
	},
	{
		id: "adds-that-keep-the-old-generations",
		by: "limits:moved",
		what: "the queued adds go on with the old generations of the entities after an archetype moved the store",
		find: `        tgtId = this._archResolveAdd(srcArchId, compId);
        entArch = this._entityArchetypes;
        entRow = this._entityRows;
        entGens = this._entityAllocator.generations;
`,
		to: `        tgtId = this._archResolveAdd(srcArchId, compId);
        entArch = this._entityArchetypes;
        entRow = this._entityRows;
`
	},
	{
		id: "a-reservation-that-keeps-the-old-generations",
		by: "limits:moved",
		what: "the adds of one entity go on with the old generations of the entities after their archetypes moved the store",
		find: `        const end = this._flushAddRun(i, eid, idx, settled);
        entArch = this._entityArchetypes;
        entRow = this._entityRows;
        entGens = this._entityAllocator.generations;
`,
		to: `        const end = this._flushAddRun(i, eid, idx, settled);
        entArch = this._entityArchetypes;
        entRow = this._entityRows;
`
	},
	{
		id: "removes-that-keep-the-old-archetypes",
		by: "limits:moved",
		what: "the queued removes go on with the old archetypes of the entities after an archetype moved the store",
		find: `        tgtId = this._archResolveRemove(srcArchId, compId);
        entArch = this._entityArchetypes;
        entRow = this._entityRows;
        entGens = this._entityAllocator.generations;
`,
		to: `        tgtId = this._archResolveRemove(srcArchId, compId);
        entRow = this._entityRows;
        entGens = this._entityAllocator.generations;
`
	},
	{
		id: "removes-that-keep-the-old-rows",
		by: "limits:moved",
		what: "the queued removes go on with the old rows of the entities after an archetype moved the store",
		find: `        tgtId = this._archResolveRemove(srcArchId, compId);
        entArch = this._entityArchetypes;
        entRow = this._entityRows;
        entGens = this._entityAllocator.generations;
`,
		to: `        tgtId = this._archResolveRemove(srcArchId, compId);
        entArch = this._entityArchetypes;
        entGens = this._entityAllocator.generations;
`
	},
	{
		id: "removes-that-keep-the-old-generations",
		by: "limits:moved",
		what: "the queued removes go on with the old generations of the entities after an archetype moved the store",
		find: `        tgtId = this._archResolveRemove(srcArchId, compId);
        entArch = this._entityArchetypes;
        entRow = this._entityRows;
        entGens = this._entityAllocator.generations;
`,
		to: `        tgtId = this._archResolveRemove(srcArchId, compId);
        entArch = this._entityArchetypes;
        entRow = this._entityRows;
`
	},
	// a world that names no limit
	{
		id: "a-default-limit-of-256-mib",
		by: "limits:defaults",
		what: "a world with no `maxBytes` stops at 256 MiB",
		find: `for (let maxBytes = STORE_MAX_BYTE_OFFSET; ; maxBytes /= 2) {`,
		to: `for (let maxBytes = 2 ** 28; ; maxBytes /= 2) {`
	},
	{
		id: "no-smaller-limit-when-the-runtime-refuses",
		by: "limits:defaults",
		what: "a world does not start in a runtime that refuses to reserve 2 GiB",
		find: `if (!(error instanceof RangeError) || maxBytes <= LEAST_RESERVED_BYTES) throw error;`,
		to: `throw error;`
	},
	{
		id: "a-limit-far-below-what-the-runtime-gives",
		by: "limits:defaults",
		what: "a world takes a small part of what the runtime gives",
		find: `for (let maxBytes = STORE_MAX_BYTE_OFFSET; ; maxBytes /= 2) {`,
		to: `for (let maxBytes = STORE_MAX_BYTE_OFFSET; ; maxBytes /= 16) {`
	},
	{
		id: "a-cap-that-the-runtime-did-not-give",
		by: "limits:defaults",
		what: "`memoryPlan.capBytes` says 2 GiB when the runtime gave less",
		find: `return { buffer: strategy.create(0, maxBytes), maxBytes };`,
		to: `return { buffer: strategy.create(0, maxBytes), maxBytes: STORE_MAX_BYTE_OFFSET };`
	},
	{
		id: "a-given-limit-that-gets-lower",
		by: "limits:defaults",
		what: "a `maxBytes` of the caller gets lower when the runtime refuses it",
		find: `  const most = givenMaxBytes === void 0 ? reserveMost(strategy) : null;
`,
		to: `  let most = givenMaxBytes === void 0 ? reserveMost(strategy) : null;
  try {
    if (most === null) strategy.create(0, givenMaxBytes);
  } catch {
    most = reserveMost(strategy);
  }
`
	},
	// the bytes of a history on WASM memory
	{
		id: "each-archetype-on-a-new-page",
		by: "limits:alike",
		what: "a new archetype on WASM memory starts at the end of the last page",
		find: `  let cursor = old.view.getUint32(STORE_HEADER_OFFSETS.capacity, true);
  for (const [from, to] of foreignPages`,
		to: `  let cursor = isReservedAtCap(old) ? old.view.getUint32(STORE_HEADER_OFFSETS.capacity, true) : old.buffer.byteLength - base;
  for (const [from, to] of foreignPages`
	},
	// one queued command, whole or not at all
	{
		id: "a-sparse-part-that-lands-first",
		by: "limits:aimed",
		what: "a refused `commands.add` leaves the sparse component that comes before the dense ones",
		find: `      if (isSparseDef(def)) continue;
      dense++;`,
		to: `      if (isSparseDef(def)) {
        this._sparseStoreOf(def).setRowFrom(idx, values, addValues[end]);
        continue;
      }
      dense++;`
	},
	// the systems that a world does not hold, or holds already
	{
		id: "a-world-that-takes-any-system",
		by: "pools:gone",
		devOnly: true,
		what: "a removed system goes back into the schedule",
		find: `    if (DEV) this._assertHoldsSystems(entries);
`,
		to: ``
	},
	{
		id: "an-entry-that-nobody-checks",
		by: "systems:lives",
		devOnly: true,
		what: "`addSystems` takes a removed or foreign system inside `{ system }`",
		find: `      const system = "system" in entry ? entry.system : entry;
      if (this._systems.has(system)) continue;`,
		to: `      const system = "system" in entry ? entry.system : entry;
      if ("system" in entry || this._systems.has(system)) continue;`
	},
	{
		id: "fine-systems-that-stay-after-a-refused-call",
		by: "systems:lives",
		devOnly: true,
		what: "`addSystems` adds the systems that come before the one it refuses",
		find: `    if (DEV) this._assertHoldsSystems(entries);
    this._schedule.addSystems(phase, ...entries);
`,
		to: `    this._schedule.addSystems(phase, ...entries);
    if (DEV) this._assertHoldsSystems(entries);
`
	},
	{
		id: "a-call-that-names-a-system-two-times",
		by: "systems:lives",
		devOnly: true,
		what: "`addSystems` runs a system two times when one call names it two times",
		find: `      const scheduled = this._phaseBySystem.has(system);
      if (scheduled || named.has(system)) {`,
		to: `      const scheduled = this._phaseBySystem.has(system);
      if (scheduled) {`
	},
	{
		id: "a-scheduled-system-that-comes-again",
		by: "systems:lives",
		devOnly: true,
		what: "`addSystems` runs a system two times when it is scheduled already",
		find: `      const scheduled = this._phaseBySystem.has(system);
      if (scheduled || named.has(system)) {`,
		to: `      const scheduled = this._phaseBySystem.has(system);
      if (named.has(system)) {`
	},
	// the order of the systems, their conditions and their hooks
	{
		id: "a-before-that-is-ignored",
		by: "systems:order",
		what: "a system that is `before` another one can run after it",
		find: `edges.get(source).push(target);`,
		to: ``
	},
	{
		id: "an-after-that-means-before",
		by: "systems:order",
		what: "`after` puts the system before its target",
		find: `edges.get(target).push(source);`,
		to: `edges.get(source).push(target);`
	},
	{
		id: "a-set-with-no-order",
		by: "systems:order",
		what: "the order of `configureSet` reaches no member",
		find: `if (ord === void 0) continue;`,
		to: `continue;`
	},
	{
		id: "a-tie-that-goes-to-the-last",
		by: "systems:order",
		what: "systems with no constraint run in the reverse order of their add",
		find: `insertionOrder.get(a) - insertionOrder.get(b)`,
		to: `insertionOrder.get(b) - insertionOrder.get(a)`
	},
	{
		id: "an-order-that-comes-too-late",
		by: "systems:order",
		what: "an order of a set waits until the phase has another reason to sort",
		find: `ord.after.add(t);
      this._invalidatePlans();`,
		to: `ord.after.add(t);`
	},
	{
		id: "a-removal-that-drops-the-last",
		by: "systems:order",
		what: "`removeSystem` takes the last system of the phase, not the one it names",
		find: `nodes[index] = nodes[last];`,
		to: ``
	},
	{
		id: "a-removal-that-keeps-the-plan",
		by: "systems:order",
		what: "a removed system stays in the sorted plan of its phase",
		find: `    this._gatedSystems.delete(system);
    this._invalidatePlans();`,
		to: `    this._gatedSystems.delete(system);`
	},
	{
		id: "a-fixed-loop-that-never-sleeps",
		by: "systems:order",
		what: "the fixed time still adds up after the last fixed system went",
		find: `this._fixedSystemCount--;`,
		to: `;`
	},
	{
		id: "a-condition-of-a-set-that-nobody-reads",
		by: "systems:order",
		what: "a member runs when the condition of its set is false",
		find: `if (node.looks[s] < 0) return false;`,
		to: ``
	},
	{
		id: "one-condition-of-many",
		by: "systems:order",
		what: "only the first condition of `runIf` counts",
		find: `if (!ok) return false;`,
		to: `return ok;`
	},
	{
		id: "a-condition-that-ends-the-phase",
		by: "systems:order",
		what: "a false condition also stops the systems that come after",
		find: `phaseRun))
          continue;`,
		to: `phaseRun))
          break;`
	},
	{
		id: "an-onadded-that-runs-again",
		by: "systems:inside",
		what: "`onAdded` runs two times",
		find: "system.onAdded.call(system.self, ctx);",
		to: `system.onAdded.call(system.self, ctx);
      system.onAdded.call(system.self, ctx);`
	},
	{
		id: "an-onremoved-that-nobody-calls",
		by: "systems:order",
		what: "`removeSystem` does not call `onRemoved`",
		find: `system.onRemoved?.call(system.self);`,
		to: ``
	},
	{
		id: "a-parallel-that-only-an-own-property-sets",
		by: "systems:configs",
		what: "a `parallel` that a config inherits is ignored",
		find: `if (parallel === void 0) return void 0;`,
		to: `if (parallel === void 0 || !Object.hasOwn(config, "parallel")) return void 0;`
	},
	{
		id: "a-removed-system-that-comes-back",
		by: "systems:lives",
		devOnly: true,
		what: "`addSystems` takes a system back that `removeSystem` took",
		find: `if (this._systems.has(system)) continue;`,
		to: `if (this._systems.has(system) || this._schedule.wasRemoved(system)) continue;`
	},
	{
		id: "an-onadded-that-only-an-own-property-sets",
		by: "systems:configs",
		what: "an `onAdded` that a config inherits is ignored",
		find: `onAdded: config.onAdded,`,
		to: `onAdded: Object.hasOwn(config, "onAdded") ? config.onAdded : void 0,`
	},
	{
		id: "a-backend-handle-that-only-an-own-property-sets",
		by: "systems:configs",
		what: "a `backendHandle` that a config inherits is ignored",
		find: `backendHandle: config.backendHandle,`,
		to: `backendHandle: Object.hasOwn(config, "backendHandle") ? config.backendHandle : void 0,`
	},
	{
		id: "an-fn-with-no-this",
		by: "systems:configs",
		what: "`fn` of a config runs with no `this`",
		find: `fn.call(self, ctx, deltaTime);`,
		to: `fn(ctx, deltaTime);`
	},
	{
		id: "an-onadded-with-no-this",
		by: "systems:configs",
		what: "`onAdded` runs with no `this`",
		find: "system.onAdded.call(system.self, ctx);",
		to: "system.onAdded.call(void 0, ctx);"
	},
	{
		id: "an-onremoved-with-no-this",
		by: "systems:configs",
		what: "`onRemoved` runs with no `this` in `removeSystem`",
		find: `system.onRemoved?.call(system.self);`,
		to: `system.onRemoved?.call(void 0);`
	},
	{
		id: "a-dispose-hook-with-no-this",
		by: "systems:configs",
		what: "`dispose` of a config runs with no `this`",
		find: `descriptor.dispose?.call(descriptor.self)`,
		to: `descriptor.dispose?.call(void 0)`
	},
	{
		id: "an-onremoved-with-no-this-at-the-end",
		by: "systems:configs",
		what: "`onRemoved` runs with no `this` in `ecs.dispose()`",
		find: `descriptor.onRemoved?.call(descriptor.self)`,
		to: `descriptor.onRemoved?.call(void 0)`
	},
	{
		id: "a-removed-system-that-still-runs",
		by: "systems:due",
		what: "a system that its running phase still has to run runs after `removeSystem`",
		find: `if (due !== -1) running[due] = void 0;`,
		to: ``
	},
	{
		id: "a-disposed-world-that-still-runs",
		by: "systems:due",
		what: "the rest of a phase runs after `ecs.dispose()`",
		find: `phase.running?.sorted.fill(void 0);`,
		to: ``
	},
	{
		id: "a-condition-that-removes-too-late",
		by: "systems:due",
		what: "a system runs after its own condition removed it",
		find: `if (sorted[i] === void 0) continue;`,
		to: ``
	},
	{
		id: "a-hook-of-a-system-that-is-still-there",
		by: "systems:ends",
		what: "`onRemoved` runs before the system leaves the world, so it can run again",
		find: `system.onRemoved?.call(system.self);`,
		to: `this._systems.add(system);
    system.onRemoved?.call(system.self);
    this._systems.delete(system);`
	},
	{
		id: "a-dispose-of-a-system-that-is-still-there",
		by: "systems:ends",
		what: "`ecs.dispose()` runs the hooks before the system leaves the world",
		find: `this._systems.delete(descriptor);`,
		to: ``
	},
	{
		id: "a-dispose-that-ends-at-the-first-error",
		by: "systems:breaks",
		what: "`ecs.dispose()` runs no hook after one that threw",
		find: `faults.push(error);`,
		to: `faults.push(error);
        throw error;`
	},
	{
		id: "a-dispose-that-throws-the-last-error",
		by: "systems:breaks",
		what: "`ecs.dispose()` throws the last error of its hooks",
		find: `if (faults.length > 0) throw faults[0];`,
		to: `if (faults.length > 0) throw faults.at(-1);`
	},
	{
		id: "a-dispose-that-hides-its-errors",
		by: "systems:breaks",
		what: "nobody gets the error of a hook in `ecs.dispose()`",
		find: `if (faults.length > 0) throw faults[0];`,
		to: ``
	},
	{
		id: "a-schedule-that-stays-after-an-error",
		by: "systems:breaks",
		what: "`ecs.dispose()` leaves the schedule after a hook threw",
		find: `this._schedule.clear();
    if (faults.length > 0)`,
		to: `if (faults.length === 0) this._schedule.clear();
    if (faults.length > 0)`
	},
	{
		id: "an-onremoved-that-an-error-skips",
		by: "systems:breaks",
		what: "`ecs.dispose()` runs no `onRemoved` after a hook threw",
		find: `attempt(() => descriptor.onRemoved?.call(descriptor.self));`,
		to: `if (faults.length === 0) attempt(() => descriptor.onRemoved?.call(descriptor.self));`
	},
	{
		id: "a-world-that-an-error-keeps",
		by: "systems:breaks",
		what: "a world is not disposed after a hook threw in `ecs.dispose()`",
		find: `if (faults.length > 0) throw faults[0];`,
		to: `this._disposed = faults.length === 0;
    if (faults.length > 0) throw faults[0];`
	},
	{
		id: "a-removal-that-hides-its-error",
		by: "systems:breaks",
		what: "nobody gets the error of an `onRemoved` in `removeSystem`",
		find: `system.onRemoved?.call(system.self);`,
		to: `try {
      system.onRemoved?.call(system.self);
    } catch {
    }`
	},
	{
		id: "a-removal-that-an-error-undoes",
		by: "systems:breaks",
		what: "a system stays when its `onRemoved` throws in `removeSystem`",
		find: `system.onRemoved?.call(system.self);`,
		to: `try {
      system.onRemoved?.call(system.self);
    } catch (error) {
      this._systems.add(system);
      throw error;
    }`
	},
	{
		id: "a-runif-list-of-the-caller",
		by: "systems:lists",
		what: "an entry keeps the `runIf` array of the caller",
		find: `toArray(entry.runIf)`,
		to: `(Array.isArray(entry.runIf) ? entry.runIf : toArray(entry.runIf))`
	},
	{
		id: "a-set-list-of-the-caller",
		by: "systems:lists",
		what: "an entry keeps the `set` array of the caller",
		find: `toArray(entry.set)`,
		to: `(Array.isArray(entry.set) ? entry.set : toArray(entry.set))`
	},
	{
		id: "a-writes-list-of-the-caller",
		by: "changes:lists",
		what: "a system keeps the `writes` array of the caller",
		find: `writes: copyList(config.writes),`,
		to: `writes: config.writes,`
	},
	{
		id: "a-writes-list-of-a-pool",
		by: "changes:pool-lists",
		what: `a parallel system keeps the \`writes\` array that it gets`,
		find: "writes: copyList(config.writes),",
		to: "writes: config.writes,"
	},
	// the observers of a round
	{
		id: "a-disposed-observer-that-leaves-its-flag",
		by: "observers:calm",
		what: "a component stays tracked after its last observer went",
		find: `this._reconfigureComponent(entry.cid);`,
		to: ``
	},
	{
		id: "an-observer-order-with-no-access",
		by: "observers:calm",
		what: "an observer that reads a component can come before the one that writes it",
		find: `consumer.reads.has(w)`,
		to: `false`
	},
	{
		id: "a-tie-of-observers-by-age",
		by: "observers:calm",
		what: "the component of an observer does not count for a tie",
		find: `a.cid - b.cid || `,
		to: ``
	},
	{
		id: "calls-in-the-order-of-the-commands",
		by: "observers:flush",
		what: "one observer gets its entities in the order of the commands",
		find: `const config = obs.config;
    this._radixOut = radixSortByIndex(eids, this._radixOut, this._radixC0, this._radixC1);`,
		to: `const config = obs.config;`
	},
	{
		id: "a-yieldexisting-that-yields-nothing",
		by: "observers:flush",
		what: "`yieldExisting` gives no call",
		find: `this._yieldExisting(entry)`,
		to: `void 0`
	},
	{
		id: "a-sparse-dispose-that-takes-its-sibling",
		by: "observers:calm",
		what: "the sparse component is untracked while another observer listens",
		find: `[k].sid === sid) left = true`,
		to: `[k].sid === sid) left = false`
	},
	{
		id: "a-flag-of-the-last-observer",
		by: "observers:calm",
		what: "only the newest observer of a component decides whether it is tracked",
		find: `if (e.onSetEntity !== void 0) trackDirty = true;`,
		to: `trackDirty = e.onSetEntity !== void 0;`
	},
	{
		id: "a-round-that-comes-again",
		by: "observers:calm",
		what: "an `onSet` round reports the entities of the round before it",
		find: `drained.clear();`,
		to: ``
	},
	{
		id: "a-throw-that-ends-the-turn",
		by: "observers:throws",
		what: "a callback that throws takes the other calls of its observer away",
		find: `fn.call(config, unsafeCast(eid), this._ctx);`,
		to: `try {
              fn.call(config, unsafeCast(eid), this._ctx);
            } catch (error) {
              i = eids.length;
              throw error;
            }`
	},
	{
		id: "an-error-that-takes-the-place-of-the-first",
		by: "observers:throws",
		what: "the last error of a round is the one that the caller gets",
		find: `this._fault ??= { error };`,
		to: `this._fault = { error };`
	},
	{
		id: "a-flush-that-keeps-its-commands",
		by: "observers:throws",
		what: "the commands that wait behind a callback that threw still land",
		find: `this._drain();
    } catch (error) {
      this._recover();`,
		to: `this._drain();
    } catch (error) {`
	},
	{
		id: "a-grain-that-only-an-own-property-sets",
		by: "observers:objects",
		what: "a `granularity` that a config inherits is ignored",
		find: `const isEntitySet = onSet !== void 0 && granularity`,
		to: `const isEntitySet = onSet !== void 0 && Object.hasOwn(config, "granularity") && granularity`
	},
	{
		id: "a-yieldexisting-that-only-an-own-property-sets",
		by: "observers:objects",
		what: "a `yieldExisting` that a config inherits is ignored",
		find: `config.yieldExisting ?? `,
		to: `(Object.hasOwn(config, "yieldExisting") ? config.yieldExisting : void 0) ?? `
	},
	{
		id: "a-disposed-observer-that-still-hears",
		by: "observers:flush",
		what: "a structural observer gets the rest of the round after its `dispose()`",
		find: `while (i < eids.length && !obs.disposed) {
            const eid = eids[i++];
            fn.call(`,
		to: `while (i < eids.length) {
            const eid = eids[i++];
            fn.call(`
	},
	{
		id: "a-disposed-observer-that-still-hears-a-write",
		by: "observers:dense",
		what: "an entity observer gets the rest of the round after its `dispose()`",
		find: `while ((i < n || j < m) && !obs.disposed) {
            let eid;`,
		to: `while (i < n || j < m) {
            let eid;`
	},
	{
		id: "a-disposed-observer-that-still-hears-an-archetype",
		by: "observers:dense",
		what: "an archetype observer gets the rest of the round after its `dispose()`",
		find: "if (obs.disposed || arch.entityCount === 0) return;",
		to: "if (arch.entityCount === 0) return;"
	},
	{
		id: "a-disposed-sparse-observer-that-still-hears",
		by: "observers:sparse",
		what: "a sparse observer gets the rest of the round after its `dispose()`",
		find: `while (i < eids.length && !obs.disposed) {
            const eid = eids[i++];
            if (!this`,
		to: `while (i < eids.length) {
            const eid = eids[i++];
            if (!this`
	},
	{
		id: "a-sparse-dispose-that-moves-the-others",
		by: "observers:sparse",
		what: "a sparse `dispose()` takes an observer out of the list that the round walks",
		find: `this._sparseEntries = this._sparseEntries.filter((other) => other !== entry);`,
		to: `this._sparseEntries.splice(this._sparseEntries.indexOf(entry), 1);`
	},
	{
		id: "a-sparse-observer-that-joins-the-round",
		by: "observers:sparse",
		what: "a sparse observer that a sparse callback makes hears the running round",
		find: `this._sparseEntries = [...this._sparseEntries, entry];`,
		to: `this._sparseEntries.push(entry);`
	},
	{
		id: "a-sparse-list-that-is-taken-too-late",
		by: "observers:mixed",
		what: "a sparse observer that a dense callback makes hears the running round",
		find: `if (sparse.length !== 0) {`,
		to: `for (const entry of this._sparseEntries) if (!sparse.includes(entry)) sparse.push(entry);
    if (sparse.length !== 0) {`
	},
	{
		id: "an-observe-that-throws-and-stays",
		by: "observers:broken",
		what: "an `observe()` whose callback throws leaves its observer",
		find: `this._yieldExisting(entry);
    } catch (error) {
      dispose();`,
		to: `this._yieldExisting(entry);
    } catch (error) {`
	},
	{
		id: "a-sparse-observe-that-throws-and-stays",
		by: "observers:broken",
		what: "a sparse `observe()` that is refused leaves its observer",
		find: `sid, true);
    } catch (error) {
      dispose();`,
		to: `sid, true);
    } catch (error) {`
	},
	{
		id: "a-structural-callback-with-no-this",
		by: "observers:objects",
		what: "the structural callbacks run with no `this`",
		find: `fn.call(config, unsafeCast(eid), this._ctx);`,
		to: `fn(unsafeCast(eid), this._ctx);`
	},
	{
		id: "an-onset-with-no-this",
		by: "observers:objects",
		what: "`onSet` with entity grain runs with no `this`",
		find: `fn.call(config, eid, this._ctx);
            if (DEV) this._store.trace?.observerFired("set", obs.cid,`,
		to: `fn(eid, this._ctx);
            if (DEV) this._store.trace?.observerFired("set", obs.cid,`
	},
	{
		id: "a-sparse-onset-with-no-this",
		by: "observers:objects",
		what: "`onSet` of a sparse component runs with no `this`",
		find: `fn.call(config, eid, this._ctx);
            if (DEV) this._store.trace?.observerFired("set", obs.sid,`,
		to: `fn(eid, this._ctx);
            if (DEV) this._store.trace?.observerFired("set", obs.sid,`
	},
	{
		id: "an-archetype-onset-with-no-this",
		by: "observers:objects",
		what: "`onSet` with archetype grain runs with no `this`",
		find: `fn.call(obs.config, arch, this._ctx);`,
		to: `fn(arch, this._ctx);`
	},
	{
		id: "a-yieldexisting-with-no-this",
		by: "observers:objects",
		what: "the `onAdd` calls of `yieldExisting` run with no `this`",
		find: "fn.call(obs.config, eid, this._ctx);",
		to: "fn(eid, this._ctx);"
	},
	{
		id: "an-access-that-only-an-own-property-sets",
		by: "observers:objects",
		what: "an `access` list that an observer inherits is ignored",
		find: `const value = access[term] ?? `,
		to: `const value = (Object.hasOwn(access, term) ? access[term] : void 0) ?? `
	},
	// the events and their readers
	{
		id: "events-in-the-wrong-order",
		by: "events:frames",
		what: "a column holds the newest event first",
		find: `cols[i].push(values[names[i]])`,
		to: `cols[i].unshift(values[names[i]])`
	},
	{
		id: "a-read-that-starts-at-the-first-event",
		by: "events:frames",
		what: "`ctx.readEvents` gives events that the reader already got",
		find: `let since = this.lastRunTick;`,
		to: `let since = 0;`
	},
	{
		id: "a-late-emit-that-an-open-reader-misses",
		by: "events:before",
		what: "a joined copy is not renewed when somebody emits",
		find: `_showLast() {`,
		to: `_showLast() {
    return;`
	},
	{
		id: "a-joined-copy-that-is-used-again-too-early",
		by: "events:frames",
		what: "a joined copy goes to another start while a run still holds it",
		find: `before.held) {
      rows = this._spare.pop() ??`,
		to: `before.held) {
      rows = (open.length > 0 && open[0] !== before ? (open[0].cut(0), open.shift()) : this._spare.pop()) ??`
	},
	{
		id: "a-joined-copy-with-another-start",
		by: "events:frames",
		what: "a reader gets the open copy of another start",
		find: "if (open[i].first === start && !open[i].held)",
		to: "if (open[i].first >= start && !open[i].held)"
	},
	{
		id: "a-joined-copy-that-stays-open",
		by: "events:throws",
		what: "an update starts and a joined copy keeps its rows",
		find: `if (rows === this._before) rows.cut(rows.count);`,
		to: `if (rows === this._before) ;`
	},
	{
		id: "a-position-in-only-the-channels-that-a-run-read",
		by: "events:before",
		what: "a run that does not read a channel keeps its position there",
		find: `ctx.lastRunTick = this._lastRunTicks[slots[i]];`,
		to: `ctx.lastRunTick = this._lastRunTicks[slots[i]];
      ctx.placesNow = (this.placesOf ??= new WeakMap()).get(desc) ?? /* @__PURE__ */ new Map();
      this.placesOf.set(desc, ctx.placesNow);
      ctx.placesTick = ctx.lastRunTick;
      if (!Object.hasOwn(ctx, "readEvents")) {
        const read = ctx.readEvents;
        ctx.readEvents = function(key) {
          const was = this.lastRunTick;
          if (was === 0 || was !== this.placesTick || this.memberTick !== -1) return read.call(this, key);
          const place = this.placesNow.get(key) ?? { run: 0, from: 0, to: 0 };
          if (place.run !== was) Object.assign(place, { run: was, from: place.to });
          place.to = this.changeTick;
          this.placesNow.set(key, place);
          this.lastRunTick = place.from;
          try {
            return read.call(this, key);
          } finally {
            this.lastRunTick = was;
          }
        };
      }`
	},
	{
		id: "an-event-that-nobody-ends",
		by: "events:frames",
		what: "an update starts and the events of the one before the last stay",
		find: `if (before.count > 0) this._gone = before.lastTick;
    before.cut(0);`,
		to: `if (before.count > 0) this._gone = before.lastTick;`
	},
	{
		id: "an-event-that-waits-for-everybody-as-for-a-step",
		by: "events:waits",
		what: "a reader outside the fixed loop gets an event that only a step still waits for",
		find: `return this._from(Math.max(this._before.first, this._indexAfter(since)));`,
		to: `return this._from(this._indexAfter(since));`
	},
	{
		id: "a-host-that-reads-what-waits-for-a-step",
		by: "events:steps",
		what: "the host gets an event that only a step still waits for",
		find: `return this._from(Math.max(this._before.first, this._hostStart));`,
		to: `return this._from(this._hostStart);`
	},
	{
		id: "an-event-that-an-update-forgets-to-list",
		by: "events:frames",
		what: "an update takes a channel with one event from its list",
		find: `if (channel.count > 0) listed[kept++] = listed[i];`,
		to: `if (channel.count > 1) listed[kept++] = listed[i];`
	},
	{
		id: "a-host-that-gets-an-event-again",
		by: "events:frames",
		what: "the read of the host does not move its position",
		find: `this._hostRead = this._now.first + this._now.count;
    return`,
		to: `return`
	},
	{
		id: "a-second-host-read-that-gets-nothing",
		by: "events:frames",
		what: "a second read of the host in one stretch starts after the first",
		find: `if (this._hostRun !== run) {`,
		to: `{`
	},
	{
		id: "a-host-stretch-that-spans-the-update",
		by: "events:frames",
		what: "an update starts no new stretch of the host",
		find: `beginUpdate(dt, steps) {
    this._hostRun++;`,
		to: `beginUpdate(dt, steps) {`
	},
	{
		id: "a-host-stretch-that-goes-on-after-the-update",
		by: "events:frames",
		what: "the end of an update starts no new stretch of the host",
		find: `endUpdate(whole) {
    this._hostRun++;`,
		to: `endUpdate(whole) {`
	},
	{
		id: "an-event-that-does-not-wait-for-a-step",
		by: "events:waits",
		what: "an update ends an event that no step got",
		find: `const inBefore = before.upTo(step);`,
		to: `const inBefore = before.count;`
	},
	{
		id: "an-event-that-outlives-its-step",
		by: "events:steps",
		what: "a step gets an event from before the last whole step",
		find: `this._floor = this._lastStep;
    this._stepStart`,
		to: `this._stepStart`
	},
	{
		id: "a-step-that-starts-at-its-end",
		by: "events:steps",
		what: "an event from a step counts as from before that step",
		find: `this._lastStep = this._stepStart;`,
		to: `this._lastStep = this._host.changeTick;`
	},
	{
		id: "a-step-that-does-not-count",
		by: "events:steps",
		what: "a whole step ends no event",
		find: `this._lastStep = this._stepStart;`,
		to: `;`
	},
	{
		id: "a-step-that-a-throw-takes-back",
		by: "events:throws",
		what: "a step that ended does not count when its update throws later",
		find: `if (!whole) this.dropAfter(0);`,
		to: `if (!whole) {
      this.dropAfter(0);
      this._lastStep = this._floor;
    }`
	},
	{
		id: "an-older-event-that-a-step-does-not-end",
		by: "events:worlds",
		devOnly: true,
		what: "the events that waited for more than one update stay after a whole step",
		find: `older.count > 0 && older.lastTick <= step`,
		to: `false`
	},
	{
		id: "a-world-with-no-steps-that-waits-for-one",
		by: "events:joins",
		what: "an event waits for a step in a world with no system in the fixed loop",
		find: `events2.beginUpdate(dt, this._schedule.hasFixedSystems())`,
		to: `events2.beginUpdate(dt, true)`
	},
	{
		id: "a-world-with-steps-that-waits-for-none",
		by: "events:waits",
		what: "no event waits for a step",
		find: `events2.beginUpdate(dt, this._schedule.hasFixedSystems())`,
		to: `events2.beginUpdate(dt, false)`
	},
	{
		id: "a-pause-that-is-none",
		by: "events:pauses",
		what: "an event from a pause waits for a step",
		find: `Math.max(inBefore, before.upTo(pause))`,
		to: `before.count`
	},
	{
		id: "a-pause-that-starts-again-in-each-update",
		by: "events:pauses",
		what: "each update with `dt` 0 moves the start of the pause",
		find: `else if (this._pausedAfter === Infinity) this._pausedAfter`,
		to: `else this._pausedAfter`
	},
	{
		id: "a-pause-that-never-ends",
		by: "events:pauses",
		what: "an update with `dt` above 0 does not end the pause",
		find: `if (dt > 0) this._pausedAfter = Infinity;`,
		to: `if (false) ;`
	},
	{
		id: "a-pause-that-ends-before-the-walk",
		by: "events:pauses",
		what: "the end of the pause also keeps the events that rule 6 has ended",
		find: `const channels = this._channels;
    const listed = this._listed;
    let kept = 0;`,
		to: `if (dt > 0) this._pausedAfter = Infinity;
    const channels = this._channels;
    const listed = this._listed;
    let kept = 0;`
	},
	{
		id: "a-startup-that-drops-the-events-of-ended-phases",
		by: "events:restarts",
		what: "`startup()` throws and drops the events of the phases that ended",
		find: `events2.dropAfter(keptTick)`,
		to: `events2.dropAfter(0)`
	},
	{
		id: "a-startup-that-keeps-the-events-of-a-thrown-phase",
		by: "events:restarts",
		what: "`startup()` throws and keeps the events of the phase that threw",
		find: `if (events2 !== null) events2.dropAfter(keptTick);`,
		to: `;`
	},
	{
		id: "a-phase-that-does-not-count-as-ended",
		by: "events:restarts",
		what: "the end of a startup phase does not save its events",
		find: `this._schedule.runStartup(this._ctx, keepEvents)`,
		to: `this._schedule.runStartup(this._ctx)`
	},
	{
		id: "an-onadded-that-does-not-count-as-ended",
		by: "events:restarts",
		what: "the end of an `onAdded` hook does not save its events",
		find: `this._store.beginFrame();
        keepEvents();`,
		to: `this._store.beginFrame();`
	},
	{
		id: "a-startup-that-ends-its-events",
		by: "events:early",
		what: "the end of `startup()` drops each event",
		find: `this._schedule.runStartup(this._ctx, keepEvents);
      done = true;`,
		to: `this._schedule.runStartup(this._ctx, keepEvents);
      if (events2 !== null) events2.clear();
      done = true;`
	},
	{
		id: "a-skipped-system-that-moves",
		by: "events:skips",
		what: "a system that `runIf` skipped loses the events of that update",
		find: `this._lastRunTicks[slots[i]], phaseRun))
          continue;`,
		to: `this._lastRunTicks[slots[i]], phaseRun)) {
          this._lastRunTicks[slots[i]] = ctx.changeTick;
          continue;
        }`
	},
	{
		id: "a-set-condition-that-reads-for-its-last-look",
		by: "events:peeks",
		what: "a condition of a set reads the events after its own last look",
		find: `ctx.memberTick = tick;`,
		to: `;`
	},
	{
		id: "a-set-condition-that-reads-once-for-all-members",
		by: "events:peeks",
		what: "a condition of a set reads one time for members with other last runs",
		find: `ticks[m] = ctx.memberRead ? tick : -1;`,
		to: `ticks[m] = -1;`
	},
	{
		id: "an-event-from-the-tail-that-is-lost",
		by: "events:effects",
		what: "`update()` drops what an `onSet` or an effect emits",
		find: `this._updateEndTick = this._store.advanceChangeTick() - 1;
      settled = true;`,
		to: `this._updateEndTick = this._store.advanceChangeTick() - 1;
      if (events2 !== null) events2.dropAfter(setTick - 1);
      settled = true;`
	},
	{
		id: "an-observer-that-reads-with-the-position-of-the-system",
		by: "events:watchers",
		what: "an observer of adds and removes reads with the position of its caller",
		find: `const callerTick = this._ctx.lastRunTick;
      const faults = this._faultCount;
      this._ctx.lastRunTick = obs.lastRunTick;`,
		to: `const callerTick = this._ctx.lastRunTick;
      const faults = this._faultCount;`
	},
	{
		id: "a-thrown-update-that-keeps-its-events",
		by: "events:throws",
		what: "an update that throws keeps the events emitted in it",
		find: `if (!whole) this.dropAfter(0);`,
		to: `;`
	},
	{
		id: "a-thrown-update-that-counts-as-whole",
		by: "events:throws",
		what: "an update that throws ends the events of the one before",
		find: `this._whole = whole;`,
		to: `this._whole = true;`
	},
	{
		id: "a-thrown-update-that-loses-the-events-of-the-host",
		by: "events:throws",
		what: "an update after a throw drops what the host emitted between them",
		find: `this._before.append(this._now, 0, this._now.count);`,
		to: `;`
	},
	{
		id: "a-host-position-past-the-events-that-a-throw-dropped",
		by: "events:throws",
		what: "the host does not get the events in the place of dropped ones",
		find: `this._hostRead = Math.min(this._hostRead, this._now.first + this._now.count);`,
		to: `;`
	},
	{
		id: "a-host-read-that-a-throw-takes-back",
		by: "events:throws",
		what: "the host gets again what it read in an update that threw",
		find: `this._hostRead = Math.min(this._hostRead, this._now.first + this._now.count);`,
		to: `this._hostRead = Math.min(this._hostRead, this._hostStart);`
	},
	{
		id: "a-thrown-run-that-moves-the-position",
		by: "events:throws",
		what: "a system that throws has had its events",
		find: `if (DEV) ctx.trace?.systemEnd(desc);`,
		to: `this._lastRunTicks[slots[i]] = ctx.changeTick;
        if (DEV) ctx.trace?.systemEnd(desc);`
	},
	{
		id: "a-thrown-callback-that-moves-the-position",
		by: "events:throws",
		what: "an observer that throws has had its events",
		find: "if (ok && !obs.disposed) obs.lastRunTick = tick;",
		to: "if (!obs.disposed) obs.lastRunTick = tick;"
	},
	{
		id: "a-callback-that-does-not-move-the-position",
		by: "events:watchers",
		what: "an observer gets the same events again",
		find: "if (ok && !obs.disposed) obs.lastRunTick = tick;",
		to: ""
	},
	{
		id: "a-transact-that-loses-the-events",
		by: "events:throws",
		what: "a `transact` that throws drops the events from before the frame",
		find: `for (const putBack of channels) putBack();`,
		to: `;`
	},
	{
		id: "a-transact-that-keeps-the-events",
		by: "events:throws",
		what: "the events that `transact` puts back are never dropped",
		find: `putBack();
      this._listAll();`,
		to: `putBack();`
	},
	{
		id: "a-transact-that-puts-back-the-events-and-not-the-positions",
		by: "events:throws",
		what: "a `transact` that throws leaves the positions of the systems after the frame",
		find: `this._lastRunTicks[i] = saved[i];`,
		to: `;`
	},
	{
		id: "a-transact-that-leaves-the-positions-of-observers",
		by: "events:throws",
		what: "a `transact` that throws leaves the positions of the observers after the frame",
		find: `for (const [entry, tick] of runs) entry.lastRunTick = tick;`,
		to: ``
	},
	{
		id: "a-transact-that-moves-the-host",
		by: "events:throws",
		what: "a `transact` that throws leaves the position of the host after the frame",
		find: `Object.assign(this, { _hostRead, _hostStart, _hostRun, _gone, _goneInStep });`,
		to: `Object.assign(this, { _hostStart, _hostRun, _gone, _goneInStep });`
	},
	{
		id: "a-transact-that-ends-the-stretch-of-the-host",
		by: "events:throws",
		what: "a `transact` that throws starts a new stretch of the host",
		find: `Object.assign(this, { _hostRun, _whole, _pausedAfter, _lastStep, _floor });`,
		to: `Object.assign(this, { _whole, _pausedAfter, _lastStep, _floor });`
	},
	{
		id: "a-transact-that-leaves-the-pause",
		by: "events:throws",
		what: "a `transact` that throws leaves the pause of the frame",
		find: `Object.assign(this, { _hostRun, _whole, _pausedAfter, _lastStep, _floor });`,
		to: `Object.assign(this, { _hostRun, _whole, _lastStep, _floor });`
	},
	{
		id: "a-transact-that-leaves-the-steps",
		by: "events:throws",
		what: "a `transact` that throws keeps the steps of the frame",
		find: `Object.assign(this, { _hostRun, _whole, _pausedAfter, _lastStep, _floor });`,
		to: `Object.assign(this, { _hostRun, _whole, _pausedAfter, _floor });`
	},
	{
		id: "a-transact-that-breaks-the-update-before",
		by: "events:throws",
		what: "after a `transact` that throws the update before it is no whole one",
		find: `Object.assign(this, { _hostRun, _whole, _pausedAfter, _lastStep, _floor });`,
		to: `Object.assign(this, { _hostRun, _pausedAfter, _lastStep, _floor });`
	},
	{
		id: "a-transact-that-forgets-what-was-missed",
		by: "events:throws",
		devOnly: true,
		what: "a `transact` that throws forgets which events are gone",
		find: `Object.assign(this, { _hostRead, _hostStart, _hostRun, _gone, _goneInStep });`,
		to: `Object.assign(this, { _hostRead, _hostStart, _hostRun });`
	},
	{
		id: "a-save-without-the-pause",
		by: "events:saves",
		what: "a save does not hold that the world is in a pause",
		find: `pausedAfter: this._pausedAfter === Infinity ? null : rank(this._pausedAfter)`,
		to: `pausedAfter: null`
	},
	{
		id: "a-save-with-events-and-no-positions",
		by: "events:saves",
		what: "a load leaves the systems at the positions of before",
		find: "systems.forEach((system, i) => put(system, saved.systems[i]));",
		to: ";"
	},
	{
		id: "a-load-that-makes-each-system-new",
		by: "events:saves",
		what: "a load gives each system no previous run",
		find: "systems.forEach((system, i) => put(system, saved.systems[i]));",
		to: "systems.forEach((system) => put(system, void 0));"
	},
	{
		id: "a-load-that-forgets-that-a-reader-never-ran",
		by: "events:saves",
		devOnly: true,
		what: "a reader that never ran counts as one that ran after a load",
		find: "rank: tick === 0 ? null : rank(held?.end ?? tick)",
		to: "rank: rank(held?.end ?? tick)"
	},
	{
		id: "a-load-that-forgets-that-a-reader-ran",
		by: "events:saves",
		devOnly: true,
		what: "a reader that ran before each waiting event counts as new after a load",
		find: "const at = rank === null ? 0 : tick(rank);",
		to: "const at = rank === null || rank === 0 ? 0 : tick(rank);"
	},
	{
		id: "a-load-that-forgets-the-reads-of-the-host",
		by: "events:saves",
		what: "the host gets again what it read before the save",
		find: `hostRead: this._hostRead === NEVER ? null : Math.max(0, this._hostRead - first)`,
		to: `hostRead: null`
	},
	{
		id: "a-load-that-forgets-that-the-host-never-read",
		by: "events:saves",
		devOnly: true,
		what: "a host that never read counts as one that read after a load",
		find: `hostRead: this._hostRead === NEVER ? null : Math.max(0, this._hostRead - first)`,
		to: `hostRead: Math.max(0, this._hostRead - first)`
	},
	{
		id: "a-load-that-ends-the-stretch-of-the-host",
		by: "events:saves",
		what: "a second read of the host after a load does not give the same events",
		find: `hostStart: this._hostRun === run ? Math.max(0, this._hostStart - first) : null`,
		to: `hostStart: null`
	},
	{
		id: "a-save-that-counts-a-thrown-update-as-whole",
		by: "events:saves",
		what: "a load takes an update that threw as a whole one",
		find: `whole: this._whole,`,
		to: `whole: true,`
	},
	{
		id: "a-save-without-the-last-step",
		by: "events:worlds",
		what: "a load forgets the last whole step",
		find: `lastStep: rank(this._lastStep)`,
		to: `lastStep: 0`
	},
	{
		id: "a-save-that-ends-what-waits-for-a-step",
		by: "events:saves",
		what: "a load drops the events that only a step still waits for",
		find: `this._rows().forEach((rows, i) => rows.load(saved[i], tick));`,
		to: `this._rows().forEach((rows, i) => i > 0 && rows.load(saved[i], tick));`
	},
	{
		id: "a-load-that-keeps-the-events-of-the-world",
		by: "events:saves",
		what: "a load leaves the events of the world from before it",
		find: `restore(saved, systems, observers2) {
    this.clear();`,
		to: `restore(saved, systems, observers2) {`
	},
	{
		id: "a-load-that-keeps-the-pause-of-the-world",
		by: "events:saves",
		what: "a load that drops its events leaves the pause of the world on",
		find: `this._goneBefore = base;
    this._pausedAfter = Infinity;`,
		to: `this._goneBefore = base;`
	},
	{
		id: "a-load-that-keeps-the-pause-of-a-save-for-another-world",
		by: "events:worlds",
		what: "a load that drops its events takes the pause of the save",
		find: `if (!same) return saved.ranks === 0;`,
		to: `if (!same) {
      if (saved.pausedAfter !== null) this._pausedAfter = base;
      return saved.ranks === 0;
    }`
	},
	{
		id: "a-load-that-loses-the-pause-when-no-event-waits",
		by: "events:saves",
		what: "a save with no waiting event does not hold its pause",
		find: `if (saved === null) return true;`,
		to: `if (saved === null || saved.ranks === 0) return true;`
	},
	{
		id: "a-loaded-event-that-is-newer-than-the-next",
		by: "events:saves",
		what: "a load does not move the clock past the events that it brings",
		find: `for (let i = 0; i < saved.ranks; i++) this._host.advanceChangeTick();`,
		to: `;`
	},
	{
		id: "a-load-that-takes-other-systems",
		by: "events:worlds",
		what: "a load gives the events of a save to a world with other systems",
		find: `list(saved.systems.map(({ key }) => key)) === list(systems.map(({ key }) => key)) &&`,
		to: `saved.systems.length === systems.length &&`
	},
	{
		id: "a-load-that-takes-more-systems",
		by: "events:worlds",
		what: "a load gives the events of a save to a world with more systems",
		find: `list(saved.systems.map(({ key }) => key)) === list(systems.map(({ key }) => key)) &&`,
		to: `saved.systems.every(({ key }, i) => key === systems[i]?.key) &&`
	},
	{
		id: "a-load-that-takes-other-fields",
		by: "events:worlds",
		what: "a load gives the events of a save to channels with other fields",
		find: `list([name, ...fields])`,
		to: `list([name, fields.length])`
	},
	{
		id: "a-load-that-takes-other-channel-names",
		by: "events:worlds",
		what: "a load gives the events of a save to channels with other names",
		find: `list([name, ...fields])`,
		to: `list([...fields])`
	},
	{
		id: "a-load-that-drops-events-in-silence",
		by: "events:worlds",
		devOnly: true,
		what: "a load drops the events of a save with no warning",
		find: `if (!same) return saved.ranks === 0;`,
		to: `if (!same) return true;`
	},
	{
		id: "a-load-that-warns-about-no-events",
		by: "events:worlds",
		devOnly: true,
		what: "a load warns about a save that holds no event",
		find: `if (!same) return saved.ranks === 0;`,
		to: `if (!same) return false;`
	},
	{
		id: "a-load-without-the-plugin-in-silence",
		by: "events:worlds",
		devOnly: true,
		what: "a load into a world without the plugin drops the events with no warning",
		find: `this._events === null ? saved === null || saved.ranks === 0 :`,
		to: `this._events === null ? true :`
	},
	{
		id: "an-observer-that-is-found-by-its-place-alone",
		by: "events:mixed",
		what: "a load gives an observer the position of one with another name",
		find: `key: \`\${component} \${entry.descriptor.name}\``,
		to: `key: component`
	},
	{
		id: "an-observer-that-is-found-with-another-count",
		by: "events:worlds",
		what: "a load gives an observer a position though the save has another number of them",
		find: "from?.length === group.length ? from[i] : void 0",
		to: "from?.[i]"
	},
	{
		id: "a-load-that-leaves-the-observers",
		by: "events:saves",
		what: "a load leaves the observers at the positions of before",
		find: "group.forEach((o, i) => put(o, from?.length === group.length ? from[i] : void 0));",
		to: ";"
	},
	{
		id: "a-hash-that-holds-the-events",
		by: "events:hash",
		what: "`stateHash` changes with the events that wait",
		find: `digest.foldArchetypes(FNV1A_OFFSET_BASIS2 | 0,`,
		to: `digest.foldArchetypes((FNV1A_OFFSET_BASIS2 ^ (this._events === null ? 0 : this._events.devBufferedCount())) | 0,`
	},
	{
		id: "a-warning-that-never-comes",
		by: "events:skips",
		devOnly: true,
		what: "nothing says that a skipped system lost events",
		find: `if (!missed || !this._first(system, channel)) return;`,
		to: `return;`
	},
	{
		id: "a-warning-in-each-read",
		by: "events:skips",
		devOnly: true,
		what: "the warning comes again for the same reader and channel",
		find: `if (channels.has(channel)) return false;`,
		to: `;`
	},
	{
		id: "a-warning-for-one-channel-of-a-reader",
		by: "events:skips",
		devOnly: true,
		what: "a reader that lost events of a second channel gets no warning",
		find: `if (channels.has(channel)) return false;`,
		to: `if (channels.size > 0) return false;`
	},
	{
		id: "a-warning-for-a-first-run",
		by: "events:skips",
		devOnly: true,
		what: "a system that never ran gets the warning",
		find: `if (since === 0) return;`,
		to: `;`
	},
	{
		id: "a-warning-for-a-first-read-of-the-host",
		by: "events:skips",
		devOnly: true,
		what: "the first read of the host gives the warning",
		find: `return this._hostRead !== NEVER && this._hostRead < this._before.first;`,
		to: `return this._hostRead < this._before.first;`
	},
	{
		id: "a-host-that-no-warning-reaches",
		by: "events:skips",
		devOnly: true,
		what: "nothing says that the host lost events",
		find: `return this._hostRead !== NEVER && this._hostRead < this._before.first;`,
		to: `return false;`
	},
	{
		id: "a-warning-without-the-name-of-the-event",
		by: "events:skips",
		devOnly: true,
		what: "the warning does not name the event",
		find: `and events of '\${channel.name}' are gone`,
		to: `and events are gone`
	},
	{
		id: "a-step-warning-that-forgets-older-events",
		by: "events:steps",
		devOnly: true,
		what: "no warning for an event that went away before the last step",
		find: `return this._goneInStep > since || this._indexAfter(since) < this._indexAfter(floor);`,
		to: `return this._indexAfter(since) < this._indexAfter(floor);`
	},
	{
		id: "a-step-warning-that-forgets-the-last-step",
		by: "events:steps",
		devOnly: true,
		what: "no warning for an event that the last step ended",
		find: `return this._goneInStep > since || this._indexAfter(since) < this._indexAfter(floor);`,
		to: `return this._goneInStep > since;`
	},
	{
		id: "a-warning-about-the-time-before-a-load",
		by: "events:mixed",
		devOnly: true,
		what: "a load does not forget which events went away before it",
		find: `this._number();
    this._gone = 0;
    this._goneInStep = 0;`,
		to: `this._number();`
	},
	{
		id: "a-warning-about-a-pause",
		by: "events:pauses",
		devOnly: true,
		what: "a fixed system gets a warning for an event of a pause",
		find: `if (inBefore > 0) this._goneInStep = before.tickOf(inBefore - 1);`,
		to: `if (before.count > 0) this._goneInStep = before.lastTick;`
	},
	{
		id: "a-new-reader-that-gets-only-new-events",
		by: "events:joins",
		what: "the first run of a system gets no event from before it",
		find: `ctx.lastRunTick = this._lastRunTicks[slots[i]];`,
		to: `ctx.lastRunTick = this._lastRunTicks[slots[i]] || ctx.changeTick;`
	},
	{
		id: "a-new-observer-that-gets-only-new-events",
		by: "events:watchers",
		what: "the first run of an observer gets no event from before it",
		find: `const callerTick = this._ctx.lastRunTick;
      const faults = this._faultCount;
      this._ctx.lastRunTick = obs.lastRunTick;`,
		to: `const callerTick = this._ctx.lastRunTick;
      const faults = this._faultCount;
      this._ctx.lastRunTick = obs.lastRunTick || this._ctx.changeTick;`
	},
	{
		id: "a-pause-that-needs-a-step",
		by: "events:pauses",
		what: "a short update without a step starts and keeps a pause",
		find: `events2.beginUpdate(dt,`,
		to: `events2.beginUpdate(dt < this._fixedTimestep ? 0 : dt,`
	},
	{
		id: "a-transact-that-puts-back-the-positions-and-not-the-events",
		by: "events:throws",
		what: "a `transact` that throws puts back the positions and keeps the events of the frame",
		find: `this.clear();
      for (const putBack of channels) putBack();
      this._listAll();`,
		to: `;`
	},
	{
		id: "an-older-event-that-an-update-with-no-fixed-system-keeps",
		by: "events:joins",
		what: "the events that only a step waits for stay when the last fixed system goes",
		find: `if (!steps) older.cut(0);`,
		to: `if (!steps) ;`
	},
	{
		id: "an-older-event-that-stays-after-a-throw",
		by: "events:joins",
		what: "an update after a throw keeps an event that no step can get any more",
		find: `this._endOlder(steps, step);
    this._before.append(`,
		to: `this._before.append(`
	},
	{
		id: "a-capture-that-keeps-the-events-that-a-step-ended",
		by: "events:worlds",
		devOnly: true,
		what: "a save holds an event that a step has ended",
		find: `for (const id of this._listed) this._channels[id].endOlder(this._floor);`,
		to: `;`
	},
	{
		id: "a-refused-emit-that-leaves-a-value",
		by: "events:refusals",
		what: "an emit whose getter throws leaves values in the columns",
		find: `cols[i].length = now.count;`,
		to: `;`
	},
	{
		id: "a-refused-emit-that-locks-the-channel",
		by: "events:refusals",
		devOnly: true,
		what: "a channel takes no event after a getter threw",
		find: `this._emitting = false;
      throw`,
		to: `throw`
	},
	{
		id: "a-second-register-that-wins",
		by: "events:refusals",
		what: "`register` takes a key that it has already",
		find: `    if (this._defsByKey.has(key)) {`,
		to: `    if (false) {`
	},
	{
		id: "a-field-named-length",
		by: "events:length",
		what: "`register` takes a field named `length`",
		find: `["length", "__proto__"]`,
		to: `["__proto__"]`
	},
	{
		id: "a-field-named-proto",
		by: "events:proto",
		what: "`register` takes a field named `__proto__`",
		find: `["length", "__proto__"]`,
		to: `["length"]`
	},
	{
		id: "a-field-that-each-object-has",
		by: "events:inherited",
		devOnly: true,
		what: "an emit that leaves out `constructor` or `toString` passes the check",
		find: `!holdsField(values, names[i])`,
		to: `!(names[i] in values)`
	},
	{
		id: "a-constructor-that-each-class-has",
		by: "events:inherited",
		devOnly: true,
		what: "an instance of a class passes for one with a field `constructor`",
		find: `value.prototype === o);`,
		to: `false);`
	},
	{
		id: "a-fields-list-of-the-caller",
		by: "events:fields",
		what: "a channel keeps the list of field names of the caller",
		find: `const names = [...fields];`,
		to: `const names = fields;`
	},
	{
		id: "an-emit-with-no-values",
		by: "events:refusals",
		devOnly: true,
		what: "an emit with no values on an event with fields passes the check",
		find: `if (DEV && this.fieldNames.length > 0) throw missingFieldError(this.fieldNames[0]);`,
		to: ``
	},
	// the primitives, against native ones
	{
		id: "a-set-that-loses-the-last-key",
		by: "primitives:sets",
		what: "a delete of a set moves the last key and does not note its new place",
		find: `    this._dense[row] = last;
    this._sparse[last] = row;`,
		to: `    this._dense[row] = last;`
	},
	{
		id: "a-map-that-moves-the-key-alone",
		by: "primitives:maps",
		what: "a delete of a map moves the last key and not its value",
		find: `this._denseVals[row] = this._denseVals[this._denseVals.length - 1];`,
		to: `;`
	},
	{
		id: "a-bit-set-that-compares-the-shorter-half",
		by: "primitives:bits",
		what: "`BitSet.equals` stops at the end of its own words",
		find: `const max = a.length > b.length ? a.length : b.length;`,
		to: `const max = a.length;`
	},
	{
		id: "a-hash-with-the-empty-words",
		by: "primitives:bits",
		what: "the hash of a bit set counts the empty words at its end",
		find: `while (last >= 0 && words[last] === 0) last--;`,
		to: `;`
	},
	{
		id: "a-copy-that-keeps-old-bits",
		by: "primitives:bits",
		what: "`BitSet.copyInto` leaves the later words of its target",
		find: `for (let i = srcLen; i < dstLen; i++) dst[i] = 0;`,
		to: `;`
	},
	{
		id: "a-reserve-that-drops-the-values",
		by: "primitives:arrays",
		what: "a growable array loses its values when `reserve` makes it larger",
		find: `    const next = new this._ctor(newCap);
    next.set(this._buf.subarray(0, this._len));`,
		to: `    const next = new this._ctor(newCap);`
	},
	{
		id: "zeroes-that-are-old-values",
		by: "primitives:arrays",
		what: "`bulkAppendZeroes` does not write its zeroes",
		find: `"GrowableTypedArray.bulkAppendZeroes", "count");
    this.reserve(this._len + count);
    this._buf.fill(0, this._len, this._len + count);`,
		to: `"GrowableTypedArray.bulkAppendZeroes", "count");
    this.reserve(this._len + count);`
	},
	{
		id: "a-heap-that-looks-at-the-left-child",
		by: "primitives:heaps",
		what: "a heap moves a value down and never looks at the right child",
		find: `if (right < len && compare(data[right], data[best]) < 0) {`,
		to: `if (false) {`
	},
	{
		id: "a-sort-that-counts-an-edge-once",
		by: "primitives:sorts",
		what: "`topologicalSort` counts one edge of a node that has many",
		find: `inDegree.set(s, inDegree.get(s) + 1);`,
		to: `inDegree.set(s, 1);`
	},
	// the frame stepper, against a frame source
	{
		id: "a-frame-with-the-time-since-the-first",
		by: "steppers:cancels",
		what: "each frame takes its dt from the first frame",
		find: `    this._lastTimestampMs = timestampMs;
`,
		to: `    this._lastTimestampMs ??= timestampMs;
`
	},
	{
		id: "a-frame-without-a-limit",
		by: "steppers:cancels",
		what: "a frame ignores `maxDt`",
		find: `this._ecs.update(Math.min(validateDt("dt", rawDt), this._maxDt));`,
		to: `this._ecs.update(validateDt("dt", rawDt));`
	},
	{
		id: "a-handle-of-zero-that-nobody-cancels",
		by: "steppers:handles",
		what: "`pause()` takes the handle 0 for no handle",
		find: `if (waiting) this._cancelFrame?.(handle);`,
		to: `if (waiting && handle) this._cancelFrame?.(handle);`
	},
	{
		id: "a-stepper-that-runs-on-after-a-throw",
		by: "steppers:faults",
		what: "an update throws in a frame and the stepper says that it runs",
		find: `if (this._loop === loop) this._requestNextFrame(loop);
    } catch (error) {
      this.pause();`,
		to: `if (this._loop === loop) this._requestNextFrame(loop);
    } catch (error) {`
	},
	{
		id: "a-play-that-fails-and-says-it-runs",
		by: "steppers:faults",
		what: "`requestFrame` throws in `play()` and the stepper says that it runs",
		find: `      this._requestNextFrame(loop);
    } catch (error) {
      this.pause();`,
		to: `      this._requestNextFrame(loop);
    } catch (error) {`
	},
	// the Solid views and their ends
	{
		id: "an-ended-view-that-goes-on",
		by: "views:plain",
		what: "`dispose()` of a view leaves it with its owner",
		solid: true,
		find: `    this.seed();
  }
  dispose() {
    if (this.ended) return;
    this.ended = true;
    this._owner._remove(this);`,
		to: `    this.seed();
  }
  dispose() {
    if (this.ended) return;
    this.ended = true;`
	},
	{
		id: "a-cell-that-keeps-a-row-that-is-gone",
		by: "views:plain",
		what: "a view drops a row and its cell keeps the value",
		solid: true,
		find: `    this._keysDirty = true;
    const set = this._cellSet.get(eid);
    if (set !== void 0) set(void 0);`,
		to: `    this._keysDirty = true;`
	},
	{
		id: "a-load-that-keeps-the-old-rows",
		by: "views:loads",
		what: "a view keeps the rows of the world before a restore",
		solid: true,
		find: `for (const eid of this._values.keys()) if (!this._isPublishable(eid)) this._deleteOne(eid);`,
		to: `;`
	},
	// the recorder and the replay
	{
		id: "a-failed-frame-in-the-log",
		by: "replays:rolls",
		what: "`transact` leaves the commands of a failed frame in the log",
		find: `      recorded?.();`,
		to: ``
	},
	{
		id: "a-ring-value-as-a-whole-number",
		by: "replays:rings",
		what: "the ring codec of `set_field` reads its value from the wrong place",
		find: `value: dv.getFloat64(4, true)`,
		to: `value: dv.getFloat64(3, true)`
	},
	{
		id: "an-edit-that-the-log-does-not-hold",
		by: "replays:edits",
		what: "an edit of the editor applies its commands and does not record them",
		find: `    this._tap?.(cmd);
`,
		to: ``
	},
	// the memory of a channel, and yieldExisting
	{
		id: "a-copy-that-keeps-its-events",
		by: "events:frames",
		what: "a joined copy goes back to the spare ones with its events",
		find: `        rows.cut(0);
        this._spare.push(rows);`,
		to: `        this._spare.push(rows);`
	},
	{
		id: "a-step-log-that-only-grows",
		by: "events:waits",
		what: "the events that waited for a step stay in the memory of the channel",
		find: `      this._goneInStep = older.lastTick;
      older.cut(0);`,
		to: `      this._goneInStep = older.lastTick;`
	},
	{
		id: "a-yield-that-has-the-position-of-its-caller",
		by: "events:yields",
		what: "the calls of yieldExisting read from the position of the system that made the observer",
		find: `    this._ctx.lastRunTick = obs.lastRunTick;
    let ok = false;`,
		to: "    let ok = false;"
	},
	{
		id: "a-yield-that-is-no-run",
		by: "events:yields",
		what: "the calls of yieldExisting do not count as a run",
		find: `      this._closeRun(obs, ok);
      if (heard !== null) this._store.closeHeardFlush(heard);`,
		to: "      if (heard !== null) this._store.closeHeardFlush(heard);"
	},
	// the fixes of the replay, the stepper, the views and the primitives
	{
		id: "a-loop-that-misses-the-moved-key",
		by: "primitives:set-loops",
		what: "a loop does not visit a key that a delete moved behind it",
		find: `if (due) late.add(row);`,
		to: `if (false) late.add(row);`
	},
	{
		id: "a-loop-that-visits-a-deleted-key",
		by: "primitives:set-loops",
		what: "a loop visits a key that was deleted before its turn",
		find: `else late.delete(row);`,
		to: `;`
	},
	{
		id: "a-map-that-tells-no-loop",
		by: "primitives:map-loops",
		what: "a delete of a map does not tell the open loops",
		find: `this._loops.moved(row, this._denseKeys.length);`,
		to: `;`
	},
	{
		id: "a-clear-that-tells-no-loop",
		by: "primitives:set-loops",
		what: "`SparseSet.clear` does not tell the open loops",
		find: `    this._dense.length = 0;
    this._sparse.length = 0;
    this._loops.moved(0, 0);`,
		to: `    this._dense.length = 0;
    this._sparse.length = 0;`
	},
	{
		id: "an-array-that-doubles-nothing",
		by: "primitives:zero-arrays",
		what: "an array with a start capacity of 0 never grows",
		find: `let newCap = this._buf.length || 1;`,
		to: `let newCap = this._buf.length;`
	},
	{
		id: "a-bit-set-that-doubles-nothing",
		by: "primitives:blank-bits",
		what: "a bit set without words never grows",
		find: `let cap = this.words.length || 1;`,
		to: `let cap = this.words.length;`
	},
	{
		id: "bits-that-differ-by-their-sign",
		by: "primitives:unsigned-bits",
		what: "`BitSet.equals` compares a signed word with an unsigned one",
		find: `if (va !== vb && (va ^ vb) !== 0) return false;`,
		to: `if (va !== vb) return false;`
	},
	{
		id: "a-bit-that-nobody-checks",
		by: "primitives:bad-bits",
		devOnly: true,
		what: "`BitSet.set` takes any number",
		find: `if (DEV) assertBit(bit, "BitSet.set");`,
		to: `;`
	},
	{
		id: "a-key-that-nobody-checks",
		by: "primitives:bad-keys",
		devOnly: true,
		what: "`SparseSet` and `SparseMap` take any number as a key",
		find: `  assertWholeNumber(
    key,
    call,`,
		to: `  if (false) assertWholeNumber(
    key,
    call,`
	},
	{
		id: "an-index-that-nobody-checks",
		by: "primitives:bad-arrays",
		devOnly: true,
		what: "`swapRemove` takes any index",
		find: `if (DEV) assertIndex(i, this._len, "swapRemove");`,
		to: `;`
	},
	{
		id: "a-pop-of-nothing",
		by: "primitives:bad-arrays",
		devOnly: true,
		what: "`pop` takes an empty array",
		find: `if (DEV && this._len === 0) refuse("pop", "the array is empty");`,
		to: `;`
	},
	{
		id: "an-edge-from-a-stranger",
		by: "primitives:strange-sorts",
		what: "`topologicalSort` counts the edges of a node that is not in `nodes`",
		find: `if (!inDegree.has(node)) continue;`,
		to: `;`
	},
	{
		id: "a-node-that-comes-twice",
		by: "primitives:twice-sorts",
		what: "`topologicalSort` accepts a node two times",
		find: `if (inDegree.size === i)`,
		to: `if (false)`
	},
	{
		id: "an-old-frame-that-still-runs",
		by: "steppers:stale",
		what: "a frame of a loop that ended runs an update",
		find: `if (this._loop === loop) this._runFrame(loop, timestampMs);`,
		to: `if (this._loop !== null) this._runFrame(loop, timestampMs);`
	},
	{
		id: "a-loop-that-asks-for-two-frames",
		by: "steppers:inside",
		what: "a system that pauses and plays leaves two frames waiting",
		find: `if (this._loop === loop) this._requestNextFrame(loop);`,
		to: `if (this._loop !== null) this._requestNextFrame(this._loop);`
	},
	{
		id: "a-frame-of-a-loop-that-ended",
		by: "steppers:sources",
		what: "a loop that ended inside `requestFrame` keeps its frame",
		find: `    if (this._loop !== loop) {
      this._cancelFrame?.(handle);
      return;
    }`,
		to: ``
	},
	{
		id: "a-play-that-stops-its-own-loop-alone",
		by: "steppers:mixed",
		what: "`play()` throws and leaves the loop that its `requestFrame` started",
		find: `      this._requestNextFrame(loop);
    } catch (error) {
      this.pause();`,
		to: `      this._requestNextFrame(loop);
    } catch (error) {
      if (this._loop === loop) this.pause();`
	},
	{
		id: "a-handle-for-the-wrong-cancel",
		by: "steppers:globals",
		what: "a handle of your `requestFrame` goes to `cancelAnimationFrame`",
		find: `options.requestFrame === void 0 ? frameGlobal.cancelAnimationFrame`,
		to: `true ? frameGlobal.cancelAnimationFrame`
	},
	{
		id: "a-step-of-a-sixtieth",
		by: "steppers:sizes",
		what: "`step()` ignores the fixed timestep of the world",
		find: `return this._fixedDt ?? this._ecs.fixedTimestep;`,
		to: `return this._fixedDt ?? 1 / 60;`
	},
	{
		id: "a-step-that-rounds-up-to-two",
		by: "steppers:brinks",
		what: "one `step()` runs two fixed steps, because of rounding",
		find: "if (oneStep && clock.accumulator >= dt) clock.accumulator = left;",
		to: ""
	},
	{
		id: "a-tag-view-that-reads-a-row",
		by: "views:tags",
		solid: true,
		devOnly: true,
		what: "a view of a tag moves its cursor",
		find: `if (this._hasFields) this._cursor.at(eid);`,
		to: `this._cursor.at(eid);`
	},
	{
		id: "a-singleton-of-a-tag-that-reads-a-row",
		by: "views:tags",
		solid: true,
		devOnly: true,
		what: "a singleton of a tag moves its cursor",
		find: `if (this._hasFields) this._cursor.at(this._eid);`,
		to: `this._cursor.at(this._eid);`
	},
	{
		id: "a-view-that-outlives-its-owner",
		by: "views:owners",
		solid: true,
		what: "a view does not end with its owner",
		find: `if (getOwner() === null) return;`,
		to: `return;`
	},
	{
		id: "a-list-of-views-that-changes-in-a-loop",
		by: "views:middles",
		solid: true,
		what: "a view that ends in a publish takes the publish of the next one",
		find: `    const views = this._views.slice();
    views.splice(views.indexOf(view), 1);
    this._views = views;`,
		to: `    this._views.splice(this._views.indexOf(view), 1);`
	},
	{
		id: "an-ended-view-that-publishes",
		by: "views:middles",
		solid: true,
		what: "a view that ended in a publish publishes once more",
		find: `if (!views[i].ended) views[i].publish(run);`,
		to: `views[i].publish(run);`
	},
	{
		id: "an-ended-view-that-ends-its-rows",
		by: "views:middles",
		solid: true,
		what: "a view that ends in its own projection runs the other rows",
		find: `for (let i = 0; i < n && !this.ended; i++) {`,
		to: `for (let i = 0; i < n; i++) {`
	},
	{
		id: "an-ended-view-that-loads",
		by: "views:middle-loads",
		solid: true,
		what: "a view that ended in a restore loads the world",
		find: "if (!view.ended) view.resync(baseline);",
		to: "view.resync(baseline);"
	},
	{
		id: "an-ended-view-that-resolves",
		by: "views:middles",
		solid: true,
		what: "a view that ended resolves the entities that waited",
		find: `    if (this.ended) return;
    if (this._isPublishable(eid)) this._publishOne(eid);`,
		to: `    if (this._isPublishable(eid)) this._publishOne(eid);`
	},
	{
		id: "a-failed-update-without-a-hash",
		by: "replays:lasts",
		what: "the recorder takes no hash of an update that threw",
		find: `sink.closeUpdate(!ok, hash);`,
		to: `sink.closeUpdate(!ok, ok ? hash : void 0);`
	},
	{
		id: "a-startup-without-a-hash",
		by: "replays:hashes",
		what: "the recorder takes no hash after `startup()`",
		find: `if (store.deterministic) sink.closeStartup?.(store.stateHash());`,
		to: `;`
	},
	{
		id: "a-hash-that-nobody-compares",
		by: "replays:writes",
		what: "the replay does not compare the hash of a tick",
		find: `compare(at, tick.hash, hash, index);`,
		to: `;`
	},
	{
		id: "a-startup-hash-that-nobody-compares",
		by: "replays:dawns",
		what: "the replay does not compare the hash of the startup",
		find: `compare(where, log.startupHash, ecs.snapshots.stateHash());`,
		to: `;`
	},
	{
		id: "a-world-that-cannot-compare",
		by: "replays:hashes",
		what: "the replay takes a log with hashes into a world without them",
		find: `if (!deterministic && opts?.hash !== false && hashed) {`,
		to: `if (false) {`
	},
	{
		id: "a-hook-that-misses-the-first-tick",
		by: "replays:signals",
		what: "`beforeTick` does not run before the first entry",
		find: `opts?.beforeTick?.(tick, index);`,
		to: `if (index > 0) opts?.beforeTick?.(tick, index);`
	},
	{
		id: "a-throw-that-nobody-misses",
		by: "replays:booms",
		what: "the replay accepts an update that should throw and does not",
		find: `if (tick.failed && !threw)`,
		to: `if (false)`
	},
	{
		id: "a-throw-that-nobody-reports",
		by: "replays:throws",
		what: "the replay hides the error of an update",
		find: `if (!failed && feed.fault === void 0) throw error;`,
		to: `;`
	},
	{
		id: "a-log-with-one-drain",
		by: "replays:drains",
		what: "the recorder puts each command into the first drain",
		find: `this._sink.record(cmd, this._drain, this._store.simulating);`,
		to: `this._sink.record(cmd, 0, this._store.simulating);`
	},
	{
		id: "a-log-that-marks-no-command",
		by: "replays:systems",
		what: "the recorder does not mark what a system queued",
		find: `this._sink.record(cmd, this._drain, this._store.simulating);`,
		to: `this._sink.record(cmd, this._drain, false);`
	},
	{
		id: "an-effect-in-the-simulation",
		by: "replays:effects",
		what: "a command of a Solid effect counts as one of the simulation, in a world without observers",
		find: `      this._schedule.runUpdate(this._ctx, dt);
      this._store.simulating = false;`,
		to: `      this._schedule.runUpdate(this._ctx, dt);`
	},
	{
		id: "an-observer-outside-the-simulation",
		by: "replays:systems",
		what: "a command of an observer counts as one of the host",
		find: `    const drained = this._setDrainCache;
    const { simulating, heard } = this._store;
    this._store.simulating = true;`,
		to: `    const drained = this._setDrainCache;
    const { simulating, heard } = this._store;`
	},
	{
		id: "a-spawn-that-forgets-its-side",
		by: "replays:systems",
		what: "a command of `onSpawned` counts as one of the host",
		find: `    const before = store.simulating;
    store.simulating = true;`,
		to: `    const before = store.simulating;`
	},
	{
		id: "a-foreign-command-in-a-replay",
		by: "replays:booms",
		what: "a command that `beforeTick` queues stops nothing",
		find: `if (foreign !== void 0) feed.refuse(foreign);`,
		to: `;`
	},
	{
		id: "a-command-that-nobody-compares",
		by: "replays:moods",
		what: "the replay does not compare what a system queues",
		find: `if (!this._simulated.has(this._next) || !sameParts(cmd, recorded))`,
		to: `if (!this._simulated.has(this._next))`
	},
	{
		id: "a-command-that-nobody-misses",
		by: "replays:moods",
		what: "the replay accepts a system that queues less than the log says",
		find: `    if (this._next < this._end)
      this._fail(`,
		to: `    if (this._next < this._end) this._next = this._end;
    if (false)
      this._fail(`
	},
	{
		id: "a-point-that-counts-ticks-alone",
		by: "replays:saves",
		what: "a restore to a path that was dropped goes back by the number of ticks",
		find: `if (ticks[count - 1] !== last) return false;`,
		to: `;`
	},
	{
		id: "a-load-without-a-mark",
		by: "replays:others",
		what: "the log does not say that the host loaded a save",
		find: 'rewound ? "rewound" : restored ? "restored" : void 0',
		to: 'rewound ? "rewound" : void 0'
	},
	{
		id: "a-load-that-nobody-asks-for",
		by: "replays:others",
		what: "the replay runs past a save that it does not have",
		find: `if (tick.restored && opts?.beforeTick === void 0) {`,
		to: `if (false) {`
	},
	{
		id: "a-rewind-without-a-load",
		by: "replays:saves",
		what: "the replay does not load its world where the recording did",
		find: `        refuseForeign(feed);
        reload(ecs, queue);`,
		to: "        refuseForeign(feed);"
	},
	{
		id: "a-load-before-startup-with-a-mark",
		by: "replays:loads",
		what: "a save that is loaded before `startup()` marks the first tick",
		find: `if (!this._started) return;`,
		to: `;`
	},
	{
		id: "a-zero-that-loses-its-sign",
		by: "replays:numbers",
		what: "the JSON of a log turns -0 into 0",
		find: `(!Number.isFinite(value) || Object.is(value, -0))`,
		to: `!Number.isFinite(value)`
	},
	{
		id: "a-number-that-turns-into-null",
		by: "replays:numbers",
		what: "the JSON of a log turns Infinity into null",
		find: `(!Number.isFinite(value) || Object.is(value, -0))`,
		to: `Object.is(value, -0)`
	},
	{
		id: "an-array-that-pushes-into-nothing",
		by: "primitives:zero-arrays",
		what: "`push` on an array with a start capacity of 0 loses the value",
		find: `this._buf.length * GROWTH_FACTOR || 1`,
		to: `this._buf.length * GROWTH_FACTOR`
	},
	{
		id: "a-hash-without-the-ids-of-the-rows",
		by: "hashes:twins",
		what: "`stateHash` does not say which entity holds which row",
		find: `    let h = mixWord(digest, ids.hash);`,
		to: `    let h = digest;`
	},
	{
		id: "a-hash-without-the-slots",
		by: "hashes:twins",
		what: "`stateHash` leaves out the entities with no component and the free slots",
		find: `    h = digest.foldSlots(h, this._entityAllocator);
`,
		to: ``
	},
	{
		id: "a-hash-without-the-free-slots",
		by: "hashes:twins",
		what: "`stateHash` leaves out the order of the free slots",
		find: `  for (let i = 0; i < freeIndices.length; i++) h = mixWord(h, freeIndices[i]);
`,
		to: ``
	},
	{
		id: "a-hash-without-the-generations",
		by: "hashes:twins",
		what: "`stateHash` leaves out the generations",
		find: `  for (let i = 0; i < highWater; i++) h = mixWord(h, generations[i]);
`,
		to: ``
	},
	{
		id: "a-hash-step-without-the-rotation",
		by: "hashes:flips",
		what: "two changes of a top bit cancel each other in `stateHash`",
		find: `return Math.imul(h << 13 | h >>> 19, PRIME_1);`,
		to: `return Math.imul(h, PRIME_1);`
	},
	{
		id: "a-hash-that-loses-a-lane",
		by: "hashes:flips",
		what: "`stateHash` leaves out one word in four of a long column",
		find: `a = mixWord(mixWord(mixWord(a, b), c), d);`,
		to: `a = mixWord(mixWord(a, b), d);`
	},
	{
		id: "a-hash-that-loses-the-last-bytes",
		by: "hashes:flips",
		what: "`stateHash` leaves out the fourth byte of a word that it reads byte by byte",
		find: `if (k + 3 < bytes) word |= view[k + 3] << 24;`,
		to: `;`
	},
	{
		id: "a-hash-of-the-hash-of-a-mask",
		by: "hashes:flips",
		what: "`stateHash` folds the hash of a mask, where two components can cancel",
		find: `h = foldMask(h, arch.mask.words);`,
		to: `h = mixWord(h, arch.mask.hash());`
	},
	{
		id: "a-removed-system-that-keeps-its-phase",
		by: "frames:swaps",
		what: "the schedule keeps the phase of each system that was removed",
		find: `    this._phaseBySystem.delete(system);
`,
		to: ``
	},
	{
		id: "a-pass-that-misses-the-last-row",
		by: "frames:handles",
		what: "a pass of the backend does not report the last row of an archetype",
		find: `if (arch.length > 0) arch.stampRows(cid, tick, arch.length);`,
		to: `if (arch.length > 0) arch.stampRows(cid, tick, arch.length - 1);`
	},
	{
		id: "an-unsubscribe-that-takes-two",
		by: "frames:listeners",
		what: "a layout listener that unsubscribes takes the next one with it",
		find: "      this._layoutSubscribers = this._layoutSubscribers.filter((each) => each !== entry);",
		to: `      const at = this._layoutSubscribers.indexOf(entry);
      if (at >= 0) this._layoutSubscribers = this._layoutSubscribers.filter((_, i) => i !== at && i !== at + 1);`
	},
	{
		id: "an-observer-that-keeps-the-list",
		by: "frames:kept",
		devOnly: true,
		what: "an observer keeps the lists of its caller",
		find: `    merged[term] = Array.isArray(value) ? [...value] : value;`,
		to: `    merged[term] = value;`
	},
	{
		id: "a-late-kernel-that-nobody-loads",
		by: "pools:bad-kernels",
		what: "a kernel that a system brings after the attach is never loaded",
		find: `    this._pending.push(plan);
    this._kick();`,
		to: `    this._pending.push(plan);`
	},
	{
		id: "a-log-copy-that-shares-its-marks",
		by: "replays:copies",
		what: "a copy of a log shares the list of the commands that the simulation queued",
		find: `{ simulated: t.simulated.slice() }`,
		to: `{ simulated: t.simulated }`
	},
	{
		id: "a-push-that-keeps-the-entries",
		by: "replays:pushes",
		what: "a pushed spawn keeps the entries of its caller",
		find: `        components: this._copyEntries(cmd.components),`,
		to: `        components: cmd.components,`
	},
	{
		id: "a-share-that-is-rounded-up",
		what: `the first growth takes more rows than the share of \`memory.entities\``,
		find: "    const share = Math.ceil(entities / archetypes);",
		to: "    const share = ceilPow2(Math.ceil(entities / archetypes));",
		by: "limits:tight"
	},
	{
		id: "a-share-that-must-fit",
		what: `a growth is refused when the share of \`memory.entities\` does not fit`,
		find: `    } catch {
      return grow(null);`,
		to: `    } catch (cause) {
      throw cause;`,
		by: "limits:tight"
	},
	{
		id: "a-batch-with-no-share",
		what: `a flush of adds grows a column without the share of \`memory.entities\``,
		find: "            newRowCapacity: this._grownCapacity(rowCapacity, arch.length + rows, share, grown),",
		to: "            newRowCapacity: this._grownCapacity(rowCapacity, arch.length + rows, null, grown),",
		by: "limits:tight"
	},
	{
		id: "a-pass-without-a-pool-that-reports-nothing",
		what: `a parallel system that runs its \`fn\` reports no row`,
		find: `            else if (desc.parallel !== void 0)
              ctx["_store"].notePass(desc.writes, ctx.changeTick, desc.passQuery);`,
		to: "",
		by: "frames:passes"
	},
	{
		id: "a-phase-that-misses-its-parallel-systems",
		what: "a phase does not see that one of its systems is parallel",
		find: "      (desc) => desc.routePlan !== void 0 || desc.parallel !== void 0 || desc.backendHandle !== void 0",
		to: "      (desc) => desc.routePlan !== void 0 || desc.backendHandle !== void 0",
		by: "frames:passes"
	},
	{
		id: "a-pass-that-reports-other-archetypes",
		what: "a pass reports the rows that its query does not match",
		find: "      if (matched !== void 0) {",
		to: "      if (matched !== void 0 && matched.length < 0) {",
		by: "frames:passes"
	},
	{
		id: "a-pass-that-reports-disabled-rows",
		what: "a pass reports the disabled rows",
		find: "            arch.stampRows(cid, tick, arch.enabledCount);",
		to: "            arch.stampRows(cid, tick, arch.length);",
		by: "frames:passes"
	},
	{
		id: "a-thread-that-ends-in-silence",
		what: "attach() waits for good for a thread that ended",
		find: '    router.fail("the thread ended before it answered");',
		to: "",
		by: "pools:dead-entries"
	},
	{
		id: "a-slow-start-without-a-warning",
		what: "no warning says that a worker file does not answer",
		find: "    const slow = DEV ? setTimeout(() => this._warnSlowStart(), this._joinTimeoutMs) : void 0;",
		to: "    const slow = void 0;",
		by: "pools:mute-entries",
		devOnly: true
	},
	{
		id: "a-bad-kernel-that-stops-the-others",
		what: "the first kernel that does not load ends the loading",
		find: `      if (!this._attached) {
        this._pending.unshift(...pending.slice(p + 1));
        break;`,
		to: `      if (this._attached || !this._attached) {
        break;`,
		by: "pools:bad-kernels"
	},
	{
		id: "a-failure-that-outlives-its-system",
		what: "settled() names a kernel whose system is gone",
		find: "    this._failures.delete(plan);",
		to: "",
		by: "pools:bad-kernels"
	},
	{
		id: "a-kernel-with-a-promise",
		by: "pools:promises",
		what: "a kernel that answers with a promise counts as done",
		find: `    Atomics.compareExchange(ctl, CTL_FAILED, 0, -(index + 1));
`,
		to: ``
	},
	{
		id: "a-kernel-with-too-few-parameters",
		what: "no warning says that a kernel takes another number of parameters",
		find: "    if (count === void 0) return;",
		to: "    if (count === void 0 || count > 0) return;",
		by: "pools:misfits",
		devOnly: true
	},
	{
		id: "a-region-at-an-odd-byte",
		what: "a memory region starts where the one before it ends",
		find: "    cursor = alignUp(cursor, REGION_ALIGNMENT);",
		to: "",
		by: "frames:regions"
	},
	{
		id: "a-listener-that-hears-after-its-end",
		what: "a layout listener that ended in the call of another still gets that call",
		find: "      entry.listener = null;",
		to: "",
		by: "frames:listeners"
	},
	{
		id: "a-clear-without-a-mark",
		what: "the log does not say that the host cleared the queue",
		find: "    if (this._started && this._depth === 0) this._cleared = true;",
		to: "",
		by: "replays:clears"
	},
	{
		id: "a-replay-that-skips-the-clear",
		what: "the replay does not clear the queue where the recording did",
		find: "      if (tick.cleared) queue.clear();",
		to: "",
		by: "replays:clears"
	},
	{
		id: "a-sparse-load-without-a-mark",
		what: "the log does not say that the host loaded sparse data",
		find: "    for (const watch of this.watches) watch.restoredSparse();",
		to: "",
		by: "replays:sparse-loads"
	},
	{
		id: "a-rewind-without-a-call",
		what: `the replay goes back and does not call \`beforeRewind\``,
		find: "        opts?.beforeRewind?.(tick, index);",
		to: "",
		by: "replays:rewinds"
	},
	{
		id: "an-install-that-is-refused-and-stays",
		what: "installHostCommands that throws leaves its systems and hooks in the world",
		find: `    seams.delete(queue);
    removeSeam(seam);`,
		to: "",
		by: "frames:seams"
	},
	{
		id: "an-uninstall-from-another-world",
		what: "uninstallHostCommands with another world takes the seam out",
		find: "  if (seam?.ecs !== ecs) return false;",
		to: "  if (seam === void 0) return false;",
		by: "frames:foreign"
	},
	{
		id: "a-view-that-misses-the-observers",
		what: "a Solid view shows the value from before the onSet observers",
		find: "    if (meta.scanTick <= drainTick && this._dirtyLists[cid].length === 0)",
		to: "    if (drainTick >= 0)",
		by: "frames:finals"
	},
	{
		id: "a-view-that-takes-from-the-observers",
		what: "an onSet observer does not hear of a write that a Solid view published",
		find: "    this._visitRecords(cid, late.listed, since, next, cb);",
		to: `    this._visitRecords(cid, late.listed, since, next, cb);
    this._dirtyLists[cid].length = 0;`,
		by: "frames:finals"
	},
	{
		id: "a-view-that-publishes-too-early",
		what: "a Solid view publishes before the onSet observers are done",
		find: "    host.store.publishHooks.push(this._onPublish);",
		to: "    host.onSettle(this._onPublish);",
		by: "frames:finals",
		solid: true
	},
	{
		id: "a-view-of-an-undone-frame",
		what: "a view that was made in a frame that went back keeps the rows of that frame",
		find: "      return () => this._resync(this._settled ? this._views : [...this._seeded]);",
		to: "      return () => this._resync(this._settled ? this._views : []);",
		by: "frames:undone-views",
		solid: true
	},
	{
		id: "an-updatefield-that-returns-its-input",
		what: "ecs.updateField returns the number before the column rounds it",
		find: `    this.setField(entityId, def, field, fn(this.getField(entityId, def, field)));
    return this.getField(entityId, def, field);`,
		to: `    const next = fn(this.getField(entityId, def, field));
    this.setField(entityId, def, field, next);
    return next;`,
		by: "frames:stored"
	},
	{
		id: "a-ctx-updatefield-that-returns-its-input",
		what: "ctx.updateField returns the number before the column rounds it",
		find: "    return col[row];",
		to: "    return next;",
		by: "frames:stored"
	},
	{
		id: "a-ctx-removal-with-an-undefined-target",
		what: "ctx.removeRelation with an undefined target removes every link",
		find: '    if (tgt === void 0 && arguments.length > 2) throw undefinedTargetError("ctx.removeRelation");',
		to: "",
		by: "frames:links"
	},
	{
		id: "a-removal-with-an-undefined-target",
		what: "relations.remove with an undefined target removes every link",
		find: '    if (tgt === void 0 && arguments.length > 2) throw undefinedTargetError("relations.remove");',
		to: "",
		by: "frames:links"
	},
	{
		id: "a-flush-that-hides-its-observers",
		what: "a reader never hears what observers did in its own flush",
		find: "    return heard.tick;",
		to: "    return end;",
		by: "frames:flush-groups"
	},
	{
		id: "a-flush-that-counts-for-the-next-reader",
		what: "the note of a flush in a run stays for the next reader",
		find: "    this.heard = null;",
		to: "",
		by: "frames:flush-events"
	},
	{
		id: "a-flush-that-loses-its-events",
		what: "a reader never gets the events that observers sent in its own flush",
		find: "    if (this._events !== null) this._events.runEnded(heard, end, reader);",
		to: "",
		by: "frames:flush-events"
	},
	{
		id: "a-yield-that-does-not-tell-its-caller",
		what: "a run does not hear what an observer did in a run inside it",
		find: `    const heard = this._store.openHeardFlush();
    this._store.beginRun();`,
		to: `    const heard = null;
    this._store.beginRun();`,
		by: "frames:flush-rows"
	},
	{
		id: "a-held-reader-that-gets-more",
		what: "a reader object from before a flush shows the events of that flush",
		find: "    for (const rows of held) rows.held = true;",
		to: "",
		by: "events:flushes"
	},
	{
		id: "a-rollback-that-keeps-the-event-notes",
		what: "transact does not put back which events of a flush a reader still gets",
		find: "      this._unread = unread;",
		to: "",
		by: "frames:flush-events"
	},
	{
		id: "a-save-without-the-unread-events",
		what: "a save drops the events of a flush that a reader still gets",
		find: "        if (kept.length > 0) unread.push({ channel, spans: kept });",
		to: "",
		by: "events:flush-saves"
	},
	{
		id: "an-update-without-a-last-flush",
		what: "the commands of onSet wait for the next update",
		find: "      if (fault === null && settle.length !== 0) {",
		to: "      if (fault === null && settle.length < 0) {",
		by: "frames:endings"
	},
	{
		id: "a-view-that-never-publishes-beside-onset",
		what: "the views publish nothing in a world with onSet observers",
		find: "      const publish = this._store.publishHooks;",
		to: "      const publish = settle.length < 0 ? this._store.publishHooks : [];",
		by: "frames:final-flushes"
	},
	{
		id: "an-error-of-the-last-flush-that-is-lost",
		what: "an update hides the error of its last flush",
		find: `          this._ctx.flush();
        } catch (error) {
          fault = { error };
        }`,
		to: `          this._ctx.flush();
        } catch (error) {
        }`,
		by: "observers:mixed"
	},
	{
		id: "a-last-flush-after-an-error",
		what: "the commands of onSet land although an onSet observer threw",
		find: "      if (fault === null && settle.length !== 0) {",
		to: "      if (settle.length !== 0) {",
		by: "frames:endings"
	},
	{
		id: "an-onadded-that-never-counts-as-done",
		what: `\`onAdded\` runs in each update`,
		find: "    node.hookWaits = false;",
		to: "",
		by: "frames:hooks"
	},
	{
		id: "an-onadded-that-threw-and-is-done",
		what: `an \`onAdded\` that threw never runs again`,
		find: "    const node = this._nodeOf(system);",
		to: `    const node = this._nodeOf(system);
    node.hookWaits = false;`,
		by: "frames:hooks"
	},
	{
		id: "an-onadded-without-a-flush",
		what: `the commands of \`onAdded\` wait for the end of the phase`,
		find: `      ctx.advanceChangeTick();
      ctx.flush();`,
		to: "",
		by: "frames:hooks"
	},
	{
		id: "an-onadded-out-of-order",
		what: "late hooks run in the order of the plan",
		find: "        if (node.hookWaits && (next === void 0 || node.insertionOrder < next.insertionOrder))",
		to: "        if (node.hookWaits)",
		by: "frames:hooks"
	},
	{
		id: "an-onadded-that-a-rollback-forgets",
		what: "a frame that goes back does not run its hooks again",
		find: "        node.hookWaits = true;",
		to: "",
		by: "frames:hooks"
	},
	{
		id: "an-interval-that-counts-updates-in-a-step",
		what: "runEveryNTicks counts updates in the fixed loop",
		find: "    evaluate: (ctx) => (ctx.loopTick - phase) % n === 0",
		to: "    evaluate: (ctx) => (ctx.ecsTick - phase) % n === 0",
		by: "frames:beats"
	},
	{
		id: "a-step-number-outside-the-fixed-loop",
		what: "loopTick stays the number of the last step after the fixed loop",
		find: "      ctx.fixedStep = -1;",
		to: "",
		by: "frames:clocks"
	},
	{
		id: "a-load-without-the-step-count",
		what: "a load starts the count of the fixed steps again",
		find: "    clock.nextStep = view.getFloat64(off, true);",
		to: "",
		by: "frames:clocks"
	},
	{
		id: "a-rollback-that-keeps-the-step-count",
		what: "transact does not put the count of the fixed steps back",
		find: "      Object.assign(host.frameClock(), clock);",
		to: "      Object.assign(host.frameClock(), { nextTick: clock.nextTick, accumulator: clock.accumulator });",
		by: "frames:clocks"
	},
	{
		id: "a-step-size-that-keeps-the-seconds",
		what: "a new fixedTimestep keeps the seconds that wait and not the part of a step",
		find: "    clock.accumulator = clock.accumulator / this._fixedTimestep * step;",
		to: "",
		by: "steppers:sizes"
	},
	{
		id: "a-circle-that-does-not-name-its-set",
		what: "the error of a set against its own member does not name the set",
		find: '      if (ord.before.has(node.descriptor)) throw ownMemberError(node, s, "before", phase);',
		to: "",
		by: "frames:circles"
	},
	{
		id: "a-condition-that-hides-its-relations",
		what: "a combined condition loses the relations that its parts read",
		find: "    if (c.relationReads) relationReads.push(...c.relationReads);",
		to: "",
		by: "frames:gates",
		devOnly: true
	},
	{
		id: "a-slot-that-is-used-again-too-early",
		what: "a system gets the slot of one that was removed in the same frame",
		find: "    if (this._driveDepth !== 0 && this._freedIn === this._drives) return;",
		to: "",
		by: "frames:swaps"
	},
	{
		id: "a-slot-that-never-comes-back",
		what: "a system that replaces itself takes a new slot each time",
		find: "    while (this._freshSlots.length > 0) this._freeSlots.push(this._freshSlots.pop());",
		to: "",
		by: "frames:swaps"
	},
	{
		id: "a-flush-that-takes-the-error-outside",
		what: "a flush in an observer throws the error of the dispatch around it",
		find: "    this._fault = null;",
		to: "",
		by: "frames:faults"
	},
	{
		id: "a-flush-that-drops-the-error-outside",
		what: "a flush in an observer drops the error of the dispatch around it",
		find: "    this._fault = outer.fault;",
		to: "    this._fault = null;",
		by: "frames:faults"
	},
	{
		id: "a-yield-for-an-entity-that-is-gone",
		what: "yieldExisting calls for an entity that the callback before it ended",
		find: "        if (this._store.reportsSet(obs.cid, eid)) fn.call(obs.config, eid, this._ctx);",
		to: "        fn.call(obs.config, eid, this._ctx);",
		by: "frames:yields"
	},
	{
		id: "an-onset-for-no-entity",
		what: "onSet reports an archetype that has no enabled entity",
		find: "        if (obs.disposed || arch.entityCount === 0) return;",
		to: "        if (obs.disposed) return;",
		by: "frames:empties"
	},
	{
		id: "sparse-ticks-that-wrap",
		what: "the ticks of a sparse component wrap at 2^32",
		find: "    if (this.ticks === null) this.ticks = new Float64Array(this._cap);",
		to: "    if (this.ticks === null) this.ticks = new Uint32Array(this._cap);",
		by: "frames:brinks"
	},
	{
		id: "sparse-ticks-that-wrap-after-a-growth",
		what: "the ticks of a sparse component wrap at 2^32 once its store grew",
		find: "      const ticks = new Float64Array(cap);",
		to: "      const ticks = new Uint32Array(cap);",
		by: "frames:brinks"
	},
	{
		id: "row-ticks-that-wrap-after-a-growth",
		what: "the row ticks of a component wrap at 2^32 once the archetype grew",
		find: "        const grown = new Float64Array(cap);",
		to: "        const grown = new Uint32Array(cap);",
		by: "frames:brinks"
	},
	{
		id: "a-walk-that-allows-a-batch-add",
		what: "batchAddComponent in a walk is not refused",
		find: '    if (DEV && srcArch.iterDepth > 0) throw structuralMidWalkError("batchAddComponent");',
		to: "",
		by: "frames:walks",
		devOnly: true
	},
	{
		id: "a-walk-that-allows-a-batch-remove",
		what: "batchRemoveComponent in a walk is not refused",
		find: '    if (DEV && srcArch.iterDepth > 0) throw structuralMidWalkError("batchRemoveComponent");',
		to: "",
		by: "frames:walks",
		devOnly: true
	},
	{
		id: "a-walk-that-allows-a-despawn",
		what: "a despawn of a walked entity is not refused",
		find: "    if (DEV) this._assertOffWalks(id);",
		to: "",
		by: "frames:walks",
		devOnly: true
	},
	{
		id: "a-walk-that-allows-a-flushed-despawn",
		what: "a flush of despawns in a walk is not refused",
		find: `    if (DEV) {
      for (let i = 0; i < deferred.destroyLen; i++)
        if (this.isAlive(buf[i])) this._assertOffWalks(buf[i]);
    }`,
		to: `    if (DEV)
      for (let i = 0; i < deferred.destroyLen; i++)
        ;`,
		by: "frames:walks",
		devOnly: true
	},
	{
		id: "a-sparse-walk-that-loses-a-member",
		what: "a member can leave the sparse component of a walk",
		find: "    if (this.walkDepth > 0 && this.has(index)) this.refuseLeave();",
		to: "",
		by: "frames:walks",
		devOnly: true
	},
	{
		id: "a-walk-that-never-ends",
		what: "a walk whose callback throws counts as one that still runs",
		find: "        if (arch !== void 0) arch.iterDepth--;",
		to: "",
		by: "frames:walks",
		devOnly: true
	},
	{
		id: "a-hierarchy-that-holds-its-rows",
		what: "a hierarchy refuses a change of the entity that it gives",
		find: `      relation,
      maxDepth,
      cb
    );`,
		to: `      relation,
      maxDepth,
      this._walkGuard.each(cb)
    );`,
		by: "frames:walks",
		devOnly: true
	},
	{
		id: "a-hierarchy-that-drops-the-dead",
		what: "a hierarchy leaves out an entity that its callback despawned",
		find: `for (let i = 0; i < orderCount; i++) cb(order[i]);`,
		to: `for (let i = 0; i < orderCount; i++) if (this._host.isAlive(order[i])) cb(order[i]);`,
		by: "frames:walks"
	},
	{
		id: "a-walk-over-sources-that-holds-its-rows",
		what: "`forEachRelatedTo` refuses a change of the entity that it gives",
		find: `this.requireRelations("query.forEachRelatedTo").forEachTargetMatch(target, filter, cb);`,
		to: `this.requireRelations("query.forEachRelatedTo").forEachTargetMatch(target, filter, this._walkGuard.each(cb));`,
		by: "frames:walks",
		devOnly: true
	},
	{
		id: "a-walk-over-sources-that-gives-a-dead-id",
		what: "`forEachRelatedTo` gives the id of a dead source when a new entity has its slot",
		find: `      if (!this._host.isAlive(id)) continue;
      const arch = archetypes[archId];`,
		to: `      if (archId === UNASSIGNED) continue;
      const arch = archetypes[archId];`,
		by: "frames:walks"
	},
	{
		id: "a-walk-over-sources-that-never-looks-again",
		what: "`forEachRelatedTo` gives a source that left the query before its turn",
		find: `      if (!this._host.isAlive(id)) continue;
      const arch = archetypes[archId];
      if (!filter.admits(arch)) continue;`,
		to: `      if (!this._host.isAlive(id)) continue;
      const arch = archetypes[archId];`,
		by: "frames:walks"
	},
	{
		id: "a-run-that-does-not-know-what-waits",
		what: "a reader never hears of the command of another system that its own flush landed",
		find: `      store.beginRun();
`,
		to: "",
		by: "frames:flush-groups"
	},
	{
		id: "a-transition-that-belongs-to-its-caller",
		what: `a system keeps the lists inside its \`transitions\`, and the caller changes them`,
		find: `      whenHas: [...whenHas],
      add: copyList(add),`,
		to: `      whenHas,
      add,`,
		by: "frames:kept",
		devOnly: true
	},
	{
		id: "a-flush-that-forgets-the-one-around-it",
		what: "after a flush inside a flush, the reader object of the outer run shows events that its next run gets again",
		find: "      channel.ready = outer === null || outer.held.has(channel);",
		to: "      channel.ready = true;",
		by: "events:yields"
	},
	{
		id: "a-despawn-check-that-skips-loops",
		what: "a refused despawn in a loop over archetypes ends the entities before the walked one",
		find: " && !accessCheck.inArchetypeLoop()) return;",
		to: ") return;",
		by: "frames:walks",
		devOnly: true
	},
	{
		id: "a-flush-that-lands-commands-of-others-unheard",
		what: "a flush of a run never counts the commands of others that it lands",
		find: "    if (this._deferred.waiting === 0) return null;",
		to: "    return null;",
		by: "frames:flush-rows"
	},
	{
		id: "an-effect-after-the-last-flush-in-the-simulation",
		by: "replays:effects",
		what: "a command of a Solid effect counts as one of the simulation, in a world with observers",
		find: `        this._store.simulating = false;
      }
      const publish = this._store.publishHooks;`,
		to: `      }
      const publish = this._store.publishHooks;`
	},
	{
		id: "a-phase-cycle-that-nobody-refuses",
		by: "frames:order",
		what: "two phases that wait for each other are ordered in some way",
		find: `      if (waiting.has(node)) {
        const names`,
		to: `      if (waiting.has(node)) return;
      if (false) {
        const names`
	},
	{
		id: "a-refused-phase-that-stays",
		by: "frames:order",
		what: `a refused \`addPhase\` leaves its phase in the loop`,
		find: `      this._phases.pop();
      throw error;`,
		to: "      throw error;"
	},
	{
		id: "a-phase-that-comes-before-older-ones",
		by: "frames:order",
		what: "a phase that another one waits for goes in front of every phase",
		find: `      waiting.delete(node);
      sorted.add(node);`,
		to: `      waiting.delete(node);
      sorted.add(node);
      if (node.insertionOrder > 6 && waiting.size > 0) { const rest = [...sorted].filter((one) => one !== node); sorted.clear(); for (const one of [node, ...rest]) sorted.add(one); }`
	},
	{
		id: "a-new-phase-that-moves-the-others",
		by: "frames:order",
		what: "the phases run in the order in which they become free, so a new one moves others",
		find: `    members.forEach(place);
    const order = [...sorted];`,
		to: `    members.forEach(place);
    const order = [];
    while (order.length < members.length) order.push(...members.filter((node) => !order.includes(node) && earlier.get(node).every((one) => order.includes(one))));`
	},
	{
		id: "a-store-that-moves-and-says-no-rows",
		by: "limits:moved",
		what: "a store that moves tells a compiled module 0 rows for each archetype until the next change",
		find: `  _handleBufferResized() {
    this._rowCountsDirty = true;`,
		to: "  _handleBufferResized() {"
	},
	{
		id: "a-left-out-field-that-an-object-has",
		by: "entities:names",
		what: "a field that the caller leaves out gets the member that every object has under its name",
		find: '  return typeof v === "number" ? v : oddValue(values, name, v);',
		to: "  return v ?? 0;"
	},
	{
		id: "a-copy-with-the-members-of-an-object",
		by: "entities:names",
		what: `the copy of the values is a plain object, so a field \`__proto__\` is lost`,
		find: "PlainValues.prototype = /* @__PURE__ */ Object.create(null);",
		to: ""
	},
	{
		id: "a-copy-that-takes-inherited-members",
		by: "entities:names",
		what: "a template takes the member that every object has for a field that the caller leaves out",
		find: 'if (typeof v === "number" || v !== void 0 && holdsField(values, names[i]))',
		to: "if (v !== void 0)"
	},
	{
		id: "a-sparse-cursor-that-starts-on-a-slot",
		by: "surface",
		what: "a sparse cursor that never moved reads and writes the first slot",
		find: `  cursor.__cols = cols;
  cursor.__row = NO_ROW;
  const at = plane === null`,
		to: `  cursor.__cols = cols;
  cursor.__row = 0;
  const at = plane === null`
	},
	{
		id: "a-save-that-names-too-many-free-slots",
		by: "surface",
		what: "a restore makes room for the free slots before it knows that the save holds them",
		find: `  need(freeCount * U322);
`,
		to: ""
	},
	{
		id: "a-save-that-names-too-many-archetypes",
		by: "surface",
		what: "a restore makes room for the archetypes before it knows that the save holds them",
		find: `  need(archCount * 3 * U322);
`,
		to: ""
	},
	{
		id: "a-save-that-forgets-a-byte-order-mark",
		by: "surface",
		what: "a restore reads the name of a plugin store without its byte order mark",
		find: 'var utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });',
		to: 'var utf8Decoder = new TextDecoder("utf-8", { fatal: true });'
	},
	{
		id: "a-store-name-that-utf8-cannot-hold",
		by: "surface",
		what: "a world refuses its own save when the name of a plugin store has half of a surrogate pair",
		find: "      same = entries[i].name === wellFormed(live[i].name);",
		to: "      same = entries[i].name === live[i].name;"
	},
	{
		id: "a-save-of-events-that-forgets-a-byte-order-mark",
		by: "events:saves",
		what: "a restore reads the names of events, systems and observers without their byte order mark",
		find: 'var decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });',
		to: 'var decoder = new TextDecoder("utf-8", { fatal: true });'
	},
	{
		id: "an-event-name-that-utf8-cannot-hold",
		by: "events:saves",
		what: "a world loses the events of its own save when a name has half of a surrogate pair",
		find: "JSON.stringify(names.map(wellFormed))",
		to: "JSON.stringify(names)"
	},
	{
		id: "a-row-that-stops-the-publish",
		by: "views:throws",
		solid: true,
		what: "a projection that throws stops the other rows and views",
		find: `      this._failed.push(eid);
      this._owner._fail(error);`,
		to: "      throw error;"
	},
	{
		id: "a-failed-row-that-nobody-tries-again",
		by: "views:throws",
		solid: true,
		what: "a row whose projection threw keeps its old value until the next write",
		find: "    for (const eid of this._failed) this.pending.add(eid);",
		to: ""
	},
	{
		id: "a-view-that-nobody-got",
		by: "views:throws",
		solid: true,
		what: "a view whose first projection threw stays installed",
		find: `      view.dispose();
      throw error;`,
		to: "      throw error;"
	},
	{
		id: "a-swallowed-projection-error",
		by: "views:throws",
		solid: true,
		what: "the error of a projection never comes out",
		find: "    if (fault !== null) throw fault.error;",
		to: ""
	},
	{
		id: "a-list-that-keeps-an-emptied-archetype",
		by: "stale:held",
		what: "a query keeps an archetype whose last enabled entity left at once",
		find: `    this._rowCountsDirty = true;
    if (arch.enabledCount === 0) staleQueryLists(arch);`,
		to: `    this._rowCountsDirty = true;`
	},
	{
		id: "a-list-that-misses-a-lit-archetype",
		by: "stale:held",
		what: "a query misses an archetype of disabled entities that gets an enabled one",
		find: `if (preLen === 0 || preEnabled === 0 && arch.enabledCount !== 0) staleQueryLists(arch);`,
		to: `if (preLen === 0) staleQueryLists(arch);`
	},
	{
		id: "a-toggle-that-tells-no-list",
		by: "stale:held",
		what: "an enable or a disable changes no list of a query",
		find: `if (preEnabled === 0 !== (arch.enabledCount === 0)) staleQueryLists(arch);`,
		to: ``
	},
	{
		id: "a-flush-that-counts-rows-alone",
		by: "stale:held",
		what: "a flush tells the queries of empty archetypes, and not of ones with no enabled entity",
		find: ` || arch.flushPreEnabled === 0 !== (arch.enabledCount === 0))
        staleQueryLists(arch);`,
		to: `)
        staleQueryLists(arch);`
	},
	{
		id: "a-despawn-that-tells-no-list",
		by: "stale:held",
		what: "a flush of despawns changes no list of a query",
		find: `        if (arch.enabledCount === 0) staleQueryLists(arch);
`,
		to: ``
	},
	{
		id: "a-load-that-tells-no-list",
		by: "stale:held",
		what: "a load and a rollback leave the lists of the queries as they were",
		find: `        this._queries.staleAll();
`,
		to: ``
	},
	{
		id: "a-first-entity-from-the-end",
		by: "stale:held",
		what: "firstEntity gives the last row, also of a disabled entity",
		find: `        const bound = this.includesDisabled ? archs[i].totalCount : archs[i].enabledCount;
        if (bound > 0) return archs[i].entityIds[0];`,
		to: `        return archs[i].entityIds[archs[i].totalCount-1];`
	},
	{
		id: "a-first-entity-without-sparse-terms",
		by: "stale:joins",
		what: "firstEntity takes the dense way for each query",
		find: `  firstEntity() {
    if (this._isDenseOnly()) {`,
		to: `  firstEntity() {
    if (true) {`
	},
	{
		id: "a-rollback-that-keeps-the-last-runs",
		by: "stale:undos",
		what: "a system that ran in a failed frame does not hear its changes again",
		find: `    this._store.onTransact(() => this._schedule.saveRunTicks());
`,
		to: ``
	},
	{
		id: "a-rollback-that-keeps-the-resources",
		by: "stale:undos",
		what: "a failed frame leaves its resources",
		find: `    this._store.onTransact(() => this._store.resources.save());
`,
		to: ``
	},
	{
		id: "a-rollback-that-tells-no-cache",
		by: "stale:undos",
		what: "a rollback leaves the lists and the published rows of the failed frame",
		find: `      host.invalidateCaches();
      const failed`,
		to: `      const failed`
	},
	{
		id: "a-load-that-enables-all",
		by: "stale:saves",
		what: "a load gives each row an enabled entity",
		find: `arch.restoreHostRows(rows, enabledCount);`,
		to: `arch.restoreHostRows(rows, rows.length);`
	},
	{
		id: "a-save-with-sorted-free-slots",
		by: "stale:saves",
		what: "a save loses the order in which the free slots come back",
		find: `freeIndices: this._allocator.snapshotFreeIndices(),`,
		to: `freeIndices: this._allocator.snapshotFreeIndices().sort((a,b)=>a-b),`
	},
	{
		id: "a-load-that-keeps-other-rows",
		by: "stale:saves",
		what: "a load leaves the rows of an archetype that the save does not have",
		find: `for (let i = 0; i < archs.length; i++) archs[i].loadRows(void 0);`,
		to: `for (let i = 0; i < ids.length; i++) archs[ids[i]].loadRows(void 0);`
	},
	{
		id: "a-load-that-loses-the-member-order",
		by: "stale:saves",
		what: "a load leaves the sparse members in the order of their slots",
		find: `    if (order !== null)
      for (let s = 0; s < stores.length; s++) stores[s].orderMembers(order.members[s]);`,
		to: ``
	},
	{
		id: "a-load-that-tells-no-cache",
		by: "stale:saves",
		what: "a load into a used world leaves the lists of its queries",
		find: `    this._host.invalidateCaches();
    this._applySparse(sparse, order);`,
		to: `    this._applySparse(sparse, order);`
	},
	{
		id: "an-add-that-always-writes",
		by: "stale:runs",
		what: "an add that a later remove undoes still counts as a write",
		find: `if (settled === null || settled[i] !== 2) this._noteWrite(compId, src, entRow[idx], eid);`,
		to: `this._noteWrite(compId, src, entRow[idx], eid);`
	},
	{
		id: "a-run-of-adds-with-one-value",
		by: "stale:runs",
		what: "only the last add of a run writes its values",
		find: `if (meta.fieldNames.length > 0) arch.writeFieldsFrom(row, def.id, values, addValues[i], tick);`,
		to: `if (meta.fieldNames.length > 0 && i === end - 1) arch.writeFieldsFrom(row, def.id, values, addValues[i], tick);`
	},
	{
		id: "a-run-of-adds-that-enables",
		by: "stale:runs",
		what: "a queued add enables a disabled entity",
		find: `const disabled = srcRow === UNPLACED_DISABLED3;
        dstRow = tagOnly ?`,
		to: `const disabled = false;
        dstRow = tagOnly ?`
	},
	{
		id: "a-pass-that-skips-few-rows",
		by: "pools:uneven",
		what: "no worker takes an archetype with fewer rows than workers",
		find: `      arch.rows = Math.min(readEnabledCount(buffer, arch.descriptorOff), arch.rowCapacity);
`,
		to: `      arch.rows = Math.min(readEnabledCount(buffer, arch.descriptorOff), arch.rowCapacity);
      if (arch.rows < count) arch.rows = 0;
`
	},
	{
		id: "a-depth-from-the-last-walk",
		by: "stale:orders",
		what: "a hierarchy query keeps the depths of the walk before it",
		find: `    this._depthBase = base + span + 1;`,
		to: `    this._depthBase = base - 1;`
	},
	{
		id: "a-run-that-ends-early",
		by: "limits:aimed",
		what: "the last add of a flush is no part of its run, so a refused run lands in part",
		find: `for (; end < addLen && addIds[end] === eid; end++) {`,
		to: `for (; end < addLen - 1 && addIds[end] === eid; end++) {`
	},
	{
		id: "a-run-that-ends-late",
		by: "stale:runs",
		what: "a run takes the first add of the next entity too",
		find: `for (; end < addLen && addIds[end] === eid; end++) {`,
		to: `for (; end < addLen && (addIds[end] === eid || end > from && addIds[end - 1] === eid); end++) {`
	},
	{
		id: "a-run-that-eats-the-next-add",
		by: "stale:runs",
		what: "the first add behind a run is skipped",
		find: `        i = end - 1;
        if (end < n)`,
		to: `        i = end;
        if (end < n)`
	},
	{
		id: "a-run-that-forgets-the-next-entity",
		by: "stale:runs",
		what: "the add behind a run goes to the entity of the run",
		find: `        if (end < n) nextId = ids[end];
`,
		to: ``
	},
	{
		id: "a-run-that-leaves-its-archetype-untold",
		by: "stale:held",
		what: "a run of adds does not note the archetype that it leaves",
		find: `    if (srcRow >= 0) this._touchInFlush(src);
`,
		to: ``
	},
	{
		id: "a-run-that-tells-no-new-archetype",
		by: "stale:held",
		what: "a run of adds does not note the archetype that it enters",
		find: `    this._touchInFlush(tgt);
    const tagOnly`,
		to: `    const tagOnly`
	},
	{
		id: "a-remove-run-that-leaves-its-archetype-untold",
		by: "stale:held",
		what: "a run of removes does not note the archetype that it leaves",
		find: `    this._touchInFlush(src);
    this._touchInFlush(tgt);
`,
		to: `    this._touchInFlush(tgt);
`
	},
	{
		id: "a-remove-run-that-tells-no-new-archetype",
		by: "stale:held",
		what: "a run of removes does not note the archetype that it enters",
		find: `    this._touchInFlush(src);
    this._touchInFlush(tgt);
`,
		to: `    this._touchInFlush(src);
`
	},
	{
		id: "a-run-where-the-first-value-wins",
		by: "stale:runs",
		what: "of two adds of one component in a run, the first one gives the values",
		find: `if (meta.fieldNames.length > 0) arch.writeFieldsFrom(row, def.id, values, addValues[i], tick);`,
		to: `if (meta.fieldNames.length > 0) arch.writeFieldsFrom(row, def.id, values, addValues[addDefs.indexOf(def, from)], tick);`
	},
	{
		id: "a-remove-that-wins-over-the-next-add",
		by: "stale:runs",
		what: "an add right behind a remove of the same component is lost",
		find: `wins[slot] = add - 1 >= removeAt[i] ?`,
		to: `wins[slot] = add - 1 > removeAt[i] ?`
	},
	{
		id: "a-run-with-one-sparse-value",
		by: "stale:runs",
		what: "each sparse part of a run takes the values of the first add",
		find: `store.setRowFrom(idx, values, addValues[i]);`,
		to: `store.setRowFrom(idx, values, addValues[from]);`
	},
	{
		id: "a-run-that-drops-its-sparse-parts",
		by: "stale:runs",
		what: "a run of adds lands its dense parts alone",
		find: `        if (replaces) store.stampOverwrite(idx, tick);
        store.setRowFrom(idx, values, addValues[i]);
`,
		to: `        if (replaces) store.stampOverwrite(idx, tick);
`
	},
	{
		id: "a-remove-run-that-keeps-its-sparse-parts",
		by: "stale:runs",
		what: "a run of removes takes the dense components alone",
		find: `      if (isSparseDef(def)) {
        this._sparseStoreOf(def).removeFrom(idx, eid);
        continue;
      }
      const cid = def.id;`,
		to: `      if (isSparseDef(def)) continue;
      const cid = def.id;`
	},
	{
		id: "a-run-that-reports-an-add-twice",
		by: "stale:runs",
		what: "two adds of one component in a run give two onAdd calls",
		find: `      has.set(cid);
`,
		to: ``
	},
	{
		id: "a-remove-run-that-reports-twice",
		by: "stale:runs",
		what: "two removes of one component in a run give two onRemove calls",
		find: `      has.clear(cid);
`,
		to: ``
	},
	{
		id: "a-run-that-calls-each-add-a-write",
		by: "stale:runs",
		what: "a remove with an add after it, in a run, also reports a write",
		find: `if (meta.fieldNames.length > 0 && replaces) this._noteWrite(cid, arch, row, eid);`,
		to: `if (meta.fieldNames.length > 0) this._noteWrite(cid, arch, row, eid);`
	},
	{
		id: "a-run-that-notes-no-write",
		by: "stale:runs",
		what: "a run that writes over a component reports no write",
		find: `if (meta.fieldNames.length > 0 && replaces) this._noteWrite(cid, arch, row, eid);`,
		to: ``
	},
	{
		id: "a-remove-run-that-keeps-no-record",
		by: "stale:runs",
		what: "a write that a run of removes takes away is never reported",
		find: `      this._keepRecord(cid, src, srcRow, eid, tgt);
`,
		to: ``
	},
	{
		id: "a-long-run-that-takes-the-cached-step",
		by: "stale:runs",
		what: "a run too long for a key takes the archetype of the last long run",
		find: `      if (key !== COMPOSITE_ADD_UNKEYABLE)
`,
		to: ``
	},
	{
		id: "a-run-that-enables-a-bare-entity",
		by: "stale:runs",
		what: "a run of adds enables a disabled entity that had no component",
		find: `      const disabled = srcRow === UNPLACED_DISABLED3;
      entRow[idx]`,
		to: `      const disabled = false;
      entRow[idx]`
	},
	{
		id: "a-worn-slot-before-a-fresh-one",
		by: "stale:ids",
		what: "a spawn takes a worn slot while the world has unused ones",
		find: `this._highWater <= MAX_INDEX ? null : this._wornIndices;`,
		to: `this._wornIndices.length === 0 ? null : this._wornIndices;`
	},
	{
		id: "a-save-that-turns-the-worn-slots-around",
		by: "stale:ids",
		what: "a load gives the worn slots back in the other order",
		find: `return this._wornIndices.concat(this._freeIndices);`,
		to: `return this._wornIndices.slice().reverse().concat(this._freeIndices);`
	},
	{
		id: "a-load-that-calls-a-worn-slot-free",
		by: "stale:ids",
		what: "after a load and a rollback a worn slot goes before the unused ones",
		find: `(worn ? this._wornIndices : this._freeIndices).push(index);`,
		to: `this._freeIndices.push(index);`
	},
	{
		id: "a-load-that-keeps-the-worn-slots",
		by: "stale:ids",
		what: "a load adds the worn slots of the save to the ones of the world",
		find: `    this._wornIndices.length = 0;
`,
		to: ``
	},
	{
		id: "a-hash-without-the-worn-slots",
		by: "stale:ids",
		what: "two worlds with other worn slots have one hash",
		find: `  for (let i = 0; i < wornIndices.length; i++) h = mixWord(h, wornIndices[i]);
`,
		to: ``
	},
	{
		id: "a-room-that-forgets-the-worn-slots",
		by: "stale:ids",
		what: "a full world refuses a spawn that a worn slot could take",
		find: `needed > MAX_INDEX + 1 + this._wornIndices.length`,
		to: `needed > MAX_INDEX + 1`
	},
	{
		id: "a-spawn-that-raises-no-version",
		by: "stale:hashes",
		what: "the kept hash of the slots misses a spawn",
		find: `  alloc() {
    this.version++;
`,
		to: `  alloc() {
`
	},
	{
		id: "a-despawn-that-raises-no-version",
		by: "stale:hashes",
		what: "the kept hash of the slots misses a despawn",
		find: `  release(index, generation) {
    this.version++;
`,
		to: `  release(index, generation) {
`
	},
	{
		id: "a-chunk-that-skips-a-row-at-a-border",
		by: "pools:uneven",
		what: "a chunk that goes on in the next archetype skips a row there",
		find: `        row = first + end;`,
		to: `        row = first + end + 1;`
	},
	{
		id: "a-chunk-that-repeats-the-row-before-it",
		by: "pools:uneven",
		what: "each chunk also takes the row before it",
		find: `runRows(kernel, bound[b], row - first, end)`,
		to: `runRows(kernel, bound[b], Math.max(0, row - first - 1), end)`
	},
	{
		id: "a-chunk-that-drops-the-next-archetype",
		by: "pools:uneven",
		what: "a chunk ends with its archetype, and nobody takes the rest of it",
		find: `        row = first + end;`,
		to: `        row = stop;`
	},
	{
		id: "a-pass-that-starts-where-the-last-one-ended",
		by: "pools:uneven",
		what: "the word of the next row stays as it is between two passes",
		find: `    Atomics.store(ctl, CTL_NEXT_ROW, 0);
`,
		to: ``
	},
	{
		id: "a-kept-hash-of-the-same-tick",
		by: "stale:hashes",
		what: "a hash is kept for a part that can change again in this tick",
		find: `this.stamp = stamp < before ? stamp : NO_TICK;`,
		to: `this.stamp = stamp;`
	},
	{
		id: "a-kept-hash-of-moved-columns",
		by: "stale:hashes",
		what: "the kept hashes of the columns stay when rows moved",
		find: `if (!stayed) for (let i = 0; i < columns.length; i++) columns[i].stamp = NO_TICK;`,
		to: ``
	},
	{
		id: "no-stamp-in-place-tail",
		by: "stale:hashes",
		what: "the rows of an archetype changed, and the kept hash misses it: a new row",
		find: `  _placeTail(tail, entityRows) {
    this.stampRowsMoved();
`,
		to: `  _placeTail(tail, entityRows) {
`
	},
	{
		id: "no-stamp-in-place-tail-bulk",
		by: "stale:hashes",
		what: "the rows of an archetype changed, and the kept hash misses it: many new rows",
		find: `  _placeTailBulk(start, count) {
    this.stampRowsMoved();
`,
		to: `  _placeTailBulk(start, count) {
`
	},
	{
		id: "no-stamp-in-disable-row",
		by: "stale:hashes",
		what: "the rows of an archetype changed, and the kept hash misses it: a disable",
		find: `structuralMidWalkError("disable");
    this.stampRowsMoved();
`,
		to: `structuralMidWalkError("disable");
`
	},
	{
		id: "no-stamp-in-enable-row",
		by: "stale:hashes",
		what: "the rows of an archetype changed, and the kept hash misses it: an enable",
		find: `structuralMidWalkError("enable");
    this.stampRowsMoved();
`,
		to: `structuralMidWalkError("enable");
`
	},
	{
		id: "no-stamp-in-remove-row",
		by: "stale:hashes",
		what: "the rows of an archetype changed, and the kept hash misses it: a row that goes",
		find: `  removeRow(row, entityRows) {
    this.stampRowsMoved();
`,
		to: `  removeRow(row, entityRows) {
`
	},
	{
		id: "no-stamp-in-add-entity",
		by: "stale:hashes",
		what: "the rows of an archetype changed, and the kept hash misses it: an entity that comes",
		find: `    this._zeroRow(tail);
    this.stampRowsMoved();
`,
		to: `    this._zeroRow(tail);
`
	},
	{
		id: "no-stamp-in-commit-row",
		by: "stale:hashes",
		what: "the rows of an archetype changed, and the kept hash misses it: a spawned row",
		find: `this.changedTick[ids[i]] = tick;
    this.stampRowsMoved();
    this.length++;
`,
		to: `this.changedTick[ids[i]] = tick;
    this.length++;
`
	},
	{
		id: "no-stamp-in-bulk-move",
		by: "stale:hashes",
		what: "the rows of an archetype changed, and the kept hash misses it: the rows of another archetype come",
		find: `      this.changedTick[ids[i]] = tick;
    }
    this.stampRowsMoved();
`,
		to: `      this.changedTick[ids[i]] = tick;
    }
`
	},
	{
		id: "no-stamp-in-clear-rows",
		by: "stale:hashes",
		what: "the rows of an archetype changed, and the kept hash misses it: all rows go",
		find: `  clearRows() {
    this.stampRowsMoved();
`,
		to: `  clearRows() {
`
	},
	{
		id: "no-stamp-in-disable-bare",
		by: "stale:undos",
		what: "a disable of an entity with no component is in no copy",
		find: `holdsUnplacedDisabled = true;
      this._emptyArchetype().stampRowsMoved();
`,
		to: `holdsUnplacedDisabled = true;
`
	},
	{
		id: "no-stamp-in-enable-bare",
		by: "stale:undos",
		what: "an enable of an entity with no component is in no copy",
		find: `      this._emptyArchetype().stampRowsMoved();
      this._noteSparseEnabled(index);`,
		to: `      this._noteSparseEnabled(index);`
	},
	{
		id: "no-touch-in-remove",
		by: "stale:hashes",
		what: "a sparse component changed, and the kept hash misses it: a member that goes",
		find: `    if (DEV) this.assertMayLeave(index);
    this.touch();
`,
		to: `    if (DEV) this.assertMayLeave(index);
`
	},
	{
		id: "no-touch-in-set-field",
		by: "stale:hashes",
		what: "a sparse component changed, and the kept hash misses it: a field write",
		find: `this._cols[fieldIdx], index, value);
    this.touch();
`,
		to: `this._cols[fieldIdx], index, value);
`
	},
	{
		id: "no-touch-in-stamp-member",
		by: "stale:undos",
		what: "a sparse component changed, and the kept hash misses it: one stamp",
		find: `  stampMember(index, tick) {
    if (!(this._pos[index] >= 0)) return;
    this.touch();
`,
		to: `  stampMember(index, tick) {
    if (!(this._pos[index] >= 0)) return;
`
	},
	{
		id: "no-touch-in-stamp-members",
		by: "stale:undos",
		what: "a sparse component changed, and the kept hash misses it: a stamp of all members",
		find: `    if (this._size === 0) return;
    this.touch();
`,
		to: `    if (this._size === 0) return;
`
	},
	{
		id: "no-touch-in-join",
		by: "stale:hashes",
		what: "a sparse component changed, and the kept hash misses it: a member that comes, or a row that is written over",
		find: `  _join(index) {
    this.touch();
`,
		to: `  _join(index) {
`
	},
	{
		id: "no-touch-in-sparse-cursor",
		by: "stale:hashes",
		what: "a write through a sparse cursor changes no kept hash",
		find: `plane.stateTick = now;`,
		to: ``
	},
	{
		id: "no-touch-in-drop-forward",
		by: "stale:hashes",
		what: "the links changed, and the kept hash misses it: the death of a target",
		find: `  _dropForward(index, tgt) {
    this._store.touch();
`,
		to: `  _dropForward(index, tgt) {
`
	},
	{
		id: "no-touch-in-link",
		by: "stale:hashes",
		what: "the links changed, and the kept hash misses it: a second link of a source",
		find: `    const idx = getEntityIndex(src);
    this._store.touch();
`,
		to: `    const idx = getEntityIndex(src);
`
	},
	{
		id: "no-touch-in-unlink",
		by: "stale:hashes",
		what: "the links changed, and the kept hash misses it: one link of several goes",
		find: `    this._store.touch();
    const emptied`,
		to: `    const emptied`
	},
	{
		id: "a-rollback-with-the-number-and-not-the-ids",
		by: "stale:undos",
		what: "a rollback puts back the number of the rows and not their entities",
		find: `    putPrefix(this._eids, save.eids, n);
`,
		to: ``
	},
	{
		id: "a-rollback-with-the-number-and-not-the-values",
		by: "stale:undos",
		what: "a rollback puts back the number of a sparse component and not its values",
		find: `    for (let f = 0; f < this._cols.length; f++) putPrefix(this._cols[f], save.cols[f], cap);
`,
		to: ``
	},
	{
		id: "a-transact-in-the-tick-of-the-last-write",
		by: "stale:hashes",
		prodOnly: true,
		what: "a transact copies in the tick of the last write, so a write right after it is in no copy",
		find: `    this._host.advanceChangeTick();
    const host = this._host;`,
		to: `    const host = this._host;`
	},
	{
		id: "a-copy-of-the-slots-that-forgets-the-slots",
		by: "stale:undos",
		what: "a transact keeps its copy of the slots when only ids changed",
		find: `let placed = this._slots === slots;`,
		to: `let placed = this._slots !== NO_TICK;`
	},
	{
		id: "a-copy-of-the-slots-that-forgets-the-rows",
		by: "stale:undos",
		what: "a transact keeps its copy of the slots when only rows moved",
		find: `      if (this._rows[i]?.rowsTick !== archs[i].rowsTick) placed = false;
`,
		to: ``
	},
	{
		id: "a-copy-that-counts-the-rows",
		by: "stale:undos",
		what: "a transact keeps its copy of an archetype with as many rows as before",
		find: `return save.rowsTick === this.rowsTick && save.bufs.length`,
		to: `return save.length === this.length && save.rowsTick !== NO_TICK && save.bufs.length`
	},
	{
		id: "a-copy-that-forgets-the-columns",
		by: "stale:undos",
		what: "a transact copies no column of an archetype whose rows stayed",
		find: `if (stayed && save.ticks[i] === tick) continue;`,
		to: `if (stayed) continue;`
	},
	{
		id: "a-copy-that-forgets-the-row-ticks",
		by: "stale:undos",
		what: "a transact copies the values and not the row ticks",
		find: `      if (plane >= 0) {
        const b = this.flatColumns`,
		to: `      if (false) {
        const b = this.flatColumns`
	},
	{
		id: "no-record-in-add",
		by: "stale:undos",
		what: "a rollback misses a change of the links: one more member",
		find: `      if (this._recording && !set.has(member)) this._record(key);
`,
		to: ``
	},
	{
		id: "no-record-in-first-add",
		by: "stale:undos",
		what: "a rollback misses a change of the links: the first member of a key",
		find: `    if (this._recording) this._record(key);
    this._sets.set(key, (/* @__PURE__ */ new Set()).add(member));`,
		to: `    this._sets.set(key, (/* @__PURE__ */ new Set()).add(member));`
	},
	{
		id: "no-record-in-delete",
		by: "stale:undos",
		what: "a rollback misses a change of the links: a member that goes",
		find: `    if (this._recording && set.has(member)) this._record(key);
`,
		to: ``
	},
	{
		id: "no-record-in-drop",
		by: "stale:undos",
		what: "a rollback misses a change of the links: all members of a key go",
		find: `    if (this._recording) this._record(key);
    this._sets.delete(key);
    return set;`,
		to: `    this._sets.delete(key);
    return set;`
	},
	{
		id: "no-record-in-clear",
		by: "stale:undos",
		what: "a rollback misses a change of the links: all keys go",
		find: `    if (this._recording) for (const key of this._sets.keys()) this._record(key);
`,
		to: ``
	},
	{
		id: "a-record-of-the-last-state",
		by: "stale:undos",
		what: "a relation records each change of a key again, so a rollback stops halfway",
		find: `    if (this._before.has(key)) return;
`,
		to: ``
	},
	{
		id: "a-record-of-the-sources-alone",
		by: "stale:undos",
		what: "a rollback puts back the sources of each target, and not the targets of a source",
		find: `    super.undoRecord();
    this._forward.undo();`,
		to: `    super.undoRecord();`
	},
	{
		id: "a-save-with-short-columns",
		by: "stale:saves",
		what: "a save copies a column by its row count and not by its bytes",
		find: `byteOff + desc.rowCount * stride)`,
		to: `byteOff + desc.rowCount)`
	},
	{
		id: "a-save-without-the-last-row",
		by: "stale:saves",
		what: "a save leaves the last row of a column out",
		find: `byteOff + desc.rowCount * stride)`,
		to: `byteOff + Math.max(0, desc.rowCount - 1) * stride)`
	},
	{
		id: "a-save-without-the-disabled-rows",
		by: "stale:saves",
		what: "a save copies the enabled rows of a column alone",
		find: `byteOff + desc.rowCount * stride)`,
		to: `byteOff + desc.enabledCount * stride)`
	},
	{
		id: "a-save-with-short-slots",
		by: "stale:saves",
		what: "a save leaves out the row of the last entity slot",
		find: `  copy(entityIndexRowsOff(to, capacity), entityIndexRowsOff(from, oldCapacity));`,
		to: `  target.set(new Uint8Array(source.buffer, source.byteOffset + entityIndexRowsOff(from, oldCapacity), Math.max(0, length - 1) * 4), entityIndexRowsOff(to, capacity));`
	},
	{
		id: "a-save-with-the-generations-of-the-living",
		by: "stale:saves",
		what: "a save cuts the generations at the count of slots less one",
		find: `  copy(entityIndexGenerationsOff(to), entityIndexGenerationsOff(from));`,
		to: `  target.set(new Uint8Array(source.buffer, source.byteOffset + entityIndexGenerationsOff(from), Math.max(0, length - 1) * 4), entityIndexGenerationsOff(to));`
	},
	{
		id: "an-order-for-other-matches",
		by: "stale:orders",
		what: "a hierarchy keeps its order when an entity enters or leaves the match",
		find: ` || !this._matchesAgain(kept, count)`,
		to: ``
	},
	{
		id: "an-order-for-as-many-matches",
		by: "stale:orders",
		what: "a hierarchy keeps its order when another entity takes the place of one",
		find: `    for (let i = 0; i < count; i++) if (matched[i] !== found[i]) return false;
`,
		to: ``
	},
	{
		id: "an-order-that-misses-a-dead-parent",
		by: "stale:orders",
		what: "a relation with keep holds the depth below a parent that died",
		find: `const slots = deadParents ? this._host.slotsVersion() : 0;`,
		to: `const slots = 0;`
	},
	{
		id: "an-order-that-misses-a-link",
		by: "stale:orders",
		what: "a hierarchy keeps its order when a link changed",
		find: `kept.linkTick !== store.stateTick || `,
		to: ``
	},
	{
		id: "an-order-of-the-same-tick",
		by: "stale:orders",
		what: "an order is kept for links that can change again in this tick",
		find: `kept.linkTick = store.stateTick < this._host.changeTick() ? store.stateTick : NO_TICK;`,
		to: `kept.linkTick = store.stateTick;`
	},
	{
		id: "an-order-that-a-nested-walk-overwrites",
		by: "stale:orders",
		what: "a walk inside a walk writes over the order of the outer one",
		find: `kept.walks > 0 ? new Uint32Array(end) : roomFor(kept.order, end)`,
		to: `roomFor(kept.order, end)`
	},
	{
		id: "a-stale-mark-that-stays-in-a-plain-query",
		by: "stale:held",
		what: "a plain query makes its list again and leaves the mark, so the next change tells nobody",
		find: `        src[i].queryListsStale = false;
        if (src[i].enabledCount > 0)`,
		to: `        if (src[i].enabledCount > 0)`
	},
	{
		id: "a-stale-mark-that-stays-with-disabled",
		by: "stale:held",
		what: "the same in a query with disabled entities",
		find: `        src[i].queryListsStale = false;
        if (src[i].totalCount > 0)`,
		to: `        if (src[i].totalCount > 0)`
	},
	{
		id: "a-stale-mark-that-stays-in-a-filtered-query",
		by: "stale:held",
		what: "the same in a query with an archetype term",
		find: `      arch.queryListsStale = false;
`,
		to: ``
	},
	{
		id: "a-stale-mark-cleared-for-shown-rows-alone",
		by: "stale:held",
		what: "a query clears the mark of the archetypes that it lists, and not of the empty ones",
		find: `        src[i].queryListsStale = false;
        if (src[i].enabledCount > 0) dst.push(src[i]);`,
		to: `        if (src[i].enabledCount > 0) {
          src[i].queryListsStale = false;
          dst.push(src[i]);
        }`
	},
	{
		id: "a-stale-mark-that-tells-one-list",
		by: "stale:held",
		what: "a change tells the first query of an archetype alone",
		find: `for (let i = 0; i < lists.length; i++) lists[i].epoch++;`,
		to: `if (lists.length > 0) lists[0].epoch++;`
	},
	{
		id: "a-load-that-tells-the-marked-queries",
		by: "stale:held",
		what: "a load tells the queries of archetypes that change, and not all",
		find: `for (let i = 0; i < registered.length; i++) registered[i].epoch++;`,
		to: `for (let i = 1; i < registered.length; i++) registered[i].epoch++;`
	},
	{
		id: "a-new-archetype-that-knows-no-query",
		by: "stale:held",
		what: "a query never hears of an archetype that came after it",
		find: `        archetype.queryLists.push(matched);
`,
		to: ``
	},
	{
		id: "a-new-query-that-no-archetype-knows",
		by: "stale:held",
		what: "a query never hears of an archetype that was there before it",
		find: `    for (let i = 0; i < archetypes.length; i++) archetypes[i].queryLists.push(matched);
`,
		to: ``
	},
	{
		id: "bits-that-miss-an-add",
		by: "stale:joins",
		what: "a member that comes gets no slot bit",
		find: `      this._bits[index >> WORD_SHIFT] |= 1 << index;
`,
		to: ``
	},
	{
		id: "bits-that-miss-a-remove",
		by: "stale:joins",
		what: "a member that goes keeps its slot bit",
		find: `      this._bits[index >> WORD_SHIFT] &= ~(1 << index);
`,
		to: ``
	},
	{
		id: "bits-that-do-not-grow",
		by: "stale:joins",
		what: "the slot bits keep their size when the component grows",
		find: `    if (this._bitsLive) {
      const bits = new Int32Array(cap / SLOTS_PER_WORD);`,
		to: `    if (false) {
      const bits = new Int32Array(cap / SLOTS_PER_WORD);`
	},
	{
		id: "bits-that-grow-empty",
		by: "stale:joins",
		what: "the slot bits of before are gone after a growth",
		find: `      bits.set(this._bits);
`,
		to: ``
	},
	{
		id: "bits-that-outlive-a-clear",
		by: "stale:joins",
		what: "clear() and a load leave the slot bits",
		find: `    this.touch();
    this._bitsLive = false;`,
		to: `    this.touch();`
	},
	{
		id: "a-join-without-the-last-word",
		by: "stale:joins",
		what: "a walk by slot leaves out the last, partly used word",
		find: `var wordsFor = (slots) => slots + SLOTS_PER_WORD - 1 >> WORD_SHIFT;`,
		to: `var wordsFor = (slots) => slots >> WORD_SHIFT;`
	},
	{
		id: "a-join-as-short-as-its-exclude",
		by: "stale:joins",
		what: "a walk by slot ends where the bits of an excluded component end",
		find: `      if (w < bits.length) word &= ~bits[w];`,
		to: `      word = w < bits.length ? word & ~bits[w] : 0;`
	},
	{
		id: "a-join-that-reads-a-word-once",
		by: "stale:joins",
		what: "a callback removes a member of the same word, and the walk still gives it",
		find: `slotBitChanges !== readAt && `,
		to: `false && `
	},
	{
		id: "an-only-match-that-is-the-first",
		by: "stale:joins",
		what: "singleEntity gives the first match when there are more",
		find: `const limit = only ? 2 : 1;`,
		to: `const limit = 1;`
	},
	{
		id: "a-batch-by-slot-that-skips-a-slot",
		by: "stale:joins",
		what: "`forEachIds` by slot starts each run one slot late",
		find: `          this._runNext = slot + 1;`,
		to: `          this._runNext = slot + 2;`
	},
	{
		id: "a-load-that-raises-no-version",
		by: "stale:hashes",
		what: "the kept hash of the slots misses a load",
		find: `  setHighWater(value) {
    this.version++;
    this._highWater = value;
  }
  restoreHostState(freeIndices, aliveCount) {
    this.version++;
`,
		to: `  setHighWater(value) {
    this._highWater = value;
  }
  restoreHostState(freeIndices, aliveCount) {
`
	},

	{
		id: "a-join-that-counts-no-bit-change",
		by: "stale:joins",
		what: "a callback adds an excluded component to an entity of the same word, and the walk still gives it",
		find: `      this._bits[index >> WORD_SHIFT] |= 1 << index;
      slotBitChanges = slotBitChanges + 1 | 0;`,
		to: `      this._bits[index >> WORD_SHIFT] |= 1 << index;`
	},
	{
		id: "a-clear-that-counts-no-bit-change",
		by: "stale:joins",
		what: "a callback loads a save, and the walk goes on with the bits from before",
		find: `    this._bitsLive = false;
    slotBitChanges = slotBitChanges + 1 | 0;`,
		to: `    this._bitsLive = false;`
	},
	{
		id: "a-transact-that-forgets-the-events",
		by: "events:throws",
		what: "a `transact` that throws keeps the events and the positions of its frame",
		find: `      host.store.installEvents(registry);
      host.store.onTransact(() => registry.save());`,
		to: `      host.store.installEvents(registry);`
	},
	{
		id: "a-compare-by-words-at-any-byte",
		by: "stale:undos",
		devOnly: true,
		what: "the search for unreported writes reads words of a small column that starts between two words",
		find: `if (((kept.byteOffset | live.byteOffset) & 3) === 0) {`,
		to: `if (true) {`
	},
	{
		id: "a-remove-run-that-keeps-the-old-archetypes",
		by: "limits:moved",
		what: "the removes behind a run go on with the old archetypes of the entities after the run moved the store",
		find: `        i = this._flushRemoveRun(i, eid, idx) - 1;
        entArch = this._entityArchetypes;
        entRow = this._entityRows;
        entGens = this._entityAllocator.generations;
`,
		to: `        i = this._flushRemoveRun(i, eid, idx) - 1;
        entRow = this._entityRows;
        entGens = this._entityAllocator.generations;
`
	},
	{
		id: "a-remove-run-that-keeps-the-old-rows",
		by: "limits:moved",
		what: "the removes behind a run go on with the old rows of the entities after the run moved the store",
		find: `        i = this._flushRemoveRun(i, eid, idx) - 1;
        entArch = this._entityArchetypes;
        entRow = this._entityRows;
        entGens = this._entityAllocator.generations;
`,
		to: `        i = this._flushRemoveRun(i, eid, idx) - 1;
        entArch = this._entityArchetypes;
        entGens = this._entityAllocator.generations;
`
	},
	{
		id: "a-remove-run-that-keeps-the-old-generations",
		by: "limits:moved",
		what: "the removes behind a run go on with the old generations of the entities after the run moved the store",
		find: `        i = this._flushRemoveRun(i, eid, idx) - 1;
        entArch = this._entityArchetypes;
        entRow = this._entityRows;
        entGens = this._entityAllocator.generations;
`,
		to: `        i = this._flushRemoveRun(i, eid, idx) - 1;
        entArch = this._entityArchetypes;
        entRow = this._entityRows;
`
	},

	{
		id: "a-load-that-keeps-the-numbers-of-the-rows",
		by: "stale:hashes",
		what: "a load changes the rows of an archetype, and the numbers stay as they were",
		find: `    this.snapshots.restore(bytes);
    this._deferred.clear();
    const tick = this.advanceChangeTick();
    for (const arch of this._archGraph.archetypes) arch.stampRestored(tick);
    this._stampSparseRestored(tick);
`,
		to: `    const numbers = this._archGraph.archetypes.map((part) => part.rowsTick);
    this.snapshots.restore(bytes);
    this._deferred.clear();
    const tick = this.advanceChangeTick();
    for (const arch of this._archGraph.archetypes) arch.stampRestored(tick);
    this._stampSparseRestored(tick);
    this._archGraph.archetypes.forEach((part, i) => part.rowsTick = numbers[i] ?? part.rowsTick);
`
	},
	{
		id: "a-load-that-keeps-the-numbers-of-the-members",
		by: "stale:hashes",
		what: "a load changes the sparse components and the links, and their numbers stay as they were",
		find: `    this.snapshots.restore(bytes);
    this._deferred.clear();
    const tick = this.advanceChangeTick();
    for (const arch of this._archGraph.archetypes) arch.stampRestored(tick);
    this._stampSparseRestored(tick);
`,
		to: `    const numbers = this._sparseStores.map((part) => part.stateTick);
    this.snapshots.restore(bytes);
    this._deferred.clear();
    const tick = this.advanceChangeTick();
    for (const arch of this._archGraph.archetypes) arch.stampRestored(tick);
    this._stampSparseRestored(tick);
    this._sparseStores.forEach((part, i) => part.stateTick = numbers[i] ?? part.stateTick);
`
	}
];

// ── the battery each mutant is run against ──────────────────────────────────
// Small and fast: a mutant that survives all of these is a real blind spot, and
// the point is to learn that quickly rather than to soak.
// `erase:14` and the growth case are not redundant with the small ones: the
// row-plane grow path (a stale buffer view, an over-reported capacity) only
// misbehaves once an archetype outgrows the capacity it was prewarmed with, and
// the small cases never get there. Both of those mutants escaped the battery
// until a case that actually grows large archetypes was added.
const BATTERY = [
	{ name: "erase:8", args: ["--net=erase:8", "--batch=4", "--verify=1", "--snap=8"] },
	{ name: "dup:6", args: ["--net=dup:6", "--batch=4", "--verify=1", "--snap=8"] },
	{
		name: "random:3",
		args: ["--net=random:3,30,18,20", "--steps=4000", "--batch=8", "--verify=2", "--snap=32"]
	},
	// the two large cases keep the fingerprint at each tick, which is what names the
	// tick of a fault in a large archetype, and they give the checkpoints inside a
	// tick a cadence: each checkpoint is one more scan of each agent, and the battery
	// must stay fast.
	{
		name: "erase:14",
		args: ["--net=erase:14", "--batch=32", "--verify=8", "--snap=0", "--phase=8"]
	},
	{
		name: "grow:2",
		args: [
			"--net=random:2,24,24,12",
			"--steps=20000",
			"--batch=32",
			"--verify=16",
			"--snap=0",
			"--phase=8"
		]
	},
	// the float arm. `Mix.mf32` and `Mix.bf32` exist in this arm alone, so a fault in
	// the `f32` path of the row plane has no other case that can show it.
	{ name: "float:dup6", args: ["--net=dup:6", "--float", "--batch=4", "--verify=1", "--snap=0"] },
	// the arms for the layout of the memory. Each case above runs at a store base of
	// 0, and under the default cap. A fault in either one is inert there.
	{ name: "memory", args: ["--memory"] },
	// the pool. Each case above runs one thread, so a fault in the host half of the
	// pool is inert there. The worker itself runs the sources of the tree, and a
	// mutant lives in the bundle. So this case reads the host half alone.
	{ name: "workers", args: ["--workers"] },
	// each tick fails and is retried. No other case calls `ecs.transact`.
	{ name: "transact", args: ["--transact"] },
	// a load into a later world, and a frame that throws with no rollback.
	{ name: "histories", args: ["--histories"] },
	// random queries. The net composes each query one time, over the shapes it needs.
	{ name: "queries", args: PROD ? ["--queries", "--prod"] : ["--queries"] },
	// random histories of one small world. The net spawns from templates and gives
	// plain values, so it never reads a source that its own call moves.
	{ name: "entities", args: PROD ? ["--entities", "--prod"] : ["--entities"] },
	// each writer against each reader of changes, with the Solid views among them.
	{ name: "changes", args: PROD ? ["--changes", "--prod"] : ["--changes"] },
	// the probes of the API surface. This case comes late for a reason: each case above
	// keeps the mechanism that it had, and this case adds the parts of the API that no
	// simulation reaches. Before this case, each case named a `--net=`. Therefore
	// `surface.mjs` never ran against a mutant, and no probe in it had evidence that
	// it can fail.
	{ name: "surface", args: ["--surface"] },
	// worlds with too little memory. This case and the ones after it come last, because each of
	// their mutants names its family, and no other mutant must wait for them.
	{ name: "limits", args: PROD ? ["--limits", "--prod"] : ["--limits"] },
	// the lives of a pool, and workers that miss their join.
	{ name: "pools", args: PROD ? ["--pools", "--prod"] : ["--pools"] },
	// systems that come and go, in an order and with hooks.
	{ name: "systems", args: PROD ? ["--systems", "--prod"] : ["--systems"] },
	// observers that come and go inside a callback.
	{ name: "observers", args: PROD ? ["--observers", "--prod"] : ["--observers"] },
	// each reader against each event.
	{ name: "events", args: PROD ? ["--events", "--prod"] : ["--events"] },
	// the primitives against native ones.
	{ name: "primitives", args: PROD ? ["--primitives", "--prod"] : ["--primitives"] },
	// a frame stepper against a frame source.
	{ name: "steppers", args: PROD ? ["--steppers", "--prod"] : ["--steppers"] },
	// Solid views and the owners that end them.
	{ name: "views", args: PROD ? ["--views", "--prod"] : ["--views"] },
	// a recorded session against its replay.
	{ name: "replays", args: PROD ? ["--replays", "--prod"] : ["--replays"] },
	// two worlds, their states and their hashes.
	{ name: "hashes", args: PROD ? ["--hashes", "--prod"] : ["--hashes"] },
	// what an update owes to its readers, observers, hooks and host.
	{ name: "frames", args: PROD ? ["--frames", "--prod"] : ["--frames"] },
	// worlds that are asked often, beside worlds that are asked late.
	{ name: "stale", args: PROD ? ["--stale", "--prod"] : ["--stale"] }
];

function runOracle(libPath, args, solidPath = baseSolid) {
	return new Promise((resolve) => {
		const child = spawn(
			process.execPath,
			[path.join(here, "run.mjs"), `--lib=${libPath}`, `--solid=${solidPath}`, "--quiet", ...args],
			{ cwd: root, timeout: 180000 }
		);
		let out = "";
		child.stdout.on("data", (chunk) => (out += chunk));
		child.stderr.on("data", (chunk) => (out += chunk));
		child.on("close", (status, signal) =>
			resolve({ ok: status === 0, out, status, timedOut: signal === "SIGTERM" })
		);
	});
}

/** Run `work` on each item, `JOBS` at a time, and give the results in order. */
async function inParallel(items, work) {
	const results = new Array(items.length);
	let next = 0;
	const lane = async () => {
		while (next < items.length) {
			const i = next++;
			results[i] = await work(items[i]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(JOBS, items.length) }, lane));
	return results;
}

/**
 * What found the mutant, and by which mechanism.
 *
 * The exit code says only "something failed". This separates the layers that
 * `README.md` bills as the oracle from an error that the engine threw on its own.
 * A `DIVERGENCE` report is an oracle layer. So is any `fail()` of the harness: those
 * carry a `[ecs]`, `[ref]` or `[prov]` tag and the case and tick. Anything else is
 * the engine, and an engine error is a detection but not evidence about the oracle.
 */
function reason(out) {
	const lines = out
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	const i = lines.findIndex((l) => l === "DIVERGENCE");
	if (i >= 0 && lines[i + 1]) {
		const by = lines[i + 1].includes("[ecs]: threw ") ? "engine" : "oracle";
		return { by, why: lines[i + 1] };
	}
	// `fail()` throws a plain `Error` whose message names the case, the tick and the
	// layer in brackets. The harness's own observer bookkeeping throws with an
	// `observer:` prefix. Both are the oracle finding the fault.
	const harness = lines.find(
		(l) => /^Error: .*\[(ecs|ref|prov)[^\]]*\]:/.test(l) || l.startsWith("Error: observer:")
	);
	if (harness !== undefined) return { by: "oracle", why: harness };
	const err = lines.find((l) => /Error:|error:/.test(l));
	return { by: "engine", why: err ?? lines[lines.length - 1] ?? "(no output)" };
}

// ── sanity: the unmutated bundle must pass the whole battery ────────────────
console.log(`mutation test, ${PROD ? "production" : "development"} build, baseline first\n`);
const baselines = new Map();
/** Run a case one time against the bundle without a mutant. A failure ends the whole run. */
function baseline(c) {
	const known = baselines.get(c.name);
	if (known !== undefined) return known;
	const run = runOracle(base, c.args).then((r) => {
		if (!r.ok) {
			console.error(`BASELINE FAILED on ${c.name}, fix the harness before trusting mutants`);
			console.error(r.out);
			process.exit(1);
		}
		console.log(`  baseline ${c.name.padEnd(12)} pass`);
	});
	baselines.set(c.name, run);
	return run;
}
/** The one family that a mutant names in `by`, as a case. */
function smallCase({ by }) {
	if (by === undefined) return null;
	const [layer, family] = by.split(":");
	return { name: by, args: [`--${layer}`, `--family=${family}`, ...(PROD ? ["--prod"] : [])] };
}
// With `--only` and `--small` a case waits for the first mutant that needs it.
if (ONLY === null && !SMALL && !CHECK) await inParallel(BATTERY, baseline);

// ── run every mutant ────────────────────────────────────────────────────────
const selected = MUTANTS.filter(
	(m) => (ONLY === null || ONLY.has(m.id)) && (!SMALL || m.by !== undefined)
);
console.log(
	`\n${selected.length} mutants x ${SMALL ? "their own family" : `${BATTERY.length} cases`}` +
		`${ONLY === null ? "" : "  (--only)"}\n`
);
const escaped = [];
const skipped = [];
const byMechanism = { oracle: [], engine: [] };
await inParallel(selected, runMutant);
fs.writeFileSync(caughtFile, JSON.stringify(caughtLast, null, "\t"));

async function runMutant(m) {
	// A mutant that names a guard of a development build cannot fire in a
	// production build. The flag is false there, so the branch and the mutation are
	// both inert. A skip is the honest result, and an escape is not.
	if (PROD && m.devOnly === true) {
		skipped.push(m.id);
		console.log(`  skipped  ${m.id.padEnd(28)} names a guard that a production build does not run`);
		return;
	}
	if (!PROD && m.prodOnly === true) {
		skipped.push(m.id);
		console.log(`  skipped  ${m.id.padEnd(28)} a guard of the development build stands before it`);
		return;
	}
	const src = m.solid === true ? baseSolidSrc : baseSrc;
	const hits = src.split(m.find).length - 1;
	if (hits !== 1) {
		console.error(
			`  ${m.id}: pattern matched ${hits}x in the bundle (want exactly 1), mutant is stale`
		);
		escaped.push({ ...m, why: `pattern matched ${hits}x` });
		return;
	}
	const file = path.join(outDir, `${m.id}${PROD ? ".prod" : ""}.mjs`);
	fs.writeFileSync(
		file,
		src.replace(m.find, () => m.to)
	);
	// A bundle that does not parse fails each case, and that says nothing about the oracle.
	if (spawnSync(process.execPath, ["--check", file]).status !== 0) {
		console.error(`  ${m.id}: the bundle does not parse, mutant is broken`);
		escaped.push({ ...m, why: "the bundle does not parse" });
		return;
	}

	if (CHECK) return;

	let caughtBy = null;
	const catchers = [];
	const slow = [];
	// `first` names the case that should catch this mutant, and `by` names one family of a
	// layer, `layer:family`. The rest still run when it does not, so the hint saves time and
	// cannot hide an escape.
	const small = smallCase(m);
	const hint = caughtLast[m.id] ?? m.first;
	const cases = [...BATTERY].sort((x, y) => (y.name === hint) - (x.name === hint));
	if (SMALL) cases.length = 0;
	if (small !== null) cases.unshift(small);
	for (const c of cases) {
		await baseline(c);
		const r =
			m.solid === true ? await runOracle(base, c.args, file) : await runOracle(file, c.args);
		if (r.timedOut) {
			slow.push(c.name);
			continue;
		}
		if (!r.ok) {
			caughtBy ??= { case: c.name, ...reason(r.out) };
			catchers.push(c.name);
			if (!ALL) break;
		}
	}
	if (caughtBy === null) {
		const why =
			slow.length > 0 ? `no catch, and a timeout in ${slow.join(", ")}` : "survived every case";
		console.log(`  ESCAPED  ${m.id.padEnd(28)} ${m.what}`);
		escaped.push({ ...m, why });
	} else {
		byMechanism[caughtBy.by].push(m.id);
		if (caughtBy.case !== m.by) caughtLast[m.id] = caughtBy.case;
		console.log(
			`  ${caughtBy.by === "oracle" ? "oracle " : "engine "} ${m.id.padEnd(28)} by ${catchers.join(", ")}`
		);
		console.log(`           ${" ".repeat(28)} ${caughtBy.why.slice(0, 140)}`);
	}
}

console.log("");
// Both counts, always. "14 of 14 caught" is true and it is not the whole answer:
// the mutants that only the engine found say nothing about the layers of the
// oracle, and one of them needs a guard that the released package removes.
if (ONLY !== null) {
	const unknown = [...ONLY].filter((id) => !MUTANTS.some((m) => m.id === id));
	if (unknown.length > 0) {
		console.error(`\n--only names no such mutant: ${unknown.join(", ")}`);
		process.exit(1);
	}
}
const ran = selected.length - skipped.length;
if (CHECK) {
	console.log(`${escaped.length} of ${ran} mutants no longer match the engine`);
	process.exit(escaped.length > 0 ? 1 : 0);
}
console.log(
	`${byMechanism.oracle.length}/${ran} caught by an ORACLE layer, ` +
		`${byMechanism.engine.length}/${ran} caught by an ENGINE error, ` +
		`${escaped.length} escaped   (${PROD ? "production" : "development"} build)`
);
if (skipped.length > 0) {
	console.log(`  skipped: ${skipped.join(", ")}`);
	console.log(
		PROD
			? `  Each one names a guard that a production build does not run.`
			: `  A guard of the development build stands before each one.`
	);
}
if (byMechanism.engine.length > 0) {
	console.log(`  engine-caught: ${byMechanism.engine.join(", ")}`);
	console.log(`  These prove that the bug is fatal. They do not prove that the oracle sees it.`);
}
if (escaped.length > 0) {
	console.error(`\n${escaped.length}/${ran} mutants ESCAPED, the oracle has blind spots:`);
	for (const e of escaped) console.error(`  ${e.id}: ${e.what} (${e.why})`);
	process.exit(1);
}
console.log(`ok, all ${ran} mutants caught`);
