// Runs the shared Computer contract (src/computer/computer-contract.ts) over the real, selected Computer plugin on this
// desktop (docs/plugins/computer.md). It acts on the screen: it moves the pointer, clicks and right-clicks the screen's
// centre, scrolls, types "hello", presses return and switches apps. So it runs only with --yes; --read-only runs just
// the screenshot and app-list checks. Run it from the factory's folder after `npm run build`:
//
//   node scripts/computer-check.mjs [--plugin <name>] (--yes | --read-only)
//
// The plugin is plugins.computer from the config, or --plugin. Exit code 1 when a check fails, the plugin refuses to
// build, or its first screenshot refuses (the refusal names what is missing, such as a macOS permission and its System
// Settings pane, which it opens).
import { computerContract } from "../dist/computer/computer-contract.js";
import { loadConfig } from "../dist/load-config.js";
import { Plugins } from "../dist/plugin-set.js";
import { createPlugin } from "../dist/plugins.js";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const readOnly = flag("--read-only");
if (!readOnly && !flag("--yes")) {
  console.error("This check clicks, scrolls, types \"hello\", presses return and switches apps on this desktop.");
  console.error("Run it with --yes to allow that, or --read-only for the screenshot and app-list checks only.");
  process.exit(2);
}

const loaded = await loadConfig(process.cwd());
const name = value("--plugin") ?? loaded.plugins.computer;
if (!name) {
  console.error("No Computer plugin: plugins.computer is left out of the config. Pass --plugin <name>, such as --plugin macos.");
  process.exit(2);
}
const base = new Plugins(loaded).base;
const make = () => createPlugin(loaded.registry, "computer", name, base);

let computer;
try {
  computer = await make();
} catch (e) {
  console.error(`The ${name} plugin refused to build: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
// A plugin builds even while an OS permission is missing (the factory must still start), and refuses each action
// instead. One screenshot first, so a missing permission is one refusal (one System Settings pane), not one per check.
try {
  await computer.screenshot();
} catch (e) {
  console.error(`The ${name} plugin refused: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}

const READ_ONLY = /^(screenshot|listApps) /;
let failed = 0;
for (const check of computerContract(make)) {
  if (readOnly && !READ_ONLY.test(check.name)) {
    console.log(`skip  ${check.name}`);
    continue;
  }
  const start = performance.now();
  try {
    await check.run();
    console.log(`ok    ${check.name} (${Math.round(performance.now() - start)} ms)`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${check.name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
console.log(failed === 0 ? `The ${name} plugin passes the contract.` : `${failed} check(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
