// One contract for every TaskSource adapter: each starts empty, and the
// contract builds its tickets through the write primitives.
import assert from "node:assert/strict";
import { readFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { UnsupportedCapability, type TaskSource } from "../src/source.ts";
import { beads, type BdIssue } from "../src/sources/beads.ts";
import { localMd } from "../src/sources/local-md.ts";
import { memory } from "../src/sources/memory.ts";
import { fakeBd } from "./fake-bd.ts";

const adapters: Record<string, () => Promise<TaskSource>> = {
  memory: async () => memory(),
  "local-md": async () => localMd({ dir: join(await mkdtemp(join(tmpdir(), "workbay-tickets-")), "tickets") }),
  beads: async () => beads({ run: fakeBd().run }),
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
