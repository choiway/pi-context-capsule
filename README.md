# Pi Context Capsule

A [Pi](https://pi.dev) extension for turning useful conversation history into reusable **context capsules**. A capsule is a distilled Markdown snapshot that can seed a clean new Pi session without carrying the full prior conversation forward.

## What it does

The extension adds one command namespace:

```text
/capsule
```

Use it to:

- select useful parts of the current conversation,
- edit them into a durable Markdown capsule,
- save capsules project-locally,
- preview, edit, and delete saved capsules,
- launch a clean new session seeded with a selected capsule and a new prompt.

## Install

### From a local checkout

Clone this repo, then install the package globally:

```bash
pi install /absolute/path/to/pi-context-capsule
```

Or install it for only the current project:

```bash
pi install -l /absolute/path/to/pi-context-capsule
```

Project-local installs are written to `.pi/settings.json`, which can be shared with a team.

### From git

After publishing this repo to GitHub or another git host:

```bash
pi install git:github.com/YOUR_USER/pi-context-capsule
```

For a pinned version or tag:

```bash
pi install git:github.com/YOUR_USER/pi-context-capsule@v0.1.0
```

### Quick test without installing

From this repo:

```bash
pi -e ./extensions/context-capsule.ts
```

Then use:

```text
/capsule
```

## Commands

```text
/capsule          Open the interactive capsule menu
/capsule new      Create a capsule from the current conversation context
/capsule launch   Launch a saved capsule into a clean new session
/capsule list     List and preview saved capsules
/capsule edit     Edit an existing capsule
/capsule delete   Delete a capsule
/capsule status   Show capsule store/session status
/capsule help     Open the interactive capsule menu
```

## Main workflow

### Create a capsule

Run:

```text
/capsule new
```

This opens a two-pane selector:

```text
┌ Current context ───────────────┐ ┌ Capsule source ───────────────┐
│ existing conversation context  │ │ selected capsule material     │
└────────────────────────────────┘ └───────────────────────────────┘
```

Move only the useful parts of the current conversation from the left pane into the right pane. After applying the selection, Pi opens an editor with a generated Markdown draft. Edit the draft down to the durable context that should survive into future sessions, then provide a title.

### Launch a capsule

Run:

```text
/capsule launch
```

Select a saved capsule, write the new prompt, and Pi creates a clean new session seeded with:

1. the selected capsule as a visible custom message,
2. the new prompt you entered.

The old conversation history is not copied into the new session.

## Selector controls

Used by `/capsule new`:

```text
Tab / ← / →   Switch active pane
↑ / ↓         Move selection
Space         Move selected item between panes
Enter         Toggle preview for selected item
A             Continue to Markdown draft editor
R             Reset selection
Esc / Ctrl-C  Cancel
```

## Preview controls

Used by `/capsule list` after selecting a capsule:

```text
↑ / ↓         Scroll preview
L             Launch capsule
E             Edit capsule
D             Delete capsule
B / Esc       Back
```

## Storage

Capsules are stored in the project where Pi is running:

```text
.pi/context-capsules.json
```

The file is created at runtime and is intentionally **not** part of this package.

If you use capsules in a project and want them to remain local, add this to that project's `.gitignore`:

```gitignore
.pi/context-capsules.json
.pi/context-capsules.corrupt.*.json
```

## Privacy and redaction

Capsules may contain distilled conversation history, implementation details, prompts, or other sensitive project context. Treat the store as local session data unless you intentionally want to share it.

When creating or editing a capsule, the extension checks for common secret patterns such as:

- private keys,
- API keys,
- tokens,
- `.env`-style assignments,
- cloud/service credentials.

If potential secrets are found, you can:

```text
Redact and continue
Save as-is
Cancel
```

Redacted values are replaced with:

```text
[REDACTED BY /capsule]
```

## Testing redaction

Use fake secrets only. Do not paste real credentials into a capsule just to test redaction.

Run:

```text
/reload
/capsule new
```

Select any context item, move it into the capsule source pane, and continue:

```text
Space
A
```

When the Markdown editor opens, add fake secret-like values such as:

```text
# Redaction test

This is safe context.

API_KEY=abcdef1234567890
OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz123456
GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz1234567890
password: "supersecretvalue12345"
```

Save and close the editor. The extension should show a prompt like:

```text
Potential secrets found in capsule (...)
```

Choose `Redact and continue`, finish the title prompt, and inspect the saved capsule with:

```text
/capsule list
```

The fake secrets should be replaced with `[REDACTED BY /capsule]`.

## Corrupt store recovery

If `.pi/context-capsules.json` is malformed or uses an unsupported format, the extension moves it aside before starting with an empty store.

Backups use this pattern:

```text
.pi/context-capsules.corrupt.TIMESTAMP.json
```

## Package structure

```text
package.json
README.md
extensions/
  context-capsule.ts
```

The `package.json` contains a Pi manifest:

```json
{
  "pi": {
    "extensions": ["./extensions/context-capsule.ts"]
  }
}
```

## Development

Validate that Pi can load the extension:

```bash
PI_OFFLINE=1 pi --no-extensions -e ./extensions/context-capsule.ts --list-models '__no_such_model__'
```

Expected output:

```text
No models matching "__no_such_model__"
```

Manual smoke test:

```text
/reload
/capsule status
/capsule new
/capsule list
/capsule launch
```

## Security note

Pi extensions run with your full system permissions. Review any extension source before installing it from a third party.

## License

MIT © Wayne Choi
