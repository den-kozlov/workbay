// A tracker adapter of the project's own, outside the Workbay core: it reads
// `tickets.json` beside the importing workflow and logs each `view` to `views.log`.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { memory, type TaskSource } from "workbay";

export function viewedSource(dir: string): TaskSource {
  const source = memory(() => JSON.parse(readFileSync(join(dir, "tickets.json"), "utf8")));
  return {
    ...source,
    async view(id) {
      appendFileSync(join(dir, "views.log"), `${id}\n`);
      return source.view(id);
    },
  };
}
