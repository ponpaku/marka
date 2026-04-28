import test from "node:test";
import assert from "node:assert/strict";
import {
  findListContext,
  findParentListItem,
  findPreviousOrderedNumberAtIndent,
  getTableCellRanges,
  isEmptyTableRow,
  normalizeListIndentWidth,
  parseListLine,
  resolveTableTabTarget,
  shouldCoalesceNativeEdit,
  toggleListLinesAtIndent,
} from "../src/editor-logic.js";
import {
  normalizeReplaceSelection,
  shouldPreserveScrollOnReplace,
} from "../src/editor-adapter.js";

test("findListContext resolves <br> continuation list marker", () => {
  const value = "- parent\n    - child<br>\ncontinued";
  const match = findListContext(value, value.length);
  assert.ok(match);
  assert.equal(match[1], "    ");
  assert.equal(match[2], "-");
});

test("findListContext does not treat normal line as continuation", () => {
  const value = "- parent\nnormal line";
  const match = findListContext(value, value.length);
  assert.equal(match, null);
});

test("findParentListItem keeps parent lookup within current block", () => {
  const value = "- parent\n    note\n    - ";
  const match = findParentListItem(value, value.length, 4);
  assert.ok(match);
  assert.equal(match[0], "- ");
});

test("findParentListItem stops at blank line boundary", () => {
  const value = "- parent\n\n    - ";
  const match = findParentListItem(value, value.length, 4);
  assert.equal(match, null);
});

test("ordered numbering restarts when parent context changed", () => {
  const lines = [
    "- root",
    "    - child-a",
    "        1. one",
    "        2. two",
    "    - child-b",
    "        - move-target",
  ];
  const prev = findPreviousOrderedNumberAtIndent(lines, 5, 8, 5, 6);
  assert.equal(prev, null);
});

test("ordered numbering continues within same parent context", () => {
  const lines = [
    "- root",
    "    - child-a",
    "        1. one",
    "        2. two",
    "        - move-target",
  ];
  const prev = findPreviousOrderedNumberAtIndent(lines, 4, 8, 4, 5);
  assert.equal(prev, 2);
});

test("table helpers detect cell ranges and empty rows", () => {
  const ranges = getTableCellRanges("| a | b |");
  assert.equal(ranges.length, 2);
  assert.deepEqual(ranges[0], { start: 1, end: 4 });
  assert.deepEqual(ranges[1], { start: 5, end: 8 });
  assert.equal(isEmptyTableRow("|   |   |"), true);
  assert.equal(isEmptyTableRow("| a |   |"), false);
});

test("list helpers parse marker and normalize indent", () => {
  const parsed = parseListLine("\t- [x] task");
  assert.ok(parsed);
  assert.equal(parsed.type, "task");
  assert.equal(parsed.checked, true);
  assert.equal(normalizeListIndentWidth("\t "), 4);
});

test("native coalescing applies only to matching input type within window", () => {
  const group = { inputType: "insertText", lastAt: 1000 };
  assert.equal(shouldCoalesceNativeEdit(group, "insertText", 300), true);
  assert.equal(shouldCoalesceNativeEdit(group, "deleteContentBackward", 300), false);
  assert.equal(shouldCoalesceNativeEdit(group, "insertFromPaste", 300), false);
  assert.equal(shouldCoalesceNativeEdit({ inputType: "insertCompositionText" }, "insertCompositionText", 300), true);
  assert.equal(shouldCoalesceNativeEdit({ inputType: "unknown" }, "unknown", 300), true);
  assert.equal(shouldCoalesceNativeEdit(group, "insertText", 900), false);
});

test("table tab target resolves row/cell movement and edge behavior", () => {
  const rows = [3, 3];
  assert.deepEqual(resolveTableTabTarget(rows, 0, 0, false), { rowIndex: 0, cellIndex: 1 });
  assert.deepEqual(resolveTableTabTarget(rows, 0, 2, false), { rowIndex: 1, cellIndex: 0 });
  assert.deepEqual(resolveTableTabTarget(rows, 1, 0, true), { rowIndex: 0, cellIndex: 2 });
  assert.deepEqual(resolveTableTabTarget(rows, 0, 0, true), { rowIndex: 0, cellIndex: 0 });
  assert.deepEqual(resolveTableTabTarget(rows, 1, 2, false), { rowIndex: 1, cellIndex: 2 });
});

test("toggleListLinesAtIndent converts ordered list to bullet list", () => {
  const result = toggleListLinesAtIndent(["1. a", "2. b"], 0);
  assert.ok(result);
  assert.equal(result.toOrdered, false);
  assert.deepEqual(result.lines, ["- a", "- b"]);
});

test("toggleListLinesAtIndent converts bullet list to ordered with nested numbering", () => {
  const result = toggleListLinesAtIndent(["- a", "    - b", "    - c", "- d"], 0);
  assert.ok(result);
  assert.equal(result.toOrdered, true);
  assert.deepEqual(result.lines, ["1. a", "    - b", "    - c", "2. d"]);
});

test("toggleListLinesAtIndent affects only target nesting level", () => {
  const result = toggleListLinesAtIndent(["1. a", "    1. b", "2. c"], 0);
  assert.ok(result);
  assert.deepEqual(result.lines, ["- a", "    1. b", "- c"]);
});

test("normalizeReplaceSelection clamps stale positions into the next document", () => {
  assert.deepEqual(
    normalizeReplaceSelection({ anchor: 3338, head: 3338 }, 0, 3338),
    { anchor: 0, head: 0 },
  );
  assert.deepEqual(
    normalizeReplaceSelection(undefined, 4, 12),
    { anchor: 4, head: 4 },
  );
});

test("shouldPreserveScrollOnReplace disables scroll snapshots for empty documents", () => {
  assert.equal(shouldPreserveScrollOnReplace(3338, 0), false);
  assert.equal(shouldPreserveScrollOnReplace(0, 2586), false);
  assert.equal(shouldPreserveScrollOnReplace(3338, 2586), true);
});
