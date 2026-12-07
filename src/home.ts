import { homedir } from "node:os";
import { join } from "node:path";

/** The shared Workbay directory; WORKBAY_HOME moves it, for tests and for a second instance. */
export function workbayHome(): string {
  return process.env.WORKBAY_HOME ?? join(homedir(), ".workbay");
}
