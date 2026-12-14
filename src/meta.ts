/**
 * The npm package name. TODO(human): the final name is not chosen (see CHANGELOG.md); a rename starts here
 * (checklist in CONTRIBUTING.md, enforced by tests/package.test.ts).
 */
export const PKG_NAME = 'agent-budget';
/** The command name: PKG_NAME without an npm scope (`@scope/foo` -> `foo`). It is the `bin` key. */
export const BIN_NAME = PKG_NAME.replace(/^@[^/]+\//, '');
/** Single source for the version the MCP server reports; tests/package.test.ts asserts it equals package.json's. */
export const PKG_VERSION = '0.1.0';
/** Single source for package.json engines, the Task 9 test and CI. */
export const NODE_FLOOR = '>=22.13';
/**
 * Recognises EXACTLY the commands we install (single source of truth; consumers must not loosen it):
 *   `agent-budget statusline [--silent|--chain]`, `agent-budget hook` (optionally `npx [-y]`/path-prefixed), and
 *   `node "<path>/agent-budget<...>/dist/cli.js" statusline [--silent|--chain]` / `... hook`,
 *   where the double-quoted path (with \ " $ ` backslash-escaped) must end in `<agent-budget*>/dist/cli.js`: the
 *   directory that DIRECTLY contains `dist` is the package directory (`/x/agent-budget-notes/othertool/dist/cli.js` is not ours).
 * Anchored at both ends: composite commands (`ccusage statusline; agent-budget statusline`), other tools'
 * `dist/cli.js hook`, and `ccusage statusline` are NOT ours. Commands recorded in install.json are also ours
 * (see settings.ts isOurCommand).
 */
export const OUR_COMMAND_RE = ourCommandRe([BIN_NAME, 'agent-budget']);

/** Build the anchored regex for the given command/directory names (the old working title stays recognised). */
export function ourCommandRe(names: string[]): RegExp {
  const name = [...new Set(names)].map((n) => n.replace(/[.*+?^${}()|[\]\\\/-]/g, '\\$&')).join('|');
  return new RegExp(
    `^(?:(?:npx (?:-y )?)?(?:\\S*\\/)?(?:${name})|node "(?:[^"\\\\]|\\\\.)*\\/(?:${name})[^"\\\\/]*\\/dist\\/cli\\.js")` +
      ` (?:statusline(?: --(?:silent|chain))?|hook)$`,
  );
}
