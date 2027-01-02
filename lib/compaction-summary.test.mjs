import assert from "node:assert/strict";
import test from "node:test";
import { parseCompactionSummary } from "./compaction-summary.ts";

test("separates pi file metadata tags from the visible compaction summary", () => {
  const parsed = parseCompactionSummary(`## Goal
Keep the important user intent.

<read-files>
/tmp/a.ts
/tmp/b.ts
</read-files>

<modified-files>
/tmp/changed.ts
</modified-files>`);

  assert.equal(parsed.body, "## Goal\nKeep the important user intent.");
  assert.deepEqual(parsed.readFiles, ["/tmp/a.ts", "/tmp/b.ts"]);
  assert.deepEqual(parsed.modifiedFiles, ["/tmp/changed.ts"]);
});

test("leaves normal summaries unchanged", () => {
  const summary = "## Goal\nNo file metadata here.";

  assert.deepEqual(parseCompactionSummary(summary), {
    body: summary,
    readFiles: [],
    modifiedFiles: [],
  });
});

test("keeps file-like tags that are part of the summary body", () => {
  const summary = `## Critical Context
The user asked what this compact metadata means: <read-files>example</read-files>.

More summary text after the mention.`;

  assert.deepEqual(parseCompactionSummary(summary), {
    body: summary,
    readFiles: [],
    modifiedFiles: [],
  });
});

test("keeps earlier tag blocks and intervening prose when real trailing metadata follows", () => {
  const summary = `## Summary
Documented format:

<read-files>
example.ts
</read-files>

## Next Steps
Finish migration.

<modified-files>
src/app.ts
</modified-files>`;

  assert.deepEqual(parseCompactionSummary(summary), {
    body: `## Summary
Documented format:

<read-files>
example.ts
</read-files>

## Next Steps
Finish migration.`,
    readFiles: [],
    modifiedFiles: ["src/app.ts"],
  });

  const sameTag = `## Notes
Example:

<read-files>
example.ts
</read-files>

Keep this paragraph.

<read-files>
real.ts
</read-files>`;

  assert.deepEqual(parseCompactionSummary(sameTag), {
    body: `## Notes
Example:

<read-files>
example.ts
</read-files>

Keep this paragraph.`,
    readFiles: ["real.ts"],
    modifiedFiles: [],
  });
});

test("ignores mismatched tags and blocks not separated from body prose by a blank line", () => {
  const mismatched = `## Goal
Keep prose intact.

<read-files>
/tmp/a.ts
</modified-files>`;

  assert.deepEqual(parseCompactionSummary(mismatched), {
    body: mismatched,
    readFiles: [],
    modifiedFiles: [],
  });

  const attachedToProse = `## Notes
Here is an example:
<read-files>
example.ts
</read-files>

<modified-files>
src/app.ts
</modified-files>`;

  assert.deepEqual(parseCompactionSummary(attachedToProse), {
    body: `## Notes
Here is an example:
<read-files>
example.ts
</read-files>`,
    readFiles: [],
    modifiedFiles: ["src/app.ts"],
  });
});

test("handles CRLF line endings and adjacent trailing metadata sections", () => {
  const crlf = "## Goal\r\nKeep line endings.\r\n\r\n<read-files>\r\n/tmp/a.ts\r\n</read-files>\r\n<modified-files>\r\n/tmp/b.ts\r\n</modified-files>\r\n\r\n";

  assert.deepEqual(parseCompactionSummary(crlf), {
    body: "## Goal\r\nKeep line endings.",
    readFiles: ["/tmp/a.ts"],
    modifiedFiles: ["/tmp/b.ts"],
  });
});

test("rejects empty, blank-line-spanning and indented trailing blocks", () => {
  const emptyTag = "## Goal\nText.\n\n<read-files>\n</read-files>";
  assert.deepEqual(parseCompactionSummary(emptyTag), { body: emptyTag, readFiles: [], modifiedFiles: [] });

  const whitespaceOnlyTag = "## Goal\nText.\n\n<read-files>\n   \n</read-files>";
  assert.deepEqual(parseCompactionSummary(whitespaceOnlyTag), { body: whitespaceOnlyTag, readFiles: [], modifiedFiles: [] });

  const unclosedSpanningBlank = `## Notes
The section opens with:

<read-files>

## Next Steps
And closes with:
</read-files>`;
  assert.deepEqual(parseCompactionSummary(unclosedSpanningBlank), {
    body: unclosedSpanningBlank,
    readFiles: [],
    modifiedFiles: [],
  });

  const indentedCodeBlock = `## Critical Context
Example format:

    <read-files>
    example.ts
    </read-files>

<modified-files>
src/real.ts
</modified-files>`;
  assert.deepEqual(parseCompactionSummary(indentedCodeBlock), {
    body: `## Critical Context
Example format:

    <read-files>
    example.ts
    </read-files>`,
    readFiles: [],
    modifiedFiles: ["src/real.ts"],
  });
});

test("parses standalone trailing metadata sections when no summary prose precedes them", () => {
  assert.deepEqual(parseCompactionSummary("<read-files>\n/tmp/a.ts\n</read-files>"), {
    body: "",
    readFiles: ["/tmp/a.ts"],
    modifiedFiles: [],
  });

  assert.deepEqual(
    parseCompactionSummary("<read-files>\n/tmp/a.ts\n</read-files>\n\n<modified-files>\n/tmp/b.ts\n</modified-files>"),
    {
      body: "",
      readFiles: ["/tmp/a.ts"],
      modifiedFiles: ["/tmp/b.ts"],
    },
  );
});

test("drops the previous summary's lists a model repeated above pi's own", () => {
  const section = (kind, ...files) => `<${kind}>\n${files.join("\n")}\n</${kind}>`;
  const body = "## Goal\nMigrate.\n\n## Next Steps\n1. Finish.";
  const repeated = [body, section("read-files", "a.ts", "b.ts"), section("modified-files", "c.ts")].join("\n\n");
  const own = [section("read-files", "a.ts"), section("modified-files", "b.ts", "c.ts")].join("\n\n");

  assert.deepEqual(parseCompactionSummary(`${repeated}\n\n${own}`), { body, readFiles: ["a.ts"], modifiedFiles: ["b.ts", "c.ts"] });
  // Repeated in the middle, with more of the summary below: that text stays.
  const more = "\n\n**Turn Context:**\nStill here.";
  assert.deepEqual(parseCompactionSummary(`${repeated}${more}\n\n${own}`), { body: `${repeated}${more}`, readFiles: ["a.ts"], modifiedFiles: ["b.ts", "c.ts"] });
});
