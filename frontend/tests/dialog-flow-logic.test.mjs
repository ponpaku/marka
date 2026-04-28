import test from "node:test";
import assert from "node:assert/strict";
import {
  shouldRunInteractiveOpenFlow,
  shouldShowRestorePrompt,
  shouldShowExternalConflictPrompt,
} from "../src/dialog-flow-logic.js";

test("shouldRunInteractiveOpenFlow rejects stale or superseded interactive open flows", () => {
  assert.equal(shouldRunInteractiveOpenFlow({
    flowId: 4,
    latestInteractiveOpenFlowId: 4,
    activeFileSwitchCount: 0,
    queuedFileOpenCount: 0,
  }), true);

  assert.equal(shouldRunInteractiveOpenFlow({
    flowId: 4,
    latestInteractiveOpenFlowId: 5,
    activeFileSwitchCount: 0,
    queuedFileOpenCount: 0,
  }), false);

  assert.equal(shouldRunInteractiveOpenFlow({
    flowId: 4,
    latestInteractiveOpenFlowId: 4,
    activeFileSwitchCount: 1,
    queuedFileOpenCount: 0,
  }), false);

  assert.equal(shouldRunInteractiveOpenFlow({
    flowId: 4,
    latestInteractiveOpenFlowId: 4,
    activeFileSwitchCount: 0,
    queuedFileOpenCount: 1,
  }), false);
});

test("shouldShowRestorePrompt suppresses restore when startup file-open traffic is pending", () => {
  assert.equal(shouldShowRestorePrompt({ queuedFileOpenCount: 0 }), true);
  assert.equal(shouldShowRestorePrompt({ queuedFileOpenCount: 1 }), false);
});

test("shouldShowExternalConflictPrompt requires current dirty request state", () => {
  assert.equal(shouldShowExternalConflictPrompt({
    requestId: 7,
    latestExternalChangeRequestId: 7,
    activeFileSwitchCount: 0,
    filePath: "a.md",
    currentPath: "a.md",
    dirty: true,
  }), true);

  assert.equal(shouldShowExternalConflictPrompt({
    requestId: 7,
    latestExternalChangeRequestId: 8,
    activeFileSwitchCount: 0,
    filePath: "a.md",
    currentPath: "a.md",
    dirty: true,
  }), false);

  assert.equal(shouldShowExternalConflictPrompt({
    requestId: 7,
    latestExternalChangeRequestId: 7,
    activeFileSwitchCount: 1,
    filePath: "a.md",
    currentPath: "a.md",
    dirty: true,
  }), false);

  assert.equal(shouldShowExternalConflictPrompt({
    requestId: 7,
    latestExternalChangeRequestId: 7,
    activeFileSwitchCount: 0,
    filePath: "a.md",
    currentPath: "b.md",
    dirty: true,
  }), false);

  assert.equal(shouldShowExternalConflictPrompt({
    requestId: 7,
    latestExternalChangeRequestId: 7,
    activeFileSwitchCount: 0,
    filePath: "a.md",
    currentPath: "a.md",
    dirty: false,
  }), false);
});
