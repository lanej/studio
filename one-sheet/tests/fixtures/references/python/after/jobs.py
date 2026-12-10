class Worker:
    def __init__(self, done):
        self.done = done
    def run(self):
        self.done()
class Job:
    def __init__(self):
        self.worker = Worker(self.finish)
    def finish(self):
        pass
    def run(self):
        self.worker.run()
