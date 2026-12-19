'use strict';

// Tests for main.js. Run inside the dev container: npm test
// A fake browser (jsdom) and a stub of the "obsidian" module stand in for the app.

const { JSDOM } = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
for (const key of [
  'window', 'Window', 'document', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame',
  'getComputedStyle', 'Node', 'HTMLElement', 'KeyboardEvent', 'MouseEvent',
]) {
  Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true });
}

const assert = require('node:assert/strict');
const Module = require('node:module');
const { setTimeout: sleep } = require('node:timers/promises');
const { EditorState, StateField } = require('@codemirror/state');
const { Decoration, EditorView } = require('@codemirror/view');

const obsidianStub = {
  Plugin: class {},
  PluginSettingTab: class {},
  MarkdownView: class {},
  Setting: class {},
  Notice: class {},
  editorInfoField: StateField.define({ create: () => null, update: (v) => v }),
};
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'obsidian') return obsidianStub;
  return originalLoad.call(this, request, ...rest);
};

const { createRevealExtension, advanceEffect, revealAllEffect, DEFAULT_SETTINGS } =
  require('../main.js').internals;

function setup(doc, overrides, { note = true, extensions = [], onRevealing } = {}) {
  const settings = Object.assign({}, DEFAULT_SETTINGS, overrides);
  const reveal = createRevealExtension(() => settings, () => note, onRevealing);
  const state = EditorState.create({ doc, extensions: [reveal.extension, extensions] });
  return { settings, reveal, state };
}

/** An external change as Obsidian tags it ("set"), here replacing everything. */
function externalSpec(state, text) {
  return { changes: { from: 0, to: state.doc.length, insert: text }, userEvent: 'set' };
}
function external(state, text) {
  return state.update(externalSpec(state, text)).state;
}

const hidden = (ctx, state) => state.field(ctx.reveal.field).ranges;
const hiddenAtOpen = (ctx) => hidden(ctx, ctx.state);

/** Run `fn` with a live editor, and always tear the editor down afterwards. */
async function withView(ctx, fn) {
  const view = new EditorView({ state: ctx.state, parent: document.body });
  try {
    await fn(view);
  } finally {
    view.destroy();
  }
}

/** Wait until nothing is hidden any more, or fail after `timeout` ms. */
async function revealed(ctx, view, timeout = 1000) {
  for (const start = Date.now(); hidden(ctx, view.state).length; ) {
    assert.ok(Date.now() - start < timeout, 'text should have been fully revealed by now');
    await sleep(10);
  }
}

const X50 = 'x'.repeat(50);

const tests = {
  'appended text is hidden, the rest stays visible'() {
    const ctx = setup('hello\n');
    const state = external(ctx.state, 'hello\n' + X50);
    assert.deepEqual(hidden(ctx, state), [{ from: 6, to: 56 }]);
  },

  'a change in the middle hides only the changed part'() {
    const ctx = setup('start\nend\n');
    const state = external(ctx.state, 'start\n' + X50 + '\nend\n');
    assert.deepEqual(hidden(ctx, state), [{ from: 6, to: 57 }]);
  },

  'a change of whole lines, as Obsidian sends it, hides only the new text'() {
    const ctx = setup('alpha\nbeta\ngamma\n');
    const state = ctx.state.update({
      changes: { from: 6, to: 10, insert: 'beta plus ' + X50 + '\nnew line' },
      userEvent: 'set',
    }).state;
    assert.deepEqual(hidden(ctx, state), [{ from: 10, to: 75 }]);
  },

  'typing and pasting are never hidden'() {
    const ctx = setup('hello\n');
    const state = ctx.state.update({ changes: { from: 6, insert: X50 }, userEvent: 'input.paste' }).state;
    assert.deepEqual(hidden(ctx, state), []);
  },

  'changes made by commands or other plugins are never hidden'() {
    const ctx = setup('hello\n');
    const state = ctx.state.update({ changes: { from: 6, insert: X50 } }).state;
    assert.deepEqual(hidden(ctx, state), []);
  },

  'small changes appear instantly'() {
    const ctx = setup('hello\n');
    assert.deepEqual(hidden(ctx, external(ctx.state, 'hello\nabc')), []);
  },

  'nothing is hidden when turned off'() {
    const ctx = setup('hello\n', { enabled: false });
    assert.deepEqual(hidden(ctx, external(ctx.state, 'hello\n' + X50)), []);
  },

  'advancing uncovers from the top, then finishes'() {
    const ctx = setup('hello\n');
    let state = external(ctx.state, 'hello\n' + X50);
    state = state.update({ effects: advanceEffect.of(10) }).state;
    assert.deepEqual(hidden(ctx, state), [{ from: 16, to: 56 }]);
    state = state.update({ effects: advanceEffect.of(1000) }).state;
    assert.deepEqual(hidden(ctx, state), []);
  },

  'show-all clears everything'() {
    const ctx = setup('hello\n');
    let state = external(ctx.state, 'hello\n' + X50);
    state = state.update({ effects: revealAllEffect.of(null) }).state;
    assert.deepEqual(hidden(ctx, state), []);
  },

  'a second external edit keeps the pending text hidden'() {
    const ctx = setup('hello\n');
    let state = external(ctx.state, 'hello\n' + X50);
    state = state.update({ effects: advanceEffect.of(10) }).state;
    state = external(state, 'hello\n' + X50 + 'y'.repeat(30));
    assert.deepEqual(hidden(ctx, state), [{ from: 16, to: 86 }]);
  },

  'typing above hidden text shifts it'() {
    const ctx = setup('hello\n');
    let state = external(ctx.state, 'hello\n' + X50);
    state = state.update({ changes: { from: 0, insert: 'ab' }, userEvent: 'input.type' }).state;
    assert.deepEqual(hidden(ctx, state), [{ from: 8, to: 58 }]);
  },

  'never stops in the middle of an emoji'() {
    const ctx = setup('');
    let state = external(ctx.state, '\u{1F600}'.repeat(20));
    state = state.update({ effects: advanceEffect.of(3) }).state;
    assert.deepEqual(hidden(ctx, state), [{ from: 4, to: 40 }]);
  },

  'opening a note shows it at once by default'() {
    const ctx = setup(X50);
    assert.deepEqual(hidden(ctx, ctx.state), []);
  },

  'opening a note hides all of it when that is turned on'() {
    const ctx = setup(X50, { revealOnOpen: true });
    assert.deepEqual(hidden(ctx, ctx.state), [{ from: 0, to: 50 }]);
    assert.equal(ctx.state.field(ctx.reveal.field).opening, true);
  },

  'opening is not animated for short notes, when off, or in table cells and embeds'() {
    assert.deepEqual(hiddenAtOpen(setup('short', { revealOnOpen: true })), []);
    assert.deepEqual(hiddenAtOpen(setup('', { revealOnOpen: true, minChars: 0 })), []);
    assert.deepEqual(hiddenAtOpen(setup(X50, { revealOnOpen: true, enabled: false })), []);
    assert.deepEqual(hiddenAtOpen(setup(X50, { revealOnOpen: true }, { note: false })), []);
  },

  'an outside change while a note is opening switches to the other speed'() {
    const ctx = setup(X50, { revealOnOpen: true });
    const state = external(ctx.state, X50 + '\n' + 'y'.repeat(30));
    assert.deepEqual(hidden(ctx, state), [{ from: 0, to: 81 }]);
    assert.equal(state.field(ctx.reveal.field).opening, false);
  },

  async 'in an editor: opening uses its own speed'() {
    const ctx = setup('x'.repeat(400), { revealOnOpen: true, charsPerSecond: 5, openCharsPerSecond: 3000 });
    await withView(ctx, async (view) => {
      assert.ok(!view.contentDOM.textContent.includes('xxxxx'), 'note should start hidden');
      await revealed(ctx, view);
    });
  },

  async 'in an editor: outside changes do not use the opening speed'() {
    const ctx = setup('', { charsPerSecond: 5, openCharsPerSecond: 3000 });
    await withView(ctx, async (view) => {
      view.dispatch(externalSpec(view.state, 'x'.repeat(400)));
      await sleep(250);
      assert.equal(hidden(ctx, view.state).length, 1);
    });
  },

  async 'in an editor: a block drawn in place of its text is skipped, not walked through'() {
    // Stand-ins for what Obsidian draws as one block (a table, an embed):
    // 10 plain characters, a 290-character block, then 100 plain characters.
    const block = (from, to) => Decoration.set([Decoration.replace({}).range(from, to)]);
    for (const blockExtension of [
      EditorView.decorations.of(block(10, 300)),
      EditorView.decorations.of(() => block(10, 300)),
    ]) {
      const ctx = setup('x'.repeat(400), { revealOnOpen: true, openCharsPerSecond: 200 }, { extensions: blockExtension });
      // Walking through the block would take 2 seconds; skipping it, about 0.55.
      await withView(ctx, (view) => revealed(ctx, view, 1200));
    }
  },

  async 'in an editor: text is hidden, then appears over time'() {
    const ctx = setup('hello\n', { charsPerSecond: 500 });
    await withView(ctx, async (view) => {
      view.dispatch(externalSpec(view.state, 'hello\n' + X50));
      assert.ok(!view.contentDOM.textContent.includes('xxxxx'), 'new text should start hidden');
      await revealed(ctx, view);
      assert.ok(view.contentDOM.textContent.includes(X50), 'new text should be fully visible');
    });
  },

  async 'in an editor: speed changes apply mid-animation'() {
    const ctx = setup('', { charsPerSecond: 20 });
    await withView(ctx, async (view) => {
      view.dispatch(externalSpec(view.state, 'x'.repeat(400)));
      await sleep(250);
      assert.equal(hidden(ctx, view.state).length, 1, 'slow speed should not have finished');
      ctx.settings.charsPerSecond = 3000;
      await revealed(ctx, view);
    });
  },

  async 'in an editor: Enter, Escape and Space skip at once and are not typed'() {
    for (const key of ['Enter', 'Escape', ' ']) {
      const ctx = setup('', { charsPerSecond: 20 });
      await withView(ctx, (view) => {
        view.dispatch(externalSpec(view.state, 'x'.repeat(5000)));
        const press = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        view.contentDOM.dispatchEvent(press);
        assert.deepEqual(hidden(ctx, view.state), [], `"${key}" should skip`);
        assert.ok(press.defaultPrevented, `"${key}" should be consumed`);
        assert.equal(view.state.doc.length, 5000, 'nothing should be typed');
      });
    }
  },

  async 'in an editor: each skip key has its own switch'() {
    for (const [key, setting] of [['Enter', 'skipOnEnter'], ['Escape', 'skipOnEscape'], [' ', 'skipOnSpace']]) {
      const ctx = setup('', { charsPerSecond: 20, [setting]: false });
      await withView(ctx, (view) => {
        view.dispatch(externalSpec(view.state, 'x'.repeat(5000)));
        const press = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        view.contentDOM.dispatchEvent(press);
        assert.equal(hidden(ctx, view.state).length, 1, `"${key}" is switched off`);
        assert.ok(!press.defaultPrevented);
        // The other keys still work.
        const other = key === 'Enter' ? 'Escape' : 'Enter';
        view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: other, bubbles: true, cancelable: true }));
        assert.deepEqual(hidden(ctx, view.state), []);
      });
    }
  },

  async 'in an editor: other keys, clicks and skip keys with a modifier do not skip'() {
    const ctx = setup('', { charsPerSecond: 20 });
    await withView(ctx, (view) => {
      view.dispatch(externalSpec(view.state, 'x'.repeat(5000)));
      for (const init of [{ key: 'a' }, { key: 'Tab' }, { key: 'Enter', ctrlKey: true }, { key: ' ', shiftKey: true }]) {
        view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true }));
      }
      view.contentDOM.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      assert.equal(hidden(ctx, view.state).length, 1);
    });
  },

  async 'in an editor: skip keys are left alone when nothing is hidden'() {
    const ctx = setup('hello');
    await withView(ctx, (view) => {
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      view.contentDOM.dispatchEvent(enter);
      assert.ok(!enter.defaultPrevented, 'Enter should pass through when nothing is hidden');
    });
  },

  async 'in an editor: reports when revealing starts and stops (for the skip button)'() {
    const events = [];
    const ctx = setup('', { charsPerSecond: 20 }, { onRevealing: (view, revealing) => events.push(revealing) });
    let editor;
    await withView(ctx, (view) => {
      editor = view;
      assert.deepEqual(events, []);
      view.dispatch(externalSpec(view.state, 'x'.repeat(5000)));
      assert.deepEqual(events, [true]);
      view.dispatch({ effects: revealAllEffect.of(null) });
      assert.deepEqual(events, [true, false]);
      view.dispatch(externalSpec(view.state, 'y'.repeat(5000)));
      assert.deepEqual(events, [true, false, true]);
    });
    assert.deepEqual(events, [true, false, true, false], 'closing the editor ends the reveal');
    assert.ok(editor);
  },
};

(async () => {
  let failed = 0;
  for (const [name, fn] of Object.entries(tests)) {
    try {
      await fn();
      console.log(`ok    ${name}`);
    } catch (error) {
      failed++;
      console.log(`FAIL  ${name}\n      ${String(error && error.stack ? error.stack : error).split('\n').slice(0, 6).join('\n      ')}`);
    }
  }
  console.log(failed ? `\n${failed} of ${Object.keys(tests).length} failed` : `\nall ${Object.keys(tests).length} passed`);
  process.exit(failed ? 1 : 0);
})();
