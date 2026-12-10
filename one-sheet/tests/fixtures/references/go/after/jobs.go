package jobs
type Worker struct { done func() }
func NewWorker(done func()) Worker { return Worker{done: done} }
func (w *Worker) Run() { w.done() }
type Job struct { worker Worker }
func (j *Job) Finish() {}
func (j *Job) Run() { j.worker = NewWorker(j.Finish); j.worker.Run() }
