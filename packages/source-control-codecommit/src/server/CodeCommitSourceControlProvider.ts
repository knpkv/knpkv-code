import { type ChangeRequest, SourceControlProviderError } from "@t3tools/contracts/sourceControl";
import * as Discovery from "@t3tools/source-control-core/server/discovery";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  codeCommitHost,
  codeCommitPullRequestUrl,
  codeCommitRepositoryUrl,
  formatCodeCommitRepository,
  parseCodeCommitPullRequestUrl,
  parseCodeCommitRemote,
} from "../shared/codeCommitRemote.ts";
import { definition } from "../shared/definition.ts";
import * as CodeCommitCli from "./CodeCommitCli.ts";
import * as Errors from "./codeCommitErrors.ts";
import * as Json from "./codeCommitJson.ts";

const { kind } = definition;

// CodeCommit cannot filter by branch, so each listed pull request costs one more read.
const CLOSED_PULL_REQUESTS_READ = 20;

const decodeCaller = Schema.decodeResult(Schema.fromJsonString(Json.CallerIdentity));

export const discovery = {
  type: "cli",
  kind,
  label: definition.label,
  executable: "aws",
  versionArgs: ["--version"],
  authArgs: ["sts", "get-caller-identity", "--output", "json", "--no-cli-pager"],
  installHint:
    "Install AWS CLI v2, then run `aws sso login --profile <profile>` for each repository's profile.",
  parseAuth: (input) => {
    const caller = input.exitCode === 0 ? decodeCaller(input.stdout) : null;
    return caller !== null && Result.isSuccess(caller)
      ? Discovery.providerAuth({
          status: "authenticated",
          account: Json.actorFromArn(caller.success.Arn).login,
        })
      : // The default profile says nothing about the profiles the repositories use.
        Discovery.providerAuth({
          status: "unknown",
          detail: "Each repository signs in with the AWS profile in its git credential helper.",
        });
  },
} satisfies Discovery.SourceControlCliDiscoverySpec;

/** A link also says which account, region and repository its number belongs to. */
function parseReference(reference: string) {
  const url = URL.parse(reference);
  if (url !== null) {
    const link = parseCodeCommitPullRequestUrl(url);
    return link === null
      ? null
      : {
          number: link.number,
          repository: formatCodeCommitRepository(link.repository),
          host: codeCommitHost(link.region),
        };
  }
  const number = Number(reference.replace(/^#/u, ""));
  return Number.isSafeInteger(number) && number > 0 ? { number } : null;
}

function toChangeRequest(at: CodeCommitCli.Location, pr: Json.PullRequestRecord): ChangeRequest {
  const target = pr.pullRequestTargets[0];
  const number = Number(pr.pullRequestId);
  const state = Json.pullRequestState(pr);
  const updatedAt = pr.lastActivityDate.toISOString();
  return {
    provider: kind,
    number,
    title: pr.title,
    url: codeCommitPullRequestUrl(at.region, { owner: at.owner, name: at.repository }, number),
    baseRefName: Json.branchName(target.destinationReference),
    headRefName: Json.branchName(target.sourceReference),
    headSha: target.sourceCommit,
    state,
    isCrossRepository: false,
    closedAt: state === "open" ? null : updatedAt,
    mergedAt: state === "merged" ? updatedAt : null,
    updatedAt: Option.some(DateTime.makeUnsafe(pr.lastActivityDate)),
  };
}

const mapError = (operation: string, cwd: string) =>
  Effect.mapError(
    (error: Errors.CodeCommitError) =>
      new SourceControlProviderError({
        provider: kind,
        operation,
        command: "aws",
        cwd,
        detail: error.detail,
        cause: error,
      }),
  );

export const make = Effect.gen(function* () {
  const cli = yield* CodeCommitCli.CodeCommitCli;
  const host = yield* SourceControlHost.SourceControlHost;

  const readReference = Effect.fn("CodeCommitSourceControlProvider.readReference")(function* (
    input: CodeCommitCli.LocationInput & { readonly reference: string },
  ) {
    const parsed = parseReference(input.reference);
    if (parsed === null)
      return yield* new Errors.CodeCommitReferenceError({ operation: "getChangeRequest" });
    const { number, ...repository } = parsed;
    const at = yield* cli.resolveLocation({ ...input, ...repository });
    return { at, pr: yield* cli.getPullRequest(at, number) };
  });

  /** The remote URL has no account in it, and two accounts can hold the same repository name. */
  const addressOf = Effect.fn("CodeCommitSourceControlProvider.addressOf")(function* (
    cwd: string,
    remoteName: string,
    remoteUrl: string,
  ) {
    const remote = parseCodeCommitRemote(remoteUrl);
    if (remote === null) return null;
    const at = yield* cli
      .resolveLocation({ cwd, context: { remoteName, remoteUrl } })
      .pipe(Effect.option);
    if (Option.isNone(at)) return null;
    const { owner, repository: name, region } = at.value;
    const displayName = formatCodeCommitRepository({ owner, name });
    return {
      canonicalKey: `${codeCommitHost(region)}/${displayName}`.toLowerCase(),
      displayName,
      owner,
      name,
      webUrl: codeCommitRepositoryUrl(region, name),
    };
  });

  return SourceControlProvider.SourceControlProvider.of({
    kind,
    repositoryNameFromRemoteUrl: (url) => parseCodeCommitRemote(url)?.repository ?? null,

    refineRepositoryIdentity: Effect.fn("CodeCommitSourceControlProvider.refineRepositoryIdentity")(
      function* ({ identity }) {
        if (!identity.rootPath) return identity;
        const { remoteName, remoteUrl } = identity.locator;
        const address = yield* addressOf(identity.rootPath, remoteName, remoteUrl);
        if (address === null) return identity;
        const { origin, ...rest } = identity;
        const originAddress =
          origin?.remoteUrl === undefined
            ? null
            : yield* addressOf(identity.rootPath, "origin", origin.remoteUrl);
        const refinedOrigin =
          origin === undefined || originAddress === null
            ? origin
            : originAddress.canonicalKey === address.canonicalKey
              ? undefined
              : {
                  ...origin,
                  canonicalKey: originAddress.canonicalKey,
                  displayName: originAddress.displayName,
                };
        return {
          ...rest,
          ...address,
          provider: kind,
          ...(refinedOrigin === undefined ? {} : { origin: refinedOrigin }),
        };
      },
    ),

    listChangeRequests: Effect.fn("CodeCommitSourceControlProvider.listChangeRequests")(
      function* (input) {
        const at = yield* cli.resolveLocation({ cwd: input.cwd, ...contextOf(input) });
        const branch = SourceControlProvider.sourceBranch(input);
        const limit = input.limit ?? 20;
        const items: Array<ChangeRequest> = [];
        const statuses: ReadonlyArray<"OPEN" | "CLOSED"> =
          input.state === "all" ? ["OPEN", "CLOSED"] : [input.state === "open" ? "OPEN" : "CLOSED"];
        for (const status of statuses) {
          let nextToken: string | undefined;
          do {
            const page = yield* cli.listPullRequestIds(at, {
              status,
              ...(status === "CLOSED" ? { maxResults: CLOSED_PULL_REQUESTS_READ } : {}),
              ...(nextToken ? { nextToken } : {}),
            });
            const records = yield* Effect.forEach(
              page.pullRequestIds,
              (id) => cli.getPullRequest(at, Number(id)),
              { concurrency: "unbounded" },
            );
            items.push(
              ...records
                .map((pr) => toChangeRequest(at, pr))
                .filter(
                  (item) =>
                    item.headRefName === branch &&
                    (input.state === "all" || item.state === input.state),
                ),
            );
            nextToken = status === "OPEN" ? page.nextToken : undefined;
          } while (nextToken && items.length < limit);
          if (items.length >= limit) break;
        }
        return items.slice(0, limit);
      },
      (effect, input) => effect.pipe(mapError("listChangeRequests", input.cwd)),
    ),

    getChangeRequest: Effect.fn("CodeCommitSourceControlProvider.getChangeRequest")(
      function* (input) {
        const { at, pr } = yield* readReference(input);
        return toChangeRequest(at, pr);
      },
      (effect, input) => effect.pipe(mapError("getChangeRequest", input.cwd)),
    ),

    createChangeRequest: Effect.fn("CodeCommitSourceControlProvider.createChangeRequest")(
      function* (input) {
        const at = yield* cli.resolveLocation({ cwd: input.cwd, ...contextOf(input) });
        yield* cli.createPullRequest(at, {
          source: SourceControlProvider.sourceBranch(input),
          destination: input.target?.refName ?? input.baseRefName,
          title: input.title,
          bodyFile: input.bodyFile,
        });
      },
      (effect, input) => effect.pipe(mapError("createChangeRequest", input.cwd)),
    ),

    getRepositoryCloneUrls: Effect.fn("CodeCommitSourceControlProvider.getRepositoryCloneUrls")(
      function* (input) {
        const at = yield* cli.resolveLocation(input);
        const repository = yield* cli.getRepository(at);
        return {
          nameWithOwner: formatCodeCommitRepository({ owner: at.owner, name: at.repository }),
          url: repository.cloneUrlHttp,
          sshUrl: repository.cloneUrlSsh,
        };
      },
      (effect, input) => effect.pipe(mapError("getRepositoryCloneUrls", input.cwd)),
    ),

    createRepository: Effect.fn("CodeCommitSourceControlProvider.createRepository")(
      (_input) =>
        Effect.fail(new Errors.CodeCommitUnsupportedError({ operation: "createRepository" })),
      (effect, input) => effect.pipe(mapError("createRepository", input.cwd)),
    ),

    getDefaultBranch: Effect.fn("CodeCommitSourceControlProvider.getDefaultBranch")(
      function* (input) {
        const at = yield* cli.resolveLocation(input);
        const { defaultBranch } = yield* cli.getRepository(at);
        return defaultBranch === undefined ? null : Json.branchName(defaultBranch);
      },
      (effect, input) => effect.pipe(mapError("getDefaultBranch", input.cwd)),
    ),

    checkoutChangeRequest: Effect.fn("CodeCommitSourceControlProvider.checkoutChangeRequest")(
      function* (input) {
        const { at, pr } = yield* readReference(input).pipe(
          mapError("checkoutChangeRequest", input.cwd),
        );
        const branch = Json.branchName(pr.pullRequestTargets[0].sourceReference);
        const remote = { cwd: input.cwd, remoteName: at.remoteName, remoteBranch: branch };
        yield* Effect.gen(function* () {
          const branches = yield* host.git.listLocalBranchNames(input.cwd);
          if (input.force === true || !branches.includes(branch))
            yield* host.git.fetchRemoteBranch({ ...remote, localBranch: branch });
          else yield* host.git.fetchRemoteTrackingBranch(remote);
          yield* host.git.setBranchUpstream({ ...remote, branch });
          yield* host.git.switchRef({ cwd: input.cwd, refName: branch });
        }).pipe(
          Effect.mapError(
            (cause) =>
              new SourceControlProviderError({
                provider: kind,
                operation: "checkoutChangeRequest",
                command: "git",
                cwd: input.cwd,
                detail: "The pull request's branch could not be checked out.",
                cause,
              }),
          ),
        );
      },
    ),
  });
});

/** Drops `source` and other fields that share a name with a location but mean something else. */
const contextOf = (input: { readonly context?: CodeCommitCli.LocationInput["context"] }) =>
  input.context === undefined ? {} : { context: input.context };
