/**
 * The npm package name; a rename starts here (checklist in CONTRIBUTING.md, enforced by tests/package.test.ts).
 */
export const PKG_NAME = 'agentbudget';
/** The previous working title. Installs written under it (hook/statusline commands) must still be recognised as ours. */
export const LEGACY_NAME = 'agent-budget';
/** The command name: PKG_NAME without an npm scope (`@scope/foo` -> `foo`). It is the `bin` key. */
export const BIN_NAME = PKG_NAME.replace(/^@[^/]+\//, '');
/** Single source for the version the MCP server reports; tests/package.test.ts asserts it equals package.json's. */
export const PKG_VERSION = '0.1.0';
/** Single source for package.json engines, the Task 9 test and CI. */
export const NODE_FLOOR = '>=22.13';
/**
 * Recognises EXACTLY the commands we install (single source of truth; consumers must not loosen it):
 *   `agentbudget statusline [--silent|--chain]`, `agentbudget hook` (optionally `npx [-y]`/path-prefixed), and
 *   `node "<path>/agentbudget<...>/dist/cli.js" statusline [--silent|--chain]` / `... hook`,
 *   where the double-quoted path (with \ " $ ` backslash-escaped) must end in `<agentbudget*>/dist/cli.js`: the
 *   directory that DIRECTLY contains `dist` is the package directory (`/x/agentbudget-notes/othertool/dist/cli.js` is not ours).
 * The legacy name `agent-budget` is accepted too (same shapes). Anchored at both ends: composite commands (`ccusage statusline; agentbudget statusline`), other tools'
 * `dist/cli.js hook`, and `ccusage statusline` are NOT ours. Commands recorded in install.json are also ours
 * (see settings.ts isOurCommand).
 */
export const OUR_COMMAND_RE = ourCommandRe([BIN_NAME, LEGACY_NAME]);

/** Build the anchored regex for the given command/directory names (the old working title stays recognised). */
export function ourCommandRe(names: string[]): RegExp {
  const name = [...new Set(names)].map((n) => n.replace(/[.*+?^${}()|[\]\\\/-]/g, '\\$&')).join('|');
  return new RegExp(
    `^(?:(?:npx (?:-y )?)?(?:\\S*\\/)?(?:${name})|node "(?:[^"\\\\]|\\\\.)*\\/(?:${name})[^"\\\\/]*\\/dist\\/cli\\.js")` +
      ` (?:statusline(?: --(?:silent|chain))?|hook)$`,
  );
}
