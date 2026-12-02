// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { VoiceInputButton } from "../src/components/VoiceInputButton";

const originalScrollIntoView = Element.prototype.scrollIntoView;

class Recorder {
  static isTypeSupported() {
    return true;
  }
  state: RecordingState = "inactive";
  mimeType = "audio/webm;codecs=opus";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    queueMicrotask(() => {
      this.ondataavailable?.({ data: new Blob(["recorded audio"]) });
      this.onstop?.();
    });
  }
}

function setup(
  transcribe: (
    id: string,
    wav: Uint8Array,
    language: "zh" | "auto"
  ) => Promise<string>
) {
  const stopTrack = vi.fn();
  const onInsert = vi.fn();
  vi.stubGlobal("MediaRecorder", Recorder);
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    "AudioContext",
    class {
      async decodeAudioData() {
        return { duration: 1 };
      }
      async close() {}
    }
  );
  vi.stubGlobal(
    "OfflineAudioContext",
    class {
      createBufferSource() {
        return { buffer: null, connect() {}, start() {} };
      }
      destination = {};
      async startRendering() {
        return { getChannelData: () => new Float32Array(16_000) };
      }
    }
  );
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi
        .fn()
        .mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] }),
    },
  });
  vi.stubGlobal("codexlike", {
    voice: {
      transcribe,
      cancel: vi.fn().mockResolvedValue(undefined),
      onProgress: () => () => {},
    },
  });
  render(<VoiceInputButton onInsert={onInsert} />);
  return { stopTrack, onInsert };
}

afterEach(() => {
  cleanup();
  Element.prototype.scrollIntoView = originalScrollIntoView;
  vi.unstubAllGlobals();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: undefined,
  });
});

it("点击录音和停止后在本机识别，文字只交给草稿回调", async () => {
  const transcribe = vi.fn().mockResolvedValue("你好 hello");
  const { stopTrack, onInsert } = setup(transcribe);
  fireEvent.click(screen.getByTestId("composer-voice"));
  await screen.findByText(/录音中/);
  fireEvent.click(screen.getByTestId("composer-voice"));
  await waitFor(() => expect(onInsert).toHaveBeenCalledWith("你好 hello"));
  const wav = transcribe.mock.calls[0]?.[1] as Uint8Array;
  expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
  expect(new DataView(wav.buffer).getUint32(24, true)).toBe(16_000);
  expect(stopTrack).toHaveBeenCalled();
});

it("取消识别后忽略迟到结果，原草稿不变", async () => {
  let resolve!: (text: string) => void;
  const transcribe = vi.fn().mockImplementation(
    () =>
      new Promise<string>((done) => {
        resolve = done;
      })
  );
  const { onInsert } = setup(transcribe);
  fireEvent.click(screen.getByTestId("composer-voice"));
  await screen.findByText(/录音中/);
  fireEvent.click(screen.getByTestId("composer-voice"));
  await waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByTestId("composer-voice"));
  resolve("不应插入");
  await waitFor(() =>
    expect(
      screen.getByTestId("composer-voice").getAttribute("aria-label")
    ).toBe("开始语音输入")
  );
  expect(onInsert).not.toHaveBeenCalled();
});

it("默认按中文识别，也能为下一段录音选择自动检测", async () => {
  const transcribe = vi.fn().mockResolvedValue("React 项目");
  const { onInsert } = setup(transcribe);

  fireEvent.click(screen.getByTestId("composer-voice"));
  await screen.findByText(/录音中/);
  fireEvent.click(screen.getByTestId("composer-voice"));
  await waitFor(() => expect(onInsert).toHaveBeenCalledWith("React 项目"));
  expect(transcribe.mock.calls[0]?.[2]).toBe("zh");

  fireEvent.click(screen.getByTestId("voice-language"));
  fireEvent.click(screen.getByTestId("voice-language-option-auto"));
  fireEvent.click(screen.getByTestId("composer-voice"));
  await screen.findByText(/录音中/);
  fireEvent.click(screen.getByTestId("composer-voice"));
  await waitFor(() => expect(transcribe).toHaveBeenCalledTimes(2));
  expect(transcribe.mock.calls[1]?.[2]).toBe("auto");
});
