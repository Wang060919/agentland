// A picture from a conversation's workspace (an attachment, or a chart the agent's code made), fetched with the
// owner's sign-in, which a plain <img src> could not carry. Click to see it full size — or, with `onOpen`, to do
// what the place it is shown in says (open the file in the workbench).
import { useEffect, useState } from "react";
import { workspaceImage } from "../lib/chat";

export function WorkspaceImage({ session, path, version = "", className = "", onOpen, title }: { session: string; path: string; version?: string; className?: string; onOpen?: () => void; title?: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [big, setBig] = useState(false);
  useEffect(() => { let live = true; setUrl(null); setFailed(null); workspaceImage(session, path, version).then(u => { if (live) setUrl(u); }, e => { if (live) setFailed(e.message); }); return () => { live = false; }; }, [session, path, version]);
  const name = path.split("/").pop();
  if (failed) return <span className="inline-flex items-center rounded-md border border-line px-2 py-1 text-[11.5px] text-mute" title={failed}>{name} · {failed}</span>;
  if (!url) return <span className={`inline-block animate-pulse rounded-md bg-rule ${className || "size-24"}`} />;
  return (
    <>
      <button type="button" onClick={() => (onOpen ? onOpen() : setBig(true))} title={title ?? name} className="block overflow-hidden rounded-md border border-line bg-paper"><img src={url} alt={name} className={`object-contain ${className || "max-h-48 max-w-[240px]"}`} /></button>
      {big && (
        <div role="dialog" aria-label={name} onClick={() => setBig(false)} className="fixed inset-0 z-50 grid cursor-zoom-out place-items-center bg-ink/70 p-6">
          <img src={url} alt={name} className="max-h-full max-w-full rounded-lg bg-paper object-contain shadow-2xl" />
        </div>
      )}
    </>
  );
}
