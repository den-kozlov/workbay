import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

export interface Project {
  name: string;
  path: string;
}

/** The registry is `<home>/projects`: one absolute project path per line. */
function registryFile(home: string): string {
  return join(home, "projects");
}

export async function listProjects(home: string): Promise<Project[]> {
  let text: string;
  try {
    text = await readFile(registryFile(home), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((path) => ({ name: basename(path), path }));
}

export async function addProject(home: string, path: string): Promise<Project> {
  const absolute = resolve(path);
  const projects = await listProjects(home);
  if (!projects.some((project) => project.path === absolute)) {
    await mkdir(home, { recursive: true });
    const lines = [...projects.map((project) => project.path), absolute];
    await writeFile(registryFile(home), lines.join("\n") + "\n");
  }
  return { name: basename(absolute), path: absolute };
}
