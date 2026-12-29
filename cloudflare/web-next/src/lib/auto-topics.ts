// Deterministic zero-AI automatic topic/genre classifier (works 100% offline & instant).
// Priority: (1) explicit metadata subjects/tags -> (2) RU/EN author & title stem rules -> (3) format fallback.

import type { BookRecord } from "../adapters/storage/types";

export interface AutoTopicDef {
  readonly id: string;
  readonly label: string;
}

export const AUTO_TOPICS: readonly AutoTopicDef[] = [
  { id: "classics", label: "Классика" },
  { id: "fiction", label: "Художественная" },
  { id: "scifi", label: "Фантастика и фэнтези" },
  { id: "business", label: "Бизнес и финансы" },
  { id: "psychology", label: "Психология и саморазвитие" },
  { id: "science", label: "Наука и технологии" },
  { id: "history", label: "История и биографии" },
  { id: "education", label: "Учебники и языки" },
  { id: "docs", label: "Статьи и документы" },
  { id: "other", label: "Без темы" },
];

const TOPIC_RULES: ReadonlyArray<{ id: string; patterns: RegExp }> = [
  {
    id: "business",
    patterns:
      /(?<![\p{L}\p{N}])(?:бизнес|финанс|инвестиц|маркетинг|менеджмент|стартап|экономик|продаж|переговор|капитал|деньг|богат|лидерств|предпринимат|управлен|стратеги|продукт|business|finance|invest|marketing|management|startup|econom|sales|negotiat|capital|money|wealth|leader|entrepreneur|strategy|zero to one|rich dad|good to great|rework|lean startup)/iu,
  },
  {
    id: "psychology",
    patterns:
      /(?<![\p{L}\p{N}])(?:психолог|саморазвит|привычк|мышлени|осознанн|эмоц|стресс|выгоран|мотивац|счасть|отношени|терапи|когнитив|подсознан|характер|медитац|философ|стоиц|смысл жизни|психоанализ|фрейд|канеман|франкл|psychology|habit|mindset|mindful|emotion|stress|motivat|happiness|therapy|cognitive|stoic|philosophy|atomic habits|thinking fast|meditations|seneca|aurelius|freud|kahneman|frankl|self[- ]help)|(?<![\p{L}\p{N}])(?:юнг|jung)(?![\p{L}\p{N}])/iu,
  },
  {
    id: "science",
    patterns:
      /(?<![\p{L}\p{N}])(?:программир|алгоритм|нейросет|машинн[\p{L}]*\s+обучен|архитектур[\p{L}]*\s+по|компьютер|физик|математик|биолог|генети|космос|астроном|хими|квантов|эволюц|наук|инженер|кибернет|данных|python|javascript|typescript|linux|algorithm|neural|machine learning|deep learning|transformer|attention is all|programming|software|computer|physics|biology|genetics|quantum|evolution|darwin|hawking|feynman|science|engineering|data science|arxiv)|(?<![\p{L}\p{N}])(?:код|rust|math)(?![\p{L}\p{N}])/iu,
  },
  {
    id: "scifi",
    patterns:
      /(?<![\p{L}\p{N}])(?:фантастик|фэнтези|киберпанк|антиутоп|космоопер|дракон|магия|волшеб|звездн|звёздн|галактик|дюна|ведьмак|властелин колец|гарри поттер|солярис|пикник на обочине|автостопом|стругацк|азимов|брэдбери|герберт|толкин|сапковск|оруэлл|хаксли|замятин|sci[- ]?fi|science fiction|fantasy|cyberpunk|dystopia|witcher|tolkien|asimov|bradbury|herbert|orwell|huxley|spaceship|wizard|dragon)|(?<![\p{L}\p{N}])(?:лем|lem|dune)(?![\p{L}\p{N}])/iu,
  },
  {
    id: "classics",
    patterns:
      /(?<![\p{L}\p{N}])(?:достоевск|толст(?:ой|ого|ому|ым|ом)|пушкин|чехов|гогол|тургенев|булгаков|лермонтов|гончаров|островск|салтыков|набоков|пастернак|куприн|бунин|горьк|есенин|маяковск|ахматов|цветаев|шекспир|диккенс|остин|бронте|гюго|бальзак|дюма|флобер|золя|кафка|гессе|ремарк|хемингуэй|фицджеральд|твен|джек лондон|уайльд|джойс|гомер|дант|сервантес|гёте|гете|эдгар[\p{L}\s]*по|dostoy?evsk|tolstoy|pushkin|chekhov|gogol|turgenev|bulgakov|shakespeare|dickens|austen|bronte|hugo|balzac|dumas|flaubert|kafka|hesse|remarque|hemingway|fitzgerald|twain|jack london|wilde|joyce|homer|dante|cervantes|goethe|pride and prejudice|war and peace|crime and punishment|anna karenina|master and margarita|sherlock holmes|doyle|alice in wonderland|carroll|война и мир|преступление и наказание|мастер и маргарита)/iu,
  },
  {
    id: "history",
    patterns:
      /(?<![\p{L}\p{N}])(?:истори|биографи|мемуар|воспоминан|дневник|импери|революц|цивилизац|древн|средневек|эпох|летопис|хроник|history|biography|memoir|autobiography|empire|revolution|civilization|ancient|medieval|sapiens|harari|churchill|napoleon|caesar|plutarch)|(?<![\p{L}\p{N}])(?:войн[\p{L}]*|war)(?![\p{L}\p{N}])/iu,
  },
  {
    id: "education",
    patterns:
      /(?<![\p{L}\p{N}])(?:учебник|самоучител|грамматик|словар|практикум|лекци|задачник|экзамен|ielts|toefl|английск|немецк|французск|испанск|японск|китайск|язык|справочник|пособи|руководств|textbook|grammar|dictionary|workbook|handbook|manual|learn[\p{L}]*\s+english|language|vocabulary|tutorial)|(?<![\p{L}\p{N}])(?:курс|егэ|course|guide)(?![\p{L}\p{N}])/iu,
  },
  {
    id: "fiction",
    patterns:
      /(?<![\p{L}\p{N}])(?:роман|повест|рассказ|новелл|сборник|детектив|триллер|приключен|поэзи|стих|сказк|пьес|комеди|трагед|любовн|тайн|убийств|сыщик|novel|stories|short stor|detective|thriller|mystery|adventure|fiction|poetry|poems|fairy tale|drama|comedy|tragedy|crime|murder)/iu,
  },
];

export function classifyBookTopic(
  book: Pick<BookRecord, "title" | "author" | "name" | "format"> & { subjects?: string[] },
): string {
  const haystack = [
    ...(Array.isArray(book.subjects) ? book.subjects : []),
    book.title || "",
    book.author || "",
    (book.name || "").replace(/\.[^.]+$/, ""),
  ]
    .join(" ")
    .normalize("NFC")
    .toLowerCase();

  for (const rule of TOPIC_RULES) {
    if (rule.patterns.test(haystack)) return rule.id;
  }

  const fmt = (book.format || "").toLowerCase();
  if (fmt === "pdf" || fmt === "djvu" || fmt === "docx") return "docs";
  if (fmt === "epub" || fmt === "fb2" || fmt === "mobi" || fmt === "azw3") return "fiction";
  return "other";
}

export interface AutoTopicShelf {
  id: string;
  label: string;
  count: number;
  bookIds: string[];
}

export function buildAutoTopicShelves(books: BookRecord[]): AutoTopicShelf[] {
  const active = books.filter((b) => !b.trashed);
  const buckets = new Map<string, string[]>();
  for (const b of active) {
    const tid = classifyBookTopic(b);
    const list = buckets.get(tid) || [];
    list.push(b.id);
    buckets.set(tid, list);
  }
  const out: AutoTopicShelf[] = [];
  for (const def of AUTO_TOPICS) {
    const ids = buckets.get(def.id);
    if (ids && ids.length > 0) {
      out.push({ id: def.id, label: def.label, count: ids.length, bookIds: ids });
    }
  }
  return out.sort((a, b) => b.count - a.count);
}
