import { appendFile, mkdir, readFile, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { GiteaError, type ReviewTarget } from "./gitea"
import { digest, loadSnapshot, stateDirectory, unreadPages } from "./review-state"

export type ReviewMode = "submit" | "draft"

export type ReviewToolName =
  | "gitea-pr-diff"
  | "gitea-incremental-diff"
  | "gitea-pr-files"
  | "gitea-review"

export interface ToolTraceEvent {
  tool: ReviewToolName
  ok: boolean
  code?: string
  detail?: string
}

const KNOWN_CODE = /^([A-Z][A-Z0-9_]{2,40}):\s*(.*)$/s
const URL_CREDENTIALS = /(https?:\/\/)[^/\s@]+@/gi

function cleanText(value: string, max = 180) {
  const text = value
    .replace(URL_CREDENTIALS, "$1<redacted>@")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

export function tracePath(runID = process.env.OPENCODE_REVIEW_RUN_ID) {
  if (!runID) return undefined
  return join(stateDirectory(), `trace-${digest(runID)}.jsonl`)
}

export function summarizeToolError(error: unknown): { code?: string; detail: string } {
  if (error instanceof GiteaError) {
    const match = error.message.match(/^Gitea API (\d+) for ([^:\s]+):\s*(.*)$/s)
    const endpoint = match?.[2] ?? "API"
    const rawDetail = match?.[3]?.trim() ?? ""
    let serverMessage = ""
    if (rawDetail) {
      try {
        const parsed = JSON.parse(rawDetail) as { message?: unknown }
        if (typeof parsed?.message === "string") serverMessage = cleanText(parsed.message, 120)
      } catch {
        // Ignore non-JSON or HTML error bodies to keep diagnostics concise and safe.
      }
    }
    const detail = serverMessage
      ? `Gitea API ${error.status} for ${endpoint}: ${serverMessage}`
      : `Gitea API ${error.status} for ${endpoint}`
    return { code: `GITEA_API_${error.status}`, detail: cleanText(detail, 200) }
  }
  const message = error instanceof Error ? error.message : String(error)
  const coded = message.match(KNOWN_CODE)
  if (coded) return { code: coded[1], detail: cleanText(`${coded[1]}: ${coded[2]}`, 200) }
  const name = error instanceof Error && error.name ? error.name : "Error"
  const firstLine = message.split(/\r?\n/, 1)[0] ?? ""
  return { code: name, detail: cleanText(firstLine ? `${name}: ${firstLine}` : name, 180) }
}

export async function recordToolEvent(event: ToolTraceEvent, runID?: string) {
  const path = tracePath(runID)
  if (!path) return
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await appendFile(path, `${JSON.stringify(event)}\n`, { mode: 0o600 })
  } catch {
    // Diagnostic tracing must never break tool execution.
  }
}

export async function traceTool<T>(tool: ReviewToolName, fn: () => Promise<T>): Promise<T> {
  try {
    const result = await fn()
    await recordToolEvent({ tool, ok: true })
    return result
  } catch (error) {
    await recordToolEvent({ tool, ok: false, ...summarizeToolError(error) })
    throw error
  }
}

export async function readToolTrace(runID: string): Promise<ToolTraceEvent[]> {
  const path = tracePath(runID)
  if (!path) return []
  try {
    const content = await readFile(path, "utf8")
    const events: ToolTraceEvent[] = []
    for (const line of content.split("\n")) {
      if (!line.trim()) continue
      try {
        const parsed = JSON.parse(line) as ToolTraceEvent
        if (parsed && typeof parsed.tool === "string" && typeof parsed.ok === "boolean") events.push(parsed)
      } catch {
        // Ignore partial or malformed lines.
      }
    }
    return events
  } catch {
    return []
  }
}

export async function cleanupToolTrace(runID: string) {
  const path = tracePath(runID)
  if (path) await rm(path, { force: true })
}

export function summarizeToolCounts(events: ToolTraceEvent[]) {
  if (!events.length) return "none (OpenCode did not invoke any review tool)"
  const counts = new Map<string, { ok: number; failed: number }>()
  for (const event of events) {
    const entry = counts.get(event.tool) ?? { ok: 0, failed: 0 }
    if (event.ok) entry.ok++
    else entry.failed++
    counts.set(event.tool, entry)
  }
  return [...counts.entries()].map(([tool, count]) => {
    const parts = [count.ok ? `${count.ok} ok` : "", count.failed ? `${count.failed} failed` : ""].filter(Boolean)
    return `${tool} (${parts.join(", ")})`
  }).join(", ")
}

function hintForError(error: ToolTraceEvent, mode: ReviewMode): string | undefined {
  const code = error.code ?? ""
  if (code === "GITEA_API_401" || code === "GITEA_API_403") {
    return mode === "draft"
      ? "Check GITEA_TOKEN permissions and repository access (draft mode needs read:user, write:repository, and write:issue)."
      : "Check GITEA_TOKEN permissions and repository access (needs read:user and write:repository)."
  }
  if (code === "GITEA_API_404") {
    return "Check GITEA_SERVER_URL, REPO_OWNER, REPO_NAME, PR_NUMBER, and whether GITEA_TOKEN can access this repository."
  }
  if (code === "INVALID_REVIEW_COMMENT") {
    return "The model sent a file path or line number outside the reviewed diff to gitea-review."
  }
  if (code === "REVIEW_INCOMPLETE") {
    return "The model called gitea-review before reading every diff page."
  }
  if (code === "SNAPSHOT_REQUIRED") {
    return "The model called gitea-review before fetching the PR diff."
  }
  if (code.startsWith("DRAFT_")) {
    return "Inspect any existing pending review on the PR Files page and keep the persisted state directory before retrying."
  }
  if (code === "SUBMISSION_UNKNOWN") {
    return "The server may already have accepted the review. Check the PR before rerunning."
  }
  if (code === "PR_CHANGED" || code === "PR_CLOSED") {
    return "Verify the PR is still open and retry on the current commit."
  }
  if (code === "TEMPLATE_UNAVAILABLE" || code.startsWith("RULES_")) {
    return "Fix the configured REVIEW_TEMPLATE, REVIEW_RULES, or REVIEW_RULES_FILE setting and rerun."
  }
  return undefined
}

export async function formatUnconfirmedDiagnostics(options: {
  mode: ReviewMode
  target: ReviewTarget
  state: string
  runID: string
  hasReceipt: boolean
}) {
  const { mode, target, state, runID, hasReceipt } = options
  const events = await readToolTrace(runID)
  const snapshot = await loadSnapshot(target.server, target, runID).catch(() => undefined)
  const unread = snapshot?.pages
    ? await unreadPages(target.server, target, snapshot.pages, runID).catch(() => [])
    : []
  const prURL = mode === "draft"
    ? `${target.server}/${target.owner}/${target.repo}/pulls/${target.pull_number}/files`
    : `${target.server}/${target.owner}/${target.repo}/pulls/${target.pull_number}`
  const lines = [
    `  Target PR: ${prURL}`,
    `  Persisted state: ${state}`,
    `  Tools called: ${summarizeToolCounts(events)}`,
  ]
  if (snapshot?.pages) {
    const read = snapshot.pages - unread.length
    lines.push(`  Diff pages read: ${read}/${snapshot.pages}${unread.length ? ` (unread: ${unread.join(", ")})` : ""}`)
  }
  const lastReviewError = [...events].reverse().find(event => event.tool === "gitea-review" && !event.ok)
  const lastError = lastReviewError ?? [...events].reverse().find(event => !event.ok)
  if (lastError) {
    lines.push(`  Last tool error (${lastError.tool}): ${lastError.detail ?? lastError.code ?? "unknown error"}`)
  }
  if (hasReceipt) {
    lines.push(`  Receipt state: a receipt file existed, but its status or fields did not satisfy ${mode} mode.`)
  }
  const hints: string[] = []
  if (!events.length) {
    hints.push("Verify MODEL matches an exact <provider>/<model> ID from `opencode models` (for OpenCode Go, e.g. `opencode-go/deepseek-v4.1-flash`) and that provider credentials (such as OPENCODE_API_KEY or mounted auth) are configured.")
    hints.push("Verify the selected model/provider supports tool calling and did not only print a plain-text reply.")
    hints.push("If OPENCODE_CONFIG_DIR was customized, ensure it includes agents/code-review.md and the review tools/plugins (prefer OPENCODE_CONFIG to override only opencode.json).")
  } else if (lastError) {
    const specific = hintForError(lastError, mode)
    if (specific) hints.push(specific)
  } else if (snapshot?.pages && unread.length) {
    hints.push(`The model stopped after reading ${snapshot.pages - unread.length} of ${snapshot.pages} diff pages without calling gitea-review.`)
  } else if (!events.some(event => event.tool === "gitea-review")) {
    hints.push("The model read the PR but exited without calling gitea-review (it may have printed the review as plain text or stopped early on the selected model/provider).")
  }
  hints.push("Rerun with OPENCODE_PRINT_LOGS=true OPENCODE_LOG_LEVEL=DEBUG to inspect model/provider resolution and tool calls (redact API keys and PR content before sharing logs).")
  lines.push("  Next steps:")
  for (const hint of hints) lines.push(`    - ${hint}`)
  return lines.join("\n")
}
