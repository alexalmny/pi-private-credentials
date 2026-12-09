# Pi Private Credentials

An encrypted vault for [Pi](https://pi.dev/). Save a credential under a name, then let Pi pass it to a direct tool call without putting the value in your prompt or ordinary transcript. No browser-specific setup is required.

## Install

Requires Pi 1.8 or later and an interactive terminal. Windows vault storage requires PowerShell and a filesystem that supports Windows ACLs.

```sh
pi install npm:pi-private-credentials
```

Restart Pi, or use `/reload` if Pi already loads the extension. To update a managed installation, use `pi update --extensions`.

## Use the vault

1. Run `/credentials add my-login`. On first use, choose a master passphrase of at least 12 characters. Enter the credential in the private prompt.
2. Run `/credentials` → **Access mode** to choose how saved values are released.
3. Ask Pi to use the saved credential `my-login` in the intended field or tool.

| Mode | When Pi prompts |
| --- | --- |
| `ask` (default) | Unlock once per session, then confirm saved credential access by name each time. |
| `session` | Unlock once per session. Saved credentials need no additional confirmation. |
| `yolo` | Unlock once per Pi process. The vault stays unlocked when you switch sessions. |

Use `/credentials lock` to lock immediately, `/credentials unlock` to unlock, or **Manage saved entries** to remove individual credentials. To replace a value, run `/credentials add NAME` again. The master passphrase is never stored and cannot be recovered.

## How references work

Pi calls `credential_reference` with a name such as `my-login`, then places the returned placeholder in a direct tool argument. The placeholder must occupy the **entire string value**; object fields and array elements work. Use a tool whose schema accepts the placeholder and exposes the destination directly. Embedded references (for example in a script, command, or `Bearer …` string), shell tools, and nested tool calls are not supported.

If a name does not exist, Pi prompts privately. **Remember** is off by default. A reference requested with `temporary: true` always prompts for a fresh value and is never saved or looked up.

The receiving tool gets plaintext and performs its normal action. This extension withholds the direct result, but cannot control where that tool sends or logs the value. Names are **not bound to a website or endpoint**. Verify the destination and use trusted tools. See [SECURITY.md](SECURITY.md).

## Storage and validation

The vault is stored under the active Pi agent directory in `private-credentials/vault.json`. Updates retain existing encrypted vault data; entries from older workflows must be saved under names to use them as references. Nothing is silently converted or deleted.

Run `npm test` for the unit suite, or `node --experimental-strip-types test/reference-live.mjs` to exercise the Pi tool pipeline with a synthetic credential and mock provider. No external service or accounts are needed.

## Releasing

Update the version in `package.json` and `package-lock.json`, update `CHANGELOG.md`, and merge to `main`. Push a matching stable version tag (`vX.Y.Z`) from `main`. [The release workflow](.github/workflows/release.yml) runs CI on Windows and Linux, publishes to npm, then creates the GitHub Release. Ordinary branch pushes do not publish.

The npm package must trust GitHub Actions for `alexalmny/pi-private-credentials` and the workflow filename `release.yml`, with permission to publish. The workflow uses OIDC; no npm token is stored in GitHub. If npm publishes but the GitHub Release step fails, rerun only the failed job.
