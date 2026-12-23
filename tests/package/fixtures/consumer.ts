// Exports values whose inferred types come from the package, so that their declarations must name its types.

import { CommandError, createConsumer, pack } from "npm-consumer"

const packageDirectory = new URL("tiny/", import.meta.url)

export const packTiny = () => pack(packageDirectory)

export const createTinyConsumer = () =>
  createConsumer({ fixtures: new URL("tests/", packageDirectory), package: packageDirectory })

export const getCommandError = (error: unknown) =>
  error instanceof CommandError ? error : undefined
