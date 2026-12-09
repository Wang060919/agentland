// A picture from the workspace, on a checkerboard, to zoom into and drag around (react-zoom-pan-pinch).
// An SVG is shown as a picture too, which is how its scripts, if it has any, never run.
import { useEffect, useRef, useState } from "react";
import { TransformComponent, TransformWrapper } from "react-zoom-pan-pinch";
import { tr } from "../../../shell/lib/i18n";
import { useBlobUrl } from "../api";

const TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", ico: "image/x-icon", avif: "image/avif", svg: "image/svg+xml" };
export const imageTypeOf = (path: string) => TYPES[path.split(".").pop()?.toLowerCase() ?? ""] ?? null;

export default function ImageView({ bytes, path }: { bytes: Uint8Array; path: string }) {
  const url = useBlobUrl(bytes, imageTypeOf(path) ?? "application/octet-stream");
  const frame = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<[number, number] | null>(null);
  const [bad, setBad] = useState(false);
  // the picture's own size is found first, so that it can be put in the middle, whole, the moment it is shown
  useEffect(() => {
    setBad(false); setSize(null);
    if (!url) return;
    const probe = new Image();
    probe.onload = () => setSize([probe.naturalWidth || 300, probe.naturalHeight || 150]);
    probe.onerror = () => setBad(true);
    probe.src = url;
    return () => { probe.onload = probe.onerror = null; };
  }, [url]);
  const b = "grid size-6 place-items-center rounded text-[14px] font-bold text-ink-2 hover:bg-rule";
  // a tiny picture (an icon, pixel art) is shown larger, with its pixels kept sharp
  const tiny = !!size && size[0] < 64 && size[1] < 64;
  const [w, h] = size ? (tiny ? [size[0] * Math.ceil(192 / size[0]), size[1] * Math.ceil(192 / size[0])] : size) : [0, 0];
  const room = frame.current?.getBoundingClientRect();
  const fit = size && room && room.width > 64 ? Math.min(1, (room.width - 32) / w, (room.height - 32) / h) : 1;
  return (
    <div ref={frame} className="relative h-full min-h-0 bg-[conic-gradient(#ece6da_25%,#f7f2e8_0_50%,#ece6da_0_75%,#f7f2e8_0)] bg-[length:18px_18px]">
      {bad && <div className="grid h-full place-items-center text-[12.5px] text-seal-deep">{tr("这张图片打不开", "This picture could not be opened")}</div>}
      {!bad && url && size && (
        <TransformWrapper key={url} initialScale={fit} minScale={Math.min(0.1, fit)} maxScale={16} centerOnInit limitToBounds={false} wheel={{ step: 0.15 }} doubleClick={{ mode: "reset" }}>
          {({ zoomIn, zoomOut, resetTransform }) => (
            <>
              <TransformComponent wrapperStyle={{ width: "100%", height: "100%" }}>
                <img src={url} alt={path} width={w} height={h} draggable={false} onError={() => setBad(true)} className="max-w-none select-none" style={tiny ? { imageRendering: "pixelated" } : undefined} />
              </TransformComponent>
              <div className="absolute bottom-3 right-4 flex items-center gap-0.5 rounded-lg border border-line bg-card/95 px-1 py-0.5 text-[11.5px] shadow-sm">
                <span className="num px-1.5 text-mute">{size[0]} × {size[1]}</span>
                <button type="button" className={b} onClick={() => zoomOut()} aria-label={tr("缩小", "Zoom out")}>−</button>
                <button type="button" className="rounded px-1.5 py-0.5 text-ink-2 hover:bg-rule" onClick={() => resetTransform()}>{tr("适合", "Fit")}</button>
                <button type="button" className={b} onClick={() => zoomIn()} aria-label={tr("放大", "Zoom in")}>+</button>
              </div>
            </>
          )}
        </TransformWrapper>
      )}
    </div>
  );
}
