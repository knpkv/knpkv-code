import { expect, it } from "vite-plus/test";

import { profileFromCredentialConfig } from "./CodeCommitCli.ts";
import { classifyCodeCommitFailure } from "./codeCommitErrors.ts";

const failure = (exception: string, operation = "GetPullRequest", text = "private text") =>
  `aws: [ERROR]: An error occurred (${exception}) when calling the ${operation} operation: ${text}`;

it.each([
  [
    failure("TooManyRequestsException", "GetRoleCredentials", "sso: HTTP 429 Too Many Requests"),
    { _tag: "CodeCommitThrottledError", profile: "work" },
  ],
  [failure("ThrottlingException"), { _tag: "CodeCommitThrottledError" }],
  [failure("429", "GetRoleCredentials"), { _tag: "CodeCommitThrottledError" }],
  [failure("UnauthorizedException", "GetRoleCredentials"), { reason: "sso-expired" }],
  ["Error when retrieving token from sso: Token has expired", { reason: "sso-expired" }],
  ["The config profile (work) could not be found", { reason: "profile-not-found" }],
  ["Unable to locate credentials", { reason: "missing" }],
  [failure("ExpiredTokenException"), { reason: "invalid" }],
  [
    failure("AccessDeniedException", "ListRepositories", "arn:aws:sts::123456789012:user/bob"),
    { _tag: "CodeCommitAccessDeniedError" },
  ],
  [failure("PullRequestApprovalRulesNotSatisfiedException"), { reason: "not-approved" }],
  [failure("TipOfSourceReferenceIsDifferentException"), { reason: "source-commit-changed" }],
  [failure("PullRequestDoesNotExistException"), { resource: "pull-request" }],
  [failure("SomethingNewException"), { _tag: "CodeCommitCommandFailedError" }],
])("classifies %s without repeating what AWS said", (stderr, expected) => {
  const error = classifyCodeCommitFailure("get-pull-request", stderr, "work");
  expect(error).toMatchObject(expected);
  expect(error.detail).not.toMatch(/private text|123456789012|bob/u);
});

const helper = (value: string, scope = "") => `credential.${scope}helper\n${value}\0`;
const aws = (profile: string) => `!aws --profile ${profile} codecommit credential-helper $@`;

it.each([
  ["one profile", helper(aws("work")), "work"],
  [
    "a quoted profile",
    helper("!aws --profile=\u0027work team\u0027 codecommit credential-helper $@"),
    "work team",
  ],
  [
    "an environment variable",
    helper("!AWS_PROFILE=work aws codecommit credential-helper $@"),
    "work",
  ],
  ["no profile", helper("!aws codecommit credential-helper $@"), null],
  ["another tool", helper("!other --profile work"), null],
  ["a helper after it", helper(aws("work")) + helper("store"), "work"],
  ["two profiles, first asked first", helper(aws("work")) + helper(aws("other")), "work"],
  ["a cleared list", helper(aws("other")) + helper("") + helper(aws("work")), "work"],
  [
    "hosts and paths",
    helper(aws("github"), "https://github.com.") +
      helper(aws("sibling"), "https://git-codecommit.*.amazonaws.com/v1/repos/demo.") +
      helper(aws("work"), "https://git-codecommit.*.amazonaws.com."),
    "work",
  ],
])("reads the profile git signs in with: %s", (_, config, profile) => {
  const url = "https://git-codecommit.eu-central-1.amazonaws.com/v1/repos/demo-repo";
  expect(profileFromCredentialConfig(config, url)).toBe(profile);
});
