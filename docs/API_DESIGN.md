# API design

These rules cover every function a user or a plugin author can call. Code that only the engine calls puts speed first.

## Who it is for

- Written for people, with support for AI agents. Never the other way around.

## Good code

The API leads you to write good code. Good code is safe, fast and precise.

- The normal way to write something is the safe and fast way. You don't need to know a trick.
- When two rules conflict, the higher one wins:
  1. **Safe:** it is hard to write a bug, and mistakes are caught early.
  2. **Fast:** it does no wasted work.
  3. **Small:** fewer functions, and less to write.
  4. **Familiar:** it looks like code you have seen before.
- Fast code can also be easy to read. Look for the design that is both before you give one up.
- No magic. A call never does important work that its name or docs don't mention.
- A helper is welcome when it is as safe and as fast as writing the code by hand.
- If no such helper is possible, you write the precise version yourself, and the API makes it hard to get wrong.
- Loops over many entities (the things in your game) use the fast way by default.

## One engine, two APIs

- The engine has a small, strong core with good defaults. Every other feature is a plugin.
- The **public API** is for building things with the engine, such as a game.
- The **plugin API** is for adding new features to the engine.
- The public API hides how the engine works inside, but never what a call does or costs. The plugin API opens the inside on purpose.
- Building a game never requires the plugin API.
- Our own plugins use the same plugin API as everyone else's.
- Using a plugin feels the same as using the engine itself.
- A plugin can add new functions. It can't change what existing ones do.
- If two plugins add the same name, the engine refuses to start and names both.
- If you use a plugin you haven't installed, the error names the plugin to install.

## Simple and complex calls

- A simple call does what you expect from reading it: `add(player, Health)` gives the player health.
- A complex call does one job. It accepts only valid input, always returns the same kind of result, and never fails silently.
- The more a call asks you to decide, the more there is to write.
- Never make a call longer than its decisions need.

## Arguments

- A complex call takes one object with named keys, not a long list of arguments.
- Objects with the same purpose name their keys the same way.
- Once you have read one settings object, you can read them all.

## Results

- A simple call returns what you would guess.
- A call returns one thing. If that thing has several parts, each part has a name.
- "Nothing found" is `null`. It means the engine looked, and there is nothing there.
- The engine never returns `undefined` as an answer. `undefined` only means that you left a setting out.

## Originals and copies

JavaScript passes objects by reference, so changing an object you received can change the engine's own data.

- If changing it is safe, you get the original.
- If changing it would break something, you get a copy, or an original that you can't change.
- Once you give the engine an object, the engine owns it. Don't keep using your own reference to it.
- Not decided: how long an original stays valid. Tests will answer this.

## Timing

A *system* is a function you write and the engine runs for you, usually every frame. Systems run in groups.

- You don't need `await`, except for work that JavaScript itself makes async, such as starting threads.
- Outside a system, every change happens immediately, like normal TypeScript.
- Inside a system, changing a value happens immediately: setting a player's health to 50.
- Inside a system, creating, deleting, adding or removing waits until the current group of systems has finished.
- The wait keeps things from appearing or vanishing while your code is looping over them.
- If a call inside a system doesn't follow this, its name says so.

## Errors

There are two kinds of failure:

- **A mistake in the code**, such as using a deleted player. It should never happen, so the engine throws.
- **A failure that can happen in correct code**, such as a damaged save file. The call returns the error, and TypeScript makes you check for it before you can use the value:

```ts
const result = loadSave(file);
if (!result.ok) return showMessage(result.error);
start(result.value);
```

If the only thing that can go wrong is "nothing found", the call returns `null` instead.

- TypeScript or development mode catches every mistake in your code.
- Production skips those checks for speed.
- Data from outside your code, such as save files and network messages, is always checked, even in production.
- Every error has three parts:
  1. **Name:** a unique name you can look up, like a word in a dictionary.
  2. **Details:** where it failed, the stack trace, and the values needed to make it happen again.
  3. **Fix:** what the error means and how to solve it.

## One product

- Complex calls are built from the simple ones.
- Objects the engine gives you have the same functions you already know.
- Those objects hold everything you need for the job, so you don't have to search for imports.
- The same name gives the same result everywhere. Only the timing can differ, as described in [Timing](#timing).

## AI agents

- The tests are the documentation for agents.
- Each test shows one thing the engine does, and proves it.
- Markdown for agents only explains how to find and read the tests.

## Judgment

- A function has the name a new user would guess.
- One function does one job, so you can learn it without learning another.
- If you leave a setting out, you get the safe choice.
- If a call is slow, its name or docs say so.
- If users can see a behavior, someone will depend on it, even if we never promised it.
- When in doubt, leave it out. Adding later is easy, and removing is not.
- Write the code a user would write first, then design the API to fit it.
