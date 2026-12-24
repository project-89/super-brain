import { readFileSync } from "node:fs";
import type { Prompt } from "./types.js";

/** Prompts are files named `<id>@<version>.md`. Add a version; do not edit one that has produced graded output. */
export function loadPrompt(id: string, version: number): Prompt {
  return { id, version, text: readFileSync(new URL(`../prompts/${id}@${version}.md`, import.meta.url), "utf8") };
}
