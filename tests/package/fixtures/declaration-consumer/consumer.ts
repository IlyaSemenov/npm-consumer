// Uses the modules of the consumer through their emitted declarations; each checked call stays on one line, where every version of TypeScript reports its error.

import { createTinyConsumer, getCommandError, packTiny } from "../declarations/consumer.js"

await using consumer = await createTinyConsumer()
const { stdout, exitCode } = await consumer.run("node", ["main.js"], { timeout: 1_000 })
export const result: [string, number] = [stdout, exitCode]

await using packed = await packTiny()
export const version: string = packed.manifest.version

export const exitCodeOfError: number | null | undefined = getCommandError(undefined)?.exitCode

// @ts-expect-error The arguments are an array.
await consumer.run("node", "main.js")
