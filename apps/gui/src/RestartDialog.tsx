import { useEffect, useRef, useState } from "react";
import { errorText } from "./api";
import { useUpdateState } from "./lib/updates";

/** A restart is opt-in, even when the command was selected with Enter in the palette. */
export function RestartDialog() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener("crossagents:restart", show);
    return () => window.removeEventListener("crossagents:restart", show);
  }, []);
  return open ? <ConfirmRestart close={() => setOpen(false)} /> : null;
}

function ConfirmRestart({ close }: { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [state] = useUpdateState();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ready = state?.state === "ready";
  const waiting = state === undefined || state?.state === "checking" || state?.state === "downloading";
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  async function restart() {
    const updates = window.crossagents?.updates;
    if (!updates || busy || waiting) return;
    setBusy(true);
    try {
      if (ready) await updates.install();
      else if (updates.restart) await updates.restart();
      else throw new Error("请手动退出并重新打开 CrossAgents。");
    } catch (e) {
      setBusy(false);
      setError(errorText(e));
    }
  }

  return (
    <dialog ref={dialog} className="dialog restart-dialog" aria-labelledby="restart-title"
      onCancel={e => { e.preventDefault(); if (!busy) close(); }} onKeyDown={e => e.stopPropagation()}>
      <h2 id="restart-title">{ready ? `重启并安装 ${state.version}？` : "重启 CrossAgents？"}</h2>
      <p>只重启桌面客户端，后台任务继续运行。请先保存未提交的内容。</p>
      {waiting && <p className="muted" role="status">{state?.state === "downloading" ? `正在下载更新（${state.percent}%）…` : "正在读取更新状态…"}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="ghost" disabled={busy} onClick={close}>稍后</button>
        <button className="primary" disabled={waiting || busy} onClick={() => void restart()}>
          {busy ? "正在重启…" : ready ? "重启并安装" : "立即重启"}
        </button>
      </div>
    </dialog>
  );
}
