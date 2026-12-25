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
     one of those agents. It may report more: a row that moves into an archetype also makes its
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
- The value that `updateField` returns (RES-5).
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
| `workers` | passes of a worker pool | - |
| `solid` | Solid views at both grains | - |
| `effects` | Solid effects and `onSet` observers that write what a view shows | SAFE-69 |
| `early`, `early-views` | host writes after an observer or a view is made, and before the next update | SAFE-69, and a write that is lost |
| `mixed` | all of them, except the views, the passes and the early writes | all of them |
| `loops` | a flush in a column loop, before the loop takes its columns | SAFE-122 |

- **The model:** `change_model.mjs` imports nothing from the engine. It keeps when each component of
  each entity last changed and why, and when each reader last looked.
- **The grains:** an answer about entities is exact in both directions. An archetype may be reported
  only when a call since the last look stamped it, and the model names each such call.
- **The clocks:** a system, a condition, a member of a set, an observer and the host each have one.
  A frame that throws, `ecs.transact` and a load move them as the docs say.
- **The empty systems:** some worlds have systems that do nothing. They must never change an answer.
- **The order:** the Solid plugin installs before or after `observers`.
- **Options:** `--family`, `--seed` and `--soak` work as they do for the random queries.
  `--changes=0` leaves the layer out of the suite.
- **Floors:** a family fails if its cases never met the state that it is for.

The layer leaves out what an open finding of `docs/API_AUDIT.md` already describes, and what the docs
do not decide:

- `changed()` on a tag (SAFE-35).
- An archetype with disabled entities alone after a despawn. A default query can still visit it, with
  an `entityCount` of 0. The layer skips such a visit.
- The row ticks of a component that left an entity and came back. Both answers pass. An `onSet`
  observer must report the write from before.
- A Solid view may publish the same value again after a load or a rollback.
- The batch calls on disabled entities (SAFE-95).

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

The battery holds one case for the probes of the API surface, and that case is last. Each case
before it names a `--net=` or `--memory`, and neither one calls `surface.mjs`. Therefore the battery
could not reach a probe before this case existed. No probe had evidence that it catches a
fault. The battery also holds one case on the float arm. `Mix.mf32` and `Mix.bf32` exist in
that arm alone. A fault in the `f32` path of the row plane has no other case that can show it.

The `memory` case and the `workers` case are there for the same reason. Each `--net=` case runs at
a store base of 0, under the default ceiling, and on one thread. A reader that dropped the base is
inert there. So is a refusal that named no world, and so is a fault in the host half of the pool.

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
| an event channel keeps its rows past the end of the update | the count of the rows against the count of the rewrites | oracle |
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
| a cycle in the phases throws the `TypeError` of the sort | the same probe | oracle |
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
| an event that a rollback returned stays for the next frame as well | the same check | oracle |
| a kernel that throws in a worker does not fail the frame | the check that the caller gets the error | oracle |
| a rollback leaves the high-water mark of the entity indices | `stateHash` at the end, against the run with no fault | oracle |
| a rollback leaves the columns at the size that the failed frame gave them | the arm with a byte cap, where a later tick no longer fits | oracle |
| a store that gave memory back places the next column at the end of the buffer | the same arm, on the growable shared buffer | oracle |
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

### The build that the battery uses

The battery uses a development build by default. The guards of that build give more
mechanisms a chance to fire. The released package is a production build, so
`node bench/net-oracle/mutants.mjs --prod` runs the same battery against `__DEV__ = false`. Each run
prints how many mutants an oracle layer caught, how many an engine error caught, and each one that
escaped. No mutant may escape in either build.

`--only=id[,id]` runs the named mutants and no others. Use it while you write one. A gate runs the
whole list, because a run that names a subset says nothing about the rest.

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

**A default `changed()` query cannot report an archetype whose rows are all disabled.** A default
query keeps the archetypes with one or more enabled rows, so an all-disabled archetype is empty for
it. The `onSet` observer with the granularity of an archetype takes a different path. It visits each
archetype with one or more rows. So it does report that archetype. Both are correct, and the
difference is not obvious from the documentation. `driver.changeCheck` keeps two expected sets for
that reason, and it checks the `includeDisabled().changed(Touch)` arm against the larger one.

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

- **A worker that dies during a transacted tick.** The kernel fault here throws, and the worker
  reports it. A worker that never answers takes the `joinTimeoutMs` path, which
  `parallel_timeout.test.ts` holds.
- **A compute backend.** `attachBackend` and `backendHandle` route a system to a `ComputeBackend`
  instead of its TypeScript body. The random changes attach a backend that writes the columns on the
  same thread, and hold which changes a pass reports. A real backend on another thread, and the seam
  that gives it the memory, have no cover here.
- **A compiled kernel.** The workers arm runs a `js` kernel. A `wasm` kernel, the shadow stack and
  `stackBytes` are outside this tool. `parallel_wasm.test.ts` and the browser matrix hold them.
- **`wasmMemoryAllocator`.** The memory arms use the growable shared allocator and the fixed one.
  A `WebAssembly.Memory` backing has no cover here.
- **`memory.storeBase` on the wasm backing, and `storeBaseAbove`.** The arm at a store base runs
  over the shared backing. Three things stay outside this tool. They are a `WebAssembly.Memory`
  backing, the default base of one page that it takes, and the helper that reads `__heap_base`.
- **`addPhase` on the `startup` and the `fixed` loops.** The harness adds two phases to the
  `update` loop. The rule that a fixed-loop phase receives the fixed timestep has no cover here. A
  startup-loop phase from `addPhase` has none either.
- **The SAB command ring.** `installHostCommandSeam` takes a `ring` option.
  `HostCommandDispatcher` with the `ring_*_codec` factories decodes 15-byte slots from another
  thread into the same `applyHostCommand`. The harness drives the typed queue, which is the
  in-process transport. The ring needs a producer on a second thread, so it stays with the unit
  tests.
- **The limit on the sub-steps of `FIXED_UPDATE`, and `FrameStepper`.** The random changes run frames
  with more than one fixed step, and hold the change detection of each step. The limit on their
  count and the stepper have no cover here.
- **`solid.singleton`, `solid.fields` and the `eq` option of a Solid view.** The random changes hold
  the keys and the cells of `solid.component`. `solid.test.ts` holds the rest.
- **`fieldHandle`**, at `plugins/editor`. The histories cover the undo of `Editor`, and that
  `pendingField` ends with the frame of the edit, for a channel that reads the world.
  They do not write to the world between an edit and its undo, or roll back a frame that holds an
  edit. `undo_restores.test.ts` holds those.
- **A resource that holds a value with a deep shape.** The resources here hold a number or a small
  record. A resource is out of `stateHash` and out of the snapshot. So its value is opaque to the
  engine. The layer that a model could check is the lifecycle. `surface.mjs` checks that.
- **`configureSet` with an ordering across sets.** `surface.mjs` uses a set with a shared run
  condition, and it does not order one set against another.
- **A ref or a cursor that the caller keeps.** The random entity histories make each view inside the
  call that reads it.
- **Two `ECS` instances that change at one time.** The random queries walk one world inside a walk of
  another, and change neither. `multi_world_isolation.test.ts` holds the rest.
- **`registerTag` and `registerSparseTag`.** A tag that wants a name for the debug output goes
  through `registerComponent({}, { name })`, because `registerTag()` takes no options. Therefore the
  harness uses the second form, and the first form has no cover here.
- **`publishRowCounts`.** The snapshot service publishes the row counts itself.
- **`regionHandles`, `regionOffset`, `regionHandle` and `subscribeLayout`.** These belong to
  the seam for a compute backend, with `attachBackend` above.
- **`SabUnavailableError`.** The error needs an environment with no `SharedArrayBuffer`. The arm for
  the `SharedArrayBuffer` runs in an environment that has one.
- **`removeSystem`.** The schedule is fixed after `startup()`. So the harness never calls it, in the
  middle of a drive or at any other point.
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

The same pass put more into `surface.mjs`:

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
| `solid.mjs` | loads the Solid plugin with the browser build of `solid-js`, because the Node build runs no effect |
| `run.mjs` | the CLI: the selected suite, `--soak`, and one case |
| `mutants.mjs` | injection of a bug, it proves that the oracle fails when it must. Its battery holds one case for the probes of the API surface, and that case is last. |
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
