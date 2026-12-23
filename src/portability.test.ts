import { afterEach, beforeEach, expect, test } from "bun:test"

import { expectPortableDeclarations } from "./portability"
import { createTemporaryDirectory, removeTemporaryDirectory } from "./temporary"
import { writeFiles } from "./testing"

let dir: string

beforeEach(async () => {
  dir = await createTemporaryDirectory()
})

afterEach(() => removeTemporaryDirectory(dir))

test("accepts imports of packages and of other declarations", async () => {
  await writeFiles(dir, {
    "index.d.ts": 'import type { A } from "package/types"\nexport * from "./nested/value.js"',
    "nested/value.d.cts": 'export declare const a: import("../index.js").A',
    // Comments and strings that mention a path are not references.
    "comment.d.mts":
      '/** Example: import a from "/repository/a" */\n// from "/repository/b"\nexport {}',
    "template.d.ts": 'export declare const text: `from "/repository/a" ${string}`',
    "string.d.ts":
      'export declare const path = "/api"\nexport declare const code = "from \\"/repository/a\\""',
  })
  await expectPortableDeclarations(dir)
})

test.each([
  ["a relative path into node_modules", 'import("./node_modules/package/internal").A'],
  ["a path of a package manager", 'import(".bun/package@1.0.0/node_modules/package/internal").A'],
  ["an absolute path", 'import("/repository/dist/internal").A'],
  ["an absolute path in a template type", '`label-${import("/repository/dist/index.mjs").Id}`'],
  ["a path out of the declarations", 'import("../../repository/dist/internal").A'],
])("rejects %s", async (_, type) => {
  await writeFiles(dir, { "nested/value.d.cts": `export declare const a: ${type}` })
  await expect(expectPortableDeclarations(dir)).rejects.toThrow("nested/value.d.cts: ")
})

test("rejects a reference to a file by its absolute path", async () => {
  await writeFiles(dir, {
    "index.d.ts": '/// <reference path="/repository/types.d.ts" />\nexport {}',
  })
  await expect(expectPortableDeclarations(dir)).rejects.toThrow("/repository/types.d.ts")
})

test("rejects a missing output", async () => {
  await writeFiles(dir, { "value.js": "" })
  await expect(expectPortableDeclarations(dir)).rejects.toThrow("no declarations")
})
