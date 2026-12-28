/**
 * Signed CodeCommit reads over HTTPS. The AWS CLI needs half a second per call and a list needs a
 * call per pull request, so only signing in and writing still go through the CLI.
 */
import { AwsV4Signer } from "aws4fetch";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as Errors from "./codeCommitErrors.ts";
import type * as Json from "./codeCommitJson.ts";

const OPERATIONS = {
  "evaluate-pull-request-approval-rules": "EvaluatePullRequestApprovalRules",
  "get-blob": "GetBlob",
  "get-comments-for-pull-request": "GetCommentsForPullRequest",
  "get-differences": "GetDifferences",
  "get-merge-conflicts": "GetMergeConflicts",
  "get-merge-options": "GetMergeOptions",
  "get-pull-request": "GetPullRequest",
  "get-pull-request-approval-states": "GetPullRequestApprovalStates",
  "get-repository": "GetRepository",
  "list-pull-requests": "ListPullRequests",
} as const;

/** Reads only: a write must name its account, which `CodeCommitCli.command` checks. */
export type ReadOperation = keyof typeof OPERATIONS;

const NO_REDIRECT: RequestInit = { redirect: "manual" };
const TIMEOUT = "30 seconds";

const encodeBody = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ __type: Schema.String }),
      Schema.Struct({ Error: Schema.Struct({ Code: Schema.String }) }),
    ]),
  ),
);

const requestTo = (
  region: string,
  operation: ReadOperation | "get-caller-identity",
  input: Schema.JsonObject,
) =>
  operation === "get-caller-identity"
    ? {
        service: "sts",
        url: `https://sts.${region}.amazonaws.com/`,
        headers: { accept: "application/json" },
        contentType: "application/x-www-form-urlencoded",
        body: "Action=GetCallerIdentity&Version=2011-06-15",
      }
    : {
        service: "codecommit",
        url: `https://codecommit.${region}.amazonaws.com/`,
        headers: { "x-amz-target": `CodeCommit_20150413.${OPERATIONS[operation]}` },
        contentType: "application/x-amz-json-1.1",
        body: encodeBody(input),
      };

/** AWS allows about 50 pull request reads at once and then two a second for each account. */
export const retryThrottled = <A, R>(effect: Effect.Effect<A, Errors.CodeCommitError, R>) =>
  Effect.retry(effect, {
    while: (error) => error._tag === "CodeCommitThrottledError",
    schedule: Schedule.exponential("500 millis", 1.5).pipe(Schedule.jittered),
    times: 7,
  });

export interface ReadRequest {
  readonly region: string;
  readonly profile: string | null;
  readonly credentials: Json.Credentials;
  readonly operation: ReadOperation | "get-caller-identity";
  readonly input: Schema.JsonObject;
}

/** Sends one read and returns AWS's JSON. No error holds the request, which carries credentials. */
export const send = Effect.fn("codeCommitApi.send")(function* (
  httpClient: HttpClient.HttpClient,
  { region, profile, credentials, operation, input }: ReadRequest,
) {
  const failed = new Errors.CodeCommitCommandFailedError({ operation });
  const { contentType, ...request } = requestTo(region, operation, input);
  const signed = yield* Effect.tryPromise({
    try: () =>
      new AwsV4Signer({
        ...request,
        method: "POST",
        region,
        accessKeyId: credentials.AccessKeyId,
        secretAccessKey: Redacted.value(credentials.SecretAccessKey),
        ...(credentials.SessionToken === undefined
          ? {}
          : { sessionToken: Redacted.value(credentials.SessionToken) }),
      }).sign(),
    catch: () => failed,
  });
  const response = yield* httpClient
    .pipe(
      // `retryTransient` would retry a 429 too, on top of `retryThrottled`.
      HttpClient.transformResponse(
        Effect.filterOrFail(
          ({ status }) => status !== 429,
          () => new Errors.CodeCommitThrottledError({ operation, profile }),
        ),
      ),
      HttpClient.retryTransient({ times: 2, schedule: Schedule.exponential("200 millis") }),
    )
    .execute(
      HttpClientRequest.post(signed.url).pipe(
        HttpClientRequest.setHeaders(signed.headers),
        HttpClientRequest.bodyText(request.body, contentType),
      ),
    )
    .pipe(
      Effect.flatMap((answer) =>
        Effect.map(answer.text, (text) => ({ status: answer.status, text })),
      ),
      // A client span would record the session token header.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT),
      Effect.timeout(TIMEOUT),
      Effect.mapError((error) => (error._tag === "CodeCommitThrottledError" ? error : failed)),
    );
  if (response.status === 200) return response.text;
  const failure = decodeFailure(response.text);
  if (failure._tag === "None") return yield* failed;
  const name = "__type" in failure.value ? failure.value.__type : failure.value.Error.Code;
  const exception = name.split("#").at(-1) ?? "";
  return yield* Errors.classifyCodeCommitException(operation, exception, profile);
});
