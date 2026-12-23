# Windows

npm-consumer is not tested on Windows, and the user documentation lists only macOS and Linux.

Known obstacles, all in `src/run.ts`:

- `npm` is a script `npm.cmd`, which `spawn` cannot start without a shell.
- `killTree` kills only the command itself, not the processes that it started.

Open question: whether any user needs it.
