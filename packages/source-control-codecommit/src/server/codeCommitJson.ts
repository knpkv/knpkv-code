import type { PullRequestActor } from "@t3tools/contracts/pullRequest";
import * as Schema from "effect/Schema";

const date = Schema.DateFromString;

const blob = Schema.Struct({
  blobId: Schema.String,
  path: Schema.String,
  mode: Schema.optionalKey(Schema.String),
});

export const Difference = Schema.Struct({
  beforeBlob: Schema.optionalKey(blob),
  afterBlob: Schema.optionalKey(blob),
  changeType: Schema.Literals(["A", "D", "M"]),
});
export type Difference = typeof Difference.Type;

/** `get-differences` is the one operation that spells its paging fields with a capital. */
export const Differences = Schema.Struct({
  differences: Schema.Array(Difference),
  NextToken: Schema.optionalKey(Schema.String),
});

export const PullRequest = Schema.Struct({
  pullRequest: Schema.Struct({
    pullRequestId: Schema.String,
    title: Schema.String,
    description: Schema.optionalKey(Schema.String),
    creationDate: date,
    lastActivityDate: date,
    pullRequestStatus: Schema.Literals(["OPEN", "CLOSED"]),
    authorArn: Schema.String,
    revisionId: Schema.String,
    approvalRules: Schema.Array(Schema.Struct({ approvalRuleId: Schema.String })),
    pullRequestTargets: Schema.NonEmptyArray(
      Schema.Struct({
        repositoryName: Schema.String,
        sourceReference: Schema.String,
        destinationReference: Schema.String,
        sourceCommit: Schema.String,
        destinationCommit: Schema.String,
        mergeBase: Schema.String,
        mergeMetadata: Schema.optionalKey(Schema.Struct({ isMerged: Schema.Boolean })),
      }),
    ),
  }),
});
export type PullRequestRecord = typeof PullRequest.Type.pullRequest;

export const PullRequestIds = Schema.Struct({
  pullRequestIds: Schema.Array(Schema.String),
  nextToken: Schema.optionalKey(Schema.String),
});

export const CallerIdentity = Schema.Struct({ Arn: Schema.String, Account: Schema.String });

export const ApprovalStates = Schema.Struct({
  approvals: Schema.Array(
    Schema.Struct({
      userArn: Schema.String,
      approvalState: Schema.Literals(["APPROVE", "REVOKE"]),
    }),
  ),
});

export const ApprovalEvaluation = Schema.Struct({
  evaluation: Schema.Struct({
    approved: Schema.Boolean,
    approvalRulesNotSatisfied: Schema.Array(Schema.String),
  }),
});

export const MergeOptions = Schema.Struct({
  mergeOptions: Schema.Array(
    Schema.Literals(["FAST_FORWARD_MERGE", "SQUASH_MERGE", "THREE_WAY_MERGE"]),
  ),
});

export const MergeConflicts = Schema.Struct({ mergeable: Schema.Boolean });

export const Blob = Schema.Struct({ content: Schema.String });

export const Repository = Schema.Struct({
  repositoryMetadata: Schema.Struct({
    repositoryName: Schema.String,
    cloneUrlHttp: Schema.String,
    cloneUrlSsh: Schema.String,
    defaultBranch: Schema.optionalKey(Schema.String),
  }),
});

export const CommentLocation = Schema.Struct({
  filePath: Schema.String,
  filePosition: Schema.Number,
  relativeFileVersion: Schema.Literals(["BEFORE", "AFTER"]),
});
export type CommentLocation = typeof CommentLocation.Type;

export const Comment = Schema.Struct({
  commentId: Schema.String,
  content: Schema.optionalKey(Schema.String),
  creationDate: date,
  lastModifiedDate: date,
  authorArn: Schema.String,
  deleted: Schema.Boolean,
  inReplyTo: Schema.optionalKey(Schema.String),
});
export type Comment = typeof Comment.Type;

const CommentGroup = Schema.Struct({
  beforeCommitId: Schema.optionalKey(Schema.String),
  afterCommitId: Schema.String,
  location: Schema.optionalKey(CommentLocation),
  comments: Schema.Array(Comment),
});
export type CommentGroup = typeof CommentGroup.Type;

export const Comments = Schema.Struct({
  commentsForPullRequestData: Schema.Array(CommentGroup),
  nextToken: Schema.optionalKey(Schema.String),
});

/** The last part of an ARN is the user name, or the session name of a signed-in role. */
export function actorFromArn(arn: string): PullRequestActor {
  return { login: arn.split("/").at(-1) || arn, name: null, avatarUrl: null };
}

export const pullRequestState = (pr: PullRequestRecord) =>
  pr.pullRequestTargets[0].mergeMetadata?.isMerged
    ? "merged"
    : pr.pullRequestStatus === "OPEN"
      ? "open"
      : "closed";

export const branchName = (ref: string): string => ref.replace(/^refs\/heads\//u, "");

export const normalizeComment = (comment: Comment, viewerArn: string) => {
  const createdAt = comment.creationDate.toISOString();
  const modifiedAt = comment.lastModifiedDate.toISOString();
  return {
    id: comment.commentId,
    author: actorFromArn(comment.authorArn),
    body: comment.deleted ? "[deleted]" : (comment.content ?? ""),
    createdAt,
    editedAt: modifiedAt === createdAt ? null : modifiedAt,
    url: null,
    canEdit: !comment.deleted && comment.authorArn === viewerArn,
  };
};
