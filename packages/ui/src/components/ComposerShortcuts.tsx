import { useId, useLayoutEffect, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { ComposerDraftShortcut } from "../lib/use-composer-menu";
import { useStablePopover } from "../lib/use-stable-popover";

const ENABLED_ITEMS = "button:not(:disabled)";

export function ComposerShortcuts(props: {
  disabled?: boolean;
  computerUseAvailable: boolean;
  onPlan?: () => void;
  onInsert: (shortcut: ComposerDraftShortcut) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const expanded = open && !props.disabled;
  const { triggerRef, popoverRef, popoverStyle } = useStablePopover(expanded);

  useLayoutEffect(() => {
    if (props.disabled) setOpen(false);
  }, [props.disabled]);

  useLayoutEffect(() => {
    if (!expanded) return;
    popoverRef.current
      ?.querySelector<HTMLButtonElement>(ENABLED_ITEMS)
      ?.focus();
    function dismissOutside(event: Event) {
      const target = event.target;
      if (
        target instanceof Node &&
        !popoverRef.current?.contains(target) &&
        !triggerRef.current?.contains(target)
      ) {
        setOpen(false);
      }
    }
    function dismiss() {
      setOpen(false);
    }
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("focusin", dismissOutside);
    window.addEventListener("blur", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("focusin", dismissOutside);
      window.removeEventListener("blur", dismiss);
    };
  }, [expanded, popoverRef, triggerRef]);

  function close() {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
      close();
      return;
    }
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(ENABLED_ITEMS)
    );
    const current = items.findIndex((item) => item === document.activeElement);
    switch (event.key) {
      case "ArrowDown":
        items[(current + 1) % items.length]?.focus();
        break;
      case "ArrowUp":
        items[(current + items.length - 1) % items.length]?.focus();
        break;
      case "Home":
        items[0]?.focus();
        break;
      case "End":
        items.at(-1)?.focus();
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  function item(label: string, action?: () => void) {
    return (
      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        disabled={!action}
        onClick={() => {
          close();
          action?.();
        }}
        className="block w-full rounded-md px-2.5 py-1.5 text-left text-sm text-fg enabled:hover:bg-hover focus:bg-hover focus:outline-none disabled:opacity-50"
      >
        {label}
      </button>
    );
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="composer-shortcuts"
        aria-label="模式和插件"
        aria-haspopup="menu"
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        title="模式和插件"
        disabled={props.disabled}
        onClick={() => setOpen(!expanded)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setOpen(true);
          }
        }}
        className="inline-flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md border border-line bg-surface-muted text-lg leading-none text-fg-muted hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50"
      >
        <span aria-hidden="true">+</span>
      </button>
      {expanded &&
        createPortal(
          <div
            ref={popoverRef}
            id={id}
            data-testid="composer-shortcuts-menu"
            role="menu"
            aria-label="模式和插件"
            onKeyDown={navigate}
            className="fixed z-50 w-40 overflow-y-auto rounded-[10px] border border-line bg-surface p-1 shadow-popover"
            style={popoverStyle}
          >
            <div role="group" aria-label="模式">
              <div
                aria-hidden="true"
                className="px-2.5 py-1 text-xs text-fg-subtle"
              >
                模式
              </div>
              {item("计划模式", props.onPlan)}
              {item("目标模式", () => props.onInsert("goal"))}
            </div>
            <div
              role="group"
              aria-label="插件"
              className="mt-1 border-t border-line pt-1"
            >
              <div
                aria-hidden="true"
                className="px-2.5 py-1 text-xs text-fg-subtle"
              >
                插件
              </div>
              {item("浏览器控制", () => props.onInsert("browser"))}
              {props.computerUseAvailable &&
                item("桌面控制", () => props.onInsert("desktop"))}
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
