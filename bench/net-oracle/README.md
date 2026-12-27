# net-oracle, a deterministic oracle for the simulation of the ECS

This is a simulation with a long run time. It reduces a net in lockstep against a reference model,
and it compares the two nets. The model is a separate implementation of the storage. It shares the
rule table with the ECS side, and the last section of this file gives the reason.

Two groups of layers run at a different rate. The cheap layers run at each tick: the totals, the
channel of the events, and the change detection. The full comparison of each live agent runs at each
verification tick, which `--verify=N` selects. The curated suite uses a value of 1 for the small
cases. It uses a larger value for the cases with many agents.

A third group sits between the two. The fingerprint of every agent is one linear scan on each side
(`fingerprint.mjs`). Its cost permits a check at each tick. That holds also in a case with hundreds
of thousands of agents. In a development build the same scan runs at each phase of a tick. It goes
through the trace seam of the engine. Then a divergence names the phase, and not only the tick.
`--fp=N` and `--phase=N` select the cadence of each, and the default is each tick. Layer 19 below
gives the detail. `--stress` is the preset that runs large nets with this check at each frame.

The harness uses these mechanisms continuously, but the unit tests use them one at a time only:

- **archetype migration**, rows that move between archetypes under continuous change
- **relation mutation**, a change of target on an exclusive relation, and maintenance of the
  reverse index. It also covers sets of targets on a multi relation. It covers each of the three
  `onDeleteTarget` policies: `clear`, `delete` and `orphan`
- **structural observers**. `onAdd` and `onRemove` callbacks that maintain a derived set, and this
  includes an entity that a cascade destroys *indirectly*
- **change detection**. `onSet` observers at both granularities, `changed()` queries, and
  `ctx.markChanged`. The harness compares them against a model. The model says exactly which agents
  a tick wrote, and which agents it marked
- **the verbs of a query**. `andRelation`, `notRelation`, `optional`, `singleEntity`,
  `firstEntity` and `some`, each against a fact that the reference already holds
- **the partition of the enabled and the disabled rows**. `onDisable` and `onEnable` observers, and
  the rule that a default query must not show a disabled row
- **the host write seam**, the quarantine goes through `HostCommandQueue`, so the seam applies
  commands on each tick of each case
- **sparse components, events, resources and run conditions**, each one carries a fact that the
  reference model also holds
- **each column kind**. The `Mix` component holds `i8`, `i16`, `u16` and `u32` columns on each
  agent, and `f32` in the float arm. So the row plane and the value paths of each kind run under the
  same churn as the net
- **the archetype terms**. `query.where` with the free `and`, `or` and `not`, and a term of the
  harness's own making. A chain of verbs names the same set, and it is the expected value
- **two phases that the harness adds**, whose position in the frame the model predicts exactly
- **the row grain**, `ecs.trackRows`, `cols.ticksRead` against `cols.since`, and
  `changed().forEachChunk`, with the sparse half through `ctx.sparseChanged`

Use this tool only for local work, as you use the other tools in `bench/`. It is not a part of the
package. The vitest layer is a part of `pnpm verify`, and it is not a part of `pnpm test`.

In this document, **pressure** means continuous use of a mechanism during a run.

```
node bench/net-oracle/run.mjs            # the selected suite, a short run
node bench/net-oracle/run.mjs --soak     # millions of rewrites
node bench/net-oracle/run.mjs --stress   # large nets, the fingerprint at each tick
node bench/net-oracle/run.mjs --surface  # the probes for the API surface, and no simulation
node bench/net-oracle/run.mjs --memory   # the store base, the cap and the fixed buffer, and no suite
node bench/net-oracle/run.mjs --workers  # one system of the net across a pool, and no suite
node bench/net-oracle/run.mjs --transact # each tick fails, goes back and is retried, and no suite
node bench/net-oracle/run.mjs --histories # a late load, a frame that throws and an undo, and no suite
node bench/net-oracle/run.mjs --queries  # random queries against a plain model, and no suite
node bench/net-oracle/run.mjs --entities # random entity histories against plain data, and no suite
node bench/net-oracle/run.mjs --changes  # each writer against each reader of changes, and no suite
node bench/net-oracle/run.mjs --limits   # entity histories with too little memory, and no suite
node bench/net-oracle/run.mjs --pools    # the life of a worker pool and late kernels, and no suite
node bench/net-oracle/run.mjs --systems  # random systems, their order and their hooks, and no suite
node bench/net-oracle/run.mjs --observers # observers that come and go in a callback, and no suite
node bench/net-oracle/run.mjs --events   # each reader against each event, and no suite
node bench/net-oracle/run.mjs --frames   # what an update owes to its callbacks, and no suite
node bench/net-oracle/run.mjs --primitives # the primitives against native ones, and no suite
node bench/net-oracle/run.mjs --steppers # a frame stepper against a source of frames, and no suite
node bench/net-oracle/run.mjs --views    # Solid views and the owners that end them, and no suite
node bench/net-oracle/run.mjs --replays  # a recorded session against its replay, and no suite
node bench/net-oracle/run.mjs --hashes   # two worlds, their states and their hashes, and no suite
node bench/net-oracle/mutants.mjs        # show that the oracle finds a bug
node bench/net-oracle/mutants.mjs --only=split-end-short-by-one   # one mutant, while you write it

# the same layers against the live TypeScript sources, through vitest
pnpm test:oracle
```

## The oracle in the gate

`pnpm verify` runs the vitest layer of the oracle, and a release runs `pnpm verify`. That layer
takes about a minute. To run it alone, use `pnpm test:oracle`.

`pnpm test` does not run it, because the root `vitest.config.ts` collects `src/**` alone. The suite
of `run.mjs` and the battery of `mutants.mjs` are in no gate. Run both by hand before a release.

The two entry points test different code. Vitest reads the sources in `src/` with `__DEV__ = true`,
so `oracle.test.mjs` tests the code in the tree. `run.mjs` tests a bundle, which is what
`mutants.mjs` needs.

## The simulation

The simulation is **the interaction combinators of Lafont**. There are three types of agent (γ, or
`CON`, δ, or `DUP`, and ε, or `ERA`). The six rewrite rules run over their unordered pairs. There is
also an inactive `ROOT` agent, which holds the one free port of the net.

We did not select this workload because it is interesting. A cellular automaton such as the Game of
Life gives almost no pressure. Its set of entities is static: it creates no entity, it destroys no
entity, and it recycles no slot. An `Alive` tag gives one archetype edge only. The topology of the
neighbours is arithmetic on the index. Therefore such a workload uses **no relation**. It also has
no natural task for an observer. It would test only "change a tag, and run a query".

The reduction of an interaction net is the opposite. Each single rewrite:

- destroys 2 entities and creates a maximum of 4,
- changes the target of a maximum of 8 exclusive relations,
- writes about 12 `u8` columns, and increases an `i32` counter on each endpoint,
- moves several rows between archetypes.

The simulation does each of these operations through `ctx.commands`. Each rewrite therefore causes a
flush, and each flush dispatches the observers. Thus each tick does work.

You can also check this system in a way that rules of our own invention do not permit. The system is
**strongly confluent**. It has linearity, it has binary interaction, and its rules have no
ambiguity. Together, these three properties give one result. Each sequence of reductions reaches the
same normal form, and it uses the same number of rewrites. Therefore the oracle needs no reference
implementation, and it needs no known answer. Refer to layer 7 below.

## How the ECS stores the net (and why)

| Concept | The representation in the ECS | What it puts pressure on |
| --- | --- | --- |
| the type of an agent | the `CON`, `DUP`, `ERA`, and `ROOT` tags | 4 base archetypes |
| the *agent* at the end of a port | the `P0`, `P1`, and `P2` exclusive relations, with `onDeleteTarget: "clear"` | exclusive replacement and the reverse index, with a change of target at each rewrite |
| the *index* at the end of a port | the `Slot { s0, s1, s2: u8 }` column | a second, independent record of the same fact, the two must agree |
| membership of an active pair | the `Redex` tag, which **observers alone** maintain, and the `Watch` **sparse** component | the dispatch of a structural observer, and a sparse add that is immediate beside a dense add that is deferred |
| bookkeeping of age | the `Fresh` tag, then `Age { ticks: i32 }` | more archetype edges, and an `i32` column that each tick writes |
| the count of the writes to an agent | the `Touch { seq: i32 }` column, through `ctx.updateField` | the read-modify-write path, and the model for the change detection |
| the count of the times the quarantine disabled an agent | the `Quar { count: u8 }` column, which the **host** writes | the `set_field` command of the write seam |
| membership of the quarantine | the `Tainted` tag, which the **host** adds and removes | the `add_component` and `remove_component` commands of the seam, and a wider archetype graph |
| one column of each kind | the `Mix` component: `i8`, `i16`, `u16` and `u32` mirrors of `Touch.seq`, the same kinds as constants that the template gives, and `f32` in the float arm (`mirror.mjs`) | the row plane of each element width, the value path of each kind, the bits that a template stores, and the three accessors that share one prototype (`ctx.ref`, `ctx.cursor` and `ecs.cursor`) |

We divide each wire across a *relation*, which says which agent, and a *column*, which says which
port. That division is deliberate: it records one fact two times, through two subsystems that have
no link. So a bug in either subsystem is a disagreement that we can detect.

The suite prints how many different archetypes it reached.

### The layer for provenance

The ports of the net are all *exclusive* relations with `"clear"`. Therefore they do not use a large
part of the relation API. A second population of entities uses the remainder. This population is an
audit log of the rewrites, and it keeps its records by epoch. `prov.mjs` checks this log, and it uses
the same method that `ref.mjs` uses for the net:

| Concept | The representation in the ECS | What it puts pressure on |
| --- | --- | --- |
| one record for each rewrite | `Record { rule: u8 }` | a second changing population beside the agents |
| one epoch for each N ticks | `Epoch { index: i32 }` | entities with a long life among entities with a short life |
| a record to its epoch | `InEpoch`, exclusive, with **`onDeleteTarget: "delete"`** | **the cascade**: removal of an epoch destroys its records indirectly |
| a record to the agents that it created | `Produced`, **multi**, with `"clear"` | **sets of targets on a multi relation**, and a set that becomes smaller because a *target* died |
| an epoch to the earlier epochs | `EpochAncestors`, **multi**, with **`"orphan"`** | **the documented growth of the reverse index**, and `relations.compact()` |
| a record to the record before it **in the same epoch** | `PrevRec`, exclusive, with `"clear"` | **a chain that is hundreds of levels deep**: `ancestorsOf` past depth 1, truncation by `maxDepth`, and the promise that a walk gives a parent before its children |
| the set of live records | the `Record` observers **alone** maintain it | a record dies only indirectly. So this proves that a cascade runs `onRemove` for each entity that it destroys |

We keep a fixed window of epochs and destroy the remainder. That gives:

- a cascade for which we know exactly which entities it destroys
- growth of the reverse index with a reclaim count that we know exactly
- a live population with a limit, which is about 1000 records at the settings of the suite.

The key of an epoch is an **index** that only increases, and it is not an entity id. This choice
makes a model of the orphan policy possible. The orphan policy is *about* dead handles. A model that
recycled ids, as the ECS does, cannot find the difference. A dead handle and a handle that it used
again look the same.

`Fresh` and `Age` have no meaning for the interaction net. They exist to make the archetype graph
wider. The reference model copies their rules exactly, so we check them, and we do not ignore them.
The suite promotes `Fresh` in `PRE_UPDATE`, one tick *after* it creates the agent. So `Fresh` is
still present at the tick boundary where the comparison happens. A promotion in the same tick would
leave it untested.

`--prov=0` removes the complete layer. `--epoch=N`, `--retain=N` and `--compact=N` adjust it.

### The quarantine, and why it goes through the host write seam

Each tick disables a part of the live agents and enables about half of the agents that are already
disabled. The reference model holds the same set. That gives three things.

**It tests the partition of the rows.** A default query must not show a disabled row. The two
systems that read a default query are the promotion of `Fresh` and the bump of `Age`. Therefore a
disabled agent must not age and must keep `Fresh`. `compare()` reads `Age.ticks` **exactly** at each
verification tick. A disabled row that `forEachChunk` still visits gives a divergence at the next tick.
This is the strongest assertion about the partition, and it is not a count.

The phase of the promotion is what makes the second half of that rule possible to break. A `disable`
command from the write seam is deferred, so it lands at the flush at the end of PRE_UPDATE. With the
promotion in PRE_UPDATE, the promotion reads the quarantine from before the toggles of the tick.
Then no agent is `Fresh` and disabled at one time. The skip in `promoteFresh` never runs, and no
archetype holds both `Fresh` and `Tainted`. Therefore the promotion is in UPDATE, and it is before
the rewrites. The floor `ticks with a row that is Fresh and disabled` keeps the state reachable.

**It tests the observers for the toggle.** `onDisable` and `onEnable` fire only for a **deferred**
toggle, and an immediate `ecs.disable()` from the host fires nothing. Therefore each toggle here goes
through `HostCommandQueue`, and the seam gets exercised on each tick of each case. A part of the
picks take the "disable, enable, disable in one drain" path. An observer fires one time for each net
transition. So the ECS must collapse that sequence to a single `onDisable` call.

**It widens the archetype graph.** The host adds the `Tainted` tag with the same command that
disables the row, so the graph gains a dimension.

The quarantine has its own generator. It must not take a number from the generator that selects the
reduction order. `runCase` compares a run against a run of the reference alone at the same seed. A
shared stream would give the two runs different orders. Two different orders of a **bounded**
prefix give two different nets, which is correct behaviour that looks like a fault.

## The layers of the oracle

1. **Self-consistency (the ECS alone).** Each port connects to a live port that connects back. A
   port that must not exist holds no relation and no slot. The reverse index of the relations agrees
   with the forward links. `pairsOf` gives the same set of pairs that the forward links give. A
   Dead entity holds no key in the reverse index of a `"clear"` relation. `sourcesOfAny` agrees with
   the same question asked one relation at a time. This layer needs no reference. So it continues to
   operate even with a bug in the mapping of ids in the harness itself.
2. **Lockstep (the ECS against the reference).** At each verification tick we compare many facts,
   through a bijection of the ids. They are the type of each agent, each port link, `Fresh`, `Age`
   and `Touch.seq`. They are also `Quar.count`, `Tainted`, the census, and the count of wire loops.
   This finds the first tick that
   differs. `--verify=1` makes each tick a verification tick, and `--batch=1` then finds the first
   rewrite that differs. Four layers run at each tick, whatever `--verify` holds. They are the
   totals and the channel of the events. They are also the change detection of layer 9, and the
   fingerprint of layer 19.

   Each rewrite also reads the ECS through the same adapter that drives the rewrite. Therefore a
   read that gives the wrong link changes the wiring on the ECS side, and this layer sees it. With
   `--batch<=4` the harness also verifies each rewrite before it runs. The pair which the plan
   names must be an active pair in the ECS.
3. **Canonical form (with no bijection).** We give new numbers to both nets by a breadth-first
   search from `ROOT`, and we compare them as strings. Therefore two nets agree if and only if they
   are isomorphic, for each possible allocation of the ids. The bijection of the ids cannot hide an
   error from this check.
4. **The queues of the observers.** We never calculate either derived set again. The `onAdd` and
   `onRemove` callbacks build both sets alone. We then compare each set against a new scan of the
   ECS *and* against the reference. That gives three independent derivations of one set. The
   `Redex` queue covers the usual structural transitions. The `Record` set covers *indirect*
   destruction, because a record dies only by a cascade.
5. **The cascade, the multi sets, the orphan reclaim, and the deep walk.** We predict exactly which
   entities the removal of an epoch destroys. We compare each `Produced` set of targets element by
   element, and we assert that its order increases. We check that `cascadeOf` predicts exactly which
   entities a despawn destroys. Over the `PrevRec` chain we check `ancestorsOf` and `rootOf` across
   hundreds of edges. We require a walk to give each parent before its children. We require
   `maxDepth` to truncate to an exactly predicted count. We then make three assertions about
   `compact()`. It reclaims an **exactly predicted** number of dead keys in the reverse index. A
   second call has no effect. It also makes no change to `stateHash`, and no change to any dangling
   forward link.
6. **A closed form.** You can calculate the number of rewrites of the generator for an erasure tree
   by hand (`2^(depth+1)`). Therefore the two implementations can be incorrect together, and the run
   still fails. This is the only layer that is external to both implementations. Thus it is the
   deepest check that this harness has.
7. **Confluence, across the reduction orders.** `confluence()` reduces one net in several sequences,
   and it requires equal numbers of rewrites and equal normal forms.

   This layer sits beside the closed form, and not above it. Layer 2 ends each order with an
   unconditional `compare(...)`. That comparison is a complete structural isomorphism. It is a
   total bijection over the live agents. It covers the type of each agent, each port link, and each
   churn column.
   Each tick also asserts that the ECS applied the number of rewrites that the reference planned.
   Therefore each order already pins its ECS result to its own reference, in the same run. An ECS
   that loses a link, mis-migrates a row or drops an entity fails layer 2 first. That holds whether
   or not the fault depends on the order.

   What is left is a comparison of the two reference results with each other. That is a real oracle.
   It is the only layer that can find a fault that `spec.mjs` and `ref.mjs` hold together.
   That is the failure mode that a comparison of two implementations cannot see, because the two
   sides agree. Do not bill this layer as the deepest check of the ECS.
8. **Metamorphism of a snapshot.** We call `stateHash`, then `capture` and `captureSparse`. We then
   write one deterministic byte into one slot of one agent, and one into one sparse entry. We then
   call `restore` and `restoreSparse`. We then require the same hash and the same data. The two
   writes are what make this check necessary. Without them, a `restore` that did nothing would pass
   the check, and it would give no error. The harness also requires the hash to move for each of the
   two bytes. Thus the layer cannot become vacuous without a report. One deterministic byte for
   each store is enough, and it keeps the run reproducible from its seed alone. The partition of the
   rows and the sparse store must both survive the round trip. The harness verifies the quarantine
   and the `Watch` set again after the restore.
9. **Change detection.** The reference counts `Touch.seq` in its own `setLink`. So the set of agents
   that a tick wrote comes from the model. The first three items below read that set, and thus the
   model gives their expected value. Items four and five compare two reads of the ECS with each
   other. Such a comparison is still an oracle, because the two reads take different paths in the
   engine. The mutant `changed-tick-not-set-by-mut` fails item five. But the model does not give
   their expected value, and this file must not say that it does. The row-level part of item five
   does read the model, at each verification tick.

   Five things follow from that set:

   - an `onSet` observer with the granularity of an entity must report **exactly** that set, the
     agents that the tick enabled, and the agents that layer 16 marked. An enable is a change of each
     component of the agent. An enable of an agent that is enabled already is not. The dispatch
     drops a dead entity, an entity that lost the component, and a disabled entity, and the model
     applies the same three rules. Therefore the assertion is an equality in both directions.
   - a third `onSet` observer with the granularity of an entity, on the sparse `Watch`, must report
     **exactly** the members that `redexMaintain` wrote through the mutable sparse cursor, which the
     harness records itself, and the members that the tick enabled, which the model gives. A joiner
     takes its value through `addSparse`, which is structural, so it is not in the set. The part of
     the cursor compares two reads of the ECS. The `sparse-cursor-at-does-not-stamp` and `sparse-drain-gate-never-opens`
     mutants are caught by this item alone.
   - a second `onSet` observer with the granularity of an entity, on `Seen`, must report **exactly**
     the touched set and the enabled agents, and no mark. `redexMaintain` records each touched agent into `Seen` through
     `cols.ticks` in one chunk loop, and no write records `Seen` by id, so this observer reads the
     scan of the row tick plane and never the dirty list. The deferred `Redex` add and remove of the
     same system then move some of those rows in the flush of the phase, so the record must travel
     with the row. The `note-scan-does-nothing`, `scan-ignores-the-row-tick` and
     `transition-drops-the-row-tick` mutants are caught by this item alone.
   - an `onSet` observer with the granularity of an archetype must report each archetype that holds
     one of those agents and at least one enabled agent. It may report more: a row that moves into an archetype also makes its
     columns changed, and the documentation says that the detection is conservative on purpose.
   - `changed(Touch)` must report the same archetypes. A default query gives the non-empty
     archetypes, and an archetype whose rows are all disabled is empty for it, so the
     `includeDisabled()` arm is what must reach those.
   - `changed(Touch).not(Fresh)` and `not(Fresh).changed(Touch)` must give one set, and no
     archetype in it may hold `Fresh`. The documentation promises that the order of the verbs does
     not matter.
   - `changed(Age)` is **exact in both directions**. `ageTick` asks for the mutable accessor of each
     archetype that its query gives, and the documentation says that the call sets the tick even
     when no write follows. The harness lists the same archetypes through `forEach` on the same
     query, so the expected value needs no model of the archetype graph.

10. **The idle tail.** Each layer above asks "did the ECS report the change". None of them asks "did
    the ECS report a change that did not happen". A layer that reported every archetype at every
    tick would pass all of them. After a net reaches its normal form the harness runs a few ticks
    with no rewrite. Those ticks write no column, so the `onSet` observers and `changed(Touch)` must
    report the marks of layer 16 and nothing more. The last tick has no mark, so they must report
    nothing there. `changed(Age)` must stay busy because `ageTick` still runs. The first idle tick
    releases the complete quarantine, which also drives one bulk `enable`.

    The `changed-arch-reports-everything` mutant is caught by this layer alone.
11. **The partition of the enabled and the disabled rows.** `isDisabled` for each live agent. A
    default query gives exactly the enabled agents. `includeDisabled()` gives every agent. The set
    that `onDisable` and `onEnable` maintain alone, and the `Tainted` tag, which is present if and
    only if the agent is disabled. The exact comparison of `Age.ticks` in layer 2 is the assertion
    that the row partition kept a disabled row out of `forEachChunk`.
12. **The events, the resources and the run conditions.** The rewrite system emits one event for
    each rewrite. A reader in POST_UPDATE drains the channel, and the count of the rows must be the
    count of the rewrites of this tick, which is the check on the automatic clear. The rule of each
    row must be the rule that the plan names, in order, and both entity ids of a row must be dead,
    because each rule destroys both members of the pair. A signal gives a count of 1 on a tick that
    rolled an epoch and 0 on every other tick. A resource holds a phase number that the driver
    picks, so the driver knows the exact set of ticks on which `runIfResourceEq` must permit its
    system to run.
13. **The sparse components.** `Watch` is present if and only if the agent is in an active pair.
    `redexMaintain` maintains it with the same rule that it uses for the `Redex` tag, so one system
    drives a sparse add, which is immediate, beside a dense add, which is deferred. `andSparse`,
    `notSparse` and `includeDisabled().andSparse` are each compared with the model. The one
    field of `Watch`, `hits`, mirrors `Touch.seq`: the system writes the raw `seq` into a `u8`
    column, through the values of `addSparse` for a member that joins and through a sparse cursor
    for a member that stays, and the model is the low byte of `seq`. The deep comparison reads
    each member's value through `getSparseField` and through a read cursor, and the fingerprint
    folds it into the word of each agent, so a store that converts through the wrong type, reads
    the wrong slot, or loses a member at a grow shows at the next tick.
14. **The command log.** The recorder taps each command that the apply system drains, and the
    harness knows how many it enqueued. The log must then survive a round trip through
    `serializeCommandLog` and `deserializeCommandLog`. `surface.mjs` adds the replay itself.
15. **The verbs of a query, against the model that the net already holds.** Each item here
    reads a fact that the reference keeps. Therefore this layer adds no model of its own.

    - `andRelation` and `notRelation`, `PORTS` is [3, 3, 1, 1]. Therefore a CON and a
      DUP hold port 1, and an ERA and the ROOT do not. The relation of port 1 partitions the
      agents by type, and the reference holds the type of each agent. The arm with no
      `includeDisabled()` is the same set without the disabled agents. Therefore the pair also
      reads the row partition, through a term that is neither a component nor a sparse
      component.
    - `optional(Age)`, the query spans the archetypes that hold `Age` and the archetypes that
      do not, because a `Fresh` agent has no `Age` yet. The absent span must be exactly the
      `Fresh` agents, and the present span must carry the numbers that layer 2 reads through
      `getField`. The floors count both spans, so one span alone cannot pass this.
    - `singleEntity`, exactly one ROOT exists for the whole run. `nets.mjs` rejects any other
      number, no rule makes a ROOT, and a pair that holds the ROOT is inert.
    - `firstEntity`, a member of an active pair while the net reduces, and `undefined` in the
      idle tail. The tail is what makes the second half reachable.
    - `some`, it must stop at the archetype that the predicate accepts, and it must
      report that it stopped. `forEach` over the same query gives the count of the archetypes.
    - `ctx.getResource` and `ctx.hasResource`, the driver picks the phase number.
      `surface.mjs` reads the host facade, `ecs.resources`, which is a different route.
16. **`ctx.markChanged`.** A mark on a component with row ticks is a change at each grain, as a
    write is. The driver marks agents that it picks, so the model holds them. Therefore a marked
    agent must appear in the set with the granularity of an entity, and its archetype must be in
    `changed(Touch)`.

    The idle tail is where the check is sharp. Those ticks write no column, so a mark is the only
    reason for a report. The per-entity layer must give exactly the marked agents, and each
    archetype layer exactly their archetypes. A floor counts the marks.
17. **`ctx.removeRelation` and `ctx.hasRelation`, from inside a system.** A port of the net is
    exclusive, and a rewrite replaces its target with an `add`. Each other unlink in the net
    comes from `onDeleteTarget`. Therefore one system removes one `Produced` pair on each
    verification tick, and the model applies the same removal. `prov.mjs` compares that set
    element by element, so the expected value is exact. `ctx.hasRelation` asks whether the
    source holds any target, so its value after the call is "the set still holds something",
    and the model gives that number.

    `surface.mjs` covers `ecs.relations.remove`, which is the host route. These two are
    different paths, and the access check reads the second one against `relationWrites`.
18. **Floors for non-vacuity.** Assertions across the suite show that the run applied pressure. They
    cover the total number of rewrites, the ticks, the number of different archetypes, the number of
    observer calls, the number of snapshots, the calls of each `onSet` granularity, the toggles of
    the quarantine, the events, the runs of the gated system, the ticks of the idle tail, the depth
    of the deepest chain of records, the two spans of the `optional` query, the early stops of
    `some`, the calls of `ctx.markChanged`, the calls of `ctx.removeRelation`, and the
    presence of the `f64` arm and the `SharedArrayBuffer` arm, the fingerprints at the end of a
    tick, and the checkpoints inside a tick. They also show that each rule ran, and that a minimum
    of one net became 2 times larger.
    Without these floors, a harness that does nothing passes each layer above, and it shows nothing.
19. **The fingerprint, at each tick and at each phase.** Layer 2 is the deep comparison. It reads
    each agent through the relation API, it reads the reverse index three times for each agent, and
    it builds the canonical form. That cost is what puts it on a cadence in a large case, and a
    fault that appears between two verification ticks gets the tick of the later one.

    The fingerprint reads the same facts in one linear scan. For each live agent: its reference id,
    its type, the flags of its archetype, its position in the row partition, the `Watch` sparse
    component, each `Slot`, `Touch.seq`, `Quar.count`, `Age.ticks`, each field of `Mix`, and the
    target of each port as a reference ID through the bijection. One word for each agent, and a sum
    of the words that does not depend on the order. The reference does the same scan over its own
    arrays, and the two results must be equal. A link to an entity that the bijection does not know
    gives a value that the reference never gives.

    Three checkpoints run inside a tick, in a development build. The engine fires `phaseBoundary`
    at the point where a phase has run and its flush has settled, and `world.mjs` takes the ECS
    fingerprint there. The driver takes the reference fingerprint at the matching point of its own
    sequence: after the quarantine and before the promotion (the state after PRE_UPDATE), after the
    plan (the state after UPDATE), and after the age bump (the state after POST_UPDATE). Therefore a
    divergence names the write seam and the epoch roll, or the promotion and the rewrites, or the
    age bump. The checkpoint after POST_UPDATE must be equal to the end of the tick, which is the
    assertion that the onSet dispatch and the clear of the events change no state. The `Redex` and
    `Watch` flags are absent from the first checkpoint: the ECS derives both one tick after the
    load, through its maintenance system, and the reference holds them from the start.

    A fingerprint names no agent. Therefore a mismatch at the end of a tick runs the deep
    comparison and the checks over the same facts, and one of those gives the message with the
    agent and the values. A mismatch inside a tick cannot do that, because that state is gone. It
    names the phase and says whether the end of the tick agrees. The mutant table below keeps the
    name of the check that gives the message, so its rows do not change because the fingerprint
    now runs first.

    A production build keeps an empty `setTrace`, so it has no checkpoint. The fingerprint at the
    end of each tick runs in both builds, and the floor for the checkpoints applies to a development
    build alone.

20. **The archetype terms.** `freshPromote` removes `Fresh` and adds `Age` in one command batch.
    Therefore an agent holds exactly one of the two, and "holds `Age`" and "does not hold `Fresh`"
    name one set. The model holds it, and it holds the complement.

    Four queries read that set. The first chains the verbs, `and(Age).not(Fresh)`. The second nests
    an expression inside `where`, `and(or(and(Age, Touch), Redex), not(Fresh))`. The third gives
    `where` a term of the harness's own making, a `{ name, matches(mask) }` object, which is the
    shape a plugin contributes. The fourth gives `where` the complement term.

    The first three must give one entity set, which the model holds, and one archetype list. The
    fourth must give the complement, and it shares its parent query with the second and the third.
    Therefore a `where` cache that ignored the identity of the term hands one of them another
    term's list, and the sets then disagree. A floor counts the ticks on which the term kept some
    agents and dropped some, because a term that matched every archetype passes on a tick with no
    `Fresh` agent.

21. **The position of a phase that the harness added.** The phase set is open, so the harness owns
    two slots of its own. One census system runs in each.

    The census before UPDATE reads the count of the live agents at the start of the tick. The
    census after UPDATE reads the count after the rewrites. Each rewrite destroys two agents and
    creates none, two or four, so the two counts differ on most ticks, and a floor counts those
    ticks. Both census systems also read `Age.ticks` of the ROOT, which `ageTick` increases in
    POST_UPDATE, so a phase that drifted past POST_UPDATE reads one more.

    The order of the two `addPhase` calls is a requirement, and not a style. A phase with no
    constraint lands at the tail of its loop, because declaration order breaks the tie and every
    built-in is declared first. The census after UPDATE is therefore declared first: with its
    `after` dropped, its `before` alone puts it ahead of UPDATE, and it then reads the count of the
    wrong point. Declared second it would keep its place, and the fault would hide.

22. **The row grain of the change detection.** `ecs.trackRows(Mix)` gives `Mix` a row tick column,
    and nothing else does: `Mix` carries no `onSet` observer, where `Touch` and `Seen` get a plane
    from theirs. `setLink` writes `Mix` for both endpoints of each link, through `ctx.ref` and
    through a cursor, and both record the row. Therefore the rows that a tick stamps are exactly
    the agents that the reference counted in its own `setLink`.

    Three arms read that one set through `cols.ticksRead(Mix)` against `cols.since`. The
    `includeDisabled()` arm gives every touched agent. The default arm drops a disabled row, as a
    chunk loop does, so it also reads the partition of the rows. The
    `changed(Mix).forEachChunk` arm reaches the same rows behind the filter on the archetype, which
    is conservative, and the row tick narrows it back to the exact set.

23. **The sparse row grain.** `redexMaintain` writes `hits` through the mutable sparse cursor for
    each member that stays in an active pair, and it records each such member itself.
    `ctx.sparseChanged(Watch)` reads the sparse tick that the same `at()` stamped. The two must
    hold the same members, and the comparison is exact in both directions. A joiner takes its value
    through `addSparse`, which stamps nothing, so a joiner is in neither set. This compares two
    reads of the ECS, and the model does not give the expected value. A floor counts the members,
    because two empty sets are equal.

24. **One system of the net across a pool of workers.** The age bump carries a
    `parallel` config in that arm. Its own body and the `js` kernel are one export of
    `kernels.mjs`, so a difference between the two paths comes from the split.

    The oracle is the whole harness, and not one comparison. The pooled world runs
    every layer above. Layer 2 compares `Age.ticks` exactly against the reference at
    each verification tick, so a row that a worker missed, or aged two times, is a
    divergence that names the agent. Layer 9 then reads `changed(Age)`, which the
    join of the pool must stamp as a chunk loop does.

    Three numbers must also match the same run with no pool: `stateHash`, the normal
    form and the count of the rewrites. One more assertion carries the arm. The
    system counts the runs of its own body, and that count must be zero in the pooled
    world. Without it a pool that claimed no pass would meet every check above. The
    same counter must follow the ticks in the world with no pool, which keeps the
    zero from being trivial.

25. **A tick that fails and is retried.** A run where every tick fails two times first must end as
    the same world as a run with no fault.

    For example, tick 1 runs under `ecs.transact` and throws in the middle of a cascade. The world
    must equal its state from before the tick, and the caller must get the injected error itself.
    The tick then runs again and lands.

    - The first fault of each tick is after the last observer call, so the whole tick goes back.
      The second is at a random call of the site with the fewest faults so far. `FAULT_SITES` in
      `world.mjs` names each site, and the arm fails if one of them is never reached.
    - In a world with a pool, the kernel also writes junk into half of its rows and throws inside
      the worker. In a world with a byte cap, the tick also spawns until the store refuses to grow.
    - The host queues events before every tick. The rollback must return them, and the tick that
      lands must read each one, one time.
    - The harness compares an imprint of the world around each fault: every row in order, each
      column, the relation pairs, the sparse and plugin stores, and the queued host commands.
    - The retried tick gets every layer above. A change mark or an observer call that the rollback
      lost is then a divergence.
    - A failed tick also writes junk that the retried tick never writes. Without it, a change mark
      left behind by the failed tick looks correct, because the retry makes the same mark.
    - The imprint holds `stateHash` too, also for a tick that made a new archetype. A rollback keeps
      that archetype, and `stateHash` must not see it.
    - A rollback builds the reverse index again, as a restore does. So each key that `compact()`
      reclaimed comes back.

## The arms for the profile

The same layers run over different worlds. Each arm is a case of the suite. So the arm gets the
complete oracle, and not one call of one function.

| Arm | The world | Why |
| --- | --- | --- |
| the default | `{ deterministic: true }` over a plain `ArrayBuffer` | this is what the package ships |
| `f64` | `new ECS()`, with an `Age.fticks` column of type `f64` | A deterministic world rejects a float column, so this is the only arm that can cover one. `fticks` holds the same integer that `ticks` holds, and an integer below 2^53 is exact in `f64`. Therefore the comparison stays exact and the run stays reproducible. This arm gives up `stateHash`, `capture` and `restore`, because all three need determinism, so layer 8 is absent from it and `compactCheck` keeps the count and the idempotence alone. |
| `SharedArrayBuffer` | `{ deterministic: true, memory: { backing: "shared" } }` | This is the opt-in profile that a worker or a WASM compute backend needs. The option is on the ROOT entry, and `@oasys/oecs/shared` carries the allocators for a caller that wants to pass one. Each line of `world.mjs` after the constructor is the same for both backings, which is the point. |
| a store base | the same, with `memory: { storeBase: 65536 }` | A WASM module owns the low addresses of its own linear memory, and a safe build traps on a read of address 0. A world that shares bytes with one therefore starts its store above them, and every offset the store writes moves with the base. This arm runs the same net at base 0 and at a base of one WASM page, and it requires the two runs to agree on `stateHash`, on the normal form and on the count of the rewrites. Each run also gets the complete oracle of its own. |
| a declared cap | the same, with `memory: { maxBytes }` | The ceiling is hard, and there is no grow-beyond fallback. One arm declares a ceiling that the case fits inside, and it must give the same normal form. A second load, of a net that does not fit, must throw `STORE_CAP_EXCEEDED`. The message must name the count of the live entities that the world holds. The harness reads that count back off the world after the refusal, so the number is a fact about this world. |
| a fixed buffer | `memory: { backing: { allocator: fixedSabAllocator(bytes) }, maxBytes: bytes }` | The fixed allocator reserves the whole cap at construction and never grows. The growable one starts small and grows into the cap. A store relocates a column to the tail of the buffer, and the tail comes from the header capacity here rather than from the byte length. Therefore the two allocators take different paths to one world, and this arm requires them to agree on `stateHash`, on the normal form and on the count of the rewrites. A load that does not fit must give the same refusal at the same live count. |
| the pool | the shared backing, with `workers()` installed and a pool of two | The age bump of the net carries a `parallel` config, so it runs as a `js` kernel across the pool. Its own body and the kernel are one export of `kernels.mjs`, so a difference between the two runs comes from the split. The step is an integer step, so the world stays deterministic. The pooled world gets the complete oracle, and `Age.ticks` is compared exactly against the reference at each verification tick. A row that a worker missed is then a divergence that names the agent. The two runs must also agree on `stateHash`, on the normal form and on the count of the rewrites, and the sequential body must not run in the pooled world. |

`node bench/net-oracle/run.mjs --memory` runs the arms for the memory and the refusals alone. It runs no
suite. `mutants.mjs` names that arm. Each other case of its battery runs at a base of 0, and under
the default ceiling. A fault in either one is inert there.

`node bench/net-oracle/run.mjs --workers` runs the pair for the pool alone. `mutants.mjs` names it
for the same reason.

`node bench/net-oracle/run.mjs --transact` runs layer 25 alone, on these worlds: the default, `f64`,
the shared backing, a byte cap, a fixed buffer and a pool of two workers. No other case calls `ecs.transact`.

The worker thread runs the bundle, and not the sources. `src/worker.ts` is the entry the package
ships, and it imports the sources of the tree. A worker started from it runs the sources, whatever
the host loaded. A mutant lives in the bundle alone, so the split of the rows was out of its reach.
`worker-entry.mjs` closes that. It imports the bundle the host named and calls `createWorkerRuntime`
from it, exactly as `src/worker.ts` calls the one it imported. `bench/build.mjs` exports that
function for this reason. `run.mjs` names the entry, and it puts the path of the bundle in
`OECS_NET_ORACLE_LIB`. A worker inherits the environment of the process that started it. A query
string on the worker URL does not survive. Node resolves the specifier to a path, and it drops the
search. `oracle.test.mjs` reads the sources through vitest, so it keeps `src/worker.ts`.

## The random histories

`histories.mjs` holds the histories that the net never makes. The net replays one correct program,
so its layers see only the states that this program reaches. Each arm runs on many seeds.

For example, the first arm saves at one tick, spawns many entities, and loads the save into that
same world. It then runs the ticks after the save again. Each tick must equal the first run.

| Arm | What it does | The expected value |
| --- | --- | --- |
| a load into a later world | It loads one save into the same world after it grew, into a new world, and into a world with another past. | the first run: `stateHash`, each row, the order of each loop, `changed()` and `onSet` |
| a frame that throws | It throws in a plain `update()`. The places are each phase, an observer callback and a host command. | a second world that never throws. Its plan leaves out what the failed frame must drop |
| an undo | It makes random edits with `Editor`, undoes them all, redoes them all, and undoes them again. It also replays the recorded session. | the start of the run, and then its end. The replay must give the `stateHash` of each frame |

- `node bench/net-oracle/run.mjs --histories` runs these arms alone. The suite and the vitest layer
  run them too.
- The undo arm runs one time for each entry of `UNDO_CASES`. An entry has the name of the finding of
  `docs/API_AUDIT.md` that it holds, and the edits that once broke the undo.
- The run fails if no undo had a disabled, a linked or a cascaded despawn, or an edit of a spawned
  entity.
- A bug that both runs share stays hidden here, because no arm has a model of the ECS.

## The random queries

`queries.mjs` composes random queries on random worlds, and compares each answer with a model of
plain sets. The net composes each of its queries one time, over the shapes that it needs, so it
never sees most compositions.

For example, this run repeats one case. It prints the query, the first entity that differs, and a
smaller case with the same difference:

```
node bench/net-oracle/run.mjs --queries --family=where --seed=7
```

Each family runs to its first difference, and the run then reports all of them. So a fault in one
family doesn't hide a fault in another.

| Family | What it runs | The fault that it holds |
| --- | --- | --- |
| `terms` | `and`, `not`, `or`, `optional`, `includeDisabled`, sparse terms, `andRelation`, `notRelation` and `hierarchy`, in a random order | - |
| `where` | the same terms, and nested expressions in `where` | SAFE-26 |
| `nested` | walks inside walks, in one world and in a second one. Some callbacks throw, and some walks stop early | SAFE-29 |
| `mixed` | the walks of `nested`, each over a query with `where` | SAFE-26 and SAFE-29 |
| `changed` | `changed()` in a system that skips some frames | - |
| `ids` | the same queries, built again until the query ids pass 65,536. It then reads the first queries again, and new ones made from them | SAFE-30 |
| `workers` | parallel systems below, near and above `minRows` | SAFE-80 |

- **The model:** `query_model.mjs` imports nothing from the engine. An entity is a set of names, and
  each term is one question about that set.
- **The reads:** `forEachEntity`, `forEachIds`, `forEachArchetype`, `forEachColumns`, `some`,
  `entityCount`, `archetypes`, `archetypeCount`, `firstEntity`, `singleEntity`, `forEachRelatedTo`,
  `changed()` and the columns. A query gets each read that the docs allow on it.
- **The order:** the layer compares it only where the engine promises one. `hierarchy` gives parents
  first and then the entity index, `forEachRelatedTo` goes up by id, and `forEachIds` and
  `firstEntity` follow `forEachEntity`.
- **`changed()`:** a frame with writes alone has an exact answer. After a structural change the
  answer may hold more, so the layer checks that no write and no enable is missing. The random
  changes hold the exact rules.
- **Workers:** `where`, `includeDisabled` and each sparse, relation or `hierarchy` term must give a
  `PARALLEL_ACCESS` error at registration, in both builds. Every other query must run, and right.
- **Worlds:** some have thousands of entities, so a run of `forEachIds` ends in the middle of a
  walk. Some have fillers between the components, so the components sit in different words of the
  mask.
- **Options:** `--family=name[,name]` picks families, `--seed=N` runs one seed, and `--soak` runs
  more seeds and more wraps of the ids. `--queries=0` leaves the layer out of the suite.
- **Floors:** a family fails if one of its terms never changed an answer.

The layer leaves out what an open finding of `docs/API_AUDIT.md` already describes, and what the
docs forbid:

- A sparse component inside `where`. The docs say that `where` sees dense components only (SAFE-27).
- `archetypes` on a query with a sparse or relation term, `forEachRelatedTo` on a `hierarchy` with a
  depth, and an `or()` with no component (SAFE-28).
- A walk whose callback changes the world (SAFE-31).
- A disabled entity that loses its last dense component (SAFE-17). The random entity histories hold
  it.
- `changed()` on a tag (SAFE-35).
- A query that requires nothing, in a world with an entity that has no dense component (SMALL-4).
- A cycle in the relation of a `hierarchy`. The probe for the traversal guards holds it.

## The random entity histories

`entities.mjs` runs long random histories of the calls that change an entity, and compares the world
with a model of plain data after each few calls. The net spawns from templates, gives plain values,
and keeps each agent whole, so it never reaches the states below.

For example, this run repeats one case. It prints the calls, the first difference, and a smaller case
with the same difference:

```
node bench/net-oracle/run.mjs --entities --family=states --seed=1
```

Each family runs to its first difference, and the run then reports all of them.

| Family | What it runs | The fault that it holds |
| --- | --- | --- |
| `plain` | every call, with plain values | - |
| `moves` | host calls that take their values from a ref or a cursor. The call often moves the row that it reads, and despawns happen beside that row | SAFE-16 |
| `deferred` | the same values through `ctx.commands` | SAFE-16 |
| `states` | disabled entities that lose their last dense component, and slots that are used again after that | SAFE-17 |
| `unset` | entity fields that the caller left out | SAFE-18 |
| `forged` | each call with `undefined`, `null`, `NaN`, a fraction, a negative number, a large number, and the id of a dead entity | SAFE-14 |
| `unborn` | ids that the engine could give out later, and ids that a load or a rollback took back | no finding of the audit yet |
| `saves` | saves, loads into the same world and into a new one, and `ecs.transact` that fails | - |
| `mixed` | the sources, the lost components, the unset fields, the bad ids and the saves in one history | all of them |
| `life` | a world with a small `memory.entities` that spawns until its slots retire, with few entities alive | SAFE-25 |

- **The model:** `entity_model.mjs` imports nothing from the engine. An entity is a record of plain
  values, with a flag for the disabled state. A call that the docs forbid never reaches
  the engine, except for the bad ids.
- **The paths:** host calls, `ctx.commands` and the host queue run the same history, and each must
  give the model.
- **What it compares:** alive, disabled, the components, each field, the links, the counts, and the
  entities of a few queries with and without `includeDisabled`.
- **The twin:** some families run a second world with the other memory backing and with no load or
  rollback. Its ids and its `stateHash` must be the same.
- **Ids:** the layer assumes no first id and no layout. It keeps each id that the world gave out, and
  no id may come twice.
- **Bad ids:** a call must refuse them with a named error in development, and change nothing in
  production. `isAlive`, `hasComponent`, `hasSparse`, `tryGetField` and `relations.has` must answer
  in both builds.
- **Options:** `--family`, `--seed` and `--soak` work as they do for the random queries.
  `--entities=0` leaves the layer out of the suite.
- **Floors:** a family fails if its histories never met the state that it is for.

The layer leaves out what an open finding of `docs/API_AUDIT.md` already describes, and what the docs
forbid:

- `disable` on an entity with no dense component (SMALL-4 and ERR-4).
- A ref or a cursor whose component has more fields than the target (SAFE-22), or fewer. With fewer,
  the call throws in both builds.
- A ref or a cursor as the overrides of a template. The call throws in both builds, although it
  compiles.
- An override of a field that two components of the template have (SAFE-24 and SAFE-94).
- The batch calls on disabled entities, or with a component that the entities hold (SAFE-95).
- A cycle in a relation (SAFE-78).
- An id that the caller keeps from after a save, once the engine gives it out again (SAFE-40).
- A write to a component whose add still waits, and an immediate write beside a waiting command
  (SAFE-51 and COPY-4).
- `getField`, `setField` and `updateField` with a bad id in production (SAFE-10).
- A stale sparse cursor (SAFE-19), a handle from another world (SAFE-15), and a bad count or a
  missing template in a spawn (SAFE-21).

## The random changes

`changes.mjs` runs each call that changes a component against each reader of changes. No reader may
miss a change, and no reader may hear about an archetype or an entity that nothing changed.

For example, this run repeats one case. It prints each kind of difference, and a smaller case for
each:

```
node bench/net-oracle/run.mjs --changes --family=toggles --seed=1
```

A family runs all its seeds and reports each kind of difference one time. Each family turns on few
kinds of calls, so a red family names its own fault.

| Family | What it runs | The fault that it holds |
| --- | --- | --- |
| `systems` | every writer that has no family of its own, and systems that read | - |
| `toggles` | writes to disabled entities, and enables | SAFE-32 |
| `overwrites` | add calls for a component that the entity holds | SAFE-33 |
| `marks` | `ctx.markChanged` on a dense component | ACC-2 |
| `sparse-marks` | `ctx.markChanged` on a sparse component | the mark records nothing |
| `returns` | a write, a remove and a new add of one component before the update | the report depends on how the drain ran |
| `conditions`, `sets` | reads in the run conditions of systems and of sets | SAFE-34, SAFE-121 |
| `observers` | `onSet` at both grains and structural observers | - |
| `cascades` | observers that write what an earlier archetype observer watches | the earlier observer misses the write |
| `entity-cascades` | observers that write what a later entity observer watches | a write is lost, or comes twice |
| `callbacks` | reads inside observer callbacks | SAFE-34 |
| `crowds` | more changed entities than the dirty list may hold | - |
| `host` | reads by the host between the updates | SAFE-34 |
| `backend` | passes of a compute backend | SAFE-81 |
| `lists`, `pool-lists` | a caller that uses the `writes` array of a pass again after `registerSystem` | a write that is lost, or reported for the wrong component |
| `workers` | passes of a worker pool | - |
| `solid` | Solid views at both grains | - |
| `effects` | Solid effects and `onSet` observers that write what a view shows | SAFE-69 |
| `early`, `early-views` | host writes after an observer or a view is made, and before the next update | SAFE-69, and a write that is lost |
| `mixed` | all of them, except the views, the passes and the early writes | all of them |
| `loops` | a flush in a column loop, before the loop takes its columns | SAFE-122 |
| `moved`, `moved-workers` | writes, structural changes and passes in worlds whose store moves as a whole | SAFE-130 |

- **The model:** `change_model.mjs` imports nothing from the engine. It keeps when each component of
  each entity last changed and why, and when each reader last looked.
- **The grains:** an answer about entities is exact in both directions. An archetype may be reported
  only when a call since the last look stamped it, and the model names each such call.
- **The clocks:** a system, a condition, a member of a set, an observer and the host each have one.
  A frame that throws, `ecs.transact` and a load move them as the docs say.
- **The empty systems:** some worlds have systems that do nothing. They must never change an answer.
- **The order:** the Solid plugin installs before or after `observers`.
- **A store that moves:** the worlds of `moved` fill the table of the archetypes before a frame, and
  they have few good entity slots left. The next archetype then moves every column and the entity
  index. The floors count that move inside a flush.
- **Options:** `--family`, `--seed` and `--soak` work as they do for the random queries.
  `--changes=0` leaves the layer out of the suite.
- **Floors:** a family fails if its cases never met the state that it is for.

The layer leaves out what an open finding of `docs/API_AUDIT.md` already describes, and what the docs
do not decide:

- `changed()` on a tag (SAFE-35).
- An archetype with disabled entities alone after a despawn. A default query can still visit it, with
  an `entityCount` of 0. The layer skips such a visit. `onSet` must skip that archetype, and the layer
  holds that.
- The row ticks of a component that left an entity and came back. Both answers pass. An `onSet`
  observer must report the write from before.
- A Solid view may publish the same value again after a load or a rollback.
- The batch calls on disabled entities (SAFE-95).

## The random limits

`limits.mjs` runs entity histories in worlds with so little memory that the engine refuses calls all
the time. A refused call must throw `STORE_CAP_EXCEEDED` and change nothing, and the world must go on
as if the call never came.

For example, this run repeats one case. It prints the limit, the backing, the calls, and the first
difference:

```
node bench/net-oracle/run.mjs --limits --family=given --seed=1
```

Each family runs to its first difference, and the run then reports all of them.

| Family | What it runs | The fault that it holds |
| --- | --- | --- |
| `refused` | histories with a random limit on each backing that the engine makes, and on memory of the caller with no `maxBytes` | SAFE-117 |
| `exact` | the same, and a refused call must also leave the bytes of the save alone | a refused spawn keeps an archetype |
| `loads` | loads of a save that has no room | a refused load keeps archetypes |
| `mixed` | removes of dense and sparse components in one call | a refused remove takes the sparse component |
| `given` | memory and allocators of the caller, with a `maxBytes` | SAFE-88 |
| `grown` | a `WebAssembly.Memory` that something else than the world grows | the world writes in pages that are not its own |
| `fits` | one history three times: with the bytes that it needs, with one step less, and with less than its rows need | the store grows by more than the limit has left |
| `crowd` | `spawnMany` of large groups, until the memory or the entity index is full | - |
| `worn` | a world whose entity slots have all used up their generations | - |
| `huge` | a `maxBytes` or `maximumPages` above what an offset can reach | SAFE-88 |
| `counted` | worlds that name a number of entities: with all of them, or with few of them in many more archetypes than expected | GOOD-4 |
| `defaults` | worlds and allocators that name no limit, some with a number of entities, in runtimes that refuse large buffers | a world with no `maxBytes` stops at 256 MiB |
| `brink` | a legal limit just below that size, and columns that fill it | the last growth throws an error with no code |
| `zero` | each way to put a world in a `WebAssembly.Memory` | SAFE-102 |
| `aimed` | a history whose limit is one byte less than one of its calls needs, for each kind of call | SAFE-127, SAFE-133 |
| `alike` | one history on the heap and on WASM memory | SAFE-125 |
| `moved` | histories in which the store moves as a whole, on each backing, beside a world whose store does not move | SAFE-130 |

- **The model:** the layer uses the model of the random entity histories. The commands before a
  refused one in the same flush stay, in the order that the flush runs them, and nothing else does.
- **The twin:** a second world gets all the memory it wants, and only the calls that the first one
  took. Its ids and its `stateHash` must be the same.
- **The bytes of the caller:** `backings.mjs` fills the memory of a caller with a pattern before the
  world gets it. The world may change bytes only from its store base up to its limit.
- **Pages from outside:** in `grown`, the caller adds pages between the calls and inside a frame, and
  fills them with a second pattern. The layer reads both patterns after each call and after
  `dispose()`.
- **Rows:** in `counted`, all archetypes together may keep at most twice the rows that the caller named,
  beyond the ones that their entities need.
- **Room:** a refusal is a difference when the backing still has more free bytes than the call can
  take. `fits` measures the bytes of a history first, so it holds the last of them too.
- **A store that moves:** `moving.mjs` makes archetypes until their table is almost full, and it uses
  up most of the entity slots. Then the next archetype moves the whole store, with the entity index
  among the columns. The calls are immediate, queued, inside a flush, inside `ecs.transact` and
  beside a load. A floor holds that the store moved in the middle of a flush.
- **The aim:** `aimed` runs a history one time to see which calls make the store grow. Then it picks a
  kind of call, and one call of that kind, and gives the world one byte less than that call needs.
- **Half of a flush:** a refused flush must leave its first commands and no part of the next one. For
  example, a refused `commands.add(e, A, B)` must not leave `A`. Adds of one entity that follow each
  other directly may count as one command. A world with room then runs only the commands that landed,
  and both must have the same archetypes, rows and slots.
- **Bytes on WASM memory:** in `alike`, a WASM memory may take more bytes than the heap only for the
  store base, the end of the last page, and the pages that something else added. The same history on
  `growableSabAllocator` is the control.
- **A runtime that gives less:** `defaults` replaces `ArrayBuffer` and `SharedArrayBuffer`, so a large
  buffer throws a `RangeError`. The world must start, and `memoryPlan.capBytes` must be bytes that it
  really holds. The layer asks for at least a quarter of what the runtime gives. A `maxBytes` of the
  caller must stay the same, or the world must not start.
- **`onSet` after a refusal:** some worlds watch a component with entity grain. After refused calls
  the observer must report the same entities as the observer of the twin.
- **Options:** `--family`, `--seed` and `--soak` work as they do for the random queries.
  `--limits=0` leaves the layer out of the suite.
- **Floors:** a family fails if its histories never met the refusals that it is for.

The layer leaves out what the docs do not decide:

- The limit of a `WebAssembly.Memory` of the caller with no `maxBytes`. The memories here have a
  maximum far below 2 GiB, so the answer changes no case.
- An allocator of the caller that gives out `memory.buffer`. The engine cannot see the memory behind
  it, so it cannot refuse byte 0.
- An entity from `commands.spawn` when its spawn landed and the flush refuses a later add of it. The
  engine destroys the entity, and the layer accepts that and an entity that stays.

## The random pools

`pools.mjs` runs random lives of a worker pool, and kernels that miss their join. A thread must never
outlive the call that stops it, and a kernel that comes too late must never change the world.

For example, this run repeats one case. It prints the calls, the moment of each one, and how many
threads are still alive:

```
node bench/net-oracle/run.mjs --pools --family=stops --seed=1
```

Each family runs to its first difference, and the run then reports all of them.

| Family | What it runs | The fault that it holds |
| --- | --- | --- |
| `calm` | one call after another: `attach`, `detach`, `settled`, frames, and systems that come and go | - |
| `wasm` | the same with compiled kernels | - |
| `stacks` | the first stack address of each worker, for random `stackBytes`, store bases and counts | - |
| `heap` | the same calls on a world that no worker can read | - |
| `overlaps` | an `attach` while another one runs | SAFE-82 |
| `stops`, `leaves` | a `detach` or a `dispose` while an `attach` runs | SAFE-82 |
| `buried` | an `attach` after `dispose` | SAFE-82 |
| `detaches` | two `detach` calls that overlap | SAFE-82 |
| `joins` | a system that registers while an `attach` runs | the system never reaches the pool |
| `broken` | a kernel that does not load | - |
| `gone` | systems that are removed before their kernel loads, while it loads, while it waits, or on a pool that runs | the kernel of a removed system blocks each later `attach` |
| `races` | any stop while an `attach` runs, and calls after it | SAFE-82 |
| `late`, `late-wasm` | kernels that throw, and kernels that miss the join and then end or go on, beside entity histories | SAFE-83 |
| `late-tight` | the same with a small limit, so the columns of a late kernel can have no room to move | SAFE-83 |
| `late-crowd` | a late kernel that reads the row count of a much larger group | - |
| `agree` | the worlds of `passes` with a pool, also with too few rows and with a kernel that comes late | SAFE-147 |
| `bad-kernels` | bad kernels beside good ones, in each order, and with nobody that waits for `settled()` | SAFE-85 |
| `promises` | kernels that answer with a promise | a pass that ends before its kernel |
| `misfits` | kernels whose parameters cannot fit, beside ones that leave some out | no warning |
| `dead-entries` | a worker file whose thread ends before it answers | SAFE-84 |
| `mute-entries` | a worker file that never answers, and one that answers late | SAFE-84 |

- **The model:** it holds which calls must succeed and the code of each one that must not, whether a
  pool exists, and whether a frame runs on the pool or on `fn`. The values must be the ones that `fn`
  gives alone.
- **The threads:** `threads.mjs` takes the place of the `Worker` class that the engine uses. So the
  layer sees each thread start and end by its `exit` event, and never asks the engine.
- **The moments:** a second call runs at a chosen moment of the first one: after some microtasks, or
  when a thread starts, gets a message, replies or ends. No verdict depends on a sleep.
- **Late kernels:** a kernel waits on a word in shared memory, before its first row, between two rows
  or between two archetypes. The host lets it go on after the frame threw. It then writes a value that
  nothing else writes, so the difference names it. A second word tells the host that the kernel wrote,
  and the `exit` event tells it that the thread ended.
- **The bytes in use:** the host does nothing while a late worker goes on. So each byte that the store
  uses must stay the same, also in a part that no read of the world touches.
- **A worker that stops outside of its kernel:** `held_entry.mjs` starts the real entry and stops the
  worker before a chosen read of the store. So a worker is also late while it looks for its columns,
  and right after its look at the flag for a move.
- **The runtimes:** Node ends a thread that runs, and other runtimes do not. So the layer also plays a
  runtime that shows the end of a thread late. A second one says that the thread ended while it goes
  on. A third one cannot end a thread that runs.
- **The clock:** the wait of the host ends when no worker runs any more. Its clock then jumps to the
  end of `joinTimeoutMs`. So a missed join takes no time.
- **A kernel that loads slowly:** `slow_kernels.mjs` waits for a gate before it answers its import. So
  a system goes while the pool waits for its kernel, and the answer comes after its slot has a new
  owner.
- **A hang:** each promise has a time limit, and a pass that takes its whole `joinTimeoutMs` is a
  difference. When the host blocks for good, a thread that watches it prints the case and ends the
  process.
- **The compiled kernel:** `wasm_kernel.mjs` writes the bytes of its module, so the layer needs no
  toolchain.
- **Options:** `--family`, `--seed` and `--soak` work as they do for the random queries. `--pools=0`
  leaves the layer out of the suite.
- **Floors:** a family fails if its cases never met the state that it is for.

- **A thread that ends:** the layer sees the end of the thread itself, and then gives `attach()` a
  short time to reject. So an `attach()` that waits for good costs no full time limit.
- **A rejection that nobody waits for:** the layer listens for it while a case runs. Node would end
  the process for one.
- **What it leaves out:** the default worker entry of a package that runs from source. It is one fixed
  call that needs a second module graph, and a random case adds nothing to it.

While a system registers, the pool leaves its barrier. So each system may run `fn` until `settled()`
resolves, and the layer accepts both.

## The random systems

`systems.mjs` registers, schedules and removes random systems. A world must run each system that it
holds as often as its phase, in an order that keeps each constraint, and call each hook once.

For example, this run repeats one case and prints its calls:

```
node bench/net-oracle/run.mjs --systems --family=order --seed=1
```

| Family | What it runs | The fault that it holds |
| --- | --- | --- |
| `lives` | systems that come, go and come back, and systems of the other world | SAFE-131, SAFE-134 |
| `order` | `before`, `after`, sets, `runIf`, phases of the caller, and fixed steps | - |
| `lists` | a caller that changes its `runIf`, `set` and `ordering` arrays after the call | a system that runs, or stops, for a list that changed later |
| `configs` | configs whose members are getters, or come from a class or its base, with `backendHandle` and `parallel` among them | SAFE-54 |
| `inside` | a running system or an `onAdded` that adds and removes systems | - |
| `due` | a running system or a condition that removes one that its phase still has to run, and one that disposes the world | TIME-7 |
| `ends` | an `onRemoved` that removes systems, its own among them | - |
| `breaks` | `dispose`, `onRemoved` and plugin hooks that throw in `ecs.dispose()`, from the host and from inside a phase, and an `onRemoved` that throws in `removeSystem` | SAFE-143 |
| `mixed` | `order`, `configs` and `inside` together | SAFE-54 |

- **A removed system:** it never runs again. A system that is registered again is a new one, and a
  constraint that names the old one does not apply to it. A system that `runIf` stops keeps its place.
- **A hook that throws:** `ecs.dispose()` runs every other hook in the same order, and then throws the
  first error. A second call does nothing. `removeSystem` throws the error, and the system is gone.
- **Development:** `addSystems` must throw `SYSTEM_NOT_REGISTERED` for a system that was removed or
  belongs to the other world. It must throw `DUPLICATE_SYSTEM` for a system that is scheduled, or that
  the call names two times. A refused call adds none of its systems, also when the others are fine.
  The later calls and updates prove that.
- **Production:** it does not check, so the wrong calls run after the last update. None may throw.
  What such a world does afterwards is open.
- **`onAdded`:** a system that a phase holds at `startup()` gets it there. A later one gets it right
  before its phase starts, and a system that no phase holds gets none.
- **Open:** a system that joins the phase that runs now can start in this run or in the next one. The
  layer accepts both.
- **Options:** `--family`, `--seed` and `--soak` work as they do for the random queries.
  `--systems=0` leaves the layer out of the suite.
- **Floors:** a family fails if its histories never reached the rare states that it is for.

## The random observers

`observers.mjs` makes and disposes observers between frames and inside their own callbacks. A model
says which calls each observer gets in each round, and in which order.

For example, this run repeats one case and prints its calls:

```
node bench/net-oracle/run.mjs --observers --family=flush --seed=6
```

| Family | What it runs | The fault that it holds |
| --- | --- | --- |
| `calm` | observers that come and go between frames alone | - |
| `flush` | `onAdd`, `onRemove`, `onEnable` and `onDisable` callbacks that dispose and observe | SAFE-76 |
| `dense` | the same in `onSet`, at both grains | SAFE-76 |
| `sparse` | the same in `onSet` of a sparse component | SAFE-76 |
| `objects` | configs and `access` objects that are instances of a class | a callback with no `this`, and an `access` list that is lost |
| `throws` | callbacks that throw in a round, in `update()`, `startup()` and `flush()` | - |
| `broken` | callbacks that throw inside `observe()`, through `yieldExisting` | an observer that no handle can stop |
| `mixed` | all of them together | all of them |

- **Dispose:** after `dispose()` returns, that observer gets no call, also not for the other entities
  or archetypes of the round. Each other observer gets exactly its own calls.
- **A new observer:** it hears nothing of the round that made it. It starts with the next round, which
  can be a later one of the same flush. `yieldExisting` gives it the holders inside `observe()`.
- **Order:** an observer that writes a component comes before one that reads it. Then the component
  decides, and then the age. One observer gets its entities by slot.
- **A callback that throws:** each observer still gets all its calls of that round, also the one that
  threw. Then the flush ends and drops the commands that wait, and the caller gets the first error.
  Writes that no `onSet` round reported yet come in the next frame.
- **An `observe()` that throws:** it throws the error of its callback, or refuses a component of
  another world, and the observer is gone. The layer does not say which other holders got their
  `onAdd` before that.
- **Not certain:** an `onSet` for a row that moved or came, and that nobody wrote, can come or not. The
  random changes hold which of them count.
- **Options:** `--family`, `--seed` and `--soak` work as they do for the random queries.
  `--observers=0` leaves the layer out of the suite.
- **Floors:** each kind of callback must dispose itself and another observer while calls are due, and
  make an observer that the round would have concerned. Each kind must also throw while calls are due,
  and come from a class.

## The random events

`events.mjs` emits on a few channels, and lets systems, observers and the host read them. A read must
give a reader each event since its previous run, once, and only while the event still waits.

For example, this run repeats one case and prints its calls:

```
node bench/net-oracle/run.mjs --events --family=waits --seed=1
```

| Family | What it runs |
| --- | --- |
| `frames` | readers that run in each frame after the emitters, and the host |
| `refusals` | calls that the engine refuses, between fine ones, `emit(key)` without values among them |
| `names` | field names that each object has, such as `constructor` |
| `fields` | a caller that changes its list of field names after `register` |
| `inherited` | an emit that leaves out a field with such a name |
| `length` | a field named `length`, which `register` must refuse |
| `proto` | a field named `__proto__`, which `register` must refuse |
| `before` | readers that run before the emitter, two reads in a run, and runs that read nothing |
| `skips` | systems that `runIf` skips for one update and for many |
| `peeks` | conditions of a system and of a set that read events |
| `yields` | observers that read events in the calls of `yieldExisting` |
| `steps` | updates with several fixed steps |
| `waits` | updates with one fixed step or none |
| `pauses` | updates with `dt` 0 between short ones and ones with a step |
| `births` | `onAdd`, `onRemove` and `onSet` callbacks that emit |
| `flushes` | readers that flush in their run, with observers that emit there |
| `flush-saves` | the same, with a save between two runs of the reader |
| `effects` | a Solid effect that emits |
| `watchers` | observers that read, also inside a fixed step |
| `joins` | systems that come and go, the only one of the fixed loop among them, and updates that throw |
| `early` | events from before `startup()` and from inside it |
| `restarts` | a `startup()` that throws, and the second call |
| `throws` | frames that throw, with `transact` and without, and that run again |
| `saves` | loads into the world of the save, and into a new one with the same systems, also in a pause with no event |
| `worlds` | loads into worlds with other systems, observers or channels, without the plugin, and of an old save |
| `hash` | `stateHash` beside the same world without events |
| `mixed` | all of them together, without Solid |

- **The model:** each event counts the whole updates and the whole steps since its emission. Each
  reader knows where its previous run ended. An event that is missing is an error, and so is one that
  the reader had, or that is gone.
- **The reference:** `event_reference.mjs` holds the same rule in plain code, around the engine. The
  model must agree with it, and must see each rule that it breaks on purpose. `pnpm test:oracle` runs
  both.
- **A flush in a run:** an event that an observer sent there after the last read of the run belongs to
  the next run. An event that the reader sent after its last read never comes.
- **Warnings:** a development build says that a skipped system or the host lost events, once for each
  reader and channel. The layer reads the names of the reader and the event, and no other word.
- **Columns:** `length` is the length of each column. The fields of one row belong to one event.
- **Memory:** after each step, a channel holds no more rows than the events that can still come. The
  layer looks into each array of the channel, so the check runs in production too.
- **`yieldExisting`:** the family `yields` makes observers from the host and from a system. The calls
  for the entities that exist are one round, and that round reads as a new observer. A system that
  makes the observer gets the events of these calls, as it gets those of a flush.
- **Held readers:** a reader object keeps its rows until the run ends. Later rows can come after them,
  because the rule says nothing about them.
- **Refused calls:** a refused `register` or `emit` changes nothing, and its key is still free.
- **Options:** `--family`, `--seed` and `--soak` work as they do for the random queries. `--events=0`
  leaves the layer out of the suite.
- **Floors:** a family fails if its histories never reached the states that it is for.

## The random replays

`replays.mjs` records a random session and replays its log into a second world. The replay must end
in the world of the recording, or it must throw `REPLAY_DIVERGED` at the right update.

For example, this run repeats one case and prints a smaller case of its failure:

```
node bench/net-oracle/run.mjs --replays --family=saves --seed=1
```

| Family | What it runs |
| --- | --- |
| `commands`, `rings`, `edits` | commands of the host, through the queue, the ring and the editor |
| `rolls` | frames that throw in `ecs.transact` |
| `hashes`, `dawns` | the hash of each update and of the startup, and a startup with other input |
| `numbers` | `Infinity`, `-Infinity`, `NaN` and `-0`, through JSON |
| `drains`, `startups` | several drains in one update or one startup, and commands of `onSpawned` |
| `throws`, `lasts`, `booms` | updates that throw, in both worlds or in the recording alone |
| `systems`, `moods`, `effects` | commands of systems, conditions, observers and Solid effects |
| `writes`, `signals` | direct writes, events and resources of the host |
| `ends` | writes after the last update, and sessions with no update |
| `saves`, `helds` | saves of the recording, and saves of a path that was dropped |
| `files`, `changes`, `others`, `loads` | copies of saves, saves with changed bytes, saves of another world, and a save before the startup |
| `mixed` | all of the ones above, except the odd numbers, the ring, the effects and the startup input |
| `clears` | a `clear()` by the host and by a system, while commands of the simulation wait |
| `sparse-loads` | `restoreSparse` between the updates |
| `rewinds` | direct writes before a save and after its load, also for a save that is loaded two times |
| `copies`, `pushes` | copies of a log, and pushed commands that the caller changes later |

- **What the layer knows:** it notes each input that a log can't hold. So it knows the first update
  where a plain replay must stop. A replay with a `beforeTick` that does the input again must match.
- **How it compares:** it takes its own dump of the state after each update, with the ids, the rows,
  the links, the free slots and the order of each query. It takes each hash itself too.
- **What else it tries:** a `beforeTick` that queues a command, an update that throws in the replay
  alone, `hash: false`, a log of an older version, a sink of an older version, a world that isn't
  deterministic, and a session without a recorder.
- **What it leaves out:** a startup that throws, a save from before `startup()` that is loaded after
  it, a save right after a load, and a Solid effect that runs in the replay too.

## The random hashes

`hashes.mjs` gives two worlds nearly the same history, and reads the whole state of both. Their
`stateHash` must be equal exactly when the states are equal.

```
node bench/net-oracle/run.mjs --hashes --family=twins --seed=1
```

| Family | What it runs |
| --- | --- |
| `twins` | two histories that differ in one or two calls, or in the order of two calls |
| `loads` | the same, and a save that is loaded into a new world |
| `flips` | one history, where two values differ only in the top bit or the sign, or two tags share a place in two mask words |

- **The state:** the entity and the values of each row, the disabled entities, the live entities, the
  free slots and their order, the sparse data, and the links.
- **The next ids:** two worlds with one hash must give their next entities the same ids.
- **The floors:** each part of the state must differ alone in some case, because a part that differs
  only together with another one proves nothing about the hash.

## The random frames

`frames.mjs` runs small worlds around one update. A frame must give each reader, observer, hook and
view what the rule owes it, also when a callback flushes, throws or changes the world.

For example, this run repeats one case and prints a smaller case of its failure:

```
node bench/net-oracle/run.mjs --frames --family=endings --seed=1
```

Each family holds one rule, so a red family names its own fault.

| Family | What it runs | The fault that it holds |
| --- | --- | --- |
| `flush-groups`, `flush-rows`, `flush-members` | readers that flush in their run, with observers that write there: `changed()`, row ticks and sparse changes | SAFE-146 |
| `flush-gates`, `flush-sets` | the same for a `runIf` and for an archetype `onSet` | SAFE-146 |
| `flush-events` | the same for events, also in a flush inside a flush | SAFE-146 |
| `endings` | `onSet` observers that queue commands and end entities, and a save right after the update | TIME-8 |
| `finals`, `final-flushes` | the same beside Solid views at both grains, in each order of the plugins | SAFE-148 |
| `undone-views` | views that are made in a frame that `transact` puts back | SAFE-151 |
| `faults` | observers that throw beside observers that flush | SAFE-149 |
| `yields` | `yieldExisting` callbacks that end, disable or strip a later entity | SAFE-152 |
| `empties` | `onSet` of an archetype that has no enabled entity | SAFE-123 |
| `brinks` | each reader of changes below and above a change tick of 2^32 | SAFE-153 |
| `refused` | refused calls in an observer and in `startup()`, on tags of both storages | - |
| `kept` | a caller that changes the lists of an observer or a system after the call | - |
| `walks` | walks whose callback changes the world, by a host call or by a flush. A walk that takes its entities before the first callback must let each change through | TIME-4, SAFE-31, SAFE-155, SAFE-167 |
| `listeners` | layout listeners that unsubscribe in their own call | SAFE-86 |
| `hooks` | `onAdded` of early, late, removed and gated systems, and hooks that throw | SAFE-13 |
| `beats`, `clocks` | `runEveryNTicks` and `loopTick` in both loops, with saves and old saves | TIME-6 |
| `order` | phases with `before` and `after`, and ones that name no other phase | SAFE-165 |
| `circles` | sets that are ordered against their own member | an error that does not name the set |
| `gates` | conditions that read relations | ACC-12 |
| `swaps` | systems that replace themselves in each update | SAFE-154 |
| `stored`, `links` | the result of `updateField`, and a removal with an `undefined` target | RES-5, SAFE-9 |
| `seams`, `foreign` | an `installHostCommands` that throws, and an `uninstallHostCommands` with another world | a world that the call changed, SAFE-7 |
| `regions` | memory regions with odd sizes, and a save with regions from before | GOOD-8 |
| `passes`, `handles` | parallel systems without a pool, and systems with a `backendHandle` with and without a backend | SAFE-147 |

- **A flush in a run:** what an observer changes there is news in the next run of the reader. What the
  reader wrote after that flush may come back once, and the layer accepts both answers. What it wrote
  before the flush never comes back, except the commands that landed in that flush.
- **The end of an update:** the model needs no order inside the update. Everything that waited has
  landed when the update ends, so a save must work and a view must show the last value.
- **The old save:** `saves.mjs` holds the bytes of a save of version 5. The engine of today must load
  them with a step count of 0.
- **2^32:** the family sets the change tick of the world just below the limit, because no run can
  count that far.
- **Development alone:** `walks`, `gates` and a part of `kept` need a check that production does not
  have. In production they hold that the same calls do no harm.
- **Options:** `--family`, `--seed` and `--soak` work as they do for the random queries. `--frames=0`
  leaves the layer out of the suite.
- **Floors:** a family fails if its cases never met the state that it is for.
- **What it leaves out:** a save between the two runs of a reader that flushed, a view in an update
  that threw, the hooks of a phase whose order has a cycle, and `andRelation` in a condition that
  declares `ANY_RELATION`. The rule says nothing about them.

## The random steppers

`steppers.mjs` calls a `FrameStepper` in a random order, over its own source of frames. At most one
frame may wait, and each update must get the `dt` of the model.

```
node bench/net-oracle/run.mjs --steppers --family=inside --seed=1
```

| Family | What it runs |
| --- | --- |
| `cancels`, `stale` | `play()`, `pause()`, `toggle()`, `dispose()` and steps, with and without `cancelFrame` |
| `inside`, `inside-stale` | the same calls from a system and from the end of an update |
| `sources` | the same calls from `requestFrame` and `cancelFrame` |
| `globals` | the frame functions of a browser beside the ones of the caller |
| `handles`, `stale-handles` | handles that are no number, and the handle 0 |
| `sizes`, `brinks` | many fixed timesteps, `fixedDt` and `maxDt`, and a rest that is nearly a whole step |
| `faults` | updates and requests that throw |
| `mixed` | all of them |

- **The proof of the model:** `stepper_reference.mjs` holds the rules in plain code, and the model
  agrees with it.
- **What it leaves out:** an update inside an update, and a `cancelFrame` that calls `play()` while an
  update throws.

## The random primitives

`primitives.mjs` runs random programs on each primitive and on a simple model of it. The models are
the native `Set` and `Map`, a plain array, and a check of each edge for `topologicalSort`.

```
node bench/net-oracle/run.mjs --primitives --family=set-loops --seed=1
```

| Family | What it runs |
| --- | --- |
| `sets`, `maps`, `bits`, `arrays`, `heaps`, `sorts` | each class with good arguments |
| `set-loops`, `map-loops`, `hands` | loops that delete, add and clear, also one inside another, and loops that wait |
| `blank-bits`, `unsigned-bits`, `zero-arrays` | no words, words given as unsigned, and a start capacity of 0 |
| `bad-keys`, `bad-bits`, `bad-arrays` | bad arguments, which dev refuses by name |
| `strange-sorts`, `twice-sorts` | edges of nodes that aren't in the list, and repeated nodes |

- **A program that never ends** fails its seed and doesn't stop the run. `guard.mjs` ends it.
- **The proof of the model:** `primitive_reference.mjs` holds the rules in plain code.
- **What it leaves out:** an iterator that a caller holds and asks again after its end.

## The random views

`views.mjs` makes and ends Solid views in random places. A view must show the rows of its component
until it ends, and it must run nothing after that.

```
node bench/net-oracle/run.mjs --views --family=middles --seed=1
```

| Family | What it runs |
| --- | --- |
| `plain`, `loads` | the three kinds of views, and loads of a save |
| `tags` | views of a tag |
| `owners`, `reruns` | roots, effects and memos that end and run again |
| `middles`, `middle-loads` | views that end in the middle of a publish, and of the one after a load |
| `throws` | projections and `eq` functions that throw for some rows. The other rows must still show their values, and the error must come out of the update |
| `mixed` | all of them |

- **The middle of a publish:** the layer runs the history again, with each end after the publish. The
  other views must show and run the same in both.
- **After its end:** a view shows what it showed at the moment it ended. The layer reads it at once,
  and not after the publish. Only a view that ends in its own call can still write that row.

## The probes for the API surface

`surface.mjs` holds the probes. Each one is small, and each one has an exact expected value. A probe
that only asked "did this throw" would pass against an ECS that gave the wrong answer. That is
the failure mode of this whole tool.

Each probe gives back the count of the assertions that it made, and `PROBES` holds a floor for each
one. The count is the delta of a counter that `eq` and `eqList` increase. So it is the count of the
comparisons that ran. A number in the text of the file cannot show that. A probe that returns early
still reports a number that is more than zero. `runSurface` and `oracle.test.mjs` both read the
floor.

They exist because some parts of the API cannot go into a net that must keep its meaning:

| Probe | What only a separate world can do |
| --- | --- |
| the traversal guards | A cycle in a relation. The net must have no cycle in its ports. `relation_service.ts` promises two behaviours: a loud `RELATION_CYCLE` in a development build, and a safe early-out that never hangs in a production build, because the guard is `if (DEV)`-gated and the visited set is not. This probe pins both, and the proof of the second one is that the call returns. It also pins the meaning of `maxDepth` at its small values, where an error of one is easy to see. |
| the built-in relations | The default cleanup policy of `registerChildOf` (`"delete"`, so a parent takes its subtree) and of `registerIsA` (`"clear"`, so an instance outlives its exemplar). A caller depends on both, and a change to either is silent. |
| the wildcard read | `forEachRelatedTo` inside a system that lists `ANY_RELATION` in `relationReads`, against the same question asked one relation at a time. |
| the templates and the batch paths | `batchAddComponent` takes an archetype and not an entity. The net changes one agent at a time, so it cannot reach that path. |
| the vocabulary of the write seam | The `spawn` and `despawn` commands, `spawnEntry`, the `onSpawned` callback, `push`, `pendingCount`, `clear`, and `uninstallHostCommandSeam`. The quarantine uses the other five kinds. |
| the replay of a command log | `replayCommandLog` needs a second, fresh world. Record a session, write it as JSON, read it back, replay it, and require the hash of the state after each tick to be equal, tick for tick. This is a metamorphic oracle, and it needs no reference implementation. |
| the run conditions and the sets | `runEveryNTicks` reads the tick of the ECS, so the model must know that number. A world of its own makes the model a simple loop. It also covers `runIfNot`, `runIfAll`, `runIfAny`, `runIfAnyMatch`, and a `systemSet` with `configureSet`. |
| the lifecycle of a resource, and the events | The present, absent, present axis, and the named error for a read of an absent key. The simulation registers each resource one time. |
| the guard on a sparse restore | A restore into a world with a different sparse shape must give `SparseRestoreError`. The simulation restores into the world that made the bytes. |
| the frame trace | The harness queues an exactly known number of commands, and the observer therefore fires an exactly known number of times. Both numbers must appear in the trace. |
| the removal of a relation | `relations.remove`. A port of the net is exclusive, and a rewrite replaces its target with an `add`. Each other unlink comes from `onDeleteTarget`. Therefore the explicit unlink has no other cover, and neither has the rule that a call with no target argument removes each target of that source. |
| the cursors and the refs | `ecs.cursor`, `cursorRead`, `ctx.ref`, `ctx.refRead` and `tryGetField`. The simulation writes each column through `forEachChunk`, `setField` or `updateField`, so it never reaches this family. The probe also reads the tick for the change that `ctx.ref` sets, which is the line that one mutant escaped through. |
| the immediate toggle | `ecs.disable` and `ecs.enable`, from the host. An observer fires for a deferred toggle only. The complete quarantine layer depends on that sentence, so the probe measures it: the immediate call moves the row and calls no observer, and the deferred call in the same world calls one. |
| the guard on a restore of the whole world | A mistake. Layer 8 does a round trip that must succeed, so it reads the good path alone. This probe damages the frame in six ways, the version, the magic, a buffer that is too short, one byte removed, one byte added, and damage inside the dense section, and it restores into a world with a different registration. Each call must give `ECSRestoreError`, and it must leave the world unchanged: the probe reads `stateHash` and a live field again after each refusal. It also pins `ECS_SNAPSHOT_VERSION` against the version word of a fresh capture. |
| the immediate component writes of the host | `ecs.removeComponent`, `ecs.addComponents` and `ecs.removeComponents`, called from the host and between the ticks. These call no structural observer, so the simulation cannot use them: the sets that the observers maintain are the oracle of layer 4, and they would go out of step by design. The probe measures that difference against a deferred `ctx.commands` pair in the same world. It also compares the plural forms with the singular forms, which must give the same archetype. `fieldId` is here as well. |
| the refusal of a value that is not a template | `spawn`, `spawnMany` and `template` refuse a value that is not a template, in a development build. The net spawns from a template that is always valid, so no case reaches the guard. The message is the behaviour under test. It must name the value that arrived and the call to make instead. |
| the dense-path refusals of a query | `archetypeCount`, `archetypes` and `excludeWords` refuse a query that carries a `where` term. `archetypeCount`, `entityCount`, `forEach`, `forEachChunk` and `some` refuse a query with `andSparse` or `andRelation`. The probe pins the readers that answer as well, with an exact count for each. A production build keeps each reader, and the probe reads the wider answer that the guard exists to prevent. |
| the plugin host | A bare world, which no other probe here builds. A read of a slot the world never filled must name the plugin and the import that supplies it. A plugin written outside the package installs, registers its own component, drains the change feed at its settle hook, and holds `ECS.create` to `PLUGIN_ALREADY_INSTALLED` and to `PLUGIN_SURFACE_COLLISION`. |
| the open phase set | `addPhase`, the order it gives against the built-in seven, and its two faults. The simulation adds two phases of its own, and it reads their position against the model. It does not read a handle from another world, a phase name that no built-in spells, or a cycle. |
| the write seam at a phase the caller added | `installHostCommandSeam` with a phase from `addPhase`. `world.mjs` takes the default drain, so the option had no cover. A system in the phase before the drain reads the old value, and a system in the phase after reads the new one. |
| the shape of a where term | `Query.where`, the free `and`, `or` and `not`, and a term a plugin builds. Five archetypes with a known population give each expression an exact count of the entities and of the archetypes. |

## Proof that the oracle finds a bug

`mutants.mjs` puts known ECS bugs into a **built bundle**, and never into the source tree. So it
is safe against a working directory with changes. It requires that the oracle catches each one.

The battery holds one case for the probes of the API surface, behind the cases that name a `--net=`
or `--memory`. Neither of those calls `surface.mjs`. Therefore the battery could not reach a probe
before this case existed. No probe had evidence that it catches a fault. The battery also holds one case on the float arm. `Mix.mf32` and `Mix.bf32` exist in
that arm alone. A fault in the `f32` path of the row plane has no other case that can show it.

The `memory` case and the `workers` case are there for the same reason. Each `--net=` case runs at
a store base of 0, under the default ceiling, and on one thread. A reader that dropped the base is
inert there. So is a refusal that named no world, and so is a fault in the host half of the pool.

A mutant with `by` names the family that catches it, for example `by: "limits:aimed"`. The battery
runs that family first, and the other cases only when it passes. `--small` runs these mutants alone,
each one against its family:

```
node bench/net-oracle/mutants.mjs --small --jobs=3
```

The table below names the mechanism that fires first. It says whether that mechanism is an
oracle layer or an error of the engine. An engine error is a real detection, the bug is fatal, but
it is not evidence about the oracle. `mutants.mjs` reports both counts, and it does not treat every
nonzero exit as a catch by the oracle.

| Mutant | Caught by | Kind |
| --- | --- | --- |
| swap-remove does not update the back pointer to the entity row | the per-entity `onSet` against the model | oracle |
| swap-remove moves the id but not the column data | symmetry of the links | oracle |
| the row plane reports a capacity that is more than its cached value | `StoreGrowError` at scale | engine |
| the row plane keeps a view of the entity ids that is out of date after a growth | an engine error at scale | engine |
| the reserve tests the term of the entity id, so a column never grows | `StoreExtendError` at scale | engine |
| an exclusive replacement leaves the old entry in the reverse index | the check of the reverse index | oracle |
| the structural dispatch never runs `onRemove` | the observer queue against a new scan | oracle |
| the structural dispatch runs `onAdd` two times | the invariant of the record observer | oracle |
| `"delete"` destroys the target but not its sources | the set of entities that the cascade destroys | oracle |
| `"clear"` leaves the relation on each source | a dead agent still keys `Produced` | oracle |
| a forward set on a multi relation keeps a target with no link | the comparison of the `Produced` set | oracle |
| `targetsOf` on a multi relation loses its ascending sort | the comparison of the `Produced` set, the model sorts, so an unsorted result differs before the assertion about the order reads it | oracle |
| `compact()` reclaims entries but reports zero | the exact reclaim count | oracle |
| `compact()` also removes live targets | the exact reclaim count | oracle |
| the per-entity `onSet` drain returns before it calls anything | the exact set of the written entities | oracle |
| the per-entity `onSet` reports a disabled entity | the exact set of the written entities | oracle |
| the mutable column group does not set the change tick | the `onSet` observer on `Age` against the archetypes that `ageTick` visited | oracle |
| the archetype-granular `onSet` ignores its baseline and reports everything | **the idle tail** | oracle |
| `disableRow` moves the row but does not shrink the enabled region | the exact set of the written entities | oracle |
| a net toggle fans `onEnable` where it must fan `onDisable` | the invariant of the quarantine observer | oracle |
| `"clear"` leaves the reverse key of the dead target | **the cohort of the recently dead agents** | oracle |
| a hierarchy walk keeps the entities deeper than `maxDepth` | the exact count of the walk over the record chain | oracle |
| an event channel keeps the rows that each reader has had | the count of the rows against the count of the rewrites | oracle |
| the apply dispatch of the write seam ignores a `set_field` command | `Quar.count` against the model | oracle |
| `ctx.ref` does not set the tick for the change | the probe for the cursors and the refs | oracle |
| the swap-remove fill flips one bit of the moved row, in an archetype past a thousand rows | the fingerprint at the tick of the fault, and the symmetry of the links through the comparison that it calls | oracle |
| the row plane views an `i16` column through a one-byte class, so a move keeps half of each element | `Mix.m16` and `Mix.b16` against the model | oracle |
| a sparse member joins at the wrong position, so a later remove corrupts the member list | the `Watch` sets against the model, and the fingerprint | oracle |
| a swap-remove leaves the moved member's position stale, so its own remove hits the wrong entry | the `Watch` sets against the model | oracle |
| a grow of the sparse columns forgets every member's position | an engine error, before a layer looks: the relations share the store class, and a lost target throws first | engine |
| membership at position zero of the sparse member list reads absent | the `Watch` sets against the model | oracle |
| a sparse field read takes the value at the next index | an engine error, before a layer looks: an exclusive relation reads its target through the same method | engine |
| a write to a u8 column through the kind-split site keeps seven bits | an engine error, before a layer looks: the dense `u8` columns of the net go through the same site | engine |
| the template stores an `f32` default as an integer, so the column reads zero | `Mix.bf32` against the constant of the template, in the float arm | oracle |
| `relations.remove` with no target argument removes nothing | the probe for the removal of a relation | oracle |
| a restore of a world does not check the version of the snapshot | the probe for the restore of the whole world | oracle |
| the plural remove detaches the first component only | the probe for the immediate component writes | oracle |
| `ctx.removeRelation` removes every target instead of the named one | `ctx.hasRelation` after the explicit unlink | oracle |
| `ctx.hasRelation` reports a target for every source | the same layer, when the unlink took the last target | oracle |
| `ctx.markChanged` records no row | the exact set of the written entities | oracle |
| `cols.ticks` makes no scan request | the exact set of `Seen`, which reads the scan alone | oracle |
| the scan reports every enabled row of a stamped archetype | the exact set of `Seen` | oracle |
| a transition zeroes the row tick instead of carrying it | the exact set of `Seen`, for the agents the same system moves | oracle |
| the mutable sparse cursor does not stamp the row tick on `at()` | the exact set of `Watch`, against the members the harness wrote | oracle |
| the sparse drain treats every component as idle | the exact set of `Watch` | oracle |
| `andRelation` keeps every row | the partition by port arity | oracle |
| `getOptionalColumnRead` reports every optional column as absent | the two spans of `optional(Age)` | oracle |
| `query.some` visits every archetype and does not stop early | the count of the archetypes that the callback saw | oracle |
| `or` requires every operand instead of one | the archetype terms, against the model | oracle |
| `not` accepts an archetype that one operand accepts | the archetype terms, against the model | oracle |
| the `where` cache returns another term's archetype list | the complement term, over the same parent query | oracle |
| `cols.ticksRead` returns the tick plane of another component | the row grain, against the model | oracle |
| `forEachChunk` sets `cols.since` to the tick of this pass | the row grain, against the model | oracle |
| `changed().forEachChunk` sets `cols.since` to the tick of this pass | the row grain, against the model | oracle |
| `addPhase` ignores the `before` targets | the census in the phase before UPDATE | oracle |
| `addPhase` ignores the `after` targets | the census in the phase after UPDATE | oracle |
| `ctx.sparseChanged` compares the sparse row tick with the wrong tick | the sparse row grain | oracle |
| a column view ignores the store base | the arm at a store base of one WASM page, through the check on the order of the descriptors | engine |
| the refusal at the byte ceiling names no live count | the refusal at a ceiling the net outgrows | oracle |
| the fixed allocator grows its buffer instead of reserving the cap | the arm on a fixed buffer, through the refusal that the allocator itself throws | engine |
| the byte ceiling is applied at twice the declared value | the refusal at a ceiling the net outgrows, which then carries no code | oracle |
| the published enabled row count is one short, so no worker owns the last row | `Age.ticks` of the pooled world against the reference | oracle |
| the join of the pool leaves the archetype change tick alone | `changed(Age)` of the pooled world against the archetypes that the query gives | oracle |
| each worker's row range ends one row early | `Age.ticks` of the pooled world against the reference | oracle |
| each worker after the first begins one row early, so a row is done two times | the same | oracle |
| the last worker stops one row short of the tail | the same | oracle |
| `assertTemplate` accepts every value | the probe for the refusal of a value that is not a template | oracle |
| the pre-0.5 array shape reaches the store | the same probe | oracle |
| `ECSRestoreError` carries another category | the probe for the restore of the whole world | oracle |
| `ECSRestoreError` keeps the name of its base class | the same probe | oracle |
| the archetype-term guard never fires | the probe for the dense-path refusals | oracle |
| the dense-path guard ignores a sparse term | the same probe | oracle |
| a slot for a plugin that is absent answers `undefined` | the probe for the plugin host | oracle |
| a second plugin of one name installs | the same probe | oracle |
| the surface guard accepts a facade that overwrites a member of the world | the same probe | oracle |
| a phase handle from another world is accepted | the probe for the open phase set | oracle |
| a `before` edge between two phases points the wrong way | the census in the phase before UPDATE | oracle |
| the write seam drains at its default phases, not the one the caller named | the probe for the seam at an added phase | oracle |
| a rollback leaves the rows of each archetype as the failed frame left them | the read of the world after the rollback | oracle |
| a rollback leaves the rows in an archetype that the failed frame made | the same read | oracle |
| a rollback leaves the change tick of each column as the failed frame set it | the idle tail, which must report no change | oracle |
| a rollback leaves the generations of the destroyed entities | the imprint of the world around the failed tick | oracle |
| a rollback leaves the free list and the live count of the failed frame | the same imprint | oracle |
| a rollback leaves the sparse stores as the failed frame left them | the same imprint | oracle |
| a rollback does not build the reverse index of an exclusive relation | the self-consistency of the retried tick | oracle |
| a rollback leaves the deferred queues and the change records of the failed frame | the per-entity `onSet` of the retried tick, against the model | oracle |
| a rollback calls no onTransact hook | the imprint | oracle |
| a rollback leaves the stores of a plugin | the imprint | oracle |
| a rollback leaves the last run tick of each system | the row grain of the retried tick | oracle |
| a rollback leaves the tick that each onSet observer last read | the count of the `onSet` calls, against the run with no fault | oracle |
| a rollback leaves the observer calls that the failed flush had queued | the redex observer of the retried tick | oracle |
| a rollback does not return the drained host commands | the imprint | oracle |
| a rollback leaves the failed frame in the command log | the check of the command log | oracle |
| a rollback leaves the resources that the failed frame wrote | the imprint | oracle |
| a transact that rolled back does not throw | the check that the caller gets the injected error | oracle |
| a rollback does not return the events that the host queued before the frame | the host events of the retried tick | oracle |
| `stateHash` counts an archetype that holds no entity | the imprint after a rollback | oracle |
| a query puts a new archetype behind the others | the world with another past, after a load | oracle |
| `stateHash` folds the id of an archetype | the same world | oracle |
| a frame that throws leaves its commands for the next frame | the world that never throws | oracle |
| a host command that throws drops the ones behind it | the same world | oracle |
| a load leaves the queued host commands | the first run, after a late load | oracle |
| a load gives the sources of a relation in id order | the same run | oracle |
| an `onSet` observer hears each row that a load wrote | the same run | oracle |
| an event that a rollback returned stays for the next frame as well | the engine refuses its own save | engine |
| a kernel that throws in a worker does not fail the frame | the check that the caller gets the error | oracle |
| a rollback leaves the high-water mark of the entity indices | `stateHash` at the end, against the run with no fault | oracle |
| a rollback leaves the columns at the size that the failed frame gave them | the arm with a byte cap, where a later tick no longer fits | oracle |
| the rebuild of a query keeps every archetype the mask picked | the archetype terms, against the model | oracle |
| a derive of a query drops the archetype terms | the archetype terms, against the model | oracle |

The mutants below break the query code, and each one names the family that finds it.
`--all` runs every case against each mutant and names each case that finds it.

| Mutant | Caught by | Kind |
| --- | --- | --- |
| a query whose one sparse term is a `not` ignores that term | the random queries, `terms` | oracle |
| `forEachIds` gives the disabled entities of a query with a sparse `not` | the random queries, `terms` | oracle |
| `forEachIds` ignores `includeDisabled` when a sparse term drives it | the random queries, `terms` | oracle |
| `forEachIds` tests the driver twice, and the second sparse term never | the random queries, `terms` | oracle |
| `forEachIds` drives from the largest store, so its order is not that of `forEachEntity` | the random queries, `terms` | oracle |
| `forEachIds` skips one entity between two runs of ids | the random queries, `terms` | oracle |
| a `forEachIds` inside another one writes over the ids of the outer run | the random queries, `nested` | oracle |
| `forEachRelatedTo` ignores the `or` terms | the random queries, `terms` | oracle |
| `forEachRelatedTo` gives disabled entities to a default query | the random queries, `terms` | oracle |
| the entities of one depth come in the order of the walk, not by index | the random queries, `terms` | oracle |
| a hierarchy counts a parent that died, or the entity that took its slot | the random queries, `terms` | oracle |
| `or(A, B)` keeps the last component alone | the random queries, `terms` | oracle |
| a term after `includeDisabled` turns it off | the random queries, `terms` | oracle |
| `changed(A).or(B)` ignores the `or` | the random queries, `changed` | oracle |
| `changed(A, B)` reports the writes of `A` alone | the random queries, `changed` | oracle |
| the workers get no exclude mask, so they change what a `not` leaves out | the random queries, `workers` | oracle |
| a worker compares the first 32 components alone | the random queries, `workers` | oracle |
| a worker compares a signed mask, so ids 31, 63, 95 and 127 never match | the random queries, `workers` | oracle |
| a worker ignores the `or` mask | the random queries, `workers` | oracle |
| a parallel system accepts `where`, which a worker cannot run | the random queries, `workers` | oracle |
| a sparse or relation walk ignores the `where` terms | the random queries, `where` | oracle |
| the `where` answer of the first archetype is used for all of them | the random queries, `where` | oracle |
| the key of a derived `not` keeps a few low bits, so two components share it | the random queries, `terms` | oracle |
| `hierarchy(R, depth)` gives the query of the first depth | the net | oracle |
| a default `forEachColumns` inside an `includeDisabled` one counts disabled rows | the random queries, `nested` | oracle |
| the archetype of an `includeDisabled` walk counts enabled rows | the random queries, `terms` | oracle |
| `cols.arch` counts enabled rows in an `includeDisabled` walk | the random queries, `terms` | oracle |

The mutants below break a call that changes entities.

| Mutant | Caught by | Kind |
| --- | --- | --- |
| `spawnMany` writes an override to every entity but the last | the random entity histories, `plain` | oracle |
| an override of a sparse field changes the template, so later spawns get it | the random entity histories, `unset` | oracle |
| `spawnMany` ignores the overrides when the archetype holds a disabled entity | the random entity histories, `plain` | oracle |
| `addComponents` writes to the row that the entity had before the move | the random entity histories, `plain` | oracle |
| `batchAddComponent` leaves the fields at 0 when the target already holds entities | the random entity histories, `plain` | oracle |
| `batchRemoveComponent` leaves each entity at its old row | the random entity histories, `plain` | oracle |
| `batchRemoveComponent` of the last component leaves each entity in its old archetype | the random entity histories, `plain` | oracle |
| adding a tag to a disabled entity that holds tags alone enables it | the random entity histories, `moves` | oracle |
| `ctx.commands.add` of a component that the entity holds writes nothing | the random entity histories, `plain` | oracle |
| a slot goes back to the free list after its last generation, so ids repeat | the random entity histories, `life` | oracle |

The mutants below break the change detection. `--all` names each case that finds one.

| Mutant | Caught by | Kind |
| --- | --- | --- |
| a system that throws counts as a run, so its next run misses what came before | the random changes | oracle |
| an entity that changes its archetype does not make the new one changed | the random changes | oracle |
| a spawn from a template does not make its archetype changed | the random changes | oracle |
| a batch call that moves a whole archetype does not make the new one changed | the random changes | oracle |
| a batch call that moves a whole archetype loses the row ticks | the random changes | oracle |
| a component that is new on an entity gets the row tick of the row before it | the random changes | oracle |
| a new member of a sparse component keeps the tick of the last member at its index | the random changes | oracle |
| a row tick column loses its ticks when it grows | the random changes | oracle |
| a drain that scans skips the last enabled row of each archetype | the random changes | oracle |
| a drain that scans reports an entity of the dirty list a second time | the random changes | oracle |
| a drain does not move its baseline, so `onSet` reports each write again | the random changes | oracle |
| a sparse drain does not move its baseline, so `onSet` reports each write again | the random changes | oracle |
| `onSet` reports a disabled member of a sparse component | the random changes | oracle |
| an archetype `onSet` observer reports each write in every later frame | the random changes | oracle |
| a mutable cursor stamps the archetype and no row | the random changes | oracle |
| `ctx.ref` stamps the archetype and no row | the random changes | oracle |
| `setField` of a sparse component keeps no row tick | the random changes | oracle |
| `setField` of a sparse component does not wake the drain of that component | the random changes | oracle |
| a parallel pass stamps the archetypes and no row | the random changes | oracle |
| a parallel pass does not ask the drain to scan | the random changes | oracle |
| a rollback leaves the row ticks of the sparse components | the random changes | oracle |
| a load stamps the archetypes and no row | the random changes | oracle |
| a load stamps no member of a sparse component | the random changes | oracle |
| a Solid view with entity grain drops the entities of the dirty list | the random changes | oracle |
| a Solid view keeps the row of an entity that was disabled | the random changes | oracle |
| an archetype Solid view publishes each write in every later frame | the random changes | oracle |
| a Solid view keeps what it published in a frame that went back | the random changes | oracle |
| a Solid view keeps the rows from before a load | the random changes | oracle |
| an enable stamps the archetype and records no row | the random changes | oracle |
| an enable records the row and stamps no archetype | the random changes | oracle |
| an enable records no sparse component | the random changes | oracle |
| an enable of an enabled entity is a change | the random changes | oracle |
| `addComponent` over a held component records no row | the random changes | oracle |
| `addComponents` over held components records no row | the random changes | oracle |
| `addComponents` with a new component records no row of a replaced one | the random changes | oracle |
| a queued add over a held component records no row | the random changes | oracle |
| a queued add over a held sparse component records nothing | the random changes | oracle |
| a remove and an add in one flush count as an overwrite | the random changes | oracle |
| `markChanged` records the row and stamps no archetype | the random changes | oracle |
| `markChanged` does nothing without row ticks | the random changes | oracle |
| `markChanged` on a sparse component records nothing | the random changes | oracle |
| a backend pass stamps the first declared write alone | the random changes | oracle |
| a backend pass stamps no row tick | the random changes | oracle |
| a backend pass does not ask the drain to scan | the random changes | oracle |
| a remove in a frame that scans drops the write from before | the random changes | oracle |
| a remove of a sparse component drops the write from before | the random changes | oracle |
| a drain that scans drops a listed row that the scan passed by | the random changes | oracle |
| a write after the drain at the same tick is lost | the random changes | oracle |
| a run condition compares with the system that ran before | the random changes | oracle |
| a set condition compares with the last run of one member | the random changes | oracle |
| the clock of a member moves in a set that opened, although the member did not run | the random changes | oracle |
| the clock of a member moves although the member threw | the random changes | oracle |
| a member that was held back gets the answer for the first member | the random changes | oracle |
| a set reads its conditions again before each member | the random changes | oracle |
| a loop that flushed stamps the tick of its start | the random changes | oracle |
| a query visits an archetype that a despawn left with disabled rows only | the random changes | oracle |
| a query visits an archetype that a queued despawn left with disabled rows only | the random changes | oracle |
| a structural observer compares with the clock of the caller | the random changes | oracle |
| an observer that threw counts as a run | the random changes | oracle |
| the clock of an observer never moves | the random changes | oracle |
| an archetype `onSet` observer misses a write by a later observer | the random changes | oracle |
| an archetype `onSet` observer reports what it wrote itself | the random changes | oracle |
| the host compares with the last run of a system | the random changes | oracle |
| a host write between two updates is lost after the next one | the random changes | oracle |
| a rollback does not put back the clock of the host | the random changes | oracle |
| an archetype Solid view misses a write after its publish | the random changes | oracle |
| an archetype Solid view misses a write right after it is made | the random changes | oracle |
| a system keeps the `writes` array of the caller | the random changes | oracle |
| the plan of a pool keeps the `writes` array that it gets, and the system does too | the random changes | oracle |
| an archetype takes its id before the store has room for it | an engine error: the next call finds no archetype | engine |
| an allocator takes one byte past its limit | an engine error: the buffer refuses to grow | engine |
| an allocator refuses the last byte of its limit | the random limits | oracle |
| the memory that the engine makes can grow one page past `maximumPages` | the random limits | oracle |
| an entity stays when the flush that makes it is refused | the random limits | oracle |
| `spawnMany` takes an entity slot before its rows have room | the random limits | oracle |
| `spawnMany` counts the free slots two times, so a full world takes some of the entities | the random limits | oracle |
| a slot goes on after its last generation | an engine error at the next spawn or despawn | engine |
| `maxBytes` does not hold on a `WebAssembly.Memory` of the caller | the random limits | oracle |
| `maxBytes` does not hold on an allocator of the caller | the random limits | oracle |
| `maxBytes` on memory of the caller gives one page more | the random limits | oracle |
| `maxBytes` on memory of the caller refuses its last byte | the random limits | oracle |
| `maxBytes` takes twice the bytes that a store can use | the random limits | oracle |
| `memory.entities` sets a limit in bytes on the heap | the random limits | oracle |
| `memory.entities` sets a limit in bytes on shared memory | the random limits | oracle |
| each new archetype takes its share of `memory.entities` before it has the rows | the random limits | oracle |
| every archetype that outgrows its first rows gets a share of `memory.entities` | the random limits | oracle |
| no archetype gets a share of `memory.entities` | the random limits | oracle |
| a flush does not count the shares that it gives | the random limits | oracle |
| a store that would pass 2 GiB throws an error with no code | the random limits | oracle |
| a wasm memory takes a store base of 0 | the random limits | oracle |
| the store places columns over pages that something else added | the random limits | oracle |
| a store that lays out everything again covers pages that something else added | the random limits | oracle |
| a rollback clears pages that something else added | the random limits | oracle |
| a rollback places columns over pages that something else added | the random limits | oracle |
| a load asks for the archetypes and then for the rows, so a refused one keeps the archetypes | the random limits | oracle |
| a batch call asks for its archetype and then for the rows, so a refused one keeps the archetype | the random limits | oracle |
| `spawnBundle` asks for its archetypes and then for the row, so a refused one keeps the archetypes | the random limits | oracle |
| a queued spawn asks for one archetype at a time, so a refused one keeps the first ones | the random limits | oracle |
| a refused remove of dense and sparse components has taken the sparse ones | the random limits | oracle |
| a resize asks for the new archetypes and leaves out the longer columns of the old ones | the random limits | oracle |
| a world with no `maxBytes` stops at 256 MiB | the random limits | oracle |
| a world does not start in a runtime that refuses to reserve 2 GiB | the random limits | oracle |
| a world takes a small part of what the runtime gives | the random limits | oracle |
| `memoryPlan.capBytes` says 2 GiB when the runtime gave less | the random limits | oracle |
| a `maxBytes` of the caller gets lower when the runtime refuses it | the random limits | oracle |
| a new archetype on WASM memory starts at the end of the last page | the random limits | oracle |
| a `commands.add` asks for its archetypes and not for their rows, so a refused one leaves a part | the random limits | oracle |
| a queued add of two components lands in part when the second archetype has no free row | the random limits | oracle |
| a queued add to an entity that has components can land in part | the random limits | oracle |
| a refused `commands.add` leaves the sparse component that comes before the dense ones | the random limits | oracle |
| `addSystems` takes a removed or foreign system inside `{ system }` | the random systems. A development guard, so skipped in production | oracle |
| `addSystems` adds the systems that come before the one it refuses | the random systems. A development guard, so skipped in production | oracle |
| `addSystems` runs a system two times when one call names it two times | the random systems. A development guard, so skipped in production | oracle |
| `addSystems` runs a system two times when it is scheduled already | the random systems. A development guard, so skipped in production | oracle |
| a slot index that grows gets its rows at the place of the old capacity | an engine error in the random limits | engine |
| a resize that moves the store as a whole gives a column its old length | the random limits | oracle |
| a resize moves the store as a whole, and the archetypes keep their old columns | an engine error in the random limits | engine |
| the queued adds go on with the old archetypes of the entities after an archetype moved the store | the random limits | oracle |
| the queued adds go on with the old rows of the entities after an archetype moved the store | the random limits | oracle |
| the queued adds go on with the old generations of the entities after an archetype moved the store | the random limits | oracle |
| the queued removes go on with the old archetypes of the entities after an archetype moved the store | the random limits | oracle |
| the queued removes go on with the old rows of the entities after an archetype moved the store | the random limits | oracle |
| the queued removes go on with the old generations of the entities after an archetype moved the store | the random limits | oracle |
| the host waits for all workers but one | the random pools | oracle |
| the last worker does not wake the host | the random pools | oracle |
| the host wakes no worker for a pass | the random pools | oracle |
| the host waits for a worker with no limit | the random pools, through the thread that watches the host | oracle |
| a pool takes the next pass after a missed join | the random pools | oracle |
| a worker does not report that its kernel threw | the random pools | oracle |
| `detach` ends all threads but the first | the random pools | oracle |
| `detach` resolves while its threads still end | the random pools | oracle |
| an `attach` that gets no kernel leaves its threads | the random pools | oracle |
| `dispose` does not stop the pool | the random pools | oracle |
| `settled` resolves before the workers have the new kernel | the random pools | oracle |
| a system that comes after `attach` never reaches the pool | the random pools | oracle |
| the stack regions of two workers share their last bytes | the random pools | oracle |
| the stack of the first worker starts inside the store | the random pools | oracle |
| a pass with one row less than `minRows` goes to the pool | the random pools | oracle |
| an `attach` on a world that holds a pool makes one more | the random pools | oracle |
| the world holds its pool only after the last await of `attach` | the random pools | oracle |
| a second `detach` does not wait for the threads | the random pools | oracle |
| a `detach` during `attach` leaves the threads | the random pools | oracle |
| a `detach` during `attach` ends the threads, and `attach` waits for their answers for good | the random pools | oracle |
| `attach` works after `dispose` | the random pools | oracle |
| an `attach` that `dispose` stopped says that `detach` did it | the random pools | oracle |
| a system that is registered during `attach` never reaches the pool | the random pools | oracle |
| the plan of a system stays after `removeSystem` | the random pools | oracle |
| the pool loads the kernel of a system that went while it waited | the random pools | oracle |
| `attach` waits for the kernel of a system that went | the random pools | oracle |
| a slot goes to the next kernel before the late answer for the last one | the random pools | oracle |
| a system that was removed and scheduled again runs on the workers, with the kernel that has its slot now | the random pools. Skipped in development, where the guard of `addSystems` stands before it | oracle |
| a missed join leaves the threads until `detach` | the random pools | oracle |
| the columns stay when nobody can prove that the thread ended | the random pools | oracle |
| the pool trusts the exit event of a runtime that sends it for a thread that goes on | the random pools | oracle |
| the pool stops to wait when its first thread has ended | the random pools | oracle |
| a later layout can use the bytes that a late worker writes | the random pools | oracle |
| the boundary of a move goes when a column grows | the random pools | oracle |
| the boundary of a move goes when an archetype comes | the random pools | oracle |
| a store that lays out everything again starts below the boundary of a move | the random pools | oracle |
| a new store knows the boundary of a move, and puts its first regions below it | the random pools | oracle |
| the boundary of a move goes with the first new layout, so the second one starts below it | the random pools | oracle |
| a rollback puts the columns back on the bytes that a late worker writes | the random pools | oracle |
| a worker that looks for its columns after the move writes to the new ones | the random pools | oracle |
| the host moves the columns and sets no flag for the workers | the random pools | oracle |
| a late worker takes a row count past the room of its old columns | the random pools | oracle |
| the columns with no row stay, and a late worker finds the rows that come later | the random pools | oracle |
| the columns could not move, and the error does not say that the world is not safe | the random pools | oracle |
| the columns could not move, and the pool calls the world unsafe although its thread ends in time | the random pools | oracle |
| a system that is `before` another one can run after it | the random systems | oracle |
| `after` puts the system before its target | the random systems | oracle |
| the order of `configureSet` reaches no member | the random systems | oracle |
| systems with no constraint run in the reverse order of their add | the random systems | oracle |
| an order of a set waits until the phase has another reason to sort | the random systems | oracle |
| `removeSystem` takes the last system of the phase, not the one it names | the random systems | oracle |
| a removed system stays in the sorted plan of its phase | the random systems | oracle |
| the fixed time still adds up after the last fixed system went | the random systems | oracle |
| a member runs when the condition of its set is false | the random systems | oracle |
| only the first condition of `runIf` counts | the random systems | oracle |
| a false condition also stops the systems that come after | the random systems | oracle |
| `onAdded` runs two times | the random systems | oracle |
| `removeSystem` does not call `onRemoved` | the random systems | oracle |
| a `parallel` that a config inherits is ignored | the random systems | oracle |
| `addSystems` takes a system back that `removeSystem` took | the random systems. Skipped in production, where nothing checks it | oracle |
| an `onAdded` that a config inherits is ignored | the random systems | oracle |
| a `backendHandle` that a config inherits is ignored | the random systems | oracle |
| `fn` of a config runs with no `this` | the random systems | oracle |
| `onAdded` runs with no `this` | the random systems | oracle |
| `onRemoved` runs with no `this` in `removeSystem` | the random systems | oracle |
| `dispose` of a config runs with no `this` | the random systems | oracle |
| `onRemoved` runs with no `this` in `ecs.dispose()` | the random systems | oracle |
| a system that its running phase still has to run runs after `removeSystem` | the random systems | oracle |
| the rest of a phase runs after `ecs.dispose()` | the random systems | oracle |
| a system runs after its own condition removed it | the random systems | oracle |
| `onRemoved` runs before the system leaves the world, so it can run again | the random systems | oracle |
| `ecs.dispose()` runs the hooks before the system leaves the world | the random systems | oracle |
| `ecs.dispose()` runs no hook after one that threw | the random systems | oracle |
| `ecs.dispose()` throws the last error of its hooks | the random systems | oracle |
| nobody gets the error of a hook in `ecs.dispose()` | the random systems | oracle |
| `ecs.dispose()` leaves the schedule after a hook threw | the random systems | oracle |
| `ecs.dispose()` runs no `onRemoved` after a hook threw | the random systems | oracle |
| a world is not disposed after a hook threw in `ecs.dispose()` | the random systems | oracle |
| nobody gets the error of an `onRemoved` in `removeSystem` | the random systems | oracle |
| a system stays when its `onRemoved` throws in `removeSystem` | the random systems | oracle |
| an entry keeps the `runIf` array of the caller | the random systems | oracle |
| an entry keeps the `set` array of the caller | the random systems | oracle |
| a component stays tracked after its last observer went | the random observers | oracle |
| an observer that reads a component can come before the one that writes it | the random observers | oracle |
| the component of an observer does not count for a tie | the random observers | oracle |
| one observer gets its entities in the order of the commands | the random observers | oracle |
| `yieldExisting` gives no call | the random observers | oracle |
| the sparse component is untracked while another observer listens | the random observers | oracle |
| only the newest observer of a component decides whether it is tracked | the random observers | oracle |
| an `onSet` round reports the entities of the round before it | the random observers | oracle |
| a callback that throws takes the other calls of its observer away | the random observers | oracle |
| the last error of a round is the one that the caller gets | the random observers | oracle |
| the commands that wait behind a callback that threw still land | the random observers | oracle |
| a `granularity` that a config inherits is ignored | the random observers | oracle |
| a `yieldExisting` that a config inherits is ignored | the random observers | oracle |
| a structural observer gets the rest of the round after its `dispose()` | the random observers | oracle |
| an entity observer gets the rest of the round after its `dispose()` | the random observers | oracle |
| an archetype observer gets the rest of the round after its `dispose()` | the random observers | oracle |
| a sparse observer gets the rest of the round after its `dispose()` | the random observers | oracle |
| a sparse `dispose()` takes an observer out of the list that the round walks | the random observers | oracle |
| a sparse observer that a sparse callback makes hears the running round | the random observers | oracle |
| a sparse observer that a dense callback makes hears the running round | the random observers | oracle |
| an `observe()` whose callback throws leaves its observer | the random observers | oracle |
| a sparse `observe()` that is refused leaves its observer | the random observers | oracle |
| the structural callbacks run with no `this` | the random observers | oracle |
| `onSet` with entity grain runs with no `this` | the random observers | oracle |
| `onSet` of a sparse component runs with no `this` | the random observers | oracle |
| `onSet` with archetype grain runs with no `this` | the random observers | oracle |
| the `onAdd` calls of `yieldExisting` run with no `this` | the random observers | oracle |
| an `access` list that an observer inherits is ignored | the random observers | oracle |
| a column holds the newest event first | the random events | oracle |
| `ctx.readEvents` gives events that the reader already got | the random events | oracle |
| a joined copy is not renewed when somebody emits | the random events | oracle |
| a joined copy goes to another start while a run still holds it | the random events | oracle |
| a reader gets the open copy of another start | the random events | oracle |
| an update starts and a joined copy keeps its rows | the random events | oracle |
| a run that does not read a channel keeps its position there | the random events | oracle |
| an update starts and the events of the one before the last stay | the random events | oracle |
| a reader outside the fixed loop gets an event that only a step still waits for | the random events | oracle |
| the host gets an event that only a step still waits for | the random events | oracle |
| an update takes a channel with one event from its list | the random events | oracle |
| the read of the host does not move its position | the random events | oracle |
| a second read of the host in one stretch starts after the first | the random events | oracle |
| an update starts no new stretch of the host | the random events | oracle |
| the end of an update starts no new stretch of the host | the random events | oracle |
| an update ends an event that no step got | the random events | oracle |
| a step gets an event from before the last whole step | the random events | oracle |
| an event from a step counts as from before that step | the random events | oracle |
| a whole step ends no event | the random events | oracle |
| a step that ended does not count when its update throws later | the random events | oracle |
| the events that waited for more than one update stay after a whole step | the random events. Skipped in production, where it only holds memory | oracle |
| an event waits for a step in a world with no system in the fixed loop | the random events | oracle |
| no event waits for a step | the random events | oracle |
| an event from a pause waits for a step | the random events | oracle |
| each update with `dt` 0 moves the start of the pause | the random events | oracle |
| an update with `dt` above 0 does not end the pause | the random events | oracle |
| the end of the pause also keeps the events that rule 6 has ended | the random events | oracle |
| `startup()` throws and drops the events of the phases that ended | the random events | oracle |
| `startup()` throws and keeps the events of the phase that threw | the random events | oracle |
| the end of a startup phase does not save its events | the random events | oracle |
| the end of an `onAdded` hook does not save its events | the random events | oracle |
| the end of `startup()` drops each event | the random events | oracle |
| a system that `runIf` skipped loses the events of that update | the random events | oracle |
| a condition of a set reads the events after its own last look | the random events | oracle |
| a condition of a set reads one time for members with other last runs | the random events | oracle |
| `update()` drops what an `onSet` or an effect emits | the random events | oracle |
| an observer of adds and removes reads with the position of its caller | the random events | oracle |
| an update that throws keeps the events emitted in it | the random events | oracle |
| an update that throws ends the events of the one before | the random events | oracle |
| an update after a throw drops what the host emitted between them | the random events | oracle |
| the host does not get the events in the place of dropped ones | the random events | oracle |
| the host gets again what it read in an update that threw | the random events | oracle |
| a system that throws has had its events | the random events | oracle |
| an observer that throws has had its events | the random events | oracle |
| an observer gets the same events again | the random events | oracle |
| a `transact` that throws drops the events from before the frame | the random events | oracle |
| the events that `transact` puts back are never dropped | the random events | oracle |
| a `transact` that throws leaves the positions of the systems after the frame | the random events | oracle |
| a `transact` that throws leaves the positions of the observers after the frame | the random events | oracle |
| a `transact` that throws leaves the position of the host after the frame | the random events | oracle |
| a `transact` that throws starts a new stretch of the host | the random events | oracle |
| a `transact` that throws leaves the pause of the frame | the random events | oracle |
| a `transact` that throws keeps the steps of the frame | the random events | oracle |
| after a `transact` that throws the update before it is no whole one | the random events | oracle |
| a `transact` that throws forgets which events are gone | the random events. Skipped in production, which gives no warning | oracle |
| a save does not hold that the world is in a pause | the random events | oracle |
| a load leaves the systems at the positions of before | the random events | oracle |
| a load gives each system no previous run | the random events | oracle |
| a reader that never ran counts as one that ran after a load | the random events. Skipped in production, which gives no warning | oracle |
| a reader that ran before each waiting event counts as new after a load | the random events. Skipped in production, which gives no warning | oracle |
| the host gets again what it read before the save | the random events | oracle |
| a host that never read counts as one that read after a load | the random events. Skipped in production, which gives no warning | oracle |
| a second read of the host after a load does not give the same events | the random events | oracle |
| a load takes an update that threw as a whole one | the random events | oracle |
| a load forgets the last whole step | the random events | oracle |
| a load drops the events that only a step still waits for | the random events | oracle |
| a load leaves the events of the world from before it | the random events | oracle |
| a load that drops its events leaves the pause of the world on | the random events | oracle |
| a load that drops its events takes the pause of the save | the random events | oracle |
| a save with no waiting event does not hold its pause | the random events | oracle |
| a load does not move the clock past the events that it brings | the random events | oracle |
| a load gives the events of a save to a world with other systems | the random events | oracle |
| a load gives the events of a save to a world with more systems | the random events | oracle |
| a load gives the events of a save to channels with other fields | the random events | oracle |
| a load gives the events of a save to channels with other names | the random events | oracle |
| a load drops the events of a save with no warning | the random events. Skipped in production, which gives no warning | oracle |
| a load warns about a save that holds no event | the random events. Skipped in production, which gives no warning | oracle |
| a load into a world without the plugin drops the events with no warning | the random events. Skipped in production, which gives no warning | oracle |
| a load gives an observer the position of one with another name | the random events | oracle |
| a load gives an observer a position though the save has another number of them | the random events | oracle |
| a load leaves the observers at the positions of before | the random events | oracle |
| `stateHash` changes with the events that wait | the random events | oracle |
| nothing says that a skipped system lost events | the random events. Skipped in production, which gives no warning | oracle |
| the warning comes again for the same reader and channel | the random events. Skipped in production, which gives no warning | oracle |
| a reader that lost events of a second channel gets no warning | the random events. Skipped in production, which gives no warning | oracle |
| a system that never ran gets the warning | the random events. Skipped in production, which gives no warning | oracle |
| the first read of the host gives the warning | the random events. Skipped in production, which gives no warning | oracle |
| nothing says that the host lost events | the random events. Skipped in production, which gives no warning | oracle |
| the warning does not name the event | the random events. Skipped in production, which gives no warning | oracle |
| no warning for an event that went away before the last step | the random events. Skipped in production, which gives no warning | oracle |
| no warning for an event that the last step ended | the random events. Skipped in production, which gives no warning | oracle |
| a load does not forget which events went away before it | the random events. Skipped in production, which gives no warning | oracle |
| a fixed system gets a warning for an event of a pause | the random events. Skipped in production, which gives no warning | oracle |
| the first run of a system gets no event from before it | the random events | oracle |
| the first run of an observer gets no event from before it | the random events | oracle |
| a short update without a step starts and keeps a pause | the random events | oracle |
| a `transact` that throws puts back the positions and keeps the events of the frame | the random events | oracle |
| the events that only a step waits for stay when the last fixed system goes | the random events | oracle |
| an update after a throw keeps an event that no step can get any more | the random events | oracle |
| a save holds an event that a step has ended | the random events. Skipped in production, where it only holds memory | oracle |
| an emit whose getter throws leaves values in the columns | the random events | oracle |
| a channel takes no event after a getter threw | the random events. Skipped in production, where nothing locks the channel | oracle |
| `register` takes a key that it has already | the random events | oracle |
| `register` takes a field named `length` | the random events | oracle |
| `register` takes a field named `__proto__` | the random events | oracle |
| an emit that leaves out `constructor` or `toString` passes the check | the random events. Skipped in production, where nothing checks it | oracle |
| an instance of a class passes for one with a field `constructor` | the random events. Skipped in production, where nothing checks it | oracle |
| a channel keeps the list of field names of the caller | the random events | oracle |
| an emit with no values on an event with fields passes the check | the random events. Skipped in production, where nothing checks it | oracle |
| the schedule keeps the phase of each system that was removed | the random frames, `swaps` | oracle |
| a pass of the backend does not report the last row of an archetype | the random frames, `handles` | oracle |
| a layout listener that unsubscribes takes the next one with it | the random frames, `listeners` | oracle |
| an observer keeps the lists of its caller | the random frames, `kept`. Skipped in production, where nothing checks it | oracle |
| a kernel that a system brings after the attach is never loaded | the random pools, `bad-kernels` | oracle |
| a copy of a log shares the list of the commands that the simulation queued | the random replays, `copies` | oracle |
| a pushed spawn keeps the entries of its caller | the random replays, `pushes` | oracle |
| the first growth takes more rows than the share of `memory.entities` | the random limits, `tight` | oracle |
| a growth is refused when the share of `memory.entities` does not fit | the random limits, `tight` | oracle |
| a flush of adds grows a column without the share of `memory.entities` | the random limits, `tight` | oracle |
| a parallel system that runs its `fn` reports no row | the random frames, `passes` | oracle |
| a phase does not see that one of its systems is parallel | the random frames, `passes` | oracle |
| a pass reports the rows that its query does not match | the random frames, `passes` | oracle |
| a pass reports the disabled rows | the random frames, `passes` | oracle |
| attach() waits for good for a thread that ended | the random pools, `dead-entries` | oracle |
| no warning says that a worker file does not answer | the random pools, `mute-entries`. Skipped in production, which gives no warning | oracle |
| the first kernel that does not load ends the loading | the random pools, `bad-kernels` | oracle |
| settled() names a kernel whose system is gone | the random pools, `bad-kernels` | oracle |
| a kernel that answers with a promise counts as done | the random pools, `promises` | oracle |
| no warning says that a kernel takes another number of parameters | the random pools, `misfits`. Skipped in production, which gives no warning | oracle |
| a memory region starts where the one before it ends | the random frames, `regions` | oracle |
| a layout listener that ended in the call of another still gets that call | the random frames, `listeners` | oracle |
| the log does not say that the host cleared the queue | the random replays, `clears` | oracle |
| the replay does not clear the queue where the recording did | the random replays, `clears` | oracle |
| the log does not say that the host loaded sparse data | the random replays, `sparse-loads` | oracle |
| the replay goes back and does not call `beforeRewind` | the random replays, `rewinds` | oracle |
| installHostCommands that throws leaves its systems and hooks in the world | the random frames, `seams` | oracle |
| uninstallHostCommands with another world takes the seam out | the random frames, `foreign` | oracle |
| a Solid view shows the value from before the onSet observers | the random frames, `finals` | oracle |
| an onSet observer does not hear of a write that a Solid view published | the random frames, `finals` | oracle |
| a Solid view publishes before the onSet observers are done | the random frames, `finals` | oracle |
| a view that was made in a frame that went back keeps the rows of that frame | the random frames, `undone-views` | oracle |
| ecs.updateField returns the number before the column rounds it | the random frames, `stored` | oracle |
| ctx.updateField returns the number before the column rounds it | the random frames, `stored` | oracle |
| ctx.removeRelation with an undefined target removes every link | the random frames, `links` | oracle |
| relations.remove with an undefined target removes every link | the random frames, `links` | oracle |
| a reader never hears what observers did in its own flush | the random frames, `flush-groups` | oracle |
| the note of a flush in a run stays for the next reader | the random frames, `flush-events` | oracle |
| a reader never gets the events that observers sent in its own flush | the random frames, `flush-events` | oracle |
| a run does not hear what an observer did in a run inside it | the random frames, `flush-rows` | oracle |
| a reader object from before a flush shows the events of that flush | the random events, `flushes` | oracle |
| transact does not put back which events of a flush a reader still gets | the random frames, `flush-events` | oracle |
| a save drops the events of a flush that a reader still gets | the random events, `flush-saves` | oracle |
| the commands of onSet wait for the next update | the random frames, `endings` | oracle |
| the views publish nothing in a world with onSet observers | the random frames, `final-flushes` | oracle |
| an update hides the error of its last flush | the random observers, `mixed` | oracle |
| the commands of onSet land although an onSet observer threw | the random frames, `endings` | oracle |
| `onAdded` runs in each update | the random frames, `hooks` | oracle |
| an `onAdded` that threw never runs again | the random frames, `hooks` | oracle |
| the commands of `onAdded` wait for the end of the phase | the random frames, `hooks` | oracle |
| late hooks run in the order of the plan | the random frames, `hooks` | oracle |
| a frame that goes back does not run its hooks again | the random frames, `hooks` | oracle |
| runEveryNTicks counts updates in the fixed loop | the random frames, `beats` | oracle |
| loopTick stays the number of the last step after the fixed loop | the random frames, `clocks` | oracle |
| a load starts the count of the fixed steps again | the random frames, `clocks` | oracle |
| transact does not put the count of the fixed steps back | the random frames, `clocks` | oracle |
| a new fixedTimestep keeps the seconds that wait and not the part of a step | the random steppers, `sizes` | oracle |
| the error of a set against its own member does not name the set | the random frames, `circles` | oracle |
| a combined condition loses the relations that its parts read | the random frames, `gates`. Skipped in production, where nothing checks it | oracle |
| a system gets the slot of one that was removed in the same frame | the random frames, `swaps` | oracle |
| a system that replaces itself takes a new slot each time | the random frames, `swaps` | oracle |
| a flush in an observer throws the error of the dispatch around it | the random frames, `faults` | oracle |
| a flush in an observer drops the error of the dispatch around it | the random frames, `faults` | oracle |
| yieldExisting calls for an entity that the callback before it ended | the random frames, `yields` | oracle |
| onSet reports an archetype that has no enabled entity | the random frames, `empties` | oracle |
| the ticks of a sparse component wrap at 2^32 | the random frames, `brinks` | oracle |
| the ticks of a sparse component wrap at 2^32 once its store grew | the random frames, `brinks` | oracle |
| the row ticks of a component wrap at 2^32 once the archetype grew | the random frames, `brinks` | oracle |
| batchAddComponent in a walk is not refused | the random frames, `walks`. Skipped in production, where nothing checks it | oracle |
| batchRemoveComponent in a walk is not refused | the random frames, `walks`. Skipped in production, where nothing checks it | oracle |
| a despawn of a walked entity is not refused | the random frames, `walks`. Skipped in production, where nothing checks it | oracle |
| a flush of despawns in a walk is not refused | the random frames, `walks`. Skipped in production, where nothing checks it | oracle |
| a member can leave the sparse component of a walk | the random frames, `walks`. Skipped in production, where nothing checks it | oracle |
| a walk whose callback throws counts as one that still runs | the random frames, `walks`. Skipped in production, where nothing checks it | oracle |
| a hierarchy refuses a change of the entity that it gives | the random frames, `walks`. Skipped in production, where nothing checks it | oracle |
| a hierarchy leaves out an entity that its callback despawned | the random frames, `walks` | oracle |
| `forEachRelatedTo` refuses a change of the entity that it gives | the random frames, `walks`. Skipped in production, where nothing checks it | oracle |
| `forEachRelatedTo` gives the id of a dead source when a new entity has its slot | the random frames, `walks` | oracle |
| `forEachRelatedTo` gives a source that left the query before its turn | the random frames, `walks` | oracle |
| a reader never hears of the command of another system that its own flush landed | the random frames, `flush-groups` | oracle |
| a system keeps the lists inside its `transitions`, and the caller changes them | the random frames, `kept`. Skipped in production, where nothing checks it | oracle |
| after a flush inside a flush, the reader object of the outer run shows events that its next run gets again | the random events, `yields` | oracle |
| a refused despawn in a loop over archetypes ends the entities before the walked one | the random frames, `walks`. Skipped in production, where nothing checks it | oracle |
| a flush of a run never counts the commands of others that it lands | the random frames, `flush-rows` | oracle |
| a command of a Solid effect counts as one of the simulation, in a world with observers | the random replays, `effects` | oracle |
| two phases that wait for each other are ordered in some way | the random frames, `order` | oracle |
| a refused `addPhase` leaves its phase in the loop | the random frames, `order` | oracle |
| a phase that another one waits for goes in front of every phase | the random frames, `order` | oracle |
| the phases run in the order in which they become free, so a new one moves others | the random frames, `order` | oracle |
| a store that moves tells a compiled module 0 rows for each archetype until the next change | the random limits, `moved` | oracle |
| a field that the caller leaves out gets the member that every object has under its name | the random entities, `names` | oracle |
| the copy of the values is a plain object, so a field `__proto__` is lost | the random entities, `names` | oracle |
| a template takes the member that every object has for a field that the caller leaves out | the random entities, `names` | oracle |
| a sparse cursor that never moved reads and writes the first slot | the random surface | oracle |
| a restore makes room for the free slots before it knows that the save holds them | the random surface | oracle |
| a restore makes room for the archetypes before it knows that the save holds them | the random surface | oracle |
| a restore reads the name of a plugin store without its byte order mark | the random surface | oracle |
| a world refuses its own save when the name of a plugin store has half of a surrogate pair | the random surface | oracle |
| a restore reads the names of events, systems and observers without their byte order mark | the random events, `saves` | oracle |
| a world loses the events of its own save when a name has half of a surrogate pair | the random events, `saves` | oracle |
| a projection that throws stops the other rows and views | the random views, `throws` | oracle |
| a row whose projection threw keeps its old value until the next write | the random views, `throws` | oracle |
| a view whose first projection threw stays installed | the random views, `throws` | oracle |
| the error of a projection never comes out | the random views, `throws` | oracle |

### The build that the battery uses

The battery uses a development build by default. The guards of that build give more
mechanisms a chance to fire. The released package is a production build, so
`node bench/net-oracle/mutants.mjs --prod` runs the same battery against `__DEV__ = false`. Each run
prints how many mutants an oracle layer caught, how many an engine error caught, and each one that
escaped. No mutant may escape in either build.

`--only=id[,id]` runs the named mutants and no others. Use it while you write one. A gate runs the
whole list, because a run that names a subset says nothing about the rest.

The runner remembers which case caught each mutant, in `bench/.out/mutants/`. The next run tries that
case first, and the other cases follow if it doesn't catch the mutant. Delete the two `caught` files to
start without that order.

`--check` runs no case. It says which mutants no longer match the engine, for example after a change of
the code that they break.

`--from=DIR` reads the engine from another directory with a `src/`. Use it when the battery needs a
fix that this tree does not have, because the program stops if the engine without a mutant fails.

The two builds agree on the mechanism for each mutant that both run. So the choice of the default
costs no coverage. An engine error finds some of them, and they come from these places:

- the growth path of the row plane
- the sparse store, where the relations share the store class and throw first
- the store base, where a view that drops the base reads the header of another region.
  The check on the order of the descriptors fires before a layer looks
- the fixed buffer, where the allocator refuses the grow itself
- the domain access check, in a development build only, where the check refuses the read
- an archetype that takes its id before the store has room, where the next call finds no archetype
- an allocator that goes one byte past its limit, where the buffer itself refuses to grow
- an entity slot that goes on after its last generation, where the next spawn or despawn fails

Read those rows as "this bug is fatal", and not as "the oracle finds this bug". Unit tests
(`archetype_row_plane.test.ts` and `sparse_id_indexed.test.ts`) hold the first two paths instead.

Some mutants carry `devOnly`, and a production build skips them. Each one names a guard that a
production build does not run:

- `assertTemplate`, and the array shape of a template
- the refusal of a dense reader on a query that carries an archetype term
- the same refusal for a sparse term
- the surface guard of a plugin
- the access check on a domain

There the flag is false, so the branch and the mutation are both inert. A skip is the honest
result, and an escape would be a false report.

The mutants on the growth path **escaped** the first set of mutants. A small net does not
use more than the prepared capacity of its archetype. Therefore the set now includes `erase:14` and a
case for growth. This result also shows most clearly why the floors for non-vacuity are a part of the
harness. They are not an addition of no value. `erase:14` alone still catches these mutants.
Each other mutant fails on `erase:8`.

A mutant is a patch of text against the bundle that the build makes. Therefore **a change to the
mechanism of a mutant makes that mutant invalid, and gives no message**. `mutants.mjs` prevents this
condition. If a pattern does not match one time exactly, `mutants.mjs` reports the mutant as out of
date. It counts the mutant as an escape. It does not skip the mutant.

There is a second way for a mutant to go stale, and one mutant in this set found it. The first
version of `changed-tick-not-set-by-mut` removed the line that sets the change tick from `ctx.ref`.
Its pattern matched exactly one time, so `mutants.mjs` accepted it. The mutant escaped, because
the harness wrote `Age` through `forEachChunk` alone. No case reached `ctx.ref`. **A pattern that
matches is not the same as a pattern that names code the harness runs.** The mutant now names
`columnGroupMut`, which is the path behind `cols.mut`.

The probe for the cursors and the refs closes that gap. The mutant `changed-tick-not-set-by-ref` now
holds the `ctx.ref` line, and the probe catches it.

There is a third way. The rewrite of the row plane and of the accessors changed the text that
some mutants named. So they went stale at one time. They are the swap-remove fill and the `ctx.ref`
stamp. The battery reported them as out of date, which is the behaviour that the paragraph above
asks for. They now name the new code. The fourth way is a path that no case reaches. The first form
of the `f32` mutant escaped on a float case that had the column. The initial net went through
`spawnMany` alone. That path fills each column through the true view. The single `spawn` is the
path that copies the bits of the template. `load()` now spawns half of each group one at a time. So
both paths store the constants of `Mix`. The mutant fails at the first comparison. That mutant then
found the same fault in the first version of the probe. The probe read `changed()` on the first tick
of the world. There the baseline of the reader is the start of the run. The query reports each
archetype, whatever the write path does. The probe now uses three quiet ticks to make the baseline
current. It reads the result of one write after that.

## Two results that this file records

**A `compact()` call does not survive a snapshot and a restore.** The reverse index is *derived*. So
`restore` builds it again from the **forward** links that survive. Under `"orphan"`, those links
still carry the dangling dead handles, by design. Each key of a dead target that an earlier
`compact()` reclaimed therefore returns after a restore.

`relation.ts` documents that behavior, and the behavior is correct. We record it here for one
reason. It is the kind of interaction that a model gets wrong. A person builds that model from the
documentation alone. `RefProv.noteRestored()` is where the harness accounts for it.

**No default reader reports an archetype whose rows are all disabled.** A default `changed()` query
keeps the archetypes with one or more enabled rows, and an `onSet` observer with the granularity of
an archetype skips the others. `driver.changeCheck` keeps two expected sets for that reason, and it
checks the `includeDisabled().changed(Touch)` arm against the larger one.

## The generators

| `--net=` | What it is | The answer |
| --- | --- | --- |
| `erase:D` | an eraser aimed at a binary `CON` tree of depth `D` | a **closed form**: `2^(D+1)` rewrites, 2 agents, and 0 loops |
| `dup:D` | a duplicator aimed at a tree of depth `D`, with one copy erased | pressure from growth. The reference is the oracle |
| `random:seed,nCon,nDup,nEra` | a random perfect matching over a random mixture of agents | the reduction has no known end. The behaviour is open |

Random nets are the only generator that makes `CON~CON` and `DUP~DUP` pairs. They are also the only
source of growth with no limit, because some seeds give more than 800,000 live agents.

## Known gaps

The harness does **not** cover the items below. This document states them, so that no person gives
more meaning to a successful run than it has:

- **Two threads at a random speed.** The random pools place each call at a moment that the host can
  see, and hold a kernel at a chosen row. They do not try each order of the steps inside two workers.
- **Memory that grows during a pass.** The random limits add pages between the calls and inside a
  frame, on the thread of the host. A kernel that calls `memory.grow` on its own thread has no cover.
- **A pool in a browser or in Bun.** The random pools use the threads of Node. The browser matrix
  holds the rest, and the refusal of a host that cannot block has no random cover.
- **A refused call outside of the entity histories.** The random limits refuse spawns, adds, removes,
  batch calls, flushes, loads and frames in `ecs.transact`. The random frames make refused calls in an
  observer and in `startup()`, but never one that runs out of memory there. A refusal inside the undo
  of `Editor` has no cover.
- **A compute backend on another thread.** The backends here write on the thread of the host. The random
  frames hold that readers get the same with a backend, with a pool and without both. A real backend on
  another thread, and the seam that gives it the memory, have no cover here.
- **A kernel from a real toolchain.** The random pools write their own module. It exports
  `__stack_pointer` and `__heap_base` as a linker does, but it keeps nothing on its stack.
  `parallel_wasm.test.ts` and the browser matrix hold a kernel that does.
- **`storeBaseAbove`.** The helper that reads `__heap_base` has no cover here.
- **The SAB command ring.** `installHostCommandSeam` takes a `ring` option.
  `HostCommandDispatcher` with the `ring_*_codec` factories decodes 15-byte slots from another
  thread into the same `applyHostCommand`. The random replays write to the ring from the host. A
  producer on a second thread stays with the unit tests.
- **An update inside an update, through `FrameStepper`.** The random steppers never call `step()` from
  a system of the same world.
- **State that `stateHash` leaves out on purpose.** Events that wait, resources, and the part of a fixed
  step that is left aren't in it. A replay sees a difference there only when a later update uses it.
- **`fieldHandle`**, at `plugins/editor`. The histories cover the undo of `Editor`, and that
  `pendingField` ends with the frame of the edit, for a channel that reads the world.
  They do not write to the world between an edit and its undo, or roll back a frame that holds an
  edit. `undo_restores.test.ts` holds those.
- **A resource that holds a value with a deep shape.** The resources here hold a number or a small
  record. A resource is out of `stateHash` and out of the snapshot. So its value is opaque to the
  engine. The layer that a model could check is the lifecycle. `surface.mjs` checks that.
- **A ref or a cursor that the caller keeps.** The random entity histories make each view inside the
  call that reads it.
- **Two `ECS` instances that change at one time.** The random queries walk one world inside a walk of
  another, and change neither. `multi_world_isolation.test.ts` holds the rest.
- **`regionOffset` and `regionHandle`.** These belong to
  the seam for a compute backend, with `attachBackend` above.
- **`SabUnavailableError`.** The error needs an environment with no `SharedArrayBuffer`. The arm for
  the `SharedArrayBuffer` runs in an environment that has one.
- **`removeSystem` in the simulation.** The schedule of the net is fixed after `startup()`. The random
  systems remove systems inside a frame, but with no pool. The random pools remove parallel systems, also
  while the pool loads their kernels, but never inside a frame.
- **`StoreRestoreError` through the root entry.** The guard of the ECS reads the same dense bytes,
  and it runs first. That order keeps a refused restore non-mutating. Therefore damage in
  the dense section gives `ECSRestoreError`. The probe for the restore of the whole world pins
  that order. The dense error class itself belongs to `restoreColumnStore`, which the root entry
  does not reach. The unit tests hold it.
- **`ctx.removeResource`.** The simulation registers each resource one time, and a run that removed
  one would stop the gate that reads it.
- **Two sets of query terms with one hash.** The query cache compares the masks after the hash, and no
  case here finds two sets that share one.
- **The checkpoints inside a tick, in a production build.** `setTrace` keeps an empty body there,
  so the sink of `world.mjs` never fires. The fingerprint at the end of each tick runs in both
  builds, and layer 2 runs in both builds. A fault that a production build alone shows gets the
  tick, and not the phase.

This list included more gaps before an earlier pass. The layers above closed them:

- the `onDisable` and `onEnable` observers
- the `onSet` observers
- the `changed()` queries
- `hierarchy()` past depth 1 with `maxDepth`
- a dead key in the reverse index of a port relation
- the float columns with the world profile that has no determinism
- the sparse components with the events and the resources and the host write path
- the `SharedArrayBuffer` profile

A later pass closed more: `relations.remove`, the family of the cursors and the refs, the
immediate toggle from the host, and `entityIdAtRow`. The same pass made a row that is both `Fresh`
and disabled reachable. Before that change, no run reached that state, and the rule about it had no
test.

A later pass closed the 0.6.0 features that the layers above now hold:

- the archetype terms, with `where` and the free combinators
- the open phase set, through two phases of the harness
- the row grain, with `trackRows`, `ticksRead` and `since`
- the sparse row grain, with `ctx.sparseChanged`
- `memory.storeBase`, a declared byte ceiling with its refusal, and `fixedSabAllocator`
- one system of the net across a pool of workers

A later pass closed these, through the random limits and the random pools:

- a worker that misses its join, in `ecs.update` and in `ecs.transact`
- a compiled kernel, and the stack region of each worker
- a `WebAssembly.Memory` as the backing, with the default store base and with a given one
- a refused growth on each backing, and the calls after it
- `attach`, `detach` and `dispose` calls that overlap
- a small limit together with a pool
- a store that moves as a whole in the middle of a flush
- a parallel system that is removed while its kernel loads

A later pass closed these, through the random replays, steppers, primitives, views and hashes:

- the log of a session, and its replay
- `FrameStepper`, with its frames and the size of its steps
- `SparseSet`, `SparseMap`, `BitSet`, the growable arrays, the heap and `topologicalSort` alone
- `solid.singleton`, `solid.fields`, the `eq` option, and views that end with their owner
- the memory that a channel keeps for events that are gone
- event reads in the calls of `yieldExisting`
- two states with one `stateHash`: other ids, other free slots, and values that differ in the top bit

A later pass closed these, through the random frames, and through new families of the other layers:

- readers that flush in the middle of their run, for changes, for events and in a run condition
- commands that `onSet` queues, and what a save, a view and the next update see of them
- walks whose callback changes the world, and layout listeners that unsubscribe in their own call
- `onAdded` of late systems, `runEveryNTicks` in the fixed loop, and the order of the phases
- a set that has a constraint with one of its own members
- each list that a system or an observer takes from its caller
- the value that `updateField` returns
- the row counts that a compiled module reads
- parallel systems with a pool and without one, and workers whose file never answers
- `queue.clear()` and `restoreSparse` in a recording
- fields with the name of a member that every object has
- a world for a number of entities under a tight limit

The 0.6.0 pass put more into `surface.mjs`:

- the refusal of a value that is not a template
- the dense-path refusals of a query
- the plugin host, with its faults
- the faults of the phase set
- the write seam at a phase the caller added
- the category of `ECSRestoreError`

An earlier pass closed more. Some went into the simulation, because the net gives each one an
exact model. They are:

- `andRelation` and `notRelation`, through the arity of the ports
- `optional`, through the agents that have no `Age` yet
- `singleEntity`, through the one ROOT
- `firstEntity`, through the idle tail
- `some`
- the pair `ctx.getResource` and `ctx.hasResource`

These went into the simulation with a model of their own: `ctx.markChanged`, and the pair
`ctx.removeRelation` and `ctx.hasRelation` over a `Produced` set.

The last ones went into `surface.mjs`. A net that must keep its meaning cannot hold them. They are
the refusal of a damaged snapshot, and the immediate component writes of the host, which call no
observer.

The combined snapshot of a world is not a gap. An early reading of this file said that it was.
`snapshots.capture()` holds three sections: the dense columns, the sparse stores with the relations,
and the host bookkeeping. `snapshots.restore()` mounts all three. Therefore layer 8 covers that
path. `captureSparse` and `restoreSparse` are the second, smaller path for the sparse half alone,
and layer 8 covers that also.

An earlier reading of this file said that layer 8 covered `ECS_SNAPSHOT_VERSION` and the checks that
fail closed. That was too strong. Layer 8 does a round trip that must succeed. So it never gives
`restore` bytes that it must refuse. It never reads the version word. The probe for the restore
of the whole world holds that half now.

## The relation to `bench/fuzz.mjs`

`fuzz.mjs` does random structural operations *from the host*, against a `Map` model. It is an
addition to this harness, and not a repetition of it. It cannot reach the mechanisms that
this harness covers:

- Each operation in `fuzz.mjs` is **immediate**. But a structural observer runs only for a deferred
  operation in the schedule. Therefore `fuzz.mjs` gives no coverage of the observers.
- It uses no relation.
- It runs no system. Therefore it uses no `ctx.commands`. It has no sequence of a flush, and it
  makes no structural change during an iteration.
- A random operation has no *semantic* invariant to break. Therefore `fuzz.mjs` finds damage to the
  storage, but it does not find an incorrect result from the simulation.

## The files

| File | Role |
| --- | --- |
| `spec.mjs` | the types of agent, the rule table, and the rewrite algorithm, **both sides share it** |
| `ref.mjs` | the reference net: flat typed arrays, a free list, an incremental index of the active pairs, and the model for `Touch`, the quarantine and the archetype signature |
| `prov.mjs` | the reference model for the provenance layer (epochs, records, the cascade, the chain, and the orphan keys) |
| `world.mjs` | the net and the provenance layer, in the ECS, the implementation under test |
| `mirror.mjs` | the `Mix` component: the schema of each arm, the model of the mirrors as a function of `Touch.seq`, and the constants that the template gives |
| `fingerprint.mjs` | the fingerprint of the agents: one scan of the reference, one scan of the ECS, and the word for one agent that both scans use |
| `nets.mjs` | the generators, and validation of a `NetSpec` |
| `driver.mjs` | the oracles: lockstep, comparison, the change detection, the marks, the quarantine, the events, the sparse set, the verbs of a query, confluence, the snapshot, compact, the idle tail, and the floors for pressure |
| `kernels.mjs` | the kernel bodies of the workers arm. A worker loads it by URL, and the system body imports it, so one source serves both paths |
| `worker-entry.mjs` | the worker entry of the oracle. It starts the loop from the bundle the host loaded, so a mutant reaches the worker half of the pool |
| `surface.mjs` | the probes for the parts of the API that the simulation cannot reach, with a floor on the count of the assertions of each one |
| `histories.mjs` | the random histories: a load into a later world, a frame that throws, and an undo |
| `query_model.mjs` | the model of the random queries, their generators, and their text form. It imports nothing from the engine |
| `queries.mjs` | the random queries: the reads, the families, the smaller case, and the floors |
| `entity_model.mjs` | the model of the random entity histories, their generator, and their text form. It imports nothing from the engine |
| `entities.mjs` | the random entity histories: the three paths, the comparison, the families, the smaller case, and the floors |
| `change_model.mjs` | the model of the random changes, their generator, and their text form. It imports nothing from the engine |
| `change_world.mjs` | one world of the random changes: the writers, the readers, and the comparison with the model |
| `changes.mjs` | the random changes: the families, the smaller case, and the floors |
| `backings.mjs` | every place where a caller can put a world, with its limit, and the bytes that the world must leave alone |
| `limits.mjs` | the random limits: the world with too little memory, the model of a refused flush, the families, and the floors |
| `moving.mjs` | makes a store move as a whole: it fills the archetype table, uses up the entity slots, and counts the moves |
| `threads.mjs` | the threads of a pool as facts, the time limits, and the thread that ends a blocked host |
| `late_kernels.mjs` | the `js` kernels of the random pools, with the words in shared memory that hold them |
| `slow_kernels.mjs` | `js` kernels that load only when the host opens their gate |
| `held_entry.mjs` | the entry of a worker that stops before a chosen read of the store |
| `wasm_kernel.mjs` | the same kernels as a compiled module, which it writes byte by byte |
| `pools.mjs` | the random pools: the model of the lifecycle, the late kernels, the families, the smaller case, and the floors |
| `layer.mjs` | what the random systems, observers and events share: the run of a family, the smaller case, the floors, and the text of a failure |
| `systems.mjs` | the random systems: the two worlds of `lives`, the families, and the smaller case |
| `system_model.mjs` | the model of the other random systems, and their generator. It imports nothing from the engine |
| `placed.mjs` | a config whose members are own properties, getters, or members of a class or its base |
| `system_world.mjs` | one world of the random systems, beside its model, and the names of the floors |
| `observer_model.mjs` | the model of the random observers, and their generator. It imports nothing from the engine |
| `observers.mjs` | the random observers: the world, the comparison of each call, the families, the smaller case, and the floors |
| `event_model.mjs` | the model of the random events, and their generator. It imports nothing from the engine |
| `event_reference.mjs` | the rule of the events in plain code, and the rules that it can break on purpose |
| `events.mjs` | the random events: the world, the comparison of each read, the families, the smaller case, and the floors |
| `replays.mjs` | the random replays: the session, the log, the replay, the families, and the floors |
| `replay_world.mjs` | one world of the random replays, with its own notes and its own dump of the state |
| `hashes.mjs` | the random hashes: the two worlds, their states, the families, and the floors |
| `steppers.mjs` | the random steppers: the source of frames, the model, the families, and the floors |
| `stepper_reference.mjs` | the rules of the stepper in plain code, to test the model |
| `primitives.mjs` | the random primitives: the programs, the models, the families, and the floors |
| `primitive_reference.mjs` | the rules of the primitives in plain code, to test the models |
| `views.mjs` | the random views: their owners, their ends, the families, and the floors |
| `frames.mjs` | the random frames: the list of their families, and the run |
| `flushes.mjs` | readers that flush in the middle of their run |
| `endings.mjs` | what observers do at the end of an update, beside Solid views |
| `watchers.mjs` | observers beside observers that throw, end entities or come late |
| `walks.mjs` | walks whose callback changes the world, and layout listeners |
| `schedules.mjs` | hooks, clocks, sets, conditions and systems that replace themselves |
| `values.mjs` | results of `updateField`, removals of links, the host seam, and memory regions |
| `saves.mjs` | the bytes of a save of version 5, and the world that it belongs to |
| `passes.mjs` | parallel systems and backends, with the same world for a pool |
| `crews.mjs` | pools with a bad kernel, a bad worker file, or the worlds of `passes` |
| `logs.mjs` | calls around a command log: `clear`, `restoreSparse`, loads, copies and pushes |
| `odd_kernels.mjs` | kernels that a caller can write by mistake |
| `dead_entry.mjs`, `mute_entry.mjs`, `slow_entry.mjs` | worker files whose thread ends, stays silent, or answers late |
| `guard.mjs` | ends a call that doesn't return, and reports it as a failure of its seed |
| `solid.mjs` | loads the Solid plugin with the browser build of `solid-js`, because the Node build runs no effect |
| `run.mjs` | the CLI: the selected suite, `--soak`, and one case |
| `mutants.mjs` | injection of a bug, it proves that the oracle fails when it must. Its battery holds one case for the probes of the API surface, and one for each random layer. |
| `oracle.test.mjs` | the same layers against the live TypeScript sources, through vitest |
| `vitest.config.ts` | the configuration that makes `oracle.test.mjs` reachable. The root configuration keeps `bench/` out of `pnpm test`. |

Both sides share `spec.mjs`, and this is intentional. The item under test is the *storage* of a net
in the ECS. It is not our ability to write the rules of an interaction net two times. Examine the
alternative, where each side calculates the connections itself. A difference between the two sets of
rules then looks like a bug in the ECS. A bug in the ECS can also stay hidden behind a bug in the
rules that has the opposite effect. `ref.assertConsistent()` makes an independent check of the
shared specification. That check finds the one failure that an oracle with two implementations
cannot find in a different way.

## How to debug a divergence

```
# exact attribution: one rewrite for each tick, and verify each tick
node bench/net-oracle/run.mjs --net=<case> --seed=<n> --batch=1 --verify=1
```

`--batch=1` puts one rewrite in each flush. So the tick number that the harness reports *is* the
rewrite number. A failure names the agent, the port, and the values on both sides.

Two options make a layer absent. Each one is useful when you want to know which layer sees a
fault first:

```
node bench/net-oracle/run.mjs --net=<case> --verify=1    # compare at each tick
node bench/net-oracle/run.mjs --net=<case> --prov=0      # no provenance layer
node bench/net-oracle/run.mjs --net=<case> --snap=0      # no snapshot round trip
node bench/net-oracle/run.mjs --net=<case> --float       # the arm with no determinism
node bench/net-oracle/run.mjs --net=<case> --sab         # the SharedArrayBuffer arm
node bench/net-oracle/run.mjs --net=<case> --fp=0        # no fingerprint
node bench/net-oracle/run.mjs --net=<case> --phase=0     # no checkpoint inside a tick
```

The fingerprint runs at each tick by default, and in a development build its three checkpoints run
inside each tick. Therefore the first report of a divergence names the tick and the phase, before
`--batch=1` narrows it to the rewrite. `--fp=N` and `--phase=N` give each one a cadence. A case with
hundreds of thousands of agents needs that cadence for the checkpoints. Each checkpoint is a scan of
each agent. `--stress` holds cases of that size, and it gives its checkpoints a cadence of their own.

One note about `--steps` with `--soak`. That option caps every case of the soak. Each case of
the soak takes a snapshot on a cadence of hundreds of ticks. Therefore a soak that you cut short
reaches few ticks and few snapshots. The floor for the count of the snapshots then reports that
the run applied too little pressure. That report is correct: a short run of the soak is a run with
little pressure. Give the soak its own step budgets, or read the report as the note that it is.
