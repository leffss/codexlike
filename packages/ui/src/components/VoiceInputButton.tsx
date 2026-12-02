import { useEffect, useRef, useState } from "react";
import type { VoiceLanguage, VoiceProgress } from "@codexlike/desktop/ipc";
import { recordingToWav } from "../lib/voice-wav";
import { ComposerSelect } from "./ComposerSelect";

const MAX_RECORDING_MS = 120_000;
const LANGUAGE_OPTIONS = [
  { value: "zh", label: "中文", title: "按中文识别，可包含英文术语" },
  { value: "auto", label: "自动", title: "自动检测录音语言" },
] as const;

type Phase = "idle" | "requesting" | "recording" | "preparing" | "working";

export function VoiceInputButton(props: {
  disabled?: boolean;
  onInsert: (text: string) => void;
}) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [elapsed, setElapsed] = useState(0);
  const [progress, setProgress] = useState<VoiceProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [language, setLanguage] = useState<VoiceLanguage>("zh");
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const requestRef = useRef<string | null>(null);
  const generationRef = useRef(0);
  const startedAtRef = useRef(0);
  const onInsertRef = useRef(props.onInsert);
  onInsertRef.current = props.onInsert;

  useEffect(() => {
    const generation = generationRef;
    const recorderState = recorderRef;
    const streamState = streamRef;
    const requestState = requestRef;
    const unsubscribe = window.codexlike?.voice?.onProgress((next) => {
      if (next.requestId === requestState.current) setProgress(next);
    });
    return () => {
      generation.current++;
      unsubscribe?.();
      const recorder = recorderState.current;
      if (recorder?.state === "recording") recorder.stop();
      streamState.current?.getTracks().forEach((track) => track.stop());
      if (requestState.current)
        void window.codexlike?.voice?.cancel(requestState.current);
    };
  }, []);

  useEffect(() => {
    if (phase !== "recording") return;
    const timer = window.setInterval(
      () => setElapsed(Math.floor((Date.now() - startedAtRef.current) / 1000)),
      1000
    );
    return () => window.clearInterval(timer);
  }, [phase]);

  function releaseMicrophone() {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    recorderRef.current = null;
  }

  function cancel() {
    generationRef.current++;
    const recorder = recorderRef.current;
    if (recorder?.state === "recording") recorder.stop();
    releaseMicrophone();
    if (requestRef.current)
      void window.codexlike.voice.cancel(requestRef.current);
    requestRef.current = null;
    setProgress(null);
    setPhase("idle");
  }

  async function start() {
    const generation = ++generationRef.current;
    setError(null);
    setElapsed(0);
    setProgress(null);
    setPhase("requesting");
    try {
      if (
        !navigator.mediaDevices?.getUserMedia ||
        typeof MediaRecorder === "undefined"
      ) {
        throw new Error("当前环境无法使用麦克风");
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (generation !== generationRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;
      const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : undefined;
      const recorder = new MediaRecorder(
        stream,
        mime ? { mimeType: mime } : undefined
      );
      recorderRef.current = recorder;
      const chunks: Blob[] = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      };
      recorder.onstop = () => {
        releaseMicrophone();
        if (generation !== generationRef.current) return;
        setPhase("preparing");
        void (async () => {
          try {
            const wav = await recordingToWav(
              new Blob(chunks, { type: recorder.mimeType })
            );
            if (generation !== generationRef.current) return;
            const requestId = crypto.randomUUID();
            requestRef.current = requestId;
            setPhase("working");
            const transcript = await window.codexlike.voice.transcribe(
              requestId,
              wav,
              language
            );
            if (generation !== generationRef.current) return;
            if (!transcript) throw new Error("未识别出语音，请重试");
            onInsertRef.current(transcript);
            setPhase("idle");
            setProgress(null);
          } catch (cause) {
            if (generation !== generationRef.current) return;
            setError(
              cause instanceof Error ? cause.message : "语音识别失败，请重试"
            );
            setProgress(null);
            setPhase("idle");
          } finally {
            if (generation === generationRef.current) requestRef.current = null;
          }
        })();
      };
      recorder.start();
      startedAtRef.current = Date.now();
      setPhase("recording");
      window.setTimeout(() => {
        if (
          generation === generationRef.current &&
          recorder.state === "recording"
        )
          recorder.stop();
      }, MAX_RECORDING_MS);
    } catch (cause) {
      releaseMicrophone();
      if (generation === generationRef.current) {
        setError(
          cause instanceof DOMException && cause.name === "NotAllowedError"
            ? "未获得麦克风权限，请在系统设置中允许访问"
            : cause instanceof DOMException && cause.name === "NotFoundError"
              ? "未找到麦克风"
              : cause instanceof Error
                ? cause.message
                : "无法使用麦克风"
        );
        setProgress(null);
        setPhase("idle");
      }
    }
  }

  const busy =
    phase === "requesting" || phase === "preparing" || phase === "working";
  const status =
    phase === "recording"
      ? `录音中 ${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`
      : phase === "requesting"
        ? "请求麦克风…"
        : phase === "preparing"
          ? "处理录音…"
          : phase === "working"
            ? progress?.stage === "engine"
              ? `下载识别程序${progress.percent === null ? "…" : ` ${progress.percent}%`}`
              : progress?.stage === "model"
                ? `下载语音模型${progress.percent === null ? "…" : ` ${progress.percent}%`}`
                : "本地识别中…"
            : null;

  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <ComposerSelect
        testId="voice-language"
        label="语音识别语言"
        value={language}
        options={LANGUAGE_OPTIONS}
        disabled={phase !== "idle" || props.disabled}
        onSelect={setLanguage}
        className="min-w-0 shrink"
      />
      <button
        type="button"
        data-testid="composer-voice"
        disabled={props.disabled && phase === "idle"}
        onClick={() => {
          if (
            phase === "recording" &&
            recorderRef.current?.state === "recording"
          )
            recorderRef.current.stop();
          else if (phase === "recording") return;
          else if (busy) cancel();
          else void start();
        }}
        aria-label={
          phase === "recording"
            ? "停止录音并识别"
            : busy
              ? "取消语音识别"
              : "开始语音输入"
        }
        title={
          phase === "recording"
            ? "停止录音并识别"
            : busy
              ? "取消语音识别"
              : "本地语音输入"
        }
        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full hover:bg-hover disabled:opacity-50 ${phase === "recording" ? "text-danger-fg" : "text-fg-muted"}`}
      >
        {busy ? <span aria-hidden="true">×</span> : <MicIcon />}
      </button>
      {status && (
        <span
          data-testid="voice-status"
          className="max-w-36 truncate text-xs text-fg-muted"
          title={status}
        >
          {status}
        </span>
      )}
      {error && (
        <span
          data-testid="voice-error"
          role="alert"
          className="max-w-48 truncate text-xs text-danger-fg"
          title={error}
        >
          {error}
        </span>
      )}
    </div>
  );
}

function MicIcon() {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="h-4 w-4"
      aria-hidden="true"
    >
      <rect x="7" y="2.5" width="6" height="10" rx="3" />
      <path d="M4.5 9.5a5.5 5.5 0 0 0 11 0M10 15v2.5m-3 0h6" />
    </svg>
  );
}
