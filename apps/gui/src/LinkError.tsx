import { useEffect, useRef, useState } from "react";
import { CopyButton } from "./components";

export function LinkError() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [failure, setFailure] = useState<{ url: string; error: string }>();
  useEffect(() => {
    const show = (event: Event) => {
      setFailure((event as CustomEvent).detail);
    };
    window.addEventListener("crossagents:link-error", show);
    return () => window.removeEventListener("crossagents:link-error", show);
  }, []);
  useEffect(() => {
    if (failure) dialog.current?.showModal();
  }, [failure]);
  if (!failure) return null;
  return (
    <dialog ref={dialog} aria-labelledby="link-error-title" className="dialog restart-dialog"
      onClose={() => setFailure(undefined)} onKeyDown={event => event.stopPropagation()}>
      <h2 id="link-error-title">无法打开链接</h2>
      <p role="alert">{failure.error}</p>
      <input readOnly aria-label="链接地址" value={failure.url} onFocus={e => e.target.select()} />
      <div className="row">
        <CopyButton text={failure.url} label="复制链接" title="复制链接" />
        <button className="primary" onClick={() => dialog.current?.close()}>关闭</button>
      </div>
    </dialog>
  );
}
