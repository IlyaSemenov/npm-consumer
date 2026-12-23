import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { join } from "node:path"

import { type ConsumerOptions, createConsumer } from "./consumer"
import { createRepository, type Files } from "./testing"

// Several compilers run at the same time, which takes long on a slow machine.
setDefaultTimeout(60_000)

const compilers = ["typescript", "typescript-6"]

/** Declarations of an installed package. */
function createDeclarationFiles(name: string, declarations: string): Files {
  return {
    [`node_modules/${name}/package.json`]: { name, version: "1.0.0", types: "./index.d.ts" },
    [`node_modules/${name}/index.d.ts`]: declarations,
  }
}

const manifest = { name: "tested", version: "1.0.0", type: "module", types: "./index.d.ts" }

/** Creates a consumer of a package with `declarations` from `files` of the repository. */
async function createTypeConsumer(
  declarations: string,
  files: Files,
  options: { manifest?: object } & Partial<ConsumerOptions> = {},
) {
  const { manifest: extraManifest, ...consumerOptions } = options
  const repository = await createRepository({
    "package.json": { ...manifest, ...extraManifest },
    "index.d.ts": declarations,
    "index.js": "",
    ...files,
  })
  const consumer = await createConsumer({
    fixtures: join(repository.dir, "fixtures"),
    package: repository.dir,
    ...consumerOptions,
  })
  const dispose = async () => {
    await consumer.dispose()
    await repository[Symbol.asyncDispose]()
  }
  return Object.assign(consumer, { [Symbol.asyncDispose]: dispose })
}

describe.concurrent.each(compilers)("%s", compiler => {
  test("emits the declarations of the consumer and checks their use", async () => {
    await using consumer = await createTypeConsumer(
      "export interface Shape { side: number }\nexport declare function createShape(): Shape",
      {
        "fixtures/shape.ts":
          'import { createShape } from "tested"\nexport const shape = createShape()',
        "fixtures/common.cts": "export const answer = 42",
        "fixtures/declaration-consumer/shape.ts":
          'import { shape } from "../declarations/shape.js"\nexport const side: number = shape.side\n// @ts-expect-error The side is a number.\nexport const text: string = shape.side',
      },
    )
    await consumer.checkTypes({ compiler })
    await consumer.checkDeclarations({ compiler })
  })

  test("rejects an incorrect use of the declarations", async () => {
    await using consumer = await createTypeConsumer("export declare const side: number", {
      "fixtures/side.ts": 'import { side } from "tested"\nexport const copy = side',
      "fixtures/declaration-consumer/side.ts":
        'import { copy } from "../declarations/side.js"\nexport const text: string = copy',
    })
    await consumer.checkTypes({ compiler })
    await expect(consumer.checkDeclarations({ compiler })).rejects.toThrow("TS2322")
  })

  test("checks modules with JSX", async () => {
    const jsx = `declare global {
  namespace JSX {
    interface Element { html: string }
    interface IntrinsicElements { b: { title: string } }
  }
}`
    await using consumer = await createTypeConsumer("export declare const side: number", {
      "fixtures/title.tsx": `import { side } from "tested"\n${jsx}\nexport const title = <b title="text" />\nexport const copy = side`,
      "fixtures/invalid/title.tsx": 'import "../title.tsx"\nexport const title = <b title={1} />',
      "fixtures/declaration-consumer/side.tsx":
        'import { copy } from "../declarations/title.js"\nexport const side: number = copy\nexport const title = <b title="text" />',
      "fixtures/invalid-consumer/side.tsx":
        'import { copy } from "../declarations/title.js"\nexport const text: string = copy',
    })
    const options = { compiler, compilerOptions: { jsx: "preserve" } }
    await consumer.checkTypes(options)
    await expect(consumer.checkTypes({ ...options, include: ["invalid/*.tsx"] })).rejects.toThrow(
      "TS2322",
    )
    await consumer.checkDeclarations(options)
    await expect(
      consumer.checkDeclarations({ ...options, declarationConsumer: "invalid-consumer" }),
    ).rejects.toThrow("TS2322")
  })

  test("rejects a missing export", async () => {
    await using consumer = await createTypeConsumer("export {}", {
      "fixtures/main.ts": 'import { missing } from "tested"\nexport const value: unknown = missing',
    })
    await expect(consumer.checkTypes({ compiler })).rejects.toThrow("missing")
  })

  test("rejects a use of declarations that imports the sources of the consumer", async () => {
    await using consumer = await createTypeConsumer("export {}", {
      "fixtures/value.ts": "export const value = 1",
      "fixtures/declaration-consumer/value.ts": 'export { value } from "../value.js"',
    })
    await expect(consumer.checkDeclarations({ compiler })).rejects.toThrow("TS2307")
  })

  test("rejects declarations that name a type by its path in node_modules", async () => {
    await using consumer = await createTypeConsumer(
      'import type { Hidden } from "./internal.js"\nexport declare function getHidden(): Hidden',
      {
        "internal.d.ts": "export interface Hidden { value: number }",
        "fixtures/hidden.ts":
          'import { getHidden } from "tested"\nexport const hidden = getHidden()',
      },
      { manifest: { exports: { ".": "./index.js" } } },
    )
    await consumer.checkTypes({ compiler })
    await expect(consumer.checkDeclarations({ compiler })).rejects.toThrow(
      /TS2883|TS2742|non-portable/,
    )
  })

  test("rejects declarations that need a type of a dependency that the package under test does not export", async () => {
    await using consumer = await createTypeConsumer(
      'import type { Item } from "regular"\nexport declare function getItem(): Item',
      {
        ...createDeclarationFiles("regular", "export interface Item { id: number }"),
        "fixtures/item.ts": 'import { getItem } from "tested"\nexport const item = getItem()',
      },
      { manifest: { dependencies: { regular: "^1.0.0" } } },
    )
    await consumer.checkTypes({ compiler })
    await expect(consumer.checkDeclarations({ compiler })).rejects.toThrow(
      /TS2883|TS2742|non-portable/,
    )
  })

  test("rejects a use of old declarations that the consumer contains", async () => {
    await using consumer = await createTypeConsumer("export {}", {
      "fixtures/value.ts": "export const value = 1",
      "fixtures/declarations/removed.d.ts": "export declare const removed: number",
      "fixtures/declaration-consumer/removed.ts":
        'export { removed } from "../declarations/removed.js"',
    })
    await expect(consumer.checkDeclarations({ compiler })).rejects.toThrow("TS2307")
  })
})

// TypeScript 7.0 is checked besides the pinned version because the README promises to support it, and only it exits with 1 rather than 2 when it finds errors and has nothing to emit.
describe.concurrent.each([...compilers, "typescript-7.0"])(
  "errors in the declarations of a dependency with %s",
  compiler => {
    const files = {
      ...createDeclarationFiles(
        "broken",
        "export interface Item { id: number }\nexport declare const item: Missing",
      ),
      "fixtures/item.ts": 'import { getItem } from "tested"\nexport const item = getItem()',
      "fixtures/declaration-consumer/item.ts":
        'import { item } from "../declarations/item.js"\nexport const id: number = item.id',
    }
    const options = { manifest: { peerDependencies: { broken: "*" } } }
    const declarations =
      'import type { Item } from "broken"\nexport declare function getItem(): Item'

    test("fail the checks unless they are ignored", async () => {
      await using consumer = await createTypeConsumer(declarations, files, options)
      await expect(consumer.checkTypes({ compiler })).rejects.toThrow("Missing")
      await expect(consumer.checkDeclarations({ compiler })).rejects.toThrow("Missing")
      await consumer.checkTypes({ compiler, ignoreDependencyErrors: ["broken"] })
      await consumer.checkDeclarations({ compiler, ignoreDependencyErrors: ["broken"] })
    })

    test("do not hide the errors of the package under test and of the consumer", async () => {
      await using consumer = await createTypeConsumer(
        `${declarations}\nexport declare const own: OwnMissing`,
        { ...files, "fixtures/wrong.ts": 'export const wrong: number = "text"' },
        options,
      )
      for (const check of [consumer.checkTypes, consumer.checkDeclarations]) {
        const message = await check({ compiler, ignoreDependencyErrors: ["broken"] }).then(
          () => "",
          (error: Error) => error.message,
        )
        expect(message).toContain("OwnMissing")
        expect(message).toContain("wrong.ts")
        expect(message).not.toContain("'Missing'")
      }
    })
  },
)

describe.concurrent("options", () => {
  let consumer: Awaited<ReturnType<typeof createTypeConsumer>>

  beforeAll(async () => {
    consumer = await createTypeConsumer("export {}", {
      "fixtures/optional.ts": "export const options: { value?: number } = { value: undefined }",
      "fixtures/separate/value.ts": "export const value = 1",
      "fixtures/separate-consumer/value.ts":
        'import { value } from "../declarations/separate/value.js"\nexport const copy: string = value',
      "fixtures/tsconfig.custom.json": {
        compilerOptions: { noEmit: true, strict: true, types: [] },
        files: ["optional.ts"],
      },
    })
  })

  afterAll(() => consumer?.[Symbol.asyncDispose]())

  test("compilerOptions override individual defaults", async () => {
    await expect(consumer.checkTypes()).rejects.toThrow("exactOptionalPropertyTypes")
    await consumer.checkTypes({ compilerOptions: { exactOptionalPropertyTypes: false } })
  })

  test("compilerOptions cannot turn the checks off", async () => {
    const options = { compilerOptions: { noCheck: true, exactOptionalPropertyTypes: true } }
    await expect(consumer.checkTypes(options)).rejects.toThrow("exactOptionalPropertyTypes")
    await expect(consumer.checkDeclarations(options)).rejects.toThrow("exactOptionalPropertyTypes")
    // The error is only in the module that uses the declarations.
    const downstream = { include: ["separate/*.ts"], declarationConsumer: "separate-consumer" }
    await expect(consumer.checkDeclarations({ ...options, ...downstream })).rejects.toThrow(
      "TS2322",
    )
  })

  test("compiler chooses the package whose tsc runs", async () => {
    await using consumer = await createTypeConsumer("export {}", {
      "node_modules/fake-compiler/package.json": {
        name: "typescript",
        version: "1.0.0",
        bin: { tsc: "./tsc.cjs" },
      },
      "node_modules/fake-compiler/tsc.cjs": "console.log('fake', process.argv.slice(2).join(' '))",
      "fixtures/value.ts": "",
    })
    const { stdout } = await consumer.tsc({ compiler: "fake-compiler" })
    expect(stdout).toBe("fake -p tsconfig.json --pretty false\n")
    await expect(consumer.checkDeclarations({ compiler: "fake-compiler" })).rejects.toThrow(
      "no declarations",
    )
  })

  test("include and exclude choose the modules", async () => {
    await consumer.checkTypes({ include: ["separate/*.ts"] })
    await consumer.checkTypes({ include: ["**/value.ts"], exclude: ["separate-consumer"] })
  })

  test("include never matches the modules of declaration-consumer", async () => {
    await using consumer = await createTypeConsumer("export {}", {
      "fixtures/value.ts": "export const value = 1",
      "fixtures/declaration-consumer/value.ts":
        'import { value } from "../declarations/value.js"\nexport const copy: number = value',
      "fixtures/other-consumer/value.ts":
        'import { value } from "../declarations/value.js"\nexport const copy: number = value',
    })
    const options = { include: ["**/*.ts"], exclude: ["other-consumer"] }
    await Promise.all([
      consumer.checkTypes(options),
      consumer.checkDeclarations(options),
      consumer.checkDeclarations({ ...options, declarationConsumer: "other-consumer" }),
    ])
  })

  test("declarationConsumer chooses the modules that use the declarations", async () => {
    const options = { include: ["separate/*.ts"] }
    await consumer.checkDeclarations(options)
    await expect(
      consumer.checkDeclarations({ ...options, declarationConsumer: "separate-consumer" }),
    ).rejects.toThrow("TS2322")
  })

  test("declarationConsumer is excluded from the emit by nested and equivalent relative paths", async () => {
    await using consumer = await createTypeConsumer("export {}", {
      "fixtures/value.ts": "export const value = 1",
      "fixtures/nested/downstream/value.ts":
        'import { value } from "../declarations/value.js"\nexport const copy: number = value',
    })
    await Promise.all(
      ["nested/downstream", "./nested/downstream", "nested/downstream/"].map(declarationConsumer =>
        consumer.checkDeclarations({ include: ["**/*.ts"], declarationConsumer }),
      ),
    )
  })

  test("tsc runs a configuration of the consumer", async () => {
    expect(await consumer.tsc({ project: "tsconfig.custom.json" })).toMatchObject({ exitCode: 0 })
    await expect(consumer.tsc({ project: "missing.json" })).rejects.toThrow("missing.json")
  })

  test("the errors of the package under test cannot be ignored", async () => {
    await expect(consumer.checkTypes({ ignoreDependencyErrors: ["tested"] })).rejects.toThrow(
      "cannot be ignored",
    )
  })
})

test("checks run at the same time", async () => {
  await using consumer = await createTypeConsumer("export declare const value: number", {
    "fixtures/value.ts": 'import { value } from "tested"\nexport const copy = value',
    "fixtures/declaration-consumer/value.ts":
      'import { copy } from "../declarations/value.js"\nexport const value: number = copy',
  })
  await Promise.all(
    [...compilers, ...compilers].map(compiler => consumer.checkDeclarations({ compiler })),
  )
})
