// What brand.ts changes, and what it leaves alone.

export const APP_NAME = "knpkv Code";
const UNOFFICIAL_LINE = "An unofficial fork based on the T3 Code source code";
const APP_ID = "io.github.knpkv.code";
const URL_SCHEME = "knpkv-code";
const REPOSITORY = "knpkv/knpkv-code";

export interface Edit {
  readonly file: string;
  readonly from: string;
  readonly to: string;
}

const BUILD_SCRIPT = "scripts/build-desktop-artifact.ts";
const T3_GLYPHS =
  "M33.4509 93V47.56H15.5309V37H64.3309V47.56H46.4109V93H33.4509ZM86.7253 93.96C82.832 93.96 78.9653 93.4533 75.1253 92.44C71.2853 91.3733 68.032 89.88 65.3653 87.96L70.4053 78.04C72.5386 79.5867 75.0186 80.8133 77.8453 81.72C80.672 82.6267 83.5253 83.08 86.4053 83.08C89.6586 83.08 92.2186 82.44 94.0853 81.16C95.952 79.88 96.8853 78.12 96.8853 75.88C96.8853 73.7467 96.0586 72.0667 94.4053 70.84C92.752 69.6133 90.0853 69 86.4053 69H80.4853V60.44L96.0853 42.76L97.5253 47.4H68.1653V37H107.365V45.4L91.8453 63.08L85.2853 59.32H89.0453C95.9253 59.32 101.125 60.8667 104.645 63.96C108.165 67.0533 109.925 71.0267 109.925 75.88C109.925 79.0267 109.099 81.9867 107.445 84.76C105.792 87.48 103.259 89.6933 99.8453 91.4C96.432 93.1067 92.0586 93.96 86.7253 93.96Z";
const K_GLYPH = "M42 37H54V61L71 37H86L66 64L87 93H72L57 71.5L54 75.5V93H42Z";

/** Each `from` must occur exactly once in its file. */
export const EDITS: ReadonlyArray<Edit> = [
  // The bundle: name, id, URL scheme, icon.
  { file: "apps/desktop/package.json", from: `"T3 Code (Beta)"`, to: `"${APP_NAME}"` },
  { file: BUILD_SCRIPT, from: `"com.t3tools.t3code";`, to: `"${APP_ID}";` },
  {
    file: BUILD_SCRIPT,
    from: '"T3-Code-${version}-${arch}.${ext}"',
    to: '"knpkv-Code-${version}-${arch}.${ext}"',
  },
  {
    file: BUILD_SCRIPT,
    from: `      protocols: [
        {
          name: "T3 Code",
          schemes: ["t3code", "t3code-dev"],
        },
        {
          name: "Web site URL",`,
    to: `      protocols: [
        {
          name: "${APP_NAME}",
          schemes: ["${URL_SCHEME}"],
        },
        {
          name: "Web site URL",`,
  },
  // Also the app's name until it sets its own, so it must not be T3's.
  { file: BUILD_SCRIPT, from: `    name: "t3code",\n`, to: `    name: "${URL_SCHEME}",\n` },
  {
    file: BUILD_SCRIPT,
    from: `"T3 Code is an open-source desktop app for coding agents. `,
    to: `"${UNOFFICIAL_LINE}. A desktop app for coding agents. `,
  },
  {
    file: BUILD_SCRIPT,
    from: `homepage: "https://t3.codes"`,
    to: `homepage: "https://github.com/${REPOSITORY}"`,
  },
  { file: BUILD_SCRIPT, from: `author: "T3 Tools"`, to: `author: "knpkv"` },
  // The MIT licence asks for its text in every copy.
  {
    file: BUILD_SCRIPT,
    from: "export const DESKTOP_EXTRA_RESOURCES = [\n",
    to: 'export const DESKTOP_EXTRA_RESOURCES = [\n  { from: `${import.meta.dirname}/../LICENSE`, to: "LICENSE.t3code.txt" },\n',
  },
  {
    file: BUILD_SCRIPT,
    from: "`sips -z ${size} ${size} ${sourcePng} ",
    to: '`sips -z ${size} ${size} ${size <= 32 ? sourcePng.replace(/\\.png$/u, "-small.png") : sourcePng} ',
  },
  {
    file: BUILD_SCRIPT,
    from: "`sips -z ${retinaSize} ${retinaSize} ${sourcePng} ",
    to: '`sips -z ${retinaSize} ${retinaSize} ${retinaSize <= 32 ? sourcePng.replace(/\\.png$/u, "-small.png") : sourcePng} ',
  },

  // The running app: name, own Chromium profile, About.
  {
    file: "apps/desktop/src/app/DesktopEnvironment.ts",
    from: "displayName: `${APP_BASE_NAME} (${stageLabel})`",
    to: "displayName: APP_BASE_NAME",
  },
  {
    file: "apps/desktop/src/app/DesktopAppIdentity.ts",
    from: "`${environment.branding.baseName} ${environment.branding.stageLabel}`",
    to: "environment.branding.baseName",
  },
  {
    file: "apps/desktop/src/app/DesktopAppIdentity.ts",
    from: "      applicationName: environment.displayName,\n",
    to: `      applicationName: environment.displayName,\n      credits: "${UNOFFICIAL_LINE}",\n`,
  },
  {
    file: "apps/desktop/src/app/DesktopUserData.ts",
    from: `{ current: "t3code-v2", `,
    to: `{ current: "${URL_SCHEME}", `,
  },
  // T3's own importer then copies the official app's window state once: drafts, layout, themes.
  {
    file: "apps/desktop/src/app/DesktopLegacyLocalStorage.ts",
    from: `["T3 Code (Alpha)", "t3code"]`,
    to: `["t3code-v2"]`,
  },
  {
    file: "apps/desktop/src/app/DesktopLegacyLocalStorage.ts",
    from: `ElectronProtocol.getDesktopUrl(false).replace(/\\/$/, "")`,
    to: `"t3code://app"`,
  },
  {
    file: "apps/web/src/components/settings/SettingsPanels.tsx",
    from: "        <MobileAppSettingsRow />\n",
    to: `        <SettingsRow title="${APP_NAME}" description="${UNOFFICIAL_LINE}" />\n        <MobileAppSettingsRow />\n`,
  },

  // Links that open the app. T3's own scheme stays readable, so pasted links keep working.
  {
    file: "apps/desktop/src/electron/ElectronProtocol.ts",
    from: `DESKTOP_PRODUCTION_SCHEME = "t3code"`,
    to: `DESKTOP_PRODUCTION_SCHEME = "${URL_SCHEME}"`,
  },
  {
    file: "apps/server/src/httpCors.ts",
    from: `["t3code://app", `,
    to: `["${URL_SCHEME}://app", "t3code://app", `,
  },
  {
    file: "packages/shared/src/codexAuthHandoff.ts",
    from: `"t3code-dev" : "t3code"}`,
    to: `"t3code-dev" : "${URL_SCHEME}"}`,
  },
  {
    file: "packages/shared/src/codexAuthHandoff.ts",
    from: `"t3code-dev:" : "t3code:"`,
    to: `"t3code-dev:" : "${URL_SCHEME}:"`,
  },
  {
    file: "packages/shared/src/providerAuthReturnUrl.ts",
    from: `["t3code:", `,
    to: `["${URL_SCHEME}:", "t3code:", `,
  },
  {
    file: "packages/shared/src/remote.ts",
    from: "/^t3code(?:-[a-z]+)?:$/",
    to: `/^(?:t3code(?:-[a-z]+)?|${URL_SCHEME}):$/`,
  },
  {
    file: "packages/shared/src/promptLinks.ts",
    from: "/^t3code(?:-[a-z]+)?:$/",
    to: `/^(?:t3code(?:-[a-z]+)?|${URL_SCHEME}):$/`,
  },

  // The T3 mark.
  {
    file: "apps/web/src/components/sidebar/SidebarChrome.tsx",
    from: `<T3Wordmark aria-label="T3" className="h-[1cap] w-auto shrink-0" />`,
    to: `<span className="shrink-0">knpkv</span>`,
  },
  {
    file: "apps/web/src/components/ui/standalone-page.tsx",
    from: `<T3Wordmark className="h-3 w-auto shrink-0 text-foreground" aria-hidden />`,
    to: `<span className="text-lg font-medium tracking-tight text-foreground">knpkv</span>`,
  },
  {
    file: "apps/web/src/components/wrapped/shareCard.ts",
    from: `  o.push({
    k: "mark",
    mark: T3_MARK,
    x: edge + 8,
    y: nameBase - capH,
    scale: markScale,
    fill: nameInk,
  });
  o.push(text(codeX, nameBase, "Code",`,
    to: `  o.push(text(edge + 8, nameBase, "${APP_NAME}",`,
  },
  { file: "apps/web/src/components/t3WordmarkPath.ts", from: T3_GLYPHS, to: K_GLYPH },
  { file: "packages/client-runtime/src/state/wrapped.ts", from: T3_GLYPHS, to: K_GLYPH },
  {
    file: "apps/desktop/resources/dmg/dmg-background-latest.svg",
    from: T3_GLYPHS,
    to: K_GLYPH,
  },

  // Texts for people in files that otherwise keep the name.
  {
    file: "apps/server/src/mcp/McpClientOAuth.ts",
    from: `client_name: "T3 Code"`,
    to: `client_name: "${APP_NAME}"`,
  },
  {
    file: "apps/server/src/mcp/McpClientOAuth.ts",
    from: "didn't register T3 Code as a client",
    to: `didn't register ${APP_NAME} as a client`,
  },
  {
    file: "apps/server/src/mcp/McpGatewayHttp.ts",
    from: "in T3 Code, then try again",
    to: `in ${APP_NAME}, then try again`,
  },
  {
    file: "apps/server/src/mcp/McpSignInNotices.ts",
    from: "in T3 Code for the agent to use it",
    to: `in ${APP_NAME} for the agent to use it`,
  },
  {
    file: "apps/server/src/preview/passkeys.raw.js",
    from: "in this T3 Code browser tab",
    to: `in this ${APP_NAME} browser tab`,
  },

  // T3's updater stays off, also on a Mac whose managed settings name an update feed.
  {
    file: "apps/desktop/src/updates/DesktopUpdates.ts",
    from: "Option.isSome(appUpdateYmlConfig) || mockUpdates || policy.feedUrl !== undefined,",
    to: "false,",
  },

  // Nothing of ours may send people to T3's downloads, issues or stars.
  {
    file: "apps/desktop/src/app/DesktopStartupRecovery.ts",
    from: "https://github.com/pingdotgg/t3code/releases",
    to: `https://github.com/${REPOSITORY}/releases`,
  },
  {
    file: "apps/web/src/components/desktopUpdate.logic.ts",
    from: `"pingdotgg/t3code"`,
    to: `"${REPOSITORY}"`,
  },
  {
    file: "apps/web/src/branding.ts",
    from: `"https://t3.codes/download"`,
    to: `"https://github.com/${REPOSITORY}"`,
  },
  {
    file: "apps/web/src/lib/bootError.ts",
    from: `"https://t3.codes/download"`,
    to: `"https://github.com/${REPOSITORY}"`,
  },
  {
    file: "apps/web/src/lib/bootError.ts",
    from: `"https://github.com/pingdotgg/t3code/issues/new"`,
    to: `"https://github.com/${REPOSITORY}/issues/new"`,
  },
  {
    file: "packages/client-runtime/src/githubStarPrompt.ts",
    from: "PROMPTS_BEFORE_ASKING = 5",
    to: "PROMPTS_BEFORE_ASKING = Number.POSITIVE_INFINITY",
  },
  // Usage statistics go to T3, so they are off unless the environment turns them on.
  {
    file: "packages/shared/src/otelEnvironment.ts",
    from: `const enabled = read("T3CODE_TELEMETRY_ENABLED");`,
    to: `const enabled = read("T3CODE_TELEMETRY_ENABLED") || "false";`,
  },
];

/** Where the product name is replaced. Tests and fixtures are not part of the app. */
export const NAME_PATHS = [
  "apps/desktop/src",
  "apps/desktop/resources",
  "apps/web/index.html",
  "apps/web/public",
  "apps/web/src",
  "apps/web/vite.config.ts",
  "apps/server/src",
  "packages",
  BUILD_SCRIPT,
] as const;
export const NAME_FILE = /\.(?:css|html|json|nsh|svg|ts|tsx|webmanifest|xml)$/u;
export const NOT_SHIPPED =
  /\.(?:test|spec|story)\.|\/(?:fixtures|stories|test|testing|testkit|translations)\//u;

/**
 * Files that keep T3's name: agents, stored threads, linked machines and managed policies read these
 * texts, so a change would break them or make old threads unreadable.
 */
export const KEPT_FILES = [
  "apps/server/src/mcp/",
  "apps/server/src/orchestration-v2/Adapters/CodexFakeClient.ts",
  "apps/server/src/orchestration-v2/Adapters/claudePreparedCompaction.ts",
  "apps/server/src/orchestration-v2/RestartBackgroundNote.ts",
  "apps/server/src/orchestration-v2/pullRequestWatch.ts",
  "apps/server/src/policy/policyTemplates.ts",
  "apps/server/src/triage/triagePrompt.ts",
  "packages/contracts/src/orchestrationV2.ts",
  "packages/provider-core/src/server/orchestrationInstructions.ts",
  "packages/provider-core/src/server/runtimeInstructions.ts",
  "packages/provider-core/src/server/textGenerationPrompts.ts",
  "packages/shared/src/managedPolicyFile.ts",
  "packages/shared/src/triagePrompt.ts",
] as const;

/** The name inside texts that must stay: the unofficial line, markers both apps read, T3's own services. */
const KEPT_TEXT = [
  UNOFFICIAL_LINE,
  "Written by T3 Code:",
  `"T3 Code · `,
  "`T3 Code · ",
  "T3 Code for GitHub",
  "[T3 Code:",
  "[T3 Code](https://t3.codes)",
  `CODEX_CLIENT_NAME = "T3 Code"`,
  "means T3 Code moved it",
  "usage data T3 Code collects",
  "T3 Code (Alpha)",
  "T3 Code (Beta)",
  "T3 Code (Dev)",
  "T3 Code (Nightly)",
];
const KEPT_OR_NAME = new RegExp(
  `(${KEPT_TEXT.map((text) => text.replace(/[()[\]./]/gu, "\\$&")).join("|")})|T3 Code`,
  "gu",
);

export const withAppName = (text: string): string =>
  text.replace(KEPT_OR_NAME, (_match, kept: string | undefined) => kept ?? APP_NAME);

interface Icon {
  readonly picture: "macos" | "macos-small" | "square" | "square-small";
  /** One size gives a PNG, a list gives an ICO. */
  readonly size: number | ReadonlyArray<number>;
  readonly targets: ReadonlyArray<string>;
}

const WEB = "apps/web/public";
const PROD = "assets/prod";

/** 16 and 32 px use the closer crop: the whole face is not readable there. */
export const ICONS: ReadonlyArray<Icon> = [
  { picture: "macos", size: 1024, targets: [`${PROD}/black-macos-1024.png`] },
  { picture: "macos-small", size: 1024, targets: [`${PROD}/black-macos-1024-small.png`] },
  {
    picture: "square",
    size: 1024,
    targets: [`${PROD}/black-ios-1024.png`, `${PROD}/black-universal-1024.png`],
  },
  {
    picture: "square",
    size: 512,
    targets: [`${PROD}/t3-black-web-icon-512x512.png`, `${WEB}/icon-512x512.png`],
  },
  {
    picture: "square",
    size: 192,
    targets: [`${PROD}/t3-black-web-icon-192x192.png`, `${WEB}/icon-192x192.png`],
  },
  {
    picture: "square",
    size: 180,
    targets: [`${PROD}/t3-black-web-apple-touch-180.png`, `${WEB}/apple-touch-icon.png`],
  },
  {
    picture: "square-small",
    size: 32,
    targets: [`${PROD}/t3-black-web-favicon-32x32.png`, `${WEB}/favicon-32x32.png`],
  },
  {
    picture: "square-small",
    size: 16,
    targets: [`${PROD}/t3-black-web-favicon-16x16.png`, `${WEB}/favicon-16x16.png`],
  },
  {
    picture: "square-small",
    size: [16, 32, 48],
    targets: [
      `${PROD}/t3-black-web-favicon.ico`,
      `${PROD}/t3-black-windows.ico`,
      `${WEB}/favicon.ico`,
    ],
  },
];

/** Apps with translations, keyed by a hash of the English text. */
export const TRANSLATED_APPS = ["apps/web", "apps/desktop"] as const;
