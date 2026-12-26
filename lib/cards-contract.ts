import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const card = z.object({
  id: z.string(),
  at: z.number(),
  /** The message the card stands under; null until the message it was for is in the thread. */
  anchorSeq: z.number().nullable(),
  /** Saved to memory, not read from it. */
  write: z.boolean(),
  title: z.string(),
  request: z.string(),
  items: z.array(z.string()),
  note: z.string(),
  status: z.enum(["pending", "done", "failed"]),
});
export type MemoryCard = z.infer<typeof card>;

export const cardsContract = defineRpcContract({
  memoryCards: {
    input: z.object({ threadId: z.string().min(1).max(100) }).strict(),
    output: z.object({ cards: z.array(card) }),
  },
});
