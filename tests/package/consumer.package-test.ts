// Checks the packed npm-consumer with itself: the sources create a consumer that installs npm-consumer, and the consumer tests another package with it.
// The `test:package` script builds npm-consumer first; contributing/decisions/testing/package-tests-on-sources.md weighs the alternatives.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { join } from "node:path"

import { type Consumer, createConsumer } from "npm-consumer"

let consumer: Consumer

beforeAll(async () => {
  consumer = await createConsumer({
    fixtures: join(import.meta.dirname, "fixtures"),
    // The compiler for `tiny`, which the installed npm-consumer checks.
    dependencies: ["typescript"],
  })
}, 60_000)

afterAll(() => consumer?.dispose())

// The pinned version, and the minimum one that consumers need, as the install section of the user documentation states.
test.each(["typescript", "typescript-6"])(
  "emits declarations of the consumer and type-checks their use with %s",
  compiler => consumer.checkDeclarations({ compiler }),
  60_000,
)

test.each(["typescript", "typescript-6"])(
  "type-checks in a consumer that configures only the ES2022 and DOM libraries with %s",
  compiler =>
    consumer.checkTypes({
      compiler,
      // The DOM library provides `URL` without the types of Node.js or Bun.
      compilerOptions: { target: "es2022", lib: ["es2022", "dom"] },
    }),
  60_000,
)

test.each(["node", "bun"])(
  "tests tiny with the installed npm-consumer on %s",
  async runtime => {
    const { stdout } = await consumer.run(runtime, ["main.mjs"])
    expect(JSON.parse(stdout) as unknown).toEqual({
      output: "9\n",
      typeError: true,
      timedOut: true,
      removed: true,
    })
  },
  60_000,
)
