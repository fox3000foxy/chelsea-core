'use strict';

/**
 * Worker entry for the asynchronous `Chelsea` API. Runs the addon on this
 * thread (never the caller's event loop) and owns the single native
 * handle; messages are handled one at a time, so native calls are
 * serialized per handle. Errors are transferred as { message, code },
 * where `code` is the numeric CHELSEA_ERR_* value when the addon
 * provided one.
 */

const { parentPort, workerData } = require('node:worker_threads');

let addon = null;
let handle = null;
let loadError = null;
try {
  addon = require(workerData.addon); // eslint-disable-line global-require
} catch (e) {
  loadError = e;
}

parentPort.on('message', ({ id, op, args }) => {
  try {
    if (loadError) throw loadError;
    let result;
    if (op === 'create') {
      handle = addon.create(...args);
    } else {
      if (!handle) {
        const err = new Error('Closed engine');
        err.code = -2; // CHELSEA_ERR_INVALID_STATE
        throw err;
      }
      result = addon[op](handle, ...args);
      if (op === 'close') handle = null;
    }
    parentPort.postMessage({ id, result });
  } catch (e) {
    parentPort.postMessage({
      id,
      error: {
        message: e && e.message ? e.message : String(e),
        code: e && typeof e.code === 'number' ? e.code : -5, // CHELSEA_ERR_INTERNAL
      },
    });
  }
});
