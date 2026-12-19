'use strict';

// Slow Reveal: when something other than the user changes an open note
// (an external program, a sync), the new text is uncovered gradually in the
// editor. Only the display is animated; the document itself is never altered.
//
// Plain CommonJS on purpose: Obsidian loads this file directly, no build step.

const { Plugin, PluginSettingTab, Setting, Notice, MarkdownView, editorInfoField } = require('obsidian');
const { ChangeSet, Prec, StateEffect, StateField, Transaction } = require('@codemirror/state');
const { Decoration, EditorView, ViewPlugin } = require('@codemirror/view');

const DEFAULT_SETTINGS = {
  enabled: true,
  charsPerSecond: 50,
  revealOnOpen: false,
  openCharsPerSecond: 50,
  minChars: 20,
  skipOnEnter: true,
  skipOnEscape: true,
  skipOnSpace: true,
  skipButton: true,
};

// Human reading pace. Adults read English silently at about 238 words per
// minute on average (most between 175 and 300; Brysbaert 2019, a review of
// 190 studies). At roughly 6 characters per word, spaces included, that is
// about 24 characters per second, and 17 to 30 for most people. Comprehension
// holds up to roughly 360 words per minute, about 36 characters per second.
const SPEED_MIN = 1;
const SPEED_MAX = 100;
const SPEED_FACTOR = 1.5;

const NO_RANGES = Object.freeze([]);

/** Keys that can skip the animation, and the setting that switches each on. */
const SKIP_KEYS = { Enter: 'skipOnEnter', Escape: 'skipOnEscape', ' ': 'skipOnSpace' };

/** Uncover this many characters of the hidden text. */
const advanceEffect = StateEffect.define();
/** Show everything that is still hidden. */
const revealAllEffect = StateEffect.define();

const hiddenMark = Decoration.replace({});

/**
 * When several lines differ, Obsidian replaces them as whole lines. Trim the
 * unchanged start of the first line and end of the last one, so that only new
 * text is animated and positions in untouched text survive the change.
 */
function minimalChanges(tr) {
  const specs = [];
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const oldText = tr.startState.doc.sliceString(fromA, toA);
    const newText = inserted.toString();
    const max = Math.min(oldText.length, newText.length);
    let pre = 0;
    while (pre < max && oldText.charCodeAt(pre) === newText.charCodeAt(pre)) pre++;
    let suf = 0;
    while (
      suf < max - pre &&
      oldText.charCodeAt(oldText.length - 1 - suf) === newText.charCodeAt(newText.length - 1 - suf)
    ) {
      suf++;
    }
    specs.push({
      from: fromA + pre,
      to: toA - suf,
      insert: newText.slice(pre, newText.length - suf),
    });
  });
  return ChangeSet.of(specs, tr.startState.doc.length);
}

function mapRanges(ranges, changes) {
  if (!ranges.length) return ranges;
  const out = [];
  for (const r of ranges) {
    const from = changes.mapPos(r.from, 1);
    const to = changes.mapPos(r.to, -1);
    if (from < to) out.push({ from, to });
  }
  return out;
}

function mergeRanges(ranges) {
  const sorted = ranges.slice().sort((a, b) => a.from - b.from);
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.from <= last.to) last.to = Math.max(last.to, r.to);
    else out.push({ from: r.from, to: r.to });
  }
  return out;
}

/** Uncover `count` characters, starting from the top of the document. */
function advance(ranges, count, doc) {
  const out = [];
  let left = count;
  for (const r of ranges) {
    if (left <= 0) {
      out.push(r);
      continue;
    }
    const length = r.to - r.from;
    if (length <= left) {
      left -= length;
      continue;
    }
    let from = r.from + left;
    left = 0;
    // Never stop between the two halves of a surrogate pair (emoji and such).
    const code = doc.sliceString(from, from + 1).charCodeAt(0);
    if (code >= 0xdc00 && code <= 0xdfff) from++;
    if (from < r.to) out.push({ from, to: r.to });
  }
  return out;
}

/**
 * Obsidian draws some things as one block in place of their text: tables,
 * embeds, folded sections and the like. Such a block appears whole as soon as
 * the reveal reaches it, so walking through its hidden characters would only
 * be a pause. If `pos` lies inside one, return the end of that block.
 */
function blockEnd(view, pos) {
  let end = pos;
  for (const source of view.state.facet(EditorView.decorations)) {
    const set = typeof source === 'function' ? source(view) : source;
    set.between(pos, pos, (from, to, value) => {
      // `point` marks decorations that replace their range.
      if (value.point && value !== hiddenMark && from < pos && to > end) end = to;
    });
  }
  return end;
}

/**
 * @param getSettings  returns the current settings object
 * @param isNoteEditor tells whether an editor state belongs to a note's main
 *                     editor (as opposed to a table cell, an embed, a popover)
 * @param onRevealing  called with (view, true) when an editor starts revealing
 *                     text and with (view, false) when it has finished
 */
function createRevealExtension(getSettings, isNoteEditor = () => true, onRevealing = () => {}) {
  const field = StateField.define({
    // Obsidian builds a fresh editor state whenever it loads a file into an
    // editor, so creating this field is the moment a note is opened.
    create(state) {
      const settings = getSettings();
      const opening =
        settings.enabled &&
        settings.revealOnOpen &&
        state.doc.length > 0 &&
        state.doc.length >= settings.minChars &&
        isNoteEditor(state);
      return {
        ranges: opening ? [{ from: 0, to: state.doc.length }] : NO_RANGES,
        opening, // true while the hidden text comes from opening the note
      };
    },

    update(value, tr) {
      let ranges = value.ranges;
      let opening = value.opening;

      for (const effect of tr.effects) {
        if (effect.is(revealAllEffect)) ranges = NO_RANGES;
        else if (effect.is(advanceEffect)) ranges = advance(ranges, effect.value, tr.startState.doc);
      }

      if (tr.docChanged) {
        // Obsidian applies a file change made outside the editor as a
        // transaction tagged with the user event "set". Typing, pasting, undo,
        // commands and other plugins use other tags or none.
        const external = tr.annotation(Transaction.userEvent) === 'set';
        const changes = external ? minimalChanges(tr) : tr.changes;
        ranges = mapRanges(ranges, changes);

        const settings = getSettings();
        if (external && settings.enabled) {
          const added = [];
          let total = 0;
          changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
            if (toB > fromB) {
              added.push({ from: fromB, to: toB });
              total += toB - fromB;
            }
          });
          if (total >= settings.minChars) {
            ranges = mergeRanges(ranges.concat(added));
            opening = false; // from here on, use the speed for outside changes
          }
        }
      }

      if (ranges === value.ranges && opening === value.opening) return value;
      return { ranges, opening };
    },

    // Replacements that span line breaks must come from a state field.
    provide: (f) =>
      Prec.highest(
        EditorView.decorations.from(f, (value) =>
          value.ranges.length
            ? Decoration.set(value.ranges.map((r) => hiddenMark.range(r.from, r.to)))
            : Decoration.none
        )
      ),
  });

  const driver = ViewPlugin.fromClass(
    class {
      constructor(view) {
        this.view = view;
        this.frame = 0;
        this.running = false;
        this.last = 0;
        this.carry = 0;
        this.tick = this.tick.bind(this);
        this.schedule(view.state);
      }

      update(update) {
        this.schedule(update.state);
      }

      setRunning(running) {
        if (running === this.running) return;
        this.running = running;
        if (running) {
          this.last = performance.now();
          this.carry = 0;
        }
        onRevealing(this.view, running);
      }

      schedule(state) {
        const pending = state.field(field).ranges.length > 0;
        this.setRunning(pending);
        if (pending && !this.frame) this.frame = requestAnimationFrame(this.tick);
      }

      tick(now) {
        this.frame = 0;
        const value = this.view.state.field(field);
        if (!value.ranges.length) return;
        // Cap the step so that coming back from a hidden window does not
        // dump everything at once.
        const dt = Math.min(Math.max(now - this.last, 0), 100) / 1000;
        this.last = now;
        // Read the speed every frame so a change applies mid-animation.
        const settings = getSettings();
        this.carry += (value.opening ? settings.openCharsPerSecond : settings.charsPerSecond) * dt;
        let count = Math.floor(this.carry);
        this.carry -= count;
        const first = value.ranges[0];
        const target = first.from + count;
        if (target < first.to) count += Math.min(blockEnd(this.view, target), first.to) - target;
        if (count > 0) this.view.dispatch({ effects: advanceEffect.of(count) });
        this.schedule(this.view.state);
      }

      destroy() {
        if (this.frame) cancelAnimationFrame(this.frame);
        this.setRunning(false);
      }
    }
  );

  // A skip key shows everything that is still hidden. It is consumed, so
  // Enter or Space does not also type into the note; with nothing hidden, or
  // with a modifier held, the key behaves as usual. Highest precedence so that
  // this runs before the editor's own handling of the key.
  const skipKeys = Prec.highest(
    EditorView.domEventHandlers({
      keydown(event, view) {
        const setting = SKIP_KEYS[event.key];
        if (!setting || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return false;
        if (!getSettings()[setting] || !view.state.field(field).ranges.length) return false;
        view.dispatch({ effects: revealAllEffect.of(null) });
        event.preventDefault();
        return true;
      },
    })
  );

  return { field, extension: [field, driver, skipKeys] };
}

class SlowRevealPlugin extends Plugin {
  async onload() {
    const saved = (await this.loadData()) || {};
    // Before there were several ways to skip, one switch covered Enter.
    if ('fillOnPress' in saved) {
      saved.skipOnEnter = saved.fillOnPress;
      delete saved.fillOnPress;
    }
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
    // Bring speeds saved under older, wider limits back into the slider's range.
    for (const key of ['charsPerSecond', 'openCharsPerSecond']) {
      this.settings[key] = Math.min(SPEED_MAX, Math.max(SPEED_MIN, this.settings[key]));
    }

    const reveal = createRevealExtension(
      () => this.settings,
      (state) => state.field(editorInfoField, false) instanceof MarkdownView,
      (view, revealing) => {
        if (revealing) this.revealing.add(view);
        else this.revealing.delete(view);
        this.updateSkipButton();
      }
    );
    // Editors that are revealing text right now; the skip button acts on them.
    this.revealing = new Set();
    this.skipButton = this.addStatusBarItem();
    this.skipButton.setText('Skip reveal');
    this.skipButton.addClass('mod-clickable');
    this.registerDomEvent(this.skipButton, 'click', () => {
      for (const view of Array.from(this.revealing)) view.dispatch({ effects: revealAllEffect.of(null) });
    });
    this.updateSkipButton();

    this.registerEditorExtension(reveal.extension);

    this.addSettingTab(new SlowRevealSettingTab(this.app, this));

    this.addCommand({
      id: 'toggle',
      name: 'Turn on or off',
      callback: async () => {
        this.settings.enabled = !this.settings.enabled;
        await this.saveSettings();
        new Notice(`Slow Reveal ${this.settings.enabled ? 'on' : 'off'}`);
      },
    });
    this.addCommand({
      id: 'faster',
      name: 'Reveal outside changes faster',
      callback: () => this.changeSpeed(SPEED_FACTOR),
    });
    this.addCommand({
      id: 'slower',
      name: 'Reveal outside changes slower',
      callback: () => this.changeSpeed(1 / SPEED_FACTOR),
    });
    this.addCommand({
      id: 'show-all',
      name: 'Show all hidden text now',
      editorCallback: (editor) => {
        if (editor.cm) editor.cm.dispatch({ effects: revealAllEffect.of(null) });
      },
    });
  }

  async changeSpeed(factor) {
    const next = Math.round(this.settings.charsPerSecond * factor);
    this.settings.charsPerSecond = Math.min(SPEED_MAX, Math.max(SPEED_MIN, next));
    await this.saveSettings();
    new Notice(`Slow Reveal: outside changes at ${this.settings.charsPerSecond} characters per second`);
  }

  /** The status bar button shows only while some editor is revealing text. */
  updateSkipButton() {
    this.skipButton.toggle(this.settings.skipButton && this.revealing.size > 0);
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.updateSkipButton();
  }
}

class SlowRevealSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl, plugin } = this;
    containerEl.empty();

    const save = async (key, value) => {
      plugin.settings[key] = value;
      await plugin.saveSettings();
    };
    const addToggle = (key, name, desc) =>
      new Setting(containerEl)
        .setName(name)
        .setDesc(desc)
        .addToggle((toggle) => toggle.setValue(plugin.settings[key]).onChange((value) => save(key, value)));
    const addSpeedSlider = (key, name, desc) =>
      new Setting(containerEl)
        .setName(`${name} (characters per second)`)
        .setDesc(`${desc} For comparison, an average adult reads about 24 and a fast reader about 30 to 35. Applies immediately, even while text is appearing.`)
        .addSlider((slider) =>
          slider
            .setLimits(SPEED_MIN, SPEED_MAX, 1)
            .setValue(plugin.settings[key])
            .setDynamicTooltip()
            .onChange((value) => save(key, value))
        );

    const addHeading = (name) => new Setting(containerEl).setName(name).setHeading();

    addToggle('enabled', 'Enabled', 'Reveal text gradually instead of showing it all at once.');
    new Setting(containerEl)
      .setName('Smallest change to animate (characters)')
      .setDesc('Changes and notes shorter than this many characters appear instantly.')
      .addText((text) =>
        text.setValue(String(plugin.settings.minChars)).onChange(async (value) => {
          const parsed = Number.parseInt(value, 10);
          if (Number.isFinite(parsed) && parsed >= 0) await save('minChars', parsed);
        })
      );

    addHeading('Changes from outside');
    addSpeedSlider(
      'charsPerSecond',
      'Speed',
      'How fast text written to an open note by another program is revealed.'
    );

    addHeading('Opening a note');
    addToggle(
      'revealOnOpen',
      'Reveal a note when it is opened',
      'Also reveal the existing text of a note gradually each time you open it.'
    );
    addSpeedSlider('openCharsPerSecond', 'Speed', 'How fast the text of a note you open is revealed.');

    addHeading('Skipping the animation');
    addToggle('skipOnEnter', 'Enter key', 'Pressing Enter in the note shows the rest at once. That Enter does not add a line break.');
    addToggle('skipOnEscape', 'Escape key', 'Pressing Escape in the note shows the rest at once.');
    addToggle('skipOnSpace', 'Space key', 'Pressing Space in the note shows the rest at once. That Space is not typed.');
    addToggle(
      'skipButton',
      'Status bar button',
      'Show a "Skip reveal" button at the bottom of the window while text is appearing.'
    );
  }
}

module.exports = SlowRevealPlugin;
// Exposed for the tests in test/run.js; Obsidian ignores it.
module.exports.internals = { createRevealExtension, advanceEffect, revealAllEffect, DEFAULT_SETTINGS };
