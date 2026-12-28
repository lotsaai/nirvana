import { describe, expect, test } from "bun:test";
import { checkResultValid, checkResultWire, encodeDef, parseDef, renderQuestions, type WorkerResultInputWire } from "../src/index.ts";
import { commit, pr, usage, valid } from "./samples.ts";

const ask = { id: "q-1", text: "Which one?" };
const result = (reason: WorkerResultInputWire["reason"], rest: Partial<WorkerResultInputWire> = {}): WorkerResultInputWire => ({
  reason,
  summary: "",
  usage,
  ...rest,
});

describe("the result of job_finished", () => {
  test("every result that Check 7 admits passes Check 1 too", () => {
    for (const value of valid.WorkerResultInputValid) {
      const wire = checkResultWire(encodeDef("WorkerResultInputValid", value));
      if (!wire.ok) throw new Error(wire.refusal.message);
      expect(wire.value).toEqual(value);
      expect(checkResultValid(wire.value)).toEqual({ ok: true, value });
    }
  });

  test.each([
    ["completed with a commit and no pr", result("completed", { commit })],
    ["completed with a question", result("completed", { question: ask })],
    ["completed with an agent", result("completed", { agent: "pi" })],
    ["input_required without a question", result("input_required")],
    ["input_required with a commit and no pr", result("input_required", { question: ask, commit })],
    ["input_required with an agent", result("input_required", { question: ask, agent: "pi" })],
    ["failed with a commit", result("failed", { commit })],
    ["failed with a pr", result("failed", { pr })],
    ["failed with a commit and a pr", result("failed", { commit, pr })],
    ["failed with a question", result("failed", { question: ask })],
    ["cancelled with a commit", result("cancelled", { commit })],
    ["cancelled with a pr", result("cancelled", { pr })],
    ["cancelled with a question", result("cancelled", { question: ask })],
  ])("%s passes Check 1 and fails Check 7", (_name, value) => {
    expect(checkResultWire(JSON.stringify(value))).toEqual({ ok: true, value });
    expect(checkResultValid(value)).toEqual({
      ok: false,
      refusal: { code: -32602, message: expect.stringContaining("WorkerResultInputValid"), data: { reason: "bad_request" } },
    });
  });

  test.each([
    "{",
    "null",
    "[]",
    "{}",
    '{"reason":"done","summary":"","usage":{"input_tokens":0,"output_tokens":0}}',
    '{"reason":"completed","usage":{"input_tokens":0,"output_tokens":0}}',
    '{"reason":"completed","summary":""}',
    '{"reason":"completed","summary":"","usage":{"input_tokens":-1,"output_tokens":0}}',
    '{"reason":"completed","summary":"","usage":{"input_tokens":0,"output_tokens":0},"commit":"main"}',
    '{"reason":"completed","summary":"","usage":{"input_tokens":0,"output_tokens":0},"branch":"main"}',
  ])("%s fails Check 1", (json) => {
    expect(checkResultWire(json)).toEqual({
      ok: false,
      refusal: { code: -32602, message: expect.stringContaining("WorkerResultInputWire"), data: { reason: "bad_request" } },
    });
  });
});

describe("renderQuestions", () => {
  test.each([
    ["one question", [{ text: "Which one?" }], "Which one?"],
    ["options", [{ text: "Which one?", options: ["The first", "The second"] }], "Which one?\n- The first\n- The second"],
    [
      "questions in order, one blank line apart",
      [{ text: "First?", options: ["Yes"] }, { text: "Second?" }, { text: "Third?", options: ["No"] }],
      "First?\n- Yes\n\nSecond?\n\nThird?\n- No",
    ],
    [
      "a text of several lines, a blank one among them",
      [{ text: "Which one?\n\nThey differ.", options: ["The first"] }, { text: "Sure?" }],
      "Which one?\n  \n  They differ.\n- The first\n\nSure?",
    ],
    [
      "an option of several lines, a blank one among them",
      [{ text: "Which one?", options: ["The first\n\nIt is faster", "The second"] }],
      "Which one?\n- The first\n  \n  It is faster\n- The second",
    ],
    [
      "a text and an option with lines that look like options",
      [{ text: "Which one?\n- not an option", options: ["The first\n- nor this"] }],
      "Which one?\n  - not an option\n- The first\n  - nor this",
    ],
    [
      "lines that end in CRLF",
      [{ text: "Which one?\r\n\r\n- not an option", options: ["The first\r\n- nor this"] }],
      "Which one?\n  \n  - not an option\n- The first\n  - nor this",
    ],
    [
      "lines that end in a lone CR",
      [{ text: "Which one?\r\r- not an option", options: ["The first\r- nor this"] }],
      "Which one?\n  \n  - not an option\n- The first\n  - nor this",
    ],
    ["lines that are indented already", [{ text: "Run this?\n  make\n" }], "Run this?\n    make\n  "],
  ])("%s", (_name, questions, text) => {
    expect(renderQuestions(questions)).toBe(text);
    expect(parseDef("QuestionInput", JSON.stringify({ id: "q-1", text }))).toEqual({ id: "q-1", text });
  });
});
