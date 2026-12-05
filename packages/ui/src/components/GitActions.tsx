import { useEffect, useRef, useState } from "react";

import { taskBranchName } from "@codexlike/agent-core";

import { commitDrafts as drafts } from "../lib/commit-drafts";

/**
 * git 提交动作组（右栏「改动」tab 底部，prototype/panels-redesign 变体 A
 * 折叠；原 ChangesPanel footer 的行为与 testid 原样转正）：
 * 一键创建分支（`taskBranchName` 生成 `类型/<slug>`）+ 模型生成提交消息（可编辑）+ 提交。
 * 提交成功后经 onCommitted 通知宿主刷新 git 状态。
 */
export function GitActions(props: {
  taskId: string;
  taskTitle: string;
  /** 生成提交消息所用 provider profile（模型请求走真实 IPC） */
  selectedProfileId: string;
  paths: string[];
  checkToken: string;
  selectionVersion: number;
  blockedReason?: string;
  onInvalidate: (paths?: string[]) => void;
  onSelectAll: () => void;
  onSuccess: () => void;
  /** git 工作区不可用时禁用 */
  disabled?: boolean;
  onCommitted: () => void;
}) {
  const [branchBusy, setBranchBusy] = useState(false);
  const [branchFeedback, setBranchFeedback] = useState<string | null>(null);
  const bridge = typeof window === "undefined" ? undefined : window.codexlike;
  let taskDrafts = bridge ? drafts.get(bridge) : undefined;
  if (!taskDrafts) {
    taskDrafts = new Map();
    if (bridge) drafts.set(bridge, taskDrafts);
  }
  const saved = taskDrafts.get(props.taskId);
  const [commitDraft, setCommitDraft] = useState(saved?.text ?? "");
  const [reviewedVersion, setReviewedVersion] = useState(
    saved?.reviewedVersion ?? props.selectionVersion
  );
  taskDrafts.set(props.taskId, { text: commitDraft, reviewedVersion });
  const active = useRef(true);
  const editVersion = useRef(0);
  const generationScope = useRef("");
  generationScope.current = `${props.taskId}:${props.selectionVersion}:${editVersion.current}`;
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const draftNeedsReview =
    commitDraft !== "" && reviewedVersion !== props.selectionVersion;
  const generationRequest = useRef(0);
  const [generation, setGeneration] = useState<{
    id: number;
    scope: string;
  } | null>(null);
  const [committing, setCommitting] = useState(false);
  const commitBusy = committing
    ? "commit"
    : generation?.scope === generationScope.current
      ? "generate"
      : null;
  const [commitFeedback, setCommitFeedback] = useState<string | null>(null);

  async function createBranch() {
    setBranchBusy(true);
    setBranchFeedback(null);
    try {
      const result = await window.codexlike.git.createBranch(props.taskId);
      if (!active.current) return;
      setBranchFeedback(
        result.created
          ? `已创建并切换到分支 ${result.branch}`
          : `分支已存在，已切换到 ${result.branch}`
      );
      props.onCommitted();
    } catch (error) {
      if (!active.current) return;
      setBranchFeedback(
        `创建分支失败：${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      if (active.current) setBranchBusy(false);
    }
  }

  /** 模型按已选 diff 生成提交消息草稿（一次不发工具的请求；可编辑、失败可手写） */
  async function generateMessage() {
    const scope = generationScope.current;
    const id = ++generationRequest.current;
    const isCurrent = () =>
      active.current &&
      id === generationRequest.current &&
      scope === generationScope.current;
    setGeneration({ id, scope });
    setCommitFeedback(null);
    try {
      const draft = await window.codexlike.git.generateCommitMessage(
        props.taskId,
        props.selectedProfileId,
        props.paths,
        props.checkToken
      );
      if (!isCurrent()) return;
      setCommitDraft(draft);
      setReviewedVersion(props.selectionVersion);
    } catch (error) {
      if (!isCurrent()) return;
      setCommitFeedback(
        `${error instanceof Error ? error.message : String(error)}（可直接手动填写后提交）`
      );
    } finally {
      if (isCurrent()) setGeneration(null);
    }
  }

  async function commit() {
    if (commitDraft.trim() === "") {
      setCommitFeedback("提交消息不能为空");
      return;
    }
    setCommitting(true);
    setCommitFeedback(null);
    try {
      const result = await window.codexlike.git.commit(
        props.taskId,
        commitDraft.trim(),
        props.paths,
        props.checkToken
      );
      if (!active.current) return;
      if (result.committed) {
        setCommitFeedback(
          `已提交（${result.commitHash?.slice(0, 7) ?? ""}）${result.warning ? `：${result.warning}` : ""}`
        );
        setCommitDraft("");
        props.onSuccess();
        props.onCommitted();
      } else {
        setCommitFeedback(result.reason ?? "没有可提交的变更");
        if (result.invalidation)
          props.onInvalidate(
            result.invalidation === "repository"
              ? undefined
              : result.invalidPaths
          );
        props.onCommitted();
      }
    } catch (error) {
      if (!active.current) return;
      setCommitFeedback(
        `提交失败：${error instanceof Error ? error.message : String(error)}`
      );
      props.onCommitted();
    } finally {
      if (active.current) setCommitting(false);
    }
  }

  const disabled = props.disabled === true;
  return (
    <div className="space-y-2 px-3 py-2">
      <button
        type="button"
        onClick={props.onSelectAll}
        disabled={props.disabled || committing}
        data-testid="changes-select-all"
        className="text-xs text-fg-muted"
      >
        {props.paths.length ? "取消全选" : "全选"}
      </button>
      {props.blockedReason && (
        <p className="text-xs text-danger-fg">{props.blockedReason}</p>
      )}
      <button
        type="button"
        data-testid="changes-create-branch"
        onClick={() => void createBranch()}
        disabled={branchBusy || disabled || commitBusy !== null}
        className="w-full rounded-md px-3 py-1.5 text-sm text-fg hover:bg-hover disabled:opacity-50"
        title={`创建并切换到分支 ${taskBranchName(props.taskTitle)}`}
      >
        {branchBusy ? "创建中…" : `创建分支 ${taskBranchName(props.taskTitle)}`}
      </button>
      {branchFeedback !== null && (
        <p data-testid="changes-branch-feedback" className="text-xs text-ok-fg">
          {branchFeedback}
        </p>
      )}

      <textarea
        data-testid="changes-commit-message"
        value={commitDraft}
        onChange={(event) => {
          editVersion.current += 1;
          setCommitDraft(event.target.value);
          setReviewedVersion(props.selectionVersion);
        }}
        placeholder="提交消息（可由模型生成，可编辑）"
        rows={2}
        className="w-full resize-none rounded-lg bg-surface-muted p-2 text-sm text-fg transition-shadow duration-150 ease-out placeholder:text-fg-subtle focus:input-focus-ring focus:outline-none"
      />
      {draftNeedsReview && (
        <p data-testid="changes-draft-review" className="text-xs text-warn-fg">
          选择或内容已变化，请重新核对提交消息（可编辑确认或重新生成）
        </p>
      )}
      <div className="flex gap-2">
        <button
          type="button"
          data-testid="changes-generate-message"
          onClick={() => void generateMessage()}
          disabled={
            committing ||
            disabled ||
            !props.paths.length ||
            !props.selectedProfileId
          }
          title="仅依据已选文件 diff 生成提交消息"
          className="flex-1 rounded-md px-3 py-1.5 text-sm text-fg hover:bg-hover disabled:opacity-50"
        >
          {commitBusy === "generate" ? "生成中…（可重新生成）" : "生成提交消息"}
        </button>
        <button
          type="button"
          data-testid="changes-commit"
          onClick={() => void commit()}
          disabled={
            commitBusy !== null ||
            draftNeedsReview ||
            !commitDraft.trim() ||
            disabled ||
            props.paths.length === 0 ||
            Boolean(props.blockedReason)
          }
          className="flex-1 rounded-md bg-ok-bg px-3 py-1.5 text-sm text-ok-fg hover:opacity-85 disabled:opacity-50"
        >
          {commitBusy === "commit"
            ? "提交中…"
            : `提交已选 ${props.paths.length} 个文件`}
        </button>
      </div>
      {commitFeedback !== null && (
        <p
          data-testid="changes-commit-feedback"
          className="text-xs text-fg-muted"
        >
          {commitFeedback}
        </p>
      )}
    </div>
  );
}
