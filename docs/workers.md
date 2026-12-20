# Workers

A worker is another machine that joins this installation. The machine that runs `conveyor serve` is the **coordinator**. A worker opens one outbound encrypted connection to it and listens on nothing, so it can sit behind NAT.

**Workers are given no jobs yet.** They can join, connect and be watched; every script and agent still runs on the coordinator.

## Set up the coordinator

1. Add the endpoint to `conveyor.yaml` and restart Conveyor. Without it, no worker can connect.

   ```yaml
   workers:
     listen: 127.0.0.1:7789
     url: wss://workers.example.com/worker
   ```

2. Point a reverse proxy at `listen` for that address. It must terminate TLS, allow WebSocket upgrades and keep the `/worker` path. Heartbeats (every 15 seconds) keep an idle connection open.

The endpoint is a listener of its own. It serves the worker protocol and answers 404 to everything else: the dashboard, its API, the webhook and the agents' MCP endpoint are not reachable through it.

## Add a machine

1. On the coordinator, name the new worker: `conveyor worker enroll pi`. It prints a token that works once, for 15 minutes (`--expires` changes that).
2. On the new machine, run `conveyor worker join wss://workers.example.com/worker` and enter the token. The machine creates its own key and keeps it in `<home>/worker.json`, readable only by its account.
3. Start it: `conveyor worker --slots 2`.

`conveyor worker list` and the dashboard's **System** panel show each worker as connected, draining or lost. `conveyor worker revoke pi` ends its connection at once; it can never connect again with that key. To bring the machine back, delete its `worker.json` and enroll it again.

## When the connection drops

Every job a worker holds has a **lease**. The coordinator records it before the worker starts the job, and a job has at most one active lease, so it never runs on two workers.

- **Back within the lease** (`workers.lease`, 5 minutes by default): both sides compare the jobs they know, and those still running go on.
- **Past the lease:** the worker stops the job by itself once four fifths of the lease have passed without an answer. The coordinator counts the job as lost only after the whole lease. A coordinator that restarts gives every worker a full lease to return.

## How code travels

This part is built and tested, but no job uses it yet.

- **Out:** the coordinator sends the job's commits as a Git bundle, without the history the worker already has. Uncommitted and untracked files travel beside them as a snapshot that never enters a branch. Ignored files stay where they are. Files under a Git filter such as LFS travel as Git stores them.
- **On the worker:** each job gets its own folder and its own repository, with no remote and no credentials. The folder goes when the job ends; the commits stay in a cache for the next job.
- **Back:** the coordinator checks the returned bundle before it touches its worktree. It refuses one that is too large, holds any other ref, or does not continue from the commit it sent. No hook or filter runs during this. Only the coordinator pushes.

## Trust

What a worker proves and what is stored:

- The worker signs a fresh challenge, together with the coordinator's address, with its own Ed25519 key. The coordinator stores only the public key and a hash of the enrollment token, so its database holds nothing that could act as a worker.
- The worker trusts the coordinator through the TLS certificate of its address. Unencrypted addresses are refused, except on the same machine.

What a worker can see today: the challenge, its own id and the state of its own leases. It sees no repository, item, prompt, credential or other worker.

What a compromised worker could do today: hold its own connection open, report false facts about itself (its version, slots and harnesses), and keep or drop its own leases. It cannot reach any other part of the service, act as another worker, or push to a repository. Revoke it to end its access.

Giving a worker jobs will widen this: it will see the code and the prompts of the jobs it runs, and could return false results for them. Code-host tokens and model credentials are designed to stay on the coordinator.
