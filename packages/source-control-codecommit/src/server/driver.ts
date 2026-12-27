/**
 * The AWS CodeCommit driver: repository operations, discovery, and pull requests through the AWS
 * CLI. Each repository uses the AWS profile named in its git credential helper.
 *
 * @module source-control-codecommit/server/driver
 */
import {
  defineSourceControlDriver,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";

import { definition } from "../shared/definition.ts";
import * as CodeCommitCli from "./CodeCommitCli.ts";
import * as CodeCommitPullRequestProvider from "./CodeCommitPullRequestProvider.ts";
import * as CodeCommitSourceControlProvider from "./CodeCommitSourceControlProvider.ts";

const makeInstance = Effect.all({
  sourceControl: CodeCommitSourceControlProvider.make,
  discovery: Effect.succeed(CodeCommitSourceControlProvider.discovery),
  pullRequests: CodeCommitPullRequestProvider.make,
});

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: withOwnServices(makeInstance, CodeCommitCli.layer),
});
