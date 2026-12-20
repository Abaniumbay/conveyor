# Workers

A worker is another machine that joins this installation. The machine that runs `conveyor serve` is the **coordinator**. A worker opens one outbound encrypted connection to it and listens on nothing, so it can sit behind NAT.

A worker runs the `script.run` steps you place on it. Agents still run on the coordinator.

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

## Run a step on a worker

Set `settings.placement: remote` at the root, a repository, a native stage or a step. The most specific level wins, and the default is `local`.

```yaml
settings:
  image: { reference: docker.io/oven/bun:1.4 }
stages:
  - id: verify
    concurrency: 1
    actions:
      - id: check
        task: script.run
        with: { script: scripts/check.sh, interpreter: [sh], recovery: replay-safe, settings: { placement: remote } }
```

The worker pulls the image for its own architecture and runs the step in rootless Podman, with the same mounts, environment and limits as a container on the coordinator. The output arrives live. A step that ends with exit code 0 sends its changes back to the item's worktree; the changes of a failed or interrupted step are dropped.

The worker needs rootless Podman 4 or later and must not run as root. `settings.containerRuntime` is only about the coordinator.

**What cannot run on a worker.** `conveyor config check` names each such step and the reason:

- a step without an image, or with `sandbox: false`;
- a step with `writableRoots` or `toolchainPaths`, because these are paths of the coordinator. Paths set for a whole repository (also with the older `agentToolchainPaths`) count for each of its steps: if only agents need them, move them to those agents' or stages' `settings`;
- a step of a repository with `agentEgress.localServices`, because only the coordinator reaches them.

A step also fails, before anything starts, when its item has no worktree or the worktree holds protected files. A step placed on a worker never runs on the coordinator instead: without a free, connected worker that fits, it fails as an infrastructure error and is retried under `settings.retries`.

**What differs from the coordinator:**

- Files that Git ignores stay behind, such as `node_modules`. The step installs what it needs; `settings.packageCache` keeps a volume per repository on each worker.
- A private image needs a `podman login` on the worker.
- The network rules apply on the worker. A step reaches only its allowed `httpsHosts`, never the worker's own network. Without `agentEgress` it has no network.
- One file sent beside the code and the output of one step may be 64 MiB each, the returned changes 512 MiB.

## When the connection drops

Every job a worker holds has a **lease**. The coordinator records it before the worker starts the job, and a job has at most one active lease, so it never runs on two workers.

- **Back within the lease** (`workers.lease`, 5 minutes by default): both sides compare the jobs they know, and those still running go on.
- **Past the lease:** the worker stops the job by itself once four fifths of the lease have passed without an answer. The coordinator counts the job as lost only after the whole lease. A coordinator that restarts gives every worker a full lease to return.

While the worker is away, a running step waits; when it returns, the output goes on where it stopped. Once the lease is lost, the step fails as an infrastructure error. A `replay-safe` step then runs again. A `reconcile` step is asked first what happened, as after a restart. No attempt starts before the previous one has ended on its worker.

Interrupting or pausing the item, and a timeout, remove the container on the worker. A coordinator that restarted no longer waits for the old jobs, so a returning worker stops them and the steps start again. A worker that crashed removes its leftover containers and folders when it starts.

## How code travels

- **Out:** the coordinator sends the job's commits as a Git bundle, without the history the worker already has. Uncommitted and untracked files travel beside them as a snapshot that never enters a branch. Ignored files stay where they are. Files under a Git filter such as LFS travel as Git stores them.
- **On the worker:** each job gets its own folder and its own repository, with no remote and no credentials. The folder goes when the job ends; the commits stay in a cache for the next job. The cache keeps at most 10 GiB and drops repositories unused for 30 days.
- **Back:** the coordinator checks the returned bundle before it touches its worktree. It refuses one that is too large, holds any other ref, or does not continue from the commit it sent. No hook or filter runs during this. Only the coordinator pushes.

## Trust

What a worker proves and what is stored:

- The worker signs a fresh challenge, together with the coordinator's address, with its own Ed25519 key. The coordinator stores only the public key and a hash of the enrollment token, so its database holds nothing that could act as a worker.
- The worker trusts the coordinator through the TLS certificate of its address. Unencrypted addresses are refused, except on the same machine.

**What a worker sees** of each step it runs: the repository's code and its commits, the script, the declared `readableFiles`, the script's input, and the step's whole `settings.environment`, **including any secret in it**. It sees nothing of steps that run elsewhere, and no code-host token or model credential unless you put one in that environment.

**What a compromised worker could do:** read and keep all of that, return false results and changes for its steps, and report false facts about itself. The returned changes land only in the item's worktree and pass the same review as any other change. It cannot reach another part of the service, act as another worker, or push to a repository. Revoke it to end its access, and replace the secrets its steps used.

Every connected worker may be given any step placed on `remote`. Enroll only machines you trust with all of them.
