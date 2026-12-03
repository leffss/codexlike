import { useCallback, useState } from "react";

export const RAIL_TAB_ITEMS = [
  { key: "changes", label: "改动" },
  { key: "subagents", label: "子代理" },
  { key: "terminals", label: "终端" },
] as const;
export type RailTab = (typeof RAIL_TAB_ITEMS)[number]["key"];

const EMPTY_RAIL = {
  open: false,
  tabs: [] as readonly RailTab[],
  active: null as RailTab | null,
};

export function useInspectionRail() {
  const [rail, setRail] = useState(EMPTY_RAIL);

  const selectTab = useCallback((tab: RailTab) => {
    setRail((current) => ({
      open: true,
      tabs: current.tabs.includes(tab)
        ? current.tabs
        : RAIL_TAB_ITEMS.map((item) => item.key).filter(
            (key) => key === tab || current.tabs.includes(key)
          ),
      active: tab,
    }));
  }, []);

  const closeTab = useCallback((tab: RailTab) => {
    setRail((current) => {
      const index = current.tabs.indexOf(tab);
      if (index === -1) return current;
      const tabs = current.tabs.filter((key) => key !== tab);
      if (tabs.length === 0) return EMPTY_RAIL;
      return {
        ...current,
        tabs,
        active:
          current.active === tab
            ? (tabs[index] ?? tabs.at(-1) ?? null)
            : current.active,
      };
    });
  }, []);

  const toggle = useCallback(() => {
    setRail((current) =>
      current.active === null ? current : { ...current, open: !current.open }
    );
  }, []);

  const reset = useCallback(() => setRail(EMPTY_RAIL), []);

  return { ...rail, selectTab, closeTab, toggle, reset };
}
