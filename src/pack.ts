import { mkdir, readdir, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { runCommand } from "./run"
import { createTemporaryDirectory, removeTemporaryDirectory } from "./temporary"

/** Contents of a package's `package.json`. */
export interface PackageManifest {
  name: string
  version: string
  private?: boolean
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
  [field: string]: unknown
}

/** Tarball of a package, as npm publishes it. */
export interface PackedPackage extends AsyncDisposable {
  /** Path of the tarball. */
  readonly path: string
  /** Manifest that the tarball contains. */
  readonly manifest: PackageManifest
  /** Directory that the package under test was packed from. */
  readonly directory: string
  /** Removes the tarball; consumers that are already created keep working. */
  dispose(): Promise<void>
}

/** Tarball in a directory that the caller owns. */
export type Tarball = Pick<PackedPackage, "path" | "manifest" | "directory">

/** Returns the absolute path of a location that a user passed. */
export function toPath(location: string | URL): string {
  return location instanceof URL ? fileURLToPath(location) : resolve(location)
}

/** Reads the manifest of the package in a directory. */
export async function readManifest(directory: string): Promise<PackageManifest> {
  return JSON.parse(await readFile(join(directory, "package.json"), "utf8")) as PackageManifest
}

/** Extracts a tarball of npm into an existing directory; `entries` limits the extracted files. */
export async function extract(tarball: string, target: string, entries: string[] = []) {
  await runCommand(["tar", "-xzf", tarball, "-C", target, "--strip-components=1", ...entries], {
    cwd: target,
  })
}

/** Packs the built package of `directory` into the new directory `target`. */
export async function packInto(
  directory: string,
  target: string,
  signal?: AbortSignal,
): Promise<Tarball> {
  // The tarball is the only file of its directory, because the output of `npm pack --json` differs between the versions of npm.
  const output = join(target, "tarball")
  const extracted = join(target, "manifest")
  await mkdir(output, { recursive: true })
  await mkdir(extracted)
  await runCommand(
    [
      "npm",
      "pack",
      // The package is already built, and its scripts may change its repository, such as by installing Git hooks.
      "--ignore-scripts",
      // `npm publish --dry-run` passes its option to the scripts that it runs.
      "--dry-run=false",
      "--pack-destination",
      output,
    ],
    { cwd: directory, signal },
  )
  const files = await readdir(output)
  if (files.length !== 1) {
    throw new Error(
      `npm pack created ${files.length} tarballs instead of one in ${directory}: ${files.join(", ")}`,
    )
  }
  const path = join(output, files[0]!)
  await extract(path, extracted, ["package/package.json"])
  const manifest = await readManifest(extracted)
  if (manifest.private) {
    throw new Error(
      `The package ${manifest.name} at ${directory} is private, so npm cannot publish it. Pass the directory of the package under test.`,
    )
  }
  return { path, manifest, directory }
}

/**
 * Packs the built package under test without running its scripts, to create several consumers from one tarball.
 *
 * @param directory - The directory of the package under test; the current directory by default.
 */
export async function pack(directory: string | URL = "."): Promise<PackedPackage> {
  const target = await createTemporaryDirectory()
  const dispose = () => removeTemporaryDirectory(target)
  try {
    const tarball = await packInto(toPath(directory), target)
    return { ...tarball, dispose, [Symbol.asyncDispose]: dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}
