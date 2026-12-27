export interface CodeCommitRemote {
  readonly region: string;
  readonly repository: string;
}

/** `owner` is the AWS account, or the profile name while the account is unknown. */
export interface CodeCommitRepository {
  readonly owner: string | null;
  readonly name: string;
}

const REPOSITORY_NAME = /^[\w.-]+$/u;

export const isAwsAccountId = (value: string): boolean => /^\d{12}$/u.test(value);

export const codeCommitHost = (region: string): string => `git-codecommit.${region}.amazonaws.com`;

export function codeCommitRegionOfHost(host: string): string | null {
  return (
    /^git-codecommit(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com$/iu.exec(host)?.[1]?.toLowerCase() ??
    null
  );
}

/** Credentials in the URL are ignored: T3 strips them from the identities it compares with. */
export function parseCodeCommitRemote(remote: string): CodeCommitRemote | null {
  const url = URL.parse(remote.trim());
  if (url === null || (url.protocol !== "https:" && url.protocol !== "ssh:")) return null;
  if (url.port || url.search || url.hash) return null;
  const region = codeCommitRegionOfHost(url.hostname);
  const repository = /^\/v1\/repos\/([\w.-]+?)(?:\.git)?\/?$/u.exec(url.pathname)?.[1];
  return region && repository ? { region, repository } : null;
}

/** Reads `<account>/<repository>`, a bare name, or the `v1/repos/<repository>` path of a remote. */
export function parseCodeCommitRepository(value: string): CodeCommitRepository {
  const path = value.replace(/^v1\/repos\//u, "");
  const separator = path.lastIndexOf("/");
  return separator < 0
    ? { owner: null, name: path }
    : { owner: path.slice(0, separator), name: path.slice(separator + 1) };
}

export const formatCodeCommitRepository = ({ owner, name }: CodeCommitRepository): string =>
  owner === null ? name : `${owner}/${name}`;

export const codeCommitRepositoryUrl = (region: string, name: string): string =>
  `https://${region}.console.aws.amazon.com/codesuite/codecommit/repositories/${encodeURIComponent(name)}`;

/** The console ignores `account`; it lets the link find the right repository when it comes back. */
export function codeCommitPullRequestUrl(
  region: string,
  repository: CodeCommitRepository,
  number: number,
): string {
  const account =
    repository.owner !== null && isAwsAccountId(repository.owner)
      ? `&account=${repository.owner}`
      : "";
  return `${codeCommitRepositoryUrl(region, repository.name)}/pull-requests/${number}/details?region=${region}${account}`;
}

const CONSOLE_HOST = /^(?:(\d{12})-[a-z0-9]+\.)?([a-z0-9-]+)\.console\.aws\.amazon\.com$/u;
const PULL_REQUEST_PATH =
  /^\/codesuite\/codecommit\/repositories\/([^/]+)\/pull-requests\/(\d+)(?:\/(?:details|changes|activity|commits))?\/?$/u;

export interface CodeCommitPullRequestLink {
  readonly region: string;
  readonly repository: CodeCommitRepository;
  readonly number: number;
}

/** Reads a console link. Multi-session console hosts start with the account. */
export function parseCodeCommitPullRequestUrl(url: URL): CodeCommitPullRequestLink | null {
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  const host = CONSOLE_HOST.exec(url.hostname);
  const region =
    host?.[2] ??
    (url.hostname === "console.aws.amazon.com" ? url.searchParams.get("region") : null);
  const path = PULL_REQUEST_PATH.exec(url.pathname);
  const name = path?.[1];
  const number = Number(path?.[2]);
  if (!region || !/^[a-z0-9-]+$/u.test(region) || !name || !REPOSITORY_NAME.test(name)) return null;
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  const account = host?.[1] ?? url.searchParams.get("account");
  return {
    region,
    repository: { owner: account && isAwsAccountId(account) ? account : null, name },
    number,
  };
}
