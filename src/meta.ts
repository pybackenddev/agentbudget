export const PKG_NAME = 'agent-budget';
/** Single source for package.json engines, the Task 9 test and CI. */
export const NODE_FLOOR = '>=22.13';
/**
 * Recognises EXACTLY the commands we install (single source of truth; consumers must not loosen it):
 *   `agent-budget statusline [--silent|--chain]`, `agent-budget hook` (optionally `npx [-y]`/path-prefixed), and
 *   `node "<path>/agent-budget<...>/dist/cli.js" statusline [--silent|--chain]` / `... hook`,
 *   where the double-quoted path (with \ " $ ` backslash-escaped) must contain an `agent-budget*` directory.
 * Anchored at both ends: composite commands (`ccusage statusline; agent-budget statusline`), other tools'
 * `dist/cli.js hook`, and `ccusage statusline` are NOT ours. Commands recorded in install.json are also ours
 * (see settings.ts isOurCommand).
 */
export const OUR_COMMAND_RE =
  /^(?:(?:npx (?:-y )?)?(?:\S*\/)?agent-budget|node "(?:[^"\\]|\\.)*\/agent-budget[^"\\/]*\/(?:[^"\\]|\\.)*dist\/cli\.js") (?:statusline(?: --(?:silent|chain))?|hook)$/;
