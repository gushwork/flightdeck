# Codebase Knowledge Base

> Living document — updated by the agent on every substantive edit.  
> Read this first when starting a new task.

## Agent docs & code search

- [`AGENTS.md`](AGENTS.md) / [`CLAUDE.md`](CLAUDE.md) — agent instructions; prefer **graphify** symbol lookup before `Grep`/`Glob`.
- [`.agents/skills/graphify/SKILL.md`](.agents/skills/graphify/SKILL.md) — `/graphify` commands; index at `graphify-out/graph.json` (manual `build` / `update` / `auto-update`).

## Project Overview

Flightdeck — a web app covering **AWS** (Secrets Manager, Amplify Gen 1, Route 53 / Fly domains, VPC multi-view explorer (read-only), IAM Access Analyzer, IAM cross-account copy, IAM MFA enforcement, CloudTrail), **GitHub Actions** monitoring and control, and **Fly.io** app health and secrets management. The AI chat agent was **removed** (2026-08-25); all data flows only to AWS/GitHub/Fly APIs with local credentials.

Target: single operator managing secrets, Amplify env configuration, access findings, and GitHub Actions workflows for a small team, one or more AWS accounts via profiles.

## Module registry

- [`lib/modules/registry.ts`](lib/modules/registry.ts) — toggles **Secrets**, **Amplify**, **Audit** (Access Analyzer), **Route 53**, **VPC**, **Utility** (IAM tools), **GitHub**, **Fly.io**, and **Settings** nav; optional `NavItemDef.children` for collapsible groups.

## Directory Structure

```
.
├── PRD.md
├── AGENTS.md              # Agent instructions (graphify-first code search)
├── CLAUDE.md              # Claude-specific project instructions
├── CODEBASE.md
├── instrumentation.ts     # Node server start: record the TCP peer for the bulk-replace loopback check
├── proxy.ts               # Next 16 proxy on /api/**: 403 for state-changing requests a browser sent cross-site (CSRF; app has no login) — lib/same-origin.ts isCrossSiteWrite
├── graphify-out/graph.json # Structural AST index (graphify build)
├── lib/
│   ├── types.ts            # SecretEntry, SecretSearchResult, SecretValue, Amplify* DTOs
│   ├── utils.ts
│   ├── secret-value-format.ts
│   ├── secret-value-search.ts # findSecretValueMatches — all key/leaf hits (nested paths) for /api/secrets/values
│   ├── secret-replace.ts     # replaceInSecretString — case-sensitive find/replace in JSON values (keys untouched) or plain strings; MAX_REPLACE_NAMES = 100
│   ├── local-operator.ts     # Loopback peer check for POST /api/secrets/replace; FLIGHTDECK_ALLOW_REMOTE=1 opts out (set in the Docker image)
│   ├── same-origin.ts        # isCrossSiteWrite (Sec-Fetch-Site / Origin vs Host; used by proxy.ts) + isSameOriginJson (also requires application/json; runner routes + secrets replace)
│   ├── secret-string.ts      # coerceSecretStringForStorage — API create/PUT + lib/aws create/put always store SecretString as UTF-8 text
│   ├── amplify-env-map.ts    # JSON / .env parsing for Amplify env maps (reuses secret-value-format)
│   ├── db.ts                 # Optional Postgres pool (DATABASE_URL) for server cache
│   ├── cache.ts              # getCached / setCache / invalidateCache — secrets list + tool handler cache
│   ├── dashboard/
│   │   └── exceptions.ts     # Client-safe exception row builders for home "Needs attention" inbox (GitHub, secrets, Fly)
│   │   └── legacy-redirect.ts # legacyDashboardRedirect() — /aws, /github/overview, /secrets/{overview,search}, /amplify/search
│   ├── modules/
│   │   └── registry.ts     # Feature flags + nav; ModuleId now includes "github"
│   ├── context/
│   │   ├── aws-workspace-provider.tsx # Region + profile; saved profile names load after mount (hydration-safe); env + aws-saved-profiles; notifyAwsProfileListChanged
│   │   ├── data-provider.tsx # Secrets list; reloads on region/profile change
│   │   └── github-data-provider.tsx # Smart-polling GitHub Actions data; tiered intervals (8s active, 15s recent-fail, 60s idle); pauses on tab blur; immediate refetch after mutations; optimistic updates
│   ├── hooks/
│   │   ├── use-secrets.ts  # Standalone secrets fetcher (DataProvider is primary for UI)
│   │   └── use-singleton-popover-dismiss.ts # Dismiss anchored popovers on outside click / Escape (data-popover-root + data-popover-key)
│   └── aws/
│       ├── client.ts      # getRegion, awsClientOptions (fromIni), profileCacheSegment, parseProfileParam
│       ├── regions.ts     # AWS_REGIONS, AWS_REGION_LOCATIONS, formatRegionMenuLabel
│       ├── workspace-query.ts # workspaceSearchParams(region, profile) for fetch URLs
│       ├── secrets.ts      # list, batch get, get/put value, create, versions, describe, resource policy
│       ├── amplify.ts      # ListApps, app snapshot, branch env, search env vars, UpdateApp/UpdateBranch env
│       ├── iam.ts          # IAM search, exists, copy (roles/users/customer-managed policies), create-user (console access + keys + permission cloning from template); ListUsers, CreateLoginProfile, CreateAccessKey, password policy handling, sign-in URL generation
│       ├── iam-mfa.ts      # MFA enforcement: getMfaOverview (users + MFA devices / console / active keys, policy attachments incl. via groups), applyMfaChange (create/update FlightdeckEnforceMFA, attach/detach per user; never enforces on the caller's own IAM user) — tested with a mocked IAMClient
│       ├── sts.ts          # getAccountId / getCallerIdentity via GetCallerIdentity
│       ├── vpc.ts          # EC2: listVpcs — account-wide Describe* once, grouped per VPC (subnets, RTs, IGW/EIGW, NAT, endpoints, instances, ENIs, SGs, NACLs, peering, TGW, VGW, flow logs, DHCP); optional calls degrade to `warnings`; merges vpc-services.ts results
│       ├── vpc-services.ts # ELBv2 (listeners/rules/target health), RDS, Lambda (SWR cache + 3s budget → `pending`), ElastiCache, ECS; drain/optional helpers; header rule values masked
│       ├── analyzer.ts
│       └── cloudtrail.ts
├── lib/github/
│   ├── client.ts           # gh CLI token extraction (exec `gh auth token`), 30-min in-process cache, `githubFetch` + `githubFetchPaginated` helpers
│   ├── types.ts            # GHRepo, GHWorkflowRun, GHWorkflow, GHRunsSummary DTOs + status/conclusion union types; GHWorkflowListItem/Detail; computeSummary (client-safe); WorkflowDispatchInputSpec / WorkflowDispatchSchemaResponse
│   ├── github-urls.ts      # Client-safe: isValidHttpsBadgeUrl, githubActionsWorkflowPageUrl (Actions UI vs file blob)
│   ├── workflow-dispatch-schema.ts # Server-only: yaml → parse workflow_dispatch.inputs
│   ├── workflow-triggers.ts # Server-only: yaml (failsafe schema) → `on:` block as WorkflowTriggers on GHWorkflowDetail.triggers; null on bad YAML
│   ├── trigger-match.ts    # Client-safe: GitHub filter-pattern globs, evaluateTrigger (event → ref filter → path filter → outcome), describeCron / nextCronRuns (UTC)
│   ├── workflow-dispatch-client.ts # initialDispatchInputValues, validate, serialize for POST body
│   ├── actions.ts          # listUserRepos, listWorkflows, listRepoRuns, listAllRuns (batched parallel); rerun/rerunFailed/cancel/dispatch/enable/disable/getRunLogsUrl; fetchAllWorkflowsFast; getWorkflowDetail
│   ├── secrets-types.ts    # Client-safe DTOs for secrets hub inventory, mutations, drift
│   ├── secrets-constants.ts # Cache key, TTL, concurrency knobs (repo=16, org=8, env=4)
│   ├── parallel-pool.ts    # Bounded-concurrency worker pool for scans
│   ├── filter-index.ts     # Client-safe filterIndexRows (dashboard filters locally)
│   ├── secrets-crypto.ts   # libsodium sealed-box encryption for GitHub secret PUT
│   ├── secrets.ts          # Actions org/repo/env list + set/delete; parallel intra-repo fetch
│   ├── secrets-indexer.ts  # Full inventory scan via parallelPool, cache (PG + memory)
│   ├── secrets-drift.ts    # Presence-based drift across repos
│   ├── secrets-bulk.ts     # Multi-target mutation orchestration
│   ├── secrets-dependabot.ts / secrets-codespaces.ts # Wave 3 platform fetchers
│   └── secrets-platform-registry.ts # PLATFORM_FETCHERS plugin list for indexer
├── lib/runner/
│   ├── types.ts            # Client-safe RunnerSnapshot (per-VM, with `runners: RunnerOnVm[]` and merged jobs) / RunnerJob / RunnerSupervisor (pm2 | systemd) / RunnerConfigView / RunnerSshAccess / RunnerFleet (`RunnerVm.runners`, `capacity`) / RunnerOperation (`summary`) / SetLabelsResult DTOs
│   ├── config.ts           # Server-only: host/user/GitHub scope from Settings file (`~/.flightdeck/runner-vm.json`) > env (`RUNNER_VM_*`, `RUNNER_GITHUB_SCOPE`) / `.env.azure`; validation; `configView()` (tested in config.test.ts)
│   ├── fleet-plan.ts       # Pure: VM/size/label/scope validation, nextRunnerName, hosted-label warning, runner release + SHA parsing, first-boot bootstrap script (Docker + Node + pm2 + runner under pm2), several runners per VM: `groupRunners` / `vmOfRunner` / `runnerNumber` (runner `<vm>` or `<vm>-<n>` belongs to that VM; exact name, else longest VM name), `nextRunnerNames`, `planRunnerCount` (removes offline, then idle, highest number first; never busy), `addRunnerScript` (root bash: `~/runners/<name>`, cached SHA-checked tarball, config.sh, pm2 start + save + startup) and `removeRunnerScript` (root python: finds the folder by `.runner` agentName, refuses while a Worker runs, stops systemd unit / pm2 app / bare listener, deletes the folder), orphan registrations (tested in fleet-plan.test.ts, including `bash -n` / Python parse of every remote script)
│   ├── fleet.ts            # Server-only: runner VMs in the template VM's resource group joined to GitHub runners; create (copy template VM, attach the template NIC's NSG so one SSH allowlist covers every runner — `--nsg ""` when the template has none and the subnet NSG governs; failure cleanup never deletes that shared NSG; cloud-init registration, Entra login + VM Admin Login role, wait for online) and kill (deregister, delete VM/NIC/IP/disks/unused NSG) as background operations on globalThis; per-VM runner operations `addRunners` / `removeRunners` / `setRunnerCount` (background, one SSH call per runner via `runRootScript`, added runners wait up to 3 min to show online) and `setRunnerLabels` (sync, `PUT /{scope}/actions/runners/{id}/labels`); VM capacity from `az vm list-sizes` (cached 24h per region; `list-skus` takes ~80s); kill deregisters every runner on the VM
│   ├── parse.ts            # Pure: pairs Runner-log events with Worker-log metadata by planId → jobs per runner folder, then merges every runner on the VM (state = busy if any busy, idle if any listener, else offline; `vmState`), stats (tested in parse.test.ts)
│   ├── remote-script.ts    # Read-only python3 snapshot script piped to the VM over `ssh … python3 -`: every runner folder (`~/actions-runner`, `~/runners/*` with a `.runner`), processes matched to a folder by `/proc/<pid>/exe` or args, supervisor = pm2 app (by cwd/exec path) or systemd unit (`.service`), CPUs
│   ├── exec.ts             # Server-only: `run()` — execFile without a shell, last stderr line as the error
│   ├── ssh.ts              # Server-only: `az ssh config` mints Entra ID cert (reused ~45 min), plain `ssh -F` + `sudo -u <runner user>`, 4s shared cache (`clearRunnerCache`); `runRootScript(host, bash|python3, script)` runs a root script (`sudo -n bash -s` / `sudo -n python3 -`) with the script on stdin, same per-host cert
│   ├── ssh-access.ts       # Pure: NSG evaluation for TCP 22 (priority order, subnet + NIC NSGs, wildcard vs allowlist), managed-rule changes; closed = Deny `Internet` (tested in ssh-access.test.ts)
│   └── nsg.ts              # Server-only: shared `az()` helper + `azHint`; host → public IP → NIC → subnet/NSG discovery via `az` (cached per host), your public IPv4 (checkip.amazonaws.com / api.ipify.org), allow-my-IP / remove / close on the port-22 rule
├── lib/arc/                # GitHub runners on AKS (Actions Runner Controller). Never imports lib/runner/fleet.ts or ssh.ts, so it cannot change the runner VMs
│   ├── types.ts            # Client-safe ArcSnapshot (cluster, setup steps, nodes, runner sets, runners) / ArcAction / AksConfigView DTOs
│   ├── parse.ts            # Pure: Kubernetes quantities, runner state (ARC phase Pending + ready = idle, Running = has a job), node capacity in runner-sized slots, labels shared with runners outside the cluster, setup steps, limit / pause / resume patches, label-change rules (tested in parse.test.ts)
│   ├── config.ts           # Server-only: chosen cluster from `~/.flightdeck/runner-aks.json` > env (`RUNNER_AKS_RESOURCE_GROUP`, `RUNNER_AKS_CLUSTER`); names only
│   ├── kube.ts             # Server-only: AKS API over https with an Entra token from `az account get-access-token` (memory only, no kubectl, no kubeconfig on disk); needs a cluster with Entra sign-in
│   ├── control.ts          # Server-only: getArcSnapshot (3s cache) and runArcAction (limits, labels, pause, resume, remove a failed runner; label changes tested in control.test.ts); token secrets are checked by metadata only
│   ├── quantity.ts         # Pure: Kubernetes CPU and memory amounts → numbers
│   ├── runner-settings.ts  # Pure: size, image, pool, spreading and autoscaler protection of a set's runners: read, check, merge patch
│   ├── node-limit.ts       # Pure: runner limit for one node (placeholder Deployment in namespace `flightdeck-limits`, non-preempting PriorityClass)
│   ├── manage-plan.ts      # Pure, shared by page and server: ManageAction parsing, input checks, `blockedReason` (what would stop a running job or strand a set), `az` arguments
│   ├── manage.ts           # Server-only: runManageAction (fresh snapshot → checks → Kubernetes or `az`), getAksDetails (upgrades, update window), getHelmValues
│   ├── downtime.ts         # Pure: `downtimeOf(snapshot, action)`, what a change interrupts, shown in its form
│   ├── help.ts             # Text of every info icon on the AKS page, by setting
│   ├── helm-values.ts      # Pure: live runner set → matching Helm values YAML
│   ├── price.ts            # Server-only: Azure public list price per VM size, cached a day
│   ├── job-log.ts          # Pure: ARC listener log lines → jobs, merge with saved jobs (newest 500), GitHub result by runner name, readable log text
│   └── jobs.ts             # Server-only: getArcJobs (listener log + `~/.flightdeck/runner-aks-jobs.json` + GitHub results, 5s cache) and getArcJobLog (listed jobs only)
├── lib/costs/
│   ├── types.ts            # Client-safe CostsSnapshot / ProviderCost (ok | unconfigured | error; spend before credits + separate `credits`) / CostPeriod DTOs, PROVIDER_LABEL
│   ├── rollup.ts           # Pure: costPeriod (UTC last month + MTD), projectMonthEnd, rollup (credits kept apart), aws/azure/gcp row parsers, dedupeAccounts, guarded BigQuery SQL (tested in rollup.test.ts)
│   ├── what-if.ts          # Pure: simulateCuts(snapshot, cuts keyed `provider:service`, 0–100%) → per-service and per-currency savings (this month from remaining days, monthly run rate, ×12 yearly) for the /costs What-if card (tested in what-if.test.ts)
│   └── cli.ts              # Server-only: `aws ce get-cost-and-usage` per local AWS profile, `az rest` Cost Management query per enabled subscription, `bq query` on GCP billing export; 1h in-process cache (60s when a provider errored)
├── lib/vpc/                # Client-safe, pure (unit-tested: *.test.ts)
│   ├── types.ts            # VpcDetail + subnet/RT/SG/NACL/ENI/peering/load balancer/service DTOs, VpcCoverage, VpcFinding, VpcViewId
│   ├── cidr.ts             # IPv4 CIDR math: parse/normalise, overlap, freeBlocks, freeBlocksOfSize
│   ├── routing.ts          # classifyTier (public/private/isolated), resolveRoute (longest prefix, link-local), describeTarget
│   ├── eni.ts              # classifyEni — owning service from ENI type/description (ALB/NLB, RDS, Lambda, ECS…)
│   ├── review.ts           # reviewVpc design/hygiene findings (incl. LB/RDS/ECS/cache/Lambda), scoreOf (per-rule diminishing), gradeOf, worldRisk
│   ├── traffic.ts          # Traffic tester: trafficEndpoints (testable resources + per-subnet IPs) and testTraffic — source SG out → source NACL out → route → dest NACL in → dest SG in → reply path (NACL ephemeral 1024–65535), with verdict + suggested fix / AWS CLI command
│   ├── resources.ts        # buildResourceRows (real services first; ENI guesses only when a service API was unreadable), rowsToCsv, KIND_LABEL, lbHealth
│   ├── planner.ts          # buildCells (≤256-cell address map), suggestLayout (tier × AZ first-fit)
│   ├── links.ts            # consoleUrl deep links into the AWS console
│   └── export.ts           # vpcToMarkdown, downloadText
├── lib/fly/
│   ├── types.ts            # FlyApp, FlyAppStatus, FlyMachine, MachineCheck, FlySecret DTOs (client-safe)
│   └── cli.ts              # flyctl binary resolution (flyctl → fly), execFile JSON helpers, listApps, getAppStatus, getAppsStatus (bounded concurrency), listSecrets, setSecrets (stdin import), unsetSecrets
├── components/
│   ├── layout/
│   │   ├── shell.tsx       # Sidebar + main content (agent column removed)
│   │   ├── topbar.tsx      # Renamed "Flightdeck" brand (was AWS Manager)
│   │   ├── sidebar.tsx     # Registry-driven nav; collapsible AWS shell; expand/collapse all; brand marks + route-synced expansion; GitHub activity dot when Actions are busy
│   │   ├── loading-skeleton.tsx
│   │   └── stale-badge.tsx
│   ├── github/
│   │   ├── run-utils.tsx        # Shared: StatusIcon, EventBadge, ElapsedTimer, formatDuration, relativeTime, isActiveStatus, isFailedConclusion
│   │   ├── run-card.tsx         # Reusable workflow run card: status icon, metadata, contextual action buttons (cancel/re-run/view-logs)
│   │   ├── run-filters.tsx      # Filter bar: status/repo/workflow/branch dropdowns + sort
│   │   ├── dispatch-dialog.tsx  # Repo/workflow pickers + WorkflowDispatchForm (YAML inputs from dispatch-schema API)
│   │   ├── workflow-dispatch-form.tsx # Ref + dynamic inputs; fetches GET …/dispatch-schema
│   │   ├── use-run-mutations.ts # Hook: rerun/rerunFailed/cancel with optimistic updates and error handling
│   │   ├── workflow-badge-image.tsx # Workflow status SVG from badge_url; https guard + onError hide
│   │   ├── trigger-tester.tsx   # Drawer "Triggers" tab: would this workflow run for event + branch/tag + changed files, plus next scheduled runs
│   │   └── workflow-drawer.tsx  # Slide-over: overview (stats, last run, badge), runs (event/conclusion, re-run failed), triggers, YAML; Actions URL + file URL; collapsible dispatch w/ feedback
│   ├── vpc/
│   │   ├── vpc-provider.tsx    # VpcProvider/useVpcs: one fetch shared by list + detail (layout-scoped), stale-guarded, focus revalidate, re-polls while `pending`
│   │   ├── vpc-list.tsx        # /vpc: totals, overlap banner, VPC cards with health ring + mini tier×AZ map
│   │   ├── vpc-detail.tsx      # /vpc/[vpcId]: header, stats, ?view= tabs (9), breadcrumbs, shortcuts (1–9, /, r, ?, Esc), ?res= drawer
│   │   ├── lb-view.tsx         # Load balancers: listener → rule → target group → target health tracing
│   │   ├── resource-drawer.tsx # Slide-over details for any resource row; links to topology/security/LB views; "Test traffic" opens the traffic tester aimed at it
│   │   ├── topology-view.tsx   # Tier × AZ matrix, IGW flow line, gap cells, related-RT ring + inspector.tsx side panel
│   │   ├── resources-view.tsx / subnets-view.tsx / routing-view.tsx (route tester) / security-view.tsx (traffic tester on top)
│   │   ├── traffic-tester.tsx  # "Can A reach B on port X?" step chain over lib/vpc/traffic.ts; swap, port presets from listeners/endpoints, copyable fix
│   │   ├── connectivity-view.tsx / planner-view.tsx (address map, free blocks, CIDR check, layout) / review-view.tsx
│   │   └── health-ring.tsx, refresh-control.tsx, ui.tsx (Chip, CopyId, CountUp, UtilBar, ConsoleLink…)
│   ├── amplify/
│   │   ├── env-vars-editor.tsx
│   │   └── amplify-env-bulk-modal.tsx
│   ├── fly/
│   │   └── fly-secrets-bulk-panel.tsx # Key–value / JSON / .env bulk set panel (reuses amplify-env-map + secret-value-format parsers)
│   ├── iam/
│   │   ├── overwrite-copy-dialog.tsx # Overwrite checkbox when target entity exists
│   │   └── mfa-tester.tsx      # Enforce MFA "Try it" card: action × sign-in method → which FlightdeckEnforceMFA statement decides (lib/iam/mfa-simulate.ts)
│   ├── costs/
│   │   └── what-if.tsx         # /costs "What if you cut back?" card: per-service cut sliders, live month-end / monthly / yearly savings
│   ├── secrets/
│   │   ├── bulk-edit-modal.tsx
│   │   └── secret-value-editor.tsx
│   ├── confirm-dialog.tsx
│   └── floating-action-bar.tsx
├── app/
│   ├── globals.css         # Design tokens + @theme font aliases
│   ├── layout.tsx          # Fraunces, DM Sans, IBM Plex Mono
│   ├── page.tsx            # Needs attention dashboard (exception inbox; no tool directory)
│   ├── settings/page.tsx
│   ├── design-system/page.tsx # Tokens + sidebar conventions summary; canonical detail in `.cursor/rules/design-system.mdc`
│   ├── iam/page.tsx        # IAM module sub-dashboard (links to utilities)
│   ├── iam/cross-account-copy/page.tsx # Search + copy UI
│   ├── iam/create-user/page.tsx
│   ├── iam/enforce-mfa/page.tsx # MFA status table, filters, select users / "Enforce on all users", confirm with access-key impact, per-user results; MFA policy tester card
│   ├── amplify/page.tsx           # List Amplify apps
│   ├── amplify/search/page.tsx    # Env variable search across apps/branches
│   ├── amplify/[appId]/page.tsx  # App detail + per-branch env editing
│   ├── secrets/...
│   ├── analyzer/page.tsx
│   ├── vpc/layout.tsx             # Mounts VpcProvider so list ↔ detail navigation is instant
│   ├── vpc/page.tsx               # VPC list
│   ├── vpc/[vpcId]/page.tsx       # VPC detail (multi-view via ?view=)
│   ├── costs/page.tsx             # Cloud spend: MTD / projected / last-month totals, per-cloud cards with share meter, What-if savings card, top services across clouds
│   ├── github/
│   │   ├── page.tsx            # Actions summary dashboard: stat ribbon (in-progress/queued/24h-success/24h-failed), active runs, recent failures, health bars; j/k/1/2 keyboard nav
│   │   ├── runs/page.tsx       # All-runs card grid: filterable (status/repo/workflow/branch), URL-synced, 2D arrow-key nav, dispatch trigger
│   │   ├── workflows/page.tsx  # Workflow grid: badge, single Run popover (useSingletonPopoverDismiss), WorkflowDispatchForm; last run cross-ref; drawer on card
│   │   ├── runner/page.tsx     # Azure VM self-hosted runner. Header shows live state on every tab; tabs in `?tab=` (status default, jobs, vms, ssh), all panels stay mounted (hidden) so drafts and polling survive switches. Status = live card, VM stats, 5 recent jobs; Jobs = full history from runner _diag logs with result filter, each row shows the runner/VM it ran on (`RunnerJob.runner`, from the snapshot's runner name). A VM picker in the header (Status and Jobs tabs, shown when the fleet has 2+ VMs) sets `?vm=<name>`; no param = the Settings VM. Snapshots and errors are tagged with their VM so a late reply for the previous VM is dropped; VMs = components/github/runner-fleet.tsx (create / kill whole Azure VMs, typed-name kill confirm, orphan registrations, operation log; `onSummary` feeds the tab badge; `sshBlocked` disables changes made over SSH) with components/github/runner-vm-runners.tsx under each VM (its runners with status and labels, Edit labels with "apply to all on this VM", inline Remove confirm, Add runner / Change count form with a preview of the names added or removed) and shared styles in components/github/runner-ui.tsx; the Status card lists every runner on the VM (state, current job, supervisor, version, uptime); SSH access = components/github/runner-ssh-access.tsx (NSG allowlist, which VMs it applies to, one copyable `az ssh vm` command per covered VM, no in-app shell; `onAccess` feeds the badge and pauses polling). Smart polling (8s busy / 15s idle, paused when hidden or when the NSG blocks your IP)
│   │   ├── aks/page.tsx        # AKS runners (components/github/aks-runners.tsx), tabs in `?view=`: Runners, Nodes (aks-nodes.tsx: per-node limit, pause, restart, remove; aks-pools.tsx), Cluster (aks-cluster.tsx). Forms share aks-fields.tsx (`ActionForm`). Runners tab: cluster picker, setup steps until all are done, per-node capacity strips (aks-capacity.tsx), runner sets with limits and pause (aks-runner-set.tsx), size and placement of each runner (aks-runner-settings.tsx), runners now, jobs log (aks-jobs.tsx). Polls 8s when active, 15s idle, only while visible
│   │   └── secrets/page.tsx    # Secrets hub: inventory dashboard, filters, repo drawer, drift audit, bulk edit
│   ├── fly/
│   │   ├── overview/page.tsx   # Fly app health grid: machines, regions, checks, deploy time; links to secrets and Fly dashboard
│   │   └── secrets/page.tsx    # Per-app secrets CRUD: app selector (SearchableSelect), table with set/unset, bulk panel (Key–value / JSON / .env modes via FlySecretsBulkPanel)
│   └── api/
│       ├── amplify/
│       │   ├── apps/route.ts
│       │   ├── apps/[appId]/route.ts
│       │   ├── apps/[appId]/branches/[branchName]/route.ts
│       │   └── search/route.ts
│       ├── analyzer/route.ts
│       ├── iam/ (search, exists, copy, whoami, users, create-user, mfa)
│       └── secrets/...
│       ├── fly/
│       │   └── apps/
│       │       ├── route.ts                    # GET list apps (optional ?status=1 for health)
│       │       └── [app]/
│       │           ├── status/route.ts         # GET app status (machines, health)
│       │           └── secrets/route.ts        # GET list secrets; POST set/unset
└── .cursor/
```

## Architecture Decisions

- **Module registry**: Navigation is driven by one config so features can be toggled or re-added without scattered conditionals.
- **DataProvider**: Loads **secrets** only; refetches when **region** or **profile** changes (see `AwsWorkspaceProvider`).
- **AWS profile**: Optional named profile per request (`profile` query/body); server uses `@aws-sdk/credential-providers` `fromIni` when set; otherwise default credential chain. Cache keys: `secrets:{region}:{profileSegment}`.
- **Server cache (optional)**: When `DATABASE_URL` is set, [`lib/cache.ts`](lib/cache.ts) uses Postgres for TTL’d JSON cache (secrets list reads). Missing DB or connection errors fall back to uncached behavior; cache invalidation on secret create/delete/update routes.
- **IAM cross-account copy**: Source = workspace profile; target = **named** profile only (`/api/iam/copy` and `/api/iam/exists` require non-empty `targetProfile`). IAM entities are **global per AWS account** (not regional); region is still passed for SDK clients. User copy does not migrate passwords, MFA, or access keys.

## Patterns & Conventions

- **Application code segmentation** — [`.cursor/skills/aws-manager-code-segmentation/SKILL.md`](.cursor/skills/aws-manager-code-segmentation/SKILL.md): segment UI, `app/api/*`, `lib/aws/*`, and components by feature module; use registry as the single nav toggle source.
- **Dashboard UX (Excited method)** — [`.cursor/skills/dashboard-design/SKILL.md`](.cursor/skills/dashboard-design/SKILL.md): decision-first, role-based dashboards; tokens still come from the design-system skill / `design-system.mdc`.
- **Path alias**: `@/*` → project root
- **Design tokens**: `:root` in [`app/globals.css`](app/globals.css); Tailwind v4 `bg-(--token)`. Page chrome: `--bg-deep` (~`#fafafa`). **Fields, tables, data panels, secondary/outline controls**: `--bg-field` / `--bg-surface` / `--bg-card` (white); `--bg-hover` for hover on those surfaces.
- **Fonts** (see [`app/layout.tsx`](app/layout.tsx)): Fraunces (`--font-display`), DM Sans (`--font-sans`), IBM Plex Mono (`--font-mono`); classes `font-(family-name:--font-display|mono)`
- **Light theme**
- **AWS SDK v3** in `lib/aws/*`
- **Route handlers**: Next.js 16 App Router, `dynamic = 'force-dynamic'` where needed
- **Testers ("what-if" tools)**: modelled on the VPC route tester. The decision logic is a pure, unit-tested function in `lib/` that evaluates the real loaded config (never a copy) and returns steps + a plain-English verdict; the client component shows inputs + presets, a step chain (tone per step, `.vpc-flow` arrows, steps after a block dimmed), the verdict, and a `<details>` list of every rule considered. No extra API calls, no writes. Current testers: route (VPC Routing), traffic (VPC Security), workflow triggers (GitHub drawer), MFA policy (Enforce MFA), cost what-if (/costs).

## Dependencies

| Package | Purpose |
|---------|---------|
| `@aws-sdk/client-secrets-manager` | Secrets Manager |
| `@aws-sdk/client-amplify` | Amplify (Gen 1) apps and env configuration |
| `@aws-sdk/client-accessanalyzer` | Access Analyzer |
| `@aws-sdk/client-cloudtrail` | CloudTrail lookup |
| `@aws-sdk/client-iam` | IAM search and cross-account copy |
| `@aws-sdk/client-sts` | GetCallerIdentity / account id |
| `@aws-sdk/credential-providers` | `fromIni` for named profiles on API routes |
| `pg` | Optional Postgres for [`lib/cache.ts`](lib/cache.ts) when `DATABASE_URL` is set |
| `next` 16.3.4 | App Router; `allowedDevOrigins` includes `127.0.0.1` for Electron/`electron:dev`; `agentRules: false` so Next does not rewrite `AGENTS.md` |

## API Surface (current)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/secrets/list?region=&profile=` | List secrets metadata |
| POST | `/api/secrets/values` | Body: `query`, `region`, optional `profile` |
| POST | `/api/secrets/replace` | Bulk find/replace. Body: `names` (max 100), `find`, `replace`, `region`, optional `profile`, `dryRun` (default true). Refuses a TCP peer that is not loopback unless `FLIGHTDECK_ALLOW_REMOTE=1`. Re-reads each secret from AWS right before writing, skips no-match, confirms new version is AWSCURRENT; per-secret `status` |
| GET/PUT | `/api/secrets/[id]?region=&profile=` | Get/put secret (GET is `Cache-Control: no-store`) |
| GET | `/api/secrets/[id]/versions?region=&profile=` | Versions |
| GET | `/api/secrets/[id]/history?region=&profile=` | CloudTrail GetSecretValue events |
| POST | `/api/secrets/create` | Body: `name`, `secretString`, optional `description`, `tags`, `region`, `profile` — creates secret in Secrets Manager |
| POST | `/api/secrets/delete` | Body: `secretNames`, `region`, optional `profile` |
| GET/POST | `/api/analyzer` | Query/body: `region`, optional `profile` |
| GET | `/api/amplify/apps?region=&profile=&nextToken=` | Paginated Amplify app list |
| GET | `/api/amplify/apps/[appId]?region=&profile=` | App snapshot (branches + environment variables) |
| PUT | `/api/amplify/apps/[appId]` | Body: `environmentVariables` — update app-level env vars |
| PUT | `/api/amplify/apps/[appId]/branches/[branchName]` | Body: `environmentVariables` — update branch env vars |
| POST | `/api/amplify/search` | Body: `query`, `region`, optional `profile` — search env values/names across apps and branches |
| POST | `/api/iam/search` | Body: `region`, optional `profile`, `query`, optional `types` (`role` \| `user` \| `policy`) — search IAM entities (paginated caps) |
| POST | `/api/iam/exists` | Body: `region`, required `targetProfile`, `entityType`, plus `roleName` / `userName` / `sourcePolicyArn` — collision check in target account |
| POST | `/api/iam/copy` | Body: `region`, optional `sourceProfile`, required `targetProfile`, `entityType`, `overwrite`, optional `deepCopy` (default false), identifiers — copy role, user, or customer-managed policy; deep copy adds groups for users, tags/boundary/instance profiles for roles, and policy attachment principals for managed policies (capped) |
| GET | `/api/iam/users?region=&profile=` | List IAM usernames in current account/profile |
| POST | `/api/iam/create-user` | Body: `region`, optional `profile`, `newUserName`, `templateUserName`, optional `includeGroups` — creates user, copies permissions from template, adds console password (PasswordResetRequired=true), access key; returns sign-in URL + credentials |
| GET | `/api/iam/whoami?region=&profile=` | Returns `accountId` for labels |
| GET | `/api/iam/mfa?region=&profile=` | `IamMfaOverview`: every IAM user with MFA device count, console access, active access keys, whether `FlightdeckEnforceMFA` applies (direct or via group), the caller's own user, policy state (`exists`, `upToDate`) |
| POST | `/api/iam/mfa` | Body: `region`, optional `profile`, `action` (`enforce` \| `remove`), and `userNames` (max 1000) or `allUsers: true`. Creates/updates the policy when enforcing, attaches/detaches per user, returns per-user `status` (`changed` \| `unchanged` \| `skipped` \| `error`). Same-origin JSON only |
| GET | `/api/costs?refresh=1` | `{ snapshot: CostsSnapshot }` — last-month + month-to-date spend for AWS, Azure, GCP via local CLIs; never errors (per-provider `status`); `refresh=1` bypasses the 1h cache (2 AWS Cost Explorer calls per profile, $0.01 each) |
| GET | `/api/vpc?region=&profile=` | `{ vpcs: VpcDetail[], warnings, pending }` — read-only detail for every VPC in the region incl. load balancers, RDS/Lambda/ElastiCache/ECS, `findings`/`score` |
| GET | `/api/github/repos` | List all repos the authenticated gh CLI user can access |
| GET | `/api/github/actions/runs?status=&repo=` | List workflow runs across repos (batched, 30/repo); computed summary |
| POST | `/api/github/actions/runs` | Body: `action` (rerun\|rerun-failed\|cancel), `repoFullName`, `runId` |
| GET | `/api/github/actions/workflows?repo=` | List workflows across repos |
| POST | `/api/github/actions/workflows` | Body: `action` (dispatch\|enable\|disable), `repoFullName`, `workflowId`, optional `ref`/`inputs` |
| GET | `/api/github/actions/runs/[runId]/logs?repo=` | Returns download URL for run logs |
| GET | `/api/github/actions/workflows/list?repo=` | Fast workflow list: capped repos, parallel, timeouts; card grid fields only |
| GET | `/api/github/actions/workflows/detail?repo=&workflowId=` | Full workflow detail: metadata + 15 recent runs + YAML file content (parallel) |
| GET | `/api/github/actions/workflows/dispatch-schema?repo=&workflowId=` | Parses workflow YAML for `workflow_dispatch.inputs`; returns `suggestedRef` (default branch) |
| GET | `/api/github/runner` | Azure VM runner snapshot read over SSH: `{ snapshot }` (state, supervisor, VM stats, current job, job history) or `{ error }` with 502. `?vm=<name>` reads that fleet VM instead of the Settings VM: the server looks up its public IP from Azure (`getVmSnapshot` in `lib/runner/fleet.ts`, cached 5 min), the browser never sends a host. SSH config, cert and snapshot cache are kept per host (`lib/runner/ssh.ts`) |
| GET/PUT | `/api/github/runner/config` | Runner VM host/user: GET returns `{ config }` (saved overrides, effective values + source); PUT `{ host?, user?, scope? }` saves to `~/.flightdeck/runner-vm.json` (empty = remove override). PUT requires same-origin `application/json` (else 403) because the host decides where Flightdeck SSHes with your Entra identity |
| GET/POST | `/api/github/runner/access` | SSH (port 22) allowlist on the runner VM's NSG: GET returns `{ access }` (openToInternet, your public IP + whether it can connect, managed rule, allowed sources, `connect` = configured VM + every VM whose NIC shares the NSG with its `az ssh vm` command, `subnets` the NSG is attached to); POST `{ action: "allow-my-ip" }` (server looks up the IP itself), `{ action: "remove", source }` or `{ action: "close" }` (Deny `Internet`). POST requires same-origin JSON (`lib/same-origin.ts`) |
| GET/POST | `/api/github/runner/fleet` | Runner VMs: GET `{ fleet }` (VMs in the template VM's resource group + GitHub runner status, orphan registrations, create defaults, operations); `?only=operations` returns just `{ operations }`. POST `{ action: "create", input: { name, size, labels } }` or `{ action: "kill", vm, confirm }` (confirm = vm) start a background operation and return `{ operation }`; `{ action: "remove-registration", runnerId }` deletes a GitHub registration with no VM. Same-origin JSON only. Runners on a VM: `{ action: "add-runners" | "set-runner-count", vm, count, labels }` and `{ action: "remove-runners", vm, runnerIds }` return `{ operation }`; `{ action: "set-labels", runnerIds, labels }` returns `{ failed }` (runners GitHub refused) |
| GET/POST | `/api/github/aks` | GitHub runners on AKS: GET `{ snapshot }` (null until a cluster is chosen). POST `{ action: "set-limits", namespace, set, min, max }`, `{ action: "set-labels", namespace, set, labels }` (can take a minute), `{ action: "pause" | "resume" | "finish-labels", namespace, set }` or `{ action: "remove-failed", namespace, runner }` (re-checked on the server; only failed runners). Same-origin JSON only |
| GET/POST | `/api/github/aks/manage` | GET `{ upgrades, window }` (slow Azure reads). POST a `ManageAction` (lib/arc/types.ts): runner settings; node pause, resume, limit, restart, remove; pool scale, autoscale, settings, image, add, delete; cluster start, stop, upgrade, automatic updates, update window, tier, autoscaling. Refused with 400 when it could stop a running job. Same-origin JSON only |
| GET | `/api/github/aks/values` | `?namespace=&set=`: `{ values }`, Helm values YAML for the live runner set (names of secrets only) |
| GET | `/api/github/aks/price` | `?size=&region=`: `{ regular, spot }` in USD an hour from Azure's public price list |
| GET/PUT | `/api/github/aks/config` | GET `{ config, clusters }` (AKS clusters your az login sees); PUT `{ resourceGroup, cluster }` or `{ cluster: null }`. Same-origin JSON only |
| GET | `/api/github/aks/jobs` | Jobs that ran on AKS, newest first: `{ jobs, clusterError, githubError }`. Saved jobs are still returned when the cluster or GitHub cannot be read |
| GET | `/api/github/aks/jobs/log` | `?id=` a listed job. Returns `{ text, cut }`: up to the last 1,000 lines of its GitHub log |
| GET | `/api/github/secrets/index` | Cached secrets/variables inventory across repos (Postgres TTL or in-memory) |
| POST | `/api/github/secrets/index` | Force refresh inventory scan |
| GET | `/api/github/secrets/search` | Filter inventory (`q`, `owner`, `scope`, `platform`, `kind`, `repo`, `environment`) |
| GET | `/api/github/secrets/repo?fullName=` | Repo cockpit: repo/env/org secrets + variables |
| POST | `/api/github/secrets/mutations` | Single-target set/delete secret or variable (`preview` flag) |
| GET | `/api/github/secrets/drift` | Presence drift: secret names missing in some repos |
| POST | `/api/github/secrets/bulk` | Multi-target bulk set/delete with preview |

## GitHub Secrets Hub — performance

- **Scan**: [`lib/github/parallel-pool.ts`](lib/github/parallel-pool.ts) bounds concurrency (16 repos, 8 orgs, 4 envs per repo). Intra-repo Actions calls run in parallel ([`lib/github/secrets.ts`](lib/github/secrets.ts)). Dependabot/Codespaces tasks share the same pool ([`lib/github/secrets-indexer.ts`](lib/github/secrets-indexer.ts)).
- **Index payload**: variable **names** only in cache — no plaintext `value` (smaller JSON). Values load in repo cockpit via `GET /api/github/secrets/repo`.
- **Listing**: dashboard filters in-browser with [`lib/github/filter-index.ts`](lib/github/filter-index.ts); debounced URL sync (300ms); paginated table (50 rows/page). `GET /api/github/secrets/search` kept for shareable deep links.
- **Tests**: `npm run test` (unit); `npm run test:perf` (filter 10k rows <30ms, scan 200 repos mocked <5s). Config: `vitest.config.ts`, `vitest.perf.config.ts`.

| GET | `/api/fly/apps?status=1` | List Fly apps (optional `?status=1` adds per-app machine health) |
| GET | `/api/fly/apps/[app]/status` | App status: machines, regions, checks, health badge |
| GET | `/api/fly/apps/[app]/secrets` | List secret names + digests (values never returned) |
| POST | `/api/fly/apps/[app]/secrets` | Body: `{ set?: Record<string,string>, unset?: string[] }` — set/remove secrets via flyctl |

## Cloud spend

- `/costs` (sidebar "Cloud spend", first group under Dashboard). Read-only; shells out to CLIs, no SDKs.
- **Spend = charges before credits, refunds and tax.** Credits are returned separately (`credits`) and shown on the card, never netted in. Tax is excluded because AWS posts it only at invoice time, which made a closed month look larger than the current one.
- **AWS**: every profile from `aws configure list-profiles` (default chain if none), in parallel. Per profile two `aws ce get-cost-and-usage` calls (UnblendedCost, MONTHLY, `NextPageToken` paged): spend grouped by LINKED_ACCOUNT + SERVICE with RECORD_TYPE Credit/Refund/Tax filtered out, and credits (Credit/Refund) grouped by LINKED_ACCOUNT. `dedupeAccounts` counts each account once (a management-account profile sees every member). Failing profiles (expired SSO, no Cost Explorer access) surface as a card `warning`. Not tied to the workspace profile selector.
- **Azure**: `az rest` POST to `Microsoft.CostManagement/query` (ActualCost, Monthly, grouped by ServiceName) for every enabled subscription in `az account list`. Sends `ClientType: flightdeck` because the default az client-type quota is shared and usually returns 429. Partial failures surface as a card `warning`.
- **GCP**: no CLI reports spend, so it reads the Cloud Billing BigQuery export with `bq query` (`cost` and `credits` by `invoice.month`, `cost_type != 'tax'`; credits include sustained/committed-use discounts). Needs `GCP_BILLING_EXPORT=project.dataset` (queries `gcp_billing_export_v1_*`, so every billing account exported there is summed; `project.dataset.table` pins one) and the Google Cloud SDK on the server's PATH; otherwise, or until Google writes the first export table, the card shows `Not set up`.
- Totals sum per currency and only over loaded providers; a banner says which clouds are missing. Projection is straight-line (MTD / days elapsed × days in month, UTC).
- **What-if card**: a cut applies from tomorrow (today is already in MTD), so this month's saving = (projected − MTD) × pct; per month = projected × pct; per year = 12 × that. Never sums across currencies; credits left out. Estimates only.

## Access Analyzer & CloudTrail

- Analyzer + CloudTrail behavior unchanged in `lib/aws/analyzer.ts` and `lib/aws/cloudtrail.ts`.

## Dashboard

- `/` is **Needs attention**: hero = **danger count** (warn shown as `+N watch` chip); exception list (cap 15) holds only action rows — GitHub live/failed and Fly degraded/down. Secrets hygiene (unrotated/stale) is a separate compact strip below the list, never in the queue or hero total.
- Rows deep-link to records: GitHub → `/github/runs?repo=&branch=`, Fly → `/fly/overview?app=` (overview highlights + scrolls to the focused app). Hygiene chips → `/secrets?filter=no-rotation|stale`.
- Errored platform slices dim their tile, show a "X unavailable — totals cover N of 3 platforms" banner; hero counts only loaded platforms. 90s auto-refresh for AWS/Fly slices (GitHub has its own smart polling), paused when the tab is hidden.
- Builders: [`lib/dashboard/exceptions.ts`](lib/dashboard/exceptions.ts) (`mergeExceptions` returns `total/dangerCount/warnCount`; no hygiene rows). Tests: [`lib/dashboard/exceptions.test.ts`](lib/dashboard/exceptions.test.ts). Redirects: [`lib/dashboard/legacy-redirect.ts`](lib/dashboard/legacy-redirect.ts).
- `/aws` → `/`. `/github/overview` → `/github`. AWS sidebar header is expand-only.
- URL filters: home `?source=github|secrets|fly`; secrets chips/insight tiles and `?mode=values` sync `filter` in the URL.
- GitHub data fetches once on home; live polling only under `/github` (`GitHubDataProvider` smart polling). Home is no longer a tool directory.
- Composition methodology: [`.cursor/skills/dashboard-design/`](.cursor/skills/dashboard-design/).

## Secrets UI

- List, search, detail, bulk edit, value editor — uses `useData()` for secrets list.
- Secret detail page (`app/secrets/[id]/page.tsx`): **Details** panel shows full resource ARN (from list metadata or loaded value) with **Copy ARN**.
- `/secrets` is browse + insights tiles/triage + `?mode=values` value search. `/secrets/overview` and `/secrets/search` redirect.
- `/secrets/[id]` detail unchanged.

## Amplify UI

- [`app/amplify/page.tsx`](app/amplify/page.tsx): lists Gen 1 Amplify apps in the workspace region/profile; env search lives in `?mode=search` on the same page (`/amplify/search` redirects there).
- [`app/amplify/[appId]/page.tsx`](app/amplify/[appId]/page.tsx): app detail with branches; edit app-level and per-branch environment variables (`components/amplify/env-vars-editor.tsx`, bulk modal).
- [`app/amplify/search/page.tsx`](app/amplify/search/page.tsx): legacy redirect to `/amplify?mode=search` (query forwarded).

## IAM UI

- [`app/iam/page.tsx`](app/iam/page.tsx): module overview with cards for cross-account copy and create-user.
- [`app/iam/cross-account-copy/page.tsx`](app/iam/cross-account-copy/page.tsx): search (type toggles), target profile select, copy with overwrite dialog when entity exists in target account.
- [`app/iam/create-user/page.tsx`](app/iam/create-user/page.tsx): form with username input + template user dropdown (populated via `/api/iam/users`), optional group membership, confirmation dialog, success panel showing sign-in URL/credentials with copy buttons.
- [`app/iam/enforce-mfa/page.tsx`](app/iam/enforce-mfa/page.tsx): require MFA for one, several or all IAM users. AWS has no per-user MFA switch, so Flightdeck attaches the customer-managed policy **`FlightdeckEnforceMFA`** (document built in [`lib/iam/mfa.ts`](lib/iam/mfa.ts), client-safe; pure plan/validation helpers tested in `mfa.test.ts`). Until the user signs in with MFA it denies every action except `iam:ChangePassword`, own MFA device setup and `sts:GetSessionToken` (`BoolIfExists aws:MultiFactorAuthPresent=false`), so:
  - Users can still finish a forced password reset (Create user sets `PasswordResetRequired`) and enroll a device.
  - Calls signed with long-term access keys are denied unless made with an MFA session (`aws sts get-session-token`); the confirm dialog lists affected users (programmatic-only users first).
  - The IAM user the profile signs in as is always skipped on enforce (it would lock Flightdeck out); removing is allowed.
  - Enforcement through a group that has the policy attached is shown ("Via group …") but never changed from here.
  - The policy is created on first enforce; if its default version drifts it gets a new version on the next enforce (oldest non-default version pruned at IAM's 5-version limit). Remove only detaches; the policy stays.
  - IAM permissions needed: `iam:ListUsers`, `ListMFADevices`, `GetLoginProfile`, `ListAccessKeys`, `GetPolicy`, `GetPolicyVersion`, `ListEntitiesForPolicy`, `GetGroup`; for changes also `CreatePolicy`, `CreatePolicyVersion`, `ListPolicyVersions`, `DeletePolicyVersion`, `AttachUserPolicy`, `DetachUserPolicy`, `TagPolicy`.

## VPC UI

- **Read-only.** No AWS writes anywhere in the VPC module (no PATCH route, no Modify*/CreateTags calls).
- `/vpc` lists VPCs; `/vpc/[vpcId]?view=topology|resources|load-balancers|subnets|routing|security|connectivity|planner|review`. Extra params: `select` (topology subnet), `subnet` (resources filter), `from` (route tester source), `focus` (security group), `to` (traffic tester destination, from the drawer's "Test traffic"), `lb` (expanded load balancer ARN), `res` (details drawer, any view).
- **Breadcrumbs**: pages can override the top-bar breadcrumb with `useBreadcrumbs([...])` from [`lib/nav/breadcrumb-context.tsx`](lib/nav/breadcrumb-context.tsx) (provider in `Shell`); items with `href` render as links. VPC detail uses `VPC / <name> / <view>`.
- **Tiers**: public = default route to `igw-*`; private = default route elsewhere (NAT, TGW…); isolated = no default route. Effective route table = explicit association else main.
- **Services**: ELBv2, RDS (also DocumentDB/Neptune instances), Lambda, ElastiCache and ECS come from their own APIs; `coverage` says which answered. When one is unreadable, its ENI-derived rows appear marked "inferred". Lambda is cached in-process (10 min SWR) because `ListFunctions` pages 50 at a time; a cold miss returns `pending` and the provider re-polls after 6 s.
- **Review** is heuristic (open SG ports, default SG in use, flow logs, single AZ, NAT per AZ, subnet exhaustion, endpoint DNS, S3 gateway endpoint, blackholes, unused RTs/SGs/ENIs, CIDR overlap, peering state, plain-HTTP internet ALBs, target health, public/unencrypted/single-AZ RDS, cache TLS, ECS running < desired, single-AZ Lambda). Score = 100 − 15/7/3 per high/medium/low; repeats of one per-resource rule add 25% each, capped at 2×.
- IAM (read-only): `ec2:Describe*`, `elasticloadbalancing:Describe*`, `rds:DescribeDBInstances`, `lambda:ListFunctions`, `elasticache:DescribeCacheClusters`/`DescribeCacheSubnetGroups`, `ecs:ListClusters`/`ListServices`/`DescribeServices`. Missing ones surface in the warnings banner.
- Motion classes `.vpc-flow`, `.vpc-pop`, `.vpc-slide`, `.vpc-confetti` live in `app/globals.css` and stop under `prefers-reduced-motion`.

## Route 53 / Fly domains

- [`lib/domains/types.ts`](lib/domains/types.ts) — client-safe DTOs for hosted zones, DNS change preview/apply.
- [`lib/domains/fly-route53.ts`](lib/domains/fly-route53.ts) — Fly `checkCert` → Route 53 diff, SHA-256 `changesHash`, apply with hash validation.
- [`lib/fly/certs.ts`](lib/fly/certs.ts) — cert status mapping + defensive DNS instruction parse from flyctl JSON.
- [`lib/aws/route53.ts`](lib/aws/route53.ts) — `@aws-sdk/client-route-53` list zones, longest-suffix match (public + private), record changes.
- [`app/route53/page.tsx`](app/route53/page.tsx) — minimal AWS Route 53 hub.
- [`app/route53/fly-domains/page.tsx`](app/route53/fly-domains/page.tsx) — table of Fly apps with pending/failed cert highlight; preview/apply modal.
- API: `GET /api/fly/domains`, `GET /api/fly/apps/[app]/certs/[hostname]`, `GET /api/route53/hosted-zones`, `POST /api/route53/fly-domains/preview`, `POST /api/route53/fly-domains/apply`.
- Plan pack: [`docs/plans/fly-route53-domains/`](docs/plans/fly-route53-domains/).

## AKS runners page

- `/github/aks` (nav: GitHub → AKS runners) monitors and controls GitHub runners on AKS through Actions Runner Controller. It is separate from `/github/runner`, which covers the VMs.
- Pause saves the current limits in the `flightdeck.dev/paused-limits` annotation and sets both to 0; resume restores them. ARC never deletes a runner that has a job, so running jobs finish. Limits changed here must also go in the Helm values file: if they differ, the next `helm upgrade` of the runner set fails or undoes them.
- Changes that could stop a job (stop or upgrade the cluster, update a node image, scale down, restart or remove a node, delete a pool) are refused until the runner sets are paused and empty, or for one node until that node is paused and empty. `blockedReason` runs on the page to turn the button off and again on the server against a fresh snapshot. Azure's own automatic updates do not wait for jobs, so the page warns when there is no update window.
- Every setting has an info icon (`InfoTip` in aks-info.tsx; a triangle when it can cause downtime or stop jobs). All its text is in `lib/arc/help.ts`: what it does, what each change leads to, what it interrupts. A new setting needs an entry there. `ActionForm` also shows `downtimeOf` (`lib/arc/downtime.ts`): what this exact change interrupts on this cluster.
- Switching the node update channel to or from `Unmanaged` makes Azure rebuild every node at once, so it is refused until the cluster is quiet, like an upgrade.
- Azure changes use `az … --no-wait`; progress is Azure's provisioning state in the snapshot. Azure refuses a second change while one is running.
- Runner limit per node: ARC and AKS have none, so placeholder pods the size of a runner hold back the spaces above the limit. They have a higher queue priority with `preemptionPolicy: Never`, so they never push out a job, and they are tied to the node's name, so a replaced node just has no limit. The limit is counted in runners of `ArcSnapshot.slot`; it is worked out again when runner settings change, and shown as out of date when the size or the node's free space changed elsewhere. The autoscaler does not remove a node with a limit.
- Runner settings patch the set's pod template. ARC replaces idle runners at once and leaves runners with a job alone. "Keep its node" is the autoscaler's `safe-to-evict: "false"` annotation, required before a pool may scale by itself.
- Any change made here makes Flightdeck the owner of those fields, so the next `helm upgrade` needs the same values in the file (Copy Helm values) and `--force-conflicts`.
- Jobs log: a runner is deleted after its job, so jobs come from the listener pod's "Updating job info" lines, which record starts only. Results, durations and log text come from GitHub, matched by runner name. The listener log is lost whenever its pod is recreated (each limit, pause or label change), so jobs are saved in `~/.flightdeck/runner-aks-jobs.json` per cluster; a finished job is never looked up again. Rows and the result filter are shared with the VM page in `components/github/runner-job-row.tsx`.
- GitHub fixes a set's labels when ARC registers it, so changing them deletes the `AutoscalingRunnerSet` and creates it again. That would kill running jobs, so a registered set must be paused with no active runners. The new definition is saved first in the ConfigMap `flightdeck-relabel-<set>`; if the change stops halfway, the page offers Finish. ARC always adds the set's name as a label. The set is created again with server-side apply as `helm`, so Helm still owns it.
- Runners are deleted after one job, so the page shows only what is running now. A label shared with a runner outside the cluster is flagged, because GitHub can send those jobs to either.
- Needs `az login` and the role **Azure Kubernetes Service RBAC Cluster Admin** on a cluster with Entra sign-in and Azure RBAC.

## Azure runner page

- `/github/runner` (nav: GitHub → Runner) shows the self-hosted runners on the Azure VMs (enterprise `gushwork-ai`). As of 2026-12-15 the first runner on github-runner-001 and cronjob-runner-001 runs as the systemd unit `actions.runner.enterprises-gushwork-ai.<vm>.service` from `~/actions-runner` (github-runner-001 has pm2 and Node 18 installed but no pm2 apps). Runners Flightdeck adds go in `~/runners/<vm>-<n>` and run under **pm2** (`pm2 start run.sh`, `pm2 save`, `pm2 startup` unit `pm2-<user>`) so they restart after a crash or reboot; new VMs from Flightdeck also run their first runner under pm2. Runners on one VM share its Linux user, CPU, memory, disk and Docker daemon.
- One SSH call per refresh runs [`remote-script.ts`](lib/runner/remote-script.ts) (python3, read-only), once per runner folder (`~/actions-runner`, `~/runners/*`): `ps` for that folder's `Runner.Listener` / `Runner.Worker` (worker present = busy), its pm2 app (`pm2 jlist`) or systemd unit (`.service`), `/proc`, `<folder>/_diag/Runner_*.log` event lines (`Running job` / `completed with result`) and each `Worker_*.log` job message (`github` context → repo, workflow, run id, event, ref, actor). [`parse.ts`](lib/runner/parse.ts) joins them by plan id.
- History only covers what the runner still keeps in `_diag` (it prunes old logs) — the page shows the oldest retained job.
- Config precedence: **Settings → Runner VM** (host/user saved server-side in `~/.flightdeck/runner-vm.json`, override dir with `FLIGHTDECK_CONFIG_DIR`) > `RUNNER_VM_HOST` / `RUNNER_VM_USER` in env or gitignored `.env.azure` (read from the process cwd — Next does not auto-load it) > user default `azureuser`. Host has no default. Host/user are regex-validated before reaching az/ssh argv and the remote `sudo` command. Settings has a "Save & test connection" button (`components/settings/runner-vm-settings.tsx`).
- Auth is Entra ID via Azure CLI — no password. `az ssh config --ip <host>` mints a ~1h cert + key into a private temp dir (deleted on exit); it is reused for 45 min (or until an ssh failure / host change), so polls only pay for plain `ssh -F`. Login user is the `az login` identity; the snapshot script runs as `sudo -n -u <runner user> -H python3 -` (runner files and pm2 live under that user). Needs on the host: `az` logged in + `az extension add --name ssh`, and an `ssh` binary (neither is in the Docker image). Needs on the VM: system-assigned identity, `AADSSHLoginForLinux` extension, and the **Virtual Machine Administrator Login** role for the user (plain *User Login* has no sudo).

## Gotchas

- **CI runners / Node**: Ubuntu jobs in `.github/workflows/ci.yml` and `release.yml` (`docker`, `electron-linux`) use `runs-on: ubuntu-latest`. `electron-macos` and `electron-windows` stay on `macos-latest` and `windows-latest`. Actions and the Dockerfile use Node 26 (`node:26-bookworm-slim`).
- **Dev server bind**: `npm run dev`, `npm run start`, and `npm run electron:dev` listen on `127.0.0.1` only. The Docker image still uses `HOSTNAME=0.0.0.0` and sets `FLIGHTDECK_ALLOW_REMOTE=1`.
- **Profile dropdown hydration**: Saved profile names from `localStorage` are applied after mount so SSR and the first client render match; the list briefly shows env-only options until the transition runs.
- **Postgres cache**: If `DATABASE_URL` is unset or the DB is unreachable, listing secrets still works; caching is best-effort. Ensure `DATABASE_URL` and network access if you rely on cache for hot paths.
- **IAM copy**: Target profile must be a named profile (not default chain). Add profiles via Settings / `NEXT_PUBLIC_AWS_PROFILES` / `aws-saved-profiles` in localStorage.
- **IAM search**: Roles, users, and policies use **separate** match limits so heavy role results do not hide policies. Policy search uses `GetPolicy` for full ARNs, root policy names, and `path/name` forms before paginating `ListPolicies` (customer-managed / `Local` only). **Customer inline** policies are discovered by scanning roles/users with `ListRolePolicies` / `ListUserPolicies` (capped). Copying inline source creates a **customer-managed** policy of the same name on the target. Large accounts may still hit pagination caps; UI shows a truncated hint.
- **Trust policies**: Heuristic account-ID substitution may not suit every cross-account trust pattern; review in AWS after copy.
