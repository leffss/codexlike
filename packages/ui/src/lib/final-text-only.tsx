import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

/**
 * 消息流「只看正文」上下文（ADR 0041 二期票 06）：全局开关，默认关闭。
 * 权威存储在 `~/.codexlike/display-settings.json`（主进程 displaySettings IPC）；
 * Provider 挂在 App 顶层，设置页切换即时更新状态并异步持久化——设置页与
 * 工作台共用同一份内存值，回到已打开任务立即按新值呈现，重启后读取保存值。
 */
interface FinalTextOnlyContextValue {
  finalTextOnly: boolean;
  /** 切换只看正文：立即生效并异步持久化 */
  setFinalTextOnly: (next: boolean) => void;
}

const FinalTextOnlyContext = createContext<FinalTextOnlyContextValue>({
  finalTextOnly: false,
  setFinalTextOnly: () => {},
});

export function FinalTextOnlyProvider(props: { children: ReactNode }) {
  const [finalTextOnly, setFinalTextOnlyState] = useState(false);
  // 初始读取返回前用户已手动切换：以用户操作为准，避免迟到读回覆盖选择
  const touched = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void window.codexlike.displaySettings
      .get()
      .then((saved) => {
        if (!cancelled && !touched.current) {
          setFinalTextOnlyState(saved.finalTextOnly);
        }
      })
      .catch(() => {
        // 读取失败保持默认关闭（完整过程序列）
      });
    return () => {
      cancelled = true;
    };
  }, []);

  function setFinalTextOnly(next: boolean) {
    touched.current = true;
    setFinalTextOnlyState(next);
    void window.codexlike.displaySettings
      .set({ finalTextOnly: next })
      .catch(() => {
        // 持久化失败不回滚当前视图（下次启动回落已保存值，与主题切换同口径）
      });
  }

  return (
    <FinalTextOnlyContext.Provider value={{ finalTextOnly, setFinalTextOnly }}>
      {props.children}
    </FinalTextOnlyContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components -- Provider 与配套 Hook 同文件是 React 惯例（context 定义、Provider、useHook 三件套内聚）
export function useFinalTextOnly(): FinalTextOnlyContextValue {
  return useContext(FinalTextOnlyContext);
}
