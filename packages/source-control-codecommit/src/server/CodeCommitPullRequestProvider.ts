import type {
  PullRequestCapabilities,
  PullRequestComment,
  PullRequestReviewThread,
  PullRequestViewerPermissions,
} from "@t3tools/contracts/pullRequest";
import {
  type ProviderChangeRequest,
  type ProviderChangeRequestDetail,
  type PullRequestProviderApi,
  PullRequestProviderError,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { codeCommitPullRequestUrl, parseCodeCommitRepository } from "../shared/codeCommitRemote.ts";
import { definition } from "../shared/definition.ts";
import * as CodeCommitCli from "./CodeCommitCli.ts";
import * as Errors from "./codeCommitErrors.ts";
import * as Json from "./codeCommitJson.ts";
import {
  byteLength,
  MAX_DIFF_SLICE_BYTES,
  MAX_DIFF_SLICE_EDITS,
  MAX_DIFF_SLICE_FILES,
  type TextFileChange,
  textFilePatch,
  unreadableTextFilePatch,
} from "./textFilePatch.ts";

const { kind } = definition;

const DIFF_READ_AHEAD_FILES = 8;

const capabilities: PullRequestCapabilities = {
  diff: true,
  comment: true,
  actions: ["merge", "close"],
  mergeMethods: ["merge", "squash", "fast-forward"],
  search: false,
  reactions: false,
  viewedFiles: "environment",
  review: {
    inlineComment: true,
    rangeComment: false,
    reply: true,
    resolve: false,
    verdicts: ["comment", "approve"],
  },
  reviewers: { request: false, listCandidates: false },
  edit: { changeRequest: true, comment: true },
};

const REASONS = {
  CodeCommitCliUnavailableError: "missing-tool",
  CodeCommitCredentialsError: "unauthenticated",
  CodeCommitAccessDeniedError: "forbidden",
  CodeCommitThrottledError: "rate-limited",
  CodeCommitNotFoundError: "not-found",
  CodeCommitConflictError: "failed",
  CodeCommitUnsupportedError: "failed",
  CodeCommitCommandFailedError: "failed",
  CodeCommitDecodeError: "failed",
  CodeCommitReferenceError: "failed",
  CodeCommitBodyReadError: "failed",
} satisfies Record<Errors.CodeCommitError["_tag"], PullRequestProviderError["reason"]>;

const toProviderError = (error: Errors.CodeCommitError) =>
  new PullRequestProviderError({
    provider: kind,
    operation: error.operation,
    reason: REASONS[error._tag],
    detail: error.detail,
    accessHint: error.detail,
    // Without a resource T3 pauses the whole host, and with it every other account.
    ...(error._tag === "CodeCommitThrottledError"
      ? { rateLimitResource: error.profile ?? "default" }
      : {}),
    cause: error,
  });

const mapError = Effect.mapError(toProviderError);

const unsupported = (operation: string) => () =>
  mapError(Effect.fail(new Errors.CodeCommitUnsupportedError({ operation })));

type Input = CodeCommitCli.LocationInput & { readonly number: number };

function toChangeRequest(
  at: CodeCommitCli.Location,
  pr: Json.PullRequestRecord,
): ProviderChangeRequest & { readonly closedAt: string | null; readonly mergedAt: string | null } {
  const target = pr.pullRequestTargets[0];
  const number = Number(pr.pullRequestId);
  const state = Json.pullRequestState(pr);
  const updatedAt = pr.lastActivityDate.toISOString();
  return {
    number,
    title: pr.title,
    url: codeCommitPullRequestUrl(at.region, { owner: at.owner, name: at.repository }, number),
    author: Json.authorOf(pr),
    headBranch: Json.branchName(target.sourceReference),
    baseBranch: Json.branchName(target.destinationReference),
    state,
    isDraft: false,
    mergeability: "unknown",
    additions: 0,
    deletions: 0,
    createdAt: pr.creationDate.toISOString(),
    updatedAt,
    closedAt: state === "open" ? null : updatedAt,
    mergedAt: state === "merged" ? updatedAt : null,
    reviewRequestLogins: [],
    labels: [],
  };
}

function toFileChange(difference: Json.Difference): TextFileChange {
  const { beforeBlob: before, afterBlob: after } = difference;
  const oldPath = before?.path ?? after?.path ?? "";
  const path = after?.path ?? oldPath;
  return {
    oldPath,
    path,
    changeKind:
      difference.changeType === "A"
        ? "new"
        : difference.changeType === "D"
          ? "deleted"
          : oldPath === path
            ? "change"
            : before?.blobId === after?.blobId
              ? "rename-pure"
              : "rename-changed",
    ...(before?.mode ? { beforeMode: before.mode } : {}),
    ...(after?.mode ? { afterMode: after.mode } : {}),
  };
}

interface ListPosition {
  readonly status: "OPEN" | "CLOSED";
  /** The numbers read last. One of them can leave the open list before the next page is read. */
  readonly after: ReadonlyArray<string>;
}

const RESUME_NUMBERS = 5;
const MAX_LIST_PAGES = 100;
// Each row costs an AWS call, and unlike open pull requests every repository has a page of these.
const CLOSED_ROWS_PER_READ = 10;
const STATUS_READS_AT_ONCE = 4;

// T3 takes at most 128 plain characters here, and one of AWS's own page tokens is longer.
const encodeListPosition = ({ status, after }: ListPosition) =>
  `${status}:${after.slice(-RESUME_NUMBERS).join(".")}`;

function decodeListPosition(cursor: string): ListPosition | null {
  const match = /^(OPEN|CLOSED):(\d+(?:\.\d+)*)?$/u.exec(cursor);
  return match === null
    ? null
    : { status: match[1] === "OPEN" ? "OPEN" : "CLOSED", after: match[2]?.split(".") ?? [] };
}

const permissionsFor = (
  pr: Json.PullRequestRecord,
  viewerArn: string,
): PullRequestViewerPermissions => ({
  actions: pr.pullRequestStatus === "OPEN" ? ["merge", "close"] : [],
  comment: true,
  resolve: false,
  requestReviewers: false,
  editChangeRequest: true,
  verdicts:
    pr.pullRequestStatus !== "OPEN" || viewerArn === pr.authorArn
      ? ["comment"]
      : ["comment", "approve"],
});

const requireHead = (operation: string, pr: Json.PullRequestRecord, expected?: string) =>
  expected === undefined || expected === pr.pullRequestTargets[0].sourceCommit
    ? Effect.void
    : new Errors.CodeCommitConflictError({ operation, reason: "source-commit-changed" });

const requireWholePullRequest = (operation: string, commit: string | undefined) =>
  commit === undefined ? Effect.void : new Errors.CodeCommitUnsupportedError({ operation });

/** Replies can arrive in another group than the comment they answer, so threads merge by root. */
function toReviewThreads(
  groups: ReadonlyArray<Json.CommentGroup>,
  { sourceCommit, mergeBase }: Json.PullRequestRecord["pullRequestTargets"][0],
  viewerArn: string,
): ReadonlyArray<PullRequestReviewThread> {
  const placed = groups.flatMap(({ location, beforeCommitId, afterCommitId, comments }) => {
    if (location === undefined) return [];
    const isOutdated =
      afterCommitId !== sourceCommit ||
      (location.relativeFileVersion === "BEFORE" && beforeCommitId !== mergeBase);
    return comments.map((comment) => ({ comment, location, isOutdated }));
  });
  const parents = new Map(placed.map(({ comment }) => [comment.commentId, comment.inReplyTo]));
  const rootOf = (id: string) => {
    const seen = new Set([id]);
    let root = id;
    for (let next = parents.get(root); next && !seen.has(next); next = parents.get(root)) {
      seen.add(next);
      root = next;
    }
    return root;
  };
  return [...Map.groupBy(placed, ({ comment }) => rootOf(comment.commentId))].flatMap(
    ([id, entries]) => {
      const first = entries.find(({ comment }) => comment.commentId === id) ?? entries[0];
      if (first === undefined) return [];
      const comments = new Map(
        entries.map(({ comment }) => [
          comment.commentId,
          Json.normalizeComment(comment, viewerArn),
        ]),
      );
      return [
        {
          id,
          path: first.location.filePath,
          line: first.location.filePosition > 0 ? first.location.filePosition : null,
          side: first.location.relativeFileVersion === "BEFORE" ? "left" : "right",
          isResolved: false,
          isOutdated: first.isOutdated,
          comments: [...comments.values()].toSorted((a, b) =>
            a.createdAt.localeCompare(b.createdAt),
          ),
        } satisfies PullRequestReviewThread,
      ];
    },
  );
}

/** Goes on without a detail AWS did not give, but never hides that the user must sign in again. */
const unlessSignedOut =
  <const B>(fallback: B) =>
  <A, R>(effect: Effect.Effect<A, Errors.CodeCommitError, R>) =>
    Effect.catchIf(
      effect,
      (error) => error._tag !== "CodeCommitCredentialsError",
      () => Effect.succeed(fallback),
    );

export const make = Effect.gen(function* () {
  const cli = yield* CodeCommitCli.CodeCommitCli;

  const open = Effect.fn("CodeCommitPullRequestProvider.open")(function* (input: Input) {
    const at = yield* cli.resolveLocation(input);
    return { at, pr: yield* cli.getPullRequest(at, input.number) };
  });

  /** Stricter than CodeCommit, which also merges when nobody approved or the rules are overridden. */
  const readApproval = Effect.fn("CodeCommitPullRequestProvider.readApproval")(function* (
    at: CodeCommitCli.Location,
    pr: Json.PullRequestRecord,
  ) {
    const [states, rules] = yield* Effect.all(
      [
        cli.getApprovalStates(at, pr),
        pr.approvalRules.length === 0
          ? Effect.succeed(null)
          : cli.evaluateApprovalRules(at, pr).pipe(Effect.map((result) => result.evaluation)),
      ],
      { concurrency: "unbounded" },
    );
    const approvers = states.approvals
      .filter((approval) => approval.approvalState === "APPROVE")
      .map((approval) => Json.actorFromArn(approval.userArn));
    const approved =
      approvers.length > 0 &&
      (rules === null || (rules.approved && rules.approvalRulesNotSatisfied.length === 0));
    return { approvers, decision: approved ? "approved" : "review-required" } as const;
  });

  const readMergeability = Effect.fn("CodeCommitPullRequestProvider.readMergeability")(function* (
    at: CodeCommitCli.Location,
    pr: Json.PullRequestRecord,
  ) {
    if (pr.pullRequestStatus !== "OPEN") return "unknown" as const;
    const { sourceCommit: source, destinationReference: destination } = pr.pullRequestTargets[0];
    const { mergeable } = yield* cli.getMergeConflicts(at, { source, destination });
    return mergeable ? ("mergeable" as const) : ("conflicting" as const);
  });

  const readMergeOptions = Effect.fn("CodeCommitPullRequestProvider.readMergeOptions")(function* (
    at: CodeCommitCli.Location,
    pr: Json.PullRequestRecord,
  ) {
    if (pr.pullRequestStatus !== "OPEN") return new Set<string>();
    const { sourceCommit: source, destinationReference: destination } = pr.pullRequestTargets[0];
    const { mergeOptions } = yield* cli.getMergeOptions(at, { source, destination });
    return new Set<string>(mergeOptions);
  });

  const readStatus = Effect.fn("CodeCommitPullRequestProvider.readStatus")(function* (
    at: CodeCommitCli.Location,
    pr: Json.PullRequestRecord,
  ) {
    const [approval, mergeability] = yield* Effect.all(
      [readApproval(at, pr), readMergeability(at, pr).pipe(unlessSignedOut("unknown" as const))],
      { concurrency: "unbounded" },
    );
    return { ...approval, mergeability };
  });

  /** A row says whether it can be merged, so its Merge button does not offer what gets refused. */
  const toRow = Effect.fn("CodeCommitPullRequestProvider.toRow")(function* (
    at: CodeCommitCli.Location,
    pr: Json.PullRequestRecord,
    brief: boolean,
  ) {
    const row = toChangeRequest(at, pr);
    if (brief || row.state !== "open") return row;
    const [approval, mergeability] = yield* Effect.all(
      [
        readApproval(at, pr).pipe(unlessSignedOut(null)),
        readMergeability(at, pr).pipe(unlessSignedOut("unknown" as const)),
      ],
      { concurrency: "unbounded" },
    );
    return { ...row, mergeability, ...(approval && { reviewDecision: approval.decision }) };
  });

  const getDetail = Effect.fn("CodeCommitPullRequestProvider.getDetail")(function* (input: Input) {
    const { at, pr } = yield* open(input);
    const target = pr.pullRequestTargets[0];
    const [status, options, changes, viewer] = yield* Effect.all(
      [
        readStatus(at, pr),
        readMergeOptions(at, pr).pipe(unlessSignedOut(new Set<string>())),
        cli
          .getDifferences(at, { before: target.mergeBase, after: target.sourceCommit })
          .pipe(Effect.option),
        cli.getCallerIdentity(at),
      ],
      { concurrency: "unbounded" },
    );
    const permissions = permissionsFor(pr, viewer.Arn);
    const canMerge = status.decision === "approved" && status.mergeability === "mergeable";
    return {
      ...toChangeRequest(at, pr),
      body: pr.description ?? "",
      headSha: target.sourceCommit,
      changedFiles: Option.match(changes, { onNone: () => 0, onSome: ({ items }) => items.length }),
      reviewers: status.approvers,
      reviewDecision: status.decision,
      checks: [],
      mergeability: status.mergeability,
      mergeCapabilities: {
        merge: options.has("THREE_WAY_MERGE"),
        squash: options.has("SQUASH_MERGE"),
        rebase: false,
        "fast-forward": options.has("FAST_FORWARD_MERGE"),
      },
      viewerPermissions: {
        ...permissions,
        actions: permissions.actions.filter((action) => action !== "merge" || canMerge),
      },
    } satisfies ProviderChangeRequestDetail;
  });

  const merge = Effect.fn("CodeCommitPullRequestProvider.merge")(function* (
    input: Parameters<PullRequestProviderApi["runAction"]>[0],
  ) {
    const refuse = (reason: Errors.CodeCommitConflictError["reason"]) =>
      new Errors.CodeCommitConflictError({ operation: "merge", reason });
    const { at, pr } = yield* open(input);
    if (pr.pullRequestStatus !== "OPEN") return yield* refuse("pull-request-closed");
    yield* requireHead("merge", pr, input.expectedHeadSha);
    const [approval, mergeability] = yield* Effect.all(
      [readApproval(at, pr), readMergeability(at, pr)],
      { concurrency: "unbounded" },
    );
    if (approval.decision !== "approved") return yield* refuse("not-approved");
    if (mergeability !== "mergeable") return yield* refuse("merge-conflict");
    const method = input.mergeMethod ?? "merge";
    if (method === "rebase")
      return yield* new Errors.CodeCommitUnsupportedError({ operation: "merge" });
    yield* cli.mergePullRequest(at, pr, method === "merge" ? "three-way" : method);
  });

  const readChanges = Effect.fn("CodeCommitPullRequestProvider.readChanges")(function* (
    input: Input,
    cursor?: string,
  ) {
    const operation = "getDiff";
    const { at, pr } = yield* open(input);
    const { sourceCommit: source, mergeBase: base } = pr.pullRequestTargets[0];
    const position = cursor === undefined ? null : /^(\w+):(\w+):(\d{1,9})$/u.exec(cursor);
    if (cursor !== undefined && position === null)
      return yield* new Errors.CodeCommitDecodeError({ operation: "diffCursor" });
    if (position !== null && position[1] !== source)
      return yield* new Errors.CodeCommitConflictError({
        operation,
        reason: "source-commit-changed",
      });
    if (position !== null && position[2] !== base)
      return yield* new Errors.CodeCommitConflictError({ operation, reason: "base-moved" });
    const { items, truncated } = yield* cli.getDifferences(at, { before: base, after: source });
    return {
      at,
      differences: items,
      truncated,
      start: Number(position?.[3] ?? 0),
      cursorAt: (index: number) => (index < items.length ? `${source}:${base}:${index}` : null),
    };
  });

  const readTexts = Effect.fn("CodeCommitPullRequestProvider.readTexts")(function* (
    at: CodeCommitCli.Location,
    { beforeBlob, afterBlob }: Json.Difference,
  ) {
    const contents = (blob: Json.Difference["afterBlob"]) =>
      blob === undefined ? Effect.succeed("") : cli.readBlob(at, blob.blobId);
    const texts = yield* Effect.all(
      { oldContents: contents(beforeBlob), newContents: contents(afterBlob) },
      { concurrency: "unbounded" },
    );
    return { ...texts, binary: `${texts.oldContents}${texts.newContents}`.includes("\u0000") };
  });

  const readSection = Effect.fn("CodeCommitPullRequestProvider.readSection")(function* (
    at: CodeCommitCli.Location,
    difference: Json.Difference,
  ) {
    const change = toFileChange(difference);
    const unreadable = unreadableTextFilePatch(change);
    const read = yield* readTexts(at, difference).pipe(
      Effect.map((texts) => textFilePatch({ change, texts })),
      Effect.catchTags({
        CodeCommitNotFoundError: () => Effect.succeed(unreadable),
        CodeCommitCommandFailedError: () => Effect.succeed(unreadable),
        CodeCommitDecodeError: () => Effect.succeed(unreadable),
      }),
    );
    return byteLength(read.section) > MAX_DIFF_SLICE_BYTES || read.edits > MAX_DIFF_SLICE_EDITS
      ? unreadable
      : read;
  });

  const requireComment = Effect.fn("CodeCommitPullRequestProvider.requireComment")(function* (
    input: Input,
    commentId: string,
  ) {
    const { at } = yield* open(input);
    const { items } = yield* cli.getComments(at, input.number);
    if (!items.some((group) => group.comments.some((item) => item.commentId === commentId)))
      return yield* new Errors.CodeCommitNotFoundError({
        operation: "comment",
        resource: "comment",
      });
    return at;
  });

  /** The next numbers after the ones already read, from the start when none of those is left. */
  const unreadIds = Effect.fn("CodeCommitPullRequestProvider.unreadIds")(function* (
    at: CodeCommitCli.Location,
    { status, after }: ListPosition,
    input: { readonly limit: number; readonly authorArn: string | undefined },
  ) {
    const missing = new Set(after);
    let unread: Array<string> = [];
    let nextToken: string | undefined;
    for (let count = 0; count < MAX_LIST_PAGES; count++) {
      const page: typeof Json.PullRequestIds.Type = yield* cli.listPullRequestIds(at, {
        status,
        ...(input.authorArn ? { authorArn: input.authorArn } : {}),
        ...(nextToken ? { nextToken } : {}),
      });
      for (const id of page.pullRequestIds) {
        if (missing.delete(id)) unread = [];
        else unread.push(id);
      }
      nextToken = page.nextToken;
      if (!nextToken || (missing.size === 0 && unread.length > input.limit)) break;
    }
    return { ids: unread.slice(0, input.limit), more: unread.length > input.limit };
  });

  const provider: PullRequestProviderApi = {
    kind,
    capabilities,
    unavailableRequirement: {
      missing: "Install AWS CLI v2 on the server.",
    },
    repositoryKey: ({ canonicalKey }) => canonicalKey,
    credentialScope: ({ repository }) =>
      Effect.succeed(parseCodeCommitRepository(repository).owner ?? ""),

    getViewer: Effect.fn("CodeCommitPullRequestProvider.getViewer")(function* (input) {
      // T3 asks every checkout on the host and shows the last failure, so a checkout of another
      // repository answers for this account too instead of hiding its sign-in problem.
      const at = yield* cli.resolveLocation(input).pipe(
        Effect.catchTags({
          CodeCommitNotFoundError: (error) =>
            cli.knownLocation(parseCodeCommitRepository(input.repository ?? "").owner ?? "").pipe(
              Effect.filterOrFail(
                (known) => known !== null,
                () => error,
              ),
            ),
        }),
      );
      return Json.actorFromArn((yield* cli.getCallerIdentity(at)).Arn).login;
    }, mapError),

    listChangeRequests: Effect.fn("CodeCommitPullRequestProvider.listChangeRequests")(function* (
      input,
    ) {
      // CodeCommit has approval pools, not review requests.
      if (input.involvement === "reviewing")
        return { items: [], truncated: false, continues: true };
      const at = yield* cli.resolveLocation(input);
      const authorArn =
        input.involvement === "authored" ? (yield* cli.getCallerIdentity(at)).Arn : undefined;
      let position: ListPosition | null =
        input.cursor?.resumeAfter === undefined
          ? {
              status: input.state === "open" || input.state === "all" ? "OPEN" : "CLOSED",
              after: [],
            }
          : decodeListPosition(input.cursor.resumeAfter);
      if (position === null)
        return yield* new Errors.CodeCommitDecodeError({ operation: "listCursor" });
      const items: Array<ProviderChangeRequest> = [];
      let read = 0;
      while (position !== null && read < input.limit) {
        const current: ListPosition = position;
        const { status, after } = current;
        const { ids, more } = yield* unreadIds(at, current, {
          limit: Math.min(input.limit - read, status === "OPEN" ? Infinity : CLOSED_ROWS_PER_READ),
          authorArn,
        });
        const records = yield* Effect.forEach(ids, (id) => cli.getListedPullRequest(at, id), {
          concurrency: "unbounded",
        });
        read += ids.length;
        const wanted = records.filter(
          (pr) =>
            // One that closed since it was listed comes back in the closed list.
            pr.pullRequestStatus === status &&
            (input.state === "all" || Json.pullRequestState(pr) === input.state),
        );
        items.push(
          ...(yield* Effect.forEach(wanted, (pr) => toRow(at, pr, input.brief ?? false), {
            concurrency: STATUS_READS_AT_ONCE,
          })),
        );
        position = more
          ? { status, after: [...after, ...ids] }
          : status === "OPEN" && input.state === "all"
            ? { status: "CLOSED", after: [] }
            : null;
        if (status === "CLOSED") break;
      }
      return {
        items,
        truncated: position !== null,
        continues: true,
        // AWS lists merged and closed together. T3 reads a few more pages when this kept none;
        // doing that for every page that lost a row costs more reads than AWS allows at once.
        thinned: items.length === 0 && read > 0,
        ...(position === null ? {} : { resumeAfter: encodeListPosition(position) }),
      };
    }, mapError),

    getChangeRequest: (input) => getDetail(input).pipe(mapError),

    getChangeRequestSummary: Effect.fn("CodeCommitPullRequestProvider.getChangeRequestSummary")(
      function* (input) {
        const { at, pr } = yield* open(input);
        const { additions: _, deletions: __, ...summary } = toChangeRequest(at, pr);
        const { decision, mergeability } = yield* readStatus(at, pr);
        return {
          ...summary,
          headSha: pr.pullRequestTargets[0].sourceCommit,
          reviewDecision: decision,
          mergeability,
        };
      },
      mapError,
    ),

    getChangeRequestPreview: Effect.fn("CodeCommitPullRequestProvider.getChangeRequestPreview")(
      function* (input) {
        const { at, pr } = yield* open(input);
        const { number, title, url, author, state, isDraft, createdAt } = toChangeRequest(at, pr);
        return { number, title, url, author, state, isDraft, createdAt };
      },
      mapError,
    ),

    getViewerPermissions: Effect.fn("CodeCommitPullRequestProvider.getViewerPermissions")(
      function* (input) {
        const { at, pr } = yield* open(input);
        const viewer = yield* cli.getCallerIdentity(at);
        return {
          ...permissionsFor(pr, viewer.Arn),
          headSha: pr.pullRequestTargets[0].sourceCommit,
        };
      },
      mapError,
    ),

    getChangeRequestActivity: Effect.fn("CodeCommitPullRequestProvider.getChangeRequestActivity")(
      function* (input) {
        const { at, pr } = yield* open(input);
        const [{ items, truncated }, viewer] = yield* Effect.all(
          [cli.getComments(at, input.number), cli.getCallerIdentity(at)],
          { concurrency: "unbounded" },
        );
        const comments = items
          .filter((group) => group.location === undefined)
          .flatMap((group) => group.comments)
          .map((comment): PullRequestComment => ({
            ...Json.normalizeComment(comment, viewer.Arn),
            kind: "issue-comment",
            path: null,
            reviewState: null,
          }));
        return {
          comments,
          commentCount: comments.length,
          commentsTruncated: truncated,
          reviewThreads: toReviewThreads(items, pr.pullRequestTargets[0], viewer.Arn),
          reviewThreadsTruncated: truncated,
          commits: [],
        };
      },
      mapError,
    ),

    getDiff: Effect.fn("CodeCommitPullRequestProvider.getDiff")(function* (input) {
      yield* requireWholePullRequest("getDiff", input.commit);
      const changes = yield* readChanges(input, input.cursor);
      let patch = "";
      let edits = 0;
      let truncated = changes.truncated;
      let index = changes.start;
      const pending = changes.differences.slice(
        changes.start,
        changes.start + MAX_DIFF_SLICE_FILES,
      );
      slice: for (const batch of Arr.chunksOf(pending, DIFF_READ_AHEAD_FILES)) {
        for (const section of yield* Effect.forEach(
          batch,
          (difference) => readSection(changes.at, difference),
          { concurrency: "unbounded" },
        )) {
          const full =
            byteLength(patch) + byteLength(section.section) > MAX_DIFF_SLICE_BYTES ||
            edits + section.edits > MAX_DIFF_SLICE_EDITS;
          if (index > changes.start && full) break slice;
          patch += section.section;
          edits += section.edits;
          truncated ||= section.truncated;
          index++;
        }
      }
      return { patch, truncated, nextCursor: changes.cursorAt(index) };
    }, mapError),

    getDiffFilePaths: Effect.fn("CodeCommitPullRequestProvider.getDiffFilePaths")(function* (
      input,
    ) {
      yield* requireWholePullRequest("getDiffFilePaths", input.commit);
      const changes = yield* readChanges(input, input.cursor);
      const end = changes.start + MAX_DIFF_SLICE_FILES;
      return {
        files: changes.differences.slice(changes.start, end).map((difference) => {
          const { oldPath, path } = toFileChange(difference);
          return { oldPath, newPath: path };
        }),
        nextCursor: changes.cursorAt(end),
      };
    }, mapError),

    getDiffFileContents: Effect.fn("CodeCommitPullRequestProvider.getDiffFileContents")(function* (
      input,
    ) {
      yield* requireWholePullRequest("getDiffFileContents", input.commit);
      const changes = yield* readChanges(input);
      const difference = changes.differences.find((item) => {
        const { oldPath, path } = toFileChange(item);
        return oldPath === input.oldPath && path === input.newPath;
      });
      if (difference === undefined)
        return yield* new Errors.CodeCommitNotFoundError({
          operation: "getDiffFileContents",
          resource: "blob",
        });
      const { oldContents, newContents } = yield* readTexts(changes.at, difference);
      return { oldContents, newContents };
    }, mapError),

    getFileRevisions: Effect.fn("CodeCommitPullRequestProvider.getFileRevisions")(function* (
      input,
    ) {
      const { differences, truncated } = yield* readChanges(input);
      const read = new Map(
        differences.map((item) => [toFileChange(item).path, item.afterBlob?.blobId ?? ""]),
      );
      return {
        revisions: new Map(
          input.paths.flatMap((path) => {
            const revision = read.get(path) ?? (truncated ? undefined : "");
            return revision === undefined ? [] : [[path, revision] as const];
          }),
        ),
      };
    }, mapError),

    runAction: Effect.fn("CodeCommitPullRequestProvider.runAction")(function* (input) {
      switch (input.action) {
        case "merge":
          return yield* merge(input);
        case "close": {
          const { at } = yield* open(input);
          return yield* cli.closePullRequest(at, input.number);
        }
        default:
          return yield* new Errors.CodeCommitUnsupportedError({ operation: input.action });
      }
    }, mapError),

    updateChangeRequest: Effect.fn("CodeCommitPullRequestProvider.updateChangeRequest")(function* (
      input,
    ) {
      const { at } = yield* open(input);
      if (input.title !== undefined) yield* cli.updateTitle(at, input.number, input.title);
      if (input.body !== undefined) yield* cli.updateDescription(at, input.number, input.body);
    }, mapError),

    comment: Effect.fn("CodeCommitPullRequestProvider.comment")(function* (input) {
      const { at, pr } = yield* open(input);
      yield* cli.postComment(at, pr, { content: input.body });
    }, mapError),

    updateComment: Effect.fn("CodeCommitPullRequestProvider.updateComment")(function* (input) {
      const at = yield* requireComment(input, input.commentId);
      yield* cli.updateComment(at, { commentId: input.commentId, content: input.body });
    }, mapError),

    replyToThread: Effect.fn("CodeCommitPullRequestProvider.replyToThread")(function* (input) {
      const at = yield* requireComment(input, input.threadId);
      yield* cli.postCommentReply(at, { commentId: input.threadId, content: input.body });
    }, mapError),

    submitReview: Effect.fn("CodeCommitPullRequestProvider.submitReview")(function* (input) {
      const operation = "submitReview";
      if (
        input.verdict === "request-changes" ||
        input.comments.some((comment) => comment.startPosition !== undefined)
      )
        return yield* new Errors.CodeCommitUnsupportedError({ operation });
      const { at, pr } = yield* open(input);
      yield* requireHead(operation, pr, input.expectedHeadSha);
      const target = pr.pullRequestTargets[0];
      const drafts = input.comments.map(({ path, oldPath, position, body }) => {
        const before =
          position.kind === "deleted" || (position.kind === "context" && position.side === "left");
        const location: Json.CommentLocation = {
          filePath: before ? (oldPath ?? path) : path,
          filePosition: before ? position.oldLine : position.newLine,
          relativeFileVersion: before ? "BEFORE" : "AFTER",
        };
        return { content: body, location };
      });
      // Comments on the old side count lines in the destination branch's tip, but the diff shows
      // the merge base, so the two only agree while that branch has not moved.
      if (
        target.mergeBase !== target.destinationCommit &&
        drafts.some(({ location }) => location.relativeFileVersion === "BEFORE")
      )
        return yield* new Errors.CodeCommitConflictError({ operation, reason: "base-moved" });
      if (input.body.trim()) yield* cli.postComment(at, pr, { content: input.body });
      yield* Effect.forEach(drafts, (draft) => cli.postComment(at, pr, draft), { discard: true });
      if (input.verdict === "approve") yield* cli.approvePullRequest(at, pr);
    }, mapError),

    listReviewerCandidates: unsupported("listReviewerCandidates"),
    setReviewerRequest: unsupported("setReviewerRequest"),
    setReaction: unsupported("setReaction"),
    setThreadResolution: unsupported("setThreadResolution"),
  };
  return provider;
});
