import { expect, test } from "bun:test"

import { fitsSpecifier } from "./dependencies"

test.each([
  ["^1.0.0", "1.2.0", true],
  ["^1.0.0", "2.0.0", false],
  ["^1.0.0 || ^2.0.0", "2.0.0", true],
  ["1.0.0", "1.0.1", false],
  ["^2.0.0", "2.1.0-beta.1", false],
  ["*", "2.1.0-beta.1", true],
  [" * ", "2.1.0-beta.1", true],
  ["", "2.1.0-beta.1", true],
  [">=0", "2.1.0-beta.1", false],
  ["^2.1.0-beta.0", "2.1.0-beta.1", true],
  ["npm:original@^1.0.0", "1.2.0", true],
  ["npm:original@^1.0.0", "2.0.0", false],
  ["npm:@scope/original@^1.0.0", "2.0.0", false],
  ["npm:original@*", "2.1.0-beta.1", true],
  ["npm:@scope/original", "2.0.0", true],
  ["latest", "2.0.0", true],
  ["workspace:^", "2.0.0", true],
  ["github:owner/repository#v1.0.0", "2.0.0", true],
])("specifier %p accepts version %s: %p", (specifier, version, accepted) => {
  expect(fitsSpecifier(version, specifier)).toBe(accepted)
})
