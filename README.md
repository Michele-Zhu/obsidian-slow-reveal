# Slow Reveal

A plugin for [Obsidian](https://obsidian.md) that shows new text gradually, like
typing, instead of all at once.

When another program writes to a note you have open (a script, an AI assistant,
a sync from another device), the file on disk is complete immediately, but the
editor uncovers the new text a few characters at a time. Optionally, the same
happens to the existing text of a note each time you open it.

Only the display is animated. The note's content is never changed, and nothing
is written back to the file.

## Using it

1. Enable **Slow Reveal** under **Settings → Community plugins**.
2. Keep a note open in the editing view (Live Preview or Source mode).
3. Let another program change that note. The new text appears gradually.

To skip the animation and see everything at once, press **Enter**, **Escape** or
**Space** in the note, or click **Skip reveal** in the status bar. A key that
skips the animation is not typed into the note.

## Settings

| Setting | What it does | Default |
|---|---|---|
| Enabled | Turns the plugin on or off without disabling it. | On |
| Smallest change to animate | Changes and notes shorter than this many characters appear instantly. | 20 |
| Changes from outside: Speed | Characters per second for text written by another program. | 50 |
| Opening a note: Reveal a note when it is opened | Also reveals a note's existing text each time you open it. | Off |
| Opening a note: Speed | Characters per second when opening a note. | 50 |
| Skipping the animation | One switch each for the Enter, Escape and Space keys and the status bar button. | All on |

Speeds range from 1 to 100 characters per second and apply immediately, even
while text is appearing. For comparison, an average adult reads about 24
characters per second.

## Commands

- **Turn on or off**
- **Reveal outside changes faster** and **Reveal outside changes slower**
- **Show all hidden text now**

No hotkeys are assigned by default.

## What is and is not animated

Animated:

- Changes made to the file on disk while the note is open in the editing view.
- The note's existing text when you open it, if that setting is on.

Not animated:

- Your own typing, pasting, undo and redo.
- Text inserted from inside Obsidian by commands or other plugins, such as
  templates.
- Deletions.
- Reading view.

Things Obsidian draws as one block in Live Preview, such as tables and embeds,
appear whole when the reveal reaches them.

The animation runs only while the Obsidian window is visible.

## Compatibility

- Desktop only for now; it has not been tested on mobile.
- Tested with Obsidian 1.15.1. The plugin recognises outside changes by the way
  Obsidian applies them to the editor, which is not a documented interface, so a
  future Obsidian update could require a plugin update.

## Privacy

The plugin makes no network requests, collects no data, and reads and writes
nothing except its own settings.

## Installing by hand

Copy `main.js` and `manifest.json` from a release into
`<your vault>/.obsidian/plugins/slow-reveal/`, then enable the plugin.

## Development

`main.js` is plain JavaScript that Obsidian loads as it is; there is no build
step. The dependencies in `package.json` are only for the tests, which run the
reveal logic against the real CodeMirror packages in a simulated browser.

```sh
npm install
npm test
```

Node 22 or newer is needed.

To publish a version, set the same version number in `manifest.json` and
`package.json`, commit, then push a tag with exactly that number (no `v`
prefix). A GitHub workflow runs the tests and creates a draft release with
`main.js` and `manifest.json` attached.

## Licence

[MIT](LICENSE)
