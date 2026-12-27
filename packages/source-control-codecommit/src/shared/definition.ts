import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  defineSourceControl,
  type ParsedChangeRequestUrl,
} from "@t3tools/source-control-core/shared/definition";

import {
  codeCommitHost,
  codeCommitPullRequestUrl,
  codeCommitRegionOfHost,
  codeCommitRepositoryUrl,
  formatCodeCommitRepository,
  parseCodeCommitPullRequestUrl,
  parseCodeCommitRepository,
} from "./codeCommitRemote.ts";
import { icon } from "./icon.ts";

const KIND = SourceControlProviderKind.make("codecommit");

/** The account is absent from a link copied out of the console, unless the host names it. */
function parseChangeRequestUrl(url: URL): ParsedChangeRequestUrl | null {
  const link = parseCodeCommitPullRequestUrl(url);
  return link === null
    ? null
    : {
        host: codeCommitHost(link.region),
        repository: formatCodeCommitRepository(link.repository).toLowerCase(),
        number: link.number,
        repositoryUrl: codeCommitRepositoryUrl(link.region, link.repository.name),
      };
}

export const definition = defineSourceControl({
  kind: KIND,
  label: "AWS CodeCommit",
  pickerLabel: "AWS CodeCommit",
  icon,
  searchKeywords: ["aws", "amazon", "codecommit"],
  changeRequest: {
    shortLabel: "PR",
    shortLabelWithArticle: "a PR",
    singular: "pull request",
    plural: "pull requests",
  },
  repositoryPathHint: "account/repository",
  publicHost: null,
  publishDescription: "AWS CodeCommit",
  publishHost: () => null,
  newRepositoryOwner: () => null,
  defaultCloneTransport: "https",
  changeRequestUrl: ({ host, repository, number, webUrl }) => {
    const region = codeCommitRegionOfHost(host);
    if (region === null) return null;
    const { owner, name } = parseCodeCommitRepository(repository);
    // Links are lower case, but the console needs the repository's own spelling.
    const spelled = /\/repositories\/([\w.-]+)\/?$/u.exec(webUrl ?? "")?.[1];
    return codeCommitPullRequestUrl(region, { owner, name: spelled ?? name }, number);
  },
  parseChangeRequestUrl,
  changeRequestUrlFromReferenceAutolink: () => null,
  changeRequestActions: new Set(["merge", "close"] as const),
  checkoutCommand: () => null,
  checkoutCommandArgument: () => null,
  checkoutChangeRequestHost: () => null,
  changeRequestCloseCommand:
    /\baws\s+codecommit\s+(?:merge-pull-request-by-(?:fast-forward|squash|three-way)\b|update-pull-request-status\b[^;&|]*--pull-request-status[\s=]+["']?CLOSED\b)/iu,
  authorProfileUrl: () => null,
  reviewSummaryRequired: () => false,
  isChangeRequestReference: (value) => {
    const url = URL.parse(value);
    return url !== null && parseChangeRequestUrl(url) !== null;
  },
  recognizeRemote: ({ hostname }) => {
    const region = codeCommitRegionOfHost(hostname);
    return region === null
      ? null
      : {
          kind: KIND,
          name: "AWS CodeCommit",
          baseUrl: `https://${region}.console.aws.amazon.com/codesuite/codecommit`,
        };
  },
  repositoryKeyFromRemote: (key) => {
    const [host = "", ...path] = key.split("/");
    const region = codeCommitRegionOfHost(host);
    return region === null
      ? null
      : `${codeCommitHost(region)}/${path.join("/").replace(/\.git$/u, "")}`;
  },
  isChangeRequestInRepository: (identity, link) => {
    const [host, ...path] = identity.canonicalKey.toLowerCase().split("/");
    const project = parseCodeCommitRepository(path.join("/"));
    const linked = parseCodeCommitRepository(link.repository.toLowerCase());
    return (
      host === link.host.toLowerCase() &&
      project.name === linked.name &&
      (linked.owner === null || linked.owner === project.owner)
    );
  },
  canReadChangeRequestOnHost: () => false,
});
