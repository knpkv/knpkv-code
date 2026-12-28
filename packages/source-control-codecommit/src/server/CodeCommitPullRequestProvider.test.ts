// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads AWS captures from fixture files.
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

import { expect, it } from "@effect/vitest";
import type { SourceControlProcessInput } from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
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

/** One call to AWS, through the CLI or signed over HTTPS. */
interface AwsCall {
  readonly via: "cli" | "https";
  readonly operation: string;
  readonly profile: string;
  readonly input: Readonly<Record<string, Schema.Json>>;
  readonly args: ReadonlyArray<string>;
  readonly sessionToken: string;
}

type Answer =
  | { readonly text: string; readonly status?: number }
  | { readonly exception: string; readonly stderr?: string };
const answer = (value: Schema.Json): Answer => ({ text: encode(value) });
const file = (name: string): Answer => ({ text: fixture(name) });

const argumentOf = (args: ReadonlyArray<string>, name: string) =>
  args.includes(name) ? (args[args.indexOf(name) + 1] ?? "") : "";
const argument = (call: AwsCall, name: string) => argumentOf(call.args, name);

const cliCall = ({ args }: SourceControlProcessInput): AwsCall => ({
  via: "cli",
  operation: args[1] ?? "",
  profile: argumentOf(args, "--profile"),
  input: decodeText(argumentOf(args, "--cli-input-json") || "{}"),
  args,
  sessionToken: "",
});

/** The fake sign-in uses the profile's name as the access key, so a request says who signed it. */
const httpsCall = ({ headers, body }: HttpClientRequest.HttpClientRequest): AwsCall => {
  const text = body._tag === "Uint8Array" ? new TextDecoder().decode(body.body) : "";
  const action = new URLSearchParams(text).get("Action");
  return {
    via: "https",
    operation: (action ?? headers["x-amz-target"]?.split(".")[1] ?? "")
      .replace(/\B[A-Z]/gu, (letter) => `-${letter}`)
      .toLowerCase(),
    profile: /Credential=(\w+)\//u.exec(headers.authorization ?? "")?.[1] ?? "",
    input: action === null ? decodeText(text) : {},
    args: [],
    sessionToken: headers["x-amz-security-token"] ?? "",
  };
};

const SECRET = "secret-access-key";
const signIn = (profile: string, sessionToken = "session-token") =>
  answer({
    Version: 1,
    AccessKeyId: profile,
    SecretAccessKey: SECRET,
    SessionToken: sessionToken,
  });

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

const callerOf = (account: string, via: AwsCall["via"]) => {
  const caller = { Account: account, Arn: `arn:aws:sts::${account}:assumed-role/Developer/bob` };
  return answer(
    via === "cli"
      ? caller
      : { GetCallerIdentityResponse: { GetCallerIdentityResult: { ...caller, UserId: "id" } } },
  );
};

/** Checkouts `/first` and `/second` hold the same repository name in two AWS accounts. */
const setup = Effect.fn("test.setup")(function* (
  override: (call: AwsCall) => Answer | undefined = () => undefined,
) {
  const requests: Array<AwsCall> = [];
  const respond = (call: AwsCall): Answer => {
    requests.push(call);
    const overridden = override(call);
    if (overridden) return overridden;
    const account = ACCOUNTS[call.profile] ?? "";
    if (call.operation === "get-caller-identity") return callerOf(account, call.via);
    if (call.operation === "export-credentials") return signIn(call.profile);
    if (call.args[0] === "configure") return { text: `${account}\n` };
    const response = RESPONSES[call.operation];
    return response === undefined ? { text: "{}" } : file(response);
  };
  const services = Layer.mergeAll(
    FileSystem.layerNoop({}),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          const result = respond(httpsCall(request));
          return HttpClientResponse.fromWeb(
            request,
            "text" in result
              ? new Response(result.text, { status: result.status ?? 200 })
              : new Response(encode({ __type: `com.amazonaws#${result.exception}` }), {
                  status: 400,
                }),
          );
        }),
      ),
    ),
    TestHost.layer({
      process: {
        run: (request) =>
          Effect.sync(() => {
            const result = respond(cliCall(request));
            return "text" in result
              ? TestHost.processOutput(result.text)
              : TestHost.processOutput("", {
                  stderr:
                    result.stderr ??
                    `An error occurred (${result.exception}) when calling the Test operation: text`,
                  exitCode: ChildProcessSpawner.ExitCode(254),
                });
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
    requests.filter((call) => /^(?:merge|update|post|create)-/u.test(call.operation));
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

const withRules = (approved: boolean) => (call: AwsCall) =>
  call.operation === "evaluate-pull-request-approval-rules"
    ? answer({ evaluation: { approved, approvalRulesNotSatisfied: approved ? [] : ["Two"] } })
    : undefined;
const withOverriddenRules = (call: AwsCall) =>
  call.operation === "evaluate-pull-request-approval-rules"
    ? answer({ evaluation: { approved: false, overridden: true, approvalRulesNotSatisfied: [] } })
    : undefined;
const withConflicts = (call: AwsCall) =>
  call.operation === "get-merge-conflicts" ? answer({ mergeable: false }) : undefined;
const withUnknownConflicts = (call: AwsCall) =>
  call.operation === "get-merge-conflicts" ? { exception: "InternalFailure" } : undefined;
const withoutRulesOrApprovals = (call: AwsCall) =>
  call.operation === "get-pull-request"
    ? {
        text: fixture("get-pull-request-open.json").replace(
          /"approvalRules": \[[\s\S]*\]/u,
          '"approvalRules": []',
        ),
      }
    : call.operation === "get-pull-request-approval-states"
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
    expect(writes().map((call) => call.operation)).toEqual([`merge-pull-request-by-${command}`]);
    expect(writes().map((call) => argument(call, "--source-commit-id"))).toEqual([HEAD]);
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
    override: (call: AwsCall) =>
      call.operation === "get-pull-request" ? file("get-pull-request-merged.json") : undefined,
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
  { why: "of unknown mergeability", override: withUnknownConflicts, actions: ["close"] },
])("offers $actions on a pull request that is $why", ({ override, actions }) =>
  Effect.gen(function* () {
    const { provider } = yield* setup(override);
    const detail = yield* provider.getChangeRequest(input);
    expect(detail.viewerPermissions.actions).toEqual(actions);
  }),
);

it.effect.each([
  { why: "ready", override: undefined, reviewDecision: "approved", mergeability: "mergeable" },
  {
    why: "not approved",
    override: withRules(false),
    reviewDecision: "review-required",
    mergeability: "mergeable",
  },
  {
    why: "conflicting",
    override: withConflicts,
    reviewDecision: "approved",
    mergeability: "conflicting",
  },
  {
    why: "of unknown mergeability",
    override: withUnknownConflicts,
    reviewDecision: "approved",
    mergeability: "unknown",
  },
  {
    why: "conflicting when its approvals cannot be read",
    override: (call: AwsCall) =>
      call.operation === "get-pull-request-approval-states"
        ? { exception: "InternalFailure" }
        : withConflicts(call),
    reviewDecision: undefined,
    mergeability: "conflicting",
  },
])("says in the list that an open pull request is $why", ({ override, ...status }) =>
  Effect.gen(function* () {
    const { provider } = yield* setup(override);
    const { items } = yield* provider.listChangeRequests(listing);
    expect(items[0]?.reviewDecision).toBe(status.reviewDecision);
    expect(items[0]?.mergeability).toBe(status.mergeability);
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
    override: (call: AwsCall) =>
      call.operation === "get-caller-identity" && call.via === "cli"
        ? callerOf("222222222222", call.via)
        : undefined,
  },
  {
    why: "the credentials belong to another account than the profile says",
    target: input,
    override: (call: AwsCall) =>
      call.operation === "get-caller-identity" && call.via === "https"
        ? callerOf("222222222222", call.via)
        : undefined,
  },
  {
    why: "the number belongs to another repository",
    target: input,
    override: (call: AwsCall) =>
      call.operation === "get-pull-request" ? file("get-pull-request-closed.json") : undefined,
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
      expect(new Set(requests.map((call) => call.profile))).toEqual(new Set([profile]));
      expect(new Set(requests.map((call) => call.via))).toContain("https");
    }
  }),
);

it.effect("names the profile whose sign-in expired and how to sign in again", () =>
  Effect.gen(function* () {
    const { provider } = yield* setup((call) =>
      call.operation === "get"
        ? undefined
        : {
            exception: "",
            stderr: "Error when retrieving token from sso: Token has expired and refresh failed",
          },
    );
    const error = yield* provider.listChangeRequests(listing).pipe(Effect.flip);
    expect(error.reason).toBe("unauthenticated");
    expect(error.accessHint).toContain("aws sso login --profile first");
  }),
);

it.effect.each(["get-pull-request-approval-states", "get-merge-conflicts"])(
  "asks to sign in again when the session ends at %s of a list",
  (operation) =>
    Effect.gen(function* () {
      const { provider } = yield* setup((call) =>
        call.operation === operation ? { exception: "ExpiredTokenException" } : undefined,
      );
      const error = yield* provider.listChangeRequests(listing).pipe(Effect.flip);
      expect(error.reason).toBe("unauthenticated");
    }),
);

it.effect("never reads one account's pull request before it writes to another", () =>
  Effect.gen(function* () {
    let account = "111111111111";
    let refused = false;
    // The session token names the account the credentials were exported for.
    const { provider, requests, writes } = yield* setup((call) => {
      if (call.operation === "export-credentials") return signIn(call.profile, account);
      if (call.args[0] === "configure") return { text: `${account}\n` };
      if (call.operation === "get-caller-identity")
        return callerOf(call.via === "cli" ? account : call.sessionToken, call.via);
      return refused && call.via === "https" ? { exception: "ExpiredTokenException" } : undefined;
    });
    yield* provider.listChangeRequests(listing);
    // New credentials half a minute later outlive what is known about the account.
    yield* TestClock.adjust("30 seconds");
    refused = true;
    yield* provider.listChangeRequests(listing).pipe(Effect.flip);
    refused = false;
    yield* provider.listChangeRequests(listing);
    account = "222222222222";
    yield* TestClock.adjust("31 seconds");
    requests.length = 0;
    yield* provider.runAction({
      ...input,
      repository: "222222222222/demo-repo",
      action: "close",
    });
    const readFrom = requests.filter((call) => call.operation === "get-pull-request");
    expect(readFrom.map((call) => call.sessionToken)).toEqual(["222222222222"]);
    expect(writes()).toHaveLength(1);
  }),
);

it.effect.each([
  { why: "again to the same account", account: "111111111111", tag: "Success", sent: 2 },
  { why: "not to another account", account: "222222222222", tag: "Failure", sent: 1 },
])("sends a throttled write $why", ({ account, tag, sent }) =>
  Effect.gen(function* () {
    let throttled = false;
    const { provider, writes } = yield* setup((call) => {
      if (call.operation === "update-pull-request-status" && !throttled) {
        throttled = true;
        return { exception: "ThrottlingException" };
      }
      return throttled && call.via === "cli" && call.operation === "get-caller-identity"
        ? callerOf(account, call.via)
        : undefined;
    });
    const result = yield* provider
      .runAction({ ...input, action: "close" })
      .pipe(Effect.result, withoutRetryWaits);
    expect(result._tag).toBe(tag);
    expect(writes()).toHaveLength(sent);
  }),
);

it.effect("signs with new credentials after a minute, and at once when AWS refused them", () =>
  Effect.gen(function* () {
    let signIns = 0;
    let refused = false;
    const { provider, requests } = yield* setup((call) =>
      call.operation === "export-credentials"
        ? signIn(call.profile, `token-${++signIns}`)
        : refused && call.via === "https"
          ? { exception: "ExpiredTokenException" }
          : undefined,
    );
    const tokens = Effect.fn("test.tokens")(function* () {
      requests.length = 0;
      const result = yield* provider.listChangeRequests(listing).pipe(Effect.result);
      const signed = requests.filter((call) => call.via === "https");
      return [result._tag, ...new Set(signed.map((call) => call.sessionToken))];
    });
    expect(yield* tokens()).toEqual(["Success", "token-1"]);
    expect(yield* tokens()).toEqual(["Success", "token-1"]);
    yield* TestClock.adjust("2 minutes");
    expect(yield* tokens()).toEqual(["Success", "token-2"]);
    refused = true;
    expect(yield* tokens()).toEqual(["Failure", "token-2"]);
    refused = false;
    expect(yield* tokens()).toEqual(["Success", "token-3"]);
  }),
);

it.effect.each([
  { why: "AWS refuses the request", answers: { exception: "SignatureDoesNotMatch" } },
  { why: "AWS answers with something else", answers: { text: "[]" } },
  { why: "the AWS CLI prints half an answer", cli: { text: `{"SecretAccessKey":"${SECRET}"` } },
])("puts no credentials in an error or an argument when $why", ({ answers, cli }) =>
  Effect.gen(function* () {
    const { provider, requests } = yield* setup((call) =>
      call.via === "https" ? answers : call.operation === "export-credentials" ? cli : undefined,
    );
    const exit = yield* provider.listChangeRequests(listing).pipe(Effect.exit);
    if (exit._tag === "Success") return yield* Effect.die("the list did not fail");
    const shown = Cause.pretty(exit.cause) + NodeUtil.inspect(exit.cause, { depth: Infinity });
    expect(shown).toContain("PullRequestProviderError");
    for (const secret of [SECRET, "session-token"]) {
      expect(shown).not.toContain(secret);
      expect(requests.flatMap((call) => call.args).join(" ")).not.toContain(secret);
    }
  }),
);

/** Signing runs outside Effect, where a test cannot tell when a retry starts to wait. */
const withoutRetryWaits = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    return yield* Effect.provideService(effect, Clock.Clock, {
      ...clock,
      sleep: (duration) =>
        Duration.toMillis(duration) < 10_000 ? Effect.yieldNow : clock.sleep(duration),
    });
  });

it.effect.each([
  { operation: "export-credentials", failures: 2, calls: 3 },
  { operation: "export-credentials", failures: 100, calls: 8 },
  { operation: "get-pull-request", failures: 2, calls: 3 },
  { operation: "get-pull-request", failures: 100, calls: 8 },
  { operation: "get-pull-request", failures: 100, calls: 8, answer: { text: "", status: 429 } },
])("asks $calls times when AWS throttles $operation $failures times", (row) =>
  Effect.gen(function* () {
    let refused = 0;
    const { provider, requests } = yield* setup((call) =>
      call.operation === row.operation && refused++ < row.failures
        ? (row.answer ?? { exception: "TooManyRequestsException" })
        : undefined,
    );
    const result = yield* provider
      .listChangeRequests(listing)
      .pipe(Effect.result, withoutRetryWaits);
    expect(requests.filter((call) => call.operation === row.operation)).toHaveLength(row.calls);
    // Without a resource T3 would pause every account on the host.
    expect(result).toMatchObject(
      row.failures > row.calls
        ? { failure: { reason: "rate-limited", rateLimitResource: "first" } }
        : { _tag: "Success" },
    );
  }),
);

it.effect("loses no pull request when one closes between two pages", () =>
  Effect.gen(function* () {
    const closed = new Set(["104"]);
    const { provider } = yield* setup((call) => {
      if (call.operation === "list-pull-requests") {
        const { pullRequestStatus, nextToken } = call.input;
        if (pullRequestStatus === "CLOSED") return answer({ pullRequestIds: [...closed] });
        const page = nextToken === undefined ? ["107", "101"] : ["103", "102"];
        return answer({
          pullRequestIds: page.filter((id) => !closed.has(id)),
          ...(nextToken === undefined ? { nextToken: "opaque/token=".repeat(50) } : {}),
        });
      }
      const id = String(call.input.pullRequestId);
      return call.operation === "get-pull-request"
        ? {
            text: fixture("get-pull-request-open.json")
              .replace('"101"', `"${id}"`)
              .replace('"OPEN"', closed.has(id) ? '"CLOSED"' : '"OPEN"'),
          }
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
    const { provider, requests } = yield* setup((call) =>
      call.operation === "list-pull-requests"
        ? answer({ pullRequestIds: Array.from({ length: 30 }, (_, index) => String(130 - index)) })
        : call.operation === "get-pull-request"
          ? file("get-pull-request-merged.json")
          : undefined,
    );
    const page = yield* provider.listChangeRequests({ ...listing, state: "closed", limit: 99 });
    expect(page).toMatchObject({ items: [], truncated: true, thinned: true });
    expect(page.resumeAfter).toBe("CLOSED:125.124.123.122.121");
    const records = () => requests.filter((call) => call.operation === "get-pull-request");
    expect(records()).toHaveLength(10);
    // The merged list needs the same ones, and a closed pull request never changes again.
    const merged = yield* provider.listChangeRequests({ ...listing, state: "merged", limit: 99 });
    expect(merged.items).toHaveLength(10);
    expect(records()).toHaveLength(10);
  }),
);

it.effect("leaves the next pages to the reader when a page of closed ones kept a row", () =>
  Effect.gen(function* () {
    const { provider } = yield* setup((call) =>
      call.operation === "list-pull-requests"
        ? answer({ pullRequestIds: Array.from({ length: 30 }, (_, index) => String(130 - index)) })
        : call.operation === "get-pull-request"
          ? {
              text: fixture("get-pull-request-merged.json").replace(
                '"isMerged": true',
                `"isMerged": ${call.input.pullRequestId !== "130"}`,
              ),
            }
          : undefined,
    );
    const page = yield* provider.listChangeRequests({ ...listing, state: "closed", limit: 99 });
    expect(page.items).toHaveLength(1);
    expect(page).toMatchObject({ truncated: true, thinned: false });
  }),
);

it.effect("lists a pull request AWS returns without an author", () =>
  Effect.gen(function* () {
    const { provider } = yield* setup((call) =>
      call.operation === "get-pull-request"
        ? { text: fixture("get-pull-request-merged.json").replace(/"authorArn": .*,/u, "") }
        : undefined,
    );
    const { items } = yield* provider.listChangeRequests({ ...listing, state: "merged" });
    expect(items.map((item) => item.author)).toEqual([null]);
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
          creationDate: 1792972800,
          lastModifiedDate: 1792972800,
          authorArn: "arn:aws:sts::111111111111:assumed-role/Developer/carol",
          deleted: false,
        },
      ],
    });
    const { provider } = yield* setup((call) =>
      call.operation === "get-comments-for-pull-request"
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
    for (const call of writes()) {
      expect(call.args).not.toContain(text);
      expect(Object.values(call.input)).toContain(text);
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
        .map((call) => call.input.location),
    ).toEqual([
      { filePath: "old.ts", filePosition: 4, relativeFileVersion: "BEFORE" },
      { filePath: "new.ts", filePosition: 8, relativeFileVersion: "AFTER" },
      { filePath: "new.ts", filePosition: 9, relativeFileVersion: "BEFORE" },
    ]);
    expect(approval?.operation).toBe("update-pull-request-approval-state");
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
