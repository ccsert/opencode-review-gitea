import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GiteaError, type ReviewTarget } from "../lib/gitea"
import { markPageRead, saveSnapshot } from "../lib/review-state"
import {
  cleanupToolTrace,
  formatUnconfirmedDiagnostics,
  summarizeToolError,
  tracePath,
  traceTool,
} from "../lib/run-diagnostics"

const tempDirs: string[] = []
const originalStateDir = process.env.OPENCODE_REVIEW_STATE_DIR
const originalRunID = process.env.OPENCODE_REVIEW_RUN_ID

function setupRun() {
  const dir = mkdtempSync(join(tmpdir(), "run-diagnostics-"))
  tempDirs.push(dir)
  const runID = `run-${crypto.randomUUID()}`
  process.env.OPENCODE_REVIEW_STATE_DIR = dir
  process.env.OPENCODE_REVIEW_RUN_ID = runID
  return { dir, runID }
}

afterEach(() => {
  if (originalStateDir === undefined) delete process.env.OPENCODE_REVIEW_STATE_DIR
  else process.env.OPENCODE_REVIEW_STATE_DIR = originalStateDir
  if (originalRunID === undefined) delete process.env.OPENCODE_REVIEW_RUN_ID
  else process.env.OPENCODE_REVIEW_RUN_ID = originalRunID
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const target: ReviewTarget = {
  server: "https://gitea.example.com",
  owner: "org",
  repo: "app",
  pull_number: 42,
}

test("summarizeToolError extracts safe Gitea API details and redacts URL credentials", () => {
  const giteaJson = summarizeToolError(new GiteaError(
    'Gitea API 403 for /repos/org/app/pulls/42/reviews: {"message":"token does not have required scope"}',
    403,
  ))
  expect(giteaJson).toEqual({
    code: "GITEA_API_403",
    detail: "Gitea API 403 for /repos/org/app/pulls/42/reviews: token does not have required scope",
  })

  const giteaHtml = summarizeToolError(new GiteaError(
    "Gitea API 502 for /repos/org/app/pulls/42: <html><body>Bad Gateway</body></html>",
    502,
  ))
  expect(giteaHtml).toEqual({
    code: "GITEA_API_502",
    detail: "Gitea API 502 for /repos/org/app/pulls/42",
  })

  const credentialLeak = summarizeToolError(new Error("fetch failed for https://bot:super-secret@gitea.example.com/api"))
  expect(credentialLeak.detail).not.toContain("super-secret")
  expect(credentialLeak.detail).toContain("https://<redacted>@gitea.example.com/api")
})

test("formatUnconfirmedDiagnostics reports when no review tool ran", async () => {
  const { dir, runID } = setupRun()
  const output = await formatUnconfirmedDiagnostics({ mode: "submit", target, state: dir, runID, hasReceipt: false })
  expect(output).toContain("Target PR: https://gitea.example.com/org/app/pulls/42")
  expect(output).toContain(`Persisted state: ${dir}`)
  expect(output).toContain("Tools called: none")
  expect(output).toContain("opencode-go/deepseek-v4.1-flash")
  expect(output).toContain("OPENCODE_API_KEY")
  expect(output).toContain("OPENCODE_CONFIG_DIR")
  expect(output).toContain("OPENCODE_PRINT_LOGS=true OPENCODE_LOG_LEVEL=DEBUG")
})

test("formatUnconfirmedDiagnostics reports unread diff pages when model stops early", async () => {
  const { dir, runID } = setupRun()
  await traceTool("gitea-pr-diff", async () => "ok")
  await saveSnapshot(target.server, target, {
    head: "head-sha", base: "base-sha", scope: "all", diff: "", reviewDiff: "", pages: 3,
  }, runID)
  await markPageRead(target.server, target, 1, runID)

  const output = await formatUnconfirmedDiagnostics({ mode: "draft", target, state: dir, runID, hasReceipt: false })
  expect(output).toContain("Target PR: https://gitea.example.com/org/app/pulls/42/files")
  expect(output).toContain("Tools called: gitea-pr-diff (1 ok)")
  expect(output).toContain("Diff pages read: 1/3 (unread: 2, 3)")
  expect(output).toContain("stopped after reading 1 of 3 diff pages without calling gitea-review")
})

test("formatUnconfirmedDiagnostics surfaces gitea-review failures and cleans up trace", async () => {
  const { dir, runID } = setupRun()
  await traceTool("gitea-pr-diff", async () => "ok")
  await expect(traceTool("gitea-review", async () => {
    throw new GiteaError('Gitea API 403 for /repos/org/app/pulls/42/reviews: {"message":"forbidden"}', 403)
  })).rejects.toThrow("403")

  const file = tracePath(runID)!
  expect(existsSync(file)).toBe(true)

  const output = await formatUnconfirmedDiagnostics({ mode: "draft", target, state: dir, runID, hasReceipt: false })
  expect(output).toContain("Tools called: gitea-pr-diff (1 ok), gitea-review (1 failed)")
  expect(output).toContain("Last tool error (gitea-review): Gitea API 403 for /repos/org/app/pulls/42/reviews: forbidden")
  expect(output).toContain("write:repository")
  expect(output).toContain("write:issue")

  await cleanupToolTrace(runID)
  expect(existsSync(file)).toBe(false)
})

test("formatUnconfirmedDiagnostics explains when diff was read but gitea-review was never called", async () => {
  const { dir, runID } = setupRun()
  await traceTool("gitea-pr-diff", async () => "ok")
  await saveSnapshot(target.server, target, {
    head: "head-sha", base: "base-sha", scope: "all", diff: "", reviewDiff: "", pages: 1,
  }, runID)
  await markPageRead(target.server, target, 1, runID)

  const output = await formatUnconfirmedDiagnostics({ mode: "submit", target, state: dir, runID, hasReceipt: false })
  expect(output).toContain("Diff pages read: 1/1")
  expect(output).toContain("exited without calling gitea-review")
})
