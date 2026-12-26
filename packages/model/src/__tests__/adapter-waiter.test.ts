import { describe, expect, it, vi } from "vitest";

import { Model } from "../Model";
import type { ModelAdapter, QueryChain } from "../adapters/types";

function adapter(rows: unknown[]) {
  const query = vi.fn(() => ({ where: () => ({ find: async () => rows }) }) as unknown as QueryChain<any>);
  return { save: async () => {}, remove: async () => {}, findById: async () => null, query, patch: async () => {} } satisfies ModelAdapter;
}

describe("a query made before the adapter", () => {
  it("runs when its own class gets one", async () => {
    class Post extends Model {
      static type = "waiting-post" as const;
    }
    class Comment extends Model {
      static type = "waiting-comment" as const;
    }
    const posts = adapter(["post"]);
    const comments = adapter(["comment"]);
    const postRead = Post.where({ id: "a" }).find();
    const commentRead = Comment.where({ id: "a" }).find();

    Post.use(posts);
    await expect(postRead).resolves.toEqual(["post"]);
    expect(posts.query).toHaveBeenCalledTimes(1);

    Comment.use(comments);
    await expect(commentRead).resolves.toEqual(["comment"]);
    expect(posts.query).toHaveBeenCalledTimes(1);
  });
});
