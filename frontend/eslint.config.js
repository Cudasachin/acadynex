import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import react from 'eslint-plugin-react'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{js,jsx}'],
    extends: [
      js.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
      parserOptions: {
        ecmaVersion: 'latest',
        ecmaFeatures: { jsx: true },
        sourceType: 'module',
      },
    },
    rules: {
      'no-unused-vars': ['error', { varsIgnorePattern: '^[A-Z_]', argsIgnorePattern: '^_' }],
      // ESLint's own no-undef does NOT look at JSX element names — verified here: a
      // file containing only `<Input/>` with no import lints clean under it. That is
      // how AdminUsersPage shipped: a green build and a green lint run, then
      // "ReferenceError: Input is not defined" the moment the Users route rendered.
      // react/jsx-no-undef is the rule written for exactly that gap. It is the only
      // react rule enabled on purpose — the plugin's full recommended set would bury
      // this finding under hundreds of pre-existing style errors.
      'react/jsx-no-undef': 'error',
      // Companion to jsx-no-undef: core no-unused-vars does not count a JSX
      // element name as a use either, so `<Tag>` in Reveal/Surface read as an
      // unused `as` prop. jsx-uses-vars closes that gap (verified: enabling it
      // clears both findings without hiding anything real).
      'react/jsx-uses-vars': 'error',
      // The React Compiler rules ship in react-hooks' recommended preset. One of
      // them, set-state-in-effect, flags this codebase's established (and safe)
      // convention: an effect that owns a fetch also owns its loading/error
      // flags, so it sets them synchronously before awaiting. The flagged calls
      // are all of that shape (one extra render per fetch, no cascading loop),
      // so the rule is off here rather than papered over with per-line disables.
      // Revisit if the pages move to a query cache.
      'react-hooks/set-state-in-effect': 'off',
    },
    settings: { react: { version: 'detect' } },
    plugins: { react },
  },
])
