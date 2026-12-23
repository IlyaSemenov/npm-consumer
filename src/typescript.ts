import { existsSync } from "node:fs"
import { cp, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { type InstalledPackage, resolveInstalled } from "./dependencies"
import { splitDiagnostics } from "./diagnostics"
import { copyDirectory } from "./files"
import { readManifest } from "./pack"
import { expectPortableDeclarations } from "./portability"
import { CommandError, type RunOptions, type RunResult } from "./run"

/** Options that choose how to run the TypeScript compiler. */
interface CompilerOptions extends Pick<RunOptions, "timeout"> {
  /** Name of the TypeScript package installed in your repository, such as `typescript-6` of `npm:typescript@6.0.3`; `typescript` by default. */
  compiler?: string
}

/** Options of {@link Consumer.tsc}. */
export interface TscOptions extends CompilerOptions, Pick<RunOptions, "reject"> {
  /** Path of the TypeScript configuration in the consumer; `tsconfig.json` by default. */
  project?: string
}

/** Options of {@link Consumer.checkTypes}. */
export interface CheckTypesOptions extends CompilerOptions {
  /**
   * Compiler options to add to the default ones, which are strict and check the declarations of libraries.
   *
   * The checks control the output themselves, and ignore options that change it or turn off the checks: `outDir`, `declarationDir`, and `noCheck`.
   */
  compilerOptions?: Record<string, unknown>
  /** Modules to check, as in `tsconfig.json`, never the ones of `declaration-consumer`, which need emitted declarations; the modules at the root of the consumer by default. */
  include?: string[]
  /** Modules to leave out of `include`. */
  exclude?: string[]
  /**
   * Packages whose own declarations have errors, which do not fail the check.
   *
   * Errors in the modules of the consumer and in the package under test always fail it, even when they mention a type of these packages.
   */
  ignoreDependencyErrors?: string[]
}

/** Options of {@link Consumer.checkDeclarations}. */
export interface CheckDeclarationsOptions extends CheckTypesOptions {
  /** Directory of the consumer with the modules that use the emitted declarations, which they import from `../declarations/`; `declaration-consumer` by default, if it exists. */
  declarationConsumer?: string
}

/** What the checks need to know about a consumer. */
export interface TypeScriptContext {
  /** Directory of the consumer. */
  dir: string
  /** Name of the package under test. */
  packageName: string | undefined
  /** Directories of the user's repository to find compilers from. */
  repository: string[]
  /** Packages of the user's repository that the consumer links. */
  linked: InstalledPackage[]
  run(command: readonly string[], options: RunOptions & { cwd: string }): Promise<RunResult>
}

/** Directory of the consumer that holds the copies that the checks compile; TypeScript skips it because its name starts with a dot. */
const checksDirectory = ".npm-consumer"

/** Default directory of the consumer with the modules that use the emitted declarations. */
const defaultDeclarationConsumer = "declaration-consumer"

const configFile = "tsconfig.npm-consumer.json"

const defaultCompilerOptions = {
  module: "nodenext",
  target: "esnext",
  strict: true,
  exactOptionalPropertyTypes: true,
  skipLibCheck: false,
  // Node.js requires to import modules by their file names.
  allowImportingTsExtensions: true,
  // The DOM library declares `console` and `URL` instead of the types of Node.js, which the declarations of the package under test must not need silently.
  lib: ["esnext", "dom"],
  types: [],
  rootDir: ".",
}

/** Options that do not apply to the checks, whatever the user passes: they would skip the checks or move the output. */
const removedCompilerOptions = {
  noCheck: undefined,
  declarationDir: undefined,
  outDir: undefined,
}

/** Modules at the root of the consumer; without listed extensions, the compiler itself chooses the files that it supports, such as `.tsx`. */
const defaultInclude = ["*"]

/** Returns the command that runs a compiler of the user's repository. */
async function getCompilerCommand(context: TypeScriptContext, compiler = "typescript") {
  const directory = await resolveInstalled(compiler, context.repository)
  const { bin } = (await readManifest(directory)) as { bin?: Record<string, string> }
  if (!bin?.tsc) throw new Error(`The package ${compiler} at ${directory} has no tsc.`)
  return ["node", join(directory, bin.tsc)]
}

/** Runs the compiler on a configuration of the consumer itself. */
export async function runTsc(context: TypeScriptContext, options: TscOptions = {}) {
  const { compiler, project = "tsconfig.json", ...runOptions } = options
  const command = await getCompilerCommand(context, compiler)
  return context.run([...command, "-p", project, "--pretty", "false"], {
    cwd: context.dir,
    ...runOptions,
  })
}

/** Compiles the TypeScript project in `cwd` with a generated configuration, throwing on errors that the options do not ignore. */
async function compile(
  context: TypeScriptContext,
  cwd: string,
  config: { compilerOptions: Record<string, unknown>; include: string[]; exclude: string[] },
  options: CheckTypesOptions,
) {
  const { compiler, ignoreDependencyErrors = [], timeout } = options
  const { packageName } = context
  if (packageName !== undefined && ignoreDependencyErrors.includes(packageName)) {
    throw new TypeError(`The errors of ${packageName}, the package under test, cannot be ignored.`)
  }
  await writeFile(join(cwd, configFile), JSON.stringify(config, null, 2))
  const compilerCommand = await getCompilerCommand(context, compiler)
  const command = [...compilerCommand, "-p", configFile, "--pretty", "false"]
  const { stdout, stderr, exitCode } = await context.run(command, {
    cwd,
    reject: false,
    ...(timeout !== undefined && { timeout }),
  })
  if (exitCode === 0) return

  const { ignored, rest } = splitDiagnostics(stdout, {
    cwd,
    ignored: ignoreDependencyErrors,
    linked: context.linked,
  })
  // The compiler exits with 2 after it reports errors and finishes, and with 1 when it skips the output because of them; TypeScript 7.0, unlike 6.0 and 7.1, also exits with 1 when there is nothing to emit.
  const finished = exitCode === 2 || (exitCode === 1 && config.compilerOptions.noEmit === true)
  if (finished && ignored.length > 0 && rest.length === 0 && stderr.trim() === "") return
  const onlyRest = rest.length > 0 && ignored.length > 0
  throw new CommandError(
    onlyRest
      ? `exited with code ${exitCode} (ignored ${ignored.length} dependency diagnostics)`
      : `exited with code ${exitCode}`,
    { command, cwd, stdout: onlyRest ? `${rest.join("\n")}\n` : stdout, stderr, exitCode },
  )
}

/** Number of checks of each project, to give each check a directory of its own. */
const checkCounts = new WeakMap<TypeScriptContext, number>()

/** Copies the consumer into a directory of its own, so that checks can run at the same time and never see the output of each other, without the modules that need emitted declarations. */
async function createCheckDirectory(context: TypeScriptContext, excluded: string[] = []) {
  const count = (checkCounts.get(context) ?? 0) + 1
  checkCounts.set(context, count)
  // Inside of the consumer, where the compiler finds its installed packages.
  const dir = join(context.dir, checksDirectory, String(count))
  await copyDirectory(context.dir, join(dir, "project"), [
    checksDirectory,
    defaultDeclarationConsumer,
    ...excluded,
  ])
  return dir
}

/** Type-checks the modules of the consumer without emitting anything. */
export async function checkTypes(context: TypeScriptContext, options: CheckTypesOptions = {}) {
  const { compilerOptions, include = defaultInclude, exclude = [] } = options
  const dir = await createCheckDirectory(context)
  await compile(
    context,
    join(dir, "project"),
    {
      compilerOptions: {
        ...defaultCompilerOptions,
        ...compilerOptions,
        ...removedCompilerOptions,
        noEmit: true,
      },
      include,
      exclude,
    },
    options,
  )
}

/** Emits the declarations of the modules of the consumer, and type-checks them together with the modules that use them. */
export async function checkDeclarations(
  context: TypeScriptContext,
  options: CheckDeclarationsOptions = {},
) {
  const { compilerOptions, include = defaultInclude, exclude = [], declarationConsumer } = options
  const consumerName = declarationConsumer ?? defaultDeclarationConsumer
  const dir = await createCheckDirectory(context, [consumerName])
  const project = join(dir, "project")
  // The modules that use the declarations are checked apart from the sources of the declarations, which would otherwise hide errors.
  const downstream = join(dir, "downstream")
  const declarations = join(downstream, "declarations")
  await mkdir(declarations, { recursive: true })
  await compile(
    context,
    project,
    {
      compilerOptions: {
        ...defaultCompilerOptions,
        ...compilerOptions,
        ...removedCompilerOptions,
        noEmit: false,
        declaration: true,
        emitDeclarationOnly: true,
        // The compiler must also emit when it finds errors that the options ignore.
        noEmitOnError: false,
        outDir: declarations,
      },
      include,
      exclude,
    },
    options,
  )

  await expectPortableDeclarations(declarations)
  await cp(join(context.dir, "package.json"), join(downstream, "package.json"))
  const consumerSource = join(context.dir, consumerName)
  if (declarationConsumer !== undefined || existsSync(consumerSource)) {
    await copyDirectory(consumerSource, join(downstream, "consumer"))
  }
  const downstreamOptions: Record<string, unknown> = {
    ...defaultCompilerOptions,
    ...compilerOptions,
    ...removedCompilerOptions,
    noEmit: true,
    rootDir: ".",
  }
  await compile(
    context,
    downstream,
    {
      compilerOptions: downstreamOptions,
      include: ["declarations", "consumer"],
      exclude: [],
    },
    options,
  )
}
