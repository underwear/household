import { microsandboxMountTag } from "./microsandbox-paths";

/** Where Household mounts a bot's Docker disk in its VM. */
export const GUEST_DOCKER = "/var/lib/docker";

/**
 * Fixed read-only probe, no installed daemon and no model turn. Never reads processes/env/credentials. A guest
 * service's health is whether its socket takes a connection (none is sent anything); null where the image has none.
 *
 * A mount is read only through a descriptor opened on its path: the mount ID the kernel gives that descriptor
 * (/proc/self/fdinfo `mnt_id`) picks its mountinfo row, which must be mounted at exactly that path and be what is
 * expected, and `fstatvfs` reads that same descriptor. Nothing mounted over it, before or after, can stand in.
 * - The home (arguments: its path and the virtio-fs tag msb mounted it with, from msb's record on the host): only msb's
 *   estimate of the allowance left (`statvfs` shows it as a size; the home's real size is measured on the host), and
 *   only from a `virtiofs` mount of that tag. No tag, no allowance. Its first `statvfs` makes msb count the home,
 *   which can be slow: it runs beside the rest, given `HOME_STATFS_SECONDS`, and is unknown past that.
 * - The root: its mount's sizes, and what holds what is written there (`root`): `memory` when it is a tmpfs or ramfs,
 *   or an overlay whose upper is on one; `disk` when that is a block device's file system; null when it cannot be told
 *   (msb's own upper is hidden from the guest once it pivots: the host's record of the VM's root layers tells then).
 * - The Docker disk: only an `ext4` mount of the virtio block device whose serial is the id msb gives the disk it
 *   attaches at /var/lib/docker (`microsandboxMountTag`; the guest sees it in /sys/dev/block/<major:minor>/serial).
 *   Any other device there, or one that cannot be told, is unknown.
 */
export const HOME_STATFS_SECONDS = 2;
export const GUEST_METRICS = `import json, os, shutil, socket, sys, threading
from pathlib import Path
home_path = sys.argv[1] if len(sys.argv) > 1 else None
home_tag = sys.argv[2] if len(sys.argv) > 2 else None
docker_path, docker_id = '${GUEST_DOCKER}', '${microsandboxMountTag(GUEST_DOCKER)}'
def mount_of(path):
    try: fd = os.open(path, os.O_RDONLY | getattr(os, 'O_PATH', 0) | getattr(os, 'O_DIRECTORY', 0))
    except OSError: return None
    try:
        ids = [line.split()[1] for line in Path('/proc/self/fdinfo/%d' % fd).read_text().splitlines() if line.startswith('mnt_id:')]
        for line in Path('/proc/self/mountinfo').read_text().splitlines():
            before, _, after = line.partition(' - ')
            fields, kind = before.split(), after.split()
            if ids and len(fields) > 4 and len(kind) > 1 and fields[0] == ids[0]:
                if fields[4] == path: return dict(fd=fd, kind=kind[0], source=kind[1], device=fields[2], options=kind[2] if len(kind) > 2 else '')
                break
    except (OSError, IndexError): pass
    os.close(fd)
    return None
def sizes(fd):
    value = os.fstatvfs(fd)
    return dict(total=value.f_blocks*value.f_frsize, used=(value.f_blocks-value.f_bfree)*value.f_frsize, available=value.f_bavail*value.f_frsize)
home_room = []
def read_home():
    if not home_path or not home_tag: return
    mount = mount_of(home_path)
    if not mount: return
    try:
        if mount['kind'] == 'virtiofs' and mount['source'] == home_tag: home_room.append(sizes(mount['fd'])['available'])
    except OSError: pass
    finally: os.close(mount['fd'])
home_reader = threading.Thread(target=read_home, daemon=True)
home_reader.start()
def docker_disk():
    mount = mount_of(docker_path)
    if not mount: return None
    try:
        serial = Path('/sys/dev/block/%s/serial' % mount['device']).read_text().strip()
        return sizes(mount['fd']) if mount['kind'] == 'ext4' and serial == docker_id else None
    except OSError: return None
    finally: os.close(mount['fd'])
cpus = []
for line in Path('/proc/stat').read_text().splitlines():
    parts = line.split()
    if parts and (parts[0] == 'cpu' or parts[0][3:].isdigit() and parts[0].startswith('cpu')):
        values = list(map(int, parts[1:9]))
        cpus.append(dict(id=parts[0], total=sum(values), idle=values[3]+values[4]))
memory = {}
for line in Path('/proc/meminfo').read_text().splitlines():
    key, value = line.split(':', 1)
    if key in ('MemTotal', 'MemAvailable'):
        memory[key] = int(value.split()[0])*1024
MEMORY = ('tmpfs', 'ramfs')
def root():
    mount = mount_of('/')
    if not mount: return None, None
    try:
        backing = 'memory' if mount['kind'] in MEMORY else 'disk' if not mount['device'].startswith('0:') else None
        if mount['kind'] == 'overlay':
            upper = next((option[9:] for option in mount['options'].split(',') if option.startswith('upperdir=')), '')
            best = None
            for line in Path('/proc/self/mountinfo').read_text().splitlines():
                before, _, after = line.partition(' - ')
                fields, kind = before.split(), after.split()
                if len(fields) > 4 and kind and fields[4] != '/' and (upper == fields[4] or upper.startswith(fields[4].rstrip('/') + '/')):
                    if not best or len(fields[4]) > len(best[0]): best = (fields[4], kind[0], fields[2])
            backing = None if not best else 'memory' if best[1] in MEMORY else 'disk' if not best[2].startswith('0:') else None
        return sizes(mount['fd']), backing
    except OSError: return None, None
    finally: os.close(mount['fd'])
system, root_backing = root()
def health(family, address):
    try:
        with socket.socket(family, socket.SOCK_STREAM) as probe:
            probe.settimeout(.5)
            probe.connect(address)
        return 'up'
    except OSError: return 'down'
docker = shutil.which('dockerd') is not None
print(json.dumps(dict(boot=Path('/proc/sys/kernel/random/boot_id').read_text().strip(), cpus=cpus,
    memory=dict(total=memory['MemTotal'], available=memory['MemAvailable']),
    load=list(map(float, Path('/proc/loadavg').read_text().split()[:3])),
    disks=dict(system=system, docker=docker_disk()), root=root_backing,
    home=(home_reader.join(${HOME_STATFS_SECONDS}) or (dict(left=home_room[0]) if home_room else None)),
    services=dict(docker=health(socket.AF_UNIX, '/var/run/docker.sock') if docker else None,
        proxy=health(socket.AF_INET, ('169.254.254.1', 3128)) if docker else None))))
`;
