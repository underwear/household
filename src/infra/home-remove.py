"""Household's removal of deleted bots' homes set aside in <homes>/.deleting: descriptor-relative, never through a link,
never by a path longer than one name, whatever the bot made of its tree (depth, locked folders)."""
import os, sys, json, stat, secrets, re

DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
ASIDE = '.deleting'
NAME = re.compile(r'[A-Za-z0-9_][A-Za-z0-9_.-]{0,120}')

def directory(path):
    """An existing host directory, by its real path, opened one component at a time, following no link."""
    fd = os.open('/', DIR)
    try:
        for part in path.split('/'):
            if not part: continue
            if part in ('.', '..'): raise ValueError('unsafe')
            child = os.open(part, DIR, dir_fd=fd)
            os.close(fd); fd = child
        return fd
    except:
        os.close(fd); raise

def aside(root_fd, root, mounts):
    """<homes>/.deleting: a real directory of the homes' own file system, and no mount point itself (by the host's mount
    table: a bind mount keeps the device), or nothing is removed (None: there is none). Checked before any entry is read."""
    if os.path.join(root, ASIDE) in mounts: raise ValueError('unsafe')
    try: fd = os.open(ASIDE, DIR, dir_fd=root_fd)
    except FileNotFoundError: return None
    except OSError: raise ValueError('unsafe')
    if os.fstat(fd).st_dev != os.fstat(root_fd).st_dev:
        os.close(fd); raise ValueError('unsafe')
    return fd

def writable(name, parent):
    """Owner-only access to a directory the bot may have locked, without following a link."""
    try: os.chmod(name, 0o700, dir_fd=parent, follow_symlinks=False)
    except NotImplementedError: os.chmod(name, 0o700, dir_fd=parent)

class MountPoint(Exception):
    """A folder of another file system inside what is to be removed: nothing of it is touched."""

def same_device(name, parent):
    """Stat `name` in `parent` (never following a link), refusing one on another device than `parent`: a mount point."""
    info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if stat.S_ISDIR(info.st_mode) and info.st_dev != os.fstat(parent).st_dev: raise MountPoint()
    return info

def mounted_inside(root, name, mounts):
    """Whether a mount point of the host (from its mount table) is the entry or lies inside it: a bind or nullfs mount
    can be on the same device as its parent, so the device check alone does not see it."""
    target = os.path.join(root, ASIDE, name)
    return any(point == target or point.startswith(target + '/') for point in mounts)

def remove(top, name):
    """Removes entry `name` of directory `top` and all in it. Every directory met is first moved up into `top` (one
    name, one rename), so no descriptor chain or path grows with the tree's depth. A directory on another device than
    its parent (a mount point) is never entered, changed or emptied: the removal stops there, and says so."""
    info = same_device(name, top)
    if not stat.S_ISDIR(info.st_mode):
        os.unlink(name, dir_fd=top); return
    work = [name]
    while work:
        current = work.pop()
        writable(current, top)
        fd = os.open(current, DIR, dir_fd=top)
        try:
            for entry in os.listdir(fd):
                if stat.S_ISDIR(same_device(entry, fd).st_mode):
                    writable(entry, fd)
                    moved = f'{name}.{secrets.token_hex(8)}'
                    os.rename(entry, moved, src_dir_fd=fd, dst_dir_fd=top)
                    work.append(moved)
                else:
                    os.unlink(entry, dir_fd=fd)
        finally:
            os.close(fd)
        os.rmdir(current, dir_fd=top)

def main():
    q = json.loads(sys.argv[1])
    root = directory(q['root'])
    try:
        fd = aside(root, q['root'], q.get('mounts', []))
        if fd is None: return {'removed': [], 'left': [], 'absent': list(q['names'])}
        try:
            # Only what Household recorded it set aside to delete (`names`), with what removing one left of it before
            # (`<name>.<hex>`); anything else there is left, and said.
            listed, keep = q['names'], q.get('keep', [])
            if not all(NAME.fullmatch(name) for name in listed + keep): raise ValueError('unsafe')
            owner = lambda entry: next((name for name in listed if entry == name or entry.startswith(name + '.')), None)
            kept = lambda entry: any(entry == name or entry.startswith(name + '.') for name in keep)
            removed, left, failed = [], [], set()
            for entry in sorted(os.listdir(fd)):
                name = owner(entry)
                if name is None and kept(entry): continue  # recorded, not to remove yet (its move not recorded as done)
                if name is None:
                    left.append({'name': entry, 'error': 'not recorded as one Household set aside to delete: it is not removed'}); continue
                try:
                    if mounted_inside(q['root'], entry, q.get('mounts', [])): raise MountPoint()
                    remove(fd, entry)
                except MountPoint: failed.add(name); left.append({'name': entry, 'error': 'a mount point is inside it: unmount it, then it is removed'})
                except OSError as error: failed.add(name); left.append({'name': entry, 'error': os.strerror(error.errno) if error.errno else 'failed'})
                else:
                    if entry == name: removed.append(name)
            present = {owner(entry) for entry in os.listdir(fd)}
            return {'removed': [name for name in removed if name not in failed], 'left': left, 'absent': [name for name in listed if name not in present and name not in removed]}
        finally:
            os.close(fd)
    finally:
        os.close(root)

try: print(json.dumps(main()))
except ValueError: print(json.dumps({'error': 'unsafe'}))
except OSError as error: print(json.dumps({'error': os.strerror(error.errno) if error.errno else 'failed'}))
