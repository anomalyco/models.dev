import path from "node:path"
import { generate } from "../script/generate.js"

export const snapshotPath = path.join(import.meta.dirname, "..", "src", "snapshot.js")

/** src/snapshot.js is generated and gitignored, so a plain `bun test` from the repo root has to build it first. */
export async function ensureSnapshot() {
  if (!(await Bun.file(snapshotPath).exists())) await generate()
}
