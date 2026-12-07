// One contract for every TaskSource adapter: each starts empty, and the
// contract builds its tickets through the write primitives.
import assert from "node:assert/strict";
import { readFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { UnsupportedCapability, type TaskSource } from "../src/source.ts";
import { beads, type BdIssue } from "../src/sources/beads.ts";
import { closedWindow, github, GithubCapabilityError, openLimit, type GhIssue } from "../src/sources/github.ts";
import { localMd } from "../src/sources/local-md.ts";
import { memory } from "../src/sources/memory.ts";
import { fakeBd } from "./fake-bd.ts";
import { fakeGh } from "./fake-gh.ts";

const adapters: Record<string, () => Promise<TaskSource>> = {
  memory: async () => memory(),
  "local-md": async () => localMd({ dir: join(await mkdtemp(join(tmpdir(), "workbay-tickets-")), "tickets") }),
  beads: async () => beads({ run: fakeBd().run }),
  github: async () => github({ repo: "acme/app", run: fakeGh().run }),
};

for (const [name, makeSource] of Object.entries(adapters)) {
  describe(`TaskSource contract: ${name}`, () => {
    test("a created ticket is listed open with its labels and a change key", async () => {
      const source = await makeSource();
      const { id } = await source.create({ title: "Fix the parser", body: "It breaks.", labels: ["bug"] });

      const [listed, ...rest] = await source.list();

      assert.deepEqual(rest, []);
      assert.equal(listed?.id, id);
      assert.equal(listed?.title, "Fix the parser");
      assert.equal(listed?.state, "open");
      assert.deepEqual(listed?.labels, ["bug"]);
      assert.deepEqual(listed?.assignees, []);
      assert.ok(listed?.updatedAt);
      assert.ok(listed?.changeKey);
      const ticket = await source.view(id);
      assert.equal(ticket.body, "It breaks.");
      assert.equal(ticket.changeKey, listed?.changeKey);
    });

    test("parent and blocker links show from both ends", async () => {
      const source = await makeSource();
      const prd = (await source.create({ title: "PRD", body: "" })).id;
      const child = (await source.create({ title: "Child", body: "", parent: prd })).id;
      const other = (await source.create({ title: "Other", body: "" })).id;
      const blocker = (await source.create({ title: "Blocker", body: "" })).id;

      await source.linkParent(other, prd);
      await source.linkBlocker(child, blocker);

      const parent = await source.view(prd);
      assert.deepEqual(parent.children.toSorted(), [child, other].toSorted());
      assert.equal((await source.view(child)).parent, prd);
      assert.deepEqual((await source.view(child)).blockedBy, [blocker]);
      assert.deepEqual((await source.view(blocker)).blocking, [child]);
      assert.deepEqual(parent.blockedBy, []);
      assert.equal(parent.parent, undefined);
    });

    test("each write primitive shows in the ticket and changes its change key", async () => {
      const source = await makeSource();
      const { id } = await source.create({ title: "Draft", body: "old", labels: ["a", "b"] });
      const keys = new Set([(await source.view(id)).changeKey]);
      const step = async (write: () => Promise<void>) => {
        await write();
        keys.add((await source.view(id)).changeKey);
      };

      await step(() => source.setLabels(id, ["b", "c"]));
      await step(() => source.assign(id, ["alice"]));
      await step(() => source.edit(id, { title: "Final", body: "new" }));
      await step(() => source.comment(id, "Looks good."));
      await step(() => source.close(id));

      const ticket = await source.view(id);
      assert.deepEqual(ticket.labels.toSorted(), ["b", "c"]);
      assert.deepEqual(ticket.assignees, ["alice"]);
      assert.equal(ticket.title, "Final");
      assert.equal(ticket.body, "new");
      assert.deepEqual(ticket.comments.map((comment) => comment.body), ["Looks good."]);
      assert.ok(ticket.comments[0]?.createdAt);
      assert.equal(ticket.state, "closed");
      assert.equal(keys.size, 6);
    });

    test("an edit keeps a field it leaves undefined", async () => {
      const source = await makeSource();
      const { id } = await source.create({ title: "Kept", body: "old" });

      await source.edit(id, { title: undefined, body: "new" });

      const ticket = await source.view(id);
      assert.equal(ticket.title, "Kept");
      assert.equal(ticket.body, "new");
    });

    test("an unknown ticket is an error, not an empty result", async () => {
      const source = await makeSource();
      await assert.rejects(source.view("404"), /404/);
      await assert.rejects(source.comment("404", "hi"), /404/);
    });
  });
}

test("a read-only memory tracker flags its missing primitives and rejects them", async () => {
  const source = memory(() => [{ id: "1", title: "Fixed" }]);

  assert.equal(source.capabilities.comment, false);
  await assert.rejects(source.comment("1", "hi"), UnsupportedCapability);
  await assert.rejects(source.create({ title: "New", body: "" }), /cannot create/);
});

test("beads reads the relations and comments of a bd show fixture", async () => {
  const [issue] = JSON.parse(await readFile(new URL("./fixtures/beads/show.json", import.meta.url), "utf8")) as BdIssue[];
  const source = beads({ run: fakeBd([issue!]).run });

  const ticket = await source.view("wb-2");

  assert.deepEqual(
    { ...ticket, changeKey: "-" },
    {
      id: "wb-2",
      title: "Port the parser",
      state: "open",
      labels: ["ready-for-agent"],
      assignees: ["alice"],
      updatedAt: "2026-12-01T09:30:00Z",
      changeKey: "-",
      body: "Move it over.",
      parent: "wb-1",
      children: ["wb-3"],
      blockedBy: ["wb-5"],
      blocking: ["wb-4"],
      comments: [{ author: "bob", body: "On it.", createdAt: "2026-12-01T09:00:00Z" }],
    },
  );
});

const githubFixture = async () =>
  JSON.parse(await readFile(new URL("./fixtures/github/view.json", import.meta.url), "utf8")) as GhIssue;

test("github lists tickets with the cheap gh issue list and loads relations only in view", async () => {
  const { run, calls } = fakeGh([await githubFixture()]);
  const source = github({ repo: "acme/app", run });

  const [listed] = await source.list();

  assert.deepEqual(calls, [
    ["issue", "list", "--state", "open", "--limit", "5000", "--json", "number,title,labels,state,assignees,updatedAt,parent,subIssuesSummary,blockedBy", "--repo", "acme/app"],
    ["issue", "list", "--state", "closed", "--limit", "200", "--json", "number,title,labels,state,assignees,updatedAt,parent,subIssuesSummary,blockedBy", "--repo", "acme/app"],
  ]);
  assert.equal((await source.view("12")).changeKey, listed?.changeKey);
  assert.deepEqual(calls[2], [
    "issue",
    "view",
    "12",
    "--json",
    "number,title,labels,state,assignees,updatedAt,parent,subIssuesSummary,blockedBy,body,subIssues,blocking,comments",
    "--repo",
    "acme/app",
  ]);
});

const seeded = (count: number, state: "OPEN" | "CLOSED", from = 1): GhIssue[] =>
  Array.from({ length: count }, (_, at) => ({
    number: from + at,
    title: `Issue ${from + at}`,
    body: "",
    labels: [],
    state,
    assignees: [],
    updatedAt: "2026-12-01T09:00:00Z",
    parent: null,
    subIssuesSummary: { total: 0 },
    subIssues: { nodes: [] },
    blockedBy: { nodes: [] },
    blocking: { nodes: [] },
    comments: [],
  }));

test("github list rejects, naming the limit, when the open issues reach it", async () => {
  const source = github({ repo: "acme/app", run: fakeGh(seeded(openLimit, "OPEN")).run });

  await assert.rejects(source.list(), new RegExp(`limit of ${openLimit} open issues in acme/app`));
});

test("github list keeps every open issue and the most recent closed window of 1000+ closed", async () => {
  const source = github({ repo: "acme/app", run: fakeGh([...seeded(1200, "CLOSED"), ...seeded(3, "OPEN", 1201)]).run });

  const listed = await source.list();

  assert.deepEqual(listed.filter((t) => t.state === "open").map((t) => t.id), ["1203", "1202", "1201"]);
  const closed = listed.filter((t) => t.state === "closed");
  assert.equal(closed.length, closedWindow);
  assert.equal(closed[0]?.id, "1200");
});

const keyOf = async (source: ReturnType<typeof github>, id: string) =>
  (await source.list()).find((summary) => summary.id === id)?.changeKey;

test("github changes the blocked ticket's changeKey when its blocker closes or reopens, updatedAt kept", async () => {
  const { run, calls, issues } = fakeGh();
  const source = github({ repo: "acme/app", run });
  const { id: a } = await source.create({ title: "A", body: "" });
  const { id: b } = await source.create({ title: "B", body: "" });
  await source.linkBlocker(a, b);
  const open = await keyOf(source, a);
  const updatedAt = issues.get(a)!.updatedAt;

  issues.get(b)!.state = "CLOSED";
  calls.length = 0;
  const closed = await keyOf(source, a);

  assert.equal(calls.every(([, command]) => command === "list"), true);
  assert.notEqual(closed, open);
  assert.equal(issues.get(a)!.updatedAt, updatedAt);
  assert.deepEqual((await source.view(a)).blockedBy, []);
  assert.equal((await source.view(a)).changeKey, closed);

  issues.get(b)!.state = "OPEN";
  assert.notEqual(await keyOf(source, a), closed);
});

test("github changes the changeKey of parent and child when a sub-issue is linked, updatedAt kept", async () => {
  const { run, issues } = fakeGh();
  const source = github({ repo: "acme/app", run });
  const { id: parent } = await source.create({ title: "Spec", body: "" });
  const { id: child } = await source.create({ title: "Part", body: "" });
  const before = [await keyOf(source, parent), await keyOf(source, child)];
  const updatedAt = [issues.get(parent)!.updatedAt, issues.get(child)!.updatedAt];

  issues.get(child)!.parent = { number: Number(parent), state: "OPEN" };
  issues.get(parent)!.subIssues.nodes.push({ number: Number(child), state: "OPEN" });

  assert.notEqual(await keyOf(source, parent), before[0]);
  assert.notEqual(await keyOf(source, child), before[1]);
  assert.deepEqual([issues.get(parent)!.updatedAt, issues.get(child)!.updatedAt], updatedAt);
});

test("github reads the relations of a gh issue view fixture and drops closed blockers", async () => {
  const source = github({ repo: "acme/app", run: fakeGh([await githubFixture()]).run });

  const ticket = await source.view("12");

  assert.deepEqual(
    { ...ticket, changeKey: "-" },
    {
      id: "12",
      title: "Port the parser",
      state: "open",
      labels: ["ready-for-agent"],
      assignees: ["alice"],
      updatedAt: "2026-12-01T09:30:00Z",
      changeKey: "-",
      body: "Move it over.",
      parent: "2",
      children: ["13"],
      blockedBy: ["7"],
      blocking: ["14"],
      comments: [{ author: "bob", body: "On it.", createdAt: "2026-12-01T09:00:00Z" }],
    },
  );
});

test("github writes through gh issue create --parent and gh issue edit", async () => {
  const { run, calls } = fakeGh();
  const source = github({ repo: "acme/app", run });
  const prd = (await source.create({ title: "PRD", body: "" })).id;
  calls.length = 0;

  await source.create({ title: "Child", body: "b", labels: ["bug", "ui"], parent: prd });
  await source.linkBlocker("2", "1");
  await source.linkParent("1", "2");
  await source.setLabels("2", ["ui", "ready"]);
  await source.assign("2", ["alice"]);
  await source.close("2");
  await source.comment("2", "Done.");

  const writes = calls.filter((args) => args[1] !== "view").map((args) => args.slice(0, -2));
  assert.deepEqual(writes, [
    ["issue", "create", "--title", "Child", "--body", "b", "--label", "bug", "--label", "ui", "--parent", "1"],
    ["issue", "edit", "2", "--add-blocked-by", "1"],
    ["issue", "edit", "1", "--parent", "2"],
    ["issue", "edit", "2", "--remove-label", "bug", "--add-label", "ready"],
    ["issue", "edit", "2", "--add-assignee", "alice"],
    ["issue", "close", "2"],
    ["issue", "comment", "2", "--body", "Done."],
  ]);
});

for (const [stderr, reason] of [
  ['Unknown JSON field: "subIssues"\nAvailable fields:\n  assignees', /gh is too old/],
  ["HTTP 410: Issues are disabled for this repo (https://api.github.com/graphql)", /issues are disabled/],
] as const) {
  test(`github turns "${stderr.split("\n")[0]}" into a capability error`, async () => {
    const source = github({
      repo: "acme/app",
      run: async () => {
        throw new Error(`Command failed: gh issue view\n${stderr}`);
      },
    });

    await assert.rejects(source.view("1"), (error) => error instanceof GithubCapabilityError && reason.test(error.message));
  });
}
