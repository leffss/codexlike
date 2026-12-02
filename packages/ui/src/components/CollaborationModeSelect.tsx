import type { CollaborationMode } from "@codexlike/agent-core";
import { ComposerSelect } from "./ComposerSelect";
export function CollaborationModeSelect(props: {
  value: CollaborationMode;
  disabled?: boolean;
  onSelect: (mode: CollaborationMode) => void;
}) {
  return (
    <ComposerSelect
      testId="collaboration-mode-select"
      label="协作模式"
      value={props.value}
      disabled={props.disabled}
      onSelect={props.onSelect}
      options={[
        { value: "default", label: "默认模式", title: "按指令执行任务" },
        { value: "plan", label: "计划模式", title: "调查、澄清并讨论实施方案" },
      ]}
    />
  );
}
