"""Progress-based deadline for interactive native clients, bounded even if stuck."""
import subprocess
import threading
import time


IDLE = 45 * 60
TOTAL = 6 * 3600


class Budget:
    def __init__(self, idle=IDLE, total=TOTAL):
        self.idle = idle
        self.last = time.monotonic()
        self.end = self.last + total

    def touch(self):
        self.last = time.monotonic()

    def live(self, active):
        now = time.monotonic()
        if now >= self.end:
            return False
        if now - self.last < self.idle:
            return True
        if not active():
            # The native stream can advance during process inspection.
            return time.monotonic() - self.last < self.idle
        self.touch()
        return self.last < self.end


class NativeTimer(threading.Thread):
    """Refresh on RPC progress. A quiet tool must still have a live child."""
    def __init__(self, child):
        super().__init__(daemon=True)
        self.budget = Budget()
        self.child = child
        self.done = threading.Event()
        self.commands = set()
        self.expired = False
        child._pdt_activity = self

    def touch(self, row):
        self.budget.touch()
        method = row.get('method')
        params = row.get('params') or {}
        if method in ('item/started','item/completed'):
            item = params.get('item') or {}
            if item.get('type') == 'commandExecution' and item.get('id'):
                if method == 'item/started':
                    self.commands.add(item['id'])
                else:
                    self.commands.discard(item['id'])
        if method == 'session/update':
            update = params.get('update') or {}
            key = update.get('toolCallId')
            if key and update.get('sessionUpdate') in ('tool_call','tool_call_update'):
                if update.get('status') in ('completed','failed','cancelled'):
                    self.commands.discard(key)
                elif update.get('kind') == 'execute' or update.get('name') in ('run_command','execute_command'):
                    self.commands.add(key)

    def active(self):
        if not self.commands or self.child.poll() is not None:
            return False
        # Never inspect command arguments, credentials or unrelated processes.
        try:
            return subprocess.run(['/usr/bin/pgrep','-P',str(self.child.pid)],
                                  stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                                  timeout=3).returncode == 0
        except (OSError,subprocess.SubprocessError):
            # A broken process probe is not evidence that a build stopped.
            return True

    def run(self):
        while not self.done.wait(5):
            if not self.budget.live(self.active):
                if not self.done.is_set() and self.child.poll() is None:
                    self.expired = True
                    self.child.kill()
                return

    def cancel(self):
        self.done.set()
        if self.expired:
            raise TimeoutError('native_activity_timeout')
