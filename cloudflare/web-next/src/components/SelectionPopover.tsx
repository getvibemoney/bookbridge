import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import { IconCheck, IconClose, IconSpeaker } from "./Icons";
import { lookupDictionary, translateCached, type DictionaryEntry } from "../lib/dictionary-cache";
import {
  activeTabSignal,
  adapterSignal,
  aiConfigSignal,
  modeSignal,
  readingBookSignal,
  showToast,
  trainerRevisionSignal,
} from "../state/store";

export interface SelectionAnchor {
  scope: string;
  start: number;
  end: number;
  quote: string;
}

export interface SelectionPayload {
  text: string;
  context?: string;
  anchor?: SelectionAnchor | null;
  position?: { type: string; value: string | number } | null;
  lang?: string;
  mode?: "tap" | "select";
}

function getColors() {
  const sel = BOOKBRIDGE_CONFIG.ui.reader.addons.find((a) => a.id === "selection");
  return sel?.annotations?.colors || [];
}

export function SelectionPopover({
  bookId,
  payload,
  readerFrame,
  onClose,
}: {
  bookId: string;
  payload: SelectionPayload;
  readerFrame: HTMLIFrameElement | null;
  onClose: () => void;
}): JSX.Element {
  const [dict, setDict] = useState<DictionaryEntry | null>(null);
  const [translation, setTranslation] = useState("");
  const [transModel, setTransModel] = useState("");
  const [transErr, setTransErr] = useState("");
  const [translating, setTranslating] = useState(false);
  const [showTranslation, setShowTranslation] = useState<boolean>(payload.mode === "tap");
  const [speaking, setSpeaking] = useState(false);
  const [savedColor, setSavedColor] = useState<string>("");
  const [showNote, setShowNote] = useState(false);
  const [noteText, setNoteText] = useState("");
  const [savingNote, setSavingNote] = useState(false);
  const [trainerSaved, setTrainerSaved] = useState(false);
  const [trainerBusy, setTrainerBusy] = useState(false);
  const reqIdRef = useRef(0);

  const ai = aiConfigSignal.value;
  const mode = modeSignal.value;
  const hasTranslator = mode === "cloud" || Boolean(ai?.baseUrl && ai?.hasApiKey);
  const sourceLang = payload.lang?.split(/[-_]/)[0] || ai?.sourceLang || BOOKBRIDGE_CONFIG.translation.source || "en";
  const targetLang = ai?.targetLang || BOOKBRIDGE_CONFIG.translation.target || "ru";
  const colors = getColors();

  const runTranslate = async () => {
    if (!hasTranslator) {
      setTranslating(false);
      setTransErr("Для перевода укажите BYOK-ключ в Настройках или войдите в Облако.");
      return;
    }
    const reqId = ++reqIdRef.current;
    setTranslating(true);
    setTransErr("");
    try {
      const res = await translateCached(payload.text, sourceLang, targetLang, (p) =>
        adapterSignal.value.probeTranslation(p),
      );
      if (reqId !== reqIdRef.current) return;
      setTranslation(res.translation);
      setTransModel(res.cached ? `${res.model || "Кэш"} · кэш` : res.model);
    } catch (err) {
      if (reqId !== reqIdRef.current) return;
      setTransErr(err instanceof Error ? err.message : String(err));
    } finally {
      if (reqId === reqIdRef.current) setTranslating(false);
    }
  };

  useEffect(() => {
    setDict(null);
    setTranslation("");
    setTransModel("");
    setTransErr("");
    setTranslating(false);
    setSavedColor("");
    setShowNote(false);
    setNoteText("");
    setTrainerSaved(false);
    setShowTranslation(payload.mode === "tap");
    reqIdRef.current++;

    return () => {
      try {
        window.speechSynthesis?.cancel();
      } catch {
        // Ignore TTS cancel errors.
      }
    };
  }, [payload.text, payload.mode, bookId]);

  useEffect(() => {
    if (!showTranslation) return;
    let alive = true;
    void lookupDictionary(payload.text, sourceLang).then((entry) => {
      if (alive && entry) setDict(entry);
    });
    void runTranslate();
    return () => {
      alive = false;
    };
  }, [showTranslation, payload.text, bookId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const speakWord = () => {
    if (typeof window.speechSynthesis === "undefined") {
      showToast("Озвучка недоступна в этом браузере.");
      return;
    }
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(payload.text);
      utter.lang = sourceLang;
      utter.onstart = () => setSpeaking(true);
      utter.onend = () => setSpeaking(false);
      utter.onerror = () => setSpeaking(false);
      window.speechSynthesis.speak(utter);
    } catch {
      setSpeaking(false);
    }
  };

  const notifyFrameAnnotations = () => {
    const win = readerFrame?.contentWindow;
    const evName = (window as unknown as { BookBridge?: { events?: { annotations?: string } } }).BookBridge?.events
      ?.annotations;
    if (win && evName) {
      win.dispatchEvent(new CustomEvent(evName));
    }
  };

  const saveHighlight = async (colorId: string, customNote?: string) => {
    if (!payload.anchor) return;
    setSavingNote(true);
    try {
      await adapterSignal.value.apiJson("/api/reader/annotations", {
        id: bookId,
        anchor: payload.anchor,
        color: colorId,
        note: customNote ?? noteText,
      });
      setSavedColor(colorId);
      notifyFrameAnnotations();
      showToast("Пометка сохранена.");
      if (!showNote || customNote !== undefined) onClose();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingNote(false);
    }
  };

  const captureToTrainer = async () => {
    if (trainerBusy || trainerSaved) return;
    setTrainerBusy(true);
    try {
      await adapterSignal.value.apiJson("/api/trainer/capture", {
        term: payload.text,
        translation: translation || "",
        context: payload.context || payload.text,
        book_id: bookId,
        position: payload.position ?? null,
      });
      setTrainerSaved(true);
      trainerRevisionSignal.value += 1;
      showToast(`Добавлено в тренажёр: «${payload.text.slice(0, 40)}»`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setTrainerBusy(false);
    }
  };

  const copyText = async () => {
    try {
      await navigator.clipboard.writeText(translation ? `${payload.text} — ${translation}` : payload.text);
      showToast("Скопировано.");
    } catch {
      showToast("Не удалось скопировать.");
    }
  };

  const colorAndNoteButtons = (
    <>
      {colors.map((c) => (
        <button
          key={c.id}
          type="button"
          data-popover-color={c.id}
          disabled={!payload.anchor || savingNote}
          onClick={() => void saveHighlight(c.id)}
          class="w-10 h-10 rounded-full border cursor-pointer flex items-center justify-center transition-transform active:scale-95 disabled:opacity-40"
          style={{
            background: c.value,
            borderColor: savedColor === c.id ? "var(--color-ink)" : "rgba(0,0,0,0.18)",
            boxShadow: savedColor === c.id ? "0 0 0 2px var(--color-surface), 0 0 0 4px var(--color-ink)" : "none",
          }}
          title={`Выделить: ${c.label}`}
          aria-label={`Выделить: ${c.label}`}
        />
      ))}
      {payload.anchor && (
        <button
          type="button"
          id="popoverNoteToggle"
          onClick={() => setShowNote((v) => !v)}
          class="min-h-[40px] px-3 rounded-full border text-xs font-semibold cursor-pointer"
          style={{ borderColor: "var(--color-border)", color: "var(--color-ink)" }}
        >
          Заметка
        </button>
      )}
    </>
  );

  const noteInputRow = showNote && payload.anchor && (
    <div class="mt-2.5 flex gap-2">
      <input
        id="popoverNoteInput"
        type="text"
        class="bb-field-input flex-1"
        placeholder="Заметка к выделению…"
        value={noteText}
        onInput={(e) => setNoteText((e.target as HTMLInputElement).value)}
      />
      <button
        type="button"
        class="bb-pill-btn bb-pill-btn-primary"
        disabled={savingNote}
        onClick={() => void saveHighlight(savedColor || colors[0]?.id || "yellow", noteText)}
      >
        Сохранить
      </button>
    </div>
  );

  const copyBtn = (
    <button
      type="button"
      id="popoverCopyBtn"
      onClick={() => void copyText()}
      class={showTranslation ? "min-h-[32px] px-2.5 rounded-full border text-xs cursor-pointer" : "min-h-[40px] px-3 rounded-full border text-xs cursor-pointer"}
      style={{ borderColor: "var(--color-border)", color: "var(--color-muted)" }}
    >
      Копия
    </button>
  );

  const closeBtn = (
    <button
      type="button"
      id="popoverCloseBtn"
      onClick={onClose}
      class={showTranslation ? "w-11 h-11 -mr-1.5 -mt-1.5 rounded-full flex items-center justify-center shrink-0 text-sm cursor-pointer border-0" : "w-10 h-10 rounded-full flex items-center justify-center shrink-0 cursor-pointer border-0"}
      style={{ background: "transparent", color: "var(--color-muted)" }}
      aria-label="Закрыть"
    >
      <IconClose class="w-4 h-4" />
    </button>
  );

  return (
    <div
      id="selectionPopover"
      data-compact={String(!showTranslation)}
      role={showTranslation ? "dialog" : "toolbar"}
      aria-modal="false"
      aria-label={showTranslation ? "Словарь и перевод" : "Действия с выделением"}
      class={
        showTranslation
          ? "fixed left-3 right-3 bottom-14 sm:bottom-16 z-50 mx-auto max-w-lg max-h-[48dvh] overflow-y-auto rounded-[var(--radius-lg)] border p-3.5 shadow-2xl glass-bar"
          : "fixed left-3 right-3 bottom-14 sm:bottom-16 z-50 mx-auto w-fit max-w-[calc(100vw-24px)] rounded-[var(--radius-lg)] border p-2.5 shadow-2xl glass-bar"
      }
      style={{
        background: "var(--color-surface)",
        borderColor: "var(--color-border)",
        color: "var(--color-ink)",
      }}
    >
      {!showTranslation ? (
        <>
          <div class="flex flex-wrap items-center justify-center gap-1.5">
            {colorAndNoteButtons}
            <button
              type="button"
              id="popoverTranslateBtn"
              onClick={() => setShowTranslation(true)}
              class="min-h-[40px] px-3 rounded-full border text-xs font-semibold cursor-pointer"
              style={{
                background: "var(--color-primary-soft)",
                borderColor: "var(--color-primary)",
                color: "var(--color-primary-text)",
              }}
            >
              Перевести
            </button>
            {copyBtn}
            {closeBtn}
          </div>
          {noteInputRow}
        </>
      ) : (
        <>
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2 flex-wrap">
                <strong class="text-base font-bold leading-snug break-words line-clamp-4">{payload.text}</strong>
                {dict?.phonetic && (
                  <span class="text-xs font-mono" style={{ color: "var(--color-muted)" }}>
                    {dict.phonetic}
                  </span>
                )}
                <button
                  type="button"
                  id="popoverSpeakBtn"
                  onClick={speakWord}
                  class="min-h-[32px] px-2.5 rounded-full border text-xs font-semibold cursor-pointer inline-flex items-center gap-1"
                  style={{
                    borderColor: speaking ? "var(--color-primary)" : "var(--color-border)",
                    color: speaking ? "var(--color-primary-text)" : "var(--color-ink)",
                  }}
                  aria-label="Произнести"
                >
                  <IconSpeaker class="w-3.5 h-3.5" />
                  <span>{speaking ? "…" : "TTS"}</span>
                </button>
                {copyBtn}
              </div>

              <div class="mt-1.5 text-sm font-semibold leading-snug" style={{ color: "var(--color-primary-text)" }}>
                {translating ? (
                  <span style={{ color: "var(--color-muted)", fontWeight: 400 }}>Перевожу…</span>
                ) : translation ? (
                  <span id="popoverTranslation">{translation}</span>
                ) : (
                  <span class="text-xs font-normal inline-flex items-center gap-2 flex-wrap" style={{ color: "var(--color-muted)" }}>
                    <span>{transErr || "Перевод недоступен."}</span>
                    {!hasTranslator && (
                      <button
                        type="button"
                        class="underline bg-transparent border-0 p-0 text-xs cursor-pointer"
                        style={{ color: "var(--color-primary-text)" }}
                        onClick={() => {
                          readingBookSignal.value = null;
                          activeTabSignal.value = "settings";
                          onClose();
                        }}
                      >
                        Настроить API
                      </button>
                    )}
                  </span>
                )}
              </div>

              {dict?.definition && (
                <p class="mt-1 mb-0 text-xs leading-relaxed" style={{ color: "var(--color-muted)" }}>
                  {dict.partOfSpeech ? <em class="mr-1">{dict.partOfSpeech}.</em> : null}
                  {dict.definition}
                </p>
              )}
            </div>
            {closeBtn}
          </div>

          {noteInputRow}

          <div
            class="flex flex-wrap items-center justify-between gap-2 mt-3 pt-2.5 border-t"
            style={{ borderColor: "var(--color-border)" }}
          >
            <div class="flex items-center gap-1.5">{colorAndNoteButtons}</div>

            <div class="flex items-center gap-1.5">
              {transModel && (
                <span
                  class="text-[11px] px-2 py-0.5 rounded-full"
                  style={{ background: "var(--color-surface-subtle)", color: "var(--color-muted)" }}
                >
                  {transModel}
                </span>
              )}
              <button
                type="button"
                id="popoverTrainerBtn"
                disabled={trainerBusy}
                onClick={() => void captureToTrainer()}
                class="min-h-[44px] px-3.5 rounded-full text-xs font-semibold border-0 cursor-pointer transition-transform active:scale-95 inline-flex items-center gap-1"
                style={{
                  background: trainerSaved ? "var(--color-success)" : "var(--color-primary)",
                  color: "var(--color-on-primary)",
                }}
              >
                {trainerSaved ? (
                  <>
                    <IconCheck class="w-3.5 h-3.5" />
                    <span>В тренажёре</span>
                  </>
                ) : trainerBusy ? (
                  "Сохраняю…"
                ) : (
                  "+ В тренажёр"
                )}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
