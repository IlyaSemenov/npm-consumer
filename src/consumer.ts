import { existsSync } from "node:fs"
import { mkdir, realpath, stat, writeFile } from "node:fs/promises"
import { delimiter, dirname, join, resolve } from "node:path"

import {
  expectFittingVersions,
  findInstalled,
  getDeclaredDependencies,
  getInstalledSpecifier,
  type InstalledPackage,
  link,
  resolveInstalled,
} from "./dependencies"
import { completeAll, copyDirectory, isWithin } from "./files"
import { extract, type PackedPackage, packInto, readManifest, type Tarball, toPath } from "./pack"
import { runCommand, type RunOptions, type RunResult } from "./run"
import { createTemporaryDirectory, removeTemporaryDirectory } from "./temporary"
import {
  checkDeclarations,
  type CheckDeclarationsOptions,
  checkTypes,
  type CheckTypesOptions,
  runTsc,
  type TscOptions,
  type TypeScriptContext,
} from "./typescript"

/** Options of {@link createConsumer}. */
export interface ConsumerOptions {
  /** Directory with the files of the consumer, without `node_modules`; its `package.json` is optional. */
  fixtures: string | URL
  /**
   * Package under test: its directory, already built, or the result of {@link pack}; the current directory by default.
   *
   * With `false`, npm-consumer packs nothing and adds no package under test.
   */
  package?: string | URL | PackedPackage | false
  /**
   * Packages that the fixtures use besides the package under test, at the versions that your repository has installed.
   *
   * An object maps the names in the consumer to the names in your repository, such as `{ "vue-router": "vue-router-4" }`.
   * The required peer dependencies of the package under test need no listing; an optional peer dependency does.
   * Without `install`, the fixtures can import a regular dependency of the package under test only when it is listed.
   */
  dependencies?: readonly string[] | Readonly<Record<string, string>>
  /**
   * Directories of the consumer whose modules import a separate copy of the package under test, such as `["shared"]`; the other modules import the main one.
   *
   * Each directory gets a copy of its own, and the copies share the linked dependencies.
   * The directories must exist after `prepare`.
   * The option needs a package under test, and cannot be combined with `install`.
   */
  copies?: readonly string[]
  /**
   * Command that installs the packages of the consumer, such as `["npm", "install"]`.
   *
   * Without it, the consumer links the packages that your repository has installed, which is faster and needs no network.
   * Their versions must fit the ranges that the package under test declares, but the ranges of its dependencies and the layout of `node_modules` are not checked.
   */
  install?: readonly string[]
  /** Changes the files of the consumer before its packages are installed; receives its directory. */
  prepare?: (dir: string) => void | Promise<void>
}

/** Options of {@link Consumer.run}. */
export interface ConsumerRunOptions extends RunOptions {
  /** Working directory relative to the consumer; its root by default. */
  cwd?: string
}

/** Temporary project that uses the package under test as its users do. Its methods can run at the same time. */
export interface Consumer extends AsyncDisposable {
  /** Directory of the consumer. */
  readonly dir: string
  /**
   * Runs a command in the consumer.
   *
   * It adds `node_modules/.bin` of the consumer to the start of the inherited `PATH`; `PATH` of `env` replaces both.
   */
  run(command: string, args?: readonly string[], options?: ConsumerRunOptions): Promise<RunResult>
  /** Type-checks the modules of the consumer. */
  checkTypes(options?: CheckTypesOptions): Promise<void>
  /**
   * Emits the declarations of the modules of the consumer, and type-checks them together with the modules that use them.
   *
   * It fails when a declaration cannot name a type of the package under test, or uses an installation-specific path to name it.
   */
  checkDeclarations(options?: CheckDeclarationsOptions): Promise<void>
  /** Runs the TypeScript compiler on a configuration of the consumer. */
  tsc(options?: TscOptions): Promise<RunResult>
  /** Kills the running commands and removes the consumer. */
  dispose(): Promise<void>
}

/** Time limit of the installation, in milliseconds. */
const installTimeout = 300_000

/**
 * Creates a temporary consumer project from fixtures, and installs the packed package under test in it.
 *
 * Call `dispose()` after use, or declare the consumer with `await using`.
 */
export async function createConsumer(options: ConsumerOptions): Promise<Consumer> {
  const { dependencies = [], copies = [], install, prepare } = options
  if (copies.length > 0) {
    if (options.package === false) {
      throw new TypeError("`copies` needs a package under test, but `package` is `false`.")
    }
    if (install) throw new TypeError("`copies` cannot be combined with `install`.")
  }
  const fixtures = toPath(options.fixtures)
  const requested = Array.isArray(dependencies)
    ? Object.fromEntries((dependencies as readonly string[]).map(name => [name, name]))
    : (dependencies as Readonly<Record<string, string>>)

  const root = await createTemporaryDirectory()
  const dir = join(root, "consumer")
  const controller = new AbortController()
  const { signal } = controller
  try {
    const tarball = await getTarball(options.package, join(root, "package"), signal)
    if (tarball && Object.hasOwn(requested, tarball.manifest.name)) {
      throw new TypeError(
        `The dependencies must not list ${tarball.manifest.name}, the package under test.`,
      )
    }
    const repository = [fixtures, tarball?.directory ?? process.cwd()]

    await copyDirectory(fixtures, dir)
    const own: InstalledPackage[] = await Promise.all(
      Object.entries(requested).map(async ([name, source]) => ({
        name,
        directory: await resolveInstalled(source, repository),
      })),
    )
    await writeManifest(dir, install ? { tarball, own } : undefined)
    await prepare?.(dir)

    let linked: InstalledPackage[] = []
    if (install) {
      await runCommand(install, { cwd: dir, timeout: installTimeout, signal })
    } else {
      linked = await linkPackages({ root, dir, tarball, own, copies })
    }
    return createHandle({ root, dir, controller }, tarball, repository, linked)
  } catch (error) {
    await removeTemporaryDirectory(root)
    throw error
  }
}

/** Returns the tarball of the package under test, packing it into `target` when needed. */
async function getTarball(
  source: ConsumerOptions["package"] = ".",
  target: string,
  signal: AbortSignal,
): Promise<Tarball | undefined> {
  if (source === false) return undefined
  if (typeof source === "string" || source instanceof URL) {
    return packInto(toPath(source), target, signal)
  }
  return source
}

/** Writes the manifest of the consumer over the one of its fixtures; `installed` are the packages for a package manager to install. */
async function writeManifest(
  dir: string,
  installed: { tarball: Tarball | undefined; own: InstalledPackage[] } | undefined,
) {
  const fixture: Record<string, unknown> = existsSync(join(dir, "package.json"))
    ? await readManifest(dir)
    : {}
  const manifest = { private: true, type: "module", ...fixture }
  if (installed) {
    const { tarball, own } = installed
    const dependencies = { ...(fixture.dependencies as Record<string, string> | undefined) }
    if (tarball) {
      // The consumer installs the peer dependencies itself, as the users of the package under test do; the package manager resolves the regular ones.
      for (const name of getDeclaredDependencies(tarball.manifest).peers) {
        if (name in dependencies || own.some(item => item.name === name)) continue
        const directory = await resolveInstalled(name, [tarball.directory])
        dependencies[name] = await getInstalledSpecifier({ name, directory })
      }
    }
    for (const item of own) dependencies[item.name] = await getInstalledSpecifier(item)
    if (tarball) dependencies[tarball.manifest.name] = `file:${tarball.path}`
    Object.assign(manifest, { dependencies })
  }
  await writeFile(join(dir, "package.json"), JSON.stringify(manifest, null, 2))
}

/**
 * Returns the distinct real paths of the directories of the consumer in `dir` that `copies` lists.
 *
 * It rejects directories that are missing or outside of the consumer, and those where a symbolic link would redirect package `name` to another place.
 * It must run before the packages are linked: a directory reached through a link to the user's repository would get the copy there.
 */
async function resolveCopyDirectories(
  dir: string,
  copies: readonly string[],
  name: string,
): Promise<string[]> {
  const directories = new Set<string>()
  for (const path of copies) {
    const location = resolve(dir, path)
    const exists = existsSync(location)
    // `prepare` can create symbolic links that lead out of the consumer.
    const directory = exists ? await realpath(location) : location
    if (directory === dir || !isWithin(directory, dir)) {
      throw new TypeError(`\`copies\` must list subdirectories of the consumer, not "${path}".`)
    }
    if (!exists || !(await stat(directory)).isDirectory()) {
      throw new Error(`The consumer has no directory "${path}", which \`copies\` lists.`)
    }
    const modules = join(directory, "node_modules")
    // A symbolic link would redirect the copy into another directory, such as one of the user's repository.
    // For a scoped package, the second path is the directory of the scope.
    for (const parent of [modules, dirname(join(modules, name))]) {
      if (existsSync(parent) && (await realpath(parent)) !== parent) {
        throw new Error(
          `The directory "${path}", which \`copies\` lists, must not have a symbolic link at ${parent}.`,
        )
      }
    }
    directories.add(directory)
  }
  return [...directories]
}

/** Extracts the package under test into `node_modules` of `directory`, and links its `inner` dependencies inside of it. */
async function extractPackage(
  { manifest: { name }, path }: Tarball,
  inner: InstalledPackage[],
  directory: string,
): Promise<InstalledPackage> {
  const target = join(directory, "node_modules", name)
  await mkdir(target, { recursive: true })
  await extract(path, target)
  // The tarball can contain bundled dependencies, which take precedence.
  const missing = inner.filter(item => !existsSync(join(target, "node_modules", item.name)))
  await completeAll(missing.map(item => link(item, target)))
  return { name, directory: target }
}

/**
 * Extracts the package under test, and links the packages of the repository.
 *
 * contributing/decisions/consumers/linked-dependencies-by-default.md weighs installing them.
 * The package is in `node_modules` of `root`, above the project, whose own dependencies the package cannot import.
 * Beside the package are its required peer dependencies and those of its dependencies that `own` lists, for the project to import them too.
 * Its other regular and optional dependencies are in its own `node_modules`, where the project cannot import them.
 *
 * Each additional copy is extracted into a directory of its own under `root`, and linked into its directory of the project.
 * Node.js and Bun resolve imports from real paths, so a copy finds the same peer dependencies as the main one, and cannot import the dependencies of the project either.
 */
async function linkPackages(options: {
  root: string
  dir: string
  tarball: Tarball | undefined
  own: InstalledPackage[]
  copies: readonly string[]
}): Promise<InstalledPackage[]> {
  const { root, dir, tarball, own, copies } = options
  /** Peer dependencies, which the package shares with the project. */
  const shared: InstalledPackage[] = []
  /** Dependencies of the package alone. */
  const inner: InstalledPackage[] = []
  let declared: ReturnType<typeof getDeclaredDependencies> | undefined
  if (tarball) {
    const { manifest } = tarball
    const copyDirectories = await resolveCopyDirectories(dir, copies, manifest.name)
    declared = getDeclaredDependencies(manifest)
    const isInherited = (name: string) => !own.some(item => item.name === name)
    for (const name of declared.regular.filter(isInherited)) {
      inner.push({ name, directory: await resolveInstalled(name, [tarball.directory]) })
    }
    for (const name of declared.peers.filter(isInherited)) {
      shared.push({ name, directory: await resolveInstalled(name, [tarball.directory]) })
    }
    for (const name of declared.optional.filter(isInherited)) {
      const directory = await findInstalled(name, [tarball.directory])
      if (directory !== undefined) inner.push({ name, directory })
    }
    await expectFittingVersions(manifest.name, declared.specifiers, [...inner, ...shared, ...own])
    await completeAll([
      extractPackage(tarball, inner, root),
      ...copyDirectories.map(async (directory, index) => {
        const copy = await extractPackage(tarball, inner, join(root, "copies", String(index + 1)))
        await link(copy, directory)
      }),
    ])
  }
  await completeAll([
    ...shared.map(item => link(item, root)),
    ...own.map(item => link(item, declared?.specifiers.has(item.name) ? root : dir)),
  ])
  return [...inner, ...shared, ...own]
}

/** Returns `node_modules/.bin` of the consumer in `dir` followed by the inherited `PATH`. */
function getExecutableSearchPath(dir: string): string {
  const { PATH } = process.env
  const executables = join(dir, "node_modules/.bin")
  // An empty entry would mean the working directory.
  return PATH ? `${executables}${delimiter}${PATH}` : executables
}

/** Returns the handle of a consumer that is ready; contributing/decisions/consumers/disposable-consumers.md weighs passing it to a callback. */
function createHandle(
  { root, dir, controller }: { root: string; dir: string; controller: AbortController },
  tarball: Tarball | undefined,
  repository: string[],
  linked: InstalledPackage[],
): Consumer {
  const { signal } = controller
  /** Operations in progress, which must stop before the consumer is removed. */
  const active = new Set<Promise<unknown>>()
  let disposal: Promise<void> | undefined

  async function track<T>(operation: () => Promise<T>): Promise<T> {
    signal.throwIfAborted()
    const promise = operation()
    active.add(promise)
    try {
      return await promise
    } finally {
      active.delete(promise)
    }
  }

  function dispose(): Promise<void> {
    disposal ??= (async () => {
      controller.abort(new Error("The consumer is disposed."))
      await Promise.allSettled(active)
      await removeTemporaryDirectory(root)
    })()
    return disposal
  }

  const context: TypeScriptContext = {
    dir,
    packageName: tarball?.manifest.name,
    repository,
    linked,
    run: (command, options) => runCommand(command, { ...options, signal }),
  }

  return {
    dir,
    run: (command, args = [], { cwd = ".", env, ...options } = {}) =>
      track(() =>
        runCommand([command, ...args], {
          ...options,
          env: { PATH: getExecutableSearchPath(dir), ...env },
          cwd: resolve(dir, cwd),
          signal,
        }),
      ),
    checkTypes: options => track(() => checkTypes(context, options)),
    checkDeclarations: options => track(() => checkDeclarations(context, options)),
    tsc: options => track(() => runTsc(context, options)),
    dispose,
    [Symbol.asyncDispose]: dispose,
  }
}
