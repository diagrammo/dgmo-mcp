import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist', 'bundle', 'node_modules'] },
  {
    extends: [
      js.configs.recommended,
      ...tseslint.configs.recommendedTypeChecked,
    ],
    files: ['**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_' },
      ],
      // Measured at zero hits and raised from 'warn' as a ratchet (#1468).
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      // The ratchet dgmo and diagrammo-app already hold (#2540).
      '@typescript-eslint/switch-exhaustiveness-check': [
        'error',
        { considerDefaultExhaustiveForUnions: true },
      ],
      '@typescript-eslint/prefer-optional-chain': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      // Measured at zero hits and turned on as a ratchet (#992): an object
      // interpolated as `[object Object]`, string eval, a non-string in a
      // template literal, a union swallowed by `any`/`unknown`.
      '@typescript-eslint/no-base-to-string': 'error',
      '@typescript-eslint/no-implied-eval': 'error',
      '@typescript-eslint/restrict-template-expressions': 'error',
      '@typescript-eslint/no-redundant-type-constituents': 'error',
      // Measured at zero hits (or fixed to zero) and turned on (#1267): an
      // `any` flowing into an assignment, member access, argument, return or
      // call; a cast the type already satisfies; an `async` with no `await`.
      // A tool callback may return its result directly — the MCP SDK takes
      // `CallToolResult | Promise<CallToolResult>` and awaits either.
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-argument': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unnecessary-type-assertion': 'error',
      '@typescript-eslint/require-await': 'error',
      // Every site converted or kept as `||` with a reasoned disable where an
      // empty string must still take the fallback (#1714); an error so none
      // return.
      '@typescript-eslint/prefer-nullish-coalescing': 'error',
      // The server speaks MCP over stdio: stdout IS the protocol channel, so a
      // stray console.log corrupts the stream the client reads. stderr is safe
      // (#1714).
      'no-console': ['error', { allow: ['warn', 'error'] }],
      // A call the SDK marks `@deprecated` goes away in a later major (#3547).
      '@typescript-eslint/no-deprecated': 'error',
    },
  },
  {
    files: ['src/**/*.ts'],
    rules: {
      // `re.exec(str)` over `str.match(re)` (#3567).
      '@typescript-eslint/prefer-regexp-exec': 'error',
      // A void call is a statement, never a returned value (#3567).
      '@typescript-eslint/no-confusing-void-expression': 'error',
      // Narrow the value; no `!` (#3567).
      '@typescript-eslint/no-non-null-assertion': 'error',
    },
  },
  // Tests print advisory reports to vitest's output, not to the MCP stream.
  {
    files: ['tests/**/*.ts'],
    rules: { 'no-console': 'off' },
  },
  // Disable type-checked linting for files outside the TS project.
  {
    files: ['**/*.config.ts', '**/*.config.mjs', '**/*.config.js'],
    ...tseslint.configs.disableTypeChecked,
  },
  // The selection-harness is browser dev tooling (not in the TS project, not
  // shipped) — lint it without type-aware rules and with browser/node globals.
  {
    files: ['tools/**/*.ts'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: {
      parserOptions: { projectService: false, project: false },
      globals: {
        document: 'readonly',
        window: 'readonly',
        fetch: 'readonly',
        CSS: 'readonly',
        console: 'readonly',
        structuredClone: 'readonly',
      },
    },
    rules: { 'no-undef': 'off' },
  }
);
