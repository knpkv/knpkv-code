import { describe, expect, it } from "vite-plus/test";

import { parseCodeCommitRemote } from "./codeCommitRemote.ts";
import { definition } from "./definition.ts";

const host = "git-codecommit.eu-central-1.amazonaws.com";
const pullRequest =
  "https://eu-central-1.console.aws.amazon.com/codesuite/codecommit/repositories/Demo/pull-requests/42";

describe("CodeCommit remotes", () => {
  it.each([
    [`https://${host}/v1/repos/Demo.git/`, "Demo"],
    [`https://user:secret@${host}/v1/repos/Demo`, "Demo"],
    [`https://git-codecommit-fips.eu-central-1.amazonaws.com/v1/repos/Demo`, "Demo"],
    [`ssh://KEYID@${host}/v1/repos/Demo`, "Demo"],
    [`https://${host}.evil.example/v1/repos/Demo`, null],
    [`https://${host}/v1/repos/team/Demo`, null],
    ["https://github.com/acme/web", null],
  ])("reads %s as %s", (remote, repository) => {
    expect(parseCodeCommitRemote(remote)).toEqual(
      repository === null ? null : { region: "eu-central-1", repository },
    );
  });
});

describe("CodeCommit pull request links", () => {
  it.each([
    [`${pullRequest}/details?region=eu-central-1`, "demo"],
    [`${pullRequest}/details?region=eu-central-1&account=111111111111`, "111111111111/demo"],
    [`${pullRequest.replace("eu-", "222222222222-abc123.eu-")}/changes`, "222222222222/demo"],
    [pullRequest.replace("aws.amazon.com", "aws.amazon.com.evil.example"), null],
    [pullRequest.replace("/42", "/0"), null],
  ])("reads %s as %s", (link, repository) => {
    const parsed = definition.parseChangeRequestUrl(new URL(link));
    expect(parsed && { ...parsed, repositoryUrl: undefined }).toEqual(
      repository === null ? null : { host, repository, number: 42, repositoryUrl: undefined },
    );
  });

  it("opens the repository of the account a link names, and any account when it names none", () => {
    const identity = {
      canonicalKey: `${host}/111111111111/demo`,
      locator: { source: "git-remote" as const, remoteName: "origin", remoteUrl: "" },
    };
    const inRepository = (repository: string) =>
      definition.isChangeRequestInRepository(identity, { host, repository, number: 42 });
    expect(inRepository("111111111111/demo")).toBe(true);
    expect(inRepository("demo")).toBe(true);
    expect(inRepository("222222222222/demo")).toBe(false);
    expect(inRepository("111111111111/other")).toBe(false);
  });
});
