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
 * about the rest. `--all` runs each case against each mutant, and names every case
 * that catches it. Without it a mutant stops at its first catch. `--jobs=N` runs N
 * mutants at a time. The default is half of the cores.
 * `--from=DIR` reads the engine from another directory with a `src/`. Use it when the
 * battery needs a fix that this tree does not have.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import url from "node:url";
import { spawn } from "node:child_process";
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
const jobsArg = process.argv.find((a) => a.startsWith("--jobs="));
const JOBS =
	jobsArg === undefined
		? Math.max(1, os.availableParallelism() >> 1)
		: Number(jobsArg.slice("--jobs=".length));
if (!Number.isInteger(JOBS) || JOBS < 1) throw new Error("--jobs needs a positive integer");
const base = path.join(outDir, PROD ? "base.prod.mjs" : "base.mjs");
const fromArg = process.argv.find((a) => a.startsWith("--from="));
const from = fromArg === undefined ? root : path.resolve(fromArg.slice("--from=".length));
await buildLib(base, { dev: !PROD, from });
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
    const set = this._reverse.get(tgt);
    if (set === void 0) return;`,
		to: `  _unlinkReverse(tgt, src) {
    const set = this._reverse.get(tgt);
    if (set !== void 0) return;`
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
		find: `      if (this._marks !== null) this._marks.set(getEntityIndex(tgt));`,
		to: `      if (this._marks !== null && false) this._marks.set(getEntityIndex(tgt));`
	},
	{
		id: "multi-forward-set-keeps-dead",
		what: "a multi relation's forward target set keeps a target that was unlinked",
		find: `    if (!set.has(tgt)) return;
    set.delete(tgt);
    this._unlinkReverse(tgt, src);`,
		to: `    if (!set.has(tgt)) return;
    this._unlinkReverse(tgt, src);`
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
		find: `        this._reverse.delete(tgt);
        dropped++;`,
		to: `        this._reverse.delete(tgt);`
	},
	{
		id: "compact-drops-live-keys",
		what: "compact() prunes reverse entries for live targets too",
		find: `      if (!isAlive(unsafeCast(tgt))) {
        this._reverse.delete(tgt);
        dropped++;
      }`,
		to: `      {
        this._reverse.delete(tgt);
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
		find: `    const t = plane.ticks;
    if (t !== null) {
      const now = clock.changeTick;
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
		find: `    this._reverse.delete(tgt);
    if (set.size === 1) {`,
		to: `    if (this._forward !== void 0) this._reverse.delete(tgt);
    if (set.size === 1) {`
	},

	// ── the walk over a deep chain ──────────────────────────────────────────
	{
		// `InEpoch` is one level deep, so it cannot see this. The chain of records is
		// hundreds of levels deep, and `_assertRecordChain` compares the count of the
		// walk at `maxDepth` 1 and 2 with the model.
		id: "hierarchy-ignores-maxdepth",
		what: "a hierarchy walk keeps the entities that are deeper than maxDepth",
		find: `      if (d > maxDepth) continue;`,
		to: `      if (d > maxDepth && false) continue;`
	},

	// ── the events, and the host write seam ─────────────────────────────────
	{
		id: "events-not-cleared-at-the-tick-tail",
		what: "an event channel keeps its rows past the end of the update",
		find: `      if (this._store.hasEvents) this._store.events.clear();
      if (DEV) this._store.trace?.tickEnd(clock.nextTick);`,
		to: `      if (DEV) this._store.trace?.tickEnd(clock.nextTick);`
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
		find: `  const version = view.getUint32(4, true);
  if (version !== ECS_SNAPSHOT_VERSION && version !== ORDERLESS_ECS_SNAPSHOT_VERSION && version !== CLOCKLESS_ECS_SNAPSHOT_VERSION && version !== LEGACY_ECS_SNAPSHOT_VERSION) {`,
		to: `  const version = view.getUint32(4, true);
  if (false) {`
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
		find: `    if (DEV) accessCheck.assertRelationWrite(def);
    this._store.requireRelations("ctx.removeRelation").removeRelation(src, def, tgt);
    return this;
  }`,
		to: `    if (DEV) accessCheck.assertRelationWrite(def);
    this._store.requireRelations("ctx.removeRelation").removeRelation(src, def);
    return this;
  }`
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
  const parts = terms.map(exprMatcher);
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
  const parts = terms.map(exprMatcher);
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
		find: `    for (const target of config.before ?? EMPTY_ARRAY) {
      node.before.push(this._checkPhase(target));
    }`,
		to: `    for (const target of []) {
      node.before.push(this._checkPhase(target));
    }`
	},
	{
		// The other half. The census after UPDATE is declared before the census
		// before UPDATE. With its `after` dropped, its `before` alone puts it ahead
		// of UPDATE. It then reads the count at the start of the tick.
		id: "addphase-drops-after",
		what: "addPhase ignores the after targets",
		find: `    for (const target of config.after ?? EMPTY_ARRAY) {
      node.after.push(this._checkPhase(target));
    }`,
		to: `    for (const target of []) {
      node.after.push(this._checkPhase(target));
    }`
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
		// The bare `if (err instanceof TypeError) {` matches two times, because the
		// sort of the systems raises its own fault through the same shape. The three
		// lines below match one time.
		id: "a-phase-cycle-throws-the-raw-type-error",
		what: "a cycle in the phases throws the TypeError of the sort instead of a named fault",
		find: `      if (err instanceof TypeError) {
        throw new ECSError(
          "CIRCULAR_PHASE_DEPENDENCY"`,
		to: `      if (false) {
        throw new ECSError(
          "CIRCULAR_PHASE_DEPENDENCY"`
	},
	{
		id: "a-before-edge-points-the-wrong-way",
		what: "a before edge between two phases points the wrong way",
		find: `        if (other !== node && inLoop.has(other)) edges.get(node).push(other);`,
		to: `        if (other !== node && inLoop.has(other)) edges.get(other).push(node);`
	},
	{
		id: "the-seam-ignores-the-phase-the-caller-named",
		what: "the host write seam drains at its default phases and not at the one the caller named",
		find: `  const schedules = opts?.schedules ?? [`,
		to: `  const schedules = [`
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
		find: `      intent = \` Declared \${ctx.intentLabel}. The ECS holds \${live} live entities.\`;`,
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
		find: `        archetype.columnGroupMut(def, runTick);
        const ticks = archetype.rowTicks[def.id];`,
		to: `        const ticks = archetype.rowTicks[def.id];`
	},
	{
		// The split of the rows lives inside the worker. Each worker takes the half
		// open range that its index and the worker count give. The ranges of the
		// workers then cover the enabled rows one time. This mutant makes each range
		// end one row early, so the row at each boundary is done by no worker.
		//
		// `worker-entry.mjs` is what makes this reachable. It starts the loop from
		// the bundle the host loaded, where `src/worker.ts` starts it from the
		// sources of the tree.
		id: "split-end-short-by-one",
		what: "each worker's row range ends one row early, so a row at each boundary is skipped",
		find: `      const end = Math.floor(rows * (index + 1) / count);`,
		to: `      const end = Math.floor(rows * (index + 1) / count) - 1;`
	},
	{
		// The other direction. Every worker after the first begins one row below its
		// own range. The row at each boundary is then done two times. The age of that
		// agent runs ahead of the model, where the mutant above leaves it behind.
		id: "split-begin-overlaps",
		what: "each worker after the first begins one row early, so a row is done two times",
		find: `      const begin = Math.floor(rows * index / count);`,
		to: `      const begin = Math.floor(rows * index / count) - (index > 0 ? 1 : 0);`
	},
	{
		// The tail alone. Each range but the last is correct, and the last worker
		// stops one row short of the enabled count. A split that a test drove with
		// one worker would still be correct, and the arm runs two.
		id: "split-last-worker-stops-short",
		what: "the last worker stops one row short of the tail",
		find: `      const end = Math.floor(rows * (index + 1) / count);`,
		to: `      const end = index === count - 1 ? Math.max(0, rows - 1) : Math.floor(rows * (index + 1) / count);`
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
		find: `      h = fnv1aStepWord(h, s);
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
		find: `    for (let i = 0; same && i < live.length; i++) same = entries[i].name === live[i].name;`,
		to: `    void live;`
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
		find: `  if (version !== ECS_SNAPSHOT_VERSION && version !== ORDERLESS_ECS_SNAPSHOT_VERSION && version !== CLOCKLESS_ECS_SNAPSHOT_VERSION && version !== LEGACY_ECS_SNAPSHOT_VERSION) {`,
		to: `  if (version !== ECS_SNAPSHOT_VERSION && version !== ORDERLESS_ECS_SNAPSHOT_VERSION && version !== CLOCKLESS_ECS_SNAPSHOT_VERSION) {`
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
		find: `      for (let i = 0; i < live.length; i++) live[i].loadRows(void 0);
      const moved = host.shrinkColumns(this._rowCapacities);
      for (let i = 0; i < archCount; i++) live[i].loadRows(this._rows[i]);`,
		to: `      const moved = false;
      for (let i = archCount; i < live.length; i++) live[i].loadRows(void 0);`
	},
	{
		id: "the-rollback-keeps-a-new-archetype-full",
		what: "a rollback leaves the rows in an archetype that the failed frame made",
		first: "transact",
		find: `      for (let i = 0; i < live.length; i++) live[i].loadRows(void 0);
      const moved = host.shrinkColumns(this._rowCapacities);
      for (let i = 0; i < archCount; i++) live[i].loadRows(this._rows[i]);`,
		to: `      const moved = false;
      for (let i = 0; i < archCount; i++) live[i].loadRows(this._rows[i]);`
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
		id: "the-rollback-skips-the-reverse-index",
		what: "a rollback does not build the reverse index of an exclusive relation",
		first: "transact",
		find: `        rels[r].rebuildReverse(createId);
        rels[r].applySourceOrder(sources[r]);`,
		to: `        void rels;`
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
		find: `      for (const put of channels) put();`,
		to: `      void channels;`
	},
	{
		id: "the-rollback-never-clears-the-events",
		what: "an event that a rollback returned stays for the next frame as well",
		first: "transact",
		find: `      for (const id of dirty) this._dirtyChannels.push(id);`,
		to: `      void dirty;`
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
		id: "a-shrunk-store-grows-from-the-buffer-end",
		what: "a store that gave memory back places the next column at the end of the buffer",
		first: "transact",
		find: `  if (old._shrunk === true || `,
		to: `  if (`
	},
	{
		id: "the-hash-folds-an-empty-archetype",
		what: "`stateHash` counts an archetype that holds no entity",
		first: "transact",
		find: `      if (len === 0) continue;`,
		to: `      void 0;`
	},
	{
		id: "a-query-holds-archetypes-by-birth",
		what: "a query puts a new archetype behind the others, and not in canonical order",
		first: "histories",
		find: `insertCanonical(rq.result, archetype);`,
		to: `rq.result.push(archetype);`
	},
	{
		id: "the-hash-folds-the-archetype-id",
		what: "`stateHash` folds the id of an archetype, and not its components",
		first: "histories",
		find: `h = fnv1aStepWord(h, arch.mask.hash());`,
		to: `h = fnv1aStepWord(h, arch.id);`
	},
	{
		id: "a-thrown-flush-keeps-its-commands",
		what: "a frame that throws leaves its commands for the next frame",
		first: "histories",
		find: `  abandonFrame() {
    this._deferred.abandon();`,
		to: `  abandonFrame() {`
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
		what: "`forEachIds` skips one entity between two runs of ids",
		first: "queries",
		find: `      i = this._runNext;`,
		to: `      i = this._runNext + 1;`
	},
	{
		id: "a-nested-run-shares-its-buffer",
		what: "a `forEachIds` inside another one writes over the ids of the outer run",
		first: "queries",
		find: `    this._batchDepth = depth + 1;`,
		to: `    this._batchDepth = depth;`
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
		find: `radixSortByIndex(
      matched,`,
		to: `radixSortByIndex(
      matched.slice(),`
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
		find: `    this.length++;
    const dstRow = wasDisabled ? tail : this._placeTail(tail, entityRows);
    src.removeRow(srcRow, entityRows);
    _moveResult[0] = dstRow;
    _moveResult[1] = NO_SWAP2;
  }
  /**
   * Bulk-move`,
		to: `    this.length++;
    const dstRow = this._placeTail(tail, entityRows);
    src.removeRow(srcRow, entityRows);
    _moveResult[0] = dstRow;
    _moveResult[1] = NO_SWAP2;
  }
  /**
   * Bulk-move`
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
    this.length++;`,
		to: `    this.length++;`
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
    this.length += count;`,
		to: `    this.length += count;`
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
		find: `        if (ticks !== void 0) ticks.fill(runTick, 0, archetype.enabledCount);`,
		to: ``
	},
	{
		id: "a-worker-pass-asks-for-no-scan",
		first: "changes",
		what: "a parallel pass does not ask the drain to scan",
		find: `    for (let w = 0; w < writes.length; w++) this._world.noteScan(writes[w].id);`,
		to: ``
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
		solid: true,
		first: "changes",
		what: "a Solid view with entity grain drops the entities of the dirty list",
		find: `        if (this._isPublishable(listed[i])) this._publishOne(listed[i]);`,
		to: `      }`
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
		find: `        if (this._settled) this._resync();`,
		to: ``
	},
	{
		id: "a-view-misses-a-load",
		solid: true,
		first: "changes",
		what: "a Solid view keeps the rows from before a load",
		find: `    host.store.onRestore(() => this._resync());`,
		to: ``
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
		find: `    if (t !== void 0 && t[row] > meta.drainTick) this._dirtyLists[cid].push(eid);
`,
		to: ``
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
    const scan`,
		to: `    meta.drainTick = this.advanceChangeTick();
    meta.listCap = this._listCap();
    const scan`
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
      if (DEV) accessCheck.enter(desc);`,
		to: `      if (node !== void 0) for (let k = 0; k < node.looks.length; k++) if (node.looks[k] !== 0) node.seen[k] = node.looks[k];
      const run = ctx.advanceChangeTick();
      if (DEV) accessCheck.enter(desc);`
	},
	{
		id: "a-set-gives-all-members-one-answer",
		first: "changes",
		what: "a member that was held back gets the answer for the first member",
		find: `        if (same < m) look = nodes[same].looks[at[same]];`,
		to: `        if (m > 0) look = nodes[0].looks[at[0]];`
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
		find: `    if (arch.enabledCount === 0) this.queryDirtyEpoch++;`,
		to: `    if (arch.length === 0) this.queryDirtyEpoch++;`
	},
	{
		id: "a-queued-despawn-keeps-an-empty-archetype",
		first: "changes",
		what: "a query visits an archetype that a queued despawn left with disabled rows only",
		find: `if (arch.enabledCount === 0) crossed = true;`,
		to: `if (arch.length === 0) crossed = true;`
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
		find: `    if (ok) obs.lastRunTick = tick;`,
		to: `    obs.lastRunTick = tick;`
	},
	{
		id: "an-observer-keeps-its-clock",
		first: "changes",
		what: "the clock of an observer never moves",
		find: `    if (ok) obs.lastRunTick = tick;
`,
		to: ``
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
		find: `    this._baseline = host.store.advanceChangeTick() - 1;`,
		to: `    this._baseline = host.store.advanceChangeTick();`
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
	// the probes of the API surface. This case is last for a reason: each case above
	// keeps the mechanism that it had, and this case adds the parts of the API that no
	// simulation reaches. Before this case, each case named a `--net=`. Therefore
	// `surface.mjs` never ran against a mutant, and no probe in it had evidence that
	// it can fail.
	{ name: "surface", args: ["--surface"] }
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
const baseline = await inParallel(BATTERY, (c) => runOracle(base, c.args));
for (const [i, c] of BATTERY.entries()) {
	const r = baseline[i];
	if (!r.ok) {
		console.error(`BASELINE FAILED on ${c.name}, fix the harness before trusting mutants`);
		console.error(r.out);
		process.exit(1);
	}
	console.log(`  baseline ${c.name.padEnd(12)} pass`);
}

// ── run every mutant ────────────────────────────────────────────────────────
console.log(
	`\n${ONLY === null ? MUTANTS.length : ONLY.size} mutants x ${BATTERY.length} cases` +
		`${ONLY === null ? "" : "  (--only)"}\n`
);
const escaped = [];
const skipped = [];
const byMechanism = { oracle: [], engine: [] };
await inParallel(
	MUTANTS.filter((m) => ONLY === null || ONLY.has(m.id)),
	runMutant
);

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

	let caughtBy = null;
	const catchers = [];
	const slow = [];
	// `first` names the case that should catch this mutant. The rest still run when it
	// does not, so the hint saves time and cannot hide an escape.
	const cases = [...BATTERY].sort((x, y) => (y.name === m.first) - (x.name === m.first));
	for (const c of cases) {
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
const selected = ONLY === null ? MUTANTS : MUTANTS.filter((m) => ONLY.has(m.id));
if (ONLY !== null) {
	const unknown = [...ONLY].filter((id) => !MUTANTS.some((m) => m.id === id));
	if (unknown.length > 0) {
		console.error(`\n--only names no such mutant: ${unknown.join(", ")}`);
		process.exit(1);
	}
}
const ran = selected.length - skipped.length;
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
