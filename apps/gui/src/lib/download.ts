// Blob URLs belong to the main WebView, not to the system browser. The shell
// chooses the destination and commits the file only after the last byte.
type Invoke = <T>(command: string, args: Record<string, unknown>) => Promise<T>;

const CHUNK = 768 * 1024;

export async function saveNative(invoke: Invoke, blob: Blob, name: string) {
  const id = await invoke<string | null>("download_begin", { name, size: blob.size });
  if (!id) return; // Cancelled in the system dialog.
  try {
    for (let offset = 0; offset < blob.size; offset += CHUNK) {
      const bytes = new Uint8Array(await blob.slice(offset, offset + CHUNK).arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      await invoke("download_write", { id, offset, data: btoa(binary) });
    }
    await invoke("download_finish", { id, commit: true });
  } catch (error) {
    await invoke("download_finish", { id, commit: false }).catch(() => {});
    throw error;
  }
}

export async function saveBlob(blob: Blob, name: string) {
  if (window.crossagents?.saveFile) return window.crossagents.saveFile(blob, name);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name || "download";
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}
