import { isMissingExecutable } from "@t3tools/source-control-core/server/discovery";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";

import {
  codeCommitHost,
  codeCommitRegionOfHost,
  isAwsAccountId,
  parseCodeCommitRemote,
  parseCodeCommitRepository,
} from "../shared/codeCommitRemote.ts";
import * as Api from "./codeCommitApi.ts";
import * as Errors from "./codeCommitErrors.ts";
import * as Json from "./codeCommitJson.ts";

const MAX_PAGES = 100;
const PAGE_SIZE = 100;
const DEFAULT_OWNER = "default";
// Someone can point a profile at another account while T3 runs; reads notice it after this long.
const IDENTITY_TTL = "1 minute";
const CLOSED_TTL = "12 hours";
// More at once only makes AWS refuse sooner; see `retryThrottled`.
const LIST_READS_AT_ONCE = 4;

// The AWS CLI reads a file for an argument that starts with file://, but not inside JSON.
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

export interface LocationInput {
  readonly cwd: string;
  /** `<account>/<repository>`; without it the checkout's own remote is used. */
  readonly repository?: string;
  readonly host?: string;
  readonly context?: {
    readonly remoteName: string;
    readonly remoteUrl: string;
    readonly requestedHost?: string;
  };
}

export interface Location {
  readonly cwd: string;
  readonly remoteName: string;
  readonly repository: string;
  readonly region: string;
  readonly profile: string | null;
  readonly owner: string;
  /** False when a repository was asked for by name alone, which can exist in several accounts. */
  readonly accountNamed: boolean;
}

const CODECOMMIT_HELPER = /\baws\b[\s\S]*\bcodecommit\s+credential-helper\b/u;

/** Git's own rule for `credential.<url>.helper`: `*` stands for one part of the host name. */
function matchesCredentialUrl(pattern: string, remote: URL): boolean {
  const url = URL.parse(pattern.includes("://") ? pattern : `https://${pattern}`);
  if (url === null || url.protocol !== remote.protocol || url.port !== remote.port) return false;
  const expected = url.hostname.split(".");
  const actual = remote.hostname.split(".");
  const path = url.pathname.replace(/\/+$/u, "");
  return (
    url.username === "" &&
    expected.length === actual.length &&
    expected.every((part, index) => part === "*" || part === actual[index]) &&
    `${remote.pathname}/`.startsWith(`${path}/`)
  );
}

/**
 * The profile git signs in with, from `git config -z --get-regexp`. Git asks every matching helper
 * in config order, and an empty one clears those before it; `--get-urlmatch` returns only one.
 */
export function profileFromCredentialConfig(config: string, remoteUrl: string): string | null {
  const remote = new URL(remoteUrl);
  let helpers: ReadonlyArray<string> = [];
  for (const entry of config.split("\u0000")) {
    const [key = "", ...lines] = entry.split("\n");
    const scope = /^credential\.(?:(.+)\.)?helper$/u.exec(key);
    if (scope === null || (scope[1] !== undefined && !matchesCredentialUrl(scope[1], remote)))
      continue;
    const helper = lines.join("\n");
    helpers = helper === "" ? [] : [...helpers, helper];
  }
  const helper = helpers.find((candidate) => CODECOMMIT_HELPER.test(candidate));
  if (helper === undefined) return null;
  const value = /(?:--profile(?:\s+|=)|AWS_PROFILE=)(?:"([^"]+)"|'([^']+)'|([^\s"']+))/u.exec(
    helper,
  );
  return value?.[1] ?? value?.[2] ?? value?.[3] ?? null;
}

const sameName = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

const decodeAnswer =
  <S extends Schema.Codec<unknown, unknown, never, never>>(operation: string, schema: S) =>
  (answer: string) =>
    Schema.decodeEffect(Schema.fromJsonString(schema))(answer).pipe(
      Effect.mapError((cause) => new Errors.CodeCommitDecodeError({ operation, cause })),
    );

const make = Effect.gen(function* () {
  const host = yield* SourceControlHost.SourceControlHost;
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const profilesByOwner = yield* Ref.make<ReadonlyMap<string, Location>>(new Map());

  const execute = Effect.fn("CodeCommitCli.execute")(function* (input: {
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly profile: string | null;
    readonly region?: string;
  }) {
    const operation = input.args[1] ?? "aws";
    const result = yield* host.process
      .run({
        operation: `CodeCommitCli.${operation}`,
        command: "aws",
        cwd: input.cwd,
        args: [
          ...input.args,
          "--output",
          "json",
          "--no-cli-pager",
          ...(input.region ? ["--region", input.region] : []),
          ...(input.profile ? ["--profile", input.profile] : []),
        ],
        allowNonZeroExit: true,
        timeoutMs: 30_000,
        maxOutputBytes: 4 * 1024 * 1024,
        concurrency: { key: "codecommit", limit: 6 },
      })
      .pipe(
        Effect.mapError((cause) =>
          isMissingExecutable(cause)
            ? new Errors.CodeCommitCliUnavailableError({ operation })
            : new Errors.CodeCommitCommandFailedError({ operation }),
        ),
      );
    if (result.exitCode !== 0)
      return yield* Errors.classifyCodeCommitFailure(operation, result.stderr, input.profile);
    if (result.stdoutTruncated || result.stdoutInvalidUtf8)
      return yield* new Errors.CodeCommitDecodeError({ operation });
    return result.stdout;
  }, Api.retryThrottled);

  const readCaller = (at: Pick<Location, "cwd" | "profile" | "region">) =>
    execute({ ...at, args: ["sts", "get-caller-identity"] }).pipe(
      Effect.flatMap(decodeAnswer("get-caller-identity", Json.CallerIdentity)),
    );

  const credentialKey = (at: Pick<Location, "profile" | "region">) =>
    `${at.region}\u0000${at.profile ?? ""}`;
  const callers = yield* Cache.makeWith(
    (key: string) => {
      const [region = "", profile = ""] = key.split("\u0000");
      return readCaller({ cwd: ".", profile: profile || null, region });
    },
    { capacity: 64, timeToLive: (exit) => (Exit.isSuccess(exit) ? IDENTITY_TTL : 0) },
  );
  const getCallerIdentity = (at: Pick<Location, "profile" | "region">) =>
    Cache.get(callers, credentialKey(at));

  // Kept in memory only. The AWS CLI renews temporary ones minutes before they expire.
  const credentials = yield* Cache.makeWith(
    (key: string) => {
      const [region = "", profile = ""] = key.split("\u0000");
      const operation = "export-credentials";
      return execute({
        cwd: ".",
        profile: profile || null,
        region,
        args: ["configure", operation, "--format", "process"],
      }).pipe(
        Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Json.Credentials))),
        // The cause would hold the credentials.
        Effect.catchTags({
          SchemaError: () => Effect.fail(new Errors.CodeCommitDecodeError({ operation })),
        }),
      );
    },
    { capacity: 64, timeToLive: (exit) => (Exit.isSuccess(exit) ? IDENTITY_TTL : 0) },
  );

  const read = Effect.fn("CodeCommitCli.read")(function* <
    S extends Schema.Codec<unknown, unknown, never, never>,
  >(
    { region, profile }: Pick<Location, "profile" | "region">,
    operation: Api.ReadOperation,
    input: Schema.JsonObject,
    schema: S,
  ) {
    const key = credentialKey({ region, profile });
    const answer = yield* Cache.get(credentials, key).pipe(
      Effect.flatMap((signedIn) =>
        Api.send(httpClient, { region, profile, credentials: signedIn, operation, input }).pipe(
          Api.retryThrottled,
        ),
      ),
      Effect.tapErrorTag("CodeCommitCredentialsError", () => Cache.invalidate(credentials, key)),
    );
    return yield* decodeAnswer(operation, schema)(answer);
  });

  // An SSO profile names its account in the AWS config, which stays readable while signed out.
  const accounts = yield* Cache.makeWith(
    (key: string) => {
      const [region = "", profile = ""] = key.split("\u0000");
      return execute({
        cwd: ".",
        profile: profile || null,
        args: ["configure", "get", "sso_account_id"],
      }).pipe(
        Effect.map((value) => value.trim()),
        Effect.catchTags({ CodeCommitCommandFailedError: () => Effect.succeed("") }),
        Effect.filterOrElse(isAwsAccountId, () =>
          getCallerIdentity({ region, profile: profile || null }).pipe(
            Effect.map((caller) => caller.Account),
          ),
        ),
      );
    },
    { capacity: 64, timeToLive: (exit) => (Exit.isSuccess(exit) ? IDENTITY_TTL : 0) },
  );

  const readProfile = Effect.fn("CodeCommitCli.readProfile")(function* (
    cwd: string,
    remote: { readonly region: string; readonly repository: string },
  ) {
    const failed = new Errors.CodeCommitCommandFailedError({ operation: "credential-helper" });
    const helper = yield* host.git
      .execute({
        operation: "CodeCommitCli.readProfile",
        cwd,
        args: ["config", "-z", "--get-regexp", "^credential\\.(.*\\.)?helper$"],
      })
      .pipe(
        Effect.catchTags({
          // Git exits with 1 when no helper is configured.
          GitCommandError: (cause) =>
            cause.exitCode === 1 ? Effect.succeed({ exitCode: 1, stdout: "" }) : failed,
        }),
      );
    if (helper.exitCode !== 0 && helper.exitCode !== 1) return yield* failed;
    return profileFromCredentialConfig(
      helper.stdout,
      `https://${codeCommitHost(remote.region)}/v1/repos/${remote.repository}`,
    );
  });

  const resolveLocation = Effect.fn("CodeCommitCli.resolveLocation")(function* (
    input: LocationInput,
  ) {
    const operation = "resolveLocation";
    const noRemote = new Errors.CodeCommitNotFoundError({ operation, resource: "remote" });
    const listing = yield* Effect.flatten(host.git.remotes(input.cwd)).pipe(
      Effect.mapError(() => noRemote),
    );
    const requested =
      input.repository === undefined ? null : parseCodeCommitRepository(input.repository);
    const requestedHost = input.host ?? input.context?.requestedHost;
    const requestedRegion =
      requestedHost === undefined ? null : codeCommitRegionOfHost(requestedHost);
    const contextRemote =
      input.context === undefined ? null : parseCodeCommitRemote(input.context.remoteUrl);
    const candidates = listing.remotes.flatMap((remote) => {
      const parsed = parseCodeCommitRemote(remote.url);
      return parsed !== null &&
        (requestedRegion === null || parsed.region === requestedRegion) &&
        (requested === null || sameName(parsed.repository, requested.name)) &&
        (contextRemote === null ||
          (parsed.region === contextRemote.region &&
            sameName(parsed.repository, contextRemote.repository)))
        ? [{ ...parsed, name: remote.name }]
        : [];
    });
    const remote =
      candidates.find((item) => item.name === input.context?.remoteName) ??
      candidates.find((item) => item.name === "origin") ??
      candidates[0];
    if (remote === undefined) return yield* noRemote;

    const profile = yield* readProfile(input.cwd, remote);
    const profileName = profile ?? DEFAULT_OWNER;
    const requestedOwner = requested?.owner ?? null;
    const account = Cache.get(accounts, credentialKey({ region: remote.region, profile }));
    const owner =
      requestedOwner !== null && !sameName(requestedOwner, profileName)
        ? yield* account
        : yield* account.pipe(Effect.orElseSucceed(() => profileName));
    const location: Location = {
      cwd: input.cwd,
      remoteName: remote.name,
      repository: remote.repository,
      region: remote.region,
      profile,
      owner,
      accountNamed: requested === null || requestedOwner !== null,
    };
    yield* Ref.update(profilesByOwner, (known) => new Map(known).set(owner, location));
    if (
      requestedOwner !== null &&
      !sameName(requestedOwner, owner) &&
      !sameName(requestedOwner, profileName)
    )
      return yield* new Errors.CodeCommitNotFoundError({ operation, resource: "repository" });
    return location;
  });

  // A name alone can match a repository in another account, and a profile can be pointed at
  // another account while its answer is cached. Neither may decide where a write goes.
  const command = Effect.fn("CodeCommitCli.command")(function* (
    at: Location,
    args: ReadonlyArray<string>,
  ) {
    const wrongAccount = new Errors.CodeCommitNotFoundError({
      operation: args[0] ?? "command",
      resource: "repository",
    });
    if (!at.accountNamed) return yield* wrongAccount;
    if ((yield* readCaller(at)).Account !== at.owner) return yield* wrongAccount;
    yield* execute({
      cwd: at.cwd,
      args: ["codecommit", ...args],
      profile: at.profile,
      region: at.region,
    });
  });

  const requireRepository = (at: Pick<Location, "repository">, pr: Json.PullRequestRecord) =>
    // Numbers are unique per account, so another repository's pull request can answer.
    sameName(pr.pullRequestTargets[0].repositoryName, at.repository)
      ? Effect.succeed(pr)
      : new Errors.CodeCommitNotFoundError({
          operation: "get-pull-request",
          resource: "pull-request",
        });

  const readPullRequest = (at: Pick<Location, "profile" | "region">, pullRequestId: string) =>
    read(at, "get-pull-request", { pullRequestId }, Json.PullRequest).pipe(
      Effect.map((answer) => answer.pullRequest),
    );

  const listSlots = yield* Cache.make({
    capacity: 64,
    lookup: (_: string) => Semaphore.make(LIST_READS_AT_ONCE),
  });
  // A closed pull request cannot be edited or opened again, so lists read each one once.
  const listed = yield* Cache.makeWith(
    Effect.fn("CodeCommitCli.readListed")(function* (key: string) {
      const [region = "", profileName = "", , pullRequestId = ""] = key.split("\u0000");
      const at = { region, profile: profileName || null };
      const slots = yield* Cache.get(listSlots, credentialKey(at));
      return yield* slots.withPermit(readPullRequest(at, pullRequestId));
    }),
    {
      capacity: 1000,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value.pullRequestStatus === "CLOSED" ? CLOSED_TTL : 0,
    },
  );

  const readPages = Effect.fn("CodeCommitCli.readPages")(function* <A, E, R>(
    page: (
      token: string | undefined,
    ) => Effect.Effect<
      { readonly items: ReadonlyArray<A>; readonly nextToken: string | undefined },
      E,
      R
    >,
  ) {
    const items: Array<A> = [];
    let token: string | undefined;
    for (let count = 0; count < MAX_PAGES; count++) {
      const response = yield* page(token);
      items.push(...response.items);
      token = response.nextToken;
      if (!token) return { items, truncated: false };
    }
    return { items, truncated: true };
  });

  return {
    resolveLocation,
    getCallerIdentity,

    /** Where an owner's repositories were last read from, for a checkout that has none of them. */
    knownLocation: (owner: string) =>
      Ref.get(profilesByOwner).pipe(Effect.map((known) => known.get(owner) ?? null)),

    listPullRequestIds: (
      at: Location,
      input: {
        readonly status: "OPEN" | "CLOSED";
        readonly authorArn?: string;
        readonly nextToken?: string;
        readonly maxResults?: number;
      },
    ) =>
      read(
        at,
        "list-pull-requests",
        {
          repositoryName: at.repository,
          pullRequestStatus: input.status,
          maxResults: input.maxResults ?? PAGE_SIZE,
          ...(input.authorArn ? { authorArn: input.authorArn } : {}),
          ...(input.nextToken ? { nextToken: input.nextToken } : {}),
        },
        Json.PullRequestIds,
      ),

    getPullRequest: (at: Location, number: number) =>
      readPullRequest(at, String(number)).pipe(Effect.flatMap((pr) => requireRepository(at, pr))),

    /** For the rows of a list: a closed one can be hours old. */
    getListedPullRequest: (at: Location, id: string) =>
      Cache.get(listed, `${credentialKey(at)}\u0000${at.owner}\u0000${id}`).pipe(
        Effect.flatMap((pr) => requireRepository(at, pr)),
      ),

    getApprovalStates: (at: Location, { pullRequestId, revisionId }: Json.PullRequestRecord) =>
      read(
        at,
        "get-pull-request-approval-states",
        { pullRequestId, revisionId },
        Json.ApprovalStates,
      ),

    evaluateApprovalRules: (at: Location, { pullRequestId, revisionId }: Json.PullRequestRecord) =>
      read(
        at,
        "evaluate-pull-request-approval-rules",
        { pullRequestId, revisionId },
        Json.ApprovalEvaluation,
      ),

    getMergeOptions: (at: Location, input: { source: string; destination: string }) =>
      read(
        at,
        "get-merge-options",
        {
          repositoryName: at.repository,
          sourceCommitSpecifier: input.source,
          destinationCommitSpecifier: input.destination,
          conflictDetailLevel: "LINE_LEVEL",
        },
        Json.MergeOptions,
      ),

    getMergeConflicts: (at: Location, input: { source: string; destination: string }) =>
      read(
        at,
        "get-merge-conflicts",
        {
          repositoryName: at.repository,
          sourceCommitSpecifier: input.source,
          destinationCommitSpecifier: input.destination,
          mergeOption: "THREE_WAY_MERGE",
          conflictDetailLevel: "LINE_LEVEL",
        },
        Json.MergeConflicts,
      ),

    getDifferences: (at: Location, input: { before: string; after: string }) =>
      readPages((token) =>
        read(
          at,
          "get-differences",
          {
            repositoryName: at.repository,
            beforeCommitSpecifier: input.before,
            afterCommitSpecifier: input.after,
            MaxResults: PAGE_SIZE,
            ...(token ? { NextToken: token } : {}),
          },
          Json.Differences,
        ).pipe(Effect.map((page) => ({ items: page.differences, nextToken: page.NextToken }))),
      ),

    readBlob: Effect.fn("CodeCommitCli.readBlob")(function* (at: Location, blobId: string) {
      const local = yield* host.git
        .execute({
          operation: "CodeCommitCli.readBlob",
          cwd: at.cwd,
          args: ["cat-file", "blob", blobId],
          maxOutputBytes: 1024 * 1024,
        })
        .pipe(Effect.option);
      if (local._tag === "Some" && local.value.exitCode === 0 && !local.value.stdoutTruncated)
        return local.value.stdout;
      const { content } = yield* read(
        at,
        "get-blob",
        { repositoryName: at.repository, blobId },
        Json.Blob,
      );
      return Buffer.from(content, "base64").toString("utf8");
    }),

    getComments: (at: Location, number: number) =>
      readPages((token) =>
        read(
          at,
          "get-comments-for-pull-request",
          {
            pullRequestId: String(number),
            maxResults: PAGE_SIZE,
            ...(token ? { nextToken: token } : {}),
          },
          Json.Comments,
        ).pipe(
          Effect.map((page) => ({
            items: page.commentsForPullRequestData,
            nextToken: page.nextToken,
          })),
        ),
      ),

    getRepository: (at: Location) =>
      read(at, "get-repository", { repositoryName: at.repository }, Json.Repository).pipe(
        Effect.map((result) => result.repositoryMetadata),
      ),

    approvePullRequest: (at: Location, pr: Json.PullRequestRecord) =>
      command(at, [
        "update-pull-request-approval-state",
        "--pull-request-id",
        pr.pullRequestId,
        "--revision-id",
        pr.revisionId,
        "--approval-state",
        "APPROVE",
      ]),

    createPullRequest: Effect.fn("CodeCommitCli.createPullRequest")(function* (
      at: Location,
      input: { source: string; destination: string; title: string; bodyFile: string },
    ) {
      const description = yield* fileSystem
        .readFileString(input.bodyFile)
        .pipe(
          Effect.mapError(
            (cause) =>
              new Errors.CodeCommitBodyReadError({ operation: "create-pull-request", cause }),
          ),
        );
      yield* command(at, [
        "create-pull-request",
        "--cli-input-json",
        encodeJson({
          title: input.title,
          description,
          targets: [
            {
              repositoryName: at.repository,
              sourceReference: input.source,
              destinationReference: input.destination,
            },
          ],
        }),
      ]);
    }),

    mergePullRequest: (
      at: Location,
      pr: Json.PullRequestRecord,
      method: "fast-forward" | "squash" | "three-way",
    ) =>
      command(at, [
        `merge-pull-request-by-${method}`,
        "--pull-request-id",
        pr.pullRequestId,
        "--repository-name",
        at.repository,
        "--source-commit-id",
        pr.pullRequestTargets[0].sourceCommit,
        ...(method === "fast-forward" ? [] : ["--conflict-detail-level", "LINE_LEVEL"]),
      ]),

    closePullRequest: (at: Location, number: number) =>
      command(at, [
        "update-pull-request-status",
        "--pull-request-id",
        String(number),
        "--pull-request-status",
        "CLOSED",
      ]),

    postComment: (
      at: Location,
      pr: Json.PullRequestRecord,
      input: { content: string; location?: Json.CommentLocation },
    ) =>
      command(at, [
        "post-comment-for-pull-request",
        "--cli-input-json",
        encodeJson({
          pullRequestId: pr.pullRequestId,
          repositoryName: at.repository,
          beforeCommitId: pr.pullRequestTargets[0].destinationCommit,
          afterCommitId: pr.pullRequestTargets[0].sourceCommit,
          content: input.content,
          ...(input.location ? { location: { ...input.location } } : {}),
        }),
      ]),

    postCommentReply: (at: Location, input: { commentId: string; content: string }) =>
      command(at, [
        "post-comment-reply",
        "--cli-input-json",
        encodeJson({ inReplyTo: input.commentId, content: input.content }),
      ]),

    updateComment: (at: Location, input: { commentId: string; content: string }) =>
      command(at, [
        "update-comment",
        "--cli-input-json",
        encodeJson({ commentId: input.commentId, content: input.content }),
      ]),

    updateTitle: (at: Location, number: number, title: string) =>
      command(at, [
        "update-pull-request-title",
        "--cli-input-json",
        encodeJson({ pullRequestId: String(number), title }),
      ]),

    updateDescription: (at: Location, number: number, description: string) =>
      command(at, [
        "update-pull-request-description",
        "--cli-input-json",
        encodeJson({ pullRequestId: String(number), description }),
      ]),
  };
});

export class CodeCommitCli extends Context.Service<CodeCommitCli, Effect.Success<typeof make>>()(
  "@t3tools/source-control-codecommit/server/CodeCommitCli",
) {}

export const layer = Layer.effect(CodeCommitCli, make);
