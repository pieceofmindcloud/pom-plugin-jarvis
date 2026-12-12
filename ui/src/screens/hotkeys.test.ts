import { test } from "node:test";
import assert from "node:assert/strict";
import { shortcutOf } from "./hotkeys";

const key = (over: Partial<KeyboardEvent>) =>
  ({ key: "", code: "", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...over }) as KeyboardEvent;

test("Ctrl+J listens and Esc stops", () => {
  assert.equal(shortcutOf(key({ key: "j", code: "KeyJ", ctrlKey: true })), "listen");
  // a keyboard layout that moves the letter still has it under the key's name
  assert.equal(shortcutOf(key({ key: "j", code: "KeyQ", ctrlKey: true })), "listen");
  assert.equal(shortcutOf(key({ key: "Escape", code: "Escape" })), "cancel");
});

test("other presses are left to the page", () => {
  assert.equal(shortcutOf(key({ key: "j", code: "KeyJ" })), null);
  assert.equal(shortcutOf(key({ key: "J", code: "KeyJ", ctrlKey: true, shiftKey: true })), null);
  assert.equal(shortcutOf(key({ key: "j", code: "KeyJ", ctrlKey: true, altKey: true })), null);
  assert.equal(shortcutOf(key({ key: "j", code: "KeyJ", metaKey: true })), null);
  assert.equal(shortcutOf(key({ key: "Escape", code: "Escape", ctrlKey: true })), null);
});
