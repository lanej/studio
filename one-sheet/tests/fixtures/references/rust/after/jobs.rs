struct Worker { done: fn() }
impl Worker {
    fn new(done: fn()) -> Self { Self { done } }
    fn run(&self) { (self.done)(); }
}
struct Job { worker: Worker }
impl Job {
    fn finish() {}
    fn new() -> Self { Self { worker: Worker::new(Self::finish) } }
    fn run(&self) { self.worker.run(); }
}
