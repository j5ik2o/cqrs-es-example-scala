// Tests for Review Thread Resolution trigger and job-if contract.
// Run: node --test .github/scripts/review-thread-resolution.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const WORKFLOW = join(root, ".github", "workflows", "review-thread-resolution.yml");

const TOKEN = /\s*(?:('(?:[^']|'')*')|(&&|\|\||==|!=|[!().])|([A-Za-z_][A-Za-z0-9_-]*))/y;

function tokenize(source) {
  const text = source
    .trim()
    .replace(/^\$\{\{([\s\S]*)\}\}$/, "$1")
    .trim();
  const tokens = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const match = TOKEN.exec(text);
    if (!match) {
      throw new Error(`Cannot parse expression: ${text.slice(TOKEN.lastIndex, TOKEN.lastIndex + 20)}`);
    }
    if (match[1] !== undefined) tokens.push({ kind: "str", text: match[1] });
    else if (match[2] !== undefined) tokens.push({ kind: "op", text: match[2] });
    else tokens.push({ kind: "name", text: match[3] });
  }
  return tokens;
}

function truthy(value) {
  return value !== null && value !== undefined && value !== false && value !== 0 && value !== "";
}

function looseEqual(left, right) {
  if (typeof left === "string" && typeof right === "string") {
    return left.toLowerCase() === right.toLowerCase();
  }
  return (left ?? null) === (right ?? null);
}

function evaluate(source, context) {
  const tokens = tokenize(source);
  let pos = 0;
  const peek = () => tokens[pos]?.text;
  const take = (expected) => {
    const token = tokens[pos++];
    if (!token || (expected !== undefined && token.text !== expected)) {
      throw new Error(`Expected ${expected}, got ${token?.text}`);
    }
    return token;
  };
  const primary = () => {
    const token = take();
    if (token.text === "(") {
      const result = disjunction();
      take(")");
      return result;
    }
    if (token.kind === "str") return token.text.slice(1, -1).replaceAll("''", "'");
    if (token.text === "true" || token.text === "false") return token.text === "true";
    if (token.text === "null") return null;
    let result = context[token.text];
    while (peek() === ".") {
      take();
      const key = take().text;
      result = result !== null && typeof result === "object" ? result[key] : undefined;
    }
    return result;
  };
  const unary = () => {
    if (peek() === "!") {
      take();
      return !truthy(unary());
    }
    const left = primary();
    if (peek() === "==" || peek() === "!=") {
      const op = take().text;
      const equal = looseEqual(left, primary());
      return op === "==" ? equal : !equal;
    }
    return left;
  };
  const conjunction = () => {
    let result = unary();
    while (peek() === "&&") {
      take();
      const right = unary();
      result = truthy(result) ? right : result;
    }
    return result;
  };
  const disjunction = () => {
    let result = conjunction();
    while (peek() === "||") {
      take();
      const right = conjunction();
      result = truthy(result) ? result : right;
    }
    return result;
  };
  const result = disjunction();
  if (pos !== tokens.length) throw new Error(`Unexpected token: ${peek()}`);
  return result;
}

function parseList(inline) {
  return inline
    .split(",")
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

function readDefinition(text) {
  const onMatch = text.match(/^on:\n((?:[ #].*\n|\n)*)/m);
  assert.ok(onMatch, "workflow must define on:");
  const triggers = {};
  let current = null;
  for (const line of onMatch[1].split("\n")) {
    const nameMatch = line.match(/^  ([a-z_]+):/);
    if (nameMatch) {
      current = nameMatch[1];
      triggers[current] = {};
      continue;
    }
    if (!current) continue;
    const typesMatch = line.match(/^    types:\s*\[(.*)\]/);
    if (typesMatch) {
      triggers[current].types = parseList(typesMatch[1]);
      continue;
    }
    const branchesMatch = line.match(/^    branches:\s*\[(.*)\]/);
    if (branchesMatch) {
      triggers[current].branches = parseList(branchesMatch[1]);
    }
  }

  const refreshMatch = text.match(/^  refresh:\n((?:    .*\n|\n)*)/m);
  assert.ok(refreshMatch, "workflow must define jobs.refresh:");
  const block = refreshMatch[1];
  const folded = block.match(/^    if:\s*>-\n((?:      .*\n)+)/m);
  const inline = block.match(/^    if:\s*([^\n]+)\n/m);
  let jobIf;
  if (folded) {
    jobIf = folded[1]
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .join(" ");
  } else if (inline) {
    jobIf = inline[1].trim();
  }
  return { triggers, jobIf };
}

const BEFORE = `name: Review Thread Resolution

on:
  pull_request_review:
    types: [submitted, edited, dismissed]
  pull_request_review_comment:
    types: [created, edited, deleted]
  issue_comment:
    types: [created, edited, deleted]
  schedule:
    - cron: "17 18 * * *"
  workflow_dispatch:
    inputs:
      pr_number:
        required: false
        type: string

jobs:
  refresh:
    uses: j5ik2o/ci/.github/workflows/review-thread-resolution.yml@v1
`;

const SKIP_BOT_NO_BODY_IF =
  "${{ github.event_name != 'pull_request_review' || github.event.action != 'submitted' || github.event.sender.type != 'Bot' || (github.event.review.body != null && github.event.review.body != '') }}";

const CODERABBIT = "coderabbitai[bot]";

const sender = (login) => ({ login, type: login.endsWith("[bot]") ? "Bot" : "User" });
const pr = (action, login, changes = {}) => ({ action, sender: sender(login), changes });
const review = (action, login, body) => ({ action, sender: sender(login), review: { body } });
const comment = (action, login) => ({ action, sender: sender(login) });

const RETARGET = { base: { ref: { from: "develop" }, sha: { from: "0".repeat(40) } } };
const BODY_EDIT = { body: { from: "old body" } };
const TITLE_EDIT = { title: { from: "old title" } };

const EVENTS = [
  { name: "人の push", event: "pull_request", payload: pr("synchronize", "j5ik2o"), expected: "evaluated" },
  { name: "ボットの push", event: "pull_request", payload: pr("synchronize", "dependabot[bot]"), expected: "evaluated" },
  { name: "PR を開く", event: "pull_request", payload: pr("opened", "j5ik2o"), expected: "evaluated" },
  { name: "PR を開き直す", event: "pull_request", payload: pr("reopened", "j5ik2o"), expected: "evaluated" },
  { name: "base を main に付け替える", event: "pull_request", payload: pr("edited", "j5ik2o", RETARGET), expected: "evaluated" },
  { name: "PR の本文の編集", event: "pull_request", payload: pr("edited", CODERABBIT, BODY_EDIT), expected: ["skipped", "no run"] },
  { name: "PR のタイトルの編集", event: "pull_request", payload: pr("edited", "j5ik2o", TITLE_EDIT), expected: ["skipped", "no run"] },
  { name: "ボットの本文のあるレビュー", event: "pull_request_review", payload: review("submitted", CODERABBIT, "Actionable comments posted: 2"), expected: "evaluated" },
  { name: "スレッドへの返信（本文の無いレビュー）", event: "pull_request_review", payload: review("submitted", CODERABBIT, null), expected: "evaluated" },
  { name: "ボットの本文が空のレビュー", event: "pull_request_review", payload: review("submitted", CODERABBIT, ""), expected: "evaluated" },
  { name: "ボットのレビューの編集", event: "pull_request_review", payload: review("edited", CODERABBIT, "Actionable comments posted: 2"), expected: "evaluated" },
  { name: "レビューの却下", event: "pull_request_review", payload: review("dismissed", CODERABBIT, null), expected: "evaluated" },
  { name: "スレッドへの返信のコメント", event: "pull_request_review_comment", payload: comment("created", CODERABBIT), expected: "no run" },
  { name: "トップレベルの対応済み", event: "issue_comment", payload: comment("created", "j5ik2o"), expected: "no run" },
  { name: "ボットの要約の編集", event: "issue_comment", payload: comment("edited", CODERABBIT), expected: "no run" },
  { name: "毎日の再評価", event: "schedule", payload: {}, expected: "evaluated" },
  { name: "手で流す評価", event: "workflow_dispatch", payload: {}, expected: "evaluated" },
];

function outcome(def, { event, payload }) {
  if (!(event in def.triggers)) return "no run";
  const types = def.triggers[event]?.types;
  const action = payload.action;
  if (typeof action === "string" && types && !types.includes(action)) return "no run";
  if (def.jobIf === undefined) return "evaluated";
  const context = { github: { event_name: event, event: payload }, inputs: {} };
  return truthy(evaluate(def.jobIf, context)) ? "evaluated" : "skipped";
}

function violations(def) {
  return EVENTS.filter((e) => ![e.expected].flat().includes(outcome(def, e))).map(
    (e) => `${e.name}: ${outcome(def, e)}（期待は ${[e.expected].flat().join(" か ")}）`,
  );
}

const current = () => readDefinition(readFileSync(WORKFLOW, "utf8"));

describe("Review Thread Resolution triggers", () => {
  test("runs only from PR events and skips only PR edits that keep the base", () => {
    const def = current();
    assert.equal("issue_comment" in def.triggers, false);
    assert.equal("pull_request_review_comment" in def.triggers, false);
    assert.deepEqual(def.triggers.pull_request?.branches, ["main"]);
    assert.deepEqual(def.triggers.pull_request?.types, ["opened", "synchronize", "reopened", "edited"]);
    assert.deepEqual(def.triggers.pull_request_review?.types, ["submitted", "edited", "dismissed"]);
    assert.equal("schedule" in def.triggers, true);
    assert.equal("workflow_dispatch" in def.triggers, true);
    assert.deepEqual(violations(def), []);
  });

  test("before the fix, comments ran on main and pushes and retargets got no status", () => {
    assert.deepEqual(violations(readDefinition(BEFORE)), [
      "人の push: no run（期待は evaluated）",
      "ボットの push: no run（期待は evaluated）",
      "PR を開く: no run（期待は evaluated）",
      "PR を開き直す: no run（期待は evaluated）",
      "base を main に付け替える: no run（期待は evaluated）",
      "スレッドへの返信のコメント: evaluated（期待は no run）",
      "トップレベルの対応済み: evaluated（期待は no run）",
      "ボットの要約の編集: evaluated（期待は no run）",
    ]);
  });

  test("without edited, a retarget to main gets no status", () => {
    const def = current();
    def.triggers.pull_request = { branches: ["main"], types: ["opened", "synchronize", "reopened"] };
    def.jobIf = undefined;
    assert.deepEqual(violations(def), ["base を main に付け替える: no run（期待は evaluated）"]);
  });

  test("an if that skips bot reviews with no body misses new threads", () => {
    const def = current();
    def.jobIf = SKIP_BOT_NO_BODY_IF;
    assert.deepEqual(violations(def), [
      "PR の本文の編集: evaluated（期待は skipped か no run）",
      "PR のタイトルの編集: evaluated（期待は skipped か no run）",
      "スレッドへの返信（本文の無いレビュー）: skipped（期待は evaluated）",
      "ボットの本文が空のレビュー: skipped（期待は evaluated）",
    ]);
  });
});
