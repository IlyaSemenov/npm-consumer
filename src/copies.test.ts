import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, symlink } from "node:fs/promises"
import { dirname, join } from "node:path"

import { type CopySource, getCopySources, resolveCopies } from "./copies"
import type { PackedPackage, Tarball } from "./pack"
import { createRepository } from "./testing"

let repository: Awaited<ReturnType<typeof createRepository>>
let dir: string
let tarball: Tarball

beforeEach(async () => {
  repository = await createRepository({
    "node_modules/tested-1/package.json": { name: "@scope/tested", version: "1.0.0" },
    "node_modules/tool/package.json": { name: "tool", version: "1.0.0" },
    "outside/main.js": "",
    "consumer/main.js": "",
    "consumer/shared/main.js": "",
    "consumer/node_modules/@scope/other/package.json": {},
  })
  dir = join(repository.dir, "consumer")
  tarball = {
    path: join(repository.dir, "tested.tgz"),
    manifest: { name: "@scope/tested", version: "2.0.0" },
    directory: repository.dir,
  }
})

afterEach(() => repository[Symbol.asyncDispose]())

/** Resolves the copies of the consumer in `dir`. */
const resolveSources = (sources: ReadonlyMap<string, CopySource>) =>
  resolveCopies(sources, { dir, tarball, repository: [repository.dir] })

test("finds the package under test for each listed directory once, whatever its spelling", async () => {
  const directory = join(dir, "shared")
  expect(await resolveSources(getCopySources(["shared", "./shared/"]))).toEqual([
    { directory, version: tarball },
  ])
})

test("finds an installed version and a packed one", async () => {
  await mkdir(join(dir, "packed"))
  const packed = { ...tarball, path: "/packed.tgz" } as PackedPackage
  expect(await resolveSources(getCopySources({ shared: "tested-1", packed }))).toEqual([
    {
      directory: join(dir, "shared"),
      version: {
        directory: join(repository.dir, "node_modules/tested-1"),
        manifest: { name: "@scope/tested", version: "1.0.0" },
      },
    },
    { directory: join(dir, "packed"), version: packed },
  ])
})

test.each([
  ["a directory outside of the consumer", ["../outside"], 'not "../outside"'],
  ["the consumer itself", ["."], 'not "."'],
  ["a missing directory", ["missing"], 'has no directory "missing"'],
  ["a file", ["main.js"], 'has no directory "main.js"'],
  [
    "another package",
    { shared: "tool" },
    "versions of @scope/tested, the package under test, not tool",
  ],
  ["a version that is not installed", { shared: "tested-0" }, "tested-0 is not installed"],
  [
    "different sources for one directory",
    { shared: "tested-1", "./shared": "tested-2" },
    'different sources for the directory "./shared"',
  ],
])("rejects %s", async (_, copies, message) => {
  await expect(
    resolveSources(getCopySources(copies as string[] | Record<string, string>)),
  ).rejects.toThrow(message)
})

test.each([
  ["a directory that leads out of the consumer", "linked", "outside", 'not "linked"'],
  ["node_modules", "linked/node_modules", "outside", "must not have a symbolic link"],
  [
    "the scope of the package",
    "linked/node_modules/@scope",
    "outside",
    "must not have a symbolic link",
  ],
  // The copy would replace the main one for the modules of the whole consumer.
  [
    "node_modules that leads to the one of the consumer",
    "linked/node_modules",
    "consumer/node_modules",
    "must not have a symbolic link",
  ],
])("rejects a symbolic link in place of %s", async (_, path, target, message) => {
  await mkdir(dirname(join(dir, path)), { recursive: true })
  await symlink(join(repository.dir, target), join(dir, path))
  await expect(resolveSources(getCopySources(["linked"]))).rejects.toThrow(message)
})
