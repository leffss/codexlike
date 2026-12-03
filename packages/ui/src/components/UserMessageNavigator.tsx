import { useState } from "react";
import type { UserSegment } from "../lib/task-view";

export function UserMessageNavigator({
  messages,
  onJump,
}: {
  messages: UserSegment[];
  onJump: (turnId: string) => void;
}) {
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const activeIndex = messages.findIndex(
    (message) => message.id === (hoveredId ?? focusedId)
  );
  const preview = messages[activeIndex];
  if (messages.length === 0) return null;

  return (
    <>
      <nav
        aria-label="用户消息导航"
        data-testid="user-message-navigator"
        className="absolute top-1/2 left-0 z-10 max-h-[60%] -translate-y-1/2 overflow-y-auto overscroll-contain py-1 [scrollbar-width:none]"
        onPointerLeave={() => setHoveredId(null)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && preview) {
            event.stopPropagation();
            setHoveredId(null);
            setFocusedId(null);
          }
        }}
      >
        {messages.map((message, index) => (
          <button
            key={message.id}
            type="button"
            aria-label={`第 ${index + 1} 条用户消息：${message.content.trim().slice(0, 160) || "空消息"}`}
            className="flex h-3 w-7 cursor-pointer items-center rounded-r-md pl-0.5 hover:bg-surface focus-visible:bg-surface focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
            onPointerEnter={(event) => {
              if (event.pointerType !== "touch") setHoveredId(message.id);
            }}
            onFocus={(event) => {
              if (event.currentTarget.matches(":focus-visible"))
                setFocusedId(message.id);
            }}
            onBlur={() => setFocusedId(null)}
            onClick={() => onJump(message.turnId)}
          >
            <span
              aria-hidden="true"
              className={`h-0.5 rounded-sm transition-[width,background-color] duration-150 ease-out motion-reduce:transition-none ${index === activeIndex ? "bg-accent" : "bg-fg-subtle"}`}
              style={{
                width:
                  activeIndex < 0
                    ? 10
                    : 4 + 20 / (1 + Math.abs(index - activeIndex) / 4),
              }}
            />
          </button>
        ))}
      </nav>
      {preview && (
        <div
          aria-hidden="true"
          data-testid="user-message-preview"
          className="pointer-events-none absolute top-1/2 left-8 z-10 w-max max-w-[min(20rem,calc(100%_-_2.75rem))] -translate-y-1/2 rounded-lg border border-line bg-surface px-3 py-2 text-xs leading-relaxed text-fg shadow-floating"
        >
          <p className="line-clamp-4 whitespace-pre-line [overflow-wrap:anywhere]">
            {preview.content.trim() || "空消息"}
          </p>
        </div>
      )}
    </>
  );
}
