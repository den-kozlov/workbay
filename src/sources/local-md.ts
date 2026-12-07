// The tracker `local-md`, carried over from castle-keep: one Markdown file per
// ticket in a directory.
//
// `<id>-<slug>.md` holds a frontmatter (title, status, labels, assignees,
// parent, blocked_by, updated), the body, and below a line `<!-- comments -->`
// the comments, each as `### <ISO time> <author>` and its text. The id is the
// number before the slug.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { allCapabilities, summaryOf, withReverseLinks, type StoredTicket, type TaskSource } from "../source.ts";

export const COMMENTS_SEPARATOR = "<!-- comments -->";
const FILE = /^(\d+)(?:-.*)?\.md$/;

/** A frontmatter value: a JSON scalar or list, else the bare text. */
function value(raw: string): unknown {
  const text = raw.trim();
  if (text === "") return "";
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function list(value: unknown, key: string): string[] {
  if (value === undefined || value === "") return [];
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string" || typeof value === "number") return [String(value)];
  throw new Error(`${key} must be a list`);
}

export function parseTicket(id: string, content: string): StoredTicket {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(content);
  if (match === null) throw new Error("no frontmatter between --- lines");
  const [, frontmatter = "", rest = ""] = match;
  const fields: Record<string, unknown> = {};
  for (const line of frontmatter.split("\n")) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const field = /^([a-z_]+):(.*)$/.exec(line);
    if (field === null) throw new Error(`bad frontmatter line: ${line}`);
    fields[field[1]!] = value(field[2]!);
  }
  if (fields.status !== "open" && fields.status !== "closed") throw new Error("status must be open or closed");
  if (typeof fields.title !== "string" || fields.title === "") throw new Error("title is missing");
  const [body = "", ...commentParts] = rest.split(`\n${COMMENTS_SEPARATOR}`);
  const comments = commentParts
    .join(`\n${COMMENTS_SEPARATOR}`)
    .split(/^### /m)
    .slice(1)
    .map((chunk) => {
      const newline = chunk.indexOf("\n");
      const [createdAt = "", author = ""] = chunk.slice(0, newline < 0 ? undefined : newline).trim().split(" ");
      return { createdAt, author, body: (newline < 0 ? "" : chunk.slice(newline + 1)).trim() };
    });
  const parent = fields.parent === undefined || fields.parent === "" || fields.parent === null ? undefined : String(fields.parent);
  return {
    id,
    title: fields.title,
    state: fields.status,
    labels: list(fields.labels, "labels"),
    assignees: list(fields.assignees, "assignees"),
    ...(parent === undefined ? {} : { parent }),
    blockedBy: list(fields.blocked_by, "blocked_by"),
    body: body.replace(/^\n/, "").trimEnd(),
    comments,
    updatedAt: typeof fields.updated === "string" ? fields.updated : "",
  };
}

function render(ticket: StoredTicket): string {
  const frontmatter = [
    "---",
    `title: ${JSON.stringify(ticket.title)}`,
    `status: ${ticket.state}`,
    `labels: ${JSON.stringify(ticket.labels)}`,
    `assignees: ${JSON.stringify(ticket.assignees)}`,
    ...(ticket.parent === undefined ? [] : [`parent: ${JSON.stringify(ticket.parent)}`]),
    `blocked_by: ${JSON.stringify(ticket.blockedBy)}`,
    `updated: ${JSON.stringify(ticket.updatedAt)}`,
    "---",
  ].join("\n");
  const comments = ticket.comments.map((comment) => `\n### ${comment.createdAt} ${comment.author}\n${comment.body}\n`).join("");
  return `${frontmatter}\n${ticket.body}\n\n${COMMENTS_SEPARATOR}\n${comments}`;
}

function slug(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 50) || "ticket"
  );
}

export function localMd(settings: { dir: string; now?: () => Date }): TaskSource {
  const { dir } = settings;
  const now = () => (settings.now?.() ?? new Date()).toISOString();

  async function files(): Promise<Map<string, string>> {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
      throw error;
    }
    return new Map(names.flatMap((name) => {
      const id = FILE.exec(name)?.[1];
      return id === undefined ? [] : [[id, name] as const];
    }));
  }

  async function readAll(): Promise<{ files: Map<string, string>; tickets: Map<string, StoredTicket> }> {
    const all = await files();
    const tickets = new Map<string, StoredTicket>();
    for (const [id, name] of all) {
      try {
        tickets.set(id, parseTicket(id, await readFile(join(dir, name), "utf8")));
      } catch (error) {
        throw new Error(`ticket file ${join(dir, name)}: ${(error as Error).message}`);
      }
    }
    return { files: all, tickets };
  }

  async function view(id: string) {
    const { tickets } = await readAll();
    const ticket = tickets.get(id);
    if (ticket === undefined) throw new Error(`no ticket ${id}`);
    return withReverseLinks(ticket, tickets.values());
  }

  async function write(id: string, change: (ticket: StoredTicket) => void, mustExist?: string): Promise<void> {
    const { files, tickets } = await readAll();
    const ticket = tickets.get(id);
    const name = files.get(id);
    if (ticket === undefined || name === undefined) throw new Error(`no ticket ${id}`);
    if (mustExist !== undefined && !tickets.has(mustExist)) throw new Error(`no ticket ${mustExist}`);
    change(ticket);
    ticket.updatedAt = now();
    await writeFile(join(dir, name), render(ticket));
  }

  return {
    capabilities: allCapabilities,
    async list() {
      const { tickets } = await readAll();
      return [...tickets.values()].map((ticket) => summaryOf(withReverseLinks(ticket, tickets.values())));
    },
    view,
    setLabels: (id, labels) => write(id, (ticket) => void (ticket.labels = [...labels])),
    assign: (id, assignees) => write(id, (ticket) => void (ticket.assignees = [...assignees])),
    close: (id) => write(id, (ticket) => void (ticket.state = "closed")),
    comment: (id, body) =>
      write(id, (ticket) => void ticket.comments.push({ author: "workbay", body: body.trim(), createdAt: now() })),
    edit: (id, change) =>
      write(id, (ticket) => {
        if (change.title !== undefined) ticket.title = change.title;
        if (change.body !== undefined) ticket.body = change.body.trimEnd();
      }),
    async create(input) {
      const { files, tickets } = await readAll();
      if (input.parent !== undefined && !tickets.has(input.parent)) throw new Error(`no ticket ${input.parent}`);
      const id = String(Math.max(0, ...[...files.keys()].map(Number)) + 1);
      await mkdir(dir, { recursive: true });
      const ticket: StoredTicket = {
        id,
        title: input.title,
        state: "open",
        labels: [...(input.labels ?? [])],
        assignees: [],
        ...(input.parent === undefined ? {} : { parent: input.parent }),
        blockedBy: [],
        body: input.body.trimEnd(),
        comments: [],
        updatedAt: now(),
      };
      await writeFile(join(dir, `${id}-${slug(input.title)}.md`), render(ticket));
      return { id };
    },
    linkParent: (child, parent) => write(child, (ticket) => void (ticket.parent = parent), parent),
    linkBlocker: (id, blocker) =>
      write(id, (ticket) => {
        if (!ticket.blockedBy.includes(blocker)) ticket.blockedBy.push(blocker);
      }, blocker),
  };
}
