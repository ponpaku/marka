function createDeferred() {
  let resolve;
  const promise = new Promise((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

function createLane() {
  let tail = Promise.resolve();
  return (task) => {
    const run = tail.catch(() => {}).then(task);
    tail = run.catch(() => {});
    return run;
  };
}

function defaultShouldRun() {
  return true;
}

function safeShouldRun(shouldRun) {
  try {
    return shouldRun();
  } catch {
    return false;
  }
}

function createFlow(shouldRun = defaultShouldRun) {
  let active = true;
  let continuationPending = false;
  return {
    cancel() {
      active = false;
      continuationPending = false;
    },
    shouldRun() {
      return active && safeShouldRun(shouldRun);
    },
    reserveContinuation() {
      if (!this.shouldRun()) return;
      continuationPending = true;
    },
    consumeContinuation() {
      if (!continuationPending || !this.shouldRun()) return false;
      continuationPending = false;
      return true;
    },
    hasContinuation() {
      return continuationPending && this.shouldRun();
    },
  };
}

const enqueueBlockingPrompt = createLane();
const enqueueNormalPrompt = createLane();
const enqueuePicker = createLane();
const enqueueContinuationPicker = createLane();

const waiting = {
  continuation: [],
  blocking: [],
  normal: [],
  picker: [],
};

let activeRequest = null;
let pickerJumpConsumed = false;
let dispatchScheduled = false;
let delayedDispatchTimer = 0;

function pushWaiting(request) {
  waiting[request.bucket].push(request);
}

function removeNextFresh(bucket) {
  const queue = waiting[bucket];
  while (queue.length > 0) {
    const request = queue.shift();
    if (safeShouldRun(request.shouldRun)) {
      return request;
    }
    request.deferred.resolve(false);
  }
  return null;
}

function pickNextRequest() {
  const continuation = removeNextFresh("continuation");
  if (continuation) {
    return continuation;
  }

  const blocking = removeNextFresh("blocking");
  if (blocking) {
    pickerJumpConsumed = false;
    return blocking;
  }

  const hasWaitingNormal = waiting.normal.some((request) => safeShouldRun(request.shouldRun));
  if (hasWaitingNormal && !pickerJumpConsumed) {
    const preferredPicker = removeNextFresh("picker");
    if (preferredPicker) {
      pickerJumpConsumed = true;
      return preferredPicker;
    }
  }

  const normal = removeNextFresh("normal");
  if (normal) {
    pickerJumpConsumed = false;
    return normal;
  }

  const picker = removeNextFresh("picker");
  if (picker) {
    return picker;
  }

  return null;
}

function dispatchNext() {
  dispatchScheduled = false;
  if (activeRequest) return;
  const next = pickNextRequest();
  if (!next) return;
  activeRequest = next;
  next.deferred.resolve(true);
}

function releaseRequest(request) {
  if (activeRequest !== request) return;
  activeRequest = null;
  if (request.flow?.hasContinuation?.()) {
    if (!dispatchScheduled) {
      dispatchScheduled = true;
      delayedDispatchTimer = globalThis.setTimeout(() => {
        delayedDispatchTimer = 0;
        dispatchNext();
      }, 0);
    }
    return;
  }
  dispatchNext();
}

function waitForDisplaySlot(request) {
  pushWaiting(request);
  dispatchNext();
  return request.deferred.promise;
}

function createRequest(bucket, options = {}) {
  const shouldRun = typeof options.shouldRun === "function"
    ? options.shouldRun
    : defaultShouldRun;
  const flow = options.flow ?? null;
  return {
    bucket,
    deferred: createDeferred(),
    flow,
    shouldRun: () => safeShouldRun(shouldRun) && (!flow || flow.shouldRun()),
    skippedValue: options.skippedValue,
  };
}

async function runQueuedTask(task, laneEnqueue, bucket, options = {}) {
  const request = createRequest(bucket, options);
  return await laneEnqueue(async () => {
    if (!safeShouldRun(request.shouldRun)) {
      return request.skippedValue;
    }

    const granted = await waitForDisplaySlot(request);
    if (!granted) {
      return request.skippedValue;
    }

    try {
      if (!safeShouldRun(request.shouldRun)) {
        return request.skippedValue;
      }
      const result = await task();
      if (request.flow && typeof options.reserveContinuationOnResolve === "function") {
        if (options.reserveContinuationOnResolve(result)) {
          request.flow.reserveContinuation();
        }
      }
      return result;
    } finally {
      releaseRequest(request);
    }
  });
}

export function beginDialogFlow(options = {}) {
  return createFlow(options.shouldRun);
}

export function continueDialogFlow(flow) {
  flow?.reserveContinuation?.();
}

export function cancelDialogFlow(flow) {
  flow?.cancel?.();
}

export async function runDialogFlow(run, options = {}) {
  const flow = beginDialogFlow(options);
  try {
    return await run(flow);
  } finally {
    cancelDialogFlow(flow);
  }
}

export function queueBlockingDialog(task, options = {}) {
  return runQueuedTask(task, enqueueBlockingPrompt, "blocking", options);
}

export function queueDialog(task, options = {}) {
  return runQueuedTask(task, enqueueNormalPrompt, "normal", options);
}

export function queuePicker(task, options = {}) {
  const isContinuation = options.flow?.consumeContinuation?.() ?? false;
  const bucket = isContinuation ? "continuation" : "picker";
  const lane = isContinuation ? enqueueContinuationPicker : enqueuePicker;
  return runQueuedTask(task, lane, bucket, options);
}
