# npm-consumer

## 1.1.0

### Minor Changes

- 35927b0: `run` looks for commands in `node_modules/.bin` of the consumer before `PATH`.

## 1.0.3

### Patch Changes

- feb41f3: Fix `checkDeclarations` passing when your package does not re-export a type of its dependency that the declarations need.

## 1.0.2

### Patch Changes

- a37ce6b: Fix type checks with TypeScript 7.0 failing on the errors of dependencies that `ignoreDependencyErrors` lists.

## 1.0.1

### Patch Changes

- 4a74405: Fix consumers accepting linked dependencies whose versions do not fit the ranges that the package under test declares.

## 1.0.0

### Major Changes

- fb5b887: Initial release.
