/**
 * The npm package identity (what you `npm i -g` / `npx`; a rename starts here, checklist in CONTRIBUTING.md, enforced by
 * tests/package.test.ts). It is scoped because npm rejected the unscoped `agentbudget` as too similar to `agent-budget`.
 * Use it ONLY for package specs (install hints, `npx` / MCP / OpenCode config, the `exports` specifier); the command
 * the user types is BIN_NAME.
 */
export const PKG_NAME = '@pybackenddev/agentbudget';
/** The previous working title. Installs written under it (hook/statusline commands) must still be recognised as ours. */
export const LEGACY_NAME = 'agent-budget';
/** The command name (the `bin` key, the hook line prefix, usage text): PKG_NAME without its npm scope. */
export const BIN_NAME = PKG_NAME.replace(/^@[^/]+\//, '');
/** Single source for the version the MCP server reports; tests/package.test.ts asserts it equals package.json's. */
export const PKG_VERSION = '0.1.1';
/** Single source for package.json engines, the Task 9 test and CI. */
export const NODE_FLOOR = '>=22.13';
const escapeRe = (n: string): string => n.replace(/[.*+?^${}()|[\]\\\/@-]/g, '\\$&');
/** Not directly under an `@scope/` segment: an unscoped name must not match `@someoneelse/<name>`. */
const NOT_UNDER_SCOPE = '(?<!(?:^|[\\/\\s"])@[^\\s"\\/]+\\/)';

/**
 * Recognises EXACTLY the commands we install (single source of truth; consumers must not loosen it):
 *   `agentbudget statusline [--silent|--chain]`, `agentbudget hook` (optionally `npx [-y]`/path-prefixed, with or without
 *   our scope: `npx -y @pybackenddev/agentbudget hook`), and
 *   `node "<path>/<dir>/dist/cli.js" statusline [--silent|--chain]` / `... hook`, where the double-quoted path (with
 *   \ " $ ` backslash-escaped) must end in `<dir>/dist/cli.js`: the directory that DIRECTLY contains `dist` is the
 *   package directory. `<dir>` is `@pybackenddev/agentbudget` (global install, `_npx` cache), or an unscoped checkout
 *   directory `agentbudget*` / `agent-budget*`. A directory under ANOTHER scope (`@someoneelse/agentbudget`) is foreign,
 *   and so is `/x/agentbudget-notes/othertool/dist/cli.js`.
 * The legacy name `agent-budget` is accepted too (same shapes). Anchored at both ends: composite commands (`ccusage statusline; agentbudget statusline`), other tools'
 * `dist/cli.js hook`, and `ccusage statusline` are NOT ours. Commands recorded in install.json are also ours
 * (see settings.ts isOurCommand).
 */
export const OUR_COMMAND_RE = ourCommandRe([PKG_NAME, BIN_NAME, LEGACY_NAME]);

/**
 * Build the anchored regex for the given command/directory names (the old working title stays recognised). A scoped
 * name (`@scope/pkg`) matches only with that exact scope; an unscoped name matches only when no other scope precedes it.
 */
export function ourCommandRe(names: string[]): RegExp {
  const name = [...new Set(names)]
    .map((n) => (n.startsWith('@') ? escapeRe(n) : `${NOT_UNDER_SCOPE}${escapeRe(n)}`))
    .join('|');
  return new RegExp(
    `^(?:(?:npx (?:-y )?)?(?:\\S*\\/)?(?:${name})|node "(?:[^"\\\\]|\\\\.)*\\/(?:${name})[^"\\\\/]*\\/dist\\/cli\\.js")` +
      ` (?:statusline(?: --(?:silent|chain))?|hook)$`,
  );
}
