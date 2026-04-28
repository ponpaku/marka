import test from "node:test";
import assert from "node:assert/strict";
import {
  queueBlockingDialog,
  queueDialog,
  queuePicker,
  runDialogFlow,
} from "../src/dialog-queue.js";

function nextTick() {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

test("queueDialog serializes normal prompt tasks", async () => {
  const events = [];
  let releaseFirst;
  const firstDone = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const first = queueDialog(async () => {
    events.push("first-start");
    await firstDone;
    events.push("first-end");
  });
  const second = queueDialog(async () => {
    events.push("second-start");
  });

  await nextTick();
  assert.deepEqual(events, ["first-start"]);
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(events, ["first-start", "first-end", "second-start"]);
});

test("picker can jump ahead of queued normal prompt backlog after active prompt closes", async () => {
  const events = [];
  let releaseBlocking;
  const blockingDone = new Promise((resolve) => {
    releaseBlocking = resolve;
  });

  const blocking = queueBlockingDialog(async () => {
    events.push("blocking-start");
    await blockingDone;
    events.push("blocking-end");
  });
  const normal = queueDialog(async () => {
    events.push("normal-start");
  });
  const picker = queuePicker(async () => {
    events.push("picker-start");
  });

  await nextTick();
  assert.deepEqual(events, ["blocking-start"]);

  releaseBlocking();
  await Promise.all([blocking, picker, normal]);
  assert.deepEqual(events, [
    "blocking-start",
    "blocking-end",
    "picker-start",
    "normal-start",
  ]);
});

test("blocking prompt outranks waiting picker once the display slot is free", async () => {
  const events = [];
  let releaseNormal;
  const normalDone = new Promise((resolve) => {
    releaseNormal = resolve;
  });

  const activeNormal = queueDialog(async () => {
    events.push("normal-active-start");
    await normalDone;
    events.push("normal-active-end");
  });
  const picker = queuePicker(async () => {
    events.push("picker-start");
  });
  const blocking = queueBlockingDialog(async () => {
    events.push("blocking-start");
  });

  await nextTick();
  assert.deepEqual(events, ["normal-active-start"]);

  releaseNormal();
  await Promise.all([activeNormal, blocking, picker]);
  assert.deepEqual(events, [
    "normal-active-start",
    "normal-active-end",
    "blocking-start",
    "picker-start",
  ]);
});

test("queued blocking prompt skips without showing when it becomes stale", async () => {
  const events = [];
  let releaseNormal;
  let shouldShow = true;
  const normalDone = new Promise((resolve) => {
    releaseNormal = resolve;
  });

  const activeNormal = queueDialog(async () => {
    events.push("normal-start");
    await normalDone;
    events.push("normal-end");
  });
  const stalePrompt = queueBlockingDialog(async () => {
    events.push("blocking-start");
    return "shown";
  }, {
    shouldRun: () => shouldShow,
    skippedValue: "skipped",
  });

  await nextTick();
  shouldShow = false;
  releaseNormal();

  const [staleResult] = await Promise.all([stalePrompt, activeNormal]);
  assert.equal(staleResult, "skipped");
  assert.deepEqual(events, ["normal-start", "normal-end"]);
});

test("normal prompts are not starved by repeated picker arrivals", async () => {
  const events = [];
  let releaseBlocking;
  const blockingDone = new Promise((resolve) => {
    releaseBlocking = resolve;
  });

  const blocking = queueBlockingDialog(async () => {
    events.push("blocking-start");
    await blockingDone;
    events.push("blocking-end");
  });
  const normal = queueDialog(async () => {
    events.push("normal-start");
  });
  const pickerA = queuePicker(async () => {
    events.push("picker-a-start");
  });
  const pickerB = queuePicker(async () => {
    events.push("picker-b-start");
  });

  await nextTick();
  releaseBlocking();
  await Promise.all([blocking, normal, pickerA, pickerB]);
  assert.deepEqual(events, [
    "blocking-start",
    "blocking-end",
    "picker-a-start",
    "normal-start",
    "picker-b-start",
  ]);
});

test("flow continuation preserves prompt-then-picker order", async () => {
  const events = [];
  let releaseNormal;
  const normalDone = new Promise((resolve) => {
    releaseNormal = resolve;
  });

  const activeNormal = queueDialog(async () => {
    events.push("normal-active-start");
    await normalDone;
    events.push("normal-active-end");
  });
  const oldPicker = queuePicker(async () => {
    events.push("old-picker-start");
  });

  const flowWork = runDialogFlow(async (flow) => {
    const confirmed = await queueBlockingDialog(async () => {
      events.push("flow-prompt-start");
      return true;
    }, {
      flow,
      reserveContinuationOnResolve: (result) => result === true,
    });
    assert.equal(confirmed, true);
    await queuePicker(async () => {
      events.push("flow-picker-start");
    }, { flow });
  });

  await nextTick();
  releaseNormal();
  await Promise.all([activeNormal, oldPicker, flowWork]);
  assert.deepEqual(events, [
    "normal-active-start",
    "normal-active-end",
    "flow-prompt-start",
    "flow-picker-start",
    "old-picker-start",
  ]);
});
