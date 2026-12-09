# Security

This extension keeps routine credential entry out of prompts and ordinary Pi transcripts. It is not a sandbox for an untrusted agent, tool, destination, local extension, or user with access to the machine.

- Private terminal input is masked and has no ordinary editor history. Saving is explicit, and temporary values are never written to the vault.
- The vault uses scrypt and authenticated AES-256-GCM encryption. It requires private filesystem permissions, serializes writers, and uses an atomic file replacement. Back up the encrypted vault; the passphrase is not recoverable. Deleting an entry does not erase filesystem history or backups.
- References stay in the model's original arguments. Pi validates those arguments before the extension substitutes plaintext in the execution copy. A receiving tool, its backend, other extensions, or other runtime observers may see or retain the resolved value.
- The extension withholds direct results and makes a best-effort attempt to suppress progress and redact known values in other results. This does not cover tool-owned logs, screenshots, arbitrary encodings or transformations, immutable progress, or earlier observers.
- Names are not bound to origins, destinations, or tools. Verify where a credential will go. In `session` and `yolo`, prompts can trigger saved credential use without further confirmation after unlocking; use `ask` if you want to confirm each access. `yolo` retains the key in process memory until lock or exit.
- Locking drops the derived key and redaction references. JavaScript strings, copies made by tools, crash dumps, and swap cannot reliably be erased. Locking does not revoke authenticated sessions.

Please report vulnerabilities privately using GitHub's private vulnerability reporting if available. Do not post real credentials or vault contents in an issue.
