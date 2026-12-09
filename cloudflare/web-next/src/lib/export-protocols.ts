// Open interoperability protocols (zero vendor lock-in):
// - W3C Web Annotation Data Model (JSON-LD)
// - Obsidian / Logseq / Notion Markdown
// - Anki TSV export & import

export interface ExportAnnotationMark {
  id: string;
  book_id: string;
  anchor?: { scope?: string; start?: string | number; end?: string | number; quote?: string };
  color?: string;
  note?: string;
  created?: number;
  book_title?: string;
}

export interface ExportAnnotationBook {
  id?: string;
  file_id?: string;
  title?: string;
  author?: string;
  sha256?: string;
  format?: string;
}

export interface ExportTrainerCard {
  term: string;
  translation?: string;
  ipa?: string;
  context?: string;
  book?: string;
  book_title?: string;
  lang?: string;
  target?: string;
  tags?: string;
}

export interface ParsedAnkiCard {
  term: string;
  translation: string;
  ipa: string;
  context: string;
  book: string;
  tags: string;
}

function toIsoSeconds(sec?: number): string {
  const ms = typeof sec === "number" && Number.isFinite(sec) && sec > 0 ? sec * 1000 : Date.now();
  return new Date(ms).toISOString();
}

function cleanTsvCell(v: string | undefined): string {
  return String(v ?? "")
    .replace(/[\t\r\n]+/g, " ")
    .trim();
}

export function exportAnnotationsW3C(
  marks: ExportAnnotationMark[],
  books: ExportAnnotationBook[] = [],
): string {
  const bookMap = new Map<string, ExportAnnotationBook>();
  for (const b of books) {
    const key = b.id || b.file_id || "";
    if (key) bookMap.set(key, b);
  }

  const items = marks.map((m) => {
    const book = bookMap.get(m.book_id);
    const quote = String(m.anchor?.quote || "").trim();
    const note = String(m.note || "").trim();
    const color = String(m.color || "yellow").trim();
    const body: Array<Record<string, unknown>> = [];
    if (note) {
      body.push({
        type: "TextualBody",
        value: note,
        purpose: "commenting",
        format: "text/plain",
      });
    }
    body.push({
      type: "TextualBody",
      value: `highlight:${color}`,
      purpose: "tagging",
      format: "text/plain",
    });

    const selectors: Array<Record<string, unknown>> = [];
    if (quote) {
      selectors.push({
        type: "TextQuoteSelector",
        exact: quote,
      });
    }
    if (m.anchor?.scope !== undefined || m.anchor?.start !== undefined) {
      selectors.push({
        type: "FragmentSelector",
        conformsTo: "https://book.33startups.com/spec/anchor",
        value: `scope=${String(m.anchor?.scope || "")}&start=${String(m.anchor?.start ?? "")}&end=${String(m.anchor?.end ?? "")}`,
      });
    }

    return {
      id: `urn:bookbridge:annotation:${m.id}`,
      type: "Annotation",
      motivation: note ? "commenting" : "highlighting",
      created: toIsoSeconds(m.created),
      body,
      target: {
        type: "SpecificResource",
        source: {
          id: book?.sha256 ? `urn:sha256:${book.sha256}` : `urn:bookbridge:book:${m.book_id}`,
          title: book?.title || m.book_title || "Untitled",
          ...(book?.format ? { format: book.format } : {}),
        },
        ...(selectors.length === 1 ? { selector: selectors[0] } : selectors.length > 1 ? { selector: selectors } : {}),
      },
    };
  });

  return JSON.stringify(
    {
      "@context": "http://www.w3.org/ns/anno.jsonld",
      id: "urn:bookbridge:annotations",
      type: "AnnotationCollection",
      label: "BookBridge Annotations",
      total: items.length,
      generated: new Date().toISOString(),
      items,
    },
    null,
    2,
  );
}

export function exportAnnotationsMarkdown(
  marks: ExportAnnotationMark[],
  books: ExportAnnotationBook[] = [],
): string {
  const bookMap = new Map<string, ExportAnnotationBook>();
  for (const b of books) {
    const key = b.id || b.file_id || "";
    if (key) bookMap.set(key, b);
  }

  const grouped = new Map<string, ExportAnnotationMark[]>();
  for (const m of marks) {
    const list = grouped.get(m.book_id) ?? [];
    list.push(m);
    grouped.set(m.book_id, list);
  }

  const lines: string[] = [
    "---",
    "source: BookBridge",
    `exported: ${new Date().toISOString()}`,
    `annotations: ${marks.length}`,
    "---",
    "",
    "# Заметки и цитаты BookBridge",
    "",
  ];

  if (grouped.size === 0) {
    lines.push("_Пока нет заметок или выделений._", "");
    return lines.join("\n");
  }

  for (const [bookId, list] of grouped) {
    const book = bookMap.get(bookId);
    const title = book?.title || list[0]?.book_title || `Книга ${bookId.slice(0, 8)}`;
    lines.push(`## ${title}`);
    if (book?.author || book?.format) {
      lines.push(
        `*${[book?.author, book?.format?.toUpperCase()].filter(Boolean).join(" · ")}*`,
        "",
      );
    } else {
      lines.push("");
    }

    for (const m of list) {
      const quote = String(m.anchor?.quote || "").trim();
      const note = String(m.note || "").trim();
      const color = String(m.color || "yellow").trim();
      const scope = m.anchor?.scope ? String(m.anchor.scope) : "";
      if (quote) {
        const quotedLines = quote
          .split(/\r?\n/)
          .map((l) => `> ${l}`)
          .join("\n");
        lines.push(quotedLines);
      }
      const meta = [
        `#highlight-${color}`,
        scope ? `\`${scope}\`` : "",
        m.created ? toIsoSeconds(m.created).slice(0, 10) : "",
      ]
        .filter(Boolean)
        .join(" · ");
      if (note) {
        lines.push(`- **Заметка:** ${note}`);
      }
      if (meta) {
        lines.push(`- ${meta}`);
      }
      lines.push("");
    }
  }

  return lines.join("\n");
}

export function exportAnkiTsv(cards: ExportTrainerCard[], defaultTag = "bookbridge"): string {
  const lines = [
    "#separator:tab",
    "#html:false",
    "#columns:term\ttranslation\tipa\tcontext\tbook\ttags",
    "#tags column:6",
  ];
  for (const c of cards) {
    const term = cleanTsvCell(c.term);
    if (!term) continue;
    const translation = cleanTsvCell(c.translation);
    const ipa = cleanTsvCell(c.ipa);
    const context = cleanTsvCell(c.context);
    const book = cleanTsvCell(c.book || c.book_title);
    const tags = cleanTsvCell(c.tags || [defaultTag, c.lang && c.target ? `${c.lang}-${c.target}` : ""].filter(Boolean).join(" "));
    lines.push([term, translation, ipa, context, book, tags].join("\t"));
  }
  return lines.join("\n") + "\n";
}

export function parseAnkiTsv(tsvText: string, maxRows = 2000): ParsedAnkiCard[] {
  const rows: ParsedAnkiCard[] = [];
  for (const rawLine of tsvText.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const cols = line.split("\t").map((c) => c.trim());
    const term = cols[0] || "";
    if (!term || !/\p{L}/u.test(term)) continue;

    let translation = cols[1] || "";
    let ipa = "";
    let context = "";
    let book = "";
    let tags = "";

    if (cols.length === 3) {
      if (/^[/\[].*[/\]]$/.test(cols[2])) ipa = cols[2];
      else context = cols[2];
    } else if (cols.length >= 4) {
      ipa = cols[2] || "";
      context = cols[3] || "";
      book = cols[4] || "";
      tags = cols[5] || "";
    }

    rows.push({
      term: term.slice(0, 500),
      translation: translation.slice(0, 2000),
      ipa: ipa.slice(0, 200),
      context: context.slice(0, 2000),
      book: book.slice(0, 200),
      tags: tags.slice(0, 200),
    });
    if (rows.length >= maxRows) break;
  }
  return rows;
}
