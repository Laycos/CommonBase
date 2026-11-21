# Roadmap

## v0.1 (this release)
LOCAL/CLOUD unified repositories · LocalStorage + Firestore adapters · namespace and entitlement isolation ·
deny-by-default rules with emulator tests · verified, resumable, idempotent LOCAL→CLOUD migration · explicit CLOUD→LOCAL
workflow · backup export/import · React provider, hooks, toggle, progress · admin CLI and enrollment handler.

## Next
- **IndexedDB adapter** (same `StorageAdapter` port): larger quotas, async I/O, real indexes for local queries.
  Transparent LocalStorage → IndexedDB upgrade migration.
- **App Check integration** helper (`appCheck: { provider }` in config) and documented enforcement.
- **Server-side business-schema validation**: generate per-app rule snippets from Zod schemas (subset).
- **Account lifecycle**: "delete my cloud data" and "export my cloud data" flows, plus a GDPR export across collections.
- **Bidirectional sync** with conflict-free merges for selected collections (opt-in), building on revisions.
- **Shared records** (team or organization scopes) with explicit ACL documents and rules.
- **Attachments** through Cloud Storage with matching path conventions and rules.
- **React Native**: AsyncStorage/MMKV `KeyValueStorage` shim, `@react-native-firebase` cloud factory.
- **Observability**: optional sanitized telemetry hooks (migration durations, error codes).
- **Trusted gateway mode**: a reference serverless gateway for hard isolation between mutually untrusted apps.
- Localization of UI strings (FR/EN) through a `labels` prop.
