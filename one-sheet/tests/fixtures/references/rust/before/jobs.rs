struct Worker { done: fn() }
impl Worker {
    fn new(done: fn()) -> Self { Self { done } }
    fn run(&self) { (self.done)(); }
}
struct Job { worker: Worker }
impl Job {
    fn complete() {}
    fn new() -> Self { Self { worker: Worker::new(Self::complete) } }
    fn run(&self) { self.worker.run(); }
}
