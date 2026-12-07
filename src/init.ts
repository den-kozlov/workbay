// `workbay init`: writes `.workbay/` into a repository from a template.
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const workbayRoot = fileURLToPath(new URL("..", import.meta.url));
const templatesDir = join(workbayRoot, "templates");

export class InitError extends Error {}

export const verificationRule =
  "- Every agent brief has a `## Verification` section: the level it is checked at (unit tests, a run, prod) and the metrics that tell it works.";

export async function templateNames(): Promise<string[]> {
  return (await readdir(templatesDir)).filter((file) => file.endsWith(".ts")).map((file) => file.slice(0, -3));
}

/** `owner/name` of the `origin` remote on GitHub, or undefined. */
async function githubRepoOf(path: string): Promise<string | undefined> {
  const url = await promisify(execFile)("git", ["remote", "get-url", "origin"], { cwd: path }).then(
    ({ stdout }) => stdout.trim(),
    () => "",
  );
  return /github\.com[:/]([^/]+\/[^/]+?)(\.git)?$/.exec(url)?.[1];
}

/** Adds the Verification rule to the `## Agent skills` block of CLAUDE.md, making the block when there is none. */
export function withVerificationRule(claudeMd: string): string {
  if (claudeMd.includes(verificationRule)) return claudeMd;
  const lines = claudeMd.split("\n");
  const heading = lines.findIndex((line) => line.trim() === "## Agent skills");
  if (heading === -1) {
    const separator = claudeMd === "" ? "" : claudeMd.endsWith("\n") ? "\n" : "\n\n";
    return `${claudeMd}${separator}## Agent skills\n\n${verificationRule}\n`;
  }
  const next = lines.findIndex((line, at) => at > heading && /^#{1,2} /.test(line));
  let end = next === -1 ? lines.length : next;
  while (end > heading + 1 && lines[end - 1]!.trim() === "") end--;
  lines.splice(end, 0, verificationRule);
  return lines.join("\n");
}

export interface InitOptions {
  path: string;
  template?: string;
  /** Overwrites an existing `.workbay/`. */
  force?: boolean;
  /** The GitHub repository of the default template; the `origin` remote when absent. */
  repo?: string;
}

/** Returns the files written, relative to the project. */
export async function init({ path, template = "default", force = false, repo }: InitOptions): Promise<string[]> {
  const names = await templateNames();
  if (!names.includes(template)) throw new InitError(`no template ${template}; there are: ${names.join(", ")}`);
  const dir = join(path, ".workbay");
  const exists = await stat(dir).then(() => true, () => false);
  if (exists && !force) {
    throw new InitError(`${dir} already exists; pass --force to overwrite it`);
  }

  let workflow = await readFile(join(templatesDir, `${template}.ts`), "utf8");
  if (workflow.includes("OWNER/REPO")) {
    const githubRepo = repo ?? (await githubRepoOf(path));
    if (githubRepo === undefined) throw new InitError("no GitHub origin remote: pass --repo <owner/name>");
    workflow = workflow.replace("OWNER/REPO", githubRepo);
  }

  const files: Record<string, string> = {
    "workflow.ts": workflow,
    ".gitignore": "state/\nnode_modules/\n",
    // The pin gives the IDE the SDK types; the paths entry gives them before `npm install`.
    "package.json": json({ private: true, type: "module", devDependencies: { workbay: `file:${workbayRoot}` } }),
    "tsconfig.json": json({
      compilerOptions: {
        target: "ES2024",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        paths: { workbay: [join(workbayRoot, "src", "index.ts")] },
      },
      include: ["workflow.ts"],
    }),
  };
  await mkdir(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  const written = Object.keys(files).map((name) => join(".workbay", name));

  const claudeMdPath = join(path, "CLAUDE.md");
  const claudeMd = await readFile(claudeMdPath, "utf8").catch((error: NodeJS.ErrnoException) => {
    // Any other failure must not let the write below replace the file with the rule alone.
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const updated = withVerificationRule(claudeMd);
  if (updated !== claudeMd) {
    await writeFile(claudeMdPath, updated);
    written.push("CLAUDE.md");
  }
  return written;
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
