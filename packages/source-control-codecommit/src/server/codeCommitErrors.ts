import * as Schema from "effect/Schema";

const fields = { operation: Schema.String };

/** The command that signs in again with the profile a repository uses. */
const signInCommand = (profile: string | null): string =>
  profile === null ? "aws sso login" : `aws sso login --profile ${profile}`;

const profileName = (profile: string | null): string =>
  profile === null ? "the default AWS profile" : `AWS profile ${profile}`;

export class CodeCommitCliUnavailableError extends Schema.TaggedError<CodeCommitCliUnavailableError>()(
  "CodeCommitCliUnavailableError",
  { ...fields },
) {
  get detail(): string {
    return "AWS CLI v2 is required. Install `aws` on the server.";
  }
}

export class CodeCommitCredentialsError extends Schema.TaggedError<CodeCommitCredentialsError>()(
  "CodeCommitCredentialsError",
  {
    ...fields,
    reason: Schema.Literals(["sso-expired", "invalid", "missing", "profile-not-found"]),
    profile: Schema.NullOr(Schema.String),
  },
) {
  get detail(): string {
    const name = profileName(this.profile);
    switch (this.reason) {
      case "sso-expired":
        return `The sign-in of ${name} expired. Run \`${signInCommand(this.profile)}\`.`;
      case "profile-not-found":
        return `The server has no ${name}. Check the repository's git credential helper.`;
      case "missing":
        return `There are no credentials for ${name}. Run \`${signInCommand(this.profile)}\`.`;
      case "invalid":
        return `AWS refused the credentials of ${name}. Run \`${signInCommand(this.profile)}\`.`;
    }
  }
}

export class CodeCommitAccessDeniedError extends Schema.TaggedError<CodeCommitAccessDeniedError>()(
  "CodeCommitAccessDeniedError",
  { ...fields, profile: Schema.NullOr(Schema.String) },
) {
  get detail(): string {
    return `AWS denied this to ${profileName(this.profile)}. Check its CodeCommit permissions.`;
  }
}

export class CodeCommitThrottledError extends Schema.TaggedError<CodeCommitThrottledError>()(
  "CodeCommitThrottledError",
  { ...fields, profile: Schema.NullOr(Schema.String) },
) {
  get detail(): string {
    return `AWS is limiting requests from ${profileName(this.profile)}. Try again in a minute.`;
  }
}

export class CodeCommitNotFoundError extends Schema.TaggedError<CodeCommitNotFoundError>()(
  "CodeCommitNotFoundError",
  {
    ...fields,
    resource: Schema.Literals([
      "pull-request",
      "repository",
      "commit",
      "comment",
      "blob",
      "remote",
    ]),
  },
) {
  get detail(): string {
    return {
      "pull-request": "The pull request was not found in this CodeCommit repository.",
      repository: "The CodeCommit repository was not found in this AWS account.",
      commit: "The commit was not found in this CodeCommit repository.",
      comment: "The comment was not found on this pull request.",
      blob: "The file was not found in this CodeCommit repository.",
      remote: "This checkout has no remote for the CodeCommit repository.",
    }[this.resource];
  }
}

export class CodeCommitConflictError extends Schema.TaggedError<CodeCommitConflictError>()(
  "CodeCommitConflictError",
  {
    ...fields,
    reason: Schema.Literals([
      "revision-changed",
      "source-commit-changed",
      "destination-reference-changed",
      "pull-request-closed",
      "approval-by-author",
      "not-approved",
      "merge-conflict",
      "base-moved",
    ]),
  },
) {
  get detail(): string {
    return {
      "revision-changed": "The pull request changed. Refresh before retrying.",
      "source-commit-changed": "The source branch changed. Refresh before retrying.",
      "destination-reference-changed": "The destination branch changed. Refresh before retrying.",
      "pull-request-closed": "The pull request is already closed.",
      "approval-by-author": "Authors cannot approve their own pull requests.",
      "not-approved": "The pull request is not approved yet.",
      "merge-conflict": "Resolve the merge conflicts before merging.",
      "base-moved":
        this.operation === "submitReview"
          ? "The destination branch differs from the diff base. Comment on the new side instead."
          : "The diff base changed. Refresh before retrying.",
    }[this.reason];
  }
}

export class CodeCommitUnsupportedError extends Schema.TaggedError<CodeCommitUnsupportedError>()(
  "CodeCommitUnsupportedError",
  { ...fields },
) {
  get detail(): string {
    return this.operation === "createRepository"
      ? "T3 Code cannot create CodeCommit repositories. Create it in AWS, then add it as a remote."
      : "AWS CodeCommit does not support this operation.";
  }
}

export class CodeCommitCommandFailedError extends Schema.TaggedError<CodeCommitCommandFailedError>()(
  "CodeCommitCommandFailedError",
  { ...fields, exception: Schema.optionalKey(Schema.String) },
) {
  get detail(): string {
    return this.operation.startsWith("merge-pull-request-by-")
      ? "The merge result is unknown. Refresh the pull request before retrying."
      : `The AWS command ${this.operation} failed${this.exception ? ` with ${this.exception}` : ""}.`;
  }
}

export class CodeCommitDecodeError extends Schema.TaggedError<CodeCommitDecodeError>()(
  "CodeCommitDecodeError",
  { ...fields, cause: Schema.optionalKey(Schema.Defect()) },
) {
  get detail(): string {
    return `The AWS response to ${this.operation} could not be read.`;
  }
}

export class CodeCommitReferenceError extends Schema.TaggedError<CodeCommitReferenceError>()(
  "CodeCommitReferenceError",
  { ...fields },
) {
  get detail(): string {
    return "This is not a CodeCommit pull request number or link.";
  }
}

export class CodeCommitBodyReadError extends Schema.TaggedError<CodeCommitBodyReadError>()(
  "CodeCommitBodyReadError",
  { ...fields, cause: Schema.Defect() },
) {
  get detail(): string {
    return "The pull request description file could not be read.";
  }
}

export type CodeCommitError =
  | CodeCommitCliUnavailableError
  | CodeCommitCredentialsError
  | CodeCommitAccessDeniedError
  | CodeCommitThrottledError
  | CodeCommitNotFoundError
  | CodeCommitConflictError
  | CodeCommitUnsupportedError
  | CodeCommitCommandFailedError
  | CodeCommitDecodeError
  | CodeCommitReferenceError
  | CodeCommitBodyReadError;

const INVALID_CREDENTIALS = new Set([
  "ExpiredTokenException",
  "ExpiredToken",
  "UnrecognizedClientException",
  "InvalidClientTokenId",
  "InvalidSignatureException",
  "IncompleteSignature",
  "MissingAuthenticationToken",
  "SignatureDoesNotMatch",
  "AuthFailure",
]);

const CONFLICTS: Readonly<Record<string, CodeCommitConflictError["reason"]>> = {
  RevisionNotCurrentException: "revision-changed",
  TipOfSourceReferenceIsDifferentException: "source-commit-changed",
  ConcurrentReferenceUpdateException: "destination-reference-changed",
  PullRequestAlreadyClosedException: "pull-request-closed",
  PullRequestCannotBeApprovedByAuthorException: "approval-by-author",
  PullRequestApprovalRulesNotSatisfiedException: "not-approved",
  ManualMergeRequiredException: "merge-conflict",
};

const MISSING: Readonly<Record<string, CodeCommitNotFoundError["resource"]>> = {
  PullRequestDoesNotExistException: "pull-request",
  RepositoryDoesNotExistException: "repository",
  CommitDoesNotExistException: "commit",
  CommentDoesNotExistException: "comment",
  BlobIdDoesNotExistException: "blob",
};

/** Reads the exception name alone, the one part of AWS's answer an error may repeat. */
export function classifyCodeCommitException(
  operation: string,
  exception: string,
  profile: string | null,
): CodeCommitError {
  if (/Throttl|TooManyRequests|^429$/iu.test(exception))
    return new CodeCommitThrottledError({ operation, profile });
  // SSO answers an ended session with UnauthorizedException.
  if (exception === "UnauthorizedException")
    return new CodeCommitCredentialsError({ operation, profile, reason: "sso-expired" });
  if (INVALID_CREDENTIALS.has(exception))
    return new CodeCommitCredentialsError({ operation, profile, reason: "invalid" });
  if (/AccessDenied|NotAuthorized|Forbidden/iu.test(exception))
    return new CodeCommitAccessDeniedError({ operation, profile });
  const conflict = CONFLICTS[exception];
  if (conflict) return new CodeCommitConflictError({ operation, reason: conflict });
  const resource = MISSING[exception];
  if (resource) return new CodeCommitNotFoundError({ operation, resource });
  return new CodeCommitCommandFailedError({
    operation,
    ...(/^\w{1,100}$/u.test(exception) ? { exception } : {}),
  });
}

/** Never copies the AWS CLI's text into the error: it names accounts, roles and users. */
export function classifyCodeCommitFailure(
  operation: string,
  stderr: string,
  profile: string | null,
): CodeCommitError {
  const exception = /An error occurred \(([^)]+)\) when calling/u.exec(stderr)?.[1] ?? "";
  const named = classifyCodeCommitException(operation, exception, profile);
  // SSO throttles credential reads too, and its text also mentions SSO, so the name comes first.
  if (named._tag !== "CodeCommitCommandFailedError") return named;
  if (/sso.*(?:expired|invalid)|Token has expired|aws sso login/iu.test(stderr))
    return new CodeCommitCredentialsError({ operation, profile, reason: "sso-expired" });
  if (/config profile .* could not be found/iu.test(stderr))
    return new CodeCommitCredentialsError({ operation, profile, reason: "profile-not-found" });
  if (/Unable to (?:locate|retrieve) credentials/iu.test(stderr))
    return new CodeCommitCredentialsError({ operation, profile, reason: "missing" });
  if (exception === "" && /AccessDenied|NotAuthorized|Forbidden|explicit deny/iu.test(stderr))
    return new CodeCommitAccessDeniedError({ operation, profile });
  return named;
}
