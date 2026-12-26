![SFTP Drop showing local files on the left, server files on the right and transfer progress below](docs/screenshot.png)

# SFTP Drop

A small macOS app to connect to a server over SSH and drag files between it and your laptop.

## Run

```bash
npm install
npm start
```

Build a `.dmg`: `npm run dist` → `dist/SFTP Drop-1.0.0-arm64.dmg` (Apple Silicon, ad-hoc signed).

Because the app isn't signed with an Apple Developer ID or notarized, a copy downloaded on another Mac
will be blocked the first time. Open it once, then go to **System Settings → Privacy & Security**
and click **Open Anyway**. Copies built on your own Mac open normally.

## Use

1. Enter host, port, username and pick an auth method:
   - **Password**
   - **Key / certificate**: a private key file (e.g. `~/.ssh/id_ed25519` or a `.pem`), plus passphrase if it has one
   - **SSH agent**: keys already loaded with `ssh-add`
2. On first connect you're shown the server's host-key fingerprint to trust. If it changes later you get a warning.
3. Left pane = your Mac, right pane = the server.
   - Drag server files/folders onto the left pane (or onto a folder in it) to download.
   - Drag local files, or files straight from Finder, onto the right pane to upload.
   - Double-click a server file, or select and press **Download**, to save it into the folder shown on the left.
   - ⌘-click / ⇧-click to multi-select, ⌘⌫ to delete (local items go to the Trash; server deletes are permanent), ⌘↑ to go up.

Saved profiles keep host/user/key path only — passwords and passphrases are never written to disk.
