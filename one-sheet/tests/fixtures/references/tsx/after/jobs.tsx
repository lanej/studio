class Worker {
  done: () => void;
  constructor(done: () => void) { this.done = done; }
  run() { this.done(); }
}
class Job {
  worker: Worker;
  constructor() { this.worker = new Worker(this.finish.bind(this)); }
  finish() {}
  run() { this.worker.run(); }
}
export function Status() { return <span>Queued</span>; }
