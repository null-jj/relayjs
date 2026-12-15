import { asciiBytes, Cmd } from "@native-sdk/core"
import {
  applyTextInputEvent,
  sanitizedSingleLineTextInputEvent,
  type TextEditState,
  type TextInputEvent,
} from "@native-sdk/core/text"
import {
  decodeRecord,
  encodeRequest,
  joinBytes,
  numberBytes,
  type Operation,
  pageNumber,
  sameBytes,
} from "./wire.ts"

export interface ArtifactRow {
  readonly reference: Uint8Array
  readonly name: Uint8Array
  readonly version: Uint8Array
  readonly filename: Uint8Array
  readonly size: Uint8Array
  readonly sha256: Uint8Array
}
export interface PeerRow {
  readonly key: Uint8Array
}
export type Page = "artifacts" | "publish" | "devices" | "registry" | "history" | "settings"
export type Work = "idle" | "running" | "cancelling"
export type ExitReason = "exited" | "signaled" | "cancelled" | "rejected" | "spawn_failed"
export interface HistoryRow {
  readonly id: Uint8Array
  readonly operation: Uint8Array
  readonly status: Uint8Array
  readonly started: Uint8Array
  readonly message: Uint8Array
}
export interface Model {
  readonly page: Page
  readonly work: Work
  readonly operation: Operation
  readonly receivedDone: boolean
  readonly failed: boolean
  readonly connected: boolean
  readonly writable: boolean
  readonly seeding: boolean
  readonly registryKey: Uint8Array
  readonly identity: Uint8Array
  readonly activeStore: Uint8Array
  readonly store: TextEditState
  readonly key: TextEditState
  readonly peer: TextEditState
  readonly source: TextEditState
  readonly name: TextEditState
  readonly version: TextEditState
  readonly destination: TextEditState
  readonly bootstrap: TextEditState
  readonly quota: TextEditState
  readonly taskId: Uint8Array
  readonly history: readonly HistoryRow[]
  readonly detail: Uint8Array
  readonly artifacts: readonly ArtifactRow[]
  readonly peers: readonly PeerRow[]
  readonly artifactTotal: number
  readonly peerTotal: number
  readonly artifactOffset: number
  readonly peerOffset: number
  readonly notice: Uint8Array
  readonly progressDone: Uint8Array
  readonly progressTotal: Uint8Array
}

export type Msg =
  | { readonly kind: "history_page" }
  | { readonly kind: "settings_page" }
  | { readonly kind: "bootstrap_edit"; readonly edit: TextInputEvent }
  | { readonly kind: "quota_edit"; readonly edit: TextInputEvent }
  | { readonly kind: "select_history"; readonly id: Uint8Array }
  | { readonly kind: "choose_store" }
  | { readonly kind: "choose_source" }
  | { readonly kind: "choose_destination" }
  | { readonly kind: "retry" }
  | { readonly kind: "save_preferences" }
  | { readonly kind: "diagnostics" }
  | { readonly kind: "backup" }
  | { readonly kind: "restore" }
  | { readonly kind: "cleanup_preview" }
  | { readonly kind: "cleanup" }
  | { readonly kind: "update_check" }
  | { readonly kind: "update_stage" }
  | { readonly kind: "artifacts_page" }
  | { readonly kind: "publish_page" }
  | { readonly kind: "devices_page" }
  | { readonly kind: "registry_page" }
  | { readonly kind: "store_edit"; readonly edit: TextInputEvent }
  | { readonly kind: "key_edit"; readonly edit: TextInputEvent }
  | { readonly kind: "peer_edit"; readonly edit: TextInputEvent }
  | { readonly kind: "source_edit"; readonly edit: TextInputEvent }
  | { readonly kind: "name_edit"; readonly edit: TextInputEvent }
  | { readonly kind: "version_edit"; readonly edit: TextInputEvent }
  | { readonly kind: "destination_edit"; readonly edit: TextInputEvent }
  | { readonly kind: "create_registry" }
  | { readonly kind: "join_registry" }
  | { readonly kind: "open_registry" }
  | { readonly kind: "close_registry" }
  | { readonly kind: "refresh" }
  | { readonly kind: "trust_peer" }
  | { readonly kind: "untrust_peer" }
  | { readonly kind: "publish" }
  | { readonly kind: "fetch" }
  | { readonly kind: "mirror" }
  | { readonly kind: "seed_start" }
  | { readonly kind: "seed_stop" }
  | { readonly kind: "copy_key" }
  | { readonly kind: "copy_identity" }
  | { readonly kind: "cancel" }
  | { readonly kind: "artifact_next" }
  | { readonly kind: "artifact_previous" }
  | { readonly kind: "peer_next" }
  | { readonly kind: "peer_previous" }
  | { readonly kind: "select_artifact"; readonly reference: Uint8Array }
  | { readonly kind: "select_peer"; readonly peer: Uint8Array }
  | {
      readonly kind: "worker_line"
      readonly key: Uint8Array
      readonly line: Uint8Array
      readonly truncated: boolean
      readonly droppedBefore: number
    }
  | {
      readonly kind: "worker_exit"
      readonly key: Uint8Array
      readonly code: number
      readonly reason: ExitReason
      readonly droppedLines: number
      readonly output: Uint8Array
      readonly outputTruncated: boolean
      readonly stderrTail: Uint8Array
      readonly stderrTruncated: boolean
    }

export const viewUnbound = [
  "worker_line",
  "worker_exit",
  "page",
  "work",
  "operation",
  "receivedDone",
  "store",
  "key",
  "peer",
  "source",
  "name",
  "version",
  "destination",
  "bootstrap",
  "quota",
  "taskId",
] as const

function field(text: Uint8Array): TextEditState {
  return { text, selection: { anchor: text.length | 0, focus: text.length | 0 }, composition: null }
}
function editField(current: TextEditState, edit: TextInputEvent): TextEditState {
  const singleLine = sanitizedSingleLineTextInputEvent(edit)
  if (singleLine === null) return current
  return applyTextInputEvent(current, singleLine, 2048) ?? current
}
function initialState(): Model {
  return {
    page: "artifacts",
    work: "idle",
    operation: "status",
    receivedDone: false,
    failed: false,
    connected: false,
    writable: false,
    seeding: false,
    registryKey: asciiBytes(""),
    identity: asciiBytes(""),
    activeStore: asciiBytes(""),
    store: field(asciiBytes("")),
    key: field(asciiBytes("")),
    peer: field(asciiBytes("")),
    source: field(asciiBytes("")),
    name: field(asciiBytes("")),
    version: field(asciiBytes("")),
    destination: field(asciiBytes("")),
    bootstrap: field(asciiBytes("")),
    quota: field(asciiBytes("")),
    taskId: asciiBytes(""),
    history: [],
    detail: asciiBytes(""),
    artifacts: [],
    peers: [],
    artifactTotal: 0,
    peerTotal: 0,
    artifactOffset: 0,
    peerOffset: 0,
    notice: asciiBytes("Opening your registry"),
    progressDone: asciiBytes("0"),
    progressTotal: asciiBytes("0"),
  }
}
function start(model: Model, operation: Operation): Model {
  return {
    ...model,
    work: "running",
    operation,
    receivedDone: false,
    failed: false,
    notice: asciiBytes("Working"),
    progressDone: asciiBytes("0"),
    progressTotal: asciiBytes("0"),
  }
}
function requestBytes(model: Model): Uint8Array {
  const store =
    model.operation === "create" ||
    model.operation === "join" ||
    model.operation === "open" ||
    model.operation === "restore"
      ? model.store.text
      : model.activeStore
  return encodeRequest(asciiBytes(model.operation), [
    store,
    model.key.text,
    model.peer.text,
    model.source.text,
    model.name.text,
    model.version.text,
    model.destination.text,
    numberBytes(model.artifactOffset),
    numberBytes(model.peerOffset),
    model.bootstrap.text,
    model.quota.text,
    model.taskId,
  ])
}
export function initialModel(): [Model, Cmd<Msg>] {
  const model = start(initialState(), "status")
  return [
    model,
    Cmd.spawnEvents(
      [
        asciiBytes("relayjs-node"),
        asciiBytes("--input-type=module"),
        asciiBytes("-e"),
        asciiBytes("import(process.env.RELAY_DESKTOP_CLIENT)"),
      ],
      { key: "registry", stdin: requestBytes(model), line: "worker_line", exit: "worker_exit" },
    ),
  ]
}

function receive(model: Model, line: Uint8Array): Model {
  const record = decodeRecord(line)
  if (record === null)
    return {
      ...model,
      failed: true,
      notice: asciiBytes("Invalid backend response. Retry the operation."),
    }
  const values = record.fields
  if (sameBytes(record.kind, asciiBytes("field")) && values.length === 2) {
    if (sameBytes(values[0], asciiBytes("store"))) return { ...model, store: field(values[1]) }
    if (sameBytes(values[0], asciiBytes("source"))) return { ...model, source: field(values[1]) }
    if (sameBytes(values[0], asciiBytes("destination")))
      return { ...model, destination: field(values[1]) }
  }
  if (sameBytes(record.kind, asciiBytes("preferences")) && values.length === 2)
    return { ...model, bootstrap: field(values[0]), quota: field(values[1]) }
  if (sameBytes(record.kind, asciiBytes("detail")) && values.length === 1)
    return { ...model, detail: values[0] }
  if (
    sameBytes(record.kind, asciiBytes("history")) &&
    values.length === 5 &&
    model.history.length < 20
  ) {
    const row: HistoryRow = {
      id: values[0],
      operation: values[1],
      status: values[2],
      started: values[3],
      message: values[4],
    }
    return { ...model, history: [...model.history, row] }
  }
  if (sameBytes(record.kind, asciiBytes("state")) && values.length === 9) {
    return {
      ...model,
      activeStore: values[0],
      store: field(values[0]),
      registryKey: values[1],
      identity: values[2],
      writable: sameBytes(values[3], asciiBytes("1")),
      seeding: sameBytes(values[4], asciiBytes("1")),
      connected: values[1].length === 64,
      artifactTotal: pageNumber(values[5]),
      peerTotal: pageNumber(values[6]),
      artifactOffset: pageNumber(values[7]),
      peerOffset: pageNumber(values[8]),
      artifacts: [],
      peers: [],
    }
  }
  if (
    sameBytes(record.kind, asciiBytes("artifact")) &&
    values.length === 5 &&
    model.artifacts.length < 25
  ) {
    const artifact: ArtifactRow = {
      reference: joinBytes([values[0], values[1]], 64),
      name: values[0],
      version: values[1],
      filename: values[2],
      size: values[3],
      sha256: values[4],
    }
    return { ...model, artifacts: [...model.artifacts, artifact] }
  }
  if (
    sameBytes(record.kind, asciiBytes("peer")) &&
    values.length === 1 &&
    model.peers.length < 25
  ) {
    const peer: PeerRow = { key: values[0] }
    return { ...model, peers: [...model.peers, peer] }
  }
  if (sameBytes(record.kind, asciiBytes("progress")) && values.length === 3) {
    return { ...model, progressDone: values[0], progressTotal: values[1], notice: values[2] }
  }
  if (sameBytes(record.kind, asciiBytes("done")) && values.length === 1) {
    return { ...model, receivedDone: true, notice: model.failed ? model.notice : values[0] }
  }
  if (sameBytes(record.kind, asciiBytes("error")) && values.length === 1) {
    return { ...model, failed: true, notice: values[0] }
  }
  return {
    ...model,
    failed: true,
    notice: asciiBytes("Unexpected backend response. Retry the operation."),
  }
}
function reduce(model: Model, msg: Msg): Model {
  switch (msg.kind) {
    case "worker_line":
      if (msg.truncated || msg.droppedBefore > 0)
        return {
          ...model,
          failed: true,
          notice: asciiBytes("Backend output was interrupted. Refresh to reload it."),
        }
      return receive(model, msg.line)
    case "worker_exit": {
      if (model.work === "cancelling")
        return { ...model, work: "idle", notice: asciiBytes("Operation cancelled"), failed: false }
      if (
        msg.code !== 0 ||
        msg.reason !== "exited" ||
        msg.droppedLines > 0 ||
        msg.outputTruncated ||
        !model.receivedDone
      ) {
        return {
          ...model,
          work: "idle",
          failed: true,
          notice: model.failed
            ? model.notice
            : asciiBytes(
                "The registry backend could not complete this operation. Check the application log and retry.",
              ),
        }
      }
      return { ...model, work: "idle" }
    }
    case "history_page":
      return model.work === "idle"
        ? start({ ...model, page: "history", history: [], taskId: asciiBytes("") }, "history")
        : model
    case "settings_page":
      return { ...model, page: "settings" }
    case "artifacts_page":
      return { ...model, page: "artifacts" }
    case "publish_page":
      return { ...model, page: "publish" }
    case "devices_page":
      return { ...model, page: "devices" }
    case "registry_page":
      return { ...model, page: "registry" }
    default:
      break
  }
  if (model.work !== "idle") return model
  switch (msg.kind) {
    case "bootstrap_edit":
      return { ...model, bootstrap: editField(model.bootstrap, msg.edit) }
    case "quota_edit":
      return { ...model, quota: editField(model.quota, msg.edit) }
    case "select_history":
      return {
        ...model,
        taskId: msg.id,
        notice: asciiBytes(
          "Retry reuses the original transfer paths. Existing files are never replaced.",
        ),
      }
    case "choose_store":
      return start(model, "choose_store")
    case "choose_source":
      return start(model, "choose_source")
    case "choose_destination":
      return start(model, "choose_destination")
    case "retry":
      return start(model, "retry")
    case "save_preferences":
      return start(model, "preferences")
    case "diagnostics":
      return start(model, "diagnostics")
    case "backup":
      return start(model, "backup")
    case "restore":
      return start(model, "restore")
    case "cleanup_preview":
      return start(model, "cleanup_preview")
    case "cleanup":
      return start(model, "cleanup")
    case "update_check":
      return start(model, "update_check")
    case "update_stage":
      return start(model, "update_stage")
    case "store_edit":
      return { ...model, store: editField(model.store, msg.edit) }
    case "key_edit":
      return { ...model, key: editField(model.key, msg.edit) }
    case "peer_edit":
      return { ...model, peer: editField(model.peer, msg.edit) }
    case "source_edit":
      return { ...model, source: editField(model.source, msg.edit) }
    case "name_edit":
      return { ...model, name: editField(model.name, msg.edit) }
    case "version_edit":
      return { ...model, version: editField(model.version, msg.edit) }
    case "destination_edit":
      return { ...model, destination: editField(model.destination, msg.edit) }
    case "create_registry":
      return start({ ...model, artifactOffset: 0, peerOffset: 0 }, "create")
    case "join_registry":
      return start({ ...model, artifactOffset: 0, peerOffset: 0 }, "join")
    case "open_registry":
      return start({ ...model, artifactOffset: 0, peerOffset: 0 }, "open")
    case "close_registry":
      return start(model, "close")
    case "refresh":
      return start(model, "refresh")
    case "trust_peer":
      return start(model, "trust")
    case "untrust_peer":
      return start(model, "untrust")
    case "publish":
      return start(model, "publish")
    case "fetch":
      return start(model, "fetch")
    case "mirror":
      return start(model, "mirror")
    case "seed_start":
      return start(model, "seed_start")
    case "seed_stop":
      return start(model, "seed_stop")
    case "artifact_next":
      return start(
        {
          ...model,
          artifactOffset:
            model.artifactOffset < 999975 ? model.artifactOffset + 25 : model.artifactOffset,
        },
        "status",
      )
    case "artifact_previous":
      return start(
        { ...model, artifactOffset: model.artifactOffset >= 25 ? model.artifactOffset - 25 : 0 },
        "status",
      )
    case "peer_next":
      return start(
        {
          ...model,
          peerOffset: model.peerOffset < 999975 ? model.peerOffset + 25 : model.peerOffset,
        },
        "status",
      )
    case "peer_previous":
      return start(
        { ...model, peerOffset: model.peerOffset >= 25 ? model.peerOffset - 25 : 0 },
        "status",
      )
    case "select_artifact": {
      const artifact = model.artifacts.find((row) => sameBytes(row.reference, msg.reference))
      if (artifact === undefined) return model
      return {
        ...model,
        name: field(artifact.name),
        version: field(artifact.version),
        notice: asciiBytes("Choose an output path, then download or keep an offline copy."),
      }
    }
    case "select_peer": {
      const peer = model.peers.find((row) => sameBytes(row.key, msg.peer))
      return peer === undefined ? model : { ...model, peer: field(peer.key) }
    }
    default:
      return model
  }
}

export function update(model: Model, msg: Msg): Model | [Model, Cmd<Msg>] {
  if (msg.kind === "copy_key") return [model, Cmd.clipboardWrite(model.registryKey)]
  if (msg.kind === "copy_identity") return [model, Cmd.clipboardWrite(model.identity)]
  if (msg.kind === "cancel") {
    if (model.work !== "running") return model
    return [
      { ...model, work: "cancelling", notice: asciiBytes("Cancelling and cleaning up") },
      Cmd.cancel("registry"),
    ]
  }
  const next = reduce(model, msg)
  if (model.work === "idle" && next.work === "running") {
    return [
      next,
      Cmd.spawnEvents(
        [
          asciiBytes("relayjs-node"),
          asciiBytes("--input-type=module"),
          asciiBytes("-e"),
          asciiBytes("import(process.env.RELAY_DESKTOP_CLIENT)"),
        ],
        { key: "registry", stdin: requestBytes(next), line: "worker_line", exit: "worker_exit" },
      ),
    ]
  }
  return next
}

export function busy(model: Model): boolean {
  return model.work !== "idle"
}
export function cancelDisabled(model: Model): boolean {
  return model.work !== "running"
}
export function noRegistry(model: Model): boolean {
  return !model.connected
}
export function artifactsPage(model: Model): boolean {
  return model.page === "artifacts"
}
export function publishPage(model: Model): boolean {
  return model.page === "publish"
}
export function devicesPage(model: Model): boolean {
  return model.page === "devices"
}
export function registryPage(model: Model): boolean {
  return model.page === "registry"
}
export function actionsDisabled(model: Model): boolean {
  return model.work !== "idle" || !model.connected
}
export function publishDisabled(model: Model): boolean {
  return model.work !== "idle" || !model.connected || !model.writable
}
export function previousArtifactsDisabled(model: Model): boolean {
  return model.work !== "idle" || model.artifactOffset === 0
}
export function nextArtifactsDisabled(model: Model): boolean {
  return (
    model.work !== "idle" || model.artifactOffset + model.artifacts.length >= model.artifactTotal
  )
}
export function previousPeersDisabled(model: Model): boolean {
  return model.work !== "idle" || model.peerOffset === 0
}
export function nextPeersDisabled(model: Model): boolean {
  return model.work !== "idle" || model.peerOffset + model.peers.length >= model.peerTotal
}
export function storeText(model: Model): Uint8Array {
  return model.store.text
}
export function keyText(model: Model): Uint8Array {
  return model.key.text
}
export function peerText(model: Model): Uint8Array {
  return model.peer.text
}
export function sourceText(model: Model): Uint8Array {
  return model.source.text
}
export function nameText(model: Model): Uint8Array {
  return model.name.text
}
export function versionText(model: Model): Uint8Array {
  return model.version.text
}
export function destinationText(model: Model): Uint8Array {
  return model.destination.text
}

export function historyPage(model: Model): boolean {
  return model.page === "history"
}
export function settingsPage(model: Model): boolean {
  return model.page === "settings"
}
export function bootstrapText(model: Model): Uint8Array {
  return model.bootstrap.text
}
export function quotaText(model: Model): Uint8Array {
  return model.quota.text
}
export function retryDisabled(model: Model): boolean {
  return model.work !== "idle" || model.taskId.length === 0
}
