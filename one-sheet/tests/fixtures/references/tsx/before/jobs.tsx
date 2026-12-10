class Worker {
  done: () => void;
  constructor(done: () => void) { this.done = done; }
  run() { this.done(); }
}
class Job {
  worker: Worker;
  constructor() { this.worker = new Worker(this.complete.bind(this)); }
  complete() {}
  run() { this.worker.run(); }
}
export function Status() { return <span>Queued</span>; }
