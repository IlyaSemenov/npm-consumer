import { describe, expect, test } from "bun:test"

import { splitDiagnostics } from "./diagnostics"

const cwd = "/tmp/consumer"

/** Returns the diagnostics that stay after ignoring the errors of `dependency`. */
function getRest(lines: string[], linked: { name: string; directory: string }[] = []) {
  return splitDiagnostics(lines.join("\n"), {
    cwd,
    ignored: ["dependency", "@scope/dependency"],
    linked,
  }).rest
}

test("ignores the errors in the files of a dependency with their details", () => {
  const output = [
    "node_modules/dependency/index.d.ts(1,2): error TS2344: Type 'A' does not satisfy the constraint 'B'.",
    "  Type 'A' is not assignable to type 'B'.",
    "../node_modules/@scope/dependency/index.d.ts(3,4): error TS2304: Cannot find name 'C'.",
    "node_modules/.bun/dependency@1.0.0+abc/node_modules/dependency/index.d.ts(5,6): error TS2304: Cannot find name 'D'.",
  ]
  const { ignored, rest } = splitDiagnostics(output.join("\n"), {
    cwd,
    ignored: ["dependency", "@scope/dependency"],
    linked: [],
  })
  expect(ignored).toHaveLength(3)
  expect(rest).toEqual([])
})

describe("keeps an error", () => {
  test.each([
    [
      "in a module of the consumer whose message mentions a path of the dependency",
      "users.cts(25,7): error TS2883: The inferred type of 'BaseTable' cannot be named without a reference to 'DefaultColumnTypes' from '.bun/dependency@0.73.55/node_modules/dependency/internal'. This is likely not portable. A type annotation is necessary.",
    ],
    [
      "in another package",
      "node_modules/other/index.d.ts(1,2): error TS2304: Cannot find name 'A'.",
    ],
    [
      "in a package nested in the dependency",
      "node_modules/dependency/node_modules/other/index.d.ts(1,2): error TS2304: Cannot find name 'A'.",
    ],
    [
      "in a package whose name starts with the name of the dependency",
      "node_modules/dependency-types/index.d.ts(1,2): error TS2304: Cannot find name 'A'.",
    ],
    ["without a file", "error TS2688: Cannot find type definition file for 'dependency'."],
    ["of an unknown format", "panic: node_modules/dependency/index.d.ts"],
  ])("%s", (_, line) => {
    expect(getRest([line])).toEqual([line])
  })

  test("of the consumer when the name of an ignored package is empty", () => {
    const line = "wrong.ts(1,2): error TS2322: Type 'string' is not assignable to type 'number'."
    expect(splitDiagnostics(line, { cwd, ignored: [""], linked: [] }).rest).toEqual([line])
  })
})

describe("a linked dependency", () => {
  const linked = [{ name: "dependency", directory: "/repository/packages/source" }]

  test("is recognized by its real path", () => {
    expect(
      getRest(["../../repository/packages/source/index.d.ts(1,2): error TS2304: No."], linked),
    ).toEqual([])
  })

  test("does not include the packages nested in it", () => {
    const line =
      "../../repository/packages/source/node_modules/other/index.d.ts(1,2): error TS2304: No."
    expect(getRest([line], linked)).toEqual([line])
  })
})
