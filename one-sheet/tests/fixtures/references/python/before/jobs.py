class Worker:
    def __init__(self, done):
        self.done = done
    def run(self):
        self.done()
class Job:
    def __init__(self):
        self.worker = Worker(self.complete)
    def complete(self):
        pass
    def run(self):
        self.worker.run()
