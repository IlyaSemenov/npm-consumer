import { type ChildProcess, spawn } from "node:child_process"
import { setTimeout as setTimeoutAsync } from "node:timers/promises"

/** Options of a command. */
export interface RunOptions {
  /**
   * Environment variables to add to the ones that the command inherits from the current process.
   *
   * The command does not inherit `NODE_OPTIONS` and `NODE_PATH`, which can load modules of your repository; pass them here if it needs them.
   */
  env?: Record<string, string>
  /** Time limit in milliseconds, after which the command is killed with the processes that it started, except detached ones; 60 seconds by default. */
  timeout?: number
  /** Whether a nonzero exit code causes the command to reject; `true` by default. A timeout, a signal, more than 33,554,432 characters in `stdout` or in `stderr`, and a command that cannot start always do. */
  reject?: boolean
}

/** Outcome of a command. */
export interface RunResult {
  stdout: string
  stderr: string
  exitCode: number
}

/** Number of characters of each output stream that the message of an error includes, for test runners to print it. */
const maxMessageOutput = 50_000

/** Returns the output for the message of an error: the end of a long one, where commands usually report why they fail. */
function getOutputEnd(output: string): string {
  const omitted = output.length - maxMessageOutput
  return omitted > 0 ? `[${omitted} characters omitted]\n${output.slice(omitted)}` : output
}

/** Error of a command that could not start, exited with a nonzero code, or was killed; its message includes `stdout` and `stderr`, or only the end of each when it is long. */
export class CommandError extends Error {
  override name = "CommandError"
  /** The command with its arguments. */
  readonly command: readonly string[]
  readonly cwd: string
  readonly stdout: string
  readonly stderr: string
  /** `null` when the command did not exit by itself. */
  readonly exitCode: number | null

  constructor(
    outcome: string,
    details: {
      command: readonly string[]
      cwd: string
      stdout: string
      stderr: string
      exitCode: number | null
      cause?: unknown
    },
  ) {
    const { command, cwd, stdout, stderr, exitCode, cause } = details
    super(
      [`${command.join(" ")} ${outcome} in ${cwd}`, getOutputEnd(stdout), getOutputEnd(stderr)]
        .map(part => part.trimEnd())
        .filter(part => part !== "")
        .join("\n"),
      cause === undefined ? undefined : { cause },
    )
    this.command = command
    this.cwd = cwd
    this.stdout = stdout
    this.stderr = stderr
    this.exitCode = exitCode
  }
}

/** Time that a killed command has to exit before it is killed forcibly, in milliseconds. */
const killGracePeriod = 1_000

/** Number of characters that a command can write to each output stream, so that one that writes endlessly does not exhaust the memory before its timeout. */
export const maxOutput = 32 * 1024 * 1024

/** Variables that make Node.js resolve or load modules of the user's repository. */
const leakingVariables = ["NODE_OPTIONS", "NODE_PATH"]

/** Waits until `deadline` for the processes of the group of a killed command to exit, then kills the remaining ones forcibly. */
async function finishKilling(child: ChildProcess, deadline: number) {
  if (child.pid === undefined || process.platform === "win32") return
  while (Date.now() < deadline) {
    try {
      process.kill(-child.pid, 0)
    } catch {
      return
    }
    await setTimeoutAsync(20)
  }
  killTree(child, "SIGKILL")
}

/** Commands that are running, to kill when the current process exits. */
const running = new Set<ChildProcess>()

function killRunning() {
  for (const child of running) killTree(child, "SIGKILL")
}

/** Sends a signal to a command and to the processes that it started. */
function killTree(child: ChildProcess, signal: NodeJS.Signals) {
  if (child.pid === undefined) return
  if (process.platform === "win32") {
    child.kill(signal)
    return
  }
  try {
    // The command leads a process group of its own.
    process.kill(-child.pid, signal)
  } catch {
    // The group has already exited.
  }
}

/**
 * Runs a command in `cwd` without blocking the event loop.
 *
 * `signal` kills the command as the timeout does.
 */
export async function runCommand(
  command: readonly string[],
  options: RunOptions & { cwd: string; signal?: AbortSignal | undefined },
): Promise<RunResult> {
  const { cwd, timeout = 60_000, reject = true, signal } = options
  const [file, ...args] = command
  if (file === undefined) throw new TypeError("The command is empty.")
  signal?.throwIfAborted()

  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const name of leakingVariables) delete env[name]
  Object.assign(env, options.env)

  const child = spawn(file, args, {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    // Starts a process group, so that a timeout also kills the processes that the command started.
    detached: process.platform !== "win32",
  })
  if (running.size === 0) process.once("exit", killRunning)
  running.add(child)

  let killReason: string | undefined
  let killDeadline = 0
  let forcedKill: NodeJS.Timeout | undefined
  const kill = (reason: string) => {
    if (killReason !== undefined) return
    killReason = reason
    killDeadline = Date.now() + killGracePeriod
    killTree(child, "SIGTERM")
    forcedKill = setTimeout(() => {
      killTree(child, "SIGKILL")
      // A process that left the group may still hold the pipes, which would keep the command from closing.
      child.stdout.destroy()
      child.stderr.destroy()
    }, killGracePeriod)
  }

  const output = { stdout: "", stderr: "" }
  for (const name of ["stdout", "stderr"] as const) {
    child[name].setEncoding("utf8").on("data", (chunk: string) => {
      const available = maxOutput - output[name].length
      output[name] += chunk.slice(0, available)
      if (chunk.length > available) kill(`wrote more than ${maxOutput} characters to ${name}`)
    })
  }

  const abort = () => kill("was aborted")
  const timer = setTimeout(() => kill(`timed out after ${timeout} ms`), timeout)
  signal?.addEventListener("abort", abort)

  try {
    const { exitCode, exitSignal, error } = await new Promise<{
      exitCode: number | null
      exitSignal?: NodeJS.Signals | null
      error?: Error
    }>(resolve => {
      child.once("error", error => resolve({ exitCode: null, error }))
      // Unlike `exit`, `close` follows the end of the output.
      child.once("close", (exitCode, exitSignal) => resolve({ exitCode, exitSignal }))
    })
    // The command can exit before the processes that it started.
    if (killReason !== undefined) await finishKilling(child, killDeadline)
    const fail = (outcome: string, cause?: unknown) =>
      new CommandError(outcome, { command, cwd, ...output, exitCode, cause })
    if (error) throw fail(`could not start (${error.message})`, error)
    if (killReason !== undefined) throw fail(killReason)
    if (exitCode === null) throw fail(`was killed by ${exitSignal}`)
    if (reject && exitCode !== 0) throw fail(`exited with code ${exitCode}`)
    return { ...output, exitCode }
  } finally {
    clearTimeout(timer)
    clearTimeout(forcedKill)
    signal?.removeEventListener("abort", abort)
    running.delete(child)
    if (running.size === 0) process.off("exit", killRunning)
  }
}
