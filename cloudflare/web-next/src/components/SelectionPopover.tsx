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
  userSignal,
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
  mode?: string;
}

const SELECTION_LABELS =
  BOOKBRIDGE_CONFIG.ui.reader.addons.find((a) => a.id === "selection")?.labels ?? ({} as Record<string, string>);
const TRAINER_LABELS =
  BOOKBRIDGE_CONFIG.ui.reader.addons.find((a) => a.id === "trainer")?.labels ?? ({} as Record<string, string>);
const BILINGUAL_LABELS =
  BOOKBRIDGE_CONFIG.ui.reader.addons.find((a) => a.id === "bilingual")?.labels ?? ({} as Record<string, string>);

export function SelectionPopover({
  bookId,
  payload,
  onClose,
}: {
  bookId: string;
  payload: SelectionPayload;
  onClose: () => void;
}): JSX.Element {
  const [dict, setDict] = useState<DictionaryEntry | null>(null);
  const [lookup, setLookup] = useState<"idle" | "loading" | "done">("idle");
  const [translation, setTranslation] = useState("");
  const [transModel, setTransModel] = useState("");
  const [transErr, setTransErr] = useState("");
  const [translating, setTranslating] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [trainerSaved, setTrainerSaved] = useState(false);
  const [trainerBusy, setTrainerBusy] = useState(false);
  const reqIdRef = useRef(0);
  const translationPromiseRef = useRef<Promise<string> | null>(null);

  const ai = aiConfigSignal.value;
  const mode = modeSignal.value;
  const providerKey = JSON.stringify([mode, userSignal.value?.id, ai?.provider, ai?.baseUrl, ai?.model, BOOKBRIDGE_CONFIG.translation.cloud]);
  const hasTranslator = mode === "cloud" || Boolean(ai?.baseUrl && ai?.hasApiKey);
  const sourceLang = payload.lang?.split(/[-_]/)[0] || ai?.sourceLang || BOOKBRIDGE_CONFIG.translation.source;
  const targetLang = ai?.targetLang || BOOKBRIDGE_CONFIG.translation.target;

  useEffect(() => {
    setDict(null);
    setTranslation("");
    setTransModel("");
    setTransErr("");
    setTrainerSaved(false);
    const reqId = ++reqIdRef.current;

    let alive = true;
    setLookup("idle");

    if (!hasTranslator) {
      setTranslating(false);
      setTransErr(BILINGUAL_LABELS.unavailable);
      translationPromiseRef.current = null;
    } else {
      setTranslating(true);
      const pending = translateCached(payload.text, sourceLang, targetLang, providerKey, (p) =>
        adapterSignal.value.probeTranslation(p),
      )
        .then((res) => {
          if (reqId === reqIdRef.current) {
            setTranslation(res.translation);
            setTransModel(res.cached ? `${res.model || SELECTION_LABELS.panel_result} · ${SELECTION_LABELS.cached}` : res.model);
          }
          return res.translation || "";
        })
        .catch((err) => {
          if (reqId === reqIdRef.current) {
            setTransErr(err instanceof Error ? err.message : String(err));
          }
          return "";
        })
        .finally(() => {
          if (reqId === reqIdRef.current) setTranslating(false);
        });
      translationPromiseRef.current = pending;
    }

    return () => {
      alive = false;
      reqIdRef.current += 1;
      try {
        window.speechSynthesis?.cancel();
      } catch {
        // Ignore TTS cancel errors.
      }
    };
  }, [payload.text, payload.anchor?.scope, payload.anchor?.start, bookId, hasTranslator, sourceLang, targetLang, providerKey]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const onOutsidePointer = (e: PointerEvent) => {
      const box = document.getElementById("selectionPopover");
      if (box && e.target instanceof Node && !box.contains(e.target)) onClose();
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onOutsidePointer, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onOutsidePointer, true);
    };
  }, [onClose]);

  const speakWord = () => {
    if (typeof window.speechSynthesis === "undefined") {
      showToast(SELECTION_LABELS.tts_unavailable);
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


  const captureToTrainer = async () => {
    if (trainerBusy || trainerSaved) return;
    const captureReqId = reqIdRef.current;
    setTrainerBusy(true);
    let timeoutId = 0;
    try {
      let resolvedTranslation = translation;
      if (!resolvedTranslation && translationPromiseRef.current) {
        resolvedTranslation = await Promise.race([
          translationPromiseRef.current,
          new Promise<string>((resolve) => {
            timeoutId = window.setTimeout(() => resolve(""), 3000);
          }),
        ]);
      }
      if (captureReqId !== reqIdRef.current) return;
      await adapterSignal.value.apiJson("/api/trainer/capture", {
        term: payload.text,
        translation: resolvedTranslation || "",
        context: payload.context || payload.text,
        book_id: bookId,
        position: payload.position ?? null,
      });
      if (captureReqId !== reqIdRef.current) return;
      setTrainerSaved(true);
      trainerRevisionSignal.value += 1;
      showToast(
        resolvedTranslation
          ? TRAINER_LABELS.saved.replace("{term}", payload.text.slice(0, 40)).replace("{translation}", resolvedTranslation.slice(0, 40))
          : `${TRAINER_LABELS.action}: «${payload.text.slice(0, 40)}»`,
      );
    } catch (err) {
      if (captureReqId === reqIdRef.current) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    } finally {
      window.clearTimeout(timeoutId);
      if (captureReqId === reqIdRef.current) setTrainerBusy(false);
    }
  };

  const copyTranslation = async () => {
    try {
      await navigator.clipboard.writeText(translation ? `${payload.text} — ${translation}` : payload.text);
      showToast(SELECTION_LABELS.panel_copied);
    } catch {
      showToast(SELECTION_LABELS.panel_copy_error);
    }
  };

  return (
    <div
      id="selectionPopover"
      role="dialog"
      aria-modal="false"
      aria-label={SELECTION_LABELS.panel_result}
      class="fixed left-3 right-3 z-50 mx-auto max-w-lg max-h-[44dvh] overflow-y-auto rounded-[var(--radius-lg)] border p-3.5 shadow-2xl glass-bar"
      style={{
        bottom: "calc(var(--space-4, 16px) + env(safe-area-inset-bottom, 0px))",
        background: "var(--color-surface)",
        borderColor: "var(--color-border)",
        color: "var(--color-ink)",
      }}
    >
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2 flex-wrap">
            <strong class="text-base font-bold leading-snug break-words line-clamp-3">{payload.text}</strong>
            {dict?.phonetic && (
              <span class="text-xs font-mono" style={{ color: "var(--color-muted)" }}>
                {dict.phonetic}
              </span>
            )}
            <button
              type="button"
              id="popoverSpeakBtn"
              onClick={speakWord}
              class="min-h-[44px] px-3 rounded-full border text-xs font-semibold cursor-pointer inline-flex items-center gap-1"
              style={{
                borderColor: speaking ? "var(--color-primary)" : "var(--color-border)",
                color: speaking ? "var(--color-primary-text)" : "var(--color-ink)",
              }}
              aria-label={SELECTION_LABELS.speak}
            >
              <IconSpeaker class="w-3.5 h-3.5" />
              <span>{speaking ? "…" : SELECTION_LABELS.tts_short}</span>
            </button>
            <button
              type="button"
              id="popoverCopyBtn"
              onClick={() => void copyTranslation()}
              class="min-h-[44px] px-3 rounded-full border text-xs cursor-pointer"
              style={{ borderColor: "var(--color-border)", color: "var(--color-muted)" }}
            >
              {SELECTION_LABELS.panel_copy}
            </button>
          </div>

          <div class="mt-1.5 text-sm font-semibold leading-snug" style={{ color: "var(--color-primary-text)" }}>
            {translating ? (
              <span style={{ color: "var(--color-muted)", fontWeight: 400 }}>{SELECTION_LABELS.panel_busy}</span>
            ) : translation ? (
              <span id="popoverTranslation">{translation}</span>
            ) : (
              <span class="text-xs font-normal inline-flex items-center gap-2 flex-wrap" style={{ color: "var(--color-muted)" }}>
                <span>{transErr || SELECTION_LABELS.panel_error}</span>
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
                    {SELECTION_LABELS.configure_api}
                  </button>
                )}
              </span>
            )}
          </div>

          {sourceLang === "en" && !/\s/.test(payload.text) && !dict?.definition && (
            <button type="button" class="bb-pill-btn bb-pill-btn-soft" title={SELECTION_LABELS.lookup_hint}
              disabled={lookup !== "idle"} onClick={async () => {
                const id = reqIdRef.current;
                setLookup("loading");
                const entry = await lookupDictionary(payload.text, sourceLang);
                if (id !== reqIdRef.current) return;
                setDict(entry);
                setLookup("done");
              }}>
              {lookup === "idle" ? SELECTION_LABELS.lookup : lookup === "loading" ? BOOKBRIDGE_CONFIG.ui.copy.loading : SELECTION_LABELS.lookup_empty}
            </button>
          )}
          {dict?.definition && (
            <p class="mt-1 mb-0 text-xs leading-relaxed" style={{ color: "var(--color-muted)" }}>
              {dict.partOfSpeech ? <em class="mr-1">{dict.partOfSpeech}.</em> : null}
              {dict.definition}
            </p>
          )}
        </div>

        <button
          type="button"
          id="popoverCloseBtn"
          onClick={onClose}
          class="w-11 h-11 -mr-1.5 -mt-1.5 rounded-full flex items-center justify-center shrink-0 cursor-pointer border-0"
          style={{ background: "transparent", color: "var(--color-muted)" }}
          aria-label={BOOKBRIDGE_CONFIG.ui.copy.close}
        >
          <IconClose class="w-4 h-4" />
        </button>
      </div>

      <div
        class="flex flex-wrap items-center justify-between gap-2 mt-3 pt-2.5 border-t"
        style={{ borderColor: "var(--color-border)" }}
      >
        <div class="min-w-0">
          {transModel && (
            <span
              class="text-[11px] px-2 py-0.5 rounded-full"
              style={{ background: "var(--color-surface-subtle)", color: "var(--color-muted)" }}
            >
              {transModel}
            </span>
          )}
        </div>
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
              <span>{SELECTION_LABELS.in_trainer}</span>
            </>
          ) : trainerBusy ? (
            TRAINER_LABELS.saving
          ) : (
            `+ ${TRAINER_LABELS.action}`
          )}
        </button>
      </div>
    </div>
  );
}
