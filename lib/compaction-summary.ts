export interface ParsedCompactionSummary {
  body: string;
  readFiles: string[];
  modifiedFiles: string[];
}

/**
 * The last file section of a summary, as pi's formatFileOperations() appends it: tags at the
 * start of their lines, one file a line, nothing after it. No other tag and no blank line inside,
 * so a match never reaches over prose to a tag the summary mentions further up.
 */
const LAST_FILE_SECTION_RE = /(?:^|\r?\n)<(read-files|modified-files)>[ \t]*\r?\n((?:(?!<\/?(?:read-files|modified-files)>|[ \t]*\r?\n)[^\r\n]*\r?\n)+)<\/\1>\s*$/;
/** What a file section follows: nothing, a blank line or another section. Under a line of prose it is an example. */
const SECTION_BOUNDARY_RE = /(?:^|\n|<\/(?:read-files|modified-files)>)[ \t]*$/;

export function parseCompactionSummary(summary: string): ParsedCompactionSummary {
  let body = summary;
  const files: { "read-files"?: string[]; "modified-files"?: string[] } = {};
  for (;;) {
    const match = LAST_FILE_SECTION_RE.exec(body);
    const before = body.slice(0, match?.index);
    if (!match || !SECTION_BOUNDARY_RE.test(before)) break;
    // pi's own sections come last. A model given the previous summary often repeats its lists at
    // the end of the new one: those go too, as pi's lists already hold their files.
    files[match[1] as keyof typeof files] ??= match[2].trim().split(/\s*\r?\n\s*/);
    body = before;
  }
  return { body: body.trim(), readFiles: files["read-files"] ?? [], modifiedFiles: files["modified-files"] ?? [] };
}
