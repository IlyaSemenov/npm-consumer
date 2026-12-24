import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import { type Consumer, createConsumer } from "./consumer"
import { pack } from "./pack"
import { createTemporaryDirectory, removeTemporaryDirectory } from "./temporary"
import { createRepository, type Files, writeFiles } from "./testing"

/** Returns the files of an installed ESM package whose default export is its name, or `code`. */
function createInstalledPackage(
  name: string,
  manifest: object = {},
  code = `export default "${name}"`,
): Files {
  return {
    [`node_modules/${name}/package.json`]: {
      name,
      version: "1.0.0",
      type: "module",
      exports: "./index.js",
      ...manifest,
    },
    [`node_modules/${name}/index.js`]: code,
  }
}

describe("linked packages", () => {
  let repository: Awaited<ReturnType<typeof createRepository>>
  let consumer: Consumer

  beforeAll(async () => {
    repository = await createRepository({
      "package.json": {
        name: "tested",
        version: "1.0.0",
        type: "module",
        exports: { ".": "./index.js", "./*": "./*.js" },
        files: ["*.js"],
        dependencies: { regular: "^1.0.0" },
        peerDependencies: { peer: "^1.0.0 || ^2.0.0", "optional-peer": "^1.0.0" },
        peerDependenciesMeta: { "optional-peer": { optional: true } },
        devDependencies: { tool: "^1.0.0" },
      },
      "index.js":
        'import peer from "peer"\nimport regular from "regular"\nexport default [regular, peer]',
      "undeclared.js": 'import "tool"',
      "optional.js": 'import "optional-peer"',
      ...createInstalledPackage("regular"),
      ...createInstalledPackage("peer"),
      ...createInstalledPackage(
        "peer-2",
        { name: "peer", version: "2.0.0" },
        'export default "peer 2"',
      ),
      ...createInstalledPackage("peer-3", { name: "peer", version: "3.0.0" }),
      ...createInstalledPackage("optional-peer"),
      ...createInstalledPackage("tool"),
      "fixtures/main.js": 'import tested from "tested"\nconsole.log(tested.join())',
      "fixtures/tool.js": 'import tool from "tool"\nconsole.log(tool)',
      "fixtures/peer.js": 'import peer from "peer"\nconsole.log(peer)',
      "fixtures/regular.js": 'import "regular"',
      "fixtures/undeclared.js": 'import "tested/undeclared"',
      "fixtures/optional.js": 'import "tested/optional"',
      "fixtures/nested/cwd.js": "console.log(process.cwd())",
      "fixtures/node_modules/leaked/package.json": {},
    })
    consumer = await createConsumer({
      fixtures: join(repository.dir, "fixtures"),
      package: repository.dir,
      dependencies: { tool: "tool", peer: "peer-2" },
      prepare: dir => writeFile(join(dir, "prepared.js"), 'console.log("prepared")'),
    })
  })

  afterAll(async () => {
    await consumer?.dispose()
    await repository?.[Symbol.asyncDispose]()
  })

  describe.each(["node", "bun"])("%s", runtime => {
    test("imports the package under test with its dependencies, also replaced ones", async () => {
      expect((await consumer.run(runtime, ["main.js"])).stdout).toBe("regular,peer 2\n")
    })

    test("imports the dependencies of the consumer, which the package under test cannot import", async () => {
      expect((await consumer.run(runtime, ["tool.js"])).stdout).toBe("tool\n")
      await expect(consumer.run(runtime, ["undeclared.js"])).rejects.toThrow("tool")
    })

    test("imports the peer dependencies of the package under test in the consumer, but not its regular dependencies", async () => {
      expect((await consumer.run(runtime, ["peer.js"])).stdout).toBe("peer 2\n")
      await expect(consumer.run(runtime, ["regular.js"])).rejects.toThrow("regular")
    })

    test("does not find an optional peer dependency that the consumer does not list", async () => {
      await expect(consumer.run(runtime, ["optional.js"])).rejects.toThrow("optional-peer")
    })
  })

  test("links each dependency once even when several manifest fields declare it, and hides an optional one from the consumer", async () => {
    await using repository = await createRepository({
      "package.json": {
        name: "tested",
        version: "1.0.0",
        type: "module",
        exports: "./index.js",
        dependencies: { shared: "^1.0.0" },
        optionalDependencies: { chosen: "^1.0.0" },
        // The other fields take precedence, so the installed versions need not fit these ranges.
        peerDependencies: { shared: "^2.0.0", chosen: "^2.0.0" },
      },
      "index.js":
        'import chosen from "chosen"\nimport shared from "shared"\nexport default [shared, chosen]',
      ...createInstalledPackage("shared"),
      ...createInstalledPackage("chosen"),
      "fixtures/main.js": 'import tested from "tested"\nconsole.log(tested.join())',
      "fixtures/chosen.js": 'import "chosen"',
    })
    await using consumer = await createConsumer({
      fixtures: join(repository.dir, "fixtures"),
      package: repository.dir,
    })
    expect((await consumer.run("node", ["main.js"])).stdout).toBe("shared,chosen\n")
    await expect(consumer.run("node", ["chosen.js"])).rejects.toThrow("chosen")
  })

  test("lets the consumer import a regular dependency that it lists, and a peer dependency that it does not", async () => {
    await using consumer = await createConsumer({
      fixtures: join(repository.dir, "fixtures"),
      package: repository.dir,
      dependencies: ["regular"],
    })
    await consumer.run("node", ["regular.js"])
    expect((await consumer.run("node", ["main.js"])).stdout).toBe("regular,peer\n")
    expect((await consumer.run("node", ["peer.js"])).stdout).toBe("peer\n")
  })

  test("keeps the dependencies that the tarball bundles", async () => {
    await using repository = await createRepository({
      "package.json": {
        name: "tested",
        version: "1.0.0",
        type: "module",
        exports: "./index.js",
        dependencies: { bundled: "^1.0.0" },
        bundleDependencies: ["bundled"],
      },
      "index.js": 'export { default } from "bundled"',
      ...createInstalledPackage("bundled"),
      "fixtures/main.js": 'import tested from "tested"\nconsole.log(tested)',
    })
    await using consumer = await createConsumer({
      fixtures: join(repository.dir, "fixtures"),
      package: repository.dir,
    })
    // Only the bundled copy still has the original code.
    await writeFile(
      join(repository.dir, "node_modules/bundled/index.js"),
      'export default "linked"',
    )
    expect((await consumer.run("node", ["main.js"])).stdout).toBe("bundled\n")
  })

  test("rejects replacement versions outside the ranges declared by the package under test", async () => {
    const creation = createConsumer({
      fixtures: join(repository.dir, "fixtures"),
      package: repository.dir,
      dependencies: {
        regular: "peer-3",
        peer: "peer-3",
        "optional-peer": "peer-3",
        tool: "peer-3",
      },
    })
    await expect(creation).rejects.toThrow(
      /: regular@3\.0\.0 does not satisfy \^1\.0\.0, peer@3\.0\.0 does not satisfy \^1\.0\.0 \|\| \^2\.0\.0, optional-peer@3\.0\.0 does not satisfy \^1\.0\.0\. /,
    )
  })

  test("runs a command in a directory of the consumer", async () => {
    const { stdout } = await consumer.run("node", ["cwd.js"], { cwd: "nested" })
    expect(stdout).toBe(`${join(consumer.dir, "nested")}\n`)
  })

  test("copies the fixtures without node_modules and prepares them", async () => {
    expect((await consumer.run("node", ["prepared.js"])).stdout).toBe("prepared\n")
    expect(existsSync(join(consumer.dir, "node_modules/leaked"))).toBe(false)
  })

  test("copies the content of symbolic links, and never changes the sources", async () => {
    await using repository = await createRepository({
      "shared/package.json": { type: "commonjs" },
      "fixtures/main.js": "",
    })
    const source = join(repository.dir, "shared/package.json")
    await symlink(source, join(repository.dir, "fixtures/package.json"))
    await using consumer = await createConsumer({
      fixtures: join(repository.dir, "fixtures"),
      package: false,
    })
    expect(JSON.parse(await readFile(join(consumer.dir, "package.json"), "utf8"))).toEqual({
      private: true,
      type: "commonjs",
    })
    expect(await readFile(source, "utf8")).toBe('{"type":"commonjs"}')
  })

  test("creates several consumers from one tarball, which outlive it", async () => {
    const options = { fixtures: join(repository.dir, "fixtures") }
    const packed = await pack(repository.dir)
    await using consumer1 = await createConsumer({ ...options, package: packed })
    await using consumer2 = await createConsumer({ ...options, package: packed })
    await packed.dispose()
    for (const consumer of [consumer1, consumer2]) {
      expect((await consumer.run("node", ["main.js"])).stdout).toBe("regular,peer\n")
    }
  })
})

describe("copies", () => {
  let repository: Awaited<ReturnType<typeof createRepository>>
  let consumer: Consumer

  beforeAll(async () => {
    repository = await createRepository({
      "package.json": {
        name: "@scope/tested",
        version: "1.0.0",
        type: "module",
        exports: {
          ".": { types: "./index.d.ts", default: "./index.js" },
          "./undeclared": "./undeclared.js",
        },
        files: ["*.js", "*.d.ts"],
        dependencies: { regular: "^1.0.0" },
        peerDependencies: { peer: "^1.0.0" },
      },
      "index.js":
        'export { default as peer } from "peer"\nexport { default as regular } from "regular"\nexport class Tested { #id = 1 }',
      "index.d.ts": "export declare class Tested { #id: number }",
      "undeclared.js": 'import "tool"',
      ...createInstalledPackage("regular", {}, "export default {}"),
      ...createInstalledPackage("peer", {}, "export default {}"),
      ...createInstalledPackage("tool"),
      "fixtures/main.js": `
        import * as main from "@scope/tested"
        import peer from "peer"
        import * as inner from "./shared/inner/copy.js"
        import * as shared from "./shared/copy.js"
        const copies = [main, shared, inner]
        console.log(JSON.stringify({
          classes: new Set(copies.map(copy => copy.Tested)).size,
          sameRegular: copies.every(copy => copy.regular === main.regular),
          samePeer: copies.every(copy => copy.peer === peer),
        }))
      `,
      "fixtures/shared/copy.js": 'export * from "@scope/tested"',
      "fixtures/shared/inner/copy.js": 'export * from "@scope/tested"',
      "fixtures/shared/regular.js": 'import "regular"',
      "fixtures/shared/tool.js": 'import "tool"',
      "fixtures/shared/undeclared.js": 'import "@scope/tested/undeclared"',
      "fixtures/types.ts":
        'import { Tested } from "@scope/tested"\nimport { create } from "./shared/create.ts"\nexport const created = create()\nexport const tested: Tested = created',
      "fixtures/shared/create.ts":
        'import { Tested } from "@scope/tested"\nexport const create = () => new Tested()',
    })
    consumer = await createConsumer({
      fixtures: join(repository.dir, "fixtures"),
      package: repository.dir,
      dependencies: ["tool"],
      // Different spellings of a directory mean one copy.
      copies: ["shared", "./shared/", "shared/inner"],
    })
  })

  afterAll(async () => {
    await consumer?.dispose()
    await repository?.[Symbol.asyncDispose]()
  })

  describe.each(["node", "bun"])("%s", runtime => {
    test("loads a separate copy in each directory, with the same dependencies", async () => {
      expect(JSON.parse((await consumer.run(runtime, ["main.js"])).stdout)).toEqual({
        classes: 3,
        sameRegular: true,
        samePeer: true,
      })
    })

    test("keeps the regular dependencies of a copy out of reach of the consumer", async () => {
      await expect(consumer.run(runtime, ["shared/regular.js"])).rejects.toThrow(
        "Cannot find package 'regular'",
      )
    })

    test("keeps the dependencies of the consumer out of reach of a copy", async () => {
      await consumer.run(runtime, ["shared/tool.js"])
      await expect(consumer.run(runtime, ["shared/undeclared.js"])).rejects.toThrow(
        "Cannot find package 'tool'",
      )
    })
  })

  test("checks types and declarations as if there were one copy", async () => {
    const options = { include: ["types.ts"] }
    await Promise.all([consumer.checkTypes(options), consumer.checkDeclarations(options)])
  }, 30_000)

  test("accepts a directory that prepare creates", async () => {
    await using consumer = await createConsumer({
      fixtures: join(repository.dir, "fixtures"),
      package: repository.dir,
      copies: ["prepared"],
      prepare: dir => writeFiles(dir, { "prepared/main.js": 'import "@scope/tested"' }),
    })
    await consumer.run("node", ["prepared/main.js"])
    expect(existsSync(join(consumer.dir, "prepared/node_modules/@scope/tested"))).toBe(true)
  })

  test.each([
    ["a directory outside of the consumer", { copies: ["../shared"] }, 'not "../shared"'],
    ["the consumer itself", { copies: ["."] }, 'not "."'],
    ["a missing directory", { copies: ["missing"] }, 'has no directory "missing"'],
    ["a file", { copies: ["main.js"] }, 'has no directory "main.js"'],
    [
      "a linked dependency",
      { copies: ["node_modules/tool"], dependencies: ["tool"] },
      'has no directory "node_modules/tool"',
    ],
    [
      "copies without a package under test",
      { copies: ["shared"], package: false },
      "needs a package",
    ],
    [
      "copies with an installation",
      { copies: ["shared"], install: ["npm", "install"] },
      "with `install`",
    ],
  ] as const)("rejects %s", async (_, options, message) => {
    const creation = createConsumer({
      fixtures: join(repository.dir, "fixtures"),
      package: repository.dir,
      ...options,
    })
    await expect(creation).rejects.toThrow(message)
  })

  test.each([
    ["the directory", "linked", 'not "linked"'],
    ["its node_modules", "linked/node_modules", "must not have a symbolic link"],
    ["the scope of the package", "linked/node_modules/@scope", "must not have a symbolic link"],
  ])(
    "rejects %s as a symbolic link out of the consumer, and never writes there",
    async (_, path, message) => {
      await using outside = await createRepository({ "fixtures/main.js": "" })
      const target = join(outside.dir, "fixtures")
      const creation = createConsumer({
        fixtures: join(repository.dir, "fixtures"),
        package: repository.dir,
        copies: ["linked"],
        prepare: async dir => {
          await mkdir(dirname(join(dir, path)), { recursive: true })
          await symlink(target, join(dir, path))
        },
      })
      await expect(creation).rejects.toThrow(message)
      expect(await readdir(target)).toEqual(["main.js"])
    },
  )

  test("rejects a link to node_modules of the consumer, where the copy would replace the main one", async () => {
    const creation = createConsumer({
      fixtures: join(repository.dir, "fixtures"),
      package: repository.dir,
      copies: ["shared"],
      prepare: async dir => {
        await mkdir(join(dir, "node_modules"))
        await symlink(join(dir, "node_modules"), join(dir, "shared/node_modules"))
      },
    })
    await expect(creation).rejects.toThrow("must not have a symbolic link")
  })
})

describe("copies of other versions", () => {
  let repository: Awaited<ReturnType<typeof createRepository>>

  beforeAll(async () => {
    /** Returns the module and the declaration of a version of the package. */
    const createVersion = (version: number, dependencies: string[]): Files => ({
      "index.js": `${dependencies.map(name => `import ${name} from "${name}"`).join("\n")}
        export const version = ${version}
        export const dependencies = { ${dependencies.join(", ")} }
        export class Tested {}`,
      "index.d.ts": `export declare const version: ${version}`,
      "undeclared.js": 'import "tool"',
    })
    const manifest = {
      name: "tested",
      type: "module",
      exports: {
        ".": { types: "./index.d.ts", default: "./index.js" },
        "./undeclared": "./undeclared.js",
        "./generated": "./generated.mjs",
      },
      files: ["*.js", "*.d.ts"],
    }
    const installed = Object.entries({
      "package.json": {
        ...manifest,
        version: "1.0.0",
        dependencies: { regular: "^1.0.0", moved: "npm:original@^1.0.0" },
        peerDependencies: { peer: "^1.0.0 || ^2.0.0", dropped: "^1.0.0", optional: "^1.0.0" },
        peerDependenciesMeta: { optional: { optional: true } },
      },
      ...createVersion(1, ["regular", "moved", "peer", "dropped", "optional"]),
      // The installation has created this file, which `files` does not list.
      "generated.mjs": "export const generated = true",
      ...createInstalledPackage("regular", {}, 'export default "regular 1"'),
      ...createInstalledPackage("moved", { name: "original" }, 'export default "original"'),
    }).map(([path, content]) => [`node_modules/tested-1/${path}`, content])
    repository = await createRepository({
      "package.json": {
        ...manifest,
        version: "2.0.0",
        dependencies: { regular: "^2.0.0" },
        peerDependencies: { peer: "^1.0.0 || ^2.0.0 || ^3.0.0", moved: "^1.0.0" },
      },
      ...createVersion(2, ["regular", "peer"]),
      ...(Object.fromEntries(installed) as Files),
      ...createInstalledPackage("regular", { version: "2.0.0" }, 'export default "regular 2"'),
      ...createInstalledPackage("peer"),
      ...createInstalledPackage(
        "peer-2",
        { name: "peer", version: "2.0.0" },
        'export default "peer 2"',
      ),
      ...createInstalledPackage("peer-3", { name: "peer", version: "3.0.0" }),
      ...createInstalledPackage(
        "replacement",
        { name: "regular", version: "2.5.0" },
        'export default "replacement"',
      ),
      ...createInstalledPackage("moved"),
      ...createInstalledPackage("dropped"),
      ...createInstalledPackage("optional"),
      ...createInstalledPackage("tool"),
      "fixtures/main.js": `
        import * as main from "tested"
        import * as legacy from "./legacy/copy.js"
        import * as shared from "./shared/copy.js"
        console.log(JSON.stringify({
          main: main.dependencies,
          shared: shared.dependencies,
          legacy: legacy.dependencies,
          versions: [main, shared, legacy].map(copy => copy.version),
          classes: new Set([main, shared, legacy].map(copy => copy.Tested)).size,
        }))
      `,
      "fixtures/legacy/copy.js": 'export * from "tested"',
      "fixtures/shared/copy.js": 'export * from "tested"',
      "fixtures/legacy/undeclared.js": 'import "tested/undeclared"',
      "fixtures/legacy/generated.js": 'import "tested/generated"',
      "fixtures/dropped.js": 'import "dropped"',
      "fixtures/versions.ts":
        'import { version } from "tested"\nimport { legacy } from "./legacy/version.ts"\nexport const versions: [2, 1] = [version, legacy]',
      "fixtures/legacy/version.ts":
        'import { version } from "tested"\nexport const legacy = version',
      "fixtures/tsconfig.json": {
        compilerOptions: {
          module: "nodenext",
          strict: true,
          noEmit: true,
          allowImportingTsExtensions: true,
          types: [],
        },
        include: ["versions.ts"],
      },
    })
  })

  afterAll(() => repository?.[Symbol.asyncDispose]())

  describe("with an installed version", () => {
    let consumer: Consumer

    beforeAll(async () => {
      await using packed = await pack(repository.dir)
      consumer = await createConsumer({
        fixtures: join(repository.dir, "fixtures"),
        package: packed,
        dependencies: { peer: "peer-2", optional: "optional", tool: "tool" },
        copies: { shared: packed, legacy: "tested-1" },
      })
    })

    afterAll(() => consumer?.dispose())

    describe.each(["node", "bun"])("%s", runtime => {
      test("loads each version with its own regular dependencies and shared peer dependencies", async () => {
        expect(JSON.parse((await consumer.run(runtime, ["main.js"])).stdout)).toEqual({
          main: { regular: "regular 2", peer: "peer 2" },
          shared: { regular: "regular 2", peer: "peer 2" },
          legacy: {
            regular: "regular 1",
            // A peer dependency of the main copy, even of the same version, does not replace it.
            moved: "original",
            peer: "peer 2",
            dropped: "dropped",
            optional: "optional",
          },
          versions: [2, 2, 1],
          classes: 3,
        })
      })

      test("keeps fixture-only dependencies out of reach of the version, and its private peer dependencies out of reach of the consumer", async () => {
        await expect(consumer.run(runtime, ["legacy/undeclared.js"])).rejects.toThrow(
          "Cannot find package 'tool'",
        )
        await expect(consumer.run(runtime, ["dropped.js"])).rejects.toThrow(
          "Cannot find package 'dropped'",
        )
      })
    })

    test("preserves the files that the installation of the version created", async () => {
      await consumer.run("node", ["legacy/generated.js"])
    })

    test("type-checks each module against its version with tsc, and against the main one with checkTypes and checkDeclarations", async () => {
      await consumer.tsc()
      const options = { include: ["versions.ts"] }
      const message = "Type '2' is not assignable to type '1'"
      await expect(consumer.checkTypes(options)).rejects.toThrow(message)
      await expect(consumer.checkDeclarations(options)).rejects.toThrow(message)
    }, 30_000)
  })

  test("replaces a listed regular dependency only in the versions whose range it fits, and hides the packages of the main copy from a version packed elsewhere", async () => {
    await using elsewhere = await createRepository({
      "package.json": {
        name: "tested",
        version: "1.5.0",
        type: "module",
        exports: "./index.js",
        dependencies: { regular: "^1.0.0 || ^2.0.0" },
        // It is not installed there, and the main copy has another version.
        optionalDependencies: { peer: "^9.0.0" },
      },
      "index.js": `import regular from "regular"
        const peer = await import("peer").then(
          module => module.default,
          error => /Cannot find package '.*?'/.exec(error.message)?.[0],
        )
        export const version = 1.5
        export const dependencies = { regular, peer }
        export class Tested {}`,
    })
    const packed = await pack(elsewhere.dir)
    await using consumer = await createConsumer({
      fixtures: join(repository.dir, "fixtures"),
      package: repository.dir,
      dependencies: { regular: "replacement", optional: "optional" },
      copies: { shared: packed, legacy: "tested-1" },
    })
    await packed.dispose()
    for (const runtime of ["node", "bun"]) {
      const output = JSON.parse((await consumer.run(runtime, ["main.js"])).stdout)
      expect(output).toMatchObject({
        main: { regular: "replacement", peer: "peer" },
        shared: { regular: "replacement", peer: "Cannot find package 'peer'" },
        legacy: { regular: "regular 1", peer: "peer" },
        versions: [2, 1.5, 1],
      })
    }
  })

  test.each([
    [
      "another package",
      { copies: { shared: "tool" } },
      "versions of tested, the package under test, not tool",
    ],
    [
      "a version that is not installed",
      { copies: { shared: "tested-0" } },
      "tested-0 is not installed",
    ],
    [
      "different sources for one directory",
      { copies: { shared: "tested-1", "./shared": "tested-2" } },
      'different sources for the directory "./shared"',
    ],
    [
      "a peer dependency that does not fit the version",
      { copies: { shared: "tested-1" }, dependencies: { peer: "peer-3" } },
      /declared by tested@1\.0\.0: peer@3\.0\.0 does not satisfy \^1\.0\.0 \|\| \^2\.0\.0\.$/,
    ],
  ])("rejects %s", async (_, options, message) => {
    const creation = createConsumer({
      fixtures: join(repository.dir, "fixtures"),
      package: repository.dir,
      ...(options as object),
    })
    await expect(creation).rejects.toThrow(message)
  })
})

describe("install", () => {
  /** Copies the manifest of the consumer to `installed.json` for inspection. */
  const install = ["node", "-e", 'require("fs").copyFileSync("package.json", "installed.json")']

  test("gives the package manager the package under test, its peer dependencies, and the dependencies of the consumer at the installed versions", async () => {
    await using repository = await createRepository({
      "package.json": {
        name: "tested",
        version: "1.0.0",
        dependencies: { regular: "^1.0.0" },
        peerDependencies: { peer: "*", "optional-peer": "*", chosen: "*" },
        peerDependenciesMeta: { "optional-peer": { optional: true } },
      },
      ...createInstalledPackage("peer", { version: "1.5.0" }),
      ...createInstalledPackage("chosen"),
      ...createInstalledPackage("chosen-3", { name: "chosen", version: "3.0.0" }),
      ...createInstalledPackage("alias", { name: "@scope/original", version: "2.1.0" }),
      "fixtures/package.json": { type: "commonjs", dependencies: { fixture: "^4.0.0" } },
    })
    await using consumer = await createConsumer({
      fixtures: join(repository.dir, "fixtures"),
      package: repository.dir,
      dependencies: { chosen: "chosen-3", alias: "alias" },
      install,
    })
    expect(JSON.parse(await readFile(join(consumer.dir, "installed.json"), "utf8"))).toEqual({
      private: true,
      type: "commonjs",
      dependencies: {
        fixture: "^4.0.0",
        peer: "1.5.0",
        chosen: "3.0.0",
        alias: "npm:@scope/original@2.1.0",
        tested: expect.stringMatching(/^file:.*tested-1\.0\.0\.tgz$/),
      },
    })
  })

  test("installs only the manifest that prepare writes without a package", async () => {
    await using repository = await createRepository({ "fixtures/main.js": "" })
    const manifest = { dependencies: { released: "^2.0.0" } }
    await using consumer = await createConsumer({
      fixtures: join(repository.dir, "fixtures"),
      package: false,
      install,
      prepare: dir => writeFile(join(dir, "package.json"), JSON.stringify(manifest)),
    })
    expect(JSON.parse(await readFile(join(consumer.dir, "installed.json"), "utf8"))).toEqual(
      manifest,
    )
  })

  test.each([
    ["npm", ["npm", "install", "--no-audit", "--no-fund"]],
    ["Bun", ["bun", "install", "--linker", "isolated"]],
  ])(
    "installs the tarball with %s",
    async (_, install) => {
      await using repository = await createRepository({
        "package.json": { name: "tested", version: "1.0.0", type: "module", exports: "./index.js" },
        "index.js": 'export default "installed"',
        "fixtures/main.js": 'import tested from "tested"\nconsole.log(tested)',
      })
      await using consumer = await createConsumer({
        fixtures: join(repository.dir, "fixtures"),
        package: repository.dir,
        install,
      })
      expect((await consumer.run("node", ["main.js"])).stdout).toBe("installed\n")
    },
    30_000,
  )

  test("runs an installed executable rather than one of the same name in PATH", async () => {
    await using repository = await createRepository({
      "package.json": { name: "tested", version: "1.0.0", bin: { tar: "./cli.js" } },
      "cli.js": '#!/usr/bin/env node\nconsole.log("installed", process.env.ADDED)',
      "fixtures/nested/main.js": "",
    })
    await using consumer = await createConsumer({
      fixtures: join(repository.dir, "fixtures"),
      package: repository.dir,
      install: ["bun", "install"],
    })
    const options = { cwd: "nested", env: { ADDED: "added" } }
    expect((await consumer.run("tar", [], options)).stdout).toBe("installed added\n")
    // The caller controls the whole `PATH`.
    await expect(consumer.run("tar", [], { env: { PATH: "/nonexistent" } })).rejects.toThrow(
      "tar could not start",
    )
  }, 60_000)
})

test.each([
  ["linked", undefined],
  ["installed", ["node", "-e", ""]],
])("rejects the package under test among the %s dependencies", async (_, install) => {
  await using repository = await createRepository({
    "package.json": { name: "tested", version: "2.0.0" },
    ...createInstalledPackage("tested"),
    "fixtures/main.js": "",
  })
  const creation = createConsumer({
    fixtures: join(repository.dir, "fixtures"),
    package: repository.dir,
    dependencies: ["tested"],
    ...(install && { install }),
  })
  await expect(creation).rejects.toThrow("must not list tested")
})

describe("disposal", () => {
  test("kills the running commands, can be repeated, and forbids further use", async () => {
    await using repository = await createRepository({ "fixtures/main.js": "" })
    const consumer = await createConsumer({
      fixtures: join(repository.dir, "fixtures"),
      package: false,
    })
    const command = consumer.run("node", ["-e", "setInterval(() => {}, 1000)"])
    const outcome = command.catch((error: Error) => error.message)
    await Promise.all([consumer.dispose(), consumer.dispose()])
    expect(await outcome).toContain("was aborted")
    expect(existsSync(consumer.dir)).toBe(false)
    await expect(consumer.run("node", ["main.js"])).rejects.toThrow("The consumer is disposed.")
  })
})

describe("setup failures", () => {
  let repository: Awaited<ReturnType<typeof createRepository>>
  let temporary: string
  const { TMPDIR } = process.env

  beforeAll(async () => {
    repository = await createRepository({
      "package.json": { name: "tested", version: "1.0.0", dependencies: { missing: "*" } },
      "valid/package.json": { name: "valid", version: "1.0.0" },
      "invalid/package.json": "{",
      "outdated/package.json": {
        name: "outdated",
        version: "1.0.0",
        peerDependencies: { peer: "^2.0.0" },
      },
      ...createInstalledPackage("peer"),
      "fixtures/main.js": "",
    })
    temporary = await createTemporaryDirectory()
    process.env.TMPDIR = temporary
  })

  afterAll(async () => {
    if (TMPDIR === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = TMPDIR
    await removeTemporaryDirectory(temporary)
    await repository?.[Symbol.asyncDispose]()
  })

  test.each([
    ["the package cannot be packed", "invalid", {}, "npm pack"],
    ["a dependency is not installed", ".", {}, "The package missing is not installed"],
    [
      "an installed dependency has an unsupported version",
      "outdated",
      {},
      "peer@1.0.0 does not satisfy ^2.0.0",
    ],
    [
      "prepare throws",
      "valid",
      {
        prepare: () => {
          throw new Error("prepare failed")
        },
      },
      "prepare failed",
    ],
    [
      "the installation fails",
      "valid",
      { install: ["node", "-e", "process.exit(1)"] },
      "exited with code 1",
    ],
  ])("removes the consumer when %s", async (_, directory, options, message) => {
    const creation = createConsumer({
      fixtures: join(repository.dir, "fixtures"),
      package: join(repository.dir, directory),
      ...options,
    })
    await expect(creation).rejects.toThrow(message)
    // npm keeps a cache of its own there.
    const consumers = (await readdir(temporary)).filter(name => name.startsWith("npm-consumer-"))
    expect(consumers).toEqual([])
  })

  test("rejects a temporary directory that can resolve other packages", async () => {
    const parent = join(temporary, "parent")
    await mkdir(join(parent, "node_modules"), { recursive: true })
    await mkdir(join(parent, "temporary"))
    process.env.TMPDIR = join(parent, "temporary")
    try {
      await expect(
        createConsumer({ fixtures: join(repository.dir, "fixtures"), package: false }),
      ).rejects.toThrow("set TMPDIR")
    } finally {
      process.env.TMPDIR = temporary
    }
  })
})
