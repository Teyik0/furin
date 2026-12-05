import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { prepareSdkResolution, resolveSdk } from "./src/sdk-resolution";

/** Package development projects the original devkit of the installed launcher, like consumers. */
const root = join(import.meta.dir, ".furin/sdk");
const { launcher, version } = await resolveSdk(import.meta.dir);
await mkdir(root, { recursive: true });
await Bun.write(join(root, "package.json"), '{"private":true,"type":"module"}\n');
await Bun.write(
  join(root, "hutch.config.ts"),
  `export default { electrobun: { version: ${JSON.stringify(version)} } };\n`
);
await Bun.write(
  join(root, "electrobun.config.ts"),
  'export default { app: { name: "Furin SDK Types", identifier: "local.furin.sdk-types", version: "0.0.0" }, build: { mainProcess: "bun" } };\n'
);
const child = Bun.spawn([process.execPath, launcher, "prepare", "--env=dev"], {
  cwd: root,
  stdout: "inherit",
  stderr: "inherit",
});
if ((await child.exited) !== 0) {
  throw new Error("Electrobun devkit preparation failed.");
}
const aliases = await prepareSdkResolution(root);
const mainPath = aliases["electrobun/main"];
if (!mainPath) {
  throw new Error("Electrobun devkit preparation produced no electrobun/main export.");
}
/** Source patches must apply: a silently skipped one would publish broken declarations. */
function layoutChanged(patch: string): never {
  throw new Error(
    `Electrobun's SDK source changed (${patch}); update prepare-sdk.ts for electrobun ${version}.`
  );
}
// The SDK's inferred default export exposes a private Session class during
// declaration emit (TS4094). Explicit typeof members preserve its original types.
const main = Bun.file(mainPath);
const source = await main.text();
const DEFAULT_EXPORT = /const Electrobun(?:: \{[^\n]+\})? = \{([\s\S]*?)\n\};/;
const match = source.match(DEFAULT_EXPORT);
if (!match?.[1]) {
  layoutChanged("const Electrobun = { ... } default export");
}
const names = match[1]
  .split(",")
  .map((name) => name.trim())
  .filter(Boolean);
await Bun.write(
  main,
  source.replace(
    /const Electrobun(?:: \{[^\n]+\})? = \{/,
    `const Electrobun: { ${names
      .map((name) => {
        const [key, value] = name.split(":").map((part) => part.trim());
        return `${key}: typeof ${value ?? key}`;
      })
      .join("; ")} } = {`
  )
);

// Carrot worker types use self, which Bun does not declare on the main global.
const native = Bun.file(join(dirname(mainPath), "proc/native.ts"));
if (!(await native.exists())) {
  layoutChanged("electrobun/main proc/native.ts");
}
const nativeSource = await native.text();
if (!nativeSource.startsWith("declare const self: Worker;")) {
  await Bun.write(native, `declare const self: Worker;\n${nativeSource}`);
}
