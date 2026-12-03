export function ComposerModeChip(props: {
  mode: "plan" | "goal";
  disabled?: boolean;
  onClose: () => void;
}) {
  const label = props.mode === "plan" ? "计划模式" : "目标模式";
  return (
    <button
      type="button"
      data-testid="composer-mode"
      data-value={props.mode}
      aria-label={`关闭${label}`}
      title={`关闭${label}`}
      disabled={props.disabled}
      onClick={props.onClose}
      className="inline-flex h-[26px] shrink-0 items-center gap-1.5 rounded-md bg-selected px-2 text-xs text-accent hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50"
    >
      {label}
      <span aria-hidden="true">×</span>
    </button>
  );
}
