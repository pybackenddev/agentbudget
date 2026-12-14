export const PKG_NAME = 'agent-budget';
/** Single source for package.json engines, the Task 9 test and CI. */
export const NODE_FLOOR = '>=22.13';
/**
 * Matches commands we installed into agent config: `agent-budget statusline`,
 * `node "/x/dist/cli.js" statusline --chain`, `node "/x/agent-budget-v1/dist/cli.js" hook`.
 * Does not match `ccusage statusline`.
 */
export const OUR_COMMAND_RE = /agent-budget\S*\s+(statusline|hook)\b|\bdist\/cli\.js"?\s+(statusline|hook)\b/;
