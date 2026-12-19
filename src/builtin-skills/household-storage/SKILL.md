---
name: household-storage
description: Check how much disk space you really have, or deal with a full disk or "No space left on device". Use before a large download, build, render, dataset or Docker pull, and before trusting what df says is free.
---

# Storage

Your files are in three places:

- **Your home** (`~`) is a folder on the host, not a disk. It has no size of its own and grows into the host's free
  space, but between two starts of your VM only by an allowance. A restart of your VM gives a fresh allowance.
- **Your system** holds what is installed outside your home. Usually it is a disk of fixed size; in a VM that keeps
  it in memory, it takes your VM's memory and is lost on restart.
- **Your Docker disk** holds Docker's images, containers and volumes. It has a fixed size.

`df` on your home shows that per-boot allowance (what was there at boot plus the allowance), not a disk: neither its
size nor its free space is your real limit. A sideworker sees the same in its parent's home, which it works in.

If you have the `disk_status` tool, call it instead of `df` for your home. It gives what Household measures on the
host: your home's size and when it was measured, the room left in it until your VM's next restart (an estimate, often
low right after you delete files), your system and Docker disks used of their size, and the host's free space.
Without it, `df /` and `df /var/lib/docker` show your system and Docker disks; for your home, the free space `df`
shows is roughly what is left of the allowance, and nothing in your VM tells you the host's free space: keep big
outputs small, and tell your human before a job that may not fit.

## When space runs low

- The home's room until restart: delete what you do not need, or ask your human to restart your VM (your home stays).
- The Docker disk: look first (`docker system df`, `docker ps -a`, `docker volume ls`), then remove only what is
  clearly unused, such as dangling images and build cache. Keep stopped containers and volumes that still hold
  work or data.
- The system: remove package caches and installs you no longer need, or move big files into your home.
- The host's free space: only deleting helps. Tell your human before a large job that would not fit.
