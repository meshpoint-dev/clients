// The opencode plugin entry, one default export that both plugin loaders read: opencode 1.18.29
// to 1.19.x (V1) calls `server()` and uses the hooks it returns; opencode 2.x (V2) reads `id` and
// `setup()` and ignores the rest. The hook mappings live in hooks.ts (V1) and v2.ts (V2).
import { openTap } from "../runtime.js";
import { createOpencodeHooks, type OpencodeClient, type OpencodeHooks } from "./hooks.js";
import { createOpencodeV2, type V2Context } from "./v2.js";

export default {
  id: "meshpoint",
  server: async (input: { client: OpencodeClient; directory: string }): Promise<OpencodeHooks> =>
    createOpencodeHooks({ client: input.client, directory: input.directory, openTap }),
  setup: async (ctx: V2Context): Promise<() => Promise<void>> => createOpencodeV2(ctx, { openTap }),
};
