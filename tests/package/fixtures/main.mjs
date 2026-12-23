// Tests the package of `tiny/` as a user of npm-consumer does, and prints the outcome.

import { existsSync } from "node:fs"

import { createTinyConsumer, getCommandError } from "./consumer.ts"

/** Returns the message of the CommandError that a promise rejects with. */
const getMessage = promise =>
  promise.then(
    () => undefined,
    error => getCommandError(error)?.message,
  )

const consumer = await createTinyConsumer()
let output, typeError, timeout
try {
  output = (await consumer.run("node", ["main.js"])).stdout
  await consumer.checkDeclarations()
  typeError = await getMessage(consumer.checkTypes({ include: ["invalid/*.ts"] }))
  timeout = await getMessage(
    consumer.run("node", ["-e", "setInterval(() => {}, 1000)"], { timeout: 500 }),
  )
} finally {
  // The outer consumer does not contain the project of this one.
  await consumer.dispose()
}

console.log(
  JSON.stringify({
    output,
    typeError: typeError?.includes("TS2345"),
    timedOut: timeout?.includes("timed out"),
    removed: !existsSync(consumer.dir),
  }),
)
