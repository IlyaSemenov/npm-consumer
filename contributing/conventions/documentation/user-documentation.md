# User documentation

## Content

- Write user documentation as a guide to using the API in plain terms: what to call and what it does, not how it is typed or implemented.
- Start each section from what users want to achieve in their application, such as retrying failed requests, rather than from a description of the package or its concepts.
  Name only a task that users really have; when none fits, state plainly what the API does instead of inventing a task for a "To …" opening.
- Open each section with a short statement of the common case and its example, and put details, alternatives, and edge cases after the example.
- Write a rule that users must follow as an instruction, such as to call `close` before the process exits, rather than as the check or error that enforces it.
- State a limitation, something that users cannot do, as a description, such as "A streamed request cannot be retried", rather than as an instruction to avoid it, unless the description loses clarity.
- Other things being equal, write the happy path as an instruction of what to do, such as "Pass the options to `connect`", rather than as a description of the API, such as "`connect` takes options".
  This is a preference, not a rule: keep a description wherever it reads more clearly.
- Do not restate in prose what users see in their editor's types or learn from a TypeScript or runtime error.
- Document every guarantee that users' applications rely on, such as the order in which callbacks run or what a failed request leaves unchanged.
  Mention another edge case only when users of the feature need it to use the package, not merely because rare code must change for it; record other edge cases in the [architecture](architecture.md) and cover them with tests.

## Terms

npm-consumer is a package that tests other packages, so "the package" alone is ambiguous.
Name each subject the same way in user documentation, in JSDoc of the public API, and in error messages:

- npm-consumer: its name, or "it" where nothing else can be meant, such as "Its type definitions require TypeScript 6.0", never "the package".
- The package that a user tests: "your package" in user documentation, and "the package under test" in JSDoc and error messages.
- The temporary project: "the consumer", introduced once as a temporary project, never "the project" alone, which reads as the project of the user.
- The repository of the user: "your repository", never "the repository" alone.
