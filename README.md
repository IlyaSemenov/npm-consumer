# npm-consumer

Test your built npm package in a temporary consumer project, using the tarball that you would publish.
npm-consumer packs your package, and type-checks and runs your fixtures there.

Such a test finds what tests on the sources cannot: a missing export, a type that the declarations of users cannot name, a dependency that only your repository has.

## Install

```sh
npm install --save-dev npm-consumer typescript
```

npm-consumer runs on Node.js 24 or newer and Bun 1.4 or newer, on macOS and Linux.
It works with any test runner, such as `node:test`, `bun:test`, or Vitest, and needs `node`, `npm`, and `tar` in `PATH`.
It is published as ESM only.

Its type definitions require TypeScript 6.0 or newer.

## Usage

Build your package, then create a consumer, which is a temporary project with your fixtures.
Share it between the tests:

```ts
import { afterAll, beforeAll, expect, test } from "bun:test"
import { join } from "node:path"

import { type Consumer, createConsumer } from "npm-consumer"

let consumer: Consumer

beforeAll(async () => {
  consumer = await createConsumer({ fixtures: join(import.meta.dirname, "fixtures") })
}, 60_000)

afterAll(() => consumer?.dispose())

test("emits and checks declarations", () => consumer.checkDeclarations(), 60_000)

test.each(["node", "bun"])("runs on %s", async runtime => {
  const { stdout } = await consumer.run(runtime, ["main.ts"])
  expect(JSON.parse(stdout)).toEqual({ area: 9 })
})
```

The fixtures import your package by its name, as users do:

```ts
// fixtures/area.ts
import { square } from "my-package"

export const area = (side: number) => square(side)
```

```ts
// fixtures/main.ts
import { area } from "./area.ts"

console.log(JSON.stringify({ area: area(3) }))
```

Always dispose of a consumer, which removes the temporary project.
In a single test, `await using` does it at the end:

```ts
await using consumer = await createConsumer({ fixtures })
```

By default, `createConsumer` packs your package from the current directory.
Pass another directory as `package`, such as in a monorepo.
Build your package before calling `createConsumer`: npm-consumer packs it without running its scripts.

## Checking types

`checkDeclarations` emits the declarations of the modules at the root of the fixtures, checks them for installation-specific paths, and type-checks them in a separate TypeScript program.
It fails, for example, when a declaration cannot name a type of your package.

To check how other modules use them, add fixtures in `declaration-consumer/`:

```ts
// fixtures/declaration-consumer/area.ts
import { area } from "../declarations/area.js"

const value: number = area(3)

// @ts-expect-error The side is a number.
area("3")
```

`checkTypes` only type-checks the modules, without emitting declarations.

Both use the `typescript` package that your repository installs.
To check another version, such as the oldest one that you support, install it under an alias, and pass its name:

```sh
npm install --save-dev typescript-6@npm:typescript@6.0.3
```

```ts
test.each(["typescript", "typescript-6"])(
  "emits and checks declarations with %s",
  compiler => consumer.checkDeclarations({ compiler }),
  60_000,
)
```

The checks do not read the `tsconfig.json` of your repository.
Their main defaults are `strict`, `exactOptionalPropertyTypes`, `skipLibCheck: false`, `module: "nodenext"`, `target: "esnext"`, `allowImportingTsExtensions`, `lib: ["esnext", "dom"]`, and `types: []`.
Without the types of Node.js, they catch a package that relies on these types without saying so.

Change the defaults with the options of `tsconfig.json`:

```ts
await consumer.checkDeclarations({
  compilerOptions: { exactOptionalPropertyTypes: false },
  include: ["server/*.ts"],
  exclude: ["server/main.ts"],
})
```

If the fixtures use JSX, set `jsx` in `compilerOptions`, such as to `"preserve"`.

To check several entry points apart from each other, call `checkDeclarations` for each of them: a module that imports one entry point can hide a type that another one does not export.
The calls can run at the same time.

### CommonJS

To check the CommonJS build of your package, add a `.cts` fixture:

```ts
// fixtures/commonjs.cts
declare function require(name: "my-package"): typeof import("my-package")

const { square } = require("my-package")

console.log(JSON.stringify({ area: square(3) }))
```

`checkDeclarations` and `checkTypes` include this fixture by default.
Run it with `await consumer.run("node", ["commonjs.cts"])`.
Declare `require` as above, because Node.js does not support the TypeScript syntax `import pkg = require("my-package")`.

### Dependencies with broken types

List the dependencies whose own declarations have errors, rather than enable `skipLibCheck`, which would also skip your package:

```ts
await consumer.checkTypes({ ignoreDependencyErrors: ["pqb", "postgres"] })
```

Errors in your package and in the fixtures still fail the check, even when their messages mention these dependencies.

### Expecting an error

Put the invalid code into a directory of its own, and expect the code and the message of the error, because another error can have the same code:

```ts
await expect(consumer.checkTypes({ include: ["invalid/*.ts"] })).rejects.toThrow(
  /TS2345: Argument of type 'string' is not assignable to parameter of type 'number'/,
)
```

### Using your own configuration

Run the compiler on a `tsconfig.json` of the fixtures with `tsc`:

```ts
await consumer.tsc({ compiler: "typescript-6", project: "tsconfig.custom.json" })
```

## Adding dependencies

The consumer gets the required peer dependencies of your package without listing them.
List the other packages that the fixtures import, and the optional peer dependencies that they need:

```ts
await using consumer = await createConsumer({
  fixtures,
  dependencies: ["postgres", "@types/node"],
})
```

By default, the fixtures can import a regular dependency of your package only if you list it.
This lets `checkDeclarations` detect a missing re-export when a declaration needs to name a type from that dependency.

To use the types of Node.js in the checks, also pass `compilerOptions: { types: ["node"] }` to them.

To test another version of a dependency, install it in your repository under an alias, and map the name to it:

```ts
await using consumer = await createConsumer({
  fixtures,
  dependencies: { "vue-router": "vue-router-4" },
})
```

The version must fit the range that your package declares.
To test an unsupported peer dependency, [install it](#installing-with-a-package-manager) with a command that accepts it, such as `npm install --legacy-peer-deps`.

## Installing with a package manager

By default, the consumer links the dependencies that your repository has installed.
This is fast and needs no network, and Node.js and Bun still refuse to import a package that your package does not declare.
`createConsumer` fails if a linked version does not fit the range that your package declares, but does not check the ranges that its dependencies declare.
A linked dependency can also import any package that it finds in your repository.
A linked tool can hide an undeclared import: Nuxt, for example, also resolves the imports of your package from its own directory.

When versions or the layout of `node_modules` matter, pass the command that installs the packages of the consumer:

```ts
await using consumer = await createConsumer({
  fixtures,
  dependencies: ["postgres"],
  install: ["bun", "install", "--linker", "isolated", "--ignore-scripts"],
})
```

The consumer then requires the tarball of your package, its required peer dependencies, and the packages of `dependencies` at the versions that your repository has installed.
Your command decides whether the package manager runs the scripts of the packages that it installs.

Put the configuration of the package manager into the fixtures, or write it in `prepare`, which runs before the installation:

```ts
await using consumer = await createConsumer({
  fixtures,
  install: ["npm", "install", "--ignore-scripts"],
  prepare: dir => writeFile(join(dir, ".npmrc"), "install-strategy=nested\n"),
})
```

To compare several layouts, pack once and pass the result as `package`:

```ts
await using packed = await pack()
await using consumer = await createConsumer({ fixtures, package: packed, install })
```

An isolated layout does not always hide undeclared dependencies: with pnpm and Bun, your package can by default import transitive dependencies and the dependencies of the fixtures.
If a test relies on a package being out of reach, check that first, with a fixture that resolves it from your package:

```js
// fixtures/undeclared.mjs
import { createRequire } from "node:module"

createRequire(import.meta.resolve("my-package")).resolve("undeclared-package")
```

```ts
await expect(consumer.run("node", ["undeclared.mjs"])).rejects.toThrow(
  "Cannot find module 'undeclared-package'",
)
```

To test released versions from a registry, such as one that your test serves, pass `package: false` and an `install` command.
Use `prepare` to write the dependencies and the registry settings into the consumer.

## Testing several copies of your package

An application and one of its packages can install your package separately, even at the same version, and load two copies of it in one process.
Each copy has its own classes and module-level variables, so an object that one copy created fails an `instanceof` check against the same class of another copy.

To test this, put the modules that represent the other package into a directory of the fixtures:

```ts
// fixtures/shared/shape.ts
import { Square } from "my-package"

export const shape = new Square(3)
```

```ts
// fixtures/copies.ts
import { isSquare } from "my-package"

import { shape } from "./shared/shape.ts"

console.log(isSquare(shape))
```

List the directory in `copies`:

```ts
await using consumer = await createConsumer({ fixtures, copies: ["shared"] })
const { stdout } = await consumer.run("node", ["copies.ts"])
// Fails if `isSquare` uses `instanceof`.
expect(stdout).toBe("true\n")
```

Modules in `shared/` import a copy of their own, and the other modules import the main one.
Each listed directory gets a separate copy.
The copies share the linked dependencies of your package, including peer dependencies, and the fixtures still cannot import its regular dependencies unless you list them in `dependencies`.

`checkTypes` and `checkDeclarations` use the main copy for all modules, while [`tsc`](#using-your-own-configuration) uses the copy that each module imports.
`copies` cannot be combined with `install`.

### Loading another version

To test your package next to an earlier major version of it, install that version in your repository under an alias, such as `my-package-1`:

```sh
npm install --save-dev my-package-1@npm:my-package@1
```

Map the directory to the alias:

```ts
await using consumer = await createConsumer({ fixtures, copies: { shared: "my-package-1" } })
```

Modules in `shared/` import version 1 by the usual name of your package, and the other modules import the current version.

The copies share the peer dependencies of the consumer, so these must fit the range of every version that declares them as peers.
A copy of another version has regular and optional dependencies of its own, and those that you list in `dependencies` replace the linked ones whose ranges they fit.

To also load a second copy of the current version, add another directory to the fixtures, such as `other/`, and pass the result of `pack` for it:

```ts
await using packed = await pack()
await using consumer = await createConsumer({
  fixtures,
  package: packed,
  copies: { shared: "my-package-1", other: packed },
})
```

## Running commands

`run` returns the output of a command, and throws a `CommandError` with the output when the command fails.
Pass `reject: false` to get a nonzero exit code instead.

```ts
const { exitCode } = await consumer.run("node", ["cli.js", "--invalid"], { reject: false })
```

`run` adds `node_modules/.bin` of the consumer to the start of `PATH`, so after an [installation with a package manager](#installing-with-a-package-manager), `vitest` is the one that the consumer installed.
Linked dependencies have no executables there: `run` finds the ones of your repository if `PATH` contains them, such as when a script of your `package.json` runs the tests.
`PATH` in `env` replaces the whole search path.

A command that takes more than 60 seconds is killed with the processes that it started, except detached ones; change the limit with `timeout`.
The size of the output is limited too, and a command that exceeds the limit is killed.

For a long output, the message of a `CommandError` shows only the end of each stream; its `stdout` and `stderr` contain everything that was captured.

Commands do not block the event loop, so your test can serve requests to them.

`consumer.dir` is the directory of the consumer, for tools that run in your test, such as a bundler.

If the test process is killed, the temporary project stays in the temporary directory of the system.

## Choosing what to test

Keep a scenario in a consumer test only if it can pass on the sources and fail because of how your package is built, published, installed, resolved, or imported, such as when:

- An entry point is missing, or its CommonJS build exposes a different API from the ESM one.
- TypeScript cannot emit the declaration of a value that users create with your package.
- Your package imports a dependency that it does not declare, or a function that a supported version of a peer dependency lacks.
- Two entry points contain copies of the same class, so `instanceof` fails between them.
- An application and one of its packages load [separate copies of your package](#testing-several-copies-of-your-package) that need to accept each other's objects.

Test the rest on the sources of your package, where tests are faster and simpler.
A consumer test needs one representative call of a function, not all of its cases.

### Starting small

For a typical TypeScript library, create one consumer with the default linked dependencies, and share it between these checks:

- `checkDeclarations()` with the TypeScript version that your repository uses.
- `checkTypes({ compiler })` with the oldest TypeScript version that you support, if it differs from the version above.
- `run()` with one representative fixture on each runtime that you support.

Extend this when your package gives a reason.
If it exports complex inferred types, replace `checkTypes` with `checkDeclarations` for the oldest version too, because compilers can emit different declarations.
If its dependencies have narrow or conflicting version ranges, also [install it with a package manager](#installing-with-a-package-manager).

### Adding combinations

Add a combination only for a likely failure that the existing ones would miss:

- **Another consumer**: other dependencies or versions of them, another layout of `node_modules`, or a registry.
- **Another check with the same compiler**: an entry point, ambient types, or a module augmentation that could hide an error.
- **Another TypeScript version**: types that it cannot read, or declarations that it emits differently.
- **Another runtime**: a difference in loading modules or in the available APIs.
- **Another module format or bundler**: only one that your package promises to support.

For example, a package that ships ESM and CommonJS and has Vue as a peer dependency can use two consumers, the second one with the oldest supported Vue:

| Peer    | TypeScript                               | Node.js          | Bun |
| ------- | ---------------------------------------- | ---------------- | --- |
| Vue 3.5 | Current and oldest, for ESM and CommonJS | ESM and CommonJS | ESM |
| Vue 3.4 | Current, for ESM and CommonJS            | ESM              | —   |

To check both module formats, import your package from a `.mts` fixture for ESM and a [`.cts` fixture](#commonjs) for CommonJS.

Both builds use the same functions of Vue, so running one of them with Vue 3.4 is enough to find a missing function.
The checks with Vue 3.5 already cover running CommonJS, Bun, and the oldest TypeScript version.

### Keeping tests fast

Share a consumer between compilers and runtimes, and share the result of `pack` between consumers.
Run independent checks at the same time, such as with `Promise.all`.
Do not call `checkTypes` for modules that `checkDeclarations` already checks with the same compiler and options.
