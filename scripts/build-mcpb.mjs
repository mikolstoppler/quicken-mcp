// Builds quicken-mcp-<version>.mcpb, the one-click Claude Desktop extension.
// Stages a clean copy (compiled code, production dependencies only, manifest with the
// package.json version) in build/mcpb, validates the manifest, then packs it.
// Run: npm run build:mcpb
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const stage = join(root, "build", "mcpb");
const run = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, stdio: "inherit" });
const mcpb = join(root, "node_modules", ".bin", "mcpb");

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
manifest.version = pkg.version;

run("npm", ["run", "build"]);

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
cpSync(join(root, "dist"), join(stage, "dist"), { recursive: true });
for (const f of ["package.json", "package-lock.json", "README.md"]) cpSync(join(root, f), join(stage, f));
cpSync(join(root, "assets", "icon.png"), join(stage, "icon.png"));
writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

run("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], stage);
rmSync(join(stage, "package-lock.json"));

run(mcpb, ["validate", join(stage, "manifest.json")]);
const out = join(root, `quicken-mcp-${pkg.version}.mcpb`);
rmSync(out, { force: true });
run(mcpb, ["pack", stage, out]);
console.log(`\nBuilt ${out}`);
