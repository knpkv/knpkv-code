# knpkv Code

An unofficial fork based on the T3 Code source code. It adds AWS CodeCommit pull requests.

T3's own files keep T3's name on this branch, so a new T3 version merges with few conflicts. The name, icon and links change in a throwaway checkout, just before the build.

```bash
scripts/knpkv/build.sh <new checkout dir> <output dir>
```

- `brandRules.ts`: every change, and every text that keeps T3's name with the reason.
- `brand.ts`: applies the rules. It stops when a rule no longer fits T3's code; fix that rule after a merge.
- `icons/`: the app icon. The `-small` pictures are a closer crop for 16 and 32 px.

What the build does not have: T3's updater, T3 Connect, and usage statistics (`T3CODE_TELEMETRY_ENABLED=true` turns those on).
