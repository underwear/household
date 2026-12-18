"""Read a regular outbox file through descriptors; never resolve guest links on the host.
A refusal is an exit code (see REFUSALS in pet-outbox.ts), never text: the caller words it."""
import os, sys, json, stat

class Refused(Exception):
    def __init__(self, code): self.code = code

DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW

def read(q):
    parts = q['path'].split('/')
    if any(part in ('', '.', '..') or '\0' in part for part in parts):
        raise Refused(10)
    fd = os.open('/', DIR)
    try:
        for part in [p for p in q['home'].split('/') if p] + ['.household', 'outbox'] + parts[:-1]:
            if part in ('.', '..'): raise Refused(10)
            child = os.open(part, DIR, dir_fd=fd)
            os.close(fd); fd = child
        file = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        try:
            before = os.fstat(file)
            if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
                raise Refused(11)
            if before.st_size > q['maxBytes']:
                raise Refused(12)
            with os.fdopen(file, 'rb', closefd=False) as source:
                data = source.read(q['maxBytes'] + 1)
            if len(data) > q['maxBytes']:
                raise Refused(12)
            after = os.fstat(file)
            if (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_size, after.st_mtime_ns, after.st_ctime_ns):
                raise Refused(13)
            return data
        finally: os.close(file)
    finally: os.close(fd)

try:
    sys.stdout.buffer.write(read(json.loads(sys.argv[1])))
except Refused as refused:
    sys.exit(refused.code)
except OSError:
    sys.exit(14)
