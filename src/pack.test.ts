import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { pack } from "./pack"
import { createRepository } from "./testing"

test("packs the published files of a package, and removes the tarball on disposal", async () => {
  await using repository = await createRepository({
    "package.json": { name: "@scope/tested", version: "1.2.3", files: ["dist"] },
    "dist/index.js": "",
  })
  const packed = await pack(pathToFileURL(repository.dir))
  expect(packed).toMatchObject({
    directory: repository.dir,
    manifest: { name: "@scope/tested", version: "1.2.3" },
  })
  expect(existsSync(packed.path)).toBe(true)

  await packed.dispose()
  await packed.dispose()
  expect(existsSync(packed.path)).toBe(false)
})

test("does not run the scripts of the package", async () => {
  const script = "node -e \"require('node:fs').writeFileSync('script-ran', '')\""
  await using repository = await createRepository({
    "package.json": {
      name: "tested",
      version: "1.0.0",
      scripts: { prepack: script, prepare: script, postpack: script },
    },
  })
  await using _packed = await pack(repository.dir)
  expect(existsSync(join(repository.dir, "script-ran"))).toBe(false)
})

test("rejects a private package, such as the root of a monorepo", async () => {
  await using repository = await createRepository({
    "package.json": { name: "monorepo", version: "0.0.0", private: true },
  })
  await expect(pack(repository.dir)).rejects.toThrow("The package monorepo")
})
