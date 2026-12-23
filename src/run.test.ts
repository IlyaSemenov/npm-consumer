import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

import { CommandError, maxOutput, runCommand } from "./run"
import { createTemporaryDirectory, removeTemporaryDirectory } from "./temporary"

let cwd: string

beforeAll(async () => {
  cwd = await createTemporaryDirectory()
})

afterAll(() => removeTemporaryDirectory(cwd))

/** Runs a script under Node.js. */
function runScript(code: string, options: Partial<Parameters<typeof runCommand>[1]> = {}) {
  return runCommand(["node", "-e", code], { cwd, ...options })
}

async function getError(promise: Promise<unknown>): Promise<CommandError> {
  const error = await promise.then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(error).toBeInstanceOf(CommandError)
  return error as CommandError
}

/** Waits until a process does not exist. */
async function expectExited(pid: number) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await Bun.sleep(20)
  }
  throw new Error(`Process ${pid} is running.`)
}

test("returns the output and the exit code", async () => {
  expect(await runScript("console.log(process.cwd()); console.error('warning')")).toEqual({
    stdout: `${cwd}\n`,
    stderr: "warning\n",
    exitCode: 0,
  })
})

test("does not block the event loop", async () => {
  using server = Bun.serve({ port: 0, fetch: () => new Response("served") })
  const { stdout } = await runScript(
    `fetch("${server.url.href}").then(r => r.text()).then(console.log)`,
  )
  expect(stdout).toBe("served\n")
})

test("adds environment variables, and removes the ones that load modules of the repository", async () => {
  const { NODE_OPTIONS, NODE_PATH } = process.env
  Object.assign(process.env, { NODE_OPTIONS: "--no-warnings", NODE_PATH: "/repository" })
  try {
    const { stdout } = await runScript(
      "const { ADDED, NODE_OPTIONS, NODE_PATH } = process.env; console.log(ADDED, NODE_OPTIONS, NODE_PATH)",
      { env: { ADDED: "added" } },
    )
    expect(stdout).toBe("added undefined undefined\n")
  } finally {
    for (const [name, value] of Object.entries({ NODE_OPTIONS, NODE_PATH })) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

describe("failures", () => {
  const script = "console.log('output'); console.error('details'); process.exit(3)"

  test("includes the output in the error for a nonzero exit code", async () => {
    const error = await getError(runScript(script))
    expect(error).toMatchObject({ exitCode: 3, stdout: "output\n", stderr: "details\n", cwd })
    expect(error.message).toContain(`exited with code 3 in ${cwd}\noutput\ndetails`)
  })

  test("separates the streams in the message when the output has no trailing newline", async () => {
    const error = await getError(
      runScript(
        "process.stdout.write('output'); process.stderr.write('details'); process.exitCode = 3",
      ),
    )
    expect(error.message).toEndWith("\noutput\ndetails")
  })

  test("returns a nonzero exit code without reject", async () => {
    expect(await runScript(script, { reject: false })).toMatchObject({ exitCode: 3 })
  })

  test("throws when a command cannot start or is killed, also without reject", async () => {
    const missing = await getError(runCommand(["missing-command"], { cwd, reject: false }))
    expect(missing.message).toContain("could not start")
    const killed = await getError(
      runScript("process.kill(process.pid, 'SIGKILL')", { reject: false }),
    )
    expect(killed.message).toContain("was killed by SIGKILL")
  })
})

describe.each(["stdout", "stderr"] as const)("long output on %s", name => {
  /** Writes `length` characters, then keeps running for `delay` milliseconds; finite, so that a broken limit fails the test instead of exhausting the memory. */
  const write = (length: number, delay: number) =>
    runScript(
      `process.${name}.write("first" + "x".repeat(${length - 9}) + "last", () => setTimeout(() => {}, ${delay}))`,
      { reject: false },
    )

  test("is returned whole up to the limit", async () => {
    const result = await write(maxOutput, 0)
    expect(result.exitCode).toBe(0)
    expect(result[name].length).toBe(maxOutput)
  })

  test("kills the command when the limit is exceeded, even with reject: false", async () => {
    const error = await getError(write(maxOutput + 1, 30_000))
    expect(error.message).toContain(`wrote more than ${maxOutput} characters to ${name}`)
    expect(error.exitCode).toBeNull()
    expect(error[name].length).toBe(maxOutput)
  })

  test("keeps only the end in the message of an error", async () => {
    const error = await getError(
      runScript(
        `process.${name}.write("first" + "x".repeat(100_000) + "last"); process.exitCode = 1`,
      ),
    )
    expect(error[name]).toMatch(/^firstx+last$/)
    expect(error.message).toMatch(/characters omitted\]\nx+last$/)
    expect(error.message.length).toBeLessThan(60_000)
  })
})

describe("a command that hangs", () => {
  // The process and its child ignore the first signal.
  const script = `
    process.on("SIGTERM", () => {})
    const child = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "inherit"] })
    child.stdout.once("data", () => { require("node:fs").writeFileSync(process.argv[1], String(child.pid)); console.log("started") })
    setInterval(() => {}, 1000)
  `

  test("is killed with the processes that it started after the timeout", async () => {
    const pidFile = join(cwd, "timeout.pid")
    const error = await getError(
      runCommand(["node", "-e", script, pidFile], { cwd, timeout: 1_000, reject: false }),
    )
    expect(error.message).toContain("timed out after 1000 ms")
    expect(error).toMatchObject({ exitCode: null, stdout: "started\n" })
    await expectExited(Number(await readFile(pidFile, "utf8")))
  })

  test("is killed with the processes that outlive it", async () => {
    const pidFile = join(cwd, "outlived.pid")
    // Unlike its child, the command exits at the first signal, and its child does not hold the output.
    const parent = `
      const child = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)", process.argv[1]], { stdio: "ignore" })
      setInterval(() => {}, 1000)
    `
    const error = await getError(
      runCommand(["node", "-e", parent, pidFile], { cwd, timeout: 1_000 }),
    )
    expect(error.message).toContain("timed out")
    const pid = Number(await readFile(pidFile, "utf8"))
    await expectExited(pid)
  })

  test("is killed when it is aborted", async () => {
    const pidFile = join(cwd, "abort.pid")
    const controller = new AbortController()
    const command = runCommand(["node", "-e", script, pidFile], {
      cwd,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 1_000)
    expect((await getError(command)).message).toContain("was aborted")
    await expectExited(Number(await readFile(pidFile, "utf8")))
  })
})
