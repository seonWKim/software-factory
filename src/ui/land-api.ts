// The `land.branch` route (design 10-event-driven, the merge queue): POST /api/v1/land, which `factory land` calls in
// process. The request itself (the item per branch head, its review, the conflict refusal) is the controller's
// landBranch (src/controller/units/land/land-request.ts), handed in by the composition root (compose.ts buildUiParts),
// so this route imports no controller code; it adds the owner check, the stored project and the sandbox's git reads.

import type { LandDeps, LandResult, landBranch } from "../controller/units/land/land-request.js";
import { canMergeLocal, canReadLocal } from "../shared/local-merge-sandbox.js";
import type { Sandbox } from "../shared/sandbox.js";
import type { UserId } from "../shared/types.js";
import type { ApiResult } from "./api.js";

/** What the land capability holds: the request's dependencies once the owner check passed (else the refusal), and the request. */
export interface UiLand {
  deps(): Promise<LandDeps | { refusal: string }>;
  request(d: LandDeps, input: { branch: string; title?: string | undefined }): Promise<LandResult>;
}

/** The land capability's wiring over the configured sandbox: the owner check (approve_merge), the stored project and the local git reads. */
export function uiLand(w: {
  store: LandDeps["store"]; sandbox: Sandbox; repo: { path: string; base_branch: string }; user: UserId; request: typeof landBranch;
  ownerRefusal(): Promise<string | null>; project(): Promise<string | null>;
}): UiLand {
  return {
    request: w.request,
    async deps() {
      const refusal = await w.ownerRefusal();
      if (refusal !== null) return { refusal };
      const project = await w.project();
      if (!project) return { refusal: "no project key is stored yet; start the factory once first" };
      const { sandbox, repo } = w;
      if (!canMergeLocal(sandbox) || !canReadLocal(sandbox)) return { refusal: "this factory's sandbox cannot read local branches, so a branch cannot be landed from here" };
      const git = {
        head: (branch: string) => sandbox.localBranch({ repo: repo.path, branch }),
        conflicts: (branch: string) => sandbox.localConflicts({ repo: repo.path, base_ref: repo.base_branch, branch }),
      };
      return { store: w.store, git, user: w.user, project, base: repo.base_branch };
    },
  };
}

/** POST /api/v1/land with `{ "branch": <name>, "title"?: <text> }`, after the request guards: `factory land` calls it too. */
export async function landPost(land: UiLand, body: unknown): Promise<ApiResult> {
  const b = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  if (typeof b.branch !== "string" || b.branch.trim() === "") return { status: 400, value: { error: "branch must be a local branch name" } };
  if (b.title !== undefined && typeof b.title !== "string") return { status: 400, value: { error: "title must be text" } };
  const deps = await land.deps();
  if ("refusal" in deps) return { status: 403, value: { error: deps.refusal } };
  const r = await land.request(deps, { branch: b.branch, title: b.title as string | undefined });
  return r.ok ? { status: 200, value: { work_item_id: r.id, created: r.created, head_sha: r.head_sha } } : { status: 409, value: { error: r.error } };
}
