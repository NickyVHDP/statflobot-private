'use strict';

// One private stream per opted-in worker. Never block interactions or fall
// back to stdout/stderr if the reader cannot keep up.
let stream;
let blocked = false;
let latest = null;
let finishing;

function write(event) {
  if (finishing || stream.destroyed || stream.errored) return;
  const line = JSON.stringify(event);
  if (Buffer.byteLength(line) >= 256 * 1024) return;
  // Keep only the newest pending frame under backpressure. The dashboard
  // counts skipped frames by looking at gaps in the step numbers.
  if (blocked) latest = line + '\n';
  else blocked = !stream.write(line + '\n');
}

function pipeWriter() {
  if (!stream) {
    // Wrap the inherited local stdio pipe, not a network connection. Unlike
    // fs.write(), a stalled reader cannot strand an I/O thread during exit.
    stream = new (require('node:net').Socket)({ fd: 3, readable: false, writable: true });
    stream.on('error', () => { latest = null; }); // closed reader: optional capture only
    stream.on('drain', () => {
      const line = latest;
      latest = null;
      blocked = !!line && !finishing && !stream.write(line);
    });
  }
  return write;
}

// process.exit() otherwise drops outstanding async writes. Only called once
// the browser is closed, never while the bot is interacting with the page.
function drain() {
  if (finishing) return finishing;
  if (!stream || stream.destroyed || stream.errored) return;
  finishing = new Promise(resolve => {
    const timeout = setTimeout(() => { stream.destroy(); resolve(); }, 200);
    const done = () => { clearTimeout(timeout); resolve(); };
    const line = latest;
    latest = null;
    try { stream.end(line, done); } catch { done(); }
  });
  return finishing;
}

module.exports = { pipeWriter, drain };
