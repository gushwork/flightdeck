/** The text behind every info icon on the AKS page: what a setting does, what each change leads to, and what it interrupts. */
import type { Downtime } from "./downtime";
import { CHANNEL_TEXT, NODE_OS_TEXT } from "./manage-plan";

export interface Help {
  what: string;
  /** [the change, what happens then] */
  change?: [string, string][];
  downtime?: Downtime;
}

const define = <K extends string>(help: Record<K, Help>) => help;

export const HELP = define({
  // Runner sets
  labels: {
    what: "The names a workflow puts in runs-on to pick these runners.",
    change: [
      ["Add one", "GitHub also sends jobs that ask for that name here."],
      ["Remove one", "Jobs that ask for it wait, unless another runner has the same name. GitHub cancels a job that has waited 24 hours."],
    ],
    downtime: { kind: "down", text: "The set has to be paused and empty first, because GitHub must register it again. New jobs wait until you resume it." },
  },
  pauseSet: {
    what: "Stops this runner set from taking new jobs. Its limits are saved and come back when you resume.",
    downtime: { kind: "down", text: "New jobs wait in GitHub until you resume. Jobs that are running finish normally. GitHub cancels a job that has waited 24 hours." },
  },
  helmValues: {
    what: "Copies the settings the cluster uses now, in the format of your Helm values file. Paste them there after a change on this page. Otherwise the next Helm upgrade fails or undoes your change.",
    change: [["Copy", "Nothing changes in the cluster."]],
  },
  keepReady: {
    what: "How many runners are always on and waiting, on top of the ones that have a job.",
    change: [
      ["Higher", "More jobs start at once, but the waiting runners take space on your nodes."],
      ["0", "No runner waits. Each job first waits for a runner to start."],
    ],
    downtime: { kind: "wait", text: "Saving reconnects the set to GitHub, so a new job can wait a few seconds. Running jobs are not touched." },
  },
  runAtMost: {
    what: "The most runners this set may have at the same time, so also the most jobs at once.",
    change: [
      ["Higher", "More jobs run side by side, if the nodes have space for them."],
      ["Lower", "More jobs wait when it is busy. Running jobs finish normally."],
      ["0", "No new job starts on this set."],
    ],
    downtime: { kind: "wait", text: "Saving reconnects the set to GitHub, so a new job can wait a few seconds. Running jobs are not touched." },
  },
  cpuReserved: {
    what: "Processor power set aside for each runner, even when it is idle. 1 is one full vCPU. This decides how many runners fit on a node.",
    change: [
      ["Higher", "Jobs keep their speed when the node is busy, but fewer runners fit."],
      ["Lower", "More runners fit, but jobs slow each other down when they are all busy."],
    ],
    downtime: { kind: "wait", text: "If it is set too high for your nodes, fewer jobs run at once and the rest wait." },
  },
  cpuMost: {
    what: "The most processor power one job may use when the node has some to spare.",
    change: [
      ["Higher", "A heavy job can finish sooner, but can slow down its neighbours."],
      ["Lower", "Heavy jobs take longer. They are slowed down, not stopped."],
      ["Empty", "A job may use everything that is free on the node."],
    ],
  },
  memoryReserved: {
    what: "Memory set aside for each runner, even when it is idle. This also decides how many runners fit on a node.",
    change: [
      ["Higher", "Each job is sure of more memory, but fewer runners fit."],
      ["Lower", "More runners fit, but a node can run out of memory if several jobs grow at the same time. Kubernetes then stops some of them."],
    ],
    downtime: { kind: "stops", text: "If it is set far below what jobs really use, a full node can stop jobs." },
  },
  memoryMost: {
    what: "The most memory one job may use. A job that goes over it is stopped at once and shows as failed.",
    change: [
      ["Higher", "Big jobs, such as builds, can finish. A few big jobs together can fill the node."],
      ["Lower", "Protects the other jobs, but big jobs fail."],
      ["Empty", "A single job can use up all the memory on the node."],
    ],
    downtime: { kind: "stops", text: "If it is set lower than a job needs, that job fails every time." },
  },
  image: {
    what: "The ready-made system each runner starts from, with the GitHub runner program and your tools already in it.",
    change: [["Another image", "New runners start from it. Tools that are missing from it make jobs fail."]],
    downtime: { kind: "risk", text: "If the name is wrong or the image cannot be downloaded, no new job starts until you change it back." },
  },
  pullPolicy: {
    what: "When a node checks whether there is a newer version of the image.",
    change: [
      ["For every runner", "You always get the newest build. If the image registry is down, new runners cannot start."],
      ["Only on a new node", "Runners also start when the registry is down, but a node keeps using the old build it already has."],
    ],
  },
  runnerPool: {
    what: "Which group of nodes these runners use.",
    change: [
      ["Any pool", "Runners go wherever there is space, except on pools with a taint."],
      ["One pool", "Runners only use that pool, for example one with bigger machines. They wait when it is full, even if other pools have space."],
    ],
    downtime: { kind: "wait", text: "If the pool you choose is full or has no nodes, new jobs wait." },
  },
  spread: {
    what: "Shares the runners out over your nodes instead of filling one first.",
    change: [
      ["On", "If one node fails, fewer jobs are lost."],
      ["Off", "Kubernetes chooses. With autoscaling, nodes can empty sooner, which saves money."],
    ],
  },
  keepNode: {
    what: "Tells autoscaling not to remove a node while one of these runners is on it.",
    change: [
      ["On", "Jobs are safe from autoscaling. A waiting runner also keeps its node on, which you pay for."],
      ["Off", "Autoscaling could remove a node in the middle of a job, so this page does not allow autoscaling without it."],
    ],
  },

  // Nodes
  space: {
    what: "A node is one virtual machine. The bar shows its processor power: what is set aside, and by what. A runner reserves its share even when its job uses less, so “actually in use” is usually lower.",
  },
  limitNode: {
    what: "Sets the most runners this node may hold, even when it has space for more. Flightdeck fills the rest with idle placeholders.",
    change: [
      ["Lower", "Each job here gets more of the machine. New runners go to another node, or wait."],
      ["0", "No new runner starts here."],
      ["Remove limit", "The node fills up again as far as its size allows."],
    ],
    downtime: { kind: "wait", text: "When the other nodes are full, new jobs wait. Running jobs are never stopped by a limit." },
  },
  pauseNode: {
    what: "Stops new runners from starting on this node. Use it to empty a node before you restart or remove it.",
    change: [["Resume node", "The node takes new runners again."]],
    downtime: { kind: "wait", text: "Running jobs finish. New jobs use the other nodes, and wait if those are full or paused too." },
  },
  restartNode: {
    what: "Restarts this virtual machine. Use it when the node acts strangely, for example when jobs hang or its disk is full.",
    downtime: { kind: "risk", text: "The node is away for a few minutes. Pause it first and let it empty. If it also runs the runner controller, no new job starts on the whole cluster until it is back." },
  },
  removeNode: {
    what: "Deletes this virtual machine for good. The pool gets one node smaller, so you pay less.",
    change: [["Undo", "Scale the pool up again. You get a new, empty node."]],
    downtime: { kind: "risk", text: "Fewer jobs run at once from then on. If it also runs the runner controller, new jobs wait a few minutes while that moves." },
  },

  // Node pools
  pools: {
    what: "A pool is a group of identical nodes. Every node in it has the same machine size and settings. Add a second pool when some jobs need bigger or cheaper machines.",
  },
  scalePool: {
    what: "Changes how many nodes the pool has. This is your main control over both cost and how many jobs run at once.",
    change: [
      ["More nodes", "More jobs run at once and the bill goes up. A new node takes a few minutes."],
      ["Fewer nodes", "The bill goes down and more jobs wait when it is busy."],
    ],
    downtime: { kind: "risk", text: "Adding nodes interrupts nothing. For fewer nodes, everything must be paused and empty first, because Azure chooses which nodes go." },
  },
  scaling: {
    what: "Who decides how many nodes there are.",
    change: [
      ["Fixed number", "You do. The cost stays the same, busy or not."],
      ["Scale by itself", "Azure adds nodes when runners have no space and removes nodes that stay mostly empty. You pay less in quiet times."],
    ],
    downtime: { kind: "wait", text: "With “Scale by itself”, a job can wait a few minutes for a new node." },
  },
  minNodes: {
    what: "Azure never goes below this many nodes, even when nothing runs.",
    change: [
      ["Higher", "Jobs start faster in quiet times, and you pay more."],
      ["Lower", "You pay less, but the first jobs wait for a node to start."],
    ],
  },
  maxNodes: {
    what: "Azure never goes above this many nodes. This is also the limit on your bill.",
    change: [
      ["Higher", "Busy times are handled faster, and can cost more."],
      ["Lower", "The cost stays down, but jobs wait once all nodes are full."],
    ],
  },
  nodeCount: {
    what: "How many virtual machines the pool has. You pay for each one by the hour, even when it is idle.",
    change: [
      ["Higher", "More jobs run at once and the bill goes up."],
      ["Lower", "The bill goes down and more jobs wait when it is busy."],
    ],
  },
  poolSettings: {
    what: "Labels, taints, and how Azure replaces nodes in an update. Saving these does not replace or restart a node.",
  },
  nodeLabels: {
    what: "Tags on every node in this pool, written as name=value. They only help you or other tools find these nodes. They are not the labels a workflow uses in runs-on.",
    change: [["Add or remove", "Runners are not affected, unless something else in your cluster picks nodes by these labels."]],
  },
  taints: {
    what: "A “keep out” sign on a pool, written as name=value:NoSchedule. Only runner sets that chose this pool in their settings may start there. Use it to save big or costly machines for the jobs that need them.",
    change: [
      ["Add one", "Other runners no longer start on this pool. Runners already there keep running."],
      ["Remove one", "Every runner set may use the pool again."],
      ["PreferNoSchedule", "A softer sign: others only start here when there is no space elsewhere."],
    ],
    downtime: { kind: "wait", text: "Runner sets that are kept out have less space, so their jobs can wait." },
  },
  maxSurge: {
    what: "How many temporary extra nodes Azure starts during an update. It is also how many nodes are replaced at the same time.",
    change: [
      ["Higher", "Updates finish sooner, but more nodes empty at once. 100% replaces the whole pool together, so every job on it can stop at the same moment."],
      ["Lower", "Updates take longer, but the other nodes keep working. 1 replaces one node at a time."],
    ],
    downtime: { kind: "stops", text: "Only during an update. A high number means more jobs stop together. The extra nodes are paid for while they exist." },
  },
  drain: {
    what: "How long an update waits for a node to shut down everything on it. It does not make Azure wait for a job to finish: jobs are told to stop straight away.",
    change: [
      ["Higher", "An update is more patient with something that shuts down slowly."],
      ["Lower", "An update gives up sooner. A stopped update leaves part of the pool on the old version."],
    ],
  },
  nodeImage: {
    what: "Replaces every node with one that has the newest system and security fixes. The Kubernetes version stays the same.",
    downtime: { kind: "down", text: "The nodes must be paused and empty first, and take no jobs until all of them are replaced." },
  },
  deletePool: {
    what: "Deletes this group of nodes and all its virtual machines. You stop paying for them.",
    change: [["Undo", "Not possible, but you can add a pool with the same settings."]],
    downtime: { kind: "risk", text: "Fewer jobs run at once from then on. The pool must be paused and empty first." },
  },
  addPool: {
    what: "Adds a group of nodes next to the ones you have. Your current nodes and jobs are not touched. You pay for the new nodes as soon as they start.",
  },
  poolName: { what: "A short name to recognise the pool by. It cannot be changed later." },
  vmSize: {
    what: "The kind of virtual machine. The number after the first letter is its vCPU count: D4 has 4 and D8 has 8. D sizes have about 4 GB of memory for each vCPU, E sizes about 8 GB.",
    change: [
      ["Bigger", "Each node holds more or heavier runners and costs more."],
      ["Later", "The size of a pool cannot be changed. Add a new pool and delete the old one."],
    ],
  },
  poolMode: {
    what: "What may run on these nodes.",
    change: [
      ["Runners", "Only your runners. The usual choice for an extra pool, and it can go down to 0 nodes."],
      ["Cluster services and runners", "Also the services Kubernetes itself needs. The cluster needs at least one pool like this, with at least one node."],
    ],
  },
  disk: {
    what: "Storage on each node for the system, runner images and the files of running jobs. Empty uses Azure's default for the size.",
    change: [
      ["Bigger", "More space for large builds and images. It can cost more."],
      ["Smaller", "The disk can fill up. Kubernetes then removes runners from the node, and their jobs fail."],
      ["Later", "It cannot be changed. You would need a new pool."],
    ],
  },
  os: {
    what: "The Linux version on the node itself. Jobs run inside the runner image, so they normally notice no difference.",
    change: [
      ["Azure Linux", "Microsoft's own small Linux, made for AKS."],
      ["Ubuntu", "Choose it if you need a tool or driver that only supports Ubuntu."],
    ],
  },
  spot: {
    what: "Uses machines Azure has left over, at a much lower price. Only runner sets that chose this pool run on it.",
    change: [["Later", "A pool cannot switch between Spot and normal nodes."]],
    downtime: { kind: "stops", text: "Azure can take a Spot node back at any moment, and the jobs on it stop. Use it only for jobs you can run again." },
  },

  // Cluster
  power: {
    what: "Turns the whole cluster off or on. While it is off you do not pay for its nodes. Your settings are kept for up to 12 months.",
    change: [
      ["Stop", "Every node is shut down."],
      ["Start", "The nodes come back in a few minutes. Paused runner sets stay paused."],
    ],
    downtime: { kind: "down", text: "No job runs until you start it again. If Azure is short of machines in your region, the cluster may not start when you need it." },
  },
  version: {
    what: "The version of Kubernetes, the system that runs your nodes and runners. Azure supports each version for a limited time.",
    change: [
      ["Upgrade", "You get fixes and stay supported. It cannot be undone, and your runner controller has to support the new version."],
      ["Wait", "Nothing changes for now. When a version is no longer supported, Azure upgrades the cluster by itself."],
    ],
    downtime: { kind: "down", text: "Runner sets must be paused and empty first, and no job runs until every node is replaced." },
  },
  autoUpdates: {
    what: "Lets Azure install updates without you. Kubernetes and the system on the nodes are set separately.",
    downtime: { kind: "stops", text: "Azure replaces nodes to update them and does not wait for jobs. Set an update window at a quiet time." },
  },
  kubernetesUpdates: {
    what: "Which new Kubernetes versions Azure installs by itself.",
    change: [
      [CHANNEL_TEXT.none, "You upgrade yourself. Azure only steps in when your version is no longer supported."],
      [CHANNEL_TEXT.patch, "Small fixes within the version you have. The safest automatic choice."],
      [CHANNEL_TEXT.stable, "Also moves to new versions, but stays one behind the newest."],
      [CHANNEL_TEXT.rapid, "Always the newest version. Your runner controller may not support it yet."],
      [CHANNEL_TEXT["node-image"], "An old option that Azure advises against. Use “Node system” instead."],
    ],
    downtime: { kind: "stops", text: "With anything but “Off”, Azure replaces the nodes for each update, which stops the jobs on them." },
  },
  nodeUpdates: {
    what: "How the Linux system on each node gets its fixes.",
    change: [
      [NODE_OS_TEXT.None, "No fixes at all until you choose “Update node image” yourself."],
      [NODE_OS_TEXT.Unmanaged, "Each node installs fixes about once a day. Some only work after you restart the node."],
      [NODE_OS_TEXT.SecurityPatch, "Mostly installed without replacing nodes. Some fixes do need new nodes."],
      [NODE_OS_TEXT.NodeImage, "Every node is replaced about once a week. The most complete, and the most interruptions."],
    ],
    downtime: {
      kind: "stops",
      text: `“${NODE_OS_TEXT.SecurityPatch}” and “${NODE_OS_TEXT.NodeImage}” stop the jobs on a node when it is replaced. Switching to or from “${NODE_OS_TEXT.Unmanaged}” rebuilds every node at once.`,
    },
  },
  updateWindow: {
    what: "The weekly time in which Azure may start automatic updates. Choose hours when few jobs run.",
    change: [
      ["Set one", "Interrupts nothing now. Updates then start only in these hours, and stop the jobs on each node they replace. Azure can still make an exception for an urgent fix."],
      ["Remove it", "Azure can replace a node at any time, day or night, and stop the jobs on it."],
    ],
  },
  windowStart: {
    what: "When the window opens, in the time zone shown. An update that has started may run on after the window closes.",
  },
  windowHours: {
    what: "How long Azure may keep starting updates.",
    change: [
      ["Longer", "Every node is more likely to be updated in the same week."],
      ["Shorter", "Updates stay closer to the time you chose. Azure needs at least 4 hours."],
    ],
  },
  autoscaling: {
    what: "How quickly Azure removes nodes that are hardly used. It only matters for pools set to “Scale by itself”, and it applies to all of them.",
    change: [["Change", "Used straight away by every pool that scales by itself. Pools with a fixed number of nodes do not notice."]],
  },
  unneeded: {
    what: "How long a node must be mostly empty before Azure removes it.",
    change: [
      ["Longer", "Nodes stay ready for the next jobs, and cost more."],
      ["Shorter", "You pay less, but jobs wait more often for a new node."],
    ],
  },
  afterAdd: {
    what: "How long after adding a node Azure waits before it removes any node.",
    change: [
      ["Longer", "Fewer nodes come and go when jobs arrive in waves."],
      ["Shorter", "Extra nodes disappear sooner after a busy moment."],
    ],
  },
  threshold: {
    what: "When a node counts as mostly empty: less than this share of its CPU and memory is reserved.",
    change: [
      ["Higher", "Nodes are removed even when they are partly used, so you pay less."],
      ["Lower", "Only nearly empty nodes are removed."],
    ],
  },
  tier: {
    what: "What Azure promises about the control plane, the part of Kubernetes that Azure runs for you. While it is down, running jobs go on but no new runner starts.",
    change: [
      ["Free", "No promise about uptime. Meant for clusters with fewer than 10 nodes."],
      ["Standard", "A promise of at least 99.9% uptime, for an extra price each hour the cluster exists."],
    ],
  },
});

export type HelpId = keyof typeof HELP;
