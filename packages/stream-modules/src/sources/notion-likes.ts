import { z } from "zod/v4";
import type { Signal } from "../modules/hypothesize.js";
import type { StreamRecord } from "../types.js";

const Row = z.object({
  url: z.string().min(1),
  createdTime: z.string(),
  Name: z.string().nullable(),
  Author: z.string().nullish(),
  Post: z.string().nullish(),
  Link: z.string().nullish(),
  Topic: z.string().nullish(),
});

/** Rows exported from the Notion "X Likes" database, as `{ results: [...] }`. */
export function signalsFromNotionLikes(exported: unknown): StreamRecord<Signal>[] {
  return z.object({ results: z.array(Row) }).parse(exported).results.flatMap((row) => {
    const title = row.Name?.trim();
    if (!title) return [];
    const at = new Date(row.createdTime);
    return [{
      id: row.url, kind: "signal", at: at.toISOString(), sources: [],
      data: {
        title,
        ...(row.Post ? { url: row.Post } : {}), ...(row.Link ? { link: row.Link } : {}),
        ...(row.Author ? { author: row.Author } : {}), ...(row.Topic ? { topic: row.Topic } : {}),
      },
    }];
  });
}
