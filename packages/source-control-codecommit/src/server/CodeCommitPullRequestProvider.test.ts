// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads AWS CLI captures from fixture files.
import * as NodeFS from "node:fs";

import { expect, it } from "@effect/vitest";
import type { SourceControlProcessInput } from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as CodeCommitCli from "./CodeCommitCli.ts";
import * as CodeCommitPullRequestProvider from "./CodeCommitPullRequestProvider.ts";
import * as CodeCommitSourceControlProvider from "./CodeCommitSourceControlProvider.ts";

const HOST = "git-codecommit.eu-central-1.amazonaws.com";
const REMOTE_URL = `https://${HOST}/v1/repos/demo-repo`;
const HEAD = "d349f593efda93943430fb64030cf0a0825962a1";
const ACCOUNTS: Readonly<Record<string, string>> = {
  first: "111111111111",
  second: "222222222222",
};

const fixture = (name: string) =>
  NodeFS.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
const decodeText = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);

type Answer = ReturnType<typeof TestHost.processOutput>;
const answer = (value: Schema.Json) => TestHost.processOutput(encode(value));
const failure = (stderr: string) =>
  TestHost.processOutput("", { stderr, exitCode: ChildProcessSpawner.ExitCode(254) });

const argument = (request: SourceControlProcessInput, name: string) =>
  request.args[request.args.indexOf(name) + 1] ?? "";
const operationOf = (request: SourceControlProcessInput) => request.args[1] ?? "";
const jsonInput = (request: SourceControlProcessInput) =>
  decodeText(argument(request, "--cli-input-json"));

const RESPONSES: Readonly<Record<string, string>> = {
  "get-pull-request": "get-pull-request-open.json",
  "get-pull-request-approval-states": "get-pull-request-approval-states-open.json",
  "evaluate-pull-request-approval-rules": "evaluate-pull-request-approval-rules-open.json",
  "get-merge-options": "get-merge-options.json",
  "get-merge-conflicts": "get-merge-conflicts.json",
  "get-differences": "get-differences.json",
  "get-comments-for-pull-request": "get-comments-for-pull-request.json",
  "list-pull-requests": "list-pull-requests-open.json",
};

const callerOf = (account: string) =>
  answer({ Account: account, Arn: `arn:aws:sts::${account}:assumed-role/Developer/bob` });

/** Checkouts `/first` and `/second` hold the same repository name in two AWS accounts. */
const setup = Effect.fn("test.setup")(function* (
  override: (request: SourceControlProcessInput) => Answer | undefined = () => undefined,
) {
  const requests: Array<SourceControlProcessInput> = [];
  const services = Layer.merge(
    FileSystem.layerNoop({}),
    TestHost.layer({
      process: {
        run: (request) =>
          Effect.sync(() => {
            requests.push(request);
            const overridden = override(request);
            if (overridden) return overridden;
            const operation = operationOf(request);
            const account = ACCOUNTS[argument(request, "--profile")] ?? "";
            if (operation === "get-caller-identity") return callerOf(account);
            if (request.args[0] === "configure") return TestHost.processOutput(`${account}\n`);
            const file = RESPONSES[operation];
            return TestHost.processOutput(file === undefined ? "{}" : fixture(file));
          }),
      },
      git: {
        remotes: () =>
          Effect.succeed(
            Effect.succeed({
              remotes: [
                { name: "origin", url: REMOTE_URL, pushUrl: Option.none(), isPrimary: true },
              ],
              freshness: {
                source: "live-local",
                observedAt: DateTime.makeUnsafe("2026-10-26T00:00:00Z"),
                expiresAt: Option.none(),
              },
            }),
          ),
        execute: ({ cwd, args }) =>
          Effect.succeed(
            TestHost.processOutput(
              args[0] === "config"
                ? `credential.helper\n!aws --profile ${cwd.slice(1)} codecommit credential-helper $@\0`
                : `${args[2]}\n`,
            ),
          ),
      },
    }),
  );
  const cli = yield* CodeCommitCli.CodeCommitCli.pipe(
    Effect.provide(CodeCommitCli.layer.pipe(Layer.provide(services))),
  );
  const provider = yield* CodeCommitPullRequestProvider.make.pipe(
    Effect.provideService(CodeCommitCli.CodeCommitCli, cli),
  );
  const sourceControl = yield* CodeCommitSourceControlProvider.make.pipe(
    Effect.provideService(CodeCommitCli.CodeCommitCli, cli),
    Effect.provide(services),
  );
  const writes = () =>
    requests.filter((request) => /^(?:merge|update|post|create)-/u.test(operationOf(request)));
  return { provider, sourceControl, requests, writes };
});

const input = { cwd: "/first", repository: "111111111111/demo-repo", host: HOST, number: 101 };
const listing = {
  ...input,
  state: "all",
  involvement: "all",
  viewer: "bob",
  limit: 1,
} as const;

const withRules = (approved: boolean) => (request: SourceControlProcessInput) =>
  operationOf(request) === "evaluate-pull-request-approval-rules"
    ? answer({ evaluation: { approved, approvalRulesNotSatisfied: approved ? [] : ["Two"] } })
    : undefined;
const withOverriddenRules = (request: SourceControlProcessInput) =>
  operationOf(request) === "evaluate-pull-request-approval-rules"
    ? answer({ evaluation: { approved: false, overridden: true, approvalRulesNotSatisfied: [] } })
    : undefined;
const withConflicts = (request: SourceControlProcessInput) =>
  operationOf(request) === "get-merge-conflicts" ? answer({ mergeable: false }) : undefined;
const withoutRulesOrApprovals = (request: SourceControlProcessInput) =>
  operationOf(request) === "get-pull-request"
    ? TestHost.processOutput(
        fixture("get-pull-request-open.json").replace(
          /"approvalRules": \[[\s\S]*\]/u,
          '"approvalRules": []',
        ),
      )
    : operationOf(request) === "get-pull-request-approval-states"
      ? answer({ approvals: [] })
      : undefined;

it.effect.each([
  ["merge", "three-way"],
  ["squash", "squash"],
  ["fast-forward", "fast-forward"],
] as const)("merges an approved pull request with %s, pinned to the reviewed commit", (row) =>
  Effect.gen(function* () {
    const [mergeMethod, command] = row;
    const { provider, writes } = yield* setup();
    yield* provider.runAction({ ...input, action: "merge", mergeMethod, expectedHeadSha: HEAD });
    expect(writes().map(operationOf)).toEqual([`merge-pull-request-by-${command}`]);
    expect(writes().map((request) => argument(request, "--source-commit-id"))).toEqual([HEAD]);
  }),
);

it.effect.each([
  { why: "its approval rules are not met", override: withRules(false), text: "not approved" },
  {
    why: "it has no rules and nobody approved",
    override: withoutRulesOrApprovals,
    text: "not approved",
  },
  { why: "its rules are only overridden", override: withOverriddenRules, text: "not approved" },
  { why: "it has conflicts", override: withConflicts, text: "conflicts" },
  { why: "its branch moved", head: "0".repeat(40), text: "source branch changed" },
  {
    why: "it is closed",
    override: (request: SourceControlProcessInput) =>
      operationOf(request) === "get-pull-request"
        ? TestHost.processOutput(fixture("get-pull-request-merged.json"))
        : undefined,
    text: "already closed",
  },
])("refuses to merge a pull request when $why", ({ override, head = HEAD, text }) =>
  Effect.gen(function* () {
    const { provider, writes } = yield* setup(override);
    const error = yield* provider
      .runAction({ ...input, action: "merge", expectedHeadSha: head })
      .pipe(Effect.flip);
    expect(error.detail).toContain(text);
    expect(writes()).toEqual([]);
  }),
);

it.effect.each([
  { why: "approved and mergeable", override: undefined, actions: ["merge", "close"] },
  { why: "not approved", override: withRules(false), actions: ["close"] },
  { why: "conflicting", override: withConflicts, actions: ["close"] },
  {
    why: "of unknown mergeability",
    override: (request: SourceControlProcessInput) =>
      operationOf(request) === "get-merge-conflicts" ? failure("connection reset") : undefined,
    actions: ["close"],
  },
])("offers $actions on a pull request that is $why", ({ override, actions }) =>
  Effect.gen(function* () {
    const { provider } = yield* setup(override);
    const detail = yield* provider.getChangeRequest(input);
    expect(detail.viewerPermissions.actions).toEqual(actions);
  }),
);

it.effect.each([
  {
    why: "the repository is named without its account",
    target: { ...input, repository: "demo-repo" },
    override: undefined,
  },
  {
    why: "the checkout belongs to another account",
    target: { ...input, repository: "222222222222/demo-repo" },
    override: undefined,
  },
  {
    why: "the profile now signs in to another account",
    target: input,
    override: (request: SourceControlProcessInput) =>
      operationOf(request) === "get-caller-identity" ? callerOf("222222222222") : undefined,
  },
  {
    why: "the number belongs to another repository",
    target: input,
    override: (request: SourceControlProcessInput) =>
      operationOf(request) === "get-pull-request"
        ? TestHost.processOutput(fixture("get-pull-request-closed.json"))
        : undefined,
  },
])("writes nothing when $why", ({ target, override }) =>
  Effect.gen(function* () {
    const { provider, writes } = yield* setup(override);
    const approve = { ...target, verdict: "approve", body: "", comments: [] } as const;
    for (const write of [
      provider.submitReview(approve),
      provider.runAction({ ...target, action: "close" }),
      provider.runAction({ ...target, action: "merge" }),
      provider.comment({ ...target, body: "text" }),
    ])
      expect((yield* write.pipe(Effect.flip)).reason).toBe("not-found");
    expect(writes()).toEqual([]);
  }),
);

it.effect("keeps one repository name in two accounts apart", () =>
  Effect.gen(function* () {
    const { provider, sourceControl, requests } = yield* setup();
    const refine = sourceControl.refineRepositoryIdentity;
    if (refine === undefined) return yield* Effect.die("missing refineRepositoryIdentity");
    for (const [profile, account] of Object.entries(ACCOUNTS)) {
      const identity = yield* refine({
        identity: {
          canonicalKey: `${HOST}/v1/repos/demo-repo`,
          rootPath: `/${profile}`,
          locator: { source: "git-remote", remoteName: "origin", remoteUrl: REMOTE_URL },
        },
        resolveContext: () => Effect.succeed(null),
      });
      expect(identity.canonicalKey).toBe(`${HOST}/${account}/demo-repo`);
      requests.length = 0;
      const page = yield* provider.listChangeRequests({
        ...listing,
        cwd: `/${profile}`,
        repository: `${account}/demo-repo`,
      });
      expect(page.items[0]?.url).toContain(`account=${account}`);
      expect(new Set(requests.map((request) => argument(request, "--profile")))).toEqual(
        new Set([profile]),
      );
    }
  }),
);

it.effect("names the profile whose sign-in expired and how to sign in again", () =>
  Effect.gen(function* () {
    const { provider } = yield* setup((request) =>
      request.args[0] === "configure"
        ? undefined
        : failure("Error when retrieving token from sso: Token has expired and refresh failed"),
    );
    const error = yield* provider.listChangeRequests(listing).pipe(Effect.flip);
    expect(error.reason).toBe("unauthenticated");
    expect(error.accessHint).toContain("aws sso login --profile first");
  }),
);

it.effect.each([
  { failures: 2, outcome: "Success" },
  { failures: 100, outcome: "Failure" },
])("retries a throttled sign-in, $failures times refused: $outcome", ({ failures, outcome }) =>
  Effect.gen(function* () {
    let refused = 0;
    const { provider } = yield* setup((request) =>
      operationOf(request) === "list-pull-requests" && refused++ < failures
        ? failure(
            "An error occurred (TooManyRequestsException) when calling the GetRoleCredentials operation: HTTP 429",
          )
        : undefined,
    );
    const fiber = yield* provider
      .listChangeRequests(listing)
      .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 minute");
    const result = yield* Fiber.join(fiber);
    expect(result._tag).toBe(outcome);
    // Without a resource T3 would pause every account on the host.
    if (result._tag === "Failure")
      expect(result.failure).toMatchObject({ reason: "rate-limited", rateLimitResource: "first" });
  }),
);

it.effect("loses no pull request when one closes between two pages", () =>
  Effect.gen(function* () {
    const closed = new Set(["104"]);
    const { provider } = yield* setup((request) => {
      if (operationOf(request) === "list-pull-requests") {
        const { pullRequestStatus, nextToken } = jsonInput(request);
        if (pullRequestStatus === "CLOSED") return answer({ pullRequestIds: [...closed] });
        const page = nextToken === undefined ? ["107", "101"] : ["103", "102"];
        return answer({
          pullRequestIds: page.filter((id) => !closed.has(id)),
          ...(nextToken === undefined ? { nextToken: "opaque/token=".repeat(50) } : {}),
        });
      }
      const id = argument(request, "--pull-request-id");
      return operationOf(request) === "get-pull-request"
        ? TestHost.processOutput(
            fixture("get-pull-request-open.json")
              .replace('"101"', `"${id}"`)
              .replace('"OPEN"', closed.has(id) ? '"CLOSED"' : '"OPEN"'),
          )
        : undefined;
    });
    const numbers: Array<number> = [];
    let resumeAfter: string | undefined;
    for (let page = 0; page < 8; page++) {
      const result = yield* provider.listChangeRequests({
        ...listing,
        ...(resumeAfter === undefined
          ? {}
          : { cursor: { updatedBefore: "2026-10-26T00:00:00Z", delivered: page, resumeAfter } }),
      });
      numbers.push(...result.items.map((item) => item.number));
      if (page === 1) closed.add("101");
      resumeAfter = result.resumeAfter;
      if (resumeAfter === undefined) break;
      // The form PullRequestService accepts in a list cursor.
      expect(resumeAfter).toMatch(/^[\w.:~+-]{1,128}$/u);
    }
    expect(numbers).toEqual([107, 101, 103, 102, 104, 101]);
  }),
);

it.effect("reads ten closed pull requests at a time, also when every one was merged", () =>
  Effect.gen(function* () {
    const { provider, requests } = yield* setup((request) =>
      operationOf(request) === "list-pull-requests"
        ? answer({ pullRequestIds: Array.from({ length: 30 }, (_, index) => String(130 - index)) })
        : operationOf(request) === "get-pull-request"
          ? TestHost.processOutput(fixture("get-pull-request-merged.json"))
          : undefined,
    );
    const page = yield* provider.listChangeRequests({ ...listing, state: "closed", limit: 99 });
    expect(page).toMatchObject({ items: [], truncated: true, thinned: true });
    expect(page.resumeAfter).toBe("CLOSED:125.124.123.122.121");
    expect(requests.filter((request) => operationOf(request) === "get-pull-request")).toHaveLength(
      10,
    );
  }),
);

it.effect("opens a pull request link only from a checkout of the account it names", () =>
  Effect.gen(function* () {
    const { sourceControl } = yield* setup();
    const open = (cwd: string) =>
      sourceControl.getChangeRequest({
        cwd,
        reference:
          "https://eu-central-1.console.aws.amazon.com/codesuite/codecommit/repositories/demo-repo/pull-requests/101/details?region=eu-central-1&account=222222222222",
      });
    expect((yield* open("/first").pipe(Effect.flip)).detail).toContain("not found");
    expect((yield* open("/second")).url).toContain("account=222222222222");
  }),
);

it.effect("marks a comment on the old side outdated when it counts lines in another commit", () =>
  Effect.gen(function* () {
    const target = { base: "79ea4c3b549c530b39cdbb7a892d1f45f1a03fb9", other: "0".repeat(40) };
    const comment = (commentId: string, beforeCommitId: string) => ({
      beforeCommitId,
      afterCommitId: HEAD,
      location: { filePath: "a.ts", filePosition: 3, relativeFileVersion: "BEFORE" },
      comments: [
        {
          commentId,
          content: "text",
          creationDate: "2026-10-26T00:00:00Z",
          lastModifiedDate: "2026-10-26T00:00:00Z",
          authorArn: "arn:aws:sts::111111111111:assumed-role/Developer/carol",
          deleted: false,
        },
      ],
    });
    const { provider } = yield* setup((request) =>
      operationOf(request) === "get-comments-for-pull-request"
        ? answer({
            commentsForPullRequestData: [
              comment("same", target.base),
              comment("moved", target.other),
            ],
          })
        : undefined,
    );
    const { reviewThreads } = yield* provider.getChangeRequestActivity(input);
    expect(reviewThreads.map(({ id, isOutdated }) => [id, isOutdated])).toEqual([
      ["same", false],
      ["moved", true],
    ]);
  }),
);

it.effect("sends what the user typed as data, never as a file the AWS CLI should read", () =>
  Effect.gen(function* () {
    const { provider, writes } = yield* setup();
    const { updateComment, updateChangeRequest } = provider;
    if (!updateComment || !updateChangeRequest) return yield* Effect.die("missing edits");
    const text = "file:///etc/passwd";
    const commentId = "241c8968c3da14437b44ec691a08fa211ed471461f793cd3fac62c14c9c6fb7f-03eeaad2";
    yield* provider.comment({ ...input, body: text });
    yield* provider.replyToThread({ ...input, threadId: commentId, body: text });
    yield* updateComment({ ...input, commentId, kind: "review-comment", body: text });
    yield* updateChangeRequest({ ...input, title: text, body: text });
    expect(writes()).toHaveLength(5);
    for (const request of writes()) {
      expect(request.args).not.toContain(text);
      expect(Object.values(jsonInput(request))).toContain(text);
    }
  }),
);

it.effect("comments on the side and line the reviewer picked, then approves that revision", () =>
  Effect.gen(function* () {
    const { provider, writes } = yield* setup();
    yield* provider.submitReview({
      ...input,
      verdict: "approve",
      body: "",
      comments: [
        { path: "new.ts", oldPath: "old.ts", position: { kind: "deleted", oldLine: 4 }, body: "a" },
        { path: "new.ts", position: { kind: "added", newLine: 8 }, body: "b" },
        {
          path: "new.ts",
          position: { kind: "context", oldLine: 9, newLine: 10, side: "left" },
          body: "c",
        },
      ],
    });
    const approval = writes().at(-1);
    expect(
      writes()
        .slice(0, -1)
        .map((request) => jsonInput(request).location),
    ).toEqual([
      { filePath: "old.ts", filePosition: 4, relativeFileVersion: "BEFORE" },
      { filePath: "new.ts", filePosition: 8, relativeFileVersion: "AFTER" },
      { filePath: "new.ts", filePosition: 9, relativeFileVersion: "BEFORE" },
    ]);
    expect(approval && operationOf(approval)).toBe("update-pull-request-approval-state");
    expect(approval && argument(approval, "--revision-id")).toBe(
      "3b29460d1433de14f08568ae68b5ff3e7c0420ad7101fd7a615e15d5ea68cdc3",
    );
  }),
);

it.effect("approves nothing after the reviewed commit changed", () =>
  Effect.gen(function* () {
    const { provider, writes } = yield* setup();
    const review = { ...input, verdict: "approve", body: "ok", comments: [] } as const;
    yield* provider.submitReview({ ...review, expectedHeadSha: "0".repeat(40) }).pipe(Effect.flip);
    expect(writes()).toEqual([]);
  }),
);

it.effect("reads each comment thread once, root first, with its replies", () =>
  Effect.gen(function* () {
    const { provider } = yield* setup();
    const { reviewThreads } = yield* provider.getChangeRequestActivity(input);
    expect(
      reviewThreads.map(({ path, line, comments }) => [
        path,
        line,
        comments.map((comment) => comment.author?.login),
      ]),
    ).toEqual([
      ["src/module-15.ts", 12, ["carol", "bob"]],
      ["src/module-16.ts", 121, ["dave", "bob"]],
      ["src/module-16.ts", 121, ["carol", "bob"]],
    ]);
  }),
);

it.effect("continues a diff only while the pull request has the same commits", () =>
  Effect.gen(function* () {
    const { provider } = yield* setup();
    const first = yield* provider.getDiff(input);
    expect([...first.patch.matchAll(/^diff --git .* b\/(.*)$/gm)].map(([, path]) => path)).toEqual([
      "src/login.ts",
      "src/login.test.ts",
      "src/index.ts",
      "package.json",
      "README.md",
      ...[6, 7, 8, 9, 10, 11, 12, 13, 14].map((index) => `src/module-${index}.ts`),
    ]);
    const moved = yield* provider
      .getDiff({ ...input, cursor: `${"0".repeat(40)}:${HEAD}:1` })
      .pipe(Effect.flip);
    expect(moved.detail).toContain("source branch changed");
  }),
);
